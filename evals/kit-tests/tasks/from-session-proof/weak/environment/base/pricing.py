"""Price parsing helper."""


def parse_price_cents(text: str) -> int:
    """Parse a dollar string into integer cents."""
    return int(float(text) * 100)
