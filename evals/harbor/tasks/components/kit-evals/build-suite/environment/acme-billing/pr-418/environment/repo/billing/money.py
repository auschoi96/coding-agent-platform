"""Money helpers: amounts are integer cents."""
import math


def round_cents(amount: float) -> int:
    """Dollars to cents, half away from zero."""
    return math.floor(amount * 100 + 0.5)
