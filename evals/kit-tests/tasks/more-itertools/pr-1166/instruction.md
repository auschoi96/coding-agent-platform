Add a function `more_itertools.subfactorial(n)` that returns the number of derangements of `n` elements: the permutations of `n`
items in which no item stays in its original position (OEIS A000166). It must agree with `ilen(derangements(range(n)))` and
return an exact integer however large the result; `subfactorial(0)` is 1.

It takes an integer only: a float, even an integral one such as `5.0`, or a string raises `TypeError`, and a negative `n` raises
`ValueError`. Export it from the package like the other functions in `more_itertools/more.py`, with a type stub.

The repository is in /app.
