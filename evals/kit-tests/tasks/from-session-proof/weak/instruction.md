Fix `parse_price_cents(text)` in `/app/pricing.py`:

- Accept dollar amounts as strings with optional leading/trailing whitespace and an optional leading `$` (for example `"12.34"`, `" $9.5 "`, `"42"`).
- Convert to exact integer cents using decimal **round half up** (`"1.005"` -> `101`, `"2.675"` -> `268`), avoiding binary floating-point rounding drift.
- Reject empty, non-string, malformed, non-finite (`NaN`/`Infinity`), or negative values by raising `ValueError`.
