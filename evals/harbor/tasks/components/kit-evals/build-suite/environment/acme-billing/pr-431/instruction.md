Add `Plan.price_for(units: int) -> int` for plans with `tiers`, a list of `(up_to, cents_per_unit)` pairs in increasing order where the last `up_to` may be `None` (no limit). Each unit is charged at its tier's price; `price_for` returns the total in cents and raises `ValueError` for negative units.

The repository is in /app.
