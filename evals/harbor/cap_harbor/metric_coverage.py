"""Coverage of declared metrics on the gate's counted, non-canary trials."""

from __future__ import annotations

import hashlib
import json
import math
from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from typing import Any


class MetricCoverage:
    """Index attempts once. Never infer applicability from a metric appearing in a reward map."""

    def __init__(self, rows: Sequence[Any], declarations: Mapping, attr):
        self.attempts = Counter()
        self.identities = defaultdict(set)
        self.declared = defaultdict(set)
        self.unknown_scope = False
        for row in rows:
            task = attr(row, "task_name")
            self.attempts[task] += 1
            self.identities[task].add(attr(row, "task_checksum"))
        for task in self.attempts:
            specs = declarations.get(task)
            if not specs or "*" in specs:
                self.unknown_scope = True
                continue
            for name in specs:
                if name != "*":
                    self.declared[name].add(task)

    def describe(self, metric: str, scores: Mapping[str, list[float]], status: str, conflict: bool) -> str:
        """Describe this arm alone. Its gate baseline may be unrelated to the selected comparison."""
        if conflict:
            return json.dumps({"conflict": True, "eligible": None, "mean": None, "task_ids": None})
        declared = self.declared.get(metric, set())
        known = bool(declared) and not self.unknown_scope and scores.keys() <= declared
        eligible = sum(self.attempts[t] for t in declared) if known else None
        task_ids = []
        for task in sorted(scores):
            checksums = self.identities[task]
            if len(checksums) != 1 or not all(checksums):
                task_ids = None
                break
            checksum = next(iter(checksums))
            task_ids.append(hashlib.sha256(f"{task}\0{checksum}".encode()).hexdigest())
        values = [v for group in scores.values() for v in group]
        usable = status not in {"mixed_declaration", "out_of_range", "suppressed"}
        return json.dumps({
            "eligible": eligible,
            "mean": math.fsum(values) / len(values) if values and usable else None,
            "task_ids": task_ids,
        }, separators=(",", ":"), allow_nan=False)
