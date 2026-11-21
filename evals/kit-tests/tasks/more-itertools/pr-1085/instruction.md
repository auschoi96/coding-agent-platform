`more_itertools.powerset_of_sets(iterable)` always yields `set` objects. Add a keyword-only parameter `baseset` (default `set`, which
keeps today's behavior) that sets the type of every subset it yields: with `baseset=frozenset`, each yielded subset is a
`frozenset`, so the subsets can themselves be members of a set.

The repository is in /app.
