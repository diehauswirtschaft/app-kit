"""Real RSA signatures with a synthetic provider and interchangeable stores."""

import asyncio
import base64
import hashlib
import hmac
import json
import secrets
import time
from dataclasses import replace
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from cryptography.fernet import Fernet
from joserfc import jwt
from joserfc.jwk import RSAKey
from starlette.requests import Request

from app_kit.auth import OIDC, AuthError, AuthUnavailable, OIDCSettings


class Provider:
    def __init__(self, client_id="fixture-web"):
        # AP-10 member-api tests need a dhw-* client for login and exchange alike.
        self.client_id = client_id
        self.now = [time.time()]
        self.key = RSAKey.generate_key(2048, private=True, parameters={"kid": "runtime-key"})
        self.issuer = "https://identity.example/realms/test"
        self.access_changes = {}
        self.id_changes = {}
        self.nonce = None
        self.challenge = None
        self.refresh_entered = asyncio.Event()
        self.resume_refresh = asyncio.Event()
        self.resume_refresh.set()
        self.omit_nonce = False
        self.refreshes = 0
        self.jwks_keys = None
        self.exchanges = []
        self.exchange_status = 200
        self.exchange_changes = {}
        self.transport = httpx.MockTransport(self.handle)

    def token(self, claims):
        return jwt.encode(
            {"alg": "RS256", "kid": self.key.as_dict(private=False)["kid"]}, claims, self.key
        )

    def tokens(self):
        base = {
            "iss": self.issuer,
            "sub": "synthetic-subject",
            "iat": int(self.now[0]),
            "exp": int(self.now[0]) + 300,
            "aud": self.client_id,
        }
        access = self.token(
            {
                **base,
                "azp": self.client_id,
                "typ": "Bearer",
                "realm_access": {"roles": ["dhw-member-role"]},
                **self.access_changes,
            }
        )
        id_claims = {
            **base,
            "nonce": self.nonce,
            "name": "Synthetic identity",
            "realm_access": {"roles": ["dhw-admin-role"]},
            **self.id_changes,
        }
        if self.omit_nonce:
            id_claims.pop("nonce", None)
        identity = self.token(id_claims)
        return {
            "access_token": access,
            "id_token": identity,
            "refresh_token": secrets.token_urlsafe(32),
            "token_type": "Bearer",
            "expires_in": 300,
        }

    async def handle(self, request):
        if request.url.path.endswith("/.well-known/openid-configuration"):
            return httpx.Response(
                200,
                json={
                    "issuer": self.issuer,
                    **{
                        key: self.issuer + "/" + value
                        for key, value in {
                            "authorization_endpoint": "auth",
                            "token_endpoint": "protocol/openid-connect/token",
                            "jwks_uri": "keys",
                        }.items()
                    },
                },
            )
        if request.url.path.endswith("/keys"):
            return httpx.Response(
                200,
                json={
                    "keys": self.jwks_keys
                    if self.jwks_keys is not None
                    else [self.key.as_dict(private=False)]
                },
            )
        if request.url.path.endswith("/token"):
            data = parse_qs(request.content.decode())
            if data["grant_type"] == ["urn:ietf:params:oauth:grant-type:token-exchange"]:
                self.exchanges.append({**data, "authorization": request.headers.get("authorization")})
                if self.exchange_status != 200:
                    return httpx.Response(self.exchange_status, json={"error": "invalid_request"})
                claims = {
                    "iss": self.issuer,
                    "sub": "synthetic-subject",
                    "iat": int(self.now[0]),
                    "exp": int(self.now[0]) + 300,
                    "aud": data["audience"][0],
                    "azp": self.client_id,
                    "typ": "Bearer",
                    "scope": "profile " + data["scope"][0],
                    "realm_access": {"roles": ["dhw-member-role"]},
                    **self.exchange_changes,
                }
                return httpx.Response(
                    200,
                    json={
                        "access_token": self.token(claims),
                        "issued_token_type": "urn:ietf:params:oauth:token-type:access_token",
                        "token_type": "Bearer",
                        "expires_in": 300,
                    },
                )
            if data["grant_type"] == ["refresh_token"]:
                self.refreshes += 1
                self.refresh_entered.set()
                await self.resume_refresh.wait()
            else:
                verifier = data["code_verifier"][0]
                calculated = (
                    base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest())
                    .rstrip(b"=")
                    .decode()
                )
                if not hmac.compare_digest(calculated, self.challenge):
                    return httpx.Response(400)
            return httpx.Response(200, json=self.tokens())
        return httpx.Response(404)


