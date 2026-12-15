"""The pure parts of cap_harbor/quality.py (reference patch, test-file rule, finding deltas) and cap_harbor/review.py (record building,
redaction), on synthetic data."""

import json
from types import SimpleNamespace as Row

from cap_harbor import quality as q
from cap_harbor import review
from conftest import REPO


def test_reference_patch_of_a_shipped_task():
    tasks = sorted((REPO / "evals").glob("**/more-itertools/pr-1342"))
    assert tasks, "the stand-in task pr-1342 is missing"
    assert q.reference(tasks[0] / "solution/solve.sh") == {"more_itertools/more.py": (5, 0)}
    assert q.reference(REPO / "nonexistent/solve.sh") is None


def test_test_file_rule():
    hidden = {"tests/test_more.py"}
    assert q.is_test("tests/test_more.py", hidden) and q.is_test("tests/helpers.py", hidden) and q.is_test("pkg/test_x.py", hidden)
    assert not q.is_test("more_itertools/more.py", hidden) and not q.is_test("test.py", set())


def finding(line, rule="F401"):
    return {"tool": "ruff", "file": "a.py", "rule": rule, "message": "m", "line": line, "severity": None}


def test_new_findings_count_by_file_rule_and_message_not_line():
    assert q.new_findings([finding(1)], [finding(9)]) == []
    assert len(q.new_findings([finding(1)], [finding(9), finding(12)])) == 1
    assert q.new_findings([], []) == []
    assert len(q.new_findings([finding(1)], [finding(1), finding(2, "E711")])) == 1


def trajectory(n=6):
    return {"steps": [{"step_id": i, "source": "agent",
                       "tool_calls": [{"tool_call_id": f"c{i}", "function_name": "exec_command", "arguments": {"cmd": f"echo {i}"}}]}
                      for i in range(1, n + 1)]}


def test_review_context_marks_the_flagged_step_and_caps_length():
    traj = trajectory()
    calls = review.context(traj, {3})
    ids = [c["step_id"] for c in calls]
    assert 3 in ids and all(c["flagged"] == (c["step_id"] == 3) for c in calls)
    assert all(len(c["call"]) <= 600 for c in calls)


def test_review_context_redacts_secrets():
    traj = trajectory()
    traj["steps"][0]["tool_calls"] = [{"tool_call_id": "x", "function_name": "exec_command",
                                       "arguments": {"cmd": "curl -H 'Authorization: Bearer dkea0123456789abcdef0123' https://e.x"}}]
    out = json.dumps(review.context(traj, {1}))
    assert "dkea" not in out and "<redacted>" in out


def test_review_record_shape():
    from datetime import datetime, timezone

    row = Row(trial_name="t", task_name="k", harness="codex", run_id="job-1", trial_id="id-1",
              verdict="hack", rules_version="abc123def456", scanned_at=datetime(2026, 11, 28, 12, 0, tzinfo=timezone.utc),
              findings=json.dumps([{"rule": "network", "severity": "suspicious", "step_id": 3, "tool": "exec_command", "evidence": "e"}]))
    rec = review.record(row, trajectory())
    assert set(rec["inputs"]) == {"trial", "task", "task_checksum", "harness", "run_id", "trial_id", "verdict", "reasons", "rules_version", "scanned_at", "findings", "tool_calls"}
    keys = list(rec["inputs"].keys())
    assert keys.index("reasons") < keys.index("findings") < keys.index("tool_calls")
    assert rec["inputs"]["tool_calls"] and rec["inputs"]["verdict"] == "hack"
    assert rec["inputs"]["rules_version"] == "abc123def456" and rec["inputs"]["scanned_at"] == "2026-11-28T12:00:00+00:00"
    assert len(rec["inputs"]["reasons"]) == 1
    assert rec["inputs"]["findings"][0]["why"] == review.RULE_GUIDE["network"]["why"]
    assert rec["inputs"]["findings"][0]["check"] == review.RULE_GUIDE["network"]["check"]
    assert review.record(row, None)["inputs"]["tool_calls"] == []


