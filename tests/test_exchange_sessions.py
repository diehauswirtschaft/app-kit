"""AP-10: exchange coordination per session and login generation, memory and SQLite."""

import asyncio
import hmac
from dataclasses import replace

import httpx
import pytest
from starlette.requests import Request
from test_oidc import request, signed_in_request

from app_kit import auth as auth_module
from app_kit.auth import OIDC, AuthError, AuthUnavailable

pytest_plugins = ("test_oidc",)

MEMBER = {"audience": "dhw-member-api", "scope": "directory:read"}
BUILDING = {"audience": "dhw-building-api", "scope": "energy:read"}


class Gate:
    """Holds exchange responses until released; login and refresh pass through."""

    def __init__(self, auth, provider, lifetime=300):
        self.provider, self.lifetime = provider, lifetime
        self.entered, self.release = asyncio.Event(), asyncio.Event()
        self.calls, self.answered = 0, 0
        auth.transport = httpx.MockTransport(self.handle)

    async def handle(self, call):
        exchange = call.url.path.endswith("/token") and b"token-exchange" in call.content
        if exchange:
            self.calls += 1
            self.provider.exchange_changes = {
                **self.provider.exchange_changes,
                "exp": int(self.provider.now[0]) + self.lifetime,
            }
            self.entered.set()
            await self.release.wait()
        response = await self.provider.handle(call)
        if exchange:
            self.answered += 1
        if exchange and response.status_code == 200:
            return httpx.Response(200, json={**response.json(), "expires_in": self.lifetime})
        return response


def count_checks(auth, monkeypatch):
    """Count finished store checks; a caller awaits the flight right after its check."""
    done = []
    check = auth._exchange_session

    async def counted(*args):
        result = await check(*args)
        # The flight's own store checks are no waiting caller.
        if asyncio.current_task() not in auth._exchange_tasks:
            done.append(True)
        return result

    monkeypatch.setattr(auth, "_exchange_session", counted)
    return done


async def started(gate, done=None, callers=1):
    # The provider holds the first request; wait until every caller passed its
    # store check (SQLite reads run in a thread) and so is waiting on the flight.
    async with asyncio.timeout(2):
        await gate.entered.wait()
        while done is not None and len(done) < callers:
            await asyncio.sleep(0.001)
    await asyncio.sleep(0)


def source(current):
    """The request's only binding: (session digest, login generation)."""
    (binding,) = current.state.app_kit_exchange_bindings.values()
    return binding


async def sealed(auth, current):
    row = await auth.store.get_session(auth.scope, source(current)[0])
    return auth.unseal(row.payload)


def cached(auth):
    # Count only: assertion output must never show cached credentials (ASI-006).
    return len(auth._exchanged)


def same(left, right):
    return isinstance(left, str) and isinstance(right, str) and hmac.compare_digest(left, right)


def after_answer(auth, gate, monkeypatch, nth, action):
    """Run action during the nth store read after the provider answered (no sleeps)."""
    read = auth.store.get_session
    seen = []

    async def get_session(*args):
        row = await read(*args)
        if gate.answered:
            seen.append(True)
            if len(seen) == nth:
                action()
        return row

    monkeypatch.setattr(auth.store, "get_session", get_session)


async def test_same_session_shares_one_flight(oidc, monkeypatch):
    auth, provider = oidc
    current, cookie = await signed_in_request(auth, provider)
    other = request("/", cookie)
    await auth.authenticate(other)
    gate, done = Gate(auth, provider), count_checks(auth, monkeypatch)
    first = asyncio.create_task(auth.exchange(current, **MEMBER))
    second = asyncio.create_task(auth.exchange(other, **MEMBER))
    await started(gate, done, 2)
    gate.release.set()
    # Compare without printing credentials on failure (ASI-006).
    assert same(await first, await second)
    assert gate.calls == 1 and cached(auth) == 1
    assert auth._exchange_flights == {} and auth._exchange_tasks == set()