@pytest.fixture
def oidc_client_id():
    """Overridden only by the opt-in AP-10 member-api test."""
    return "fixture-web"


@pytest.fixture
def oidc(tmp_path, store_args, oidc_client_id):
    provider = Provider(oidc_client_id)
    client = tmp_path / "client"
    client.write_text(secrets.token_urlsafe(40))
    client.chmod(0o600)
    key = tmp_path / "session"
    key.write_bytes(Fernet.generate_key())
    key.chmod(0o600)
    settings = OIDCSettings(
        provider.issuer,
        oidc_client_id,
        oidc_client_id,
        "https://app.example",
        client,
        key,
        frozenset({"dhw-member-role"}),
        # Test-only grants for AP-09 and the shared AP-10 comparison fixture.
        exchange_targets=frozenset({
            ("dhw-member-api", "directory:read"),
            ("dhw-building-api", "energy:read"),
        }),
    )
    return OIDC(
        settings, **store_args, transport=provider.transport, clock=lambda: provider.now[0]
    ), provider


def request(path="/", cookie="", query="", headers=()):
    return Request(
        {
            "type": "http",
            "method": "GET",
            "scheme": "https",
            "server": ("app.example", 443),
            "client": ("127.0.0.1", 1234),
            "path": path,
            "query_string": query.encode(),
            "headers": [(b"cookie", cookie.encode()), *headers],
        }
    )


async def sign_in(auth, provider):
    response = await auth.login(request("/auth/login"))
    query = parse_qs(urlsplit(response.headers["location"]).query)
    provider.nonce = query["nonce"][0]
    assert query["code_challenge_method"] == ["S256"]
    binding = response.headers["set-cookie"].split(";")[0]
    provider.challenge = query["code_challenge"][0]
    params = "state=" + query["state"][0] + "&code=" + secrets.token_urlsafe(24)
    result = await auth.callback(request("/auth/callback", binding, params))
    assert result.headers["location"] == "/"
    cookies = result.headers.getlist("set-cookie")
    return (
        next(
            item.split(";")[0]
            for item in cookies
            if item.startswith(auth.settings.cookie_name + "=")
        ),
        params,
        binding,
    )


async def test_login_return_is_local_and_bound_to_the_consumed_state(oidc, monkeypatch):
    auth, provider = oidc
    cases = json.loads(Path(__file__).with_name("login-return.json").read_text())
    for value in [*cases["invalid"], "/" + "a" * 2048]:
        with pytest.raises(AuthError, match="^Invalid login return path$"):
            await auth.login(request(), return_to=value)

    for path in [*cases["valid"], "/" + "a" * 2047]:
        start = await auth.login(request(), return_to=path)
        query = parse_qs(urlsplit(start.headers["location"]).query)
        assert query["redirect_uri"] == ["https://app.example/auth/callback"]
        if path != "/":
            assert all(path not in values for values in query.values())
            assert path not in start.headers["set-cookie"]
        provider.nonce = query["nonce"][0]
        provider.challenge = query["code_challenge"][0]
        binding = start.headers["set-cookie"].split(";")[0]
        params = "state=" + query["state"][0] + "&code=" + secrets.token_urlsafe(24)
        result = await auth.callback(request("/auth/callback", binding, params))
        assert result.status_code == 303 and result.headers["location"] == path
        with pytest.raises(AuthError):
            await auth.callback(request("/auth/callback", binding, params))

    # A previous release could have left a login in flight during deployment.
    seal = auth.seal
    monkeypatch.setattr(auth, "seal", lambda data: seal({k: v for k, v in data.items() if k != "return_to"}))
    await sign_in(auth, provider)


