"""The rehearsal opt-in fills paper orders and can never be switched on for a real venue."""

from __future__ import annotations

import pytest

from app.config import Settings

BASE = {"EXECUTION_INSTANCE_ID": "t-1", "EXECUTION_INTERNAL_TOKEN": "x" * 40}


def test_off_by_default() -> None:
    assert Settings(**BASE).EXECUTION_SIMULATED_TRUST_API_RISK is False


@pytest.mark.parametrize(
    "extra",
    [
        {"EXECUTION_MODE": "testnet"},
        {"EXECUTION_MODE": "live"},
        {"NODE_ENV": "production"},
    ],
)
def test_refused_outside_a_local_simulation(extra: dict[str, str]) -> None:
    with pytest.raises(ValueError, match="EXECUTION_SIMULATED_TRUST_API_RISK"):
        Settings(**BASE, EXECUTION_SIMULATED_TRUST_API_RISK=True, **extra)
