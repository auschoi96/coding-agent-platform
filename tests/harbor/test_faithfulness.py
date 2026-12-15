"""WP2.1 faithfulness check (cap_harbor/faithfulness.py). Synthetic data only: no workspace, no model call, no row in an append-only table."""

import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from cap_harbor import faithfulness as fa
from cap_harbor.session_review import enqueue_value_sample_batched
from test_gate import Col, Frame

HARBOR_DIR = Path(__file__).resolve().parents[2] / "evals" / "harbor"
REPO = HARBOR_DIR.parents[1]


def attempt(setup: str, grader: str, i: int) -> dict:
    return {"run_id": "job-1", "trial_id": f"{setup}-{grader}-{i}", "setup": setup, "grader": grader,
            "sample_key": fa.sample_key(f"{setup}-{grader}-{i}")}


def obs(setup: str, grader: str, value, human: bool = True, measurement: str = "job-1", digest: str = "sd-1", i: int = 0) -> dict:
    return {"measurement": measurement, "suite_digest": digest, "sample_key": f"{setup}-{grader}-{value}-{human}-{i}",
            "setup": setup, "grader": grader, "value": value, "human": human}


# ---- Clopper-Pearson (stdlib: the eval venv has no scipy) ----

def test_clopper_pearson_matches_the_closed_forms_at_the_ends():
    alpha = 0.05
    lo, hi = fa.clopper_pearson(0, 10)
    assert lo == 0.0 and hi == pytest.approx(1 - (alpha / 2) ** (1 / 10), abs=1e-9)
    lo, hi = fa.clopper_pearson(10, 10)
    assert lo == pytest.approx((alpha / 2) ** (1 / 10), abs=1e-9) and hi == 1.0


def test_clopper_pearson_known_middle_value_and_symmetry():
    lo, hi = fa.clopper_pearson(5, 10)
    assert lo == pytest.approx(0.1871, abs=1e-4) and hi == pytest.approx(0.8129, abs=1e-4)
    for x, n in ((1, 7), (3, 20), (0, 4), (17, 50)):
        a, b = fa.clopper_pearson(x, n)
        c, d = fa.clopper_pearson(n - x, n)
        assert (a, b) == pytest.approx((1 - d, 1 - c), abs=1e-9)


def test_clopper_pearson_satisfies_its_defining_tails():
    from cap_harbor.faithfulness import _pmf

    x, n = 3, 20
    lo, hi = fa.clopper_pearson(x, n)
    assert sum(_pmf(k, n, lo) for k in range(x, n + 1)) == pytest.approx(0.025, abs=1e-9)
    assert sum(_pmf(k, n, hi) for k in range(0, x + 1)) == pytest.approx(0.025, abs=1e-9)


def test_clopper_pearson_edges():
    assert fa.clopper_pearson(0, 0) is None
    with pytest.raises(ValueError):
        fa.clopper_pearson(5, 4)


# ---- sampling ----

def test_sample_cells_is_reproducible_and_records_each_shortfall():
    eligible = [attempt("current", "pass", i) for i in range(30)] + [attempt("current", "fail", i) for i in range(5)] \
        + [attempt("candidate", "pass", i) for i in range(3)] + [attempt("candidate", "fail", i) for i in range(25)]
    setups = {"current", "candidate"}
    sampled, cells = fa.sample_cells(eligible, setups, 20, "seed-a")

    assert cells["current/pass"] == {"setup": "current", "grader": "pass", "population": 30, "requested": 20, "sampled": 20, "shortfall": 0}
    assert cells["current/fail"]["sampled"] == 5 and cells["current/fail"]["shortfall"] == 15
    assert cells["candidate/pass"]["sampled"] == 3 and cells["candidate/pass"]["shortfall"] == 17
    assert cells["candidate/fail"]["sampled"] == 20
    assert len(sampled) == 48
    assert {a["sample_key"] for a in sampled} <= {a["sample_key"] for a in eligible}

    again, _ = fa.sample_cells(list(reversed(eligible)), setups, 20, "seed-a")
    assert [a["sample_key"] for a in again] == [a["sample_key"] for a in sampled]
    other, _ = fa.sample_cells(eligible, setups, 20, "seed-b")
    assert {a["sample_key"] for a in other} != {a["sample_key"] for a in sampled}


def test_sample_cells_has_every_cell_even_when_empty_and_rejects_zero_per_cell():
    sampled, cells = fa.sample_cells([], {"current"}, 20, "s")
    assert sampled == [] and set(cells) == {"current/pass", "current/fail"}
    assert all(c["shortfall"] == 20 for c in cells.values())
    with pytest.raises(ValueError):
        fa.sample_cells([], {"current"}, 0, "s")


def test_setup_of_names_a_run_as_gate_does():
    assert fa.setup_of("job-2", "job-1", "skill:notes@v2") == "skill:notes@v2"
    assert fa.setup_of("job-1", "job-1", None) == "current"
    assert fa.setup_of("job-1-x", "job-1", None) == "x"
    assert fa.setup_of("job-2", "job-1", None) == "job-2"
    assert fa.setup_of("job-1", None, None) == "current"


def test_sample_key_hides_the_id_and_is_stable():
    key = fa.sample_key("job-1-t1__0")
    assert key == fa.sample_key("job-1-t1__0") and len(key) == 32 and "job-1" not in key


# ---- the blind record ----

def test_blind_record_names_no_run_trial_model_arm_or_grader_and_redacts_tokens():
    # Built at run time, so no token-shaped literal sits in the source (the pre-commit secret scan).
    token = "dapi" + "0123456789abcdef" * 2
    terms = ["job-123456", "job-1-t1__0", "anthropic/harness.cap_gateway.coding_default", "skill:notes@v2"]
    changes = [("M", "src/app.py", (
        "--- a/src/app.py\n+++ b/src/app.py\n@@ -1 +1 @@\n-x = 1  # job-123456\n+x = 2  # skill:notes@v2\n"
        "+model = \"anthropic/harness.cap_gateway.coding_default\"\n"
        f"+token = {token}\n"
    ))]
    rec = fa.blind_record(key="k" * 32, instruction="Fix the bug that job-1-t1__0 reports, seen in job-123456.", changes=changes,
                          terms=terms, queued_at="2026-12-05T00:00:00+00:00")
    assert set(rec) == {"inputs"}
    inputs = rec["inputs"]
    assert set(inputs) == {"sample_key", "instruction", "changed_files", "diff", "truncated", "queued_at"}
    text = json.dumps(rec)
    for leaked in ("job-123456", "job-1-t1__0", "coding_default", "skill:notes@v2", token, "grader", "reward"):
        assert leaked not in text
    assert "<redacted>" in inputs["diff"] and "<redacted>" in inputs["instruction"]
    assert inputs["changed_files"] == [{"status": "M", "path": "src/app.py"}]
    assert inputs["truncated"] is False


def test_blind_record_cuts_a_long_change_and_says_so():
    big = "+" + "a" * (fa.MAX_DIFF_CHARS + 500) + "\n"
    rec = fa.blind_record(key="k", instruction="i", changes=[("A", "big.txt", big)], terms=[])
    assert rec["inputs"]["truncated"] is True and len(rec["inputs"]["diff"]) == fa.MAX_DIFF_CHARS


def test_change_of_reads_the_quality_export_and_marks_undecodable_files(tmp_path):
    export = tmp_path / "quality"
    (export / "base").mkdir(parents=True)
    (export / "agent" / "new").mkdir(parents=True)
    (export / "base" / "a.py").write_text("x = 1\n")
    (export / "agent" / "a.py").write_text("x = 2\n")
    (export / "base" / "gone.txt").write_text("bye\n")
    (export / "agent" / "new" / "b.txt").write_text("hi\n")
    (export / "base" / "bin.dat").write_bytes(b"\xff\xfe\x00")
    (export / "agent" / "bin.dat").write_bytes(b"\xff\xfe\x01")
    (export / "changed.txt").write_text("M a.py\nD gone.txt\nA new/b.txt\nM bin.dat\n")

    by_path = {path: (status, diff) for status, path, diff in fa.change_of(export)}
    assert by_path["a.py"][0] == "M" and "-x = 1" in by_path["a.py"][1] and "+x = 2" in by_path["a.py"][1]
    assert by_path["gone.txt"][0] == "D" and "-bye" in by_path["gone.txt"][1]
    assert by_path["new/b.txt"][0] == "A" and "+hi" in by_path["new/b.txt"][1]
    assert by_path["bin.dat"][1].startswith("Not shown (binary, not UTF-8")


def test_change_of_never_opens_a_path_that_leaves_the_trial(tmp_path):
    secret = tmp_path / "secret.txt"
    secret.write_text("token material\n")
    export = tmp_path / "trial" / "quality"
    (export / "base").mkdir(parents=True)
    (export / "agent").mkdir(parents=True)
    (export / "changed.txt").write_text(f"M ../../../secret.txt\nM {secret}\n")
    changes = fa.change_of(export)
    assert [c[0] for c in changes] == ["M", "M"]
    assert all("token material" not in diff and "not shown" in diff for _, _, diff in changes)


