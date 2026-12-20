# Responsibility: prove an engine refuses a command meant for another exchange, and refuses to boot for an exchange it has no runtime for.
"""The venue guard, at every layer that owns a piece of it.

  UNIT       ``require_venue_match``: the whole decision table, with no HTTP in the way.
  SCHEMA     only the three known venues parse; anything else is a 422 before a handler runs.
  ROUTES     all three request bodies carry ``exchange``; a mismatch is a 409 ``VENUE_MISMATCH`` BEFORE the lookup
             or the order pipeline, so a wrongly routed command never reaches the store.
  BOOT       ``EXECUTION_VENUE`` naming an exchange this build has no runtime for refuses to construct one.
"""

from __future__ import annotations

from typing import Any

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from app.config import get_settings
from app.routers.internal import require_venue_match
from tests.conftest import auth_headers
from tests.test_submit_route_gates import post as post_submit
from tests.test_submit_route_gates import submit_body

ACCOUNT = {"tenantId": "tenant-a", "accountId": "acct-1"}
CANCEL = {**ACCOUNT, "orderId": "order-1", "clientOrderId": "client-order-1", "symbol": "BTC-USDT"}


def code_of(error: HTTPException) -> str:
    assert isinstance(error.detail, dict)
    return str(error.detail["code"])


class TestTheDecisionTable:
    @pytest.mark.parametrize("served", ["binance", "bybit", "okx"])
    def test_a_command_naming_the_served_venue_passes(self, served: str) -> None:
        require_venue_match(served, served)

    def test_the_default_venue_accepts_an_unnamed_command(self) -> None:
        require_venue_match("binance", None)

    @pytest.mark.parametrize("served", ["bybit", "okx"])
    def test_every_other_venue_refuses_an_unnamed_command_with_422(self, served: str) -> None:
        with pytest.raises(HTTPException) as refused:
            require_venue_match(served, None)
        assert refused.value.status_code == 422
        assert code_of(refused.value) == "exchange_required"

    @pytest.mark.parametrize(
        ("served", "requested"),
        [("binance", "bybit"), ("binance", "okx"), ("bybit", "binance"), ("bybit", "okx"), ("okx", "binance")],
    )
    def test_a_command_naming_another_venue_is_a_409_mismatch(self, served: str, requested: str) -> None:
        with pytest.raises(HTTPException) as refused:
            require_venue_match(served, requested)
        assert refused.value.status_code == 409
        assert code_of(refused.value) == "VENUE_MISMATCH"
        assert served in str(refused.value.detail) and requested in str(refused.value.detail)


class TestTheRoutes:
    def test_an_unnamed_account_command_still_works_on_the_default_engine(self, client: TestClient) -> None:
        response = client.post("/internal/v1/accounts/verify-credentials", headers=auth_headers(), json=ACCOUNT)
        assert response.status_code == 200

    def test_a_command_naming_the_served_venue_works(self, client: TestClient) -> None:
        response = client.post(
            "/internal/v1/accounts/verify-credentials", headers=auth_headers(), json={**ACCOUNT, "exchange": "binance"}
        )
        assert response.status_code == 200

    @pytest.mark.parametrize(
        "path",
        [
            "/internal/v1/accounts/verify-credentials",
            "/internal/v1/accounts/refresh-balances",
            "/internal/v1/accounts/reconcile",
            "/internal/v1/accounts/resync-private-stream",
        ],
    )
    def test_every_account_command_refuses_another_venue(self, client: TestClient, path: str) -> None:
        response = client.post(path, headers=auth_headers(), json={**ACCOUNT, "exchange": "bybit"})
        assert response.status_code == 409, response.text
        assert response.json()["code"] == "VENUE_MISMATCH"

    def test_cancel_refuses_another_venue_before_it_looks_the_order_up(self, client: TestClient) -> None:
        mismatch = client.post("/internal/v1/orders/cancel", headers=auth_headers(), json={**CANCEL, "exchange": "okx"})
        assert mismatch.status_code == 409
        assert mismatch.json()["code"] == "VENUE_MISMATCH"
        # The same command naming this venue gets as far as the lookup, which proves the 409 above came from the guard.
        named = client.post("/internal/v1/orders/cancel", headers=auth_headers(), json={**CANCEL, "exchange": "binance"})
        assert named.status_code == 404
        assert named.json()["code"] == "ORDER_NOT_FOUND"

    def test_submit_refuses_another_venue_and_creates_no_order(self, client: TestClient) -> None:
        refused = post_submit(client, submit_body(exchange="bybit"))
        assert refused.status_code == 409, refused.text
        assert refused.json()["code"] == "VENUE_MISMATCH"
        accepted = post_submit(client, submit_body(exchange="binance"))
        assert accepted.status_code == 200, accepted.text

    @pytest.mark.parametrize("venue", ["kraken", "BINANCE", "", "binance ", "coinbase"])
    def test_a_venue_outside_the_three_is_a_schema_refusal(self, client: TestClient, venue: str) -> None:
        response = client.post(
            "/internal/v1/accounts/verify-credentials", headers=auth_headers(), json={**ACCOUNT, "exchange": venue}
        )
        assert response.status_code == 422

    def test_the_tenant_check_still_comes_first(self, client: TestClient) -> None:
        response = client.post(
            "/internal/v1/accounts/verify-credentials",
            headers=auth_headers("tenant-b"),
            json={**ACCOUNT, "exchange": "bybit"},
        )
        assert response.status_code != 409


class TestBoot:
    @pytest.mark.parametrize("venue", ["bybit", "okx"])
    def test_a_venue_without_a_runtime_in_this_build_refuses_to_boot(
        self, monkeypatch: pytest.MonkeyPatch, venue: str
    ) -> None:
        from app.composition import ExecutionUnavailable, build_runtime

        monkeypatch.setenv("EXECUTION_VENUE", venue)
        get_settings.cache_clear()
        try:
            with pytest.raises(ExecutionUnavailable) as refused:
                build_runtime(get_settings())
        finally:
            get_settings.cache_clear()
        message = str(refused.value)
        assert f"EXECUTION_VENUE={venue} has no runtime in this build" in message
        assert "No order was sent and none will be." in message

    def test_an_unknown_venue_is_a_settings_error_not_a_default(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setenv("EXECUTION_VENUE", "kraken")
        get_settings.cache_clear()
        try:
            with pytest.raises(Exception, match="EXECUTION_VENUE"):
                get_settings()
        finally:
            get_settings.cache_clear()

    def test_the_default_engine_serves_binance(self) -> None:
        assert get_settings().EXECUTION_VENUE == "binance"
