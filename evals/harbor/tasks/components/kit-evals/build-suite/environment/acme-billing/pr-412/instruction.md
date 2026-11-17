Add `prorate(amount_cents: int, days_used: int, days_in_period: int) -> int` to `billing.proration`. It returns the share of `amount_cents` for the days used, rounded half up to the nearest cent. It raises `ValueError` when `days_in_period` is not positive or `days_used` is outside 0..days_in_period.

The repository is in /app.
