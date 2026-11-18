`more_itertools.one()` and `more_itertools.only()` ignore a custom `too_short` or `too_long` exception whose truth value is false (an exception class whose `__bool__` returns `False`) and raise their default `ValueError` instead. Any exception passed in must be the one raised. Also, when `too_long` is given, the default error message must not be built, because building it calls `repr()` on items: `one(items, too_long=OverflowError)` must raise `OverflowError` even if the items' `__repr__` raises.

The repository is in /app.
