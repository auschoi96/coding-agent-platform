from billing.money import round_cents


def test_positive_amounts():
    assert round_cents(12.345) == 1235
    assert round_cents(0.1) == 10


def test_negative_credit_notes_round_away_from_zero():
    assert round_cents(-12.345) == -1235
    assert round_cents(-0.005) == -1