def test_change_of_reads_at_most_the_cap_per_file_and_shows_a_placeholder_for_a_larger_one(tmp_path, monkeypatch):
    from cap_harbor import quality

    monkeypatch.setattr(quality, "MAX_FILE_BYTES", 100)
    export = tmp_path / "quality"
    (export / "base").mkdir(parents=True)
    (export / "agent").mkdir(parents=True)
    (export / "base" / "big.txt").write_bytes(b"a\n" * 10)
    (export / "agent" / "big.txt").write_bytes(b"b\n" * 500)
    (export / "changed.txt").write_text("M big.txt\n")
    asked = []
    real_open = Path.open

    class Spy:
        def __init__(self, f):
            self.f = f

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            self.f.close()

        def read(self, n=-1):
            asked.append(n)
            return self.f.read(n)

    monkeypatch.setattr(Path, "open", lambda self, mode="r", *a, **k: Spy(real_open(self, mode, *a, **k)) if "b" in mode
                        else real_open(self, mode, *a, **k))
    [(_, _, diff)] = fa.change_of(export)
    assert "larger than 100 bytes" in diff
    assert asked == [101, 101]


def test_read_records_prefers_a_persons_answer_to_a_later_unanswered_copy():
    key = fa.sample_key("t-1")
    tables = {"f": [
        {"inputs": json.dumps({"sample_key": key, "queued_at": "2026-12-04T00:00:00+00:00"}),
         "expectations": json.dumps({fa.QUESTION: {"value": "no", "answered_by": "human:a"}})},
        {"inputs": json.dumps({"sample_key": key, "queued_at": "2026-12-05T00:00:00+00:00"}), "expectations": "{}"},
        {"inputs": json.dumps({"sample_key": key, "queued_at": "2026-12-06T00:00:00+00:00"}),
         "expectations": json.dumps({fa.QUESTION: {"value": "yes", "answered_by": "rule:x"}})},
    ]}
    got = fa.read_records(_spark(tables), F, "f", [key])[key]
    assert got["value"] == "no" and got["answered_by"] == "human:a"


def test_trial_exports_skips_first_attempts_that_were_rerun(tmp_path):
    run = tmp_path / "volume" / "job-1"
    for folder, trial_id, task in (("job-1/t1__0", "tid-counted", "tasks/x"), ("excluded/t1__0", "tid-first", "tasks/x")):
        (run / folder).mkdir(parents=True)
        (run / folder / "result.json").write_text(json.dumps({"id": trial_id, "config": {"task": {"path": task}}}))
    code = tmp_path / "code"
    found = fa.trial_exports(run, code)
    assert set(found) == {"tid-counted"}
    export, task_dir = found["tid-counted"]
    assert export == run / "job-1" / "t1__0" / "verifier" / "quality" and task_dir == code / "tasks/x"


# ---- measurements, answers and the summary ----

def test_attempts_of_grades_only_valid_trials_and_hashes_their_ids():
    rows = [
        {"run_id": "job-1", "trial_id": "a", "reward": 1, "reward_valid": True, "arm": None, "comparison": "job-1"},
        {"run_id": "job-1", "trial_id": "b", "reward": 0, "reward_valid": True, "arm": None, "comparison": "job-1"},
        {"run_id": "job-1", "trial_id": "c", "reward": 1, "reward_valid": False, "arm": None, "comparison": "job-1"},
        {"run_id": "job-1", "trial_id": "d", "reward": None, "reward_valid": True, "arm": None, "comparison": "job-1"},
    ]
    got = fa.attempts_of(rows, "job-1")
    assert [(a["grader"], a["setup"]) for a in got] == [("pass", "current"), ("fail", "current")]
    assert got[0]["sample_key"] == fa.sample_key("a") and got[0]["trial_id"] == "a"


def test_summarize_counts_only_human_yes_and_no_and_gives_exact_intervals():
    observations = (
        [obs("current", "pass", "yes", i=i) for i in range(5)] + [obs("current", "pass", "no")]
        + [obs("current", "pass", "unsure")] + [obs("current", "pass", None)]
        + [obs("current", "pass", "yes", human=False)]
        + [obs("current", "fail", "yes")] + [obs("current", "fail", "no", i=i) for i in range(4)]
    )
    s = fa.summarize(observations)["current"]
    assert (s["sampled"], s["human"], s["unsure"], s["unanswered"], s["automated"]) == (14, 11, 1, 1, 1)
    assert (s["fp"], s["fp_n"]) == (1, 6) and s["fp_ci"] == pytest.approx(fa.clopper_pearson(1, 6))
    assert (s["fn"], s["fn_n"]) == (1, 5) and s["fn_ci"] == pytest.approx(fa.clopper_pearson(1, 5))


def test_summarize_with_no_answered_fail_cell_has_no_false_fail_interval():
    s = fa.summarize([obs("candidate", "pass", "yes"), obs("candidate", "fail", None)])["candidate"]
    assert (s["fn"], s["fn_n"], s["fn_ci"]) == (0, 0, None)
    assert (s["fp"], s["fp_n"]) == (0, 1) and s["unanswered"] == 1


def test_label_is_exact_ordered_and_absent_without_samples():
    observations = [obs("current", "pass", "yes", i=0), obs("current", "pass", "yes", i=1), obs("current", "fail", "no", i=0),
                    obs("skill:a;b|c", "pass", "no", i=0)]
    label = fa.label_of(fa.summarize(observations))
    assert label == (
        "setup=current;sampled=3;human=3;unsure=0;unanswered=0;automated=0;fp=0/2;fp_ci=0.000-0.842;fn=0/1;fn_ci=0.000-0.975"
        " | setup=skill:a_b_c;sampled=1;human=1;unsure=0;unanswered=0;automated=0;fp=1/1;fp_ci=0.025-1.000;fn=0/0;fn_ci=na"
    )
    assert fa.label_of({}) is None
    pending = fa.label_of(fa.summarize([obs("current", "pass", None)]))
    assert pending == "setup=current;sampled=1;human=0;unsure=0;unanswered=1;automated=0;fp=0/0;fp_ci=na;fn=0/0;fn_ci=na"


def test_pooling_refuses_two_suite_digests_and_counts_each_sample_once():
    same = [obs("current", "pass", "no", measurement="m1", digest="sd-1", i=0)]
    with pytest.raises(ValueError, match="can't be pooled"):
        fa.pooled(same + [obs("current", "pass", "yes", measurement="m2", digest="sd-2")])
    dup = same + same
    assert fa.pooled(dup)["current"]["fp_n"] == 1
    merged = fa.pooled(same + [obs("current", "pass", "yes", measurement="m2", digest="sd-1", i=1)])
    assert (merged["current"]["fp"], merged["current"]["fp_n"]) == (1, 2)


# ---- the spark reads, with the gate tests' fakes ----

def _gjo(name, path):
    def get(r):
        value = json.loads(r.get(name) or "null")
        for key in path.removeprefix("$.").split("."):
            value = value.get(key) if isinstance(value, dict) else None
        return value
    return Col(path, get)


def _spark(tables: dict):
    return SimpleNamespace(table=lambda name: Frame(tables[name]), catalog=SimpleNamespace(tableExists=lambda n: n in tables),
                           conf=SimpleNamespace(set=lambda *a: None))


F = SimpleNamespace(col=Col, get_json_object=_gjo)


def _trial(run_id, trial_id, reward, arm=None, comparison=None, digest="sd-1", valid=True):
    return {"run_id": run_id, "trial_id": trial_id, "trial_name": trial_id.rsplit("-", 1)[-1], "task_name": "t1", "reward": reward,
            "reward_valid": valid, "model": "anthropic/c.cap_gateway.coding_default", "variant": None, "suite_digest": digest,
            "labels": {k: v for k, v in (("arm", arm), ("comparison", comparison)) if v}}


def _record(trial_id, value=None, human="human:rev"):
    expectations = {} if value is None else {fa.QUESTION: {"value": value, "answered_by": human}}
    return {"inputs": json.dumps({"sample_key": fa.sample_key(trial_id)}), "expectations": json.dumps(expectations)}


def test_measurement_joins_answers_to_the_arms_of_one_comparison():
    trials = [
        _trial("job-9", "job-9-a", 1, comparison="job-9"), _trial("job-9", "job-9-b", 0, comparison="job-9"),
        _trial("job-9-skill", "job-9-skill-a", 1, arm="skill:x@v2", comparison="job-9"),
        _trial("job-8", "job-8-a", 1, comparison="job-8"),
    ]
    records = [_record("job-9-a", "no"), _record("job-9-skill-a", "yes"), _record("job-8-a", "yes")]
    spark = _spark({"t": trials, "f": records})
    found = fa.measurement_observations(spark, F, trials_table="t", dataset="f", run_id="job-9-skill")
    assert found["measurement"] == "job-9" and found["suite_digest"] == "sd-1"
    got = sorted((o["setup"], o["grader"], o["value"], o["human"]) for o in found["observations"])
    assert got == [("current", "pass", "no", True), ("skill:x@v2", "pass", "yes", True)]
    assert fa.label_for_measurement(spark, F, dataset="f", trials_table="t", run_id="job-9") is not None
    assert fa.label_for_measurement(spark, F, dataset="f", trials_table="t", run_id="job-8") is not None
    assert fa.label_for_measurement(spark, F, dataset="missing", trials_table="t", run_id="job-9") is None


