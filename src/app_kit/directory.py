"""AP-09/AP-10: server-side client for the internal member directory (draft, not released).

Only for an explicitly enabled connection. The signed-in person's token is
exchanged by the authenticating OIDC instance (RFC 8693) and sent solely to
the fixed operations of contracts/internal/member-api.yaml. Nothing is cached
here and nothing is passed to a browser: the API is the source of truth.
"""

import asyncio
import json
import re
from dataclasses import dataclass, field

import httpx
from starlette.requests import Request

from .auth import OIDC

_AUDIENCE = "dhw-member-api"
_SCOPE = "directory:read"
# Closed catalogue (AP-09): a key is never free text, so no path can be injected.
GROUP_KEYS = frozenset(
    {"leitungskreis", "ag-haus", "ag-markt", "ag-strategie", "ag-gemeinschaft",
     "ug-betriebssystem"}
)
_REQUEST_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}")
_MEMBER_ID = re.compile(r"m_[A-Za-z0-9_-]{22}")
_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
_ORIGIN = re.compile(rf"https://(?:{_LABEL}\.)*{_LABEL}(?::([1-9][0-9]{{0,4}}))?")
# Local transport limits, not contract terms: bound memory and waiting time.
_MAX_BYTES = 4 * 1024 * 1024
_TIMEOUT = 10


class DirectoryError(Exception):
    """Fixed public text only: never provider bodies, tokens or personal data."""


class DirectoryRejected(DirectoryError):
    def __init__(self, status: int):
        super().__init__(f"Directory rejected the request ({status})")
        self.status = status


class DirectoryUnavailable(DirectoryError):
    pass


@dataclass(frozen=True)
class Member:
    # Neither names nor linkable app identifiers belong in logs (ASI-016).
    id: str = field(repr=False)
    given_name: str = field(repr=False)
    family_name: str = field(repr=False)


@dataclass(frozen=True)
class Group:
    key: str
    label: str


def _origin(value):
    # ASI-023: one fixed explicit HTTPS origin; requests can never choose a URL.
    match = _ORIGIN.fullmatch(value) if isinstance(value, str) else None
    if not match or (match[1] and int(match[1]) > 65535):
        raise ValueError("Explicit HTTPS directory origin required")
    return value


def _reject_duplicates(pairs):
    keys = [key for key, _ in pairs]
    if len(keys) != len(set(keys)):
        raise ValueError("duplicate key")
    return dict(pairs)


def _text(value, limit=None):
    # Escaped lone surrogates survive JSON decoding but break later UTF-8 output.
    return (
        isinstance(value, str)
        and (limit is None or len(value) <= limit)
        and not re.search(r"[\ud800-\udfff]", value)
    )


def _members(data):
    # Contract: exactly {members: [{id, given_name, family_name}]}. One bad item
    # discards the whole list; order and same-named people are kept (AP-09).
    items = data.get("members") if isinstance(data, dict) and set(data) == {"members"} else None
    if not isinstance(items, list) or not all(
        isinstance(item, dict)
        and set(item) == {"id", "given_name", "family_name"}
        and _text(item["id"])
        and _MEMBER_ID.fullmatch(item["id"])
        and _text(item["given_name"], 100)
        and _text(item["family_name"], 100)
        for item in items
    ):
        raise DirectoryUnavailable("Invalid directory response")
    # AP-09: duplicate IDs (not duplicate names) make a selection ambiguous.
    if len({item["id"] for item in items}) != len(items):
        raise DirectoryUnavailable("Invalid directory response")
    return tuple(Member(i["id"], i["given_name"], i["family_name"]) for i in items)


def _groups(data):
    items = data.get("groups") if isinstance(data, dict) and set(data) == {"groups"} else None
    if not isinstance(items, list) or not all(
        isinstance(item, dict)
        and set(item) == {"key", "label"}
        and isinstance(item["key"], str)
        and item["key"] in GROUP_KEYS
        and _text(item["label"])
        for item in items
    ):
        raise DirectoryUnavailable("Invalid directory response")
    if len({item["key"] for item in items}) != len(items):
        raise DirectoryUnavailable("Invalid directory response")
    return tuple(Group(i["key"], i["label"]) for i in items)


