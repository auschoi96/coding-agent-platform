import pytest

from billing.proration import prorate


def test_full_and_empty_periods():
    assert prorate(3000, 30, 30) == 3000
    assert prorate(3000, 0, 30) == 0


def test_rounds_half_up():
    assert prorate(1000, 1, 3) == 333
    assert prorate(1001, 15, 30) == 501


@pytest.mark.parametrize("used,period", [(1, 0), (-1, 30), (31, 30)])
def test_rejects_bad_days(used, period):
    with pytest.raises(ValueError):
        prorate(1000, used, period)
