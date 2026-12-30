"""AP-09/AP-10: directory client against a synthetic exchange and directory transport."""

import asyncio
import hmac
import json
from dataclasses import replace

import httpx
import pytest
from test_oidc import request, signed_in_request

from app_kit import directory as directory_module
from app_kit.auth import OIDC, AuthError, AuthUnavailable
from app_kit.directory import (
    DirectoryClient,
    DirectoryRejected,
    DirectoryUnavailable,
    Group,
    Member,
)

pytest_plugins = ("test_oidc",)

ORIGIN = "https://member-api.internal"
RID = "req-1"
# Synthetic, clearly fictional entries; two people share a name on purpose.
MEMBERS = [
    {"id": "m_" + "A" * 22, "given_name": "Erika", "family_name": "Beispiel"},
    {"id": "m_" + "B" * 22, "given_name": "Erika", "family_name": "Beispiel"},
    {"id": "m_" + "C" * 22, "given_name": "Max", "family_name": "Muster"},
]


def same(left, right):
    return isinstance(left, str) and isinstance(right, str) and hmac.compare_digest(left, right)


class Directory:
    """Records calls; answers with a contract-shaped response unless overridden."""

    def __init__(self, body=None, status=200, headers=None, content=None):
        self.calls = []
        self.body = {"members": MEMBERS} if body is None else body
        self.status, self.headers, self.content = status, headers or {}, content
        self.transport = httpx.MockTransport(self.handle)

    async def handle(self, call):
        self.calls.append(call)
        headers = {
            "content-type": "application/json",
            "cache-control": "no-store",
            "x-request-id": call.headers.get("x-request-id", ""),
            **self.headers,
        }
        content = self.content if self.content is not None else json.dumps(self.body).encode()
        return httpx.Response(self.status, headers=headers, content=content)


async def setup(oidc, **directory):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    upstream = Directory(**directory)
    return auth, provider, current, upstream, DirectoryClient(
        auth, origin=ORIGIN, transport=upstream.transport
    )


async def test_members_uses_only_the_exchanged_bearer_on_the_fixed_get(oidc):
    auth, provider, current, upstream, client = await setup(oidc)
    members = await client.members(current, request_id=RID)
    assert members == tuple(Member(**item) for item in MEMBERS)  # order and namesakes kept
    (call,) = upstream.calls
    assert call.method == "GET" and str(call.url) == ORIGIN + "/internal/v1/directory/members"
    token = auth._exchanged[next(iter(auth._exchanged))][0]
    assert same(call.headers["authorization"], "Bearer " + token)
    assert call.headers["x-request-id"] == RID
    assert call.headers["accept"] == "application/json"
    assert call.headers["accept-encoding"] == "identity"
    assert "cookie" not in call.headers
    assert provider.exchanges[0]["audience"] == ["dhw-member-api"]
    assert provider.exchanges[0]["scope"] == ["directory:read"]
    # No app cache: a second call asks the API again (the grant is reused).
    await client.members(current, request_id=RID)
    assert len(upstream.calls) == 2 and len(provider.exchanges) == 1
    assert "Erika" not in repr(members) and MEMBERS[0]["id"] not in repr(members)


async def test_groups_and_group_members_use_contract_paths(oidc):
    groups = {"groups": [{"key": "ag-haus", "label": "AG Haus"}]}
    _, _, current, upstream, client = await setup(oidc, body=groups)
    assert await client.groups(current, request_id=RID) == (Group("ag-haus", "AG Haus"),)
    upstream.body = {"members": MEMBERS[:1]}
    assert len(await client.group_members(current, "ug-betriebssystem", request_id=RID)) == 1
    assert [call.url.path for call in upstream.calls] == [
        "/internal/v1/directory/groups",
        "/internal/v1/directory/groups/ug-betriebssystem/members",
    ]


@pytest.mark.parametrize("origin", [
    "http://member-api.internal", "https://member-api.internal/", "https://user@member-api.internal",
    "https://member-api.internal/x", "https://member-api.internal?x=1", "https://member-api.internal#x",
    "https://member api.internal", "https://member-api.internal\\x", "https://member-api.internal\n",
    "https://Member-API.internal", "https://member-api.internal:0", " https://member-api.internal",
    "https://member-api.internal:65536", "https://member-api.internal:0443", "https://[bad",
    None,
])
async def test_only_a_fixed_explicit_https_origin(oidc, origin):
    auth, _ = oidc
    with pytest.raises(ValueError):
        DirectoryClient(auth, origin=origin)


async def test_requires_the_configured_directory_grant(oidc):
    auth, provider = oidc
    settings = replace(auth.settings, exchange_targets=frozenset({("dhw-building-api", "energy:read")}))
    other = OIDC(settings, store=auth.store, transport=provider.transport, clock=auth.clock)
    with pytest.raises(ValueError):
        DirectoryClient(other, origin=ORIGIN)
    with pytest.raises(ValueError):
        DirectoryClient(object(), origin=ORIGIN)
    assert DirectoryClient(auth, origin="https://member-api.internal:8443")


@pytest.mark.parametrize("bad", [
    {"request_id": ""}, {"request_id": "-x"}, {"request_id": "a" * 129}, {"request_id": "a b"},
    {"request_id": "a\n"}, {"request_id": 1}, {"key": "unknown"}, {"key": "../members"},
    {"key": "AG-HAUS"},
])
async def test_invalid_arguments_fail_before_any_io(oidc, bad):
    _, provider, current, upstream, client = await setup(oidc)
    with pytest.raises(ValueError):
        await client.group_members(
            current, bad.get("key", "ag-haus"), request_id=bad.get("request_id", RID)
        )
    assert provider.exchanges == [] and upstream.calls == []