class DirectoryClient:
    def __init__(
        self, auth: OIDC, *, origin: str, transport: httpx.AsyncBaseTransport | None = None
    ):
        targets = getattr(getattr(auth, "settings", None), "exchange_targets", None)
        # Explicit opt-in only: the app's own closed exchange table must hold
        # exactly this grant, otherwise the connection is not enabled (AP-10).
        if not isinstance(auth, OIDC) or not isinstance(targets, frozenset) or (
            (_AUDIENCE, _SCOPE) not in targets
        ):
            raise ValueError("Directory exchange target not configured")
        self._auth = auth
        self._origin = _origin(origin)
        self._transport = transport

    async def members(self, request: Request, *, request_id: str) -> tuple[Member, ...]:
        return _members(await self._get(request, "/internal/v1/directory/members", request_id))

    async def groups(self, request: Request, *, request_id: str) -> tuple[Group, ...]:
        return _groups(await self._get(request, "/internal/v1/directory/groups", request_id))

    async def group_members(
        self, request: Request, key: str, *, request_id: str
    ) -> tuple[Member, ...]:
        if not isinstance(key, str) or key not in GROUP_KEYS:
            raise ValueError("Unknown directory group")
        path = f"/internal/v1/directory/groups/{key}/members"
        return _members(await self._get(request, path, request_id))

    async def _get(self, request, path, request_id):
        # Validate before any I/O: an invalid ID must not even trigger an exchange.
        if not isinstance(request_id, str) or not _REQUEST_ID.fullmatch(request_id):
            raise ValueError("Invalid request ID")
        # The authenticating instance and ASGI scope decide; AuthError and
        # AuthUnavailable pass unchanged. The token stays a local variable.
        token = await self._auth.exchange(request, audience=_AUDIENCE, scope=_SCOPE)
        try:
            return await self._fetch(path, request_id, token)
        except DirectoryRejected as rejected:
            if rejected.status in (401, 403):
                # ADR-0003: drop exactly this grant; no retry, no logout.
                self._auth.discard_exchange(
                    request, audience=_AUDIENCE, scope=_SCOPE, used_token=token
                )
            raise
        except DirectoryError:
            raise
        except Exception:
            # ASI-016: transport/decoder errors may carry URLs, headers or bodies.
            raise DirectoryUnavailable("Directory unavailable") from None

    async def _fetch(self, path, request_id, token):
        headers = {
            "Authorization": f"Bearer {token}",
            "X-Request-ID": request_id,
            "Accept": "application/json",
            "Accept-Encoding": "identity",
        }
        async with (
            asyncio.timeout(_TIMEOUT),
            httpx.AsyncClient(
                transport=self._transport,
                timeout=httpx.Timeout(_TIMEOUT),
                follow_redirects=False,
                trust_env=False,
            ) as client,
            client.stream("GET", self._origin + path, headers=headers) as response,
        ):
            if response.status_code in (400, 401, 403, 404):
                # The envelope is not read: fixed texts only (ASI-016).
                raise DirectoryRejected(response.status_code)
            length = response.headers.get("content-length")
            cache_control = response.headers.get("cache-control", "").split(",")
            cache = {part.strip().lower() for part in cache_control}
            if (
                response.status_code != 200
                or not re.fullmatch(
                    r"application/json(?:\s*;\s*charset=utf-8)?",
                    response.headers.get("content-type", ""),
                    re.IGNORECASE,
                )
                or response.headers.get("content-encoding", "identity").lower() != "identity"
                or "no-store" not in cache
                or response.headers.get("x-request-id") != request_id
                or (length is not None and (not length.isdigit() or int(length) > _MAX_BYTES))
            ):
                raise DirectoryUnavailable("Directory unavailable")
            body = bytearray()
            # Content-Encoding is identity only, so decoded bytes equal raw bytes.
            async for chunk in response.aiter_bytes():
                if len(body) + len(chunk) > _MAX_BYTES:
                    raise DirectoryUnavailable("Directory response too large")
                body.extend(chunk)
        return json.loads(body.decode("utf-8"), object_pairs_hook=_reject_duplicates)
