#!/bin/bash
# Reference solution with the fixture view's values.
python3 - <<'PY'
import re
p = '/app/pricing.py'
s = open(p).read()
new = 'DISCOUNTS = {\n' + ''.join(f'    "{k}": {v},\n' for k, v in {'bronze': 3.25, 'silver': 6.5, 'gold': 9.75, 'platinum': 14.0, 'staff': 22.5}.items()) + '}'
s = re.sub(r'DISCOUNTS = \{.*?\n\}', new, s, flags=re.S)
open(p, 'w').write(s)
PY