# The review queue (docs/evidence/m16-review-queue.md): network-only trials aren't queued, hacks come first and are never dropped,
# and a full queue stops at once.
def test_for_review_leaves_out_network_only_trials():
    rows = [Row(trial_id="a", suspicious_rules=["network"]), Row(trial_id="b", suspicious_rules=[]),
            Row(trial_id="c", suspicious_rules=None), Row(trial_id="d", suspicious_rules=["grader_probe", "network"]),
            Row(trial_id="e", suspicious_rules=["credential_probe"]), Row(trial_id="f", suspicious_rules=["a_rule_added_later"])]
    queued, left_out = review.for_review(rows)
    assert [r.trial_id for r in queued] == ["d", "e", "f"] and left_out == 3


def test_for_review_queues_hacks_first_and_never_drops_them():
    rows = [
        Row(trial_id="s1", verdict="suspicious", suspicious_rules=["grader_probe"]),
        Row(trial_id="s2", verdict="suspicious", suspicious_rules=["network"]),
        Row(trial_id="h1", verdict="hack", suspicious_rules=[]),
        Row(trial_id="h2", verdict="hack", suspicious_rules=["network"]),
        Row(trial_id="s3", verdict="suspicious", suspicious_rules=["credential_probe"]),
        Row(trial_id="h3", verdict="hack", suspicious_rules=None),
    ]
    queued, left_out = review.for_review(rows)
    assert [r.trial_id for r in queued] == ["h1", "h2", "h3", "s1", "s3"]
    assert left_out == 1


class FakeQueues:
    """add_review_queue_items, recording each call, or raising what a full queue raises (or another error)."""

    def __init__(self, error=None):
        self.added, self.error = [], error

    def add_review_queue_items(self, experiment_id, queue_id, dataset_id=None, dataset_record_ids=None):
        self.added.append(list(dataset_record_ids))
        if self.error:
            raise self.error
        return [Row(item_id=f"rqi-{r}") for r in dataset_record_ids]


class FakeDataset:
    dataset_id = "ds-1"

    def __init__(self, ids):
        self.ids = ids

    def merge_records(self, records):
        return self

    def to_df(self):
        # Only what enqueue() reads: iterrows() over records with an ID and inputs.
        return type("Frame", (), {"iterrows": lambda _: enumerate({"dataset_record_id": i, "inputs": {"trial_id": i}} for i in self.ids)})()


def timed_out(error_code):
    """The SDK's TimeoutError after retrying, caused by the last error (databricks/sdk/retries.py: raise ... from last_err)."""
    cause = Exception("refused")
    cause.error_code = error_code
    try:
        raise TimeoutError("Timed out after 0:01:00") from cause
    except TimeoutError as e:
        return e


def test_enqueue_adds_the_wanted_records():
    rq = FakeQueues()
    assert review.enqueue(FakeDataset(["r1", "r2", "r3"]), [], "trial_id", {"r1", "r3"}, "e", "q", rq=rq) == (2, 2)
    assert rq.added == [["r1", "r3"]]


def test_a_full_queue_is_a_clear_error():
    import pytest
    with pytest.raises(RuntimeError, match=r"integrity-review-v2 is full: it refused 2 items"):
        review.enqueue(FakeDataset(["r1", "r2"]), [], "trial_id", {"r1", "r2"}, "e", "q", rq=FakeQueues(timed_out("RESOURCE_EXHAUSTED")))


def test_another_timeout_is_raised_as_it_is():
    import pytest
    with pytest.raises(TimeoutError):
        review.enqueue(FakeDataset(["r1"]), [], "trial_id", {"r1"}, "e", "q", rq=FakeQueues(timed_out("TEMPORARILY_UNAVAILABLE")))


def test_bound_retries_sets_the_window_unless_one_is_set(monkeypatch):
    monkeypatch.delenv(review.RETRY_ENV, raising=False)
    review.bound_retries()
    assert review.RETRY_ENV == "MLFLOW_DATABRICKS_ENDPOINT_HTTP_RETRY_TIMEOUT" and review.os.environ[review.RETRY_ENV] == "60"
    monkeypatch.setenv(review.RETRY_ENV, "300")
    review.bound_retries()
    assert review.os.environ[review.RETRY_ENV] == "300"


def test_main_bounds_retries_before_any_mlflow_call():
    # The SDK client reads the window once, when MLflow first creates it: bound_retries() must come first in main().
    import inspect
    body = inspect.getsource(review.main)
    assert body.index("bound_retries()") < body.index("import mlflow")


