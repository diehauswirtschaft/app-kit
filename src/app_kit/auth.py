"""AP-01: confidential Keycloak OAuth client, bounded OIDC and encrypted sessions.

Only opaque host cookies cross the browser boundary. Roles are validated access-token
claims, never ID-token/UserInfo/header data. No framework SessionMiddleware is used.
"""

import asyncio
import hashlib
import hmac
import json
import math
import re
import secrets
import time
from dataclasses import dataclass, field, replace
from importlib import import_module
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from authlib.oauth2.client import OAuth2Client
from authlib.oidc.core import CodeIDToken
from cryptography.fernet import Fernet, InvalidToken
from joserfc import jwt
from joserfc.errors import InvalidKeyIdError
from joserfc.jwk import KeySet
from starlette.requests import Request
from starlette.responses import RedirectResponse, Response

from .avatar import erp_picture_url
from .secrets import read_secret
from .session_store import LoginState, Session, SessionStore


def __getattr__(name: str):
    # Preserve the pilot's migration imports without loading SQL on core import.
    if name in {"metadata", "states", "sessions"}:
        return getattr(import_module(".postgres", __package__), name)
    raise AttributeError(name)


# AP-10 exchanged-token time policy. The reserve is the minimum remaining life a
# grant must have when issued or served from cache; the maximum bounds how long a
# leaked downstream token stays usable; the skew tolerates only small clock drift.
_EXCHANGE_RESERVE = 60
_EXCHANGE_MAX_SECONDS = 900
_EXCHANGE_IAT_SKEW = 10
# AP-10: concurrent provider exchanges per OIDC instance. A full table fails fast
# instead of queueing behind a global lock; waiters on an existing flight do not count.
_EXCHANGE_FLIGHTS = 32
_EXCHANGE_TIMEOUT = 5
_EXCHANGE_MAX_BYTES = 65_536
_BUSINESS_SCOPE = re.compile(r"[a-z][a-z0-9-]{0,63}:[a-z][a-z0-9-]{0,63}")


class AuthError(Exception):
    """Safe public error; upstream messages/tokens must never become exception text."""


class AuthUnavailable(AuthError):
    pass


@dataclass(frozen=True)
class Identity:
    issuer: str
    subject: str
    name: str
    roles: frozenset[str]
    # Server-only presentation; no change to principal equality or admission (AP-01).
    picture_url: str | None = field(default=None, repr=False, compare=False)


@dataclass(frozen=True)
class OIDCSettings:
    issuer: str
    client_id: str
    audience: str
    origin: str
    client_secret_file: Path
    session_key_file: Path
    admission_roles: frozenset[str]
    cookie_name: str = "__Host-dhw-session"
    idle_seconds: int = 1800
    absolute_seconds: int = 28800
    # AP-10/ASI-002: no implicit grants for apps that only use login. Keep each
    # audience bound to its scope, never two lists whose cross-product is allowed.
    exchange_targets: frozenset[tuple[str, str]] = frozenset()

    def validate(self):
        for value, origin in ((self.issuer, False), (self.origin, True)):
            parsed = urlsplit(value)
            if (
                parsed.scheme != "https"
                or not parsed.hostname
                or parsed.username
                or parsed.password
                or parsed.query
                or parsed.fragment
                or value.endswith("/")
                or (origin and parsed.path)
            ):
                raise ValueError("Explicit HTTPS OIDC URLs required")
        if (
            not self.client_id
            or not self.audience
            or not self.admission_roles
            or not self.cookie_name.startswith("__Host-")
            or not 60 <= self.idle_seconds <= self.absolute_seconds <= 86400
        ):
            raise ValueError("Invalid OIDC policy")
        # Validate before reading credentials or opening a session (ASI-023).
        if not isinstance(self.exchange_targets, frozenset):
            raise ValueError("Invalid exchange policy")
        for target in self.exchange_targets:
            if not isinstance(target, tuple) or len(target) != 2:
                raise ValueError("Invalid exchange target")
            audience, scope = target
            if (
                not isinstance(audience, str)
                or not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", audience)
                or audience in (self.client_id, self.audience, "account")
                or not isinstance(scope, str)
                or not _BUSINESS_SCOPE.fullmatch(scope)
            ):
                raise ValueError("Invalid exchange target")


def _return_path(value: str) -> str:
    # AP-01: a local page path, never a URL. Reject ambiguous browser/proxy
    # normalization instead of decoding, repairing or forwarding user input.
    if (
        not isinstance(value, str)
        or len(value) > 2048
        or not re.fullmatch(r"/[A-Za-z0-9._~/-]*", value)
        or "//" in value
        or any(part in (".", "..") for part in value.split("/"))
        or value.split("/", 2)[1] == "auth"
    ):
        raise AuthError("Invalid login return path")
    return value


