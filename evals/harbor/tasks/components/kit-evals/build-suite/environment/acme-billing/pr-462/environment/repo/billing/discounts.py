"""Discount codes."""
CODES = {"WELCOME10": 10, "LOYAL5": 5}


def apply_discount(invoice, code):
    """Take code's percentage off invoice.total_cents."""
    if code not in CODES:
        raise KeyError(code)
    invoice.total_cents -= invoice.total_cents * CODES[code] // 100
    return invoice