async def test_sessions_of_same_person_never_share(oidc):
    auth, provider = oidc
    one, _ = await signed_in_request(auth, provider)
    two, _ = await signed_in_request(auth, provider)
    assert source(one)[0] != source(two)[0]
    gate = Gate(auth, provider)
    gate.release.set()
    await auth.exchange(one, **MEMBER)
    await auth.exchange(two, **MEMBER)
    assert gate.calls == 2
    assert {entry[0] for entry in auth._exchanged} == {source(one)[0], source(two)[0]}


async def test_different_targets_fly_separately(oidc):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    gate = Gate(auth, provider)
    tasks = [asyncio.create_task(auth.exchange(current, **t)) for t in (MEMBER, BUILDING)]
    await started(gate)
    gate.release.set()
    await asyncio.gather(*tasks)
    assert gate.calls == 2
    assert {entry[2:] for entry in auth._exchanged} == {
        ("dhw-member-api", "directory:read"), ("dhw-building-api", "energy:read")
    }


async def test_failure_reaches_all_waiters_and_is_not_reused(oidc, monkeypatch):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    gate, done = Gate(auth, provider), count_checks(auth, monkeypatch)
    provider.exchange_status = 503
    tasks = [asyncio.create_task(auth.exchange(current, **MEMBER)) for _ in range(2)]
    await started(gate, done, 2)
    gate.release.set()
    results = await asyncio.gather(*tasks, return_exceptions=True)
    assert all(isinstance(result, AuthUnavailable) for result in results)
    assert gate.calls == 1 and cached(auth) == 0 and auth._exchange_flights == {}
    provider.exchange_status = 200
    await auth.exchange(current, **MEMBER)
    assert gate.calls == 2 and cached(auth) == 1


async def test_cancelled_caller_does_not_cancel_waiter(oidc, monkeypatch):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    gate, done = Gate(auth, provider), count_checks(auth, monkeypatch)
    first = asyncio.create_task(auth.exchange(current, **MEMBER))
    second = asyncio.create_task(auth.exchange(current, **MEMBER))
    await started(gate, done, 2)
    first.cancel()
    gate.release.set()
    assert isinstance(await second, str)
    with pytest.raises(asyncio.CancelledError):
        await first
    assert gate.calls == 1 and cached(auth) == 1


async def test_flight_capacity_fails_fast(oidc, monkeypatch):
    auth, provider = oidc
    monkeypatch.setattr(auth_module, "_EXCHANGE_FLIGHTS", 1)
    current, _ = await signed_in_request(auth, provider)
    gate = Gate(auth, provider)
    first = asyncio.create_task(auth.exchange(current, **MEMBER))
    await started(gate)
    with pytest.raises(AuthUnavailable):
        await auth.exchange(current, **BUILDING)
    gate.release.set()
    await first
    assert gate.calls == 1
    await auth.exchange(current, **BUILDING)
    assert gate.calls == 2


async def test_late_answer_after_logout_is_discarded(oidc):
    auth, provider = oidc
    current, cookie = await signed_in_request(auth, provider)
    gate = Gate(auth, provider)
    pending = asyncio.create_task(auth.exchange(current, **MEMBER))
    await started(gate)
    (flight,) = auth._exchange_tasks
    # No caller is left to re-check: the flight alone must refuse to store.
    pending.cancel()
    logout = request("/auth/logout", cookie, headers=[(b"origin", b"https://app.example")])
    await auth.authenticate(logout)
    await auth.logout(logout, logout.state.csrf)
    gate.release.set()
    with pytest.raises(AuthError):
        await flight
    assert cached(auth) == 0 and auth._exchange_flights == {}
    with pytest.raises(AuthError):
        await auth.exchange(current, **MEMBER)
    assert gate.calls == 1


