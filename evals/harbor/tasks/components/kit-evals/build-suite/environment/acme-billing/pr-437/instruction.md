`billing.dates.due_date(date(2026, 1, 31), months=1)` raises `ValueError: day is out of range for month`. A due date one month after January 31 should be the last day of February (February 28, or 29 in a leap year), and the same for any month that is shorter than the start date's day.

The repository is in /app.