async def test_mixed_public_jwks_uses_signature_key_not_encryption_key(oidc):
    auth, provider = oidc
    public = provider.key.as_dict(private=False)
    provider.jwks_keys = [
        {**public, "kid": "encryption-key", "use": "enc", "alg": "RSA-OAEP"},
        {**public, "use": "sig", "alg": "RS256", "key_ops": ["verify"]},
    ]
    cookie, _, _ = await sign_in(auth, provider)
    principal = await auth.authenticate(request(cookie=cookie))
    assert principal.roles == frozenset({"dhw-member-role"})


async def test_encryption_kid_cannot_verify_even_mathematically_valid_rs256_signature(oidc):
    auth, provider = oidc
    public = provider.key.as_dict(private=False)
    provider.jwks_keys = [
        {**public, "kid": "encryption-key", "use": "enc", "alg": "RSA-OAEP"},
        public,
    ]
    claims = {
        "iss": provider.issuer,
        "sub": "synthetic-subject",
        "iat": int(provider.now[0]),
        "exp": int(provider.now[0]) + 60,
        "aud": "fixture-web",
        "azp": "fixture-web",
        "typ": "Bearer",
    }
    token = jwt.encode({"alg": "RS256", "kid": "encryption-key"}, claims, provider.key)
    with pytest.raises(AuthError):
        await auth.claims(token, audience="fixture-web", access=True)


@pytest.mark.parametrize(
    "case",
    [
        "only-encryption",
        "duplicate-kid",
        "private-material",
        "malformed-entry",
        "wrong-key-ops",
        "unsupported-algorithm",
    ],
)
async def test_jwks_rejects_unusable_or_ambiguous_signing_material(oidc, case):
    auth, provider = oidc
    public = provider.key.as_dict(private=False)
    sets = {
        "only-encryption": [{**public, "use": "enc", "alg": "RSA-OAEP"}],
        "duplicate-kid": [public, public],
        "private-material": [provider.key.as_dict(private=True)],
        "malformed-entry": [None, public],
        "wrong-key-ops": [{**public, "key_ops": ["encrypt"]}],
        "unsupported-algorithm": [{**public, "alg": "PS256"}],
    }
    provider.jwks_keys = sets[case]
    with pytest.raises(AuthUnavailable):
        await auth.provider()


async def test_code_flow_cookie_opaque_access_roles_encrypted_and_no_replay(oidc):
    auth, provider = oidc
    cookie, params, binding = await sign_in(auth, provider)
    value = cookie.split("=", 1)[1]
    assert len(value) == 43 and "." not in value
    principal = await auth.authenticate(request(cookie=cookie))
    assert principal.roles == frozenset({"dhw-member-role"})
    row = await auth.store.get_session(auth.scope, auth.digest(value))
    assert b"access_token" not in row.payload and b"synthetic-subject" not in row.payload
    with pytest.raises(AuthError):
        await auth.callback(request("/auth/callback", binding, params))


@pytest.mark.parametrize(
    "changes",
    [
        {"iss": "https://foreign.example"},
        {"aud": "foreign"},
        {"aud": ["fixture-web", "dhw-member-api"]},
        {"scope": "openid directory:read"},
        {"azp": "foreign"},
        {"typ": "ID"},
        {"exp": 1},
        {"nbf": 9999999999},
        {"iat": 9999999999},
        {"sub": None},
        {"realm_access": {"roles": "dhw-member-role"}},
    ],
)
async def test_access_negative_claims(oidc, changes):
    auth, provider = oidc
    provider.access_changes = changes
    with pytest.raises(AuthError):
        await sign_in(auth, provider)


@pytest.mark.parametrize("changes", [{"nonce": "wrong"}, {"sub": "foreign"}, {"aud": "foreign"}])
async def test_id_nonce_subject_audience(oidc, changes):
    auth, provider = oidc
    provider.id_changes = changes
    with pytest.raises(AuthError):
        await sign_in(auth, provider)


