`more_itertools.chunked_even(iterable, n)` mishandles chunk sizes that aren't positive. With a negative `n` it fails with a confusing
`ValueError` from `itertools.islice`, and with `n == 0` it consumes items from the input before failing the same way.

Make it behave like the module's other chunking functions (`chunked`, `ichunked`, `sliced`): a negative `n` raises
`ValueError('n must be at least 0')`, and `n == 0` yields nothing. In both cases it must not consume anything from the input iterator.

The repository is in /app.