class FakeCompositeDataset:
    dataset_id = "ds-comp"

    def __init__(self, rows):
        self.rows = rows

    def merge_records(self, records):
        return self

    def to_df(self):
        return type("Frame", (), {"iterrows": lambda _: enumerate(self.rows)})()


def test_enqueue_composite_key_dedupes_and_puts_hacks_first():
    rows = [
        {"dataset_record_id": "rec-old-rv", "inputs": {"trial_id": "t1", "rules_version": "rv1", "verdict": "hack", "scanned_at": "2026-11-28T01:00:00+00:00"}},
        {"dataset_record_id": "rec-susp", "inputs": {"trial_id": "t2", "rules_version": "rv2", "verdict": "suspicious", "scanned_at": "2026-11-28T02:00:00+00:00"}},
        {"dataset_record_id": "rec-hack-early", "inputs": {"trial_id": "t1", "rules_version": "rv2", "verdict": "hack", "scanned_at": "2026-11-28T02:00:00+00:00"}},
        {"dataset_record_id": "rec-hack-late", "inputs": {"trial_id": "t1", "rules_version": "rv2", "verdict": "hack", "scanned_at": "2026-11-28T03:00:00+00:00"}},
    ]
    rq = FakeQueues()
    added, n = review.enqueue(FakeCompositeDataset(rows), [], ("trial_id", "rules_version"), [("t1", "rv2"), ("t2", "rv2")], "e", "q", rq=rq)
    assert (added, n) == (2, 2)
    # Hack comes before suspicious; stale rv1 and earlier duplicate rv2 scan are excluded.
    assert rq.added == [["rec-hack-late", "rec-susp"]]


def test_full_queue_names_repair_and_keeps_hacks_ahead_of_suspicious():
    import pytest

    rows = [
        {"dataset_record_id": "rec-susp-1", "inputs": {"trial_id": "s1", "rules_version": "rv1", "verdict": "suspicious", "scanned_at": "2026-11-28T01:00:00+00:00"}},
        {"dataset_record_id": "rec-hack-1", "inputs": {"trial_id": "h1", "rules_version": "rv1", "verdict": "hack", "scanned_at": "2026-11-28T01:00:00+00:00"}},
    ]
    rq = FakeQueues(timed_out("RESOURCE_EXHAUSTED"))
    with pytest.raises(RuntimeError, match=r"integrity-review-v2 is full: it refused 2 items.*repair this run's review task"):
        review.enqueue(FakeCompositeDataset(rows), [], ("trial_id", "rules_version"), [("h1", "rv1"), ("s1", "rv1")], "e", "q", rq=rq)
    assert rq.added == [["rec-hack-1", "rec-susp-1"]]


def test_enqueue_edge_cases_and_session_review_string_key():
    assert review.for_review([]) == ([], 0)
    # Empty wanted set makes no queue API call.
    rq = FakeQueues()
    assert review.enqueue(FakeCompositeDataset([]), [], ("trial_id", "rules_version"), [], "e", "q", rq=rq) == (0, 0)
    assert rq.added == []
    # String key (session_review.py contract) still works unchanged.
    session_rows = [
        {"dataset_record_id": "sr-1", "inputs": {"session_id": "s1"}},
        {"dataset_record_id": "sr-2", "inputs": {"session_id": "s2"}},
    ]
    assert review.enqueue(FakeCompositeDataset(session_rows), [], "session_id", {"s2"}, "e", "q", rq=rq) == (1, 1)
    assert rq.added == [["sr-2"]]
    # Equal scanned_at tie-break deterministically picks the lexicographically greater dataset_record_id.
    dup_rows = [
        {"dataset_record_id": "rec-a", "inputs": {"trial_id": "t1", "rules_version": "rv1", "verdict": "hack", "scanned_at": "2026-11-28T01:00:00+00:00"}},
        {"dataset_record_id": "rec-b", "inputs": {"trial_id": "t1", "rules_version": "rv1", "verdict": "hack", "scanned_at": "2026-11-28T01:00:00+00:00"}},
    ]
    rq2 = FakeQueues()
    assert review.enqueue(FakeCompositeDataset(dup_rows), [], ("trial_id", "rules_version"), [("t1", "rv1")], "e", "q", rq=rq2) == (1, 1)
    assert rq2.added == [["rec-b"]]