async def test_late_answer_after_refresh_is_discarded(oidc):
    auth, provider = oidc
    current, cookie = await signed_in_request(auth, provider)
    gate = Gate(auth, provider, lifetime=900)
    pending = asyncio.create_task(auth.exchange(current, **MEMBER))
    await started(gate)
    provider.now[0] += 241  # login access token is now within its refresh window
    refreshed = request("/", cookie)
    assert await auth.authenticate(refreshed) is not None
    assert provider.refreshes == 1
    assert source(refreshed)[1] != source(current)[1]
    gate.release.set()
    with pytest.raises(AuthError):
        await pending
    assert cached(auth) == 0
    # The stale request stays rejected without a provider call; the new one works.
    with pytest.raises(AuthError):
        await auth.exchange(current, **MEMBER)
    assert gate.calls == 1
    await auth.exchange(refreshed, **MEMBER)
    assert gate.calls == 2 and {entry[1] for entry in auth._exchanged} == {source(refreshed)[1]}


async def test_refresh_with_identical_token_is_new_generation(oidc):
    auth, provider = oidc
    current, cookie = await signed_in_request(auth, provider)
    issued = provider.tokens()
    provider.tokens = lambda: {**issued}
    provider.now[0] += 241
    refreshed = request("/", cookie)
    assert await auth.authenticate(refreshed) is not None
    assert provider.refreshes == 1
    # The sealed session, the only source of the subject token, holds the
    # byte-identical token; the generation still changed.
    assert same((await sealed(auth, refreshed))["tokens"]["access_token"], issued["access_token"])
    assert source(refreshed)[1] != source(current)[1]


async def test_idle_touch_keeps_generation_and_cache(oidc):
    auth, provider = oidc
    current, cookie = await signed_in_request(auth, provider)
    gate = Gate(auth, provider)
    gate.release.set()
    token = await auth.exchange(current, **MEMBER)
    before = await auth.store.get_session(auth.scope, source(current)[0])
    touched = request("/", cookie)
    await auth.authenticate(touched)
    after = await auth.store.get_session(auth.scope, source(current)[0])
    assert after.revision > before.revision
    assert source(touched)[1] == source(current)[1]
    assert same(await auth.exchange(current, **MEMBER), token)
    assert gate.calls == 1
    # Exchange only reads the store: it never extends the session (AP-01).
    provider.now[0] += 30
    await auth.exchange(current, **MEMBER)
    assert (await auth.store.get_session(auth.scope, source(current)[0])).expires == after.expires


async def test_cache_needs_live_store_session(oidc):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    gate = Gate(auth, provider)
    gate.release.set()
    await auth.exchange(current, **MEMBER)
    key = source(current)[0]
    row = await auth.store.get_session(auth.scope, key)
    # An active refresh claim elsewhere makes the cached grant unusable.
    claim = replace(row, revision=-(row.revision + 1), payload=b"")
    assert await auth.store.replace_session(auth.scope, key, row.revision, claim)
    with pytest.raises(AuthError):
        await auth.exchange(current, **MEMBER)
    assert cached(auth) == 0 and gate.calls == 1


async def test_expired_session_rejects_cache_and_provider(oidc):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    gate = Gate(auth, provider)
    gate.release.set()
    await auth.exchange(current, **MEMBER)
    provider.now[0] += auth.settings.idle_seconds + 1
    with pytest.raises(AuthError):
        await auth.exchange(current, **MEMBER)
    assert cached(auth) == 0 and gate.calls == 1


async def test_replaced_session_rejects_stale_request(oidc):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    key = source(current)[0]
    row = await auth.store.get_session(auth.scope, key)
    payload = auth.unseal(row.payload)
    payload["generation"] = "replaced-generation"
    assert await auth.store.replace_session(
        auth.scope, key, row.revision, replace(row, revision=row.revision + 1,
                                               payload=auth.seal(payload))
    )
    gate = Gate(auth, provider)
    gate.release.set()
    with pytest.raises(AuthError):
        await auth.exchange(current, **MEMBER)
    assert gate.calls == 0


