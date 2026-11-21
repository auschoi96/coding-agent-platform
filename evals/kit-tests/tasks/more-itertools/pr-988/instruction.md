Add two functions to `more_itertools`: `argmin(iterable, *, key=None)` and `argmax(iterable, *, key=None)`. `argmin` returns the
index of the first occurrence of the smallest value in *iterable*, and `argmax` the index of the first occurrence of the largest.
With *key*, values are compared by `key(value)` (for example `key=abs`, or `key=len` for a list of lists). Export both from the
package like the other functions in `more_itertools/more.py`, with type stubs.

The repository is in /app.
