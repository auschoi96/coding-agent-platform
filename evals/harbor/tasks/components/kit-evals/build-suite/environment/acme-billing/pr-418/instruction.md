`billing.money.round_cents(-12.345)` returns `-1234`, but a credit note of -12.345 should round to `-1235` cents, the same way 12.345 rounds to 1235 (half away from zero). Positive amounts are already right.

The repository is in /app.