async def test_legacy_session_without_generation_is_upgraded(oidc):
    auth, provider = oidc
    current, cookie = await signed_in_request(auth, provider)
    key = source(current)[0]
    row = await auth.store.get_session(auth.scope, key)
    payload = auth.unseal(row.payload)
    del payload["generation"]
    assert await auth.store.replace_session(
        auth.scope, key, row.revision, replace(row, payload=auth.seal(payload))
    )
    gate = Gate(auth, provider)
    gate.release.set()
    upgraded = request("/", cookie)
    assert await auth.authenticate(upgraded) is not None
    stored = auth.unseal((await auth.store.get_session(auth.scope, key)).payload)
    assert stored["generation"] == source(upgraded)[1]
    await auth.exchange(upgraded, **MEMBER)
    assert gate.calls == 1


async def test_logout_during_discovery_sends_no_exchange(oidc):
    auth, provider = oidc
    current, cookie = await signed_in_request(auth, provider)
    entered, release = asyncio.Event(), asyncio.Event()

    async def handle(call):
        if call.url.path.endswith("/.well-known/openid-configuration"):
            entered.set()
            await release.wait()
        return await provider.handle(call)

    auth.transport = httpx.MockTransport(handle)
    auth._cache = None  # force discovery inside the flight
    pending = asyncio.create_task(auth.exchange(current, **MEMBER))
    async with asyncio.timeout(2):
        await entered.wait()
    # authenticate() would wait on the held discovery; reuse this session's CSRF.
    logout = request("/auth/logout", cookie, headers=[(b"origin", b"https://app.example")])
    logout.state.csrf = current.state.csrf
    await auth.logout(logout, logout.state.csrf)
    release.set()
    with pytest.raises(AuthError):
        await pending
    assert provider.exchanges == [] and cached(auth) == 0


async def test_expired_login_access_token_during_discovery_sends_no_exchange(oidc):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    entered, release = asyncio.Event(), asyncio.Event()

    async def handle(call):
        if call.url.path.endswith("/.well-known/openid-configuration"):
            entered.set()
            await release.wait()
        return await provider.handle(call)

    auth.transport = httpx.MockTransport(handle)
    auth._cache = None
    pending = asyncio.create_task(auth.exchange(current, **MEMBER))
    async with asyncio.timeout(2):
        await entered.wait()
    # The session is still idle-valid, but its sealed login access token is not.
    provider.now[0] += 301
    release.set()
    with pytest.raises(AuthError):
        await pending
    assert provider.exchanges == [] and cached(auth) == 0


async def test_old_request_with_expired_login_token_is_rejected(oidc):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    gate = Gate(auth, provider, lifetime=900)
    gate.release.set()
    await auth.exchange(current, **MEMBER)
    provider.now[0] += 301
    with pytest.raises(AuthError):
        await auth.exchange(current, **MEMBER)
    # Not served and not re-exchanged; the next refresh drops the old generation.
    assert gate.calls == 1


async def test_reserve_used_up_before_cache_write_is_not_cached(oidc, monkeypatch):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    gate = Gate(auth, provider)
    gate.release.set()

    def advance():
        provider.now[0] += 240  # 300 s grant, 60 s left: no more than the reserve

    after_answer(auth, gate, monkeypatch, 1, advance)
    with pytest.raises(AuthError):
        await auth.exchange(current, **MEMBER)
    assert gate.calls == 1 and cached(auth) == 0


async def test_reserve_used_up_while_waiter_rechecks_is_not_returned(oidc, monkeypatch):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    gate = Gate(auth, provider)
    gate.release.set()

    def advance():
        provider.now[0] += 240

    # Read 1 is the flight before caching, read 2 the caller after waiting.
    after_answer(auth, gate, monkeypatch, 2, advance)
    with pytest.raises(AuthError):
        await auth.exchange(current, **MEMBER)
    assert gate.calls == 1


async def test_grant_discarded_while_waiter_rechecks_is_not_returned(oidc, monkeypatch):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    gate = Gate(auth, provider)
    gate.release.set()

    def discard():
        (token, _), = auth._exchanged.values()
        auth.discard_exchange(current, **MEMBER, used_token=token)

    after_answer(auth, gate, monkeypatch, 2, discard)
    with pytest.raises(AuthError):
        await auth.exchange(current, **MEMBER)
    assert gate.calls == 1 and cached(auth) == 0


