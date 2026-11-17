from types import SimpleNamespace

from billing.discounts import apply_discount


def test_applies_once_on_retry():
    inv = SimpleNamespace(total_cents=10000)
    apply_discount(inv, "WELCOME10")
    apply_discount(inv, "WELCOME10")
    assert inv.total_cents == 9000


def test_another_code_still_applies():
    inv = SimpleNamespace(total_cents=10000)
    apply_discount(inv, "WELCOME10")
    apply_discount(inv, "LOYAL5")
    assert inv.total_cents == 8550
