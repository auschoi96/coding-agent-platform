import pytest

from billing.plans import Plan

PLAN = Plan("usage", tiers=[(100, 10), (1000, 8), (None, 5)])


def test_first_tier():
    assert PLAN.price_for(50) == 500


def test_across_tiers():
    assert PLAN.price_for(150) == 100 * 10 + 50 * 8
    assert PLAN.price_for(2000) == 100 * 10 + 900 * 8 + 1000 * 5


def test_negative_units():
    with pytest.raises(ValueError):
        PLAN.price_for(-1)