async def test_expired_access_refresh_roles_and_revoke_on_subject_change(oidc):
    auth, provider = oidc
    cookie, _, _ = await sign_in(auth, provider)
    provider.now[0] += 301
    provider.access_changes = {"realm_access": {"roles": ["dhw-member-role", "fixture-lk"]}}
    principal = await auth.authenticate(request(cookie=cookie))
    assert "fixture-lk" in principal.roles and provider.refreshes == 1
    provider.now[0] += 301
    provider.access_changes = {"sub": "foreign"}
    assert await auth.authenticate(request(cookie=cookie)) is None
    assert await auth.authenticate(request(cookie=cookie)) is None


async def test_role_revocation_and_cookie_binding(oidc):
    auth, provider = oidc
    cookie, _, _ = await sign_in(auth, provider)
    provider.now[0] += 301
    provider.access_changes = {"realm_access": {"roles": []}}
    assert await auth.authenticate(request(cookie=cookie)) is None
    response = await auth.login(request())
    query = parse_qs(urlsplit(response.headers["location"]).query)
    with pytest.raises(AuthError):
        await auth.callback(
            request(query="state=" + query["state"][0] + "&code=" + secrets.token_urlsafe(24))
        )


async def test_concurrent_refresh_single_provider_rotation_and_key_rollover(oidc):
    auth, provider = oidc
    cookie, _, _ = await sign_in(auth, provider)
    provider.now[0] += 301
    other_worker = OIDC(auth.settings, store=auth.store, transport=provider.transport, clock=auth.clock)
    result = await asyncio.gather(
        auth.authenticate(request(cookie=cookie)), other_worker.authenticate(request(cookie=cookie))
    )
    assert all(value is not None for value in result) and provider.refreshes == 1
    provider.key = RSAKey.generate_key(
        2048, private=True, parameters={"kid": "rotated-runtime-key"}
    )
    claims = {
        "iss": provider.issuer,
        "sub": "service",
        "iat": int(provider.now[0]),
        "exp": int(provider.now[0]) + 60,
        "typ": "Bearer",
        "azp": "fixture-reader",
        "aud": "fixture-api",
    }
    accepted = await auth.claims(
        provider.token(claims),
        audience="fixture-api",
        access=True,
        allowed_clients={"fixture-reader"},
    )
    assert accepted["sub"] == "service"


async def test_logout_wins_while_refresh_in_flight(oidc):
    auth, provider = oidc
    cookie, _, _ = await sign_in(auth, provider)
    logout = request(cookie=cookie, headers=[(b"origin", b"https://app.example")])
    assert await auth.authenticate(logout) is not None
    provider.now[0] += 301
    provider.resume_refresh.clear()
    refresh = asyncio.create_task(auth.authenticate(request(cookie=cookie)))
    try:
        await asyncio.wait_for(provider.refresh_entered.wait(), 3)
        with pytest.raises(AuthError):
            await auth.logout(logout, "wrong")
        assert (await auth.logout(logout, logout.state.csrf)).status_code == 204
    finally:
        provider.resume_refresh.set()
        result = await refresh
    assert result is None
    assert await auth.authenticate(request(cookie=cookie)) is None


async def test_cancelled_refresh_never_restores_old_token(oidc):
    auth, provider = oidc
    cookie, _, _ = await sign_in(auth, provider)
    provider.now[0] += 301
    provider.resume_refresh.clear()
    refresh = asyncio.create_task(auth.authenticate(request(cookie=cookie)))
    try:
        await asyncio.wait_for(provider.refresh_entered.wait(), 3)
    finally:
        refresh.cancel()
        with pytest.raises(asyncio.CancelledError):
            await refresh
    row = await auth.store.get_session(auth.scope, auth.digest(cookie.split("=", 1)[1]))
    assert row.revision < 0 and row.payload == b""
    assert provider.refreshes == 1


@pytest.mark.parametrize("during_refresh", [False, True])
async def test_idle_expiry_is_not_extended(oidc, during_refresh):
    auth, provider = oidc
    cookie, _, _ = await sign_in(auth, provider)
    if not during_refresh:
        provider.now[0] += auth.settings.idle_seconds
        assert await auth.authenticate(request(cookie=cookie)) is None
        assert provider.refreshes == 0
        return
    provider.now[0] += 301
    provider.resume_refresh.clear()
    refresh = asyncio.create_task(auth.authenticate(request(cookie=cookie)))
    try:
        await asyncio.wait_for(provider.refresh_entered.wait(), 3)
        provider.now[0] += auth.settings.idle_seconds
    finally:
        provider.resume_refresh.set()
        result = await refresh
    assert result is None


