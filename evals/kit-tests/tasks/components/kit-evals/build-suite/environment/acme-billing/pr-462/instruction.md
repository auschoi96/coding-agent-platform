When a payment is retried, `apply_discount(invoice, code)` subtracts the discount a second time, so the invoice total drops again. Applying the same code to the same invoice again should leave the total unchanged; a different valid code still applies once.

The repository is in /app.
