`more_itertools.value_chain(*args)` hides a `TypeError` raised while it is iterating one of its arguments, and emits the half-consumed iterable as if it were a single value: `list(value_chain(map(len, ['ab', 'cde', 5])))` returns `[2, 3, <map object ...>]` instead of raising `TypeError: object of type 'int' has no len()`. A `TypeError` raised while consuming an argument should propagate to the caller, as it does with `itertools.chain`. An argument that can't be iterated at all (its `iter()` raises `TypeError`) must still be emitted as a single value.

The repository is in /app.