async def test_refresh_optional_nonce_but_present_nonce_must_match(oidc):
    auth, provider = oidc
    cookie, _, _ = await sign_in(auth, provider)
    provider.now[0] += 301
    provider.omit_nonce = True
    assert await auth.authenticate(request(cookie=cookie)) is not None
    provider.now[0] += 301
    provider.omit_nonce = False
    provider.id_changes = {"nonce": "wrong"}
    assert await auth.authenticate(request(cookie=cookie)) is None


async def test_signature_algorithm_service_allowlist_and_audience(oidc):
    auth, provider = oidc
    claims = {
        "iss": provider.issuer,
        "sub": "service",
        "iat": int(provider.now[0]),
        "exp": int(provider.now[0]) + 60,
        "typ": "Bearer",
        "azp": "fixture-reader",
        "aud": "fixture-api",
        "scope": "protocols:read",
    }
    token = provider.token(claims)
    result = await auth.claims(
        token, audience="fixture-api", access=True, allowed_clients=frozenset({"fixture-reader"})
    )
    assert result["sub"] == "service"
    with pytest.raises(AuthError):
        await auth.claims(token, audience="fixture-api", access=True, allowed_clients=frozenset())
    with pytest.raises(AuthError):
        await auth.claims(token, audience="fixture-web", access=True)
    foreign = RSAKey.generate_key(2048, private=True, parameters={"kid": "runtime-key"})
    invalid = jwt.encode({"alg": "RS256", "kid": "runtime-key"}, claims, foreign)
    with pytest.raises(AuthError):
        await auth.claims(
            invalid, audience="fixture-api", access=True, allowed_clients={"fixture-reader"}
        )
    unsigned = "eyJhbGciOiJub25lIn0.e30."
    with pytest.raises(AuthError):
        await auth.claims(
            unsigned, audience="fixture-api", access=True, allowed_clients={"fixture-reader"}
        )


async def signed_in_request(auth, provider):
    cookie, _, _ = await sign_in(auth, provider)
    current = request("/", cookie)
    assert await auth.authenticate(current) is not None
    return current, cookie


async def test_exchange_downstream_token_cached_and_dropped_on_logout(oidc):
    auth, provider = oidc
    current, cookie = await signed_in_request(auth, provider)
    token = await auth.exchange(current, audience="dhw-member-api", scope="directory:read")
    call = provider.exchanges[0]
    assert call["audience"] == ["dhw-member-api"] and call["scope"] == ["directory:read"]
    assert call["subject_token_type"] == ["urn:ietf:params:oauth:token-type:access_token"]
    assert call["authorization"].startswith("Basic ")  # confidential client, never a public one
    claims = await auth.claims(token, audience="dhw-member-api", access=True)
    assert claims["sub"] == "synthetic-subject"
    # Cached per session until shortly before expiry: no exchange per request.
    again = request("/", cookie)
    await auth.authenticate(again)
    assert await auth.exchange(again, audience="dhw-member-api", scope="directory:read") == token
    assert len(provider.exchanges) == 1
    provider.now[0] += 280
    await auth.authenticate(again)
    await auth.exchange(again, audience="dhw-member-api", scope="directory:read")
    assert len(provider.exchanges) == 2
    logout = request("/auth/logout", cookie, headers=[(b"origin", b"https://app.example")])
    await auth.authenticate(logout)
    await auth.logout(logout, logout.state.csrf)
    assert auth._exchanged == {}


