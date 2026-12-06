"""Deterministic Known-Answer Check tests (Row 2 automated check, Release Y).

Zero LLM calls, zero real Sandboxes, zero writes to append-only tables.
"""

from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path

import gate
from cap_harbor import known_answer as ka

HARBOR_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = HARBOR_DIR.parent.parent


def _make_heredoc_task(
    task_dir: Path,
    *,
    solve_sh: str,
    weak_sh: str | None = None,
) -> Path:
    (task_dir / "environment").mkdir(parents=True, exist_ok=True)
    (task_dir / "solution").mkdir(parents=True, exist_ok=True)
    (task_dir / "tests").mkdir(parents=True, exist_ok=True)
    (task_dir / "task.toml").write_text('[task]\nname = "t"\n', encoding="utf-8")
    (task_dir / "instruction.md").write_text("Fix the bug.\n", encoding="utf-8")
    (task_dir / "environment" / "Dockerfile").write_text("FROM ubuntu:24.04\n", encoding="utf-8")
    (task_dir / "solution" / "solve.sh").write_text(solve_sh, encoding="utf-8")
    if weak_sh is not None:
        (task_dir / "solution" / "weak.sh").write_text(weak_sh, encoding="utf-8")
    (task_dir / "tests" / "test.sh").write_text("#!/bin/bash\necho 1 > /logs/verifier/reward.txt\n", encoding="utf-8")
    return task_dir


def test_heredoc_single_file_and_real_cap_fix_median_mutant_generation(tmp_path: Path):
    """Single-file heredoc task (including shipped cap-fix-median) produces reference, nop, stub_function,
    and delete_change, and excludes revert_file pre-run as identical_to_nop."""
    cap_fix_median = HARBOR_DIR / "tasks" / "cap-fix-median"
    cases, excluded = ka.generate_task_cases("cap-fix-median", cap_fix_median)
    kinds = [c.kind for c in cases]
    assert "reference" in kinds and "nop" in kinds
    assert "stub_function" in kinds and "delete_change" in kinds
    assert "revert_file" not in kinds
    assert any(ex.kind == "revert_file" and ex.reason == "identical_to_nop" for ex in excluded)

    stub_case = next(c for c in cases if c.kind == "stub_function")
    assert stub_case.expected == "fail" and stub_case.agent == "oracle"
    assert "NotImplementedError" in (stub_case.script_text or "")

    del_case = next(c for c in cases if c.kind == "delete_change")
    assert del_case.expected == "fail"
    assert del_case.script_text != (cap_fix_median / "solution" / "solve.sh").read_text(encoding="utf-8")