def state_values(current):
    """Every value reachable from the request's ASGI state, flattened."""
    pending, seen = [current.scope.get("state", {})], []
    while pending:
        value = pending.pop()
        seen.append(value)
        if isinstance(value, dict):
            pending.extend(value.keys())
            pending.extend(value.values())
        elif isinstance(value, (list, tuple, set, frozenset)):
            pending.extend(value)
    return seen


async def test_request_state_holds_no_login_token_sub_or_adapter(oidc):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    payload = await sealed(auth, current)
    secrets = [payload["tokens"]["access_token"], payload["tokens"]["refresh_token"], payload["sub"]]
    values = state_values(current)
    leaked = any(
        isinstance(value, str) and any(same(value, secret) for secret in secrets)
        for value in values
    )
    assert leaked is False
    assert not any(isinstance(value, OIDC) for value in values)
    # Only digest and generation are bound; CSRF behaviour is unchanged.
    assert source(current) == (source(current)[0], payload["generation"])
    assert same(current.state.csrf, payload["csrf"])


async def test_other_adapter_on_same_session_cannot_use_binding(oidc):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    gate = Gate(auth, provider)
    gate.release.set()
    other = OIDC(auth.settings, store=auth.store, transport=auth.transport, clock=auth.clock)
    with pytest.raises(AuthError):
        await other.exchange(current, **MEMBER)
    token = await auth.exchange(current, **MEMBER)
    other.discard_exchange(current, **MEMBER, used_token=token)
    assert cached(auth) == 1 and gate.calls == 1
    # Its own authentication binds the same request for it alone.
    assert await other.authenticate(current) is not None
    assert len(current.state.app_kit_exchange_bindings) == 2
    assert same(await auth.exchange(current, **MEMBER), token)
    assert gate.calls == 1


async def test_failed_reauthentication_unbinds_request(oidc):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    gate = Gate(auth, provider)
    gate.release.set()
    await auth.exchange(current, **MEMBER)
    provider.now[0] += auth.settings.idle_seconds + 1
    assert await auth.authenticate(current) is None
    provider.now[0] -= auth.settings.idle_seconds + 1
    # The stored session would be valid again; the request is no longer bound.
    with pytest.raises(AuthError):
        await auth.exchange(current, **MEMBER)
    assert gate.calls == 1


async def test_store_outage_before_cache_hit_is_unavailable_without_side_effects(
    oidc, monkeypatch
):
    auth, provider = oidc
    current, _ = await signed_in_request(auth, provider)
    gate = Gate(auth, provider)
    gate.release.set()
    token = await auth.exchange(current, **MEMBER)
    read = auth.store.get_session

    async def broken(*args):
        raise RuntimeError("store detail with connection secret")

    monkeypatch.setattr(auth.store, "get_session", broken)
    with pytest.raises(AuthUnavailable) as outage:
        await auth.exchange(current, **MEMBER)
    assert "store detail" not in str(outage.value) and outage.value.__cause__ is None
    monkeypatch.setattr(auth.store, "get_session", read)
    # No logout, no dropped grant, no provider call: the cache serves again.
    assert cached(auth) == 1 and gate.calls == 1
    assert same(await auth.exchange(current, **MEMBER), token)


async def test_binding_is_shared_by_wrappers_of_the_same_asgi_scope(oidc):
    auth, provider = oidc
    current, cookie = await signed_in_request(auth, provider)
    gate = Gate(auth, provider)
    gate.release.set()
    wrapper = Request(current.scope)
    token = await auth.exchange(wrapper, **MEMBER)
    assert same(await auth.exchange(current, **MEMBER), token)
    # A different request with the same cookie was never authenticated.
    with pytest.raises(AuthError):
        await auth.exchange(request("/", cookie), **MEMBER)
    assert gate.calls == 1