async def test_exchange_renews_at_reserve_before_login_refresh(oidc):
    auth, provider = oidc
    provider.now[0] = int(provider.now[0])
    current, _ = await signed_in_request(auth, provider)
    target = {"audience": "dhw-member-api", "scope": "directory:read"}
    provider.exchange_changes = {"exp": provider.now[0] + 61}
    await auth.exchange(current, **target)
    await auth.exchange(current, **target)
    assert len(provider.exchanges) == 1
    provider.now[0] += 1
    provider.exchange_changes = {}
    await auth.exchange(current, **target)
    assert len(provider.exchanges) == 2
    assert provider.refreshes == 0


async def test_downstream_refusal_discards_only_the_used_grant(oidc):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    other, _ = await signed_in_request(auth, provider)
    directory = {"audience": "dhw-member-api", "scope": "directory:read"}
    building = {"audience": "dhw-building-api", "scope": "energy:read"}
    used = await auth.exchange(current, **directory)
    await auth.exchange(other, **directory)
    await auth.exchange(current, **building)
    auth.discard_exchange(current, **directory, used_token=used)
    await auth.exchange(other, **directory)
    await auth.exchange(current, **building)
    assert len(provider.exchanges) == 3
    provider.now[0] += 1
    await auth.exchange(current, **directory)
    auth.discard_exchange(current, **directory, used_token=used)
    await auth.exchange(current, **directory)
    assert len(provider.exchanges) == 4


async def test_exchange_refusal_is_not_an_outage(oidc):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    provider.exchange_status = 400
    with pytest.raises(AuthError) as refused:
        await auth.exchange(current, audience="dhw-member-api", scope="directory:read")
    assert not isinstance(refused.value, AuthUnavailable)
    provider.exchange_status = 503
    with pytest.raises(AuthUnavailable):
        await auth.exchange(current, audience="dhw-member-api", scope="directory:read")


@pytest.mark.parametrize(
    "changes",
    [
        {"aud": ["dhw-member-api", "fixture-web"]},
        {"aud": "dhw-building-api"},
        {"sub": "somebody-else"},
        {"scope": "profile members:read"},
        {"scope": "profile directory:read directory:write"},
        {"azp": "fixture-other"},
        {"typ": "ID"},
    ],
)
async def test_exchange_rejects_tokens_that_are_no_exact_downstream_grant(oidc, changes):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    provider.exchange_changes = changes
    with pytest.raises(AuthError):
        await auth.exchange(current, audience="dhw-member-api", scope="directory:read")
    assert auth._exchanged == {}


async def test_login_only_does_not_grant_exchange(oidc):
    auth, provider = oidc
    settings = replace(auth.settings, exchange_targets=frozenset())
    login_only = OIDC(settings, store=auth.store, transport=provider.transport, clock=auth.clock)
    current, _ = await signed_in_request(login_only, provider)
    with pytest.raises(ValueError):
        await login_only.exchange(current, audience="dhw-member-api", scope="directory:read")
    assert not provider.exchanges


@pytest.mark.parametrize("targets", [
    {("dhw-member-api", "directory:read")},
    frozenset({("fixture-web", "directory:read")}),
    frozenset({("account", "directory:read")}),
    frozenset({("*", "directory:read")}),
    frozenset({("other-api", "directory:read energy:read")}),
    frozenset({("other-api",)}),
])
async def test_invalid_exchange_configuration_prevents_start(oidc, targets):
    auth, _ = oidc
    with pytest.raises(ValueError, match="Invalid exchange"):
        OIDC(replace(auth.settings, exchange_targets=targets), store=auth.store)


async def test_exchange_needs_session_and_explicit_target(oidc):
    auth, provider = oidc
    with pytest.raises(AuthError):
        await auth.exchange(request("/"), audience="dhw-member-api", scope="directory:read")
    current, _ = await signed_in_request(auth, provider)
    for audience, scope in [
        ("fixture-web", "directory:read"),
        ("account", "directory:read"),
        ("dhw-member-api", "directory read"),
        ("dhw-member-api", "energy:read"),
        ("dhw-building-api", "directory:read"),
        ("dhw-building-api", "energy-top:read"),
        ("unconfigured-api", "directory:read"),
        ("https://x", "directory:read"),
        ("dhw-member-api", ""),
    ]:
        with pytest.raises(ValueError):
            await auth.exchange(current, audience=audience, scope=scope)
    assert provider.exchanges == []