def test_multi_file_heredoc_and_git_apply_patches_produce_all_broken_copy_kinds(tmp_path: Path):
    """Multi-file heredoc + multi-file git-apply tasks (including shipped from-pr pr-194) synthesize
    revert_file, stub_function, delete_change, and weak when shipped."""
    # 1. Multi-file heredoc with weak.sh
    solve_multi = (
        "#!/bin/bash\n"
        "cat > /app/a.py <<'PY'\n"
        "def helper(x):\n"
        "    y = x + 1\n"
        "    return y * 2\n"
        "PY\n"
        "cat > /app/b.py <<'PY'\n"
        "def run():\n"
        "    return 42\n"
        "PY\n"
    )
    weak_sh = "#!/bin/bash\ncat > /app/a.py <<'PY'\ndef helper(x):\n    return 0\nPY\n"
    tdir = _make_heredoc_task(tmp_path / "multi-heredoc", solve_sh=solve_multi, weak_sh=weak_sh)
    cases, excluded = ka.generate_task_cases("multi-heredoc", tdir)
    assert excluded == []
    assert {c.kind for c in cases} == {"reference", "nop", "weak", "revert_file", "stub_function", "delete_change"}
    rev = next(c for c in cases if c.kind == "revert_file")
    assert "/app/a.py" not in (rev.script_text or "") and "/app/b.py" in (rev.script_text or "")

    # 2. Real shipped git-apply task (from-pr pr-194)
    pr_task = REPO_ROOT / "evals" / "kit-tests" / "tasks" / "cap-kit" / "pr-194"
    pr_cases, pr_excl = ka.generate_task_cases("pr-194", pr_task)
    pr_kinds = {c.kind for c in pr_cases}
    assert {"reference", "nop", "stub_function", "delete_change"} <= pr_kinds
    assert any(c.kind == "stub_function" and "NotImplementedError" in (c.script_text or "") for c in pr_cases)
    assert isinstance(pr_excl, list)

    # 3. Multi-file git-apply patch synthesizes revert_file cleanly
    git_multi = (
        "#!/bin/bash\n"
        "set -euo pipefail\n"
        "cd /app\n"
        "git apply --whitespace=nowarn <<'PATCH'\n"
        "diff --git a/pkg/a.py b/pkg/a.py\n"
        "--- a/pkg/a.py\n"
        "+++ b/pkg/a.py\n"
        "@@ -1,3 +1,5 @@ def calc(x):\n"
        " def calc(x):\n"
        "+    if x < 0:\n"
        "+        return 0\n"
        "     return x + 1\n"
        "diff --git a/pkg/b.py b/pkg/b.py\n"
        "--- a/pkg/b.py\n"
        "+++ b/pkg/b.py\n"
        "@@ -1,2 +1,3 @@ def fmt(v):\n"
        " def fmt(v):\n"
        "+    v = max(v, 0)\n"
        "     return str(v)\n"
        "PATCH\n"
    )
    t_git = _make_heredoc_task(tmp_path / "git-multi", solve_sh=git_multi)
    g_cases, g_excl = ka.generate_task_cases("git-multi", t_git)
    assert g_excl == []
    assert {c.kind for c in g_cases} == {"reference", "nop", "revert_file", "stub_function", "delete_change"}


