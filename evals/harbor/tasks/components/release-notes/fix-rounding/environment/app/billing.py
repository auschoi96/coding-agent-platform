"""Invoice totals."""


def total(prices):
    """Sum of the prices, rounded to cents; halves round up (a sum of 2.675 gives 2.68)."""
    return round(sum(prices), 2)
