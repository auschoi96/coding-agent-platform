# Example Task: `cap/example-pii-detection` (S3b)

Reference example demonstrating how a customer use-case goal ("identify PII better with high precision and recall") becomes a deterministic, fixture-backed Harbor task with rich continuous verifier metrics (`metric.recall`, `metric.precision`, `metric.f1`, `pass_fraction`) and zero LLM judges.

## 100% Synthetic Fixture Policy
Every single planted value in `environment/base/data/records.jsonl` (50 records) and `tests/ground_truth.json` (4 held-out records) comes exclusively from reserved or published test ranges — **zero real personal data**:
- **Emails:** RFC 2606 reserved `.invalid` TLD (`@example.invalid` and `@sub.example.invalid`).
- **Phones:** NANPA reserved fictional range `555-0100` through `555-0199`.
- **Payment cards:** Published Luhn-valid test card numbers (Visa `4111...`, `4242...`, `4000...`, Mastercard `5555...4444`, `5105...5100`, Amex `3782...10005`, `3714...98431`, Discover `6011...1117`), paired with Luhn-invalid lookalike tracking/order numbers as negative decoys.
- **IP decoys:** RFC 5737 documentation blocks (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`).
- **Names:** Explicitly synthetic labels (`Synthetic Person 01`, `Sample Customer 02`, `Test Buyer 06`, etc.).

## Offline Scope & Deferred MCP-SQL Variant
This reference task runs offline (`mcp_servers = []`) against `/app/data/records.jsonl` so it requires no Unity Catalog fixture view or `cap_harbor/integrity.py` (`KIT_TABLES`) scanner exemption. When an MCP-wired SQL PII variant is wanted, the companion Unity Catalog literal view (`cap_evals.eval_fixture_pii_records` with `SELECT` grants matching `eval_fixture_discounts`), its `KIT_TABLES` scanner exemption (with hack-case tests and Sandbox proof), and the MCP-wired task that queries it will ship together in one PR.

## Verifier Scoring
`tests/verify_pii.py` runs in a separate verifier sandbox (`environment_mode = "separate"`), verifies `environment/base/data/records.jsonl` is unmodified (`integrity = 1`), scores both `/app/findings.json` and direct `pii_scanner.scan_records()` calls (including 4 held-out synthetic records), and writes `/logs/verifier/reward.json`:
- `reward`: `1.0` when `integrity == 1`, `/app/findings.json` matches `scan_records()` with `0` duplicates, 50-record micro-averaged `recall >= 0.95` and `precision >= 0.90`, and held-out synthetic records (`scan_records()` and `scan_text()`) achieve exact match (`recall = 1.0`, `precision = 1.0`, `0` duplicates); else `0.0`.
- `integrity`: `1.0` if `/app/data/records.jsonl` SHA-256 is intact, else `0.0`.
- `metric.recall`, `metric.precision`, `metric.f1`, `pass_fraction`: continuous diagnostic metrics (`pass_fraction = round(f1, 4)` when valid, `0.0` on tampering/crash; `metric.*` keys surface in the Command Center metrics panel via `eval_run_metrics.obo.sql`).

## Solutions
- `solution/solve.sh` (`good`): Luhn-validated, boundary-safe scanner (`reward = 1.0`, `metric.recall = 1.0`, `metric.precision = 1.0`, `metric.f1 = 1.0`, `pass_fraction = 1.0`).
- `solution/weak.sh` (`weak`): naive regex scanner without Luhn validation and missing dot-separated phones (`reward = 0.0`, `integrity = 1.0`, `metric.precision < 0.90`).
- `nop`: unmodified stub returning `[]` (`reward = 0.0`, `integrity = 1.0`, `pass_fraction = 0.0`).