class OIDC:
    def __init__(
        self, settings: OIDCSettings, engine=None, *, store: SessionStore | None = None,
        transport=None, clock=time.time,
    ):
        settings.validate()
        if (engine is None) == (store is None):
            raise TypeError("Supply exactly one session store or legacy PostgreSQL engine")
        if store is None:
            # AP-01: only the explicit legacy constructor selects PostgreSQL.
            store = import_module(".postgres", __package__).PostgresSessionStore(engine)
        self.store: SessionStore = store
        self.settings, self.transport, self.clock = settings, transport, clock
        self.secret = read_secret(settings.client_secret_file)
        key = read_secret(settings.session_key_file)
        if hmac.compare_digest(key, self.secret):
            raise ValueError("Independent session key required")
        self.cipher = Fernet(key.encode())
        self.scope = self.digest(settings.issuer + "|" + settings.client_id + "|" + settings.origin)
        self._cache = None
        self._cache_until = 0
        self._rotation_after = 0
        self._cache_lock = asyncio.Lock()
        # Exchanged downstream tokens, process memory only: never in the session
        # row, a cookie or a response (AP-01). Keyed by (session digest, login
        # generation, audience, scope); values are (token, deadline).
        self._exchanged: dict[tuple[str, str, str, str], tuple[str, float]] = {}
        # AP-10: at most one provider exchange per entry. A flight stores its result
        # only while it is still the registered flight, so logout/refresh revoke
        # it synchronously. _exchange_tasks keeps strong references and bounds load.
        self._exchange_flights: dict[tuple[str, str, str, str], asyncio.Task] = {}
        self._exchange_tasks: set[asyncio.Task] = set()
        # AP-10: identity marker for this instance's request bindings. Another
        # OIDC object sharing store and settings has a different marker, so it
        # can neither use nor discard grants bound by this one.
        self._binding_marker = object()

    def _bindings(self, request):
        # AP-10: request.state lives in the ASGI scope, so every Starlette/FastAPI
        # wrapper of the same request sees the binding. It holds only the session
        # digest and login generation per instance marker, never a token or sub.
        bindings = getattr(request.state, "app_kit_exchange_bindings", None)
        if not isinstance(bindings, dict):
            bindings = {}
            request.state.app_kit_exchange_bindings = bindings
        return bindings

    def _binding(self, request):
        return self._bindings(request).get(self._binding_marker)

    @staticmethod
    def digest(value):
        return hashlib.sha256(value.encode()).hexdigest()

    def seal(self, data):
        return self.cipher.encrypt(json.dumps(data, ensure_ascii=True, allow_nan=False).encode())

    def unseal(self, data):
        try:
            return json.loads(self.cipher.decrypt(data))
        except (ValueError, InvalidToken):
            raise AuthError("Invalid server session") from None

    async def bounded_json(self, client, method, url, *, refusals=(), max_bytes=131072, **kwargs):
        # AP-01/ASI-023: fixed verified issuer endpoints; never redirects/proxies.
        async with asyncio.timeout(8), client.stream(method, url, **kwargs) as response:
            if response.status_code in refusals:
                # A deliberate "no" from the provider is not an outage. The body
                # may name clients or audiences and is never read (ASI-016).
                raise AuthError("Identity provider refused the request")
            if response.status_code != 200:
                raise AuthUnavailable("Identity provider unavailable")
            data = bytearray()
            async for chunk in response.aiter_bytes(16384):
                data.extend(chunk)
                if len(data) > max_bytes:
                    raise AuthUnavailable("Identity response too large")
            value = json.loads(data)
            if not isinstance(value, dict):
                raise AuthUnavailable("Invalid identity response")
            return value

    def client(self):
        return httpx.AsyncClient(
            transport=self.transport,
            timeout=httpx.Timeout(5),
            follow_redirects=False,
            trust_env=False,
            headers={"Accept-Encoding": "identity"},
        )

    async def provider(self, force=False):
        async with self._cache_lock:
            if not force and self._cache is not None and self.clock() < self._cache_until:
                return self._cache
            async with self.client() as client:
                config = await self.bounded_json(
                    client, "GET", self.settings.issuer + "/.well-known/openid-configuration"
                )
                if config.get("issuer") != self.settings.issuer:
                    raise AuthUnavailable("Issuer mismatch")
                for name in ("authorization_endpoint", "token_endpoint", "jwks_uri"):
                    endpoint = urlsplit(config.get(name, ""))
                    issuer = urlsplit(self.settings.issuer)
                    if (
                        endpoint.scheme != "https"
                        or endpoint.netloc != issuer.netloc
                        or endpoint.username
                        or endpoint.password
                        or endpoint.query
                        or endpoint.fragment
                        or not endpoint.path.startswith(issuer.path + "/")
                    ):
                        raise AuthUnavailable("Untrusted OIDC endpoint")
                keys = await self.bounded_json(client, "GET", config["jwks_uri"])
                raw_keys = keys.get("keys")
                if (
                    not isinstance(raw_keys, list)
                    or not 1 <= len(raw_keys) <= 16
                    or any(not isinstance(key, dict) for key in raw_keys)
                ):
                    raise AuthUnavailable("Invalid signing keys")
                kids = [key.get("kid") for key in raw_keys]
                if (
                    any(not isinstance(kid, str) or not 1 <= len(kid) <= 256 for kid in kids)
                    or len(kids) != len(set(kids))
                    or any(
                        {"d", "p", "q", "dp", "dq", "qi", "oth", "k"}.intersection(key)
                        for key in raw_keys
                    )
                ):
                    raise AuthUnavailable("Invalid signing keys")
                # AP-01 / RFC 7517: providers legitimately publish encryption
                # and signing keys together. Import only public RS256 verifier
                # candidates; an encryption kid must never select a JWT key.
                # jwt.decode still independently pins algorithms=['RS256'].
                signing_keys = [
                    key
                    for key in raw_keys
                    if (
                        key.get("kty") == "RSA"
                        and key.get("use", "sig") == "sig"
                        and key.get("alg", "RS256") == "RS256"
                        and ("key_ops" not in key or key["key_ops"] == ["verify"])
                    )
                ]
                if not signing_keys:
                    raise AuthUnavailable("No supported signing keys")
                try:
                    result = (config, KeySet.import_key_set({"keys": signing_keys}))
                except Exception:
                    raise AuthUnavailable("Invalid signing keys") from None
            self._cache, self._cache_until = result, self.clock() + 300
            return result

    async def claims(
        self,
        token,
        *,
        audience,
        access=False,
        nonce=None,
        access_token=None,
        allowed_clients=None,
        refresh=False,
    ):
        if not isinstance(token, str) or not 1 <= len(token) <= 32768:
            raise AuthError("Invalid identity token")
        try:
            _, keys = await self.provider()
            try:
                decoded = jwt.decode(token, keys, algorithms=["RS256"])
            except InvalidKeyIdError:
                # Unknown signing IDs may mean normal provider rotation. Bound
                # refreshes so attacker-chosen IDs cannot flood discovery/JWKS.
                if self.clock() < self._rotation_after:
                    raise AuthError("Unknown signing key") from None
                self._rotation_after = self.clock() + 30
                _, keys = await self.provider(force=True)
                decoded = jwt.decode(token, keys, algorithms=["RS256"])
            if not isinstance(decoded.header.get("kid"), str) or any(
                name in decoded.header for name in ("jku", "jwk", "x5u", "crit")
            ):
                raise AuthError("Unsupported signing header")
            registry = jwt.JWTClaimsRegistry(
                now=int(self.clock()),
                leeway=30,
                iss={"essential": True, "value": self.settings.issuer},
                aud={"essential": True, "value": audience},
                sub={"essential": True},
                exp={"essential": True},
                iat={"essential": True},
            )
            registry.validate(decoded.claims)
            data = decoded.claims
            for claim in ("exp", "iat", "nbf"):
                if claim in data and (
                    type(data[claim]) not in (int, float) or not math.isfinite(data[claim])
                ):
                    raise AuthError("Invalid token time")
            if (
                data["iat"] > self.clock() + 30
                or data["exp"] <= data["iat"]
                or not isinstance(data["sub"], str)
                or not 1 <= len(data["sub"]) <= 255
            ):
                raise AuthError("Invalid token claims")
            if access:
                # ID tokens cannot be repurposed as role-bearing access tokens.
                if (
                    data.get("azp")
                    not in (
                        allowed_clients
                        if allowed_clients is not None
                        else {self.settings.client_id}
                    )
                    or data.get("typ") != "Bearer"
                ):
                    raise AuthError("Invalid access-token purpose")
                roles = data.get("realm_access", {}).get("roles", [])
                if (
                    not isinstance(roles, list)
                    or len(roles) > 128
                    or any(not isinstance(role, str) or not 1 <= len(role) <= 128 for role in roles)
                ):
                    raise AuthError("Invalid role claims")
            else:
                CodeIDToken(
                    data,
                    decoded.header,
                    params={
                        # Refresh ID tokens may omit nonce; a present nonce
                        # must still match the original login (AP-01).
                        "nonce": nonce if not refresh or "nonce" in data else None,
                        "client_id": self.settings.client_id,
                        "access_token": access_token,
                    },
                ).validate(now=int(self.clock()), leeway=30)
            return data
        except AuthUnavailable:
            raise
        except Exception:
            raise AuthError("Identity token rejected") from None

    def identity(self, access, display_name):
        # ADR-0003: a default mapper must not give the login token a configured
        # downstream audience or scope. Check login, refresh and existing sessions.
        if self.settings.exchange_targets:
            audience = access.get("aud")
            audiences = audience if isinstance(audience, list) else [audience]
            scopes = access.get("scope", "")
            if not isinstance(scopes, str) or any(
                target in audiences or scope in scopes.split()
                for target, scope in self.settings.exchange_targets
            ):
                raise AuthError("Login token contains downstream rights")
        roles = frozenset(access.get("realm_access", {}).get("roles", []))
        if not roles.intersection(self.settings.admission_roles):
            raise AuthError("No application role")
        name = display_name if isinstance(display_name, str) else "Mitglied"
        return Identity(
            self.settings.issuer,
            access["sub"],
            name[:120],
            roles,
            picture_url=erp_picture_url(access.get("picture")),
        )

    async def login(self, request: Request, *, return_to: str = "/"):
        path = _return_path(return_to)
        config, _ = await self.provider()
        state, binding, verifier, nonce = (secrets.token_urlsafe(32) for _ in range(4))
        now = self.clock()
        login_state = LoginState(
            now + 300,
            self.seal({
                "binding": self.digest(binding), "verifier": verifier, "nonce": nonce,
                "return_to": path,
            }),
        )
        if not await self.store.put_login(
            self.scope, self.digest(state), login_state, now=now, limit=1000
        ):
            raise AuthUnavailable("Login capacity exhausted")
        # Authlib implements PKCE S256 and OAuth authorization parameter encoding.
        oauth = OAuth2Client(
            None,
            client_id=self.settings.client_id,
            redirect_uri=self.settings.origin + "/auth/callback",
            scope="openid profile roles",
            code_challenge_method="S256",
        )
        url, _ = oauth.create_authorization_url(
            config["authorization_endpoint"], state=state, nonce=nonce, code_verifier=verifier
        )
        response = RedirectResponse(url, status_code=303)
        response.set_cookie(
            "__Host-dhw-login",
            binding,
            secure=True,
            httponly=True,
            samesite="lax",
            max_age=300,
            path="/",
        )
        return response

    async def callback(self, request: Request):
        # Reject duplicated parameters; consume state before any external call.
        query = request.query_params
        if (
            set(query) - {"code", "state", "session_state", "iss"}
            or any(len(query.getlist(key)) != 1 for key in query)
            or not query.get("code")
            or len(query["code"]) > 8192
            or not re.fullmatch(r"[A-Za-z0-9_-]{43}", query.get("state", ""))
        ):
            raise AuthError("Invalid callback")
        if query.get("iss", self.settings.issuer) != self.settings.issuer:
            raise AuthError("Invalid callback issuer")
        row = await self.store.consume_login(self.scope, self.digest(query["state"]))
        if row is None or row.expires <= self.clock():
            raise AuthError("Expired login")
        transaction = self.unseal(row.payload)
        if not hmac.compare_digest(
            transaction["binding"], self.digest(request.cookies.get("__Host-dhw-login", ""))
        ):
            raise AuthError("Login binding mismatch")
        # AP-01: only the consumed transaction chooses the destination. Logins
        # started before this optional field existed still land on the home page.
        path = _return_path(transaction.get("return_to", "/"))
        config, _ = await self.provider()
        try:
            async with self.client() as client:
                tokens = await self.bounded_json(
                    client,
                    "POST",
                    config["token_endpoint"],
                    data={
                        "grant_type": "authorization_code",
                        "code": query["code"],
                        "redirect_uri": self.settings.origin + "/auth/callback",
                        "code_verifier": transaction["verifier"],
                    },
                    auth=(self.settings.client_id, self.secret),
                )
            access = await self.claims(
                tokens.get("access_token"), audience=self.settings.audience, access=True
            )
            identity = await self.claims(
                tokens.get("id_token"),
                audience=self.settings.client_id,
                nonce=transaction["nonce"],
                access_token=tokens["access_token"],
            )
            if access["sub"] != identity["sub"]:
                raise AuthError("Subject mismatch")
            self.identity(access, identity.get("name"))
            sid, csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
            now = self.clock()
            key = self.digest(sid)
            absolute = now + self.settings.absolute_seconds
            session = Session(
                expires=now + self.settings.idle_seconds,
                absolute=absolute,
                revision=0,
                payload=self.seal(
                    {
                        "tokens": tokens,
                        "sub": access["sub"],
                        "name": identity.get("name", "Mitglied"),
                        "nonce": transaction["nonce"],
                        "access_exp": access["exp"],
                        "csrf": csrf,
                        # AP-10: binds exchanged grants to this login, not merely
                        # to the subject; refresh replaces it. Random, no credential.
                        "generation": secrets.token_urlsafe(16),
                        "session_binding": key,
                        "scope": self.scope,
                        "absolute": absolute,
                    }
                ),
            )
            if not await self.store.put_session(self.scope, key, session, now=now, limit=1000):
                raise AuthUnavailable("Session capacity exhausted")
            response = RedirectResponse(path, status_code=303)
            response.set_cookie(
                self.settings.cookie_name,
                sid,
                secure=True,
                httponly=True,
                samesite="lax",
                path="/",
                max_age=self.settings.absolute_seconds,
            )
            response.delete_cookie(
                "__Host-dhw-login", secure=True, httponly=True, samesite="lax", path="/"
            )
            return response
        except AuthError:
            raise
        except Exception:
            raise AuthUnavailable("Login failed") from None

    async def authenticate(self, request: Request):
        # AP-10: drop this instance's binding before any await or exit; only a
        # successful CAS below binds the request again.
        self._bindings(request).pop(self._binding_marker, None)
        sid = request.cookies.get(self.settings.cookie_name, "")
        if not re.fullmatch(r"[A-Za-z0-9_-]{43}", sid):
            return None
        key = self.digest(sid)
        # AP-01: wait briefly for another worker, but never authenticate using
        # pre-refresh data. A crashed worker leaves a claim that expires normally.
        deadline = time.monotonic() + 2
        while True:
            row = await self.store.get_session(self.scope, key)
            now = self.clock()
            if row is None or min(row.expires, row.absolute) <= now:
                return None
            if row.revision >= 0:
                result = await self._authenticate_session(request, key, row, now)
                if result is not False:
                    return result
            if time.monotonic() >= deadline:
                raise AuthUnavailable("Session update in progress")
            await asyncio.sleep(0.05)

    async def _authenticate_session(self, request: Request, key: str, row: Session, now: float):
        expected = row.revision
        try:
            payload = self.unseal(row.payload)
            # AP-01: ciphertext is bound to this app and cookie; a copied
            # database row cannot masquerade as another user's session.
            if (
                not hmac.compare_digest(payload.get("session_binding", ""), key)
                or payload.get("scope") != self.scope
                or payload.get("absolute", 0) <= now
            ):
                raise AuthError("Invalid session binding")
            needs_refresh = payload["access_exp"] < now + 60
            if not isinstance(payload.get("generation"), str):
                # AP-10: sessions sealed before generations existed get one here;
                # it only becomes usable through the CAS update below, so two
                # workers cannot hand out different generations for one revision.
                payload["generation"] = secrets.token_urlsafe(16)
        except Exception:
            await self.store.delete_session(self.scope, key, expected_revision=expected)
            return None
        if needs_refresh:
            # AP-01: a committed claim removes the old token from storage before
            # exchanging it. Even cancellation or worker loss cannot replay it.
            claim = replace(row, revision=-(expected + 1), payload=b"")
            if not await self.store.replace_session(self.scope, key, expected, claim):
                return False
            expected = claim.revision
        try:
            if needs_refresh:
                access = await self._refresh_session(payload)
            else:
                access = await self.claims(
                    payload["tokens"]["access_token"], audience=self.settings.audience, access=True
                )
            principal = self.identity(access, payload["name"])
            absolute = min(row.absolute, payload["absolute"])
            if min(row.expires, absolute) <= self.clock():
                raise AuthError("Session expired")
            updated = Session(
                min(now + self.settings.idle_seconds, absolute),
                absolute,
                row.revision + 1,
                self.seal(payload),
            )
        except Exception:
            # Never invalidate a newer revision on the basis of stale claims.
            await self.store.delete_session(self.scope, key, expected_revision=expected)
            return None
        # AP-01: a logout or expiry cleanup during refresh wins; CAS never inserts.
        if not await self.store.replace_session(self.scope, key, expected, updated):
            return None if needs_refresh else False
        if needs_refresh:
            # AP-10: grants and flights of the previous generation are dead now.
            self._drop_exchanges(key, keep=payload["generation"])
        request.state.csrf = payload["csrf"]
        # Only for exchange() within this request. The subject token and sub are
        # re-read from the sealed session there, never kept on the request (AP-01).
        self._bindings(request)[self._binding_marker] = (key, payload["generation"])
        return principal

    async def _refresh_session(self, payload):
        refresh = payload["tokens"].get("refresh_token")
        if not isinstance(refresh, str) or not refresh:
            raise AuthError("Session expired")
        config, _ = await self.provider()
        async with self.client() as client:
            tokens = await self.bounded_json(
                client,
                "POST",
                config["token_endpoint"],
                data={"grant_type": "refresh_token", "refresh_token": refresh},
                auth=(self.settings.client_id, self.secret),
            )
        access = await self.claims(
            tokens.get("access_token"), audience=self.settings.audience, access=True
        )
        if access["sub"] != payload["sub"]:
            raise AuthError("Subject changed")
        if "id_token" in tokens:
            identity = await self.claims(
                tokens["id_token"], audience=self.settings.client_id, nonce=payload["nonce"],
                access_token=tokens["access_token"], refresh=True,
            )
            if identity["sub"] != payload["sub"]:
                raise AuthError("Subject changed")
        tokens.setdefault("refresh_token", refresh)
        payload["tokens"] = tokens
        payload["access_exp"] = access["exp"]
        # AP-10: every authenticated refresh is a new authorization generation,
        # even if the provider returned an identical token (roles may differ).
        payload["generation"] = secrets.token_urlsafe(16)
        return access

    def require_csrf(self, request: Request, value: str):
        if (
            request.headers.get("origin") != self.settings.origin
            or request.headers.get("sec-fetch-site") == "cross-site"
            or not value
            or not hmac.compare_digest(value, getattr(request.state, "csrf", ""))
        ):
            raise AuthError("Invalid request origin or CSRF token")

    async def exchange(self, request: Request, *, audience: str, scope: str) -> str:
        """RFC 8693: this session's access token for one downstream audience and scope.

        Server-side only, after authenticate() in the same request. The result is
        checked like any access token (signature, issuer, this app as azp, same
        person) plus an exact audience and the requested scope: a token that is
        also valid for this app or another service is no downstream grant. It is
        cached in process memory until shortly before expiry and dropped on logout.
        Keycloak needs `audience` as well as `scope`; without it the requester's own
        audience is carried over into the target token (AP-09, Keycloak 26.6).
        """
        # AP-10: reject unconfigured pairs before a cache lookup or provider I/O.
        if (
            not isinstance(audience, str)
            or not isinstance(scope, str)
            or (audience, scope) not in self.settings.exchange_targets
        ):
            raise ValueError("Exchange target not configured")
        binding = self._binding(request)
        if binding is None:
            raise AuthError("No authenticated session")
        key, generation = binding
        entry = (key, generation, audience, scope)
        # AP-01/AP-10: the binding is only a pointer. The store decides whether
        # this login generation is still live, before cache use and before any
        # provider call; this read never extends the session. The sealed session
        # is the only source of the subject token and sub.
        subject_token, subject = await self._exchange_session(key, generation)
        cached = self._exchanged.get(entry)
        if cached is not None and cached[1] > self.clock() + _EXCHANGE_RESERVE:
            return cached[0]
        flight = self._exchange_flights.get(entry)
        if flight is None:
            if len(self._exchange_tasks) >= _EXCHANGE_FLIGHTS:
                raise AuthUnavailable("Exchange capacity exhausted")
            flight = asyncio.create_task(self._exchange_flight(entry, subject_token, subject))
            self._exchange_flights[entry] = flight
            self._exchange_tasks.add(flight)
            flight.add_done_callback(self._exchange_settled)
        # AP-10: shield so one cancelled caller never cancels the shared flight
        # for the other waiters; the flight has its own total time budget.
        token = await asyncio.shield(flight)
        # AP-10: logout, refresh or expiry while waiting must win over the result.
        await self._exchange_session(key, generation)
        # AP-10 / ADR-0003: the store read above takes time, and a downstream 401
        # may have discarded exactly this grant meanwhile. Return only the grant
        # still cached for this entry, and only with the full reserve left.
        cached = self._exchanged.get(entry)
        if (
            cached is None
            or not hmac.compare_digest(cached[0], token)
            or cached[1] <= self.clock() + _EXCHANGE_RESERVE
        ):
            raise AuthError("Exchange grant no longer valid")
        return cached[0]

    def discard_exchange(
        self, request: Request, *, audience: str, scope: str, used_token: str
    ) -> None:
        """After a downstream 401/403, forget the rejected grant without retrying."""
        binding = self._binding(request)
        if binding is None:
            return
        key, generation = binding
        entry = (key, generation, audience, scope)
        cached = self._exchanged.get(entry)
        # ADR-0003: a late refusal must not evict another session's grant, a
        # newer generation or a token that a parallel request already replaced.
        if cached is not None and hmac.compare_digest(cached[0], used_token):
            del self._exchanged[entry]

    def _exchange_settled(self, task):
        # Runs before any waiter resumes, so a failed flight is never reused and
        # the next call starts a fresh one (no retry here, no cached error).
        self._exchange_tasks.discard(task)
        for entry in [e for e, t in self._exchange_flights.items() if t is task]:
            del self._exchange_flights[entry]
        if not task.cancelled():
            task.exception()  # retrieved: all callers may have been cancelled

    def _drop_exchanges(self, key, keep=None):
        """Forget grants and revoke flights of this session, except generation keep."""
        for entry in [e for e in self._exchanged if e[0] == key and e[1] != keep]:
            del self._exchanged[entry]
        for entry in [e for e in self._exchange_flights if e[0] == key and e[1] != keep]:
            del self._exchange_flights[entry]

    async def _exchange_session(self, key, generation):
        """AP-10: require the stored session of this exact login generation.

        A refresh claim (negative revision), expiry, logout, replacement or a
        refreshed generation all reject; idle touches only change the revision.
        Read-only: exchanging never extends idle or absolute lifetime (AP-01).
        """
        try:
            row = await self.store.get_session(self.scope, key)
        except Exception:
            # Store errors may name connections or rows (ASI-016). An outage is
            # no logout: nothing is dropped, cached or sent to the provider.
            raise AuthUnavailable("Session store unavailable") from None
        current = None
        try:
            if row is None or row.revision < 0:
                raise AuthError("Session changed")
            payload = self.unseal(row.payload)
            current = payload.get("generation")
            # Deadlines only after decryption: every rejection takes the same path.
            now = self.clock()
            if min(row.expires, row.absolute) <= now or payload.get("absolute", 0) <= now:
                current = None  # an expired session is terminal: drop every grant
                raise AuthError("Session expired")
            if (
                not hmac.compare_digest(payload.get("session_binding", ""), key)
                or payload.get("scope") != self.scope
                or not isinstance(current, str)
                or not hmac.compare_digest(current.encode(), generation.encode())
                # AP-10: the request's subject token is the sealed login access
                # token. Once it has expired, only authenticate() may refresh it;
                # an old request must neither exchange it nor reuse its grants.
                or type(payload.get("access_exp")) not in (int, float)
                or payload["access_exp"] <= now
                or not isinstance(payload.get("tokens"), dict)
                or not isinstance(payload["tokens"].get("access_token"), str)
                or not isinstance(payload.get("sub"), str)
            ):
                raise AuthError("Session changed")
        except AuthError:
            self._drop_exchanges(key, keep=current if isinstance(current, str) else None)
            raise AuthError("Exchange session no longer valid") from None
        return payload["tokens"]["access_token"], payload["sub"]

    async def _exchange_flight(self, entry, subject_token, subject):
        # ADR-0003: discovery, the POST and any key rotation share one budget.
        # A caller cancelling its wait must not leave an unbounded provider task.
        try:
            async with asyncio.timeout(_EXCHANGE_TIMEOUT):
                return await self._exchange_grant(entry, subject_token, subject)
        except (TimeoutError, httpx.HTTPError, ValueError, RecursionError):
            # ASI-016: HTTP and decoder exceptions can expose the request or body.
            raise AuthUnavailable("Exchange provider unavailable") from None

    async def _exchange_grant(self, entry, subject_token, subject):
        key, generation, audience, scope = entry
        # AP-10: the provider's relative expires_in counts from before the call,
        # so network latency can only shorten, never extend, the cached grant.
        started = self.clock()
        config, _ = await self.provider()
        # ADR-0003: even an issuer-relative URL is not sufficient for credentials
        # and a subject token; require the exact Keycloak endpoint for this realm.
        if config["token_endpoint"] != self.settings.issuer + "/protocol/openid-connect/token":
            raise AuthUnavailable("Untrusted exchange endpoint")
        # AP-10: discovery may have waited on the provider cache lock or the
        # network; a logout or refresh meanwhile must stop the POST itself, not
        # only its result. No retry: the caller sees AuthError.
        await self._exchange_session(key, generation)
        if self._exchange_flights.get(entry) is not asyncio.current_task():
            raise AuthError("Exchange session no longer valid")
        async with self.client() as client:
            tokens = await self.bounded_json(
                client,
                "POST",
                config["token_endpoint"],
                refusals=(400, 401, 403),
                max_bytes=_EXCHANGE_MAX_BYTES,
                data={
                    "grant_type": "urn:ietf:params:oauth:grant-type:token-exchange",
                    "subject_token": subject_token,
                    "subject_token_type": "urn:ietf:params:oauth:token-type:access_token",
                    "requested_token_type": "urn:ietf:params:oauth:token-type:access_token",
                    "audience": audience,
                    "scope": scope,
                },
                auth=(self.settings.client_id, self.secret),
            )
        # RFC 8693 §2.2.1: only a Bearer access token is a downstream grant; a
        # refresh, ID or other issued type must not be forwarded as one (AP-10).
        if (
            tokens.get("token_type") != "Bearer"
            or tokens.get("issued_token_type") != "urn:ietf:params:oauth:token-type:access_token"
        ):
            raise AuthError("Exchanged token rejected")
        token = tokens.get("access_token")
        data = await self.claims(token, audience=audience, access=True)
        audiences = data["aud"] if isinstance(data["aud"], list) else [data["aud"]]
        scopes = data.get("scope")
        if (
            any(aud not in (audience, "account") for aud in audiences)
            or data["sub"] != subject
            or not isinstance(scopes, str)
            # AP-10 / ADR-0003: one resource:action per grant. A client may not
            # know every sibling scope of the API, so reject even unknown extra
            # business scopes while allowing OIDC scopes such as profile.
            or {s for s in scopes.split() if _BUSINESS_SCOPE.fullmatch(s)} != {scope}
        ):
            raise AuthError("Exchanged token rejected")
        deadline = self._exchange_deadline(tokens.get("expires_in"), data, started)
        # AP-10: a late answer is used only if this generation is still stored
        # and the flight was not revoked meanwhile. No await separates the
        # revocation check from the cache write, and logout revokes synchronously.
        await self._exchange_session(key, generation)
        if self._exchange_flights.get(entry) is not asyncio.current_task():
            raise AuthError("Exchange session no longer valid")
        now = self.clock()
        # AP-10: the store read may have used up the reserve checked in
        # _exchange_deadline; never cache a grant that is already too short.
        if deadline <= now + _EXCHANGE_RESERVE:
            raise AuthError("Exchanged token rejected")
        if len(self._exchanged) >= 1024:
            for stale in [
                k for k, (_, exp) in self._exchanged.items() if exp <= now + _EXCHANGE_RESERVE
            ]:
                del self._exchanged[stale]
            if len(self._exchanged) >= 1024:
                self._exchanged.clear()
        self._exchanged[entry] = (token, deadline)
        return token

    def _exchange_deadline(self, expires_in, data, started):
        """AP-10: strict lifetime of an exchanged grant, checked before any caching.

        claims() keeps its 30 s leeway for login/refresh; a downstream grant gets
        none: it is minted just now by our own provider, so skew beyond a few
        seconds signals a misconfiguration or replay, not a slow clock. The
        effective deadline is the earlier of the JWT exp and the provider's
        expires_in counted from before the request, and it must still leave more
        than the reserve after the round trip, so callers never get a token that
        expires while the downstream request is in flight. Raises AuthError only.
        """
        now = self.clock()
        iat, exp, nbf = data.get("iat"), data.get("exp"), data.get("nbf")
        if (
            # bool is an int subclass; a JSON true must not count as one second.
            type(expires_in) is not int
            or not _EXCHANGE_RESERVE < expires_in <= _EXCHANGE_MAX_SECONDS
            or type(iat) is not int
            or type(exp) is not int
            or (nbf is not None and type(nbf) is not int)
            or iat > now + _EXCHANGE_IAT_SKEW
            or exp - iat > _EXCHANGE_MAX_SECONDS
            or (nbf is not None and nbf > now)
        ):
            raise AuthError("Exchanged token rejected")
        deadline = min(exp, started + expires_in)
        if deadline - now <= _EXCHANGE_RESERVE:
            raise AuthError("Exchanged token rejected")
        return deadline

    async def logout(self, request: Request, csrf_value: str | None = None):
        self.require_csrf(request, csrf_value or request.headers.get("x-csrf-token", ""))
        key = self.digest(request.cookies.get(self.settings.cookie_name, ""))
        # AP-10: revoke before the store delete so no flight resuming during it
        # can store a grant, and again after it for one stored just before.
        self._drop_exchanges(key)
        await self.store.delete_session(self.scope, key)
        self._drop_exchanges(key)
        # Explicit local logout; UI says 'Hier abmelden'. Global back-channel
        # logout is deferred, not simulated with tokens in a redirect URL.
        response = Response(status_code=204)
        response.delete_cookie(
            self.settings.cookie_name, secure=True, httponly=True, samesite="lax", path="/"
        )
        return response
