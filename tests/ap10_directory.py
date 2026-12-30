"""Opt-in AP-10: Python DirectoryClient against the real compiled member-api.

Set AP10_MEMBER_API to an absolute trusted dist/src. The JS adapter
tests/ap10-member-api.mjs runs as a child process; the public JWK and each
directory request (with its test target token) travel only over private
stdin/stdout pipes, never argv, environment, files or logs.
"""

import asyncio
import base64
import json
import os
from pathlib import Path

import httpx
import pytest
from test_oidc import signed_in_request

from app_kit.directory import DirectoryClient, DirectoryRejected

pytest_plugins = ("test_oidc",)

ROOT = os.environ["AP10_MEMBER_API"]  # explicit opt-in, like AP10_CASES
if not Path(ROOT).is_absolute():
    raise ValueError("AP10_MEMBER_API must be an absolute path")
ADAPTER = str(Path(__file__).with_name("ap10-member-api.mjs"))
ORIGIN = "https://member-api.internal"


@pytest.fixture
def oidc_client_id():
    # A dhw-* client for login and exchange alike; the API allowlist is set
    # independently below and never derived from token claims.
    return "dhw-test-app"


class MemberApi:
    """One real member-api in a child process, spoken to line by line."""

    def __init__(self, process):
        self.process, self.calls = process, 0
        self.lock = asyncio.Lock()

    @classmethod
    async def start(cls, provider, clients):
        process = await asyncio.create_subprocess_exec(
            "node", ADAPTER,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            # Only the opt-in path and PATH; no secret ever goes into the environment.
            env={"PATH": os.environ["PATH"], "AP10_MEMBER_API": ROOT},
        )
        api = cls(process)
        # The fixture cannot clean up the child until start() has returned.
        try:
            ready = await api.exchange({
                "publicJwk": provider.key.as_dict(private=False),
                "issuer": provider.issuer,
                "clients": clients,
            })
            if ready != {"ready": True}:
                raise RuntimeError("Invalid member-api adapter handshake")
            return api
        except BaseException:
            await api.close()
            raise

    async def exchange(self, message):
        async with self.lock:
            self.process.stdin.write(json.dumps(message).encode() + b"\n")
            await self.process.stdin.drain()
            line = await asyncio.wait_for(self.process.stdout.readline(), 10)
        if not line:
            raise RuntimeError("member-api adapter stopped")  # no child output is echoed
        return json.loads(line)

    async def handle(self, call):
        if call.url.copy_with(path="/", query=None, fragment=None) != httpx.URL(ORIGIN + "/"):
            raise ValueError("Unexpected directory origin")
        self.calls += 1
        answer = await self.exchange({
            "method": call.method,
            "path": call.url.raw_path.decode(),
            "headers": {name: value for name, value in call.headers.items() if name != "host"},
        })
        return httpx.Response(
            answer["status"], headers=answer["headers"], content=base64.b64decode(answer["body"])
        )

    async def close(self):
        if self.process.returncode is None:
            self.process.stdin.close()
            try:
                await asyncio.wait_for(self.process.wait(), 5)
            except TimeoutError:
                self.process.kill()
                await self.process.wait()


@pytest.fixture
async def apis(oidc):
    _, provider = oidc
    started = []

    async def start(clients):
        api = await MemberApi.start(provider, clients)
        started.append(api)
        return api

    yield start
    for api in started:
        await api.close()


async def test_directory_client_against_real_member_api(oidc, apis):
    auth, provider = oidc
    allowed = await apis(["dhw-test-app"])
    client = DirectoryClient(auth, origin=ORIGIN, transport=httpx.MockTransport(allowed.handle))
    current, _ = await signed_in_request(auth, provider)

    members = await client.members(current, request_id="req-members")
    assert [(m.given_name, m.family_name) for m in members] == [("Erika", "Beispiel")] * 2
    assert members[0].id != members[1].id
    assert len(await client.groups(current, request_id="req-groups")) == 6
    # Committee rule: the group role counts, even without the member role.
    committee = await client.group_members(current, "ag-haus", request_id="req-ag")
    assert len(committee) == 2
    assert len({m.id for m in committee} & {m.id for m in members}) == 1
    assert len(provider.exchanges) == 1 and allowed.calls == 3

    # No member role in the grant: API 403, exactly that grant dropped, no retry.
    provider.exchange_changes = {"realm_access": {"roles": []}}
    outsider, _ = await signed_in_request(auth, provider)
    with pytest.raises(DirectoryRejected) as denied:
        await client.members(outsider, request_id="req-403")
    assert denied.value.status == 403 and allowed.calls == 4
    assert len(auth._exchanged) == 1

    # Client not allowlisted by that API: 401 drops only the member's grant.
    foreign = await apis(["dhw-other-app"])
    other = DirectoryClient(auth, origin=ORIGIN, transport=httpx.MockTransport(foreign.handle))
    with pytest.raises(DirectoryRejected) as rejected:
        await other.members(current, request_id="req-401")
    assert rejected.value.status == 401 and foreign.calls == 1
    assert len(auth._exchanged) == 0
    provider.exchange_changes = {}
    await client.members(current, request_id="req-again")
    assert len(provider.exchanges) == 3