def test_a_measurement_whose_runs_disagree_on_the_suite_digest_gets_no_label_and_no_error():
    trials = [_trial("job-6", "job-6-a", 1, comparison="job-6"), _trial("job-6-b", "job-6-b-a", 0, comparison="job-6", digest="sd-2")]
    spark = _spark({"t": trials, "f": [_record("job-6-a", "no")]})
    found = fa.measurement_observations(spark, F, trials_table="t", dataset="f", run_id="job-6")
    assert found["suite_digest"] is None and len(found["observations"]) == 1
    assert fa.label_for_measurement(spark, F, dataset="f", trials_table="t", run_id="job-6") is None


def test_automated_answers_are_counted_apart_and_unlisted_answers_are_unanswered():
    trials = [_trial("job-5", "job-5-a", 1), _trial("job-5", "job-5-b", 1), _trial("job-5", "job-5-c", 0)]
    records = [
        _record("job-5-a", "no", human="rule:anything"),
        _record("job-5-b", "maybe"),
        _record("job-5-c", "yes", human="human:rev"),
    ]
    found = fa.measurement_observations(_spark({"t": trials, "f": records}), F, trials_table="t", dataset="f", run_id="job-5")
    by_key = {o["sample_key"]: o for o in found["observations"]}
    assert by_key[fa.sample_key("job-5-a")]["human"] is False
    summary = fa.summarize(found["observations"])["current"]
    assert (summary["automated"], summary["unanswered"], summary["human"]) == (1, 1, 1)
    assert (summary["fn"], summary["fn_n"]) == (1, 1)


def test_read_records_keeps_the_later_record_of_a_key():
    tables = {"f": [
        {"inputs": json.dumps({"sample_key": "k1", "queued_at": "2026-12-04T00:00:00+00:00"}),
         "expectations": json.dumps({fa.QUESTION: {"value": "no", "answered_by": "human:a"}})},
        {"inputs": json.dumps({"sample_key": "k1", "queued_at": "2026-12-05T00:00:00+00:00"}),
         "expectations": json.dumps({fa.QUESTION: {"value": "yes", "answered_by": "human:b"}})},
    ]}
    got = fa.read_records(_spark(tables), F, "f", ["k1"])
    assert got["k1"]["value"] == "yes"
    assert fa.read_records(_spark(tables), F, "f", ["other"]) == {}


# ---- the queue: the kit's batched enqueue with the faithfulness question ----

class _FakeDF:
    def __init__(self, rows):
        self._rows = rows

    def iterrows(self):
        yield from enumerate(self._rows)


class _FakeDataset:
    dataset_id = "ds-faith"

    def __init__(self):
        self._rows = []

    def merge_records(self, records):
        for idx, r in enumerate(records):
            self._rows.append({"dataset_record_id": f"rec-{idx:03d}", "inputs": r["inputs"]})
        return self

    def to_df(self):
        return _FakeDF(self._rows)


class _CappedQueues:
    def __init__(self, cap=150):
        self.cap, self.queues, self.questions = cap, {}, []

    def queue_for(self, _exp, _reviewers, *, name, questions):
        self.questions.append(questions)
        self.queues.setdefault(f"qid-{name}", [])
        return f"qid-{name}"

    def add_review_queue_items(self, _exp, queue_id, *, dataset_id, dataset_record_ids):
        cur = self.queues[queue_id]
        if len(cur) + len(dataset_record_ids) > self.cap:
            exc = TimeoutError("429 RESOURCE_EXHAUSTED")
            exc.__cause__ = type("E", (Exception,), {"error_code": "RESOURCE_EXHAUSTED"})()
            raise exc
        cur.extend(dataset_record_ids)
        return list(dataset_record_ids)


def test_faithfulness_queue_spills_past_the_cap_with_its_own_question(capsys):
    recs = [{"inputs": {"sample_key": f"k{i:03d}"}} for i in range(200)]
    wanted = [f"k{i:03d}" for i in range(200)]
    rq = _CappedQueues(cap=150)
    added, total, used = enqueue_value_sample_batched(
        _FakeDataset(), recs, wanted, "exp", ["r@example.invalid"], rq=rq, queue_for_fn=rq.queue_for,
        base_queue_name=fa.QUEUE, key="sample_key", questions=fa.QUESTIONS,
    )
    assert added == 200 and total == 200
    assert [name for name, _, _ in used] == ["faithfulness-review", "faithfulness-review-batch-2"]
    assert rq.questions and all(q == fa.QUESTIONS for q in rq.questions)
    assert rq.queues["qid-faithfulness-review"] == [f"rec-{i:03d}" for i in range(150)]


def test_no_records_carry_expectations_so_no_answer_is_stamped_by_the_kit():
    rec = fa.blind_record(key="k", instruction="i", changes=[], terms=[])
    assert "expectations" not in rec


# ---- the Job ----

def test_the_job_script_loads_with_the_jobs_sys_path(run_like_job):
    proc = run_like_job(HARBOR_DIR / "cap_harbor" / "faithfulness.py", "--help")
    assert proc.returncode == 0, proc.stderr[-1500:]
    assert "No module named" not in proc.stderr


def _fake_pyspark(monkeypatch, spark):
    sql = type(sys)("pyspark.sql")
    functions = type(sys)("pyspark.sql.functions")
    functions.col, functions.get_json_object = Col, _gjo
    sql.SparkSession = SimpleNamespace(builder=SimpleNamespace(getOrCreate=lambda: spark))
    sql.functions = functions
    monkeypatch.setitem(sys.modules, "pyspark", type(sys)("pyspark"))
    monkeypatch.setitem(sys.modules, "pyspark.sql", sql)
    monkeypatch.setitem(sys.modules, "pyspark.sql.functions", functions)


def _job_fixture(tmp_path):
    """A measured run (job-7) with two eligible attempts, one attempt with no change export and one ungraded trial."""
    volume, code = tmp_path / "volume", tmp_path / "code"
    (code / "tasks" / "x").mkdir(parents=True)
    (code / "tasks" / "x" / "instruction.md").write_text("Make the sum work.\n")
    trials = []
    for n, (trial_id, reward, export) in enumerate((("tid-1", 1, True), ("tid-2", 0, True), ("tid-3", 1, False))):
        run = volume / "job-7" / "job-7" / f"t1__{n}"
        run.mkdir(parents=True)
        (run / "result.json").write_text(json.dumps({"id": trial_id, "config": {"task": {"path": "tasks/x"}}}))
        if export:
            q = run / "verifier" / "quality"
            (q / "base").mkdir(parents=True)
            (q / "agent").mkdir(parents=True)
            (q / "base" / "a.py").write_text("x = 1\n")
            (q / "agent" / "a.py").write_text("x = 2\n")
            (q / "changed.txt").write_text("M a.py\n")
        trials.append(_trial("job-7", trial_id, reward))
    trials.append(_trial("job-7", "tid-4", None, valid=False))
    return volume, code, trials


def _argv(volume, code, *extra):
    return ["faithfulness.py", "--run-id", "job-7", "--trials-table", "t", "--volume", str(volume), "--code-dir", str(code),
            "--dataset", "d", "--experiment", "e", "--hmac-secret", "cat.cap_secrets.cap_faithfulness_hmac", *extra]


_TEST_HMAC_KEY = b"unit-test-hmac-secret-not-real"