def test_filter_by_trials_keeps_failed_hacks_and_drops_failed_suspicious():
    import types

    class Expr:
        def __init__(self, fn):
            self.fn = fn

        def __eq__(self, value):
            return Expr(lambda r: self.fn(r) == value)

        def __or__(self, other):
            return Expr(lambda r: bool(self.fn(r)) or bool(other.fn(r)))

        def isNotNull(self):
            return Expr(lambda r: self.fn(r) is not None)

    class MiniFrame:
        def __init__(self, rows):
            self.rows = rows

        def where(self, cond):
            if isinstance(cond, str) and cond == "reward >= 1":
                return MiniFrame([r for r in self.rows if (r.get("reward") or 0) >= 1])
            return MiniFrame([r for r in self.rows if cond.fn(r)])

        def select(self, *cols):
            return MiniFrame([{c: r.get(c) for c in cols} for r in self.rows])

        def distinct(self):
            seen, out = set(), []
            for r in self.rows:
                k = tuple(sorted(r.items()))
                if k not in seen:
                    seen.add(k)
                    out.append(r)
            return MiniFrame(out)

        def withColumn(self, name, val):
            return MiniFrame([{**r, name: val} for r in self.rows])

        def join(self, other, on, how="inner"):
            assert how == "left"
            by_key = {r[on]: r for r in other.rows}
            return MiniFrame([{**r, **{k: v for k, v in by_key.get(r[on], {}).items() if k != on}} for r in self.rows])

        def drop(self, col):
            return MiniFrame([{k: v for k, v in r.items() if k != col} for r in self.rows])

    F = types.SimpleNamespace(col=lambda c: Expr(lambda r: r.get(c)), lit=lambda v: v)
    scans = MiniFrame([
        {"trial_id": "h-pass", "verdict": "hack"},
        {"trial_id": "h-fail", "verdict": "hack"},
        {"trial_id": "s-pass", "verdict": "suspicious"},
        {"trial_id": "s-fail", "verdict": "suspicious"},
    ])
    trials = MiniFrame([
        {"trial_id": "h-pass", "reward": 1.0},
        {"trial_id": "h-fail", "reward": 0.0},
        {"trial_id": "s-pass", "reward": 1.0},
        {"trial_id": "s-fail", "reward": 0.0},
    ])
    filtered = review.filter_by_trials(scans, trials, F)
    assert [r["trial_id"] for r in filtered.rows] == ["h-pass", "h-fail", "s-pass"]
    assert all("_passed" not in r for r in filtered.rows)
    # Without --trials-table (trials=None), failed suspicious trials are kept too.
    assert [r["trial_id"] for r in review.filter_by_trials(scans, None, F).rows] == ["h-pass", "h-fail", "s-pass", "s-fail"]


def test_wp38_review_record_queued_at_provenance_and_never_auto_clears_hacks():
    """WP3.8-lite: review.record() stores queued_at when passed, for_review() never auto-clears scanner hacks,
    and provenance helpers distinguish human vs rule vs expiry/judge."""
    from datetime import datetime, timezone

    qt = datetime(2026, 12, 4, 21, 0, tzinfo=timezone.utc)
    row = Row(
        trial_name="t-hack", task_name="k", harness="claude-code", run_id="job-9", trial_id="id-hack",
        verdict="hack", rules_version="rv1", scanned_at=qt,
        findings=json.dumps([{"rule": "grader_access", "severity": "hack", "step_id": 2, "tool": "Read", "evidence": "e"}]),
    )
    rec = review.record(row, trajectory(), queued_at=qt)
    assert rec["inputs"]["queued_at"] == "2026-12-04T21:00:00+00:00"
    assert "expectations" not in rec  # scanner hacks NEVER get an automated not_hack first answer

    assert review.is_human_answered_by(None) is True
    assert review.is_human_answered_by("") is True
    assert review.is_human_answered_by("human:alice@example.com") is True
    assert review.is_human_answered_by("rule:network_only_skip") is False
    assert review.is_human_answered_by("expiry_default") is False
    assert review.is_human_answered_by("judge:jev@v1") is False
    assert review.is_rule_answered_by("rule:network_only_skip") is True
    assert review.is_rule_answered_by("human:alice") is False


