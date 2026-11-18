`more_itertools.product_index(element, *args)` fails when its arguments are iterators rather than sequences: `product_index(iter(['i', 'a']), iter('snicker'), iter('snack'))` raises `TypeError` instead of returning `12`, the index of that element in the product of the inputs. Make it work for any iterables, for both the element and the input iterables.

The repository is in /app.