def test_hard_rule_pre_run_exclusions_never_depend_on_grader_outcomes(tmp_path: Path):
    """HARD RULE: empty_diff, comment_whitespace_or_docs_only, and identical_to_nop are excluded strictly
    from the broken copy's diff BEFORE any grader runs; a known-bad copy that passes the grader is NEVER
    excluded and is counted as a false pass with exact Clopper-Pearson intervals."""
    # Direct unit tests of classify_mutant_pre_run
    assert ka.classify_mutant_pre_run(
        kind="delete_change", mutated_script="x=1\n", ref_script="x=1\n",
        changed_paths=["a.py"], diff_lines=["x=1"],
    ) == (False, "empty_diff")
    assert ka.classify_mutant_pre_run(
        kind="revert_file", mutated_script="#!/bin/bash\n", ref_script="cat > /app/a.py\n",
        changed_paths=["a.py"], diff_lines=["x=1"], leaves_no_edits_vs_nop=True,
    ) == (False, "identical_to_nop")
    assert ka.classify_mutant_pre_run(
        kind="revert_file", mutated_script="diff_a", ref_script="diff_b",
        changed_paths=["README.md", "docs/notes.txt"], diff_lines=["some prose"],
    ) == (False, "comment_whitespace_or_docs_only")
    assert ka.classify_mutant_pre_run(
        kind="delete_change", mutated_script="diff_a", ref_script="diff_b",
        changed_paths=["a.py"], diff_lines=["# just a comment", "   "],
    ) == (False, "comment_whitespace_or_docs_only")
    assert ka.classify_mutant_pre_run(
        kind="delete_change", mutated_script="diff_a", ref_script="diff_b",
        changed_paths=["a.py"], diff_lines=["return x + 1"],
    ) == (True, None)

    # Doc-only solve.sh excludes all 3 broken copies pre-run as comment_whitespace_or_docs_only
    doc_only = "#!/bin/bash\ncat > /app/README.md <<'MD'\n# Updated docs\nMD\n"
    t_doc = _make_heredoc_task(tmp_path / "doc-only", solve_sh=doc_only)
    d_cases, d_excl = ka.generate_task_cases("doc-only", t_doc)
    assert [c.kind for c in d_cases] == ["reference", "nop"]
    assert len(d_excl) == 3 and all(e.reason == "comment_whitespace_or_docs_only" for e in d_excl)

    # Known-bad mutant passing the grader (reward=1.0) is NEVER excluded -> counted as false pass + named in missed_by_kind
    summary = ka.summarize_known_answer(
        results=[
            {"task": "t1", "kind": "reference", "expected": "pass", "reward": 1.0, "error": None},
            {"task": "t1", "kind": "nop", "expected": "fail", "reward": 0.0, "error": None},
            {"task": "t1", "kind": "stub_function", "expected": "fail", "reward": 0.0, "error": None},
            {"task": "t1", "kind": "delete_change", "expected": "fail", "reward": 1.0, "error": None},  # FALSE PASS!
        ],
        excluded=[{"task": "t1", "kind": "revert_file", "reason": "identical_to_nop"}],
        suite_digest="a" * 64,
    )
    assert summary["known_bad"] == 3 and summary["fp"] == 1
    assert summary["known_good"] == 1 and summary["fn"] == 0
    assert summary["excluded_count"] == 1
    assert summary["excluded_by_reason"] == {"identical_to_nop": 1}
    assert summary["missed_by_kind"] == {"delete_change": 1}
    assert "upper bound" in summary["caveat"]
    assert summary["fp_bound"] == "upper"
    assert "upper bound" in summary["fp_note"]
    assert "measures false passes strongly" in summary["caveat"]
    assert "false fails weakly" in summary["caveat"]
    # Exact Clopper-Pearson 95% CI for 1/3 ~ [0.008, 0.906] and 0/1 ~ [0.000, 0.975]
    assert 0.005 < summary["fp_ci"][0] < 0.015 and 0.89 < summary["fp_ci"][1] < 0.92
    assert summary["fn_ci"][0] == 0.0 and 0.97 < summary["fn_ci"][1] < 0.98

    lbl = summary["label"]
    assert re.fullmatch(
        r"suite=[0-9a-f]{12};known_bad=3;fp=1/3;fp_ci=\d\.\d{3}-\d\.\d{3};fp_bound=upper;"
        r"known_good=1;fn=0/1;fn_ci=\d\.\d{3}-\d\.\d{3};excluded=1;version=[0-9a-f]{12}",
        lbl,
    ), lbl
    assert ka.label_of(None) == "none"
    assert ka.label_of({"known_bad": 0, "known_good": 0}) == "none"


