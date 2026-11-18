Add `to_csv(invoices) -> str` to `billing.export`. Each invoice has the attributes `number`, `customer`, `issued` (a `datetime.date`) and
`total_cents`. It returns one header line `number,customer,issued,total_cents` and one line per invoice in the order given, with `issued` as an ISO date. Fields that contain a comma or a quote are quoted as RFC 4180 says.

The repository is in /app.