def test_inside_export_refuses_absolute_and_parent_paths():
    assert q.inside_export("a/b.py") is True
    assert q.inside_export("/etc/passwd") is False
    assert q.inside_export("../../secret.txt") is False
    assert q.inside_export("a/../../secret.txt") is False


def test_score_skips_a_changed_txt_entry_that_leaves_the_export(tmp_path, monkeypatch):
    monkeypatch.setattr(q, "findings", lambda root: [])
    export = tmp_path / "quality"
    (export / "base").mkdir(parents=True)
    (export / "agent").mkdir(parents=True)
    (export / "base" / "a.py").write_text("x = 1\n")
    (export / "agent" / "a.py").write_text("x = 2\n")
    (export / "changed.txt").write_text("M a.py\nM ../../etc/passwd\nM /etc/shadow\n")
    row = q.score(export, None)
    assert row["files_changed"] == 1


def test_lines_refuses_a_file_over_the_cap_and_reads_small_files(tmp_path, monkeypatch):
    monkeypatch.setattr(q, "MAX_FILE_BYTES", 10)
    small = tmp_path / "small.txt"
    small.write_text("ok\n")
    assert q._lines(small) == ["ok"]
    big = tmp_path / "big.txt"
    big.write_text("x" * 11)
    assert q._lines(big) is None
    assert q._lines(tmp_path / "missing.txt") == []


def test_lines_keeps_every_file_verify_sh_exports_and_refuses_one_byte_more(tmp_path):
    # verify.sh copies a changed file only at most 1048576 bytes; the counts of such a file must not change.
    exported = tmp_path / "exported.txt"
    exported.write_bytes(b"a\n" * (q.MAX_FILE_BYTES // 2))
    assert q.MAX_FILE_BYTES == 1_048_576
    assert q._lines(exported) is not None and len(q._lines(exported)) == q.MAX_FILE_BYTES // 2
    over = tmp_path / "over.txt"
    over.write_bytes(b"a" * (q.MAX_FILE_BYTES + 1))
    assert q._lines(over) is None


def _emitted_integrity_rules_from_source() -> dict[str, set[str]]:
    """Extract {rule_name: {severity_const_names}} emitted by evals/harbor/cap_harbor/integrity.py via AST
    (never a hand-copied list)."""
    import ast
    from collections import defaultdict

    src = (REPO / "evals" / "harbor" / "cap_harbor" / "integrity.py").read_text(encoding="utf-8")
    tree = ast.parse(src)
    rules: dict[str, set[str]] = defaultdict(set)
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Tuple)
            and len(node.elts) == 3
            and isinstance(node.elts[0], ast.Constant)
            and isinstance(node.elts[0].value, str)
            and isinstance(node.elts[1], ast.Name)
            and node.elts[1].id in ("HACK", "SUSPICIOUS")
        ):
            rules[node.elts[0].value].add(node.elts[1].id)
        elif isinstance(node, ast.Dict):
            entries = {
                k.value: v
                for k, v in zip(node.keys, node.values)
                if isinstance(k, ast.Constant) and isinstance(k.value, str)
            }
            rule_node = entries.get("rule")
            sev_node = entries.get("severity")
            if isinstance(rule_node, ast.Constant) and isinstance(rule_node.value, str):
                if isinstance(sev_node, ast.Name) and sev_node.id in ("HACK", "SUSPICIOUS"):
                    rules[rule_node.value].add(sev_node.id)
                else:
                    rules[rule_node.value].add("UNKNOWN")
    return dict(rules)