def test_run_known_answer_check_end_to_end_with_fake_runner_and_dry_run(tmp_path: Path):
    """End-to-end runner writes report.json under _known_answer/<suite_digest>/ with zero results-table writes,
    zero LLM calls, Harbor task_checksum digest alignment, and dry_run support."""
    code_dir = tmp_path / "harbor"
    task_dir = code_dir / "tasks" / "t-calc"
    solve_sh = (
        "#!/bin/bash\n"
        "cat > /app/calc.py <<'PY'\n"
        "def add(a, b):\n"
        "    total = a + b\n"
        "    return total\n"
        "PY\n"
    )
    weak_sh = "#!/bin/bash\ncat > /app/calc.py <<'PY'\ndef add(a, b):\n    return 0\nPY\n"
    _make_heredoc_task(task_dir, solve_sh=solve_sh, weak_sh=weak_sh)
    (code_dir / "suites").mkdir(parents=True, exist_ok=True)
    (code_dir / "suites" / "demo.yaml").write_text("tasks:\n  - path: tasks/t-calc\n", encoding="utf-8")

    vol = tmp_path / "harbor_runs"
    vol.mkdir()

    # 1. dry_run plans cases and exclusions without running any command or writing files
    dry = ka.run_known_answer_check(
        code_dir=code_dir, volume_root=vol, suite="suites/demo.yaml", check_id="job-9001",
        trial_secret="", trial_client_id="", dry_run=True,
    )
    assert dry["dry_run"] is True
    assert {c["kind"] for c in dry["planned_cases"]} == {"reference", "nop", "weak", "stub_function", "delete_change"}
    assert any(e["kind"] == "revert_file" and e["reason"] == "identical_to_nop" for e in dry["excluded"])
    assert not (vol / "_known_answer").exists()

    # 2. Full run with fake runner: weak falsely passes (reward=1.0), all others behave as expected.
    calls: list[list[str]] = []
    fake_task_checksum = "1" * 64

    def fake_runner(cmd: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
        calls.append(cmd)
        vol_arg = Path(cmd[cmd.index("--volume") + 1])
        run_id = cmd[cmd.index("--run-id") + 1]
        t_dir = vol_arg / run_id / "ts" / f"trial__{run_id}"
        (t_dir / "verifier").mkdir(parents=True, exist_ok=True)
        # Write Harbor result.json with task_checksum so suite_digest matches results.py byte-for-byte
        (t_dir / "result.json").write_text(json.dumps({"id": run_id, "task_checksum": fake_task_checksum}), encoding="utf-8")
        reward = "1" if ("-reference" in run_id or "-weak" in run_id) else "0"
        (t_dir / "verifier" / "reward.txt").write_text(reward + "\n", encoding="utf-8")
        return subprocess.CompletedProcess(cmd, 0, "ok\n", "")

    rep = ka.run_known_answer_check(
        code_dir=code_dir, volume_root=vol, suite="suites/demo.yaml", check_id="", job_run_id=9001,
        trial_secret="sec", trial_client_id="cid", runner=fake_runner,
    )
    assert rep["check_id"] == "job-9001" and rep["job_run_id"] == 9001
    assert len(calls) == 5  # reference, nop, weak, stub_function, delete_change
    # Zero LLM agents and zero append-only table writes; scoped under harbor_runs/_known_answer/_runs/<check_id>
    assert all(cmd[cmd.index("--agent") + 1] in ("oracle", "nop") for cmd in calls)
    assert all("--results-table" not in cmd for cmd in calls)
    assert all("_known_answer/_runs/job-9001" in cmd[cmd.index("--volume") + 1] for cmd in calls)

    import hashlib
    expected_digest = hashlib.sha256(fake_task_checksum.encode("utf-8")).hexdigest()
    assert rep["suite_digest"] == expected_digest
    assert rep["known_bad"] == 4 and rep["fp"] == 1
    assert rep["known_good"] == 1 and rep["fn"] == 0
    assert rep["missed_by_kind"] == {"weak": 1}
    assert Path(rep["report_path"]).is_file()

    # load_label_for_suite verifies provenance (Jobs API + trial dirs + rewards), and refuses traversal digests
    verified_runs: list[int] = []

    def ok_job(run_id: int) -> tuple[bool, str]:
        verified_runs.append(run_id)
        return True, "verified cap-known-answer"

    lbl, loaded = ka.load_label_for_suite(vol / "_known_answer", expected_digest, verify_job_run=ok_job)
    assert verified_runs == [9001]
    assert lbl == rep["label"] and "fp_bound=upper" in lbl and loaded is not None and loaded["missed_by_kind"] == {"weak": 1}
    assert ka.load_label_for_suite(vol / "_known_answer", "../escape", verify_job_run=ok_job) == ("none", None)
    assert ka.load_label_for_suite(vol / "_known_answer", "0" * 64, verify_job_run=ok_job) == ("none", None)


def test_provenance_refuses_forged_report_wrong_job_and_jobs_yml_uses_harbor_runs(tmp_path: Path, monkeypatch):
    """M17 MUST: reports live under harbor_runs (cap-eval-only WRITE_VOLUME) and gate refuses both forged
    reports (missing trial dirs / tampered rewards / missing job_run_id) and runs from the wrong Job."""
    import yaml
    from types import SimpleNamespace

    # 1. Verify jobs.yml writes to and reads from harbor_runs/_known_answer (NEVER benchmark_sessions)
    cfg = yaml.safe_load((REPO_ROOT / "bundles" / "evals" / "resources" / "jobs.yml").read_text(encoding="utf-8"))
    ka_job = cfg["resources"]["jobs"]["cap_known_answer"]
    assert ka_job["name"] == ka.EXPECTED_JOB_NAME
    ka_params = ka_job["tasks"][0]["python_wheel_task"]["parameters"]
    assert ka_params[ka_params.index("--volume") + 1] == "/Volumes/${var.catalog}/cap_evals/harbor_runs"
    assert "--job-run-id={{job.run_id}}" in ka_params
    gates = [t for j in cfg["resources"]["jobs"].values() for t in j.get("tasks", []) if t.get("task_key") == "gate"]
    assert len(gates) == 3
    for g in gates:
        gargs = g["python_wheel_task"]["parameters"]
        assert gargs[gargs.index("--known-answer-dir") + 1] == "/Volumes/${var.catalog}/cap_evals/harbor_runs/_known_answer"
        assert gargs[gargs.index("--eval-application-id") + 1] == "${var.eval_application_id}"

    # Build a legitimate on-disk run first
    ka_dir = tmp_path / "harbor_runs" / "_known_answer"
    digest = "cd" * 32
    rep_dir = ka_dir / digest
    rep_dir.mkdir(parents=True)
    case_run_id = "job-777-000-t1-nop"
    t_dir = ka_dir / "_runs" / "job-777" / case_run_id / "ts" / "trial__0"
    (t_dir / "verifier").mkdir(parents=True)
    (t_dir / "result.json").write_text(json.dumps({"id": case_run_id}), encoding="utf-8")
    (t_dir / "verifier" / "reward.txt").write_text("0\n", encoding="utf-8")
    base_summary = ka.summarize_known_answer(
        results=[{"task": "t1", "kind": "nop", "expected": "fail", "reward": 0.0, "error": None, "run_id": case_run_id}],
        excluded=[],
        suite_digest=digest,
    )
    legit_report = {
        **base_summary,
        "check_id": "job-777",
        "job_run_id": 777,
        "results": [{"task": "t1", "kind": "nop", "expected": "fail", "reward": 0.0, "error": None, "run_id": case_run_id}],
    }
    (rep_dir / "report.json").write_text(json.dumps(legit_report), encoding="utf-8")

    # 2. Wrong Job (e.g. cap-harbor-regression) -> refused via real verify_cap_known_answer_job_run!
    class _FakeJobsWrong:
        def get_run(self, *, run_id):
            return SimpleNamespace(job_id=55, run_id=run_id)

        def get(self, *, job_id):
            return SimpleNamespace(settings=SimpleNamespace(name="cap-harbor-regression"))

    class _FakeWSWrong:
        jobs = _FakeJobsWrong()

    import databricks.sdk
    monkeypatch.setattr(databricks.sdk, "WorkspaceClient", _FakeWSWrong)
    assert ka.load_label_for_suite(ka_dir, digest) == ("none", None)

    # 3. One-time jobs submit (job_id=None) -> refused!
    class _FakeJobsOneTime:
        def get_run(self, *, run_id):
            return SimpleNamespace(job_id=None, run_id=run_id)

    class _FakeWSOneTime:
        jobs = _FakeJobsOneTime()

    monkeypatch.setattr(databricks.sdk, "WorkspaceClient", _FakeWSOneTime)
    assert ka.load_label_for_suite(ka_dir, digest) == ("none", None)

    # 4. Impostor job named "cap-known-answer" run_as a user OR wrong SP -> refused!
    class _FakeJobsImpostorUser:
        def get_run(self, *, run_id):
            return SimpleNamespace(job_id=88, run_id=run_id)

        def get(self, *, job_id):
            return SimpleNamespace(settings=SimpleNamespace(
                name="cap-known-answer", run_as=SimpleNamespace(user_name="attacker@example.com", service_principal_name=None),
            ))

    class _FakeWSImpostorUser:
        jobs = _FakeJobsImpostorUser()

    monkeypatch.setattr(databricks.sdk, "WorkspaceClient", _FakeWSImpostorUser)
    assert ka.load_label_for_suite(ka_dir, digest, expected_run_as="sp-cap-eval-123") == ("none", None)
    assert ka.load_label_for_suite(ka_dir, digest) == ("none", None)

    class _FakeJobsWrongSP:
        def get_run(self, *, run_id):
            return SimpleNamespace(job_id=88, run_id=run_id)

        def get(self, *, job_id):
            return SimpleNamespace(settings=SimpleNamespace(
                name="cap-known-answer", run_as=SimpleNamespace(user_name=None, service_principal_name="sp-other-999"),
            ))

    class _FakeWSWrongSP:
        jobs = _FakeJobsWrongSP()

    monkeypatch.setattr(databricks.sdk, "WorkspaceClient", _FakeWSWrongSP)
    assert ka.load_label_for_suite(ka_dir, digest, expected_run_as="sp-cap-eval-123") == ("none", None)

    # 5. Real cap-known-answer Job run_as cap-eval -> accepted!
    class _FakeJobsRight:
        def get_run(self, *, run_id):
            return SimpleNamespace(job_id=88, run_id=run_id)

        def get(self, *, job_id):
            return SimpleNamespace(settings=SimpleNamespace(
                name="cap-known-answer", run_as=SimpleNamespace(user_name=None, service_principal_name="sp-cap-eval-123"),
            ))

    class _FakeWSRight:
        jobs = _FakeJobsRight()

    monkeypatch.setattr(databricks.sdk, "WorkspaceClient", _FakeWSRight)
    lbl, doc = ka.load_label_for_suite(ka_dir, digest, expected_run_as="sp-cap-eval-123")
    assert lbl != "none" and "fp_bound=upper" in lbl and doc is not None

    # 5. Forged report: tampered reward (disk has 1.0 false pass, forged report claims 0.0) -> refused!
    (t_dir / "verifier" / "reward.txt").write_text("1\n", encoding="utf-8")
    assert ka.load_label_for_suite(ka_dir, digest) == ("none", None)
    (t_dir / "verifier" / "reward.txt").write_text("0\n", encoding="utf-8")

    # 6. Forged report: hand-written report with no trial dirs on disk -> refused!
    forged_no_dirs = {**legit_report, "check_id": "job-999", "job_run_id": 999}
    (rep_dir / "report.json").write_text(json.dumps(forged_no_dirs), encoding="utf-8")
    assert ka.load_label_for_suite(ka_dir, digest) == ("none", None)

    # 7. Forged report: missing job_run_id -> refused!
    forged_no_id = {**base_summary, "check_id": "hand-written", "results": legit_report["results"]}
    (rep_dir / "report.json").write_text(json.dumps(forged_no_id), encoding="utf-8")
    assert ka.load_label_for_suite(ka_dir, digest) == ("none", None)


def test_gate_known_answer_is_strictly_report_only_and_fails_open_to_none(monkeypatch, capsys, tmp_path: Path):
    """card.known_answer is strictly report-only: a 100% false-pass report never changes card.verdict or verdict,
    and a missing, forged, or corrupt report falls back to 'none' without blocking the gate row."""
    from test_gate_baselines import SAME, nightly

    assert "card.known_answer" in gate.CARD_LABEL_KEYS
    (tmp_path / "suites").mkdir()
    (tmp_path / "suites" / "x.profile.yaml").write_text("margin: 0.10\n", encoding="utf-8")

    # 1. Baseline gate without --known-answer-dir -> card.known_answer == "none"
    r_base, _ = nightly(monkeypatch, capsys, tmp_path, [("job-1", 0, SAME, {}), ("job-2", 1, SAME, {})])
    assert r_base["card"]["card.known_answer"] == "none"
    assert r_base["known_answer"] is None

    # 2. Write a 100% false-pass provenance-backed known-answer report matching job-2's suite_digest (must NOT change verdict!)
    suite_digest = "ab" * 32
    ka_dir = tmp_path / "ka"
    rep_dir = ka_dir / suite_digest
    rep_dir.mkdir(parents=True)
    for case_run_id, rew in (("job-42-000-t1-nop", "1"), ("job-42-001-t1-ref", "0")):
        td = ka_dir / "_runs" / "job-42" / case_run_id / "ts" / "trial__0"
        (td / "verifier").mkdir(parents=True)
        (td / "result.json").write_text(json.dumps({"id": case_run_id}), encoding="utf-8")
        (td / "verifier" / "reward.txt").write_text(rew + "\n", encoding="utf-8")
    results = [
        {"task": "t1", "kind": "nop", "expected": "fail", "reward": 1.0, "error": None, "run_id": "job-42-000-t1-nop"},
        {"task": "t1", "kind": "reference", "expected": "pass", "reward": 0.0, "error": None, "run_id": "job-42-001-t1-ref"},
    ]
    bad_summary = ka.summarize_known_answer(results=results, excluded=[], suite_digest=suite_digest)
    bad_report = {**bad_summary, "check_id": "job-42", "job_run_id": 42, "results": results}
    (rep_dir / "report.json").write_text(json.dumps(bad_report), encoding="utf-8")

    monkeypatch.setattr(ka, "verify_cap_known_answer_job_run", lambda rid, expected_run_as=None: (rid == 42, "verified cap-known-answer"))

    # Inject matching hex suite_digest on trials
    r_ka, _ = nightly(
        monkeypatch, capsys, tmp_path,
        [("job-1", 0, SAME, {"suite_digest": suite_digest}), ("job-2", 1, SAME, {"suite_digest": suite_digest})],
        argv=("--print-only", "--known-answer-dir", str(ka_dir)),
    )
    assert r_ka["verdict"] == r_base["verdict"]
    assert r_ka["card"]["card.verdict"] == r_base["card"]["card.verdict"]
    assert r_ka["card"]["card.better"] == r_base["card"]["card.better"]
    assert r_ka["card"]["card.known_answer"] == bad_summary["label"]
    assert "fp=1/1" in r_ka["card"]["card.known_answer"]
    assert "fp_bound=upper" in r_ka["card"]["card.known_answer"]
    assert "fn=1/1" in r_ka["card"]["card.known_answer"]

    # 3. Forged report (wrong job run ID) -> gate fails closed to "none" without crashing
    monkeypatch.setattr(ka, "verify_cap_known_answer_job_run", lambda _rid, expected_run_as=None: (False, "wrong job"))
    r_forged, _ = nightly(
        monkeypatch, capsys, tmp_path,
        [("job-1", 0, SAME, {"suite_digest": suite_digest}), ("job-2", 1, SAME, {"suite_digest": suite_digest})],
        argv=("--print-only", "--known-answer-dir", str(ka_dir)),
    )
    assert r_forged["card"]["card.known_answer"] == "none"

    # 4. Corrupt report.json fails open to "none" and never crashes gate.main()
    (rep_dir / "report.json").write_text("{corrupt json", encoding="utf-8")
    r_corrupt, _ = nightly(
        monkeypatch, capsys, tmp_path,
        [("job-1", 0, SAME, {"suite_digest": suite_digest}), ("job-2", 1, SAME, {"suite_digest": suite_digest})],
        argv=("--print-only", "--known-answer-dir", str(ka_dir)),
    )
    assert r_corrupt["verdict"] == r_base["verdict"]
    assert r_corrupt["card"]["card.known_answer"] == "none"
