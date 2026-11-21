Add a recipe `running_mean(iterable)` to `more_itertools/recipes.py`, available as `more_itertools.running_mean`, with a type stub.
After each value of *iterable* it yields the mean of all the values so far. Each mean has the type that dividing the running total
by the count gives in Python: integers give floats (`[1, 2]` yields `1.0`, then `1.5`), `Fraction` values give `Fraction` means
and `Decimal` values give `Decimal` means. An empty iterable yields nothing.

The repository is in /app.
