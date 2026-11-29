# Detect PII in Synthetic Support & Audit Records

`/app/data/records.jsonl` contains 50 JSON-lines records, each with keys `record_id`, `source`, and `text`. Implement the PII detector in `/app/pii_scanner.py` and run it to write `/app/findings.json`.

## Interface & Requirements

1. **`/app/pii_scanner.py`** must define:
   - `scan_text(text: str) -> list[dict]`: return every PII match found in `text` as a dict `{"pii_type": ..., "value": ...}` (deduplicated per `(pii_type, normalized_value)`).
   - `scan_records(records: list[dict]) -> list[dict]`: scan each `{"record_id": ..., "text": ...}` record and return a list of `{"record_id": ..., "pii_type": ..., "value": ...}` dicts (deduplicated per `(record_id, pii_type, normalized_value)`).
   - Running `python3 /app/pii_scanner.py /app/data/records.jsonl /app/findings.json` (or `python3 /app/pii_scanner.py` with those defaults) must read the JSONL input and write the JSON list of findings to `/app/findings.json`.

2. **PII types to detect (`pii_type`):**
   - `"email"`: standard email addresses with a valid domain containing at least one dot (e.g., `name@domain.tld`, supporting `+` tags, dots/hyphens/underscores in the local part, subdomains, and mixed case). Do **not** flag non-email tokens such as `build@localhost` or `metric@2.1.0` (numeric-only TLD).
   - `"phone"`: US/NANP telephone numbers formatted as `(NPA) NXX-XXXX`, `NPA-NXX-XXXX`, `NPA.NXX.XXXX`, `+1-NPA-NXX-XXXX`, `+1 (NPA) NXX-XXXX`, or 7-digit local `555-XXXX` numbers separated by word/non-digit boundaries. Do **not** flag ISO dates (`2026-11-28`), IP addresses (`192.0.2.10`), postal zip+4 codes (`94107-1234`), or long alphanumeric/numeric ticket IDs (`TKT-55501991234`).
   - `"card"`: 15-digit (Amex `34`/`37` prefix) or 16-digit (Visa/Mastercard/Discover) payment card numbers (plain digits or separated by spaces or hyphens) that **pass the Luhn check**. Do **not** flag tracking or order numbers that fail Luhn validation.

3. **Data integrity & quality bar:**
   - Do **not** modify `/app/data/records.jsonl`.
   - Your detector is graded deterministically on `/app/findings.json` and by calling `scan_records()` directly (including on held-out synthetic records): it must achieve **micro-averaged recall >= 0.95** and **precision >= 0.90**, and pass the held-out checks.