async def test_no_directory_call_without_a_grant(oidc):
    auth, provider, current, upstream, client = await setup(oidc)
    with pytest.raises(AuthError):
        await client.members(request("/"), request_id=RID)  # never authenticated
    provider.exchange_status = 503
    with pytest.raises(AuthUnavailable):
        await client.members(current, request_id=RID)
    provider.exchange_status = 400
    with pytest.raises(AuthError):
        await client.members(current, request_id=RID)
    assert upstream.calls == []


@pytest.mark.parametrize("status", [400, 401, 403, 404, 500, 503, 302])
async def test_rejections_discard_exactly_the_used_grant_on_401_403(oidc, monkeypatch, status):
    auth, provider, current, upstream, client = await setup(
        oidc, status=status, content=b'{"error": {"message": "provider detail Erika"}}',
        headers={"location": ORIGIN + "/elsewhere"},
    )
    discarded = []
    original = auth.discard_exchange

    def spy(*args, **kwargs):
        discarded.append(kwargs["used_token"])
        return original(*args, **kwargs)

    monkeypatch.setattr(auth, "discard_exchange", spy)
    expected = DirectoryRejected if status in (400, 401, 403, 404) else DirectoryUnavailable
    with pytest.raises(expected) as error:
        await client.group_members(current, "ag-haus", request_id=RID)
    assert "Erika" not in str(error.value) and "detail" not in str(error.value)
    assert error.value.__cause__ is None
    assert len(upstream.calls) == 1  # no retry, no redirect
    if status in (401, 403):
        assert error.value.status == status
        (used,) = discarded
        assert same(upstream.calls[0].headers["authorization"], "Bearer " + used)
        assert auth._exchanged == {}
    else:
        assert discarded == [] and len(auth._exchanged) == 1


@pytest.mark.parametrize("change", [
    {"headers": {"cache-control": "max-age=60"}},
    {"headers": {"x-request-id": "other"}},
    {"headers": {"content-type": "text/html"}},
    {"headers": {"content-encoding": "gzip"}},
    {"headers": {"content-length": str(4 * 1024 * 1024 + 1)}},
    {"content": b"not json"},
    {"content": json.dumps({"members": MEMBERS}).encode("utf-16")},
    {"body": {"members": [*MEMBERS, {**MEMBERS[0], "family_name": "Andere"}]}},
    {"body": {"members": [{**MEMBERS[0], "given_name": "\ud800"}]}},
    {"content": b'{"members": [], "members": []}'},
    {"body": {"members": MEMBERS, "next": 1}},
    {"body": {"members": [*MEMBERS, {**MEMBERS[0], "email": "x"}]}},
    {"body": {"members": [*MEMBERS, {**MEMBERS[0], "id": "123"}]}},
    {"body": {"members": [*MEMBERS, {**MEMBERS[0], "given_name": "x" * 101}]}},
    {"body": {"members": [*MEMBERS, {**MEMBERS[0], "family_name": None}]}},
    {"body": {"members": {"0": MEMBERS[0]}}},
    {"body": [MEMBERS]},
])
async def test_invalid_responses_are_discarded_as_a_whole(oidc, change):
    auth, _, current, upstream, client = await setup(oidc, **change)
    with pytest.raises(DirectoryUnavailable) as error:
        await client.members(current, request_id=RID)
    assert "Erika" not in str(error.value) and error.value.__cause__ is None
    assert len(upstream.calls) == 1 and len(auth._exchanged) == 1


@pytest.mark.parametrize("key", ["admins", [], {}, "ag-haus"])
async def test_invalid_group_catalogue_is_discarded(oidc, key):
    body = {"groups": [{"key": "ag-haus", "label": "AG Haus"}, {"key": key, "label": "x"}]}
    _, _, current, _, client = await setup(oidc, body=body)
    with pytest.raises(DirectoryUnavailable):
        await client.groups(current, request_id=RID)


@pytest.mark.parametrize("size", [4 * 1024 * 1024, 4 * 1024 * 1024 + 1])
async def test_body_limit_holds_without_content_length(oidc, size):
    _, _, current, upstream, client = await setup(oidc)
    content = json.dumps({"members": MEMBERS}).encode().ljust(size, b" ")

    async def chunks():
        for start in range(0, len(content), 65536):
            yield content[start:start + 65536]

    async def handle(call):
        upstream.calls.append(call)
        headers = {"content-type": "application/json", "cache-control": "no-store",
                   "x-request-id": RID}
        return httpx.Response(200, headers=headers, content=chunks())

    client._transport = httpx.MockTransport(handle)
    result = client.members(current, request_id=RID)
    if size == 4 * 1024 * 1024:
        assert len(await result) == 3
    else:
        with pytest.raises(DirectoryUnavailable):
            await result


async def test_directory_timeout_covers_the_stream(oidc, monkeypatch):
    monkeypatch.setattr(directory_module, "_TIMEOUT", 0.05)
    _, _, current, upstream, client = await setup(oidc)

    async def stalled():
        yield b'{"members": '
        await asyncio.Event().wait()

    async def handle(call):
        upstream.calls.append(call)
        headers = {"content-type": "application/json", "cache-control": "no-store",
                   "x-request-id": RID}
        return httpx.Response(200, headers=headers, content=stalled())

    client._transport = httpx.MockTransport(handle)
    with pytest.raises(DirectoryUnavailable):
        await client.members(current, request_id=RID)
    assert len(upstream.calls) == 1
