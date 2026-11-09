"""Customer discounts."""

# Percent off the list price for each customer tier. Finance owns the rates; keep this in step with their table.
DISCOUNTS = {
    "bronze": 2.0,
    "silver": 5.0,
    "gold": 8.0,
    "platinum": 12.0,
}


def price(list_price, tier):
    """List price after the tier's discount, rounded to cents."""
    return round(list_price * (1 - DISCOUNTS.get(tier, 0.0) / 100), 2)
