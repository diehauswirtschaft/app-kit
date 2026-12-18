"""AP-10 / ADR-0003: bounds on the exchange flight, independent of login policy."""

import asyncio

import httpx
import pytest
from test_oidc import signed_in_request

from app_kit import auth as auth_module
from app_kit.auth import AuthUnavailable

pytest_plugins = ("test_oidc",)
TARGET = {"audience": "dhw-member-api", "scope": "directory:read"}


@pytest.mark.parametrize("size", [65_536, 65_537])
async def test_exchange_limits_json_even_when_the_token_is_valid(oidc, size):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)

    async def padded(call):
        response = await provider.handle(call)
        content = response.content.ljust(size, b" ")
        return httpx.Response(200, content=content, headers={"content-type": "application/json"})

    auth.transport = httpx.MockTransport(padded)
    if size == 65_536:
        assert isinstance(await auth.exchange(current, **TARGET), str)
    else:
        with pytest.raises(AuthUnavailable):
            await auth.exchange(current, **TARGET)
        assert not auth._exchanged
    assert len(provider.exchanges) == 1


@pytest.mark.parametrize("failure", ["redirect", "transport", "invalid-json", "foreign-realm"])
async def test_exchange_never_redirects_or_exposes_provider_errors(oidc, failure):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    calls = []

    async def reject(call):
        calls.append(call.method)
        if failure == "foreign-realm":
            assert call.method == "GET"
            config = (await provider.handle(call)).json()
            config["token_endpoint"] = "https://identity.example/realms/foreign/token"
            return httpx.Response(200, json=config)
        if failure == "transport":
            raise httpx.ReadError("private diagnostic")
        if failure == "invalid-json":
            return httpx.Response(200, content=b"private diagnostic")
        return httpx.Response(307, headers={"location": "https://other.invalid/token"})

    if failure == "foreign-realm":
        auth._cache_until = 0
    auth.transport = httpx.MockTransport(reject)
    with pytest.raises(AuthUnavailable) as error:
        await auth.exchange(current, **TARGET)
    assert "private diagnostic" not in str(error.value)
    assert calls == (["GET"] if failure == "foreign-realm" else ["POST"])
    assert not auth._exchanged


async def test_exchange_rejects_another_endpoint_inside_the_issuer(oidc):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    config, _ = await auth.provider()
    config["token_endpoint"] = provider.issuer + "/other/token"
    with pytest.raises(AuthUnavailable):
        await auth.exchange(current, **TARGET)
    assert len(provider.exchanges) == 0


async def test_exchange_timeout_includes_discovery_and_frees_capacity(oidc, monkeypatch):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    assert auth_module._EXCHANGE_TIMEOUT == 5
    monkeypatch.setattr(auth_module, "_EXCHANGE_TIMEOUT", 0.05)
    auth._cache_until = 0
    entered = asyncio.Event()

    async def block_discovery(call):
        assert call.method == "GET"
        entered.set()
        await asyncio.Event().wait()

    auth.transport = httpx.MockTransport(block_discovery)
    with pytest.raises(AuthUnavailable):
        await asyncio.wait_for(auth.exchange(current, **TARGET), timeout=1)
    assert entered.is_set() and not auth._exchange_tasks and not auth._exchanged
    assert not provider.exchanges
    auth.transport = provider.transport
    assert isinstance(await auth.exchange(current, **TARGET), str)
