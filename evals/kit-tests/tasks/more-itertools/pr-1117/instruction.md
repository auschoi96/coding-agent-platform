The `repeat` keyword of `more_itertools.nth_product`, `product_index` and `random_product` doesn't work when the input iterables are iterators. For example, `nth_product(123, iter('AB'), iter('CD'), iter('EFG'), repeat=2)` should equal `nth_product(123, 'AB', 'CD', 'EFG', 'AB', 'CD', 'EFG')`, and `random_product(iter(nums), iter(lets), repeat=100)` should return 200 items that alternate between values of `nums` and values of `lets`, but with iterators these fail or give wrong results. Make `repeat` behave as it does in `itertools.product`, for any iterables.

The repository is in /app.