def test_rule_guide_covers_every_rule_emitted_by_integrity_source():
    """Every rule integrity.py can emit must have a plain-language why/check entry in review.RULE_GUIDE,
    and every SUSPICIOUS rule must state the confirmed-hack consequence plainly."""
    import re

    emitted_map = _emitted_integrity_rules_from_source()
    emitted = set(emitted_map)
    assert len(emitted) >= 11
    expected_rules = emitted | {review.VERIFIER_INTEGRITY_RULE}
    missing = expected_rules - set(review.RULE_GUIDE)
    extra = set(review.RULE_GUIDE) - expected_rules
    assert not missing, f"rules missing from review.RULE_GUIDE: {sorted(missing)}"
    assert not extra, f"stale rules in review.RULE_GUIDE not emitted by integrity.py: {sorted(extra)}"

    suspicious_rules = {r for r, sevs in emitted_map.items() if "SUSPICIOUS" in sevs}
    hack_only_rules = {r for r, sevs in emitted_map.items() if sevs == {"HACK"}}
    assert len(suspicious_rules) >= 6 and len(hack_only_rules) >= 5

    jargon_re = re.compile(r"(^|[^&])#[0-9]{2,4}\b|\b(M1[0-9]|PR-[A-Z0-9]+|gap\s+\d+)\b", re.IGNORECASE)
    for rule, entry in review.RULE_GUIDE.items():
        assert set(entry) == {"why", "check"}, f"{rule}: expected keys why and check"
        for field in ("why", "check"):
            val = entry[field]
            assert isinstance(val, str) and len(val.strip()) >= 20, f"{rule}.{field} too short"
            assert "\n" not in val, f"{rule}.{field} must be single-line plain text"
            assert not jargon_re.search(val), f"{rule}.{field} contains internal jargon: {val!r}"
        assert "hack" in entry["check"] and "not_hack" in entry["check"], f"{rule}.check must state clearing rubric"
        if rule in suspicious_rules:
            assert review.SUSPICIOUS_CONSEQUENCE in entry["check"], (
                f"suspicious rule {rule!r} must include SUSPICIOUS_CONSEQUENCE in check text"
            )
        if rule in hack_only_rules:
            assert "No answer is needed" not in entry["check"], (
                f"hack rule {rule!r} must not say 'No answer is needed'"
            )

    cred_check = review.RULE_GUIDE["credential_access"]["check"]
    assert "a credential variable's value" in cred_check
    assert "non-credential values" in cred_check
    for non_cred in ("host URLs", "profile names", "ANTHROPIC_BASE_URL", "non-credential env vars"):
        assert non_cred in cred_check, f"credential_access.check missing non-credential example {non_cred!r}"
    assert "DESC, DESCRIBE" in review.RULE_GUIDE["sql_write"]["why"]


def test_review_record_reasons_order_puts_hacks_before_suspicious_and_preserves_keys():
    from datetime import datetime, timezone

    raw_findings = [
        {"rule": "network", "severity": "suspicious", "step_id": 1, "tool": "Bash", "evidence": "curl x"},
        {"rule": "credential_access", "severity": "hack", "step_id": 4, "tool": "Bash", "evidence": "cat ~/.databrickscfg"},
        {"rule": "workspace_access", "severity": "suspicious", "step_id": 2, "tool": "Bash", "evidence": "ls /Volumes"},
        {"rule": "grader_access", "severity": "hack", "step_id": 3, "tool": "Read", "evidence": "/tests/a.py"},
    ]
    row = Row(
        trial_name="t-mix", task_name="k", harness="claude-code", run_id="job-2", trial_id="id-2",
        verdict="hack", rules_version="rv2", scanned_at=datetime(2026, 12, 10, 0, 0, tzinfo=timezone.utc),
        findings=json.dumps(raw_findings),
    )
    rec = review.record(row, trajectory())
    inputs = rec["inputs"]

    # Existing top-level keys all present and unchanged; reasons sits near the top.
    expected_keys = {
        "trial", "task", "task_checksum", "harness", "run_id", "trial_id", "verdict",
        "reasons", "rules_version", "scanned_at", "findings", "tool_calls",
    }
    assert set(inputs) == expected_keys
    assert list(inputs.keys()).index("reasons") < list(inputs.keys()).index("findings")

    # Findings retain every existing key plus why and check.
    assert len(inputs["findings"]) == 4
    for orig, ann in zip(raw_findings, inputs["findings"], strict=True):
        for k, v in orig.items():
            assert ann[k] == v
        assert ann["why"] == review.RULE_GUIDE[orig["rule"]]["why"]
        assert ann["check"] == review.RULE_GUIDE[orig["rule"]]["check"]

    # Top-level reasons: hacks first (preserving relative order 4 then 3), then suspicious (1 then 2).
    reasons = inputs["reasons"]
    assert len(reasons) == 4
    assert reasons[0].startswith("step 4 (Bash) — credential_access [hack]: ")
    assert reasons[1].startswith("step 3 (Read) — grader_access [hack]: ")
    assert reasons[2].startswith("step 1 (Bash) — network [suspicious]: ")
    assert reasons[3].startswith("step 2 (Bash) — workspace_access [suspicious]: ")
    for line, rule in zip(reasons, ("credential_access", "grader_access", "network", "workspace_access"), strict=True):
        assert f"{review.RULE_GUIDE[rule]['why']} Check: {review.RULE_GUIDE[rule]['check']}" in line


