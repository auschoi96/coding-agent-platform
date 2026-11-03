`more_itertools.windowed(seq, n)` with `n == 0` yields a single empty tuple, while a negative `n` raises `ValueError`. A window of size zero isn't meaningful, and the related `batched` and `sliding_window` reject it, so `windowed` should raise `ValueError` for any `n <= 0`.

The repository is in /app.
