"""Opt-in AP-10 comparison: pass a draft via AP10_CASES, never load it in app-kit."""

import json
import os
from pathlib import Path

import httpx
import pytest
from joserfc import jwt
from joserfc.jwk import RSAKey
from test_oidc import signed_in_request

from app_kit.auth import AuthError, AuthUnavailable

pytest_plugins = ("test_oidc",)

# The proposal is not a dependency of the regular app-kit suite (AP-10).
profile = json.loads(Path(os.environ["AP10_CASES"]).read_text(encoding="utf-8"))
if profile["version"] != "1-draft.1":
    raise ValueError("Unsupported AP-10 profile")


@pytest.mark.parametrize("case", profile["cases"], ids=lambda case: case["id"])
async def test_exchange_profile(oidc, case, monkeypatch):
    auth, provider = oidc
    now = int(provider.now[0])
    provider.now[0] = now
    current, _ = await signed_in_request(auth, provider)
    fixture = profile["fixture"]
    provider.exchange_status = case.get("status", 200)
    provider.exchange_changes = {
        "scope": fixture["scope"],
        "exp": now + fixture["seconds"],
        **case.get("claims", {}),
        **{name: now + seconds for name, seconds in case.get("offsets", {}).items()},
    }
    # Change only the exchange response. The login and trusted JWKS must stay valid
    # even in the wrong-signature case (AP-01).
    original_sign = provider.token

    def sign(claims):
        claims.pop(case.get("omitClaim"), None)
        if case.get("foreignKey"):
            foreign = RSAKey.generate_key(2048, private=True)
            return jwt.encode({"alg": "RS256", "kid": "runtime-key"}, claims, foreign)
        return original_sign(claims)

    monkeypatch.setattr(provider, "token", sign)

    async def respond(request):
        response = await provider.handle(request)
        if request.url.path.endswith("/token") and response.status_code == 200:
            fields = {
                **response.json(),
                "expires_in": fixture["seconds"],
                **case.get("response", {}),
            }
            fields.pop(case.get("omitField"), None)
            return httpx.Response(200, json=fields)
        return response

    auth.transport = httpx.MockTransport(respond)
    try:
        await auth.exchange(current, audience=fixture["audience"], scope=fixture["scope"])
    except AuthError as error:
        assert isinstance(error, AuthUnavailable) == (case.get("status") == 503)
        assert len(auth._exchanged) == 0
        actual = None
    else:
        # Compare only the deadline, never credentials in assertion output (ASI-006).
        assert len(auth._exchanged) == 1
        actual = next(iter(auth._exchanged.values()))[1] - now
    assert len(provider.exchanges) == 1
    assert provider.exchanges[0]["audience"] == [fixture["audience"]]
    assert provider.exchanges[0]["scope"] == [fixture["scope"]]
    assert actual == case["expectSeconds"]