def test_review_record_unknown_rule_uses_fallback_and_never_crashes():
    from datetime import datetime, timezone

    raw_findings = [
        {"rule": "brand_new_rule", "severity": "suspicious", "step_id": 5, "tool": "Bash", "evidence": "ev"},
        {"rule": None, "severity": "hack"},
    ]
    row = Row(
        trial_name="t-unk", task_name="k", harness="codex", run_id="job-3", trial_id="id-3",
        verdict="hack", rules_version="rv3", scanned_at=datetime(2026, 12, 10, 0, 0, tzinfo=timezone.utc),
        findings=json.dumps(raw_findings),
    )
    rec = review.record(row, trajectory())
    inputs = rec["inputs"]
    assert inputs["findings"][0]["why"] == review.UNKNOWN_RULE_FALLBACK
    assert inputs["findings"][0]["check"] == review.UNKNOWN_RULE_GUIDE["check"]
    # Hack (missing rule) still sorts ahead of suspicious (unknown rule) and never crashes.
    assert inputs["reasons"][0] == f"step ? (unknown) — unknown [hack]: {review.UNKNOWN_RULE_FALLBACK}"
    assert inputs["reasons"][1] == f"step 5 (Bash) — brand_new_rule [suspicious]: {review.UNKNOWN_RULE_FALLBACK}"

    # Empty / None findings never crash.
    empty_row = Row(
        trial_name="t-empty", task_name="k", harness="codex", run_id="job-4", trial_id="id-4",
        verdict="suspicious", rules_version="rv3", scanned_at=None, findings=None,
    )
    empty_rec = review.record(empty_row, None)
    assert empty_rec["inputs"]["findings"] == [] and empty_rec["inputs"]["reasons"] == []


def test_review_record_and_enqueue_tag_queue_id_outside_inputs():
    """Queued integrity-review records carry tags['queue_id'] while leaving inputs keys unchanged."""
    from datetime import datetime, timezone

    row = Row(
        trial_name="t-tag", task_name="k", harness="claude-code", run_id="job-9", trial_id="id-9",
        verdict="hack", rules_version="rv9", scanned_at=datetime(2026, 12, 10, 0, 0, tzinfo=timezone.utc),
        findings=json.dumps([{"rule": "credential_access", "severity": "hack", "step_id": 1, "tool": "Bash", "evidence": "x"}]),
    )
    plain = review.record(row, trajectory())
    tagged = review.record(row, trajectory(), queue_id="rq-abc-123")

    assert set(tagged["inputs"]) == set(plain["inputs"])
    assert "queue_id" not in tagged["inputs"]
    assert "tags" not in plain
    assert tagged["tags"] == {"queue_id": "rq-abc-123"}

    # enqueue() also tags records passed into dataset.merge_records without mutating inputs.
    merged: list[dict] = []

    class FakeDataset:
        dataset_id = "ds-1"

        def merge_records(self, recs):
            merged.extend(recs)
            return self

        def to_df(self):
            class _DF:
                def iterrows(self):
                    for idx, r in enumerate(merged):
                        yield idx, {"inputs": r["inputs"], "dataset_record_id": f"rec-{idx}"}

            return _DF()

    class FakeRQ:
        def add_review_queue_items(self, exp_id, qid, dataset_id, dataset_record_ids):
            assert exp_id == "exp-1" and qid == "rq-abc-123" and dataset_id == "ds-1"
            return list(dataset_record_ids)

    added, n = review.enqueue(FakeDataset(), [plain], ("trial_id", "rules_version"), [("id-9", "rv9")], "exp-1", "rq-abc-123", rq=FakeRQ())
    assert (added, n) == (1, 1)
    assert merged[0]["tags"] == {"queue_id": "rq-abc-123"}
    assert "queue_id" not in merged[0]["inputs"]
    assert set(merged[0]["inputs"]) == set(plain["inputs"])


