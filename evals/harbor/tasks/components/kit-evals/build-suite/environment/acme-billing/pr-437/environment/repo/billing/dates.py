"""Invoice dates."""
from datetime import date


def due_date(issued: date, months: int = 1) -> date:
    """The date months after issued."""
    month = issued.month - 1 + months
    return issued.replace(year=issued.year + month // 12, month=month % 12 + 1)