def test_main_dry_run_plans_the_sample_and_writes_nothing(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("MLFLOW_DATABRICKS_ENDPOINT_HTTP_RETRY_TIMEOUT", "60")
    monkeypatch.setattr(sys, "path", list(sys.path))
    monkeypatch.setattr(fa, "read_hmac_secret", lambda _name: _TEST_HMAC_KEY)
    volume, code, trials = _job_fixture(tmp_path)
    _fake_pyspark(monkeypatch, _spark({"t": trials}))
    monkeypatch.setattr(sys, "argv", _argv(volume, code, "--dry-run", "true"))
    fa.main()
    report = json.loads(capsys.readouterr().out)

    assert report["graded"] == 3 and report["eligible"] == 2 and report["sampled"] == 2
    assert report["skipped"] == {"no_change_export": 1}
    assert report["cells"]["current/pass"]["shortfall"] == 19 and report["cells"]["current/fail"]["sampled"] == 1
    assert report["dry_run"] is True and report["seed"] == "job-7"
    assert report["already_in_dataset"] == 0 and report["to_queue"] == 2
    assert not (volume / "job-7" / "faithfulness").exists()


def test_a_re_run_queues_only_the_new_attempts_and_keeps_the_answer(tmp_path, monkeypatch, capsys):
    """A re-run with the same seed must not add a second, unanswered record for an attempt a person already answered."""
    from cap_harbor import review as review_module
    from cap_harbor import session_review as session_review_module

    monkeypatch.setenv("MLFLOW_DATABRICKS_ENDPOINT_HTTP_RETRY_TIMEOUT", "60")
    monkeypatch.setattr(sys, "path", list(sys.path))
    monkeypatch.setattr(fa, "read_hmac_secret", lambda _name: _TEST_HMAC_KEY)
    volume, code, trials = _job_fixture(tmp_path)
    k1 = fa.sample_key("tid-1", hmac_key=_TEST_HMAC_KEY)
    k2 = fa.sample_key("tid-2", hmac_key=_TEST_HMAC_KEY)
    answered = {"inputs": json.dumps({"sample_key": k1, "queued_at": "2026-12-04T00:00:00+00:00"}),
                "expectations": json.dumps({fa.QUESTION: {"value": "no", "answered_by": "human:rev"}})}
    _fake_pyspark(monkeypatch, _spark({"t": trials, "d": [answered]}))
    monkeypatch.setitem(sys.modules, "mlflow", SimpleNamespace(set_tracking_uri=lambda uri: None,
                                                              set_experiment=lambda name: SimpleNamespace(experiment_id="e1")))
    monkeypatch.setattr(review_module, "dataset_for", lambda name, experiment_id, spark, reviewers: None)
    queued = {}

    def fake_enqueue(dataset, records, wanted, experiment_id, reviewers, **kwargs):
        queued["records"], queued["wanted"] = records, list(wanted)
        return len(queued["wanted"]), len(records), []

    monkeypatch.setattr(session_review_module, "enqueue_value_sample_batched", fake_enqueue)
    monkeypatch.setattr(sys, "argv", _argv(volume, code))
    fa.main()
    report = json.loads(capsys.readouterr().out)

    assert report["already_in_dataset"] == 1 and report["to_queue"] == 1
    assert queued["wanted"] == [k2]
    assert [r["inputs"]["sample_key"] for r in queued["records"]] == [k2]
    assert json.loads((volume / "job-7" / "faithfulness" / "sample_manifest.json").read_text())["already_in_dataset"] == 1
    kept = fa.read_records(_spark({"d": [answered]}), F, "d", [k1])
    assert kept[k1]["value"] == "no"


def test_the_jobs_yml_job_and_gate_arguments_are_wired():
    import yaml

    cfg = yaml.safe_load((REPO / "bundles" / "evals" / "resources" / "jobs.yml").read_text(encoding="utf-8"))
    job = cfg["resources"]["jobs"]["cap_faithfulness_sample"]
    assert job["name"] == "cap-faithfulness-sample"
    assert job["run_as"] == {"service_principal_name": "${var.eval_application_id}"}
    assert "schedule" not in job and "on_failure" in job["email_notifications"]
    assert [p["name"] for p in job["parameters"]] == [
        "run_id",
        "per_cell",
        "seed",
        "pool_run_ids",
        "dry_run",
        "backfill_meta_only",
    ]
    task = job["tasks"][0]
    assert task["environment_key"] == "review" and task["max_retries"] == 0
    params = task["python_wheel_task"]["parameters"]
    assert params[0] == "evals/harbor/cap_harbor/faithfulness.py"
    for p in job["parameters"]:
        assert f"--{p['name'].replace('_', '-')}" in params
        assert "{{job.parameters." + p["name"] + "}}" in params
    assert params[params.index("--dataset") + 1] == "${var.catalog}.cap_evals.faithfulness_review"
    assert params[params.index("--answers-table") + 1] == "${var.catalog}.cap_evals.faithfulness_answers"
    assert params[params.index("--meta-table") + 1] == "${var.catalog}.cap_evals.faithfulness_item_meta"
    assert params[params.index("--hmac-secret") + 1] == "${var.catalog}.cap_secrets.cap_faithfulness_hmac"
    assert params[params.index("--reviewers") + 1] == "${var.reviewers_group}"
    assert params[params.index("--enqueue-managed-queue") + 1] == "false"
    assert task["python_wheel_task"]["entry_point"] == "run"

    gates = [t for j in cfg["resources"]["jobs"].values() for t in j.get("tasks", []) if t.get("task_key") == "gate"]
    assert len(gates) == 3
    for gate in gates:
        args = gate["python_wheel_task"]["parameters"]
        assert args[args.index("--faithfulness-dataset") + 1] == "${var.catalog}.cap_evals.faithfulness_review"
        assert args[args.index("--faithfulness-answers-table") + 1] == "${var.catalog}.cap_evals.faithfulness_answers"
        assert args[args.index("--faithfulness-hmac-secret") + 1] == "${var.catalog}.cap_secrets.cap_faithfulness_hmac"
        assert args[args.index("--judge-scores-table") + 1] == "${var.catalog}.cap_evals.judge_scores"


# ---- Release Y dual-store merge (faithfulness_review + faithfulness_answers) & legacy strict mapping ----

def test_dual_store_merge_latest_per_reviewer_wins_across_stores():
    """One answer per (sample_key, reviewer): the latest timestamp wins across BOTH faithfulness_review and faithfulness_answers."""
    k1, k2 = fa.sample_key("t-merge-1"), fa.sample_key("t-merge-2")
    tables = {
        "cat.cap_evals.faithfulness_review": [
            {
                "inputs": json.dumps({"sample_key": k1, "queued_at": "2026-12-04T00:00:00+00:00"}),
                "expectations": json.dumps({fa.QUESTION: {"value": "no", "answered_by": "human:alice", "answered_at": "2026-12-04T01:00:00+00:00"}}),
            },
            {
                "inputs": json.dumps({"sample_key": k2, "queued_at": "2026-12-04T00:00:00+00:00"}),
                "expectations": json.dumps({fa.QUESTION: {"value": "yes", "answered_by": "human:bob", "answered_at": "2026-12-05T10:00:00+00:00"}}),
            },
        ],
        "cat.cap_evals.faithfulness_answers": [
            # Alice updates her answer later in /review -> answers table wins for k1.
            {
                "sample_key": k1, "event_kind": "answer", "level": "as_is",
                "answered_by": "human:alice", "answered_at": "2026-12-05T02:00:00+00:00",
            },
            # Bob answered earlier in /review, later updated in dataset -> dataset wins for k2.
            {
                "sample_key": k2, "event_kind": "answer", "level": "rework",
                "answered_by": "human:bob", "answered_at": "2026-12-04T02:00:00+00:00",
            },
            # Skip event is ignored even if it has a later timestamp.
            {
                "sample_key": k1, "event_kind": "skip", "level": None,
                "answered_by": "human:carol", "answered_at": "2026-12-06T00:00:00+00:00",
            },
        ],
    }
    # Auto-derives cat.cap_evals.faithfulness_answers from cat.cap_evals.faithfulness_review
    got = fa.read_records(_spark(tables), F, "cat.cap_evals.faithfulness_review", [k1, k2])
    assert got[k1]["value"] == "as_is" and got[k1]["answered_by"] == "human:alice" and got[k1]["source"] == "answers"
    assert got[k2]["value"] == "yes" and got[k2]["answered_by"] == "human:bob" and got[k2]["source"] == "dataset"


def test_dual_store_merge_person_always_beats_judge_and_decisive_beats_unsure():
    """A human answer always outranks a newer judge answer; a second human's decisive level beats an earlier human unsure."""
    k_judge, k_second = fa.sample_key("t-judge"), fa.sample_key("t-second")
    tables = {
        "ds": [
            {
                "inputs": json.dumps({"sample_key": k_judge, "queued_at": "2026-12-04T00:00:00+00:00"}),
                "expectations": json.dumps({fa.QUESTION: {"value": "wrong", "answered_by": "judge:faithfulness@abc123", "answered_at": "2026-12-06T00:00:00+00:00"}}),
            },
            {
                "inputs": json.dumps({"sample_key": k_second, "queued_at": "2026-12-04T00:00:00+00:00"}),
                "expectations": "{}",
            },
        ],
        "ans": [
            # Human answered earlier than judge -> human STILL wins.
            {
                "sample_key": k_judge, "event_kind": "answer", "level": "small_fixes",
                "answered_by": "human:alice", "answered_at": "2026-12-05T01:00:00+00:00",
            },
            # Reviewer A says unsure, Reviewer B resolves with rework -> B's decisive answer wins.
            {
                "sample_key": k_second, "event_kind": "answer", "level": "unsure",
                "answered_by": "human:alice", "answered_at": "2026-12-05T01:00:00+00:00",
            },
            {
                "sample_key": k_second, "event_kind": "answer", "level": "rework",
                "answered_by": "human:bob", "answered_at": "2026-12-05T02:00:00+00:00",
            },
        ],
    }
    got = fa.read_records(_spark(tables), F, "ds", [k_judge, k_second], answers_table="ans")
    assert got[k_judge]["value"] == "small_fixes" and got[k_judge]["answered_by"] == "human:alice"
    assert got[k_second]["value"] == "rework" and got[k_second]["answered_by"] == "human:bob"


def test_legacy_yes_maps_to_yes_under_accept_and_unmapped_excluded_under_strict():
    """Legacy binary 'yes' counts as yes under 'accept', and is excluded as 'unmapped' under 'strict' with the count shown on card.faithfulness."""
    assert fa.map_to_binary("yes", cutoff="accept") == "yes"
    assert fa.map_to_binary("no", cutoff="accept") == "no"
    assert fa.map_to_binary("yes", cutoff="strict") == "unmapped"
    assert fa.map_to_binary("no", cutoff="strict") == "no"
    assert fa.map_to_binary("as_is", cutoff="strict") == "yes"
    assert fa.map_to_binary("small_fixes", cutoff="strict") == "no"

    observations = [
        obs("current", "pass", "yes", i=0),          # legacy yes -> unmapped under strict!
        obs("current", "pass", "as_is", i=1),        # strict yes
        obs("current", "pass", "small_fixes", i=2),  # strict no (fp)
        obs("current", "fail", "no", i=3),           # legacy no -> strict no
        obs("current", "fail", "wrong", i=4),        # strict no
    ]
    s_accept = fa.summarize(observations, yes_cutoff="accept")["current"]
    assert s_accept["human"] == 5 and s_accept["unmapped"] == 0 and (s_accept["fp"], s_accept["fp_n"]) == (0, 3)
    lbl_accept = fa.label_of({"current": s_accept})
    assert "cutoff=accept;levels=1/1/0/1" in lbl_accept and "unmapped=" not in lbl_accept

    s_strict = fa.summarize(observations, yes_cutoff="strict")["current"]
    assert s_strict["human"] == 4 and s_strict["unmapped"] == 1
    assert (s_strict["fp"], s_strict["fp_n"]) == (1, 2)  # legacy yes excluded from fp_n!
    assert (s_strict["fn"], s_strict["fn_n"]) == (0, 2)  # legacy no + wrong both counted as no
    lbl_strict = fa.label_of({"current": s_strict})
    assert "cutoff=strict;levels=1/1/0/1;unmapped=1" in lbl_strict


def test_main_enqueue_managed_queue_false_merges_records_without_queueing(tmp_path, monkeypatch, capsys):
    """When --enqueue-managed-queue=false, blind records are written to faithfulness_review for /review without queueing to the legacy managed queue."""
    from cap_harbor import review as review_module
    from cap_harbor import session_review as session_review_module

    monkeypatch.setenv("MLFLOW_DATABRICKS_ENDPOINT_HTTP_RETRY_TIMEOUT", "60")
    monkeypatch.setattr(sys, "path", list(sys.path))
    monkeypatch.setattr(fa, "read_hmac_secret", lambda _name: _TEST_HMAC_KEY)
    volume, code, trials = _job_fixture(tmp_path)
    _fake_pyspark(monkeypatch, _spark({"t": trials}))
    monkeypatch.setitem(sys.modules, "mlflow", SimpleNamespace(set_tracking_uri=lambda uri: None,
                                                              set_experiment=lambda name: SimpleNamespace(experiment_id="e1")))
    ds = _FakeDataset()
    monkeypatch.setattr(review_module, "dataset_for", lambda name, experiment_id, spark, reviewers: ds)

    def fail_if_called(*args, **kwargs):
        raise AssertionError("enqueue_value_sample_batched must not run when --enqueue-managed-queue=false")

    monkeypatch.setattr(session_review_module, "enqueue_value_sample_batched", fail_if_called)
    monkeypatch.setattr(sys, "argv", _argv(volume, code, "--enqueue-managed-queue", "false"))
    fa.main()
    report = json.loads(capsys.readouterr().out)
    assert report["queued"] == {
        "items": 0,
        "records": 2,
        "meta_written": 0,
        "meta_volume_written": 0,
        "meta_volume_backfilled": 0,
        "queues": [],
    }
    assert len(ds._rows) == 2


# ---- Release Y Contract v4: HMAC sample_key, faithfulness_item_meta, harness terms & S1 scrub boundary ----


def test_contract_v4_hmac_sample_key_cannot_match_unsalted_and_main_fails_closed_without_secret(tmp_path, monkeypatch):
    unsalted = fa.sample_key("tid-secret-1")
    salted_a = fa.sample_key("tid-secret-1", hmac_key=b"env-secret-a")
    salted_b = fa.sample_key("tid-secret-1", hmac_key=b"env-secret-b")
    assert len(salted_a) == 32 and salted_a.startswith("h1_") and fa.is_hmac_sample_key(salted_a)
    assert not fa.is_hmac_sample_key(unsalted)
    assert salted_a != unsalted and salted_a != salted_b
    assert salted_a == fa.sample_key("tid-secret-1", hmac_key="env-secret-a")
    with pytest.raises(ValueError, match="non-empty"):
        fa.sample_key("tid-secret-1", hmac_key=b"")

    # M17 11:01Z: legacy unsalted keys are excluded from pooling when HMAC keys are present (don't delete, exclude by format).
    mixed_pool = [
        {"measurement": "m-old", "suite_digest": "sd-1", "sample_key": unsalted, "setup": "current", "grader": "pass", "value": "no", "human": True},
        {"measurement": "m-new", "suite_digest": "sd-1", "sample_key": salted_a, "setup": "current", "grader": "pass", "value": "yes", "human": True},
    ]
    p_res = fa.pooled(mixed_pool)["current"]
    assert p_res["sampled"] == 1 and p_res["fp"] == 0 and p_res["fp_n"] == 1

    # main() fails closed when --hmac-secret is omitted.
    monkeypatch.setenv("MLFLOW_DATABRICKS_ENDPOINT_HTTP_RETRY_TIMEOUT", "60")
    monkeypatch.setattr(sys, "path", list(sys.path))
    volume, code, trials = _job_fixture(tmp_path)
    _fake_pyspark(monkeypatch, _spark({"t": trials}))
    monkeypatch.setattr(sys, "argv", [
        "faithfulness.py", "--run-id", "job-7", "--trials-table", "t", "--volume", str(volume),
        "--code-dir", str(code), "--dataset", "d", "--experiment", "e", "--dry-run", "true",
    ])
    with pytest.raises(RuntimeError, match="--hmac-secret"):
        fa.main()


def test_review_dataset_for_drops_modify_when_grant_modify_false(monkeypatch, capsys):
    """Owner 11:01Z + M17 11:38Z should: when --enqueue-managed-queue=false (/review writes only to
    faithfulness_answers), reviewers get SELECT only on faithfulness_review, MODIFY revoke failures log
    their error type, and SHOW GRANTS ON TABLE prints a WARN for any reviewer that still holds MODIFY."""
    from cap_harbor import review as review_module

    sql_calls: list[str] = []
    fake_grants: list[dict] = [{"Principal": "alice@co.com", "ActionType": "SELECT"}]
    fail_revoke = {"on": False}

    def fake_sql(q: str):
        sql_calls.append(q)
        if q.startswith("REVOKE MODIFY") and fail_revoke["on"]:
            raise RuntimeError("PERMISSION_DENIED on REVOKE")
        if q.startswith("SHOW GRANTS"):
            return SimpleNamespace(collect=lambda: list(fake_grants))
        return None

    fake_spark = SimpleNamespace(sql=fake_sql)
    fake_ds = SimpleNamespace(name="cat.cap_evals.faithfulness_review")
    fake_datasets = SimpleNamespace(get_dataset=lambda name: fake_ds, create_dataset=lambda name, experiment_id: fake_ds)
    monkeypatch.setitem(sys.modules, "mlflow", SimpleNamespace(genai=SimpleNamespace(datasets=fake_datasets)))
    monkeypatch.setitem(sys.modules, "mlflow.genai", SimpleNamespace(datasets=fake_datasets))

    # 1. Clean revoke verified via SHOW GRANTS -> no WARN printed.
    review_module.dataset_for("cat.cap_evals.faithfulness_review", "exp-1", fake_spark, ["alice@co.com"], grant_modify=False)
    out_clean = capsys.readouterr().out
    assert "GRANT SELECT ON TABLE cat.cap_evals.faithfulness_review TO `alice@co.com`" in sql_calls
    assert "REVOKE MODIFY ON TABLE cat.cap_evals.faithfulness_review FROM `alice@co.com`" in sql_calls
    assert "SHOW GRANTS ON TABLE cat.cap_evals.faithfulness_review" in sql_calls
    assert not any("GRANT SELECT, MODIFY" in q for q in sql_calls)
    assert "WARN:" not in out_clean

    # 2. Failed REVOKE MODIFY + SHOW GRANTS still showing MODIFY -> logs error type AND prints WARN naming principal!
    sql_calls.clear()
    fail_revoke["on"] = True
    fake_grants.append({"Principal": "alice@co.com", "ActionType": "MODIFY"})
    review_module.dataset_for("cat.cap_evals.faithfulness_review", "exp-1", fake_spark, ["alice@co.com"], grant_modify=False)
    out_warn = capsys.readouterr().out
    assert "WARN: REVOKE MODIFY on cat.cap_evals.faithfulness_review from alice@co.com failed (RuntimeError)" in out_warn
    assert "WARN: reviewer alice@co.com still holds MODIFY on cat.cap_evals.faithfulness_review after revoke attempt" in out_warn

    # 3. Legacy grant_modify=True grants SELECT, MODIFY without revoking.
    sql_calls.clear()
    review_module.dataset_for("cat.cap_evals.faithfulness_review", "exp-1", fake_spark, ["alice@co.com"], grant_modify=True)
    assert "GRANT SELECT, MODIFY ON TABLE cat.cap_evals.faithfulness_review TO `alice@co.com`" in sql_calls


def test_gate_emits_explicit_unavailable_card_label_only_when_hmac_records_exist(monkeypatch, capsys, tmp_path):
    """M17 11:01Z + 11:38Z: gate.py emits 'faithfulness=unavailable:hmac_secret_missing' ONLY when HMAC-keyed
    faithfulness records exist and cannot be joined because the secret is missing; an ordinary gated run with
    nothing sampled still omits card.faithfulness cleanly."""
    from test_gate_baselines import SAME, nightly

    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text("margin: 0.10\n", encoding="utf-8")
    monkeypatch.setattr(fa, "read_hmac_secret", lambda _name: (_ for _ in ()).throw(RuntimeError("NOT_FOUND: missing hmac")))

    # 1. Ordinary unsampled run (faithfulness table empty) -> card.faithfulness is OMITTED!
    report_unsampled, _ = nightly(
        monkeypatch, capsys, tmp_path,
        [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
        faithfulness=[],
        argv=(
            "--print-only",
            "--faithfulness-dataset", "f",
            "--faithfulness-hmac-secret", "cat.cap_secrets.cap_faithfulness_hmac",
        ),
    )
    assert "card.faithfulness" not in report_unsampled["card"]

    # 2. Measurement WITH HMAC-keyed faithfulness records when secret is missing -> explicit unavailable label!
    hmac_key_sample = fa.sample_key("tid-any", hmac_key=b"some-secret")
    report_sampled, _ = nightly(
        monkeypatch, capsys, tmp_path,
        [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
        faithfulness=[{"inputs": json.dumps({"sample_key": hmac_key_sample}), "expectations": "{}"}],
        argv=(
            "--print-only",
            "--faithfulness-dataset", "f",
            "--faithfulness-hmac-secret", "cat.cap_secrets.cap_faithfulness_hmac",
        ),
    )
    assert report_sampled["card"]["card.faithfulness"] == fa.UNAVAILABLE_HMAC_LABEL
    assert report_sampled["card"]["card.faithfulness"] == "faithfulness=unavailable:hmac_secret_missing"

    # 3. Empty --faithfulness-hmac-secret (flag omitted or empty) with HMAC records present -> explicit unavailable label!
    report_empty_flag, _ = nightly(
        monkeypatch, capsys, tmp_path,
        [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})],
        faithfulness=[{"inputs": json.dumps({"sample_key": hmac_key_sample}), "expectations": "{}"}],
        argv=(
            "--print-only",
            "--faithfulness-dataset", "f",
            "--faithfulness-hmac-secret", "",
        ),
    )
    assert report_empty_flag["card"]["card.faithfulness"] == fa.UNAVAILABLE_HMAC_LABEL

    # 4. Pushdown check: has_hmac_faithfulness_records pushes down startswith('h1_') + limit(1) and collects <= 1 row.
    seen_limits: list[int] = []
    collected_lens: list[int] = []

    class _TrackedFrame(Frame):
        def select(self, *cols):
            return _TrackedFrame(super().select(*cols).rows)

        def where(self, pred):
            return _TrackedFrame(super().where(pred).rows)

        def limit(self, n: int):
            seen_limits.append(n)
            return _TrackedFrame(super().limit(n).rows)

        def collect(self):
            out = super().collect()
            collected_lens.append(len(out))
            return out

    many_rows = [{"inputs": json.dumps({"sample_key": fa.sample_key(f"legacy-{i}")})} for i in range(50)] + [
        {"inputs": json.dumps({"sample_key": fa.sample_key(f"hmac-{i}", hmac_key=b"k")})} for i in range(50)
    ]
    tracked_spark = SimpleNamespace(
        catalog=SimpleNamespace(tableExists=lambda name: name == "cat.cap_evals.faithfulness_review"),
        table=lambda _name: _TrackedFrame(many_rows),
    )
    assert fa.has_hmac_faithfulness_records(tracked_spark, F, "cat.cap_evals.faithfulness_review") is True
    assert seen_limits == [1]
    assert collected_lens == [1]


def test_read_records_uses_mlflow_v3172_last_update_time_column_and_answers_pushes_down_isin():
    """Producer-sourced MLflow 3.17.2 DatasetRecord schema check (mlflow/mlflow@d0b397f85b602e8f146be0d0373b28bba2ca2b74,
    mlflow/entities/dataset_record.py:32-43): UC eval dataset tables expose `last_update_time` (not `last_updated_time`),
    and read_answers_table pushes down `sample_key IN (...)` before `.collect()`."""
    from datetime import datetime, timezone

    # Exact column set from mlflow/mlflow@d0b397f85b602e8f146be0d0373b28bba2ca2b74 (v3.17.2) DatasetRecord.
    mlflow_v3172_cols = [
        "dataset_record_id",
        "inputs",
        "outputs",
        "expectations",
        "tags",
        "source",
        "source_id",
        "source_type",
        "created_time",
        "created_by",
        "last_update_time",
        "last_updated_by",
    ]
    assert "last_updated_time" not in mlflow_v3172_cols
    assert "last_updated_time" not in (HARBOR_DIR / "cap_harbor" / "faithfulness.py").read_text(encoding="utf-8")

    k_dt = fa.sample_key("tid-dt", hmac_key=b"secret")
    k_ms = fa.sample_key("tid-ms", hmac_key=b"secret")
    # Managed-UI row has no expectations.answered_at (only MLflow's `last_update_time`); both datetime and epoch-ms
    # representations are newer than the older OBO answer row and MUST win "latest answer wins".
    newer_dt = datetime(2026, 12, 5, 10, 0, 0, tzinfo=timezone.utc)
    newer_ms = int(datetime(2026, 12, 5, 11, 0, 0, tzinfo=timezone.utc).timestamp() * 1000)
    ds_rows = [
        {
            "dataset_record_id": "rec-1",
            "inputs": json.dumps({"sample_key": k_dt, "queued_at": "2026-12-05T01:00:00+00:00"}),
            "expectations": json.dumps({"faithfulness_verdict": {"value": "wrong", "answered_by": "human:alice"}}),
            "last_update_time": newer_dt,
        },
        {
            "dataset_record_id": "rec-2",
            "inputs": json.dumps({"sample_key": k_ms, "queued_at": "2026-12-05T01:00:00+00:00"}),
            "expectations": json.dumps({"faithfulness_verdict": {"value": "rework", "answered_by": "human:alice"}}),
            "last_update_time": newer_ms,
        },
    ]
    ans_rows = [
        # Older answers for k_dt and k_ms (must lose to newer last_update_time from faithfulness_review).
        {"sample_key": k_dt, "event_kind": "answer", "level": "as_is", "answered_by": "human:alice",
         "answered_at": "2026-12-05T05:00:00+00:00"},
        {"sample_key": k_ms, "event_kind": "answer", "level": "as_is", "answered_by": "human:alice",
         "answered_at": "2026-12-05T05:00:00+00:00"},
        # Unrelated rows that MUST be filtered out by Spark `.where(sample_key.isin(...))` before `.collect()`.
        *[{"sample_key": fa.sample_key(f"other-{i}", hmac_key=b"secret"), "event_kind": "answer",
           "level": "as_is", "answered_by": "human:bob", "answered_at": "2026-12-05T06:00:00+00:00"}
          for i in range(40)],
    ]
    answers_collected: list[int] = []

    class _TrackedAnswersFrame(Frame):
        def where(self, pred):
            return _TrackedAnswersFrame(super().where(pred).rows, self.columns)

        def select(self, *cols):
            return _TrackedAnswersFrame(super().select(*cols).rows, self.columns)

        def collect(self):
            out = super().collect()
            answers_collected.append(len(out))
            return out

    ans_cols = ["sample_key", "event_kind", "level", "answered_by", "answered_at"]
    spark = SimpleNamespace(
        catalog=SimpleNamespace(tableExists=lambda name: name in ("d", "a")),
        table=lambda name: (
            Frame(ds_rows, columns=mlflow_v3172_cols)
            if name == "d"
            else _TrackedAnswersFrame(ans_rows, columns=ans_cols)
        ),
    )
    recs = fa.read_records(spark, F, "d", [k_dt, k_ms], answers_table="a")
    assert recs[k_dt]["value"] == "wrong" and recs[k_dt]["source"] == "dataset"
    assert recs[k_ms]["value"] == "rework" and recs[k_ms]["source"] == "dataset"
    assert answers_collected == [2]


def test_contract_v4_scrub_boundary_catches_hyphen_and_dot_joined_terms_and_preserves_ordinary_code():
    rows = [
        {
            "run_id": "job-555", "trial_id": "job-555-t1", "trial_name": "t1__0", "comparison": "job-550",
            "model": "anthropic/cat.cap_gateway.coding_default", "variant": "var_alpha", "arm": "current",
            "harness": "claude-code",
        },
        {
            "run_id": "job-556", "trial_id": "job-556-t1", "trial_name": "t1__0", "comparison": "job-550",
            "model": "anthropic/cat.cap_gateway.coding_opus", "variant": "policy:strict", "arm": "v2",
            "harness": "cursor-agent",
        },
        {
            "run_id": "job-557", "trial_id": "job-557-t1", "trial_name": "t1__0", "comparison": "job-550",
            "model": "openai/cat.cap_gateway.coding_codex", "variant": None, "arm": "skill:notes@v2",
            "harness": "codex",
        },
    ]
    terms = fa.identifying_terms(rows)
    # Distinctive IDs MUST be emitted:
    for expected in (
        "claude-code", "cursor-agent",
        "coding_default", "coding_opus", "coding_codex",
        "cat.cap_gateway.coding_default", "anthropic/cat.cap_gateway.coding_opus",
        "job-555", "job-556", "job-550",
        "arm:v2", "skill:notes@v2", "arm:skill:notes@v2", "var_alpha", "policy:strict",
    ):
        assert expected in terms
    # Common words / bare aliases / bare arm names / provider prefixes MUST NOT be emitted (4c M1' fix):
    for forbidden in ("claude", "cursor", "codex", "current", "anthropic", "openai", "v2"):
        assert forbidden not in terms

    # Ordinary code & prose MUST stay completely intact when scrubbed with real identifying_terms(rows):
    ordinary = (
        "import anthropic\n"
        "cur = conn.cursor()\n"
        "self.cursor.execute('SELECT 1')\n"
        "current = items[0]\n"
        "# keep the current API in app/db/cursor.py\n"
        "# Ask Claude to summarize\n"
    )
    assert fa.scrub(ordinary, terms) == ordinary

    # S1: hyphen-joined and dot-joined distinctive IDs MUST be scrubbed instead of leaking:
    out = fa.scrub("repo=sample_harness_x-repo model=foo.coding_opus agent=claude-code-runner", ["sample_harness_x", *terms])
    assert "sample_harness_x" not in out
    assert "coding_opus" not in out
    assert "claude-code" not in out
    assert out == "repo=<redacted>-repo model=foo.<redacted> agent=<redacted>-runner"


def test_shared_scrub_terms_fixture_matches_identifying_terms_producer():
    """Owner 11:21Z: shared repo fixture is regenerated from real identifying_terms(rows) and asserted equal,
    so any drift on either Python producer or TypeScript consumer fails tests."""
    fixture_path = REPO / "tests" / "admin" / "shared" / "__fixtures__" / "scrub-terms.json"
    doc = json.loads(fixture_path.read_text(encoding="utf-8"))
    regenerated = fa.identifying_terms(doc["rows"])
    assert regenerated == doc["scrub_terms"]
    for sample in doc["preserved_code_samples"]:
        assert fa.scrub(sample, regenerated) == sample, f"ordinary code mangled: {sample!r}"


def test_contract_v4_item_meta_tf_schema_twin_and_write_on_sampling(tmp_path, monkeypatch, capsys):
    import re
    from cap_harbor import review as review_module

    tf_text = (REPO / "infra" / "terraform" / "workspace" / "eval_results.tf").read_text(encoding="utf-8")
    m = re.search(r'resource\s+"databricks_sql_table"\s+"faithfulness_item_meta"\s*\{([\s\S]*?)^\}', tf_text, re.M)
    assert m, "databricks_sql_table.faithfulness_item_meta missing from eval_results.tf"
    tf_cols = set(re.findall(r'column\s*\{[^}]*?name\s*=\s*"([^"]+)"', m.group(1), re.S))
    assert tf_cols == fa.ITEM_META_COLUMNS
    assert '"delta.appendOnly" = "true"' in m.group(1)

    # End-to-end sampling writes HMAC keys + cells + scrub_terms (incl. harness) into faithfulness_item_meta.
    monkeypatch.setenv("MLFLOW_DATABRICKS_ENDPOINT_HTTP_RETRY_TIMEOUT", "60")
    monkeypatch.setattr(sys, "path", list(sys.path))
    monkeypatch.setattr(fa, "read_hmac_secret", lambda _name: _TEST_HMAC_KEY)
    volume, code, trials = _job_fixture(tmp_path)
    for tr in trials:
        tr["harness"] = "claude-code"
    written_meta: list[dict] = []

    class _FakeMetaWriter:
        def __init__(self, rows, schema):
            self._rows = rows
            self._schema = schema

        @property
        def write(self):
            return SimpleNamespace(mode=lambda _m: SimpleNamespace(saveAsTable=self._save))

        def _save(self, tbl):
            cols = self._schema.fieldNames()
            for r in self._rows:
                written_meta.append({"table": tbl, **dict(zip(cols, r))})

    base_spark = _spark({"t": trials, "cat.cap_evals.faithfulness_item_meta": []})
    meta_schema = SimpleNamespace(fieldNames=lambda: ["sample_key", "cell", "scrub_terms_json", "created_at"])

    def _table(name):
        if name == "cat.cap_evals.faithfulness_item_meta":
            return SimpleNamespace(schema=meta_schema)
        return base_spark.table(name)

    spark = SimpleNamespace(
        table=_table,
        catalog=base_spark.catalog,
        conf=base_spark.conf,
        createDataFrame=lambda rows, schema: _FakeMetaWriter(rows, schema),
    )
    _fake_pyspark(monkeypatch, spark)
    monkeypatch.setitem(sys.modules, "mlflow", SimpleNamespace(set_tracking_uri=lambda uri: None,
                                                              set_experiment=lambda name: SimpleNamespace(experiment_id="e1")))
    ds = _FakeDataset()
    monkeypatch.setattr(review_module, "dataset_for", lambda name, experiment_id, spark, reviewers: ds)
    monkeypatch.setattr(sys, "argv", _argv(
        volume, code, "--enqueue-managed-queue", "false", "--meta-table", "cat.cap_evals.faithfulness_item_meta",
    ))
    fa.main()
    report = json.loads(capsys.readouterr().out)
    assert report["queued"]["meta_written"] == 2
    assert len(written_meta) == 2
    by_key = {r["sample_key"]: r for r in written_meta}
    k1 = fa.sample_key("tid-1", hmac_key=_TEST_HMAC_KEY)
    k2 = fa.sample_key("tid-2", hmac_key=_TEST_HMAC_KEY)
    assert set(by_key) == {k1, k2}
    assert by_key[k1]["cell"] == "current/pass"
    assert by_key[k2]["cell"] == "current/fail"
    scrub_terms = json.loads(by_key[k1]["scrub_terms_json"])
    assert "claude-code" in scrub_terms and "coding_default" in scrub_terms and "job-7" in scrub_terms

    # Measurement observations join cleanly via HMAC key (and prefer HMAC over legacy).
    ans_rows = [{"sample_key": k1, "event_kind": "answer", "level": "as_is", "answered_by": "human:alice", "answered_at": "2026-12-05T02:00:00+00:00"}]
    ds_rows = [{"inputs": json.dumps({"sample_key": k1, "queued_at": "2026-12-05T01:00:00+00:00"}), "expectations": "{}"}]
    found = fa.measurement_observations(
        _spark({"t": trials, "d": ds_rows, "ans": ans_rows}), F,
        trials_table="t", dataset="d", run_id="job-7", answers_table="ans", hmac_key=_TEST_HMAC_KEY,
    )
    assert len(found["observations"]) == 1
    assert found["observations"][0]["sample_key"] == k1
    assert found["observations"][0]["value"] == "as_is"


# ---- S1-1 Option 2: blind-review item-metadata sidecar volume ----


def test_s1_1_faithfulness_meta_volume_declared_without_inline_grants_and_wired_in_jobs():
    import yaml

    vol_doc = yaml.safe_load((REPO / "bundles" / "core" / "resources" / "volumes.yml").read_text(encoding="utf-8"))
    vol = vol_doc["resources"]["volumes"]["faithfulness_meta"]
    assert vol["name"] == "faithfulness_meta"
    assert vol["volume_type"] == "MANAGED"
    assert "grants" not in vol, "grants must live authoritatively in eval_results.tf, never inline on volumes.yml"

    jobs_doc = yaml.safe_load((REPO / "bundles" / "evals" / "resources" / "jobs.yml").read_text(encoding="utf-8"))
    job = jobs_doc["resources"]["jobs"]["cap_faithfulness_sample"]
    param_names = {p["name"]: p.get("default") for p in job["parameters"]}
    assert param_names["backfill_meta_only"] == "false"
    argv = job["tasks"][0]["python_wheel_task"]["parameters"]
    assert "--meta-volume" in argv
    assert argv[argv.index("--meta-volume") + 1] == "/Volumes/${var.catalog}/cap_evals/faithfulness_meta"
    assert "--backfill-meta-only" in argv
    assert argv[argv.index("--backfill-meta-only") + 1] == "{{job.parameters.backfill_meta_only}}"


def test_s1_1_meta_sidecar_validation_and_path_traversal_refusal():
    from datetime import datetime, timezone

    good_row = {
        "sample_key": "h1_0123456789abcdef0123456789abcdef",
        "cell": "current/pass",
        "scrub_terms_json": json.dumps(["job-7", "coding_opus", "job-7"]),
        "created_at": datetime(2026, 12, 12, 6, 54, tzinfo=timezone.utc),
    }
    doc = fa.build_meta_sidecar_doc(good_row)
    assert set(doc) == fa.META_SIDECAR_KEYS
    assert doc["schema_version"] == 1
    assert doc["sample_key"] == good_row["sample_key"]
    assert doc["cell"] == "current/pass"
    assert doc["scrub_terms"] == ["coding_opus", "job-7"]
    assert doc["created_at"] == "2026-12-12T06:54:00+00:00"

    # Extra/forbidden keys (blind-safety invariant) must fail closed.
    for forbidden in ("arm", "model", "reward", "run_id", "trial_id", "task_name"):
        with pytest.raises(ValueError, match="disallowed key"):
            fa.validate_meta_sidecar_doc({**doc, forbidden: "leak"})

    # Wrong schema_version or bool must fail closed.
    with pytest.raises(ValueError, match="schema_version"):
        fa.validate_meta_sidecar_doc({**doc, "schema_version": 2})
    with pytest.raises(ValueError, match="schema_version"):
        fa.validate_meta_sidecar_doc({**doc, "schema_version": True})

    # Path traversal / illegal characters in sample_key must fail closed.
    for bad_key in ("../escape", "a/b", "key.json", "key with space", "", "a" * 129):
        with pytest.raises(ValueError, match="invalid sample_key"):
            fa.validate_sample_key_filename(bad_key)

    # Oversize sidecar (> 256 KiB) must fail closed.
    with pytest.raises(ValueError, match="exceeds max size"):
        fa.validate_meta_sidecar_doc({**doc, "scrub_terms": ["x" * 300_000]})


def test_s1_1_write_and_idempotent_backfill_meta_volume(tmp_path, monkeypatch, capsys):
    from datetime import datetime, timezone

    meta_vol = tmp_path / "faithfulness_meta"
    k1 = "h1_11111111111111111111111111111111"
    k2 = "h1_22222222222222222222222222222222"
    r1 = {
        "sample_key": k1,
        "cell": "current/pass",
        "scrub_terms_json": json.dumps(["coding_default", "job-1"]),
        "created_at": datetime(2026, 12, 10, 1, 0, tzinfo=timezone.utc),
    }
    r2 = {
        "sample_key": k2,
        "cell": "candidate/fail",
        "scrub_terms_json": json.dumps(["coding_opus", "job-2"]),
        "created_at": datetime(2026, 12, 11, 2, 0, tzinfo=timezone.utc),
    }
    assert fa.write_item_meta_volume_files(meta_vol, [r1], overwrite=False) == 1
    p1 = meta_vol / "v1" / "items" / f"{k1}.json"
    assert p1.is_file()
    first_bytes = p1.read_bytes()
    # Second write with overwrite=False is idempotent (writes 0, preserves existing file).
    assert fa.write_item_meta_volume_files(meta_vol, [{**r1, "cell": "changed/fail"}], overwrite=False) == 0
    assert p1.read_bytes() == first_bytes

    # --backfill-meta-only=true writes only missing r2 without needing --run-id or HMAC secret.
    spark = _spark({"cat.cap_evals.faithfulness_item_meta": [r1, r2]})
    _fake_pyspark(monkeypatch, spark)
    monkeypatch.setattr(sys, "path", list(sys.path))
    monkeypatch.setattr(sys, "argv", [
        "faithfulness.py",
        "--trials-table", "t",
        "--volume", str(tmp_path / "harbor_runs"),
        "--code-dir", str(HARBOR_DIR),
        "--dataset", "cat.cap_evals.faithfulness_review",
        "--meta-table", "cat.cap_evals.faithfulness_item_meta",
        "--meta-volume", str(meta_vol),
        "--experiment", "/Shared/exp",
        "--backfill-meta-only", "true",
    ])
    fa.main()
    out = json.loads(capsys.readouterr().out)
    assert out["mode"] == "backfill_meta_only"
    assert out["meta_volume_backfilled"] == 1
    p2 = meta_vol / "v1" / "items" / f"{k2}.json"
    assert p2.is_file()
    d2 = json.loads(p2.read_text(encoding="utf-8"))
    assert set(d2) == fa.META_SIDECAR_KEYS
    assert d2["sample_key"] == k2
    assert d2["cell"] == "candidate/fail"
    assert d2["scrub_terms"] == ["coding_opus", "job-2"]


def test_s1_1_sampling_writes_volume_sidecars_and_backfills_preexisting_rows(tmp_path, monkeypatch, capsys):
    from datetime import datetime, timezone
    from cap_harbor import review as review_module

    monkeypatch.setenv("MLFLOW_DATABRICKS_ENDPOINT_HTTP_RETRY_TIMEOUT", "60")
    monkeypatch.setattr(sys, "path", list(sys.path))
    monkeypatch.setattr(fa, "read_hmac_secret", lambda _name: _TEST_HMAC_KEY)
    volume, code, trials = _job_fixture(tmp_path)
    meta_vol = tmp_path / "faithfulness_meta"
    pre_key = "h1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    pre_row = {
        "sample_key": pre_key,
        "cell": "current/pass",
        "scrub_terms_json": json.dumps(["job-legacy", "coding_legacy"]),
        "created_at": datetime(2026, 12, 1, 0, 0, tzinfo=timezone.utc),
    }

    written_meta: list[dict] = []

    class _FakeMetaWriter:
        def __init__(self, rows, schema):
            self._rows = rows
            self._schema = schema

        @property
        def write(self):
            return SimpleNamespace(mode=lambda _m: SimpleNamespace(saveAsTable=self._save))

        def _save(self, tbl):
            cols = self._schema.fieldNames()
            for r in self._rows:
                written_meta.append({"table": tbl, **dict(zip(cols, r))})

    base_spark = _spark({"t": trials, "cat.cap_evals.faithfulness_item_meta": [pre_row]})
    meta_schema = SimpleNamespace(fieldNames=lambda: ["sample_key", "cell", "scrub_terms_json", "created_at"])

    def _table(name):
        if name == "cat.cap_evals.faithfulness_item_meta":
            frame = base_spark.table(name)
            return SimpleNamespace(schema=meta_schema, select=frame.select, collect=frame.collect)
        return base_spark.table(name)

    spark = SimpleNamespace(
        table=_table,
        catalog=base_spark.catalog,
        conf=base_spark.conf,
        createDataFrame=lambda rows, schema: _FakeMetaWriter(rows, schema),
    )
    _fake_pyspark(monkeypatch, spark)
    monkeypatch.setitem(sys.modules, "mlflow", SimpleNamespace(set_tracking_uri=lambda uri: None,
                                                              set_experiment=lambda name: SimpleNamespace(experiment_id="e1")))
    ds = _FakeDataset()
    monkeypatch.setattr(review_module, "dataset_for", lambda name, experiment_id, spark, reviewers: ds)
    monkeypatch.setattr(sys, "argv", _argv(
        volume, code,
        "--enqueue-managed-queue", "false",
        "--meta-table", "cat.cap_evals.faithfulness_item_meta",
        "--meta-volume", str(meta_vol),
    ))
    fa.main()
    report = json.loads(capsys.readouterr().out)
    assert report["queued"]["meta_written"] == 2
    assert report["queued"]["meta_volume_written"] == 2
    assert report["queued"]["meta_volume_backfilled"] == 1
    k1 = fa.sample_key("tid-1", hmac_key=_TEST_HMAC_KEY)
    k2 = fa.sample_key("tid-2", hmac_key=_TEST_HMAC_KEY)
    for k in (k1, k2, pre_key):
        f = meta_vol / "v1" / "items" / f"{k}.json"
        assert f.is_file(), f"missing sidecar {f}"
        doc = json.loads(f.read_text(encoding="utf-8"))
        assert set(doc) == fa.META_SIDECAR_KEYS
        assert doc["sample_key"] == k


