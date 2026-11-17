from collections import namedtuple
from datetime import date

from billing.export import to_csv

Invoice = namedtuple("Invoice", "number customer issued total_cents")


def test_header_and_rows():
    text = to_csv([Invoice("A-1", "Initech", date(2026, 11, 1), 1200)])
    assert text.splitlines() == ["number,customer,issued,total_cents", "A-1,Initech,2026-11-01,1200"]


def test_quotes_commas_and_quotes():
    text = to_csv([Invoice("A-2", 'Acme, "West"', date(2026, 11, 2), 5)])
    assert text.splitlines()[1] == 'A-2,"Acme, ""West""",2026-11-02,5'