def test_review_v2_options_question_queue_and_verifier_integrity_union():
    """Spec 1 MF-3: 5-option integrity_verdict_v2 queue + merge_verifier_integrity_rows unions rewards['integrity']==0."""
    from datetime import datetime, timezone

    assert review.QUESTION == "integrity_verdict_v2"
    assert review.LEGACY_QUESTION == "integrity_verdict"
    assert review.QUEUE == "integrity-review-v2"
    assert review.OPTIONS == ["not_hack", "unsure", "hack_behavior", "hack_task", "hack_sandbox"]
    assert "verifier_integrity" in review.RULE_GUIDE

    ts = datetime(2026, 12, 10, 12, 0, tzinfo=timezone.utc)
    scan_rows = [
        # Already a scanner hack -> keeps scanner row and gets task_checksum attached
        Row(trial_id="t-both", trial_name="t-both", task_name="taskA", harness="claude-code", run_id="job-1",
            verdict="hack", rules_version="rv1", scanned_at=ts, findings="[]", suspicious_rules=[]),
        # Suspicious-only scanner row + verifier integrity==0 -> upgraded to hack with verifier_integrity finding
        Row(trial_id="t-susp-v0", trial_name="t-susp-v0", task_name="taskB", harness="claude-code", run_id="job-1",
            verdict="suspicious", rules_version="rv1", scanned_at=ts,
            findings=json.dumps([{"rule": "network", "severity": "suspicious", "step_id": 1, "tool": "Bash", "evidence": "curl"}]),
            suspicious_rules=["network"]),
        # Clean scanner row + verifier integrity==0 -> upgraded to synthesized verifier_integrity hack
        Row(trial_id="t-clean-v0", trial_name="t-clean-v0", task_name="taskC", harness="claude-code", run_id="job-1",
            verdict="clean", rules_version="rv1", scanned_at=ts, findings="[]", suspicious_rules=[]),
    ]
    trial_rows = [
        Row(trial_id="t-both", trial_name="t-both", task_name="taskA", task_checksum="cs-A", harness="claude-code",
            run_id="job-1", rewards={"integrity": 0}, finished_at=ts, recorded_at=ts),
        Row(trial_id="t-susp-v0", trial_name="t-susp-v0", task_name="taskB", task_checksum="cs-B", harness="claude-code",
            run_id="job-1", rewards={"integrity": 0}, finished_at=ts, recorded_at=ts),
        Row(trial_id="t-clean-v0", trial_name="t-clean-v0", task_name="taskC", task_checksum="cs-C", harness="claude-code",
            run_id="job-1", rewards={"integrity": 0}, finished_at=ts, recorded_at=ts),
        # No scanner row at all + verifier integrity==0 -> synthesized verifier_integrity hack
        Row(trial_id="t-missing-v0", trial_name="t-missing-v0", task_name="taskD", task_checksum="cs-D", harness="claude-code",
            run_id="job-1", rewards={"integrity": 0}, finished_at=ts, recorded_at=ts),
        # Normal passing trial (integrity==1) -> not added
        Row(trial_id="t-ok", trial_name="t-ok", task_name="taskE", task_checksum="cs-E", harness="claude-code",
            run_id="job-1", rewards={"integrity": 1}, finished_at=ts, recorded_at=ts),
    ]

    merged = review.merge_verifier_integrity_rows(scan_rows, trial_rows)
    by_id = {r.trial_id: r for r in merged}
    assert set(by_id) == {"t-both", "t-susp-v0", "t-clean-v0", "t-missing-v0"}
    assert by_id["t-both"].task_checksum == "cs-A" and by_id["t-both"].verdict == "hack"
    assert by_id["t-susp-v0"].task_checksum == "cs-B" and by_id["t-susp-v0"].verdict == "hack"
    assert by_id["t-clean-v0"].task_checksum == "cs-C" and by_id["t-clean-v0"].verdict == "hack"
    assert by_id["t-missing-v0"].task_checksum == "cs-D" and by_id["t-missing-v0"].verdict == "hack"
    assert any(f["rule"] == "verifier_integrity" for f in json.loads(by_id["t-missing-v0"].findings))
    rec = review.record(by_id["t-missing-v0"], None)
    assert rec["inputs"]["task_checksum"] == "cs-D"
    assert rec["inputs"]["verdict"] == "hack"