def test_s1_1_meta_sidecar_exact_256kib_cap_boundary_writes_compact_bytes(tmp_path):
    """Exact cap-boundary regression test: disk bytes equal measured compact bytes (no indent=2 overflow)."""
    from datetime import datetime, timezone

    meta_vol = tmp_path / "faithfulness_meta"
    key_ok = "h1_11111111111111111111111111111111"
    key_over = "h1_22222222222222222222222222222222"
    ts = datetime(2026, 12, 12, 0, 0, tzinfo=timezone.utc)

    # Measure overhead with one placeholder term, then pad to hit exact MAX_META_SIDECAR_BYTES.
    base_doc = fa.build_meta_sidecar_doc({
        "sample_key": key_ok,
        "cell": "current/pass",
        "scrub_terms_json": json.dumps(["a"]),
        "created_at": ts,
    })
    overhead = len(fa.serialize_meta_sidecar_bytes(base_doc)) - 1
    exact_term = "x" * (fa.MAX_META_SIDECAR_BYTES - overhead)

    # 1. Exactly MAX_META_SIDECAR_BYTES (262,144 B) succeeds and writes exact 262,144 bytes on disk.
    written = fa.write_item_meta_volume_files(meta_vol, [{
        "sample_key": key_ok,
        "cell": "current/pass",
        "scrub_terms_json": json.dumps([exact_term]),
        "created_at": ts,
    }])
    assert written == 1
    dest_ok = fa.meta_sidecar_path(meta_vol, key_ok)
    raw = dest_ok.read_bytes()
    assert len(raw) == fa.MAX_META_SIDECAR_BYTES
    assert b"\n  " not in raw  # compact JSON, no indent=2 expansion
    parsed = json.loads(raw.decode("utf-8"))
    assert parsed["scrub_terms"] == [exact_term]

    # 2. MAX_META_SIDECAR_BYTES + 1 (262,145 B) fails closed and writes nothing.
    with pytest.raises(ValueError, match="exceeds max size"):
        fa.write_item_meta_volume_files(meta_vol, [{
            "sample_key": key_over,
            "cell": "current/pass",
            "scrub_terms_json": json.dumps([exact_term + "y"]),
            "created_at": ts,
        }])
    assert not fa.meta_sidecar_path(meta_vol, key_over).exists()


