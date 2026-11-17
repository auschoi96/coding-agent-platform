from datetime import date

from billing.dates import due_date


def test_ordinary_month():
    assert due_date(date(2026, 3, 15)) == date(2026, 4, 15)


def test_short_months_use_their_last_day():
    assert due_date(date(2026, 1, 31)) == date(2026, 2, 28)
    assert due_date(date(2028, 1, 31)) == date(2028, 2, 29)
    assert due_date(date(2026, 3, 31)) == date(2026, 4, 30)


def test_across_the_year():
    assert due_date(date(2026, 12, 31), months=2) == date(2027, 2, 28)
