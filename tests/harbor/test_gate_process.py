"""S3c tests: bounded labels['tools_used'] in results.py, report-only card.process & calibration alignment in gate.py,
and full verdict/card/comparison/row invariance with and without S3a task metadata."""

import json
import sys
from pathlib import Path
from types import SimpleNamespace as Row

import gate
import pytest
from cap_harbor.results import (
    TOOLS_USED_MAX_BYTES,
    TOOLS_USED_MAX_NAMES,
    format_tools_used,
    main as results_main,
    trajectory_tools,
    trial_rows,
)
from test_gate import fake_gate_env, trial as gate_trial, usage_row
from test_results_rows import result as make_trial_result, write as write_trial_result


def _write_task(task_dir: Path, name: str, metadata_toml: str = "") -> None:
    task_dir.mkdir(parents=True, exist_ok=True)
    body = f'schema_version = "1.4"\n[task]\nname = "{name}"\n'
    if metadata_toml:
        body += f"\n[metadata]\n{metadata_toml}\n"
    (task_dir / "task.toml").write_text(body, encoding="utf-8")


def _write_suite(code_dir: Path, rel_suite: str, task_rel_paths: list[str]) -> None:
    suite_path = code_dir / rel_suite
    suite_path.parent.mkdir(parents=True, exist_ok=True)
    lines = ["tasks:"] + [f"  - path: {p}" for p in task_rel_paths]
    suite_path.write_text("\n".join(lines) + "\n", encoding="utf-8")


# --- 1. results.py: bounded labels['tools_used'] & --print-only ---

def test_format_tools_used_sorts_dedups_and_bounds_by_names_and_bytes():
    assert format_tools_used([]) is None
    assert format_tools_used(["", "   ", None, 123]) is None
    assert format_tools_used(["Read", "Bash", "Read", " Edit "]) == "Bash,Edit,Read"
    assert format_tools_used(["a,b", "c"]) == "a_b,c"
    assert format_tools_used(["bad\ud800tool", "Bash"]) == "Bash,bad?tool"
    assert format_tools_used(["Bash"], max_bytes=0) is None

    # Exact name-cap boundary: 50 names fits with no marker; 51 names triggers +1 more.
    exact50 = format_tools_used([f"t{i:03d}" for i in range(TOOLS_USED_MAX_NAMES)])
    assert exact50 is not None and "more" not in exact50 and len(exact50.split(",")) == TOOLS_USED_MAX_NAMES
    over51 = format_tools_used([f"t{i:03d}" for i in range(TOOLS_USED_MAX_NAMES + 1)])
    assert over51 is not None and over51.split(",")[-1] == "+1 more" and len(over51.split(",")) == TOOLS_USED_MAX_NAMES + 1

    # Exact byte-cap boundary: 2048 bytes fits with no marker; 2049 bytes truncates <= 2048 with +N more.
    # 16 names * 127 bytes + 15 commas = 2047; bump last name by 1 -> 2048 exact, by 2 -> 2049 over.
    base_names = [f"n{i:02d}_" + ("a" * 123) for i in range(15)]
    exact_2048 = format_tools_used([*base_names, "n99_" + ("a" * 124)])
    assert exact_2048 is not None and len(exact_2048.encode("utf-8")) == TOOLS_USED_MAX_BYTES and "more" not in exact_2048
    over_2049 = format_tools_used([*base_names, "n99_" + ("a" * 125)])
    assert over_2049 is not None and len(over_2049.encode("utf-8")) <= TOOLS_USED_MAX_BYTES and over_2049.endswith("+1 more")

    # Byte cap (2 KB UTF-8) triggers first for long names (< 50 names).
    long_names = [f"mcp__server_{i:02d}_" + ("x" * 90) for i in range(30)]
    capped_bytes = format_tools_used(long_names)
    assert capped_bytes is not None
    assert len(capped_bytes.encode("utf-8")) <= TOOLS_USED_MAX_BYTES
    bparts = capped_bytes.split(",")
    assert bparts[-1].startswith("+") and bparts[-1].endswith(" more")
    kept = len(bparts) - 1
    omitted = int(bparts[-1][1:-5])
    assert kept + omitted == 30 and kept < 30

    # Multi-byte UTF-8 tool names respect UTF-8 byte length, not character length.
    utf8_names = [f"tool_{i:02d}_" + ("é" * 60) for i in range(25)]
    capped_utf8 = format_tools_used(utf8_names)
    assert capped_utf8 is not None and len(capped_utf8.encode("utf-8")) <= TOOLS_USED_MAX_BYTES
    assert capped_utf8.endswith(" more")

    # Even a single oversized tool name stays within max_bytes.
    huge = format_tools_used(["z" * (TOOLS_USED_MAX_BYTES + 100)])
    assert huge == "+1 more" and len(huge.encode("utf-8")) <= TOOLS_USED_MAX_BYTES


def test_trial_rows_records_tools_used_per_trial_and_omits_when_no_trajectory(tmp_path):
    run = tmp_path / "job-42"
    job = run / "2026-11-29__00-00-00"
    write_trial_result(job / "claude__1", make_trial_result("claude__1", "t-a", "ca", reward=1.0, harness="claude-code"))
    (job / "claude__1" / "agent").mkdir(parents=True)
    (job / "claude__1" / "agent" / "trajectory.json").write_text(json.dumps({
        "steps": [
            {"source": "agent", "tool_calls": [
                {"tool_call_id": "1", "function_name": "Read", "arguments": {}},
                {"tool_call_id": "2", "function_name": "Bash", "arguments": {}},
                {"tool_call_id": "3", "function_name": "Read", "arguments": {}},
                {"tool_call_id": "4", "function_name": "mcp__dbsql__query", "arguments": {}},
                {"tool_call_id": "5", "function_name": "bad\ud800tool", "arguments": {}},
            ]}
        ]
    }))
    # Oracle / nop / non-list-steps / empty trials must NOT get tools_used and must NOT inherit claude__1's labels.
    write_trial_result(job / "oracle__1", make_trial_result("oracle__1", "t-a", "ca", reward=1.0, harness="oracle"))
    write_trial_result(job / "nop__1", make_trial_result("nop__1", "t-a", "ca", reward=0.0, harness="nop"))
    write_trial_result(job / "oddsteps__1", make_trial_result("oddsteps__1", "t-a", "ca", reward=0.0, harness="claude-code"))
    (job / "oddsteps__1" / "agent").mkdir(parents=True)
    (job / "oddsteps__1" / "agent" / "trajectory.json").write_text(json.dumps({"steps": "not a list"}))
    write_trial_result(job / "empty__1", make_trial_result("empty__1", "t-a", "ca", reward=0.0, harness="claude-code"))
    (job / "empty__1" / "agent").mkdir(parents=True)
    (job / "empty__1" / "agent" / "trajectory.json").write_text(json.dumps({"steps": [{"source": "agent", "message": "hi"}]}))
    (job / "lock.json").write_text(json.dumps({"harbor": {"version": "0.26.0", "git_commit_hash": "3cb62739"}, "trials": []}))
    # Standalone malformed JSON trajectory checked directly via trajectory_tools.
    badjson = tmp_path / "badjson"
    (badjson / "agent").mkdir(parents=True)
    (badjson / "agent" / "trajectory.json").write_text("{not valid json")

    assert trajectory_tools(job / "oracle__1") == []
    assert trajectory_tools(badjson) == []

    caller_labels = {"arm": "current"}
    rows = {r["trial_name"]: r for r in trial_rows(run, "job-42", "suites/x.yaml", None, None, labels=caller_labels)}
    assert caller_labels == {"arm": "current"}
    assert rows["claude__1"]["labels"]["tools_used"] == "Bash,Read,bad?tool,mcp__dbsql__query"
    for name in ("oracle__1", "nop__1", "oddsteps__1", "empty__1"):
        assert "tools_used" not in (rows[name]["labels"] or {})
    assert rows["claude__1"]["labels"] is not rows["oracle__1"]["labels"]


def test_results_main_print_only_reads_without_table_or_spark(tmp_path, monkeypatch, capsys):
    from importlib.metadata import version

    run = tmp_path / "job-77-opus"
    job = run / "2026-11-29__00-00-00"
    write_trial_result(job / "t__1", make_trial_result("t__1", "task-1", "c1", reward=1.0, harness="claude-code"))
    (job / "t__1" / "agent").mkdir(parents=True)
    (job / "t__1" / "agent" / "trajectory.json").write_text(json.dumps({
        "steps": [{"source": "agent", "tool_calls": [{"tool_call_id": "1", "function_name": "Edit", "arguments": {}}]}]
    }))
    write_trial_result(job / "t__2", make_trial_result("t__2", "task-1", "c1", reward=1.0, harness="oracle"))
    (job / "lock.json").write_text(json.dumps({"harbor": {"version": version("harbor"), "git_commit_hash": "3cb62739"}, "trials": []}))
    # Candidate arm listed in *.arms.json must still be readable under --print-only.
    (tmp_path / "job-77.arms.json").write_text(json.dumps({
        "comparison": "job-77",
        "arms": [{"name": "current", "run_id": "job-77"}, {"name": "opus", "run_id": "job-77-opus"}],
    }))

    monkeypatch.setattr(sys, "argv", ["results.py", "--run-ids", "job-77-opus", "--volume", str(tmp_path), "--print-only"])
    results_main()
    out = capsys.readouterr().out
    lines = [json.loads(line) for line in out.splitlines() if line.startswith("{")]
    by_name = {d["trial_name"]: d for d in lines}
    assert by_name["t__1"]["has_tools_used"] is True and by_name["t__1"]["tools_used"] == "Edit"
    assert by_name["t__2"]["has_tools_used"] is False and by_name["t__2"]["tools_used"] is None
    assert "print-only: 2 trials read; nothing written" in out

    # Without --table and without --print-only, argparse errors cleanly.
    monkeypatch.setattr(sys, "argv", ["results.py", "--run-ids", "job-77-opus", "--volume", str(tmp_path)])
    with pytest.raises(SystemExit) as exc:
        results_main()
    assert exc.value.code == 2


# --- 2. gate.py: load_task_metadata & process_summary unit tests ---

def test_load_task_metadata_reads_s3a_fields_and_ignores_invalid_escaping_and_malformed(tmp_path):
    code_dir = tmp_path / "evals" / "harbor"
    _write_task(
        tmp_path / "evals" / "kit-tests" / "tasks" / "t1",
        " cap/t1 ",
        'session_label = "good"\nexpected_tools = ["Read", "Edit"]\nexpected_mcp_servers = ["dbsql"]\ntoken_budget_p90 = 500000\n',
    )
    _write_task(
        tmp_path / "evals" / "kit-tests" / "tasks" / "t2",
        "cap/t2",
        'session_label = "invalid"\ntoken_budget_p90 = -5\nexpected_tools = []\n',
    )
    _write_task(tmp_path / "evals" / "kit-tests" / "tasks" / "t_bool", "cap/t_bool", "token_budget_p90 = true\n")
    _write_task(tmp_path / "evals" / "kit-tests" / "tasks" / "t_zero", "cap/t_zero", "token_budget_p90 = 0\n")
    _write_task(tmp_path / "evals" / "kit-tests" / "tasks" / "t_nan", "cap/t_nan", "token_budget_p90 = nan\n")
    _write_task(tmp_path / "evals" / "kit-tests" / "tasks" / "t_inf", "cap/t_inf", "token_budget_p90 = inf\n")
    # Malformed task.toml in same suite is skipped without dropping valid tasks.
    bad_toml_dir = tmp_path / "evals" / "kit-tests" / "tasks" / "t_bad_toml"
    bad_toml_dir.mkdir(parents=True)
    (bad_toml_dir / "task.toml").write_text("[metadata\nbroken = [", encoding="utf-8")
    # Escaping task outside evals/ (../../outside-task) and symlinked task.toml escaping evals/.
    _write_task(tmp_path / "outside-task", "escape/task", 'session_label = "good"\n')
    sym_dir = tmp_path / "evals" / "kit-tests" / "tasks" / "sym-toml"
    sym_dir.mkdir(parents=True)
    (sym_dir / "task.toml").symlink_to(tmp_path / "outside-task" / "task.toml")

    _write_suite(code_dir, "suites/s.yaml", [
        "../kit-tests/tasks/t1",
        "../kit-tests/tasks/t2",
        "../kit-tests/tasks/t_bool",
        "../kit-tests/tasks/t_zero",
        "../kit-tests/tasks/t_nan",
        "../kit-tests/tasks/t_inf",
        "../kit-tests/tasks/t_bad_toml",
        "../../outside-task",
        "../kit-tests/tasks/sym-toml",
        "../kit-tests/tasks/missing",
    ])
    # YAML-escaped NUL byte inside a task path (parsed by PyYAML into '\x00') must not crash.
    (code_dir / "suites" / "nullpath.yaml").write_text('tasks:\n  - path: "../kit-tests/tasks/bad\\0null"\n', encoding="utf-8")
    # Escaping suite YAML outside evals/.
    (tmp_path / "outside-suite.yaml").write_text("tasks:\n  - path: evals/kit-tests/tasks/t1\n", encoding="utf-8")
    # Registry dataset, malformed YAML, non-dict YAML, non-UTF-8 suite YAML, and symlink loop all return {}.
    (code_dir / "suites" / "reg.yaml").write_text("datasets:\n  - name: terminal-bench\n", encoding="utf-8")
    (code_dir / "suites" / "bad.yaml").write_text("::: [unclosed\n", encoding="utf-8")
    (code_dir / "suites" / "list.yaml").write_text("- item\n", encoding="utf-8")
    (code_dir / "suites" / "nonutf8.yaml").write_bytes(b"\xff\xfe\x00tasks:\n")
    (code_dir / "suites" / "loop-a.yaml").symlink_to(code_dir / "suites" / "loop-b.yaml")
    (code_dir / "suites" / "loop-b.yaml").symlink_to(code_dir / "suites" / "loop-a.yaml")

    meta = gate.load_task_metadata(str(code_dir), "suites/s.yaml")
    assert meta == {
        "cap/t1": {
            "session_label": "good",
            "expected_tools": ["Read", "Edit"],
            "expected_mcp_servers": ["dbsql"],
            "token_budget_p90": 500000.0,
        }
    }
    for bad_suite in ("../../outside-suite.yaml", "suites/nullpath.yaml", "suites/reg.yaml", "suites/bad.yaml",
                      "suites/list.yaml", "suites/nonutf8.yaml", "suites/loop-a.yaml"):
        assert gate.load_task_metadata(str(code_dir), bad_suite) == {}
    assert gate.load_task_metadata(None, "suites/s.yaml") == {}


def test_process_summary_handles_no_code_dir_none_and_all_four_signals():
    # Missing code_dir -> explicit marker, never an error.
    line, rep = gate.process_summary([], {}, {}, {}, code_dir=None)
    assert line == "not read: no code dir" and rep == {"status": "no_code_dir"}

    # Code dir present, no metadata -> "none".
    line, rep = gate.process_summary([], {}, {}, {}, code_dir="/tmp/code")
    assert line == "none" and rep == {"status": "none"}

    meta = {
        "t-good": {"session_label": "good", "expected_tools": ["Read", "Edit"], "expected_mcp_servers": ["my__server"], "token_budget_p90": 1000.0},
        "t-bad": {"session_label": "bad", "expected_tools": ["Bash"], "expected_mcp_servers": ["dbsql"], "token_budget_p90": 500.0},
        "t-partly-0": {"session_label": "partly"},
        "t-partly-k": {"session_label": "partly"},
    }
    trials = [
        Row(trial_id="g1", task_name="t-good", input_tokens=700, output_tokens=100),
        Row(trial_id="g2", task_name="t-good", input_tokens=900, output_tokens=100),
        Row(trial_id="b1", task_name="t-bad", input_tokens=600, output_tokens=100),
        Row(trial_id="b2", task_name="t-bad", input_tokens=700, output_tokens=100),
    ]
    extra = {
        # MCP server name with __ matches mcp__my__server__query; non-trailing "+3 more" is NOT treated as truncation.
        "g1": Row(labels={"tools_used": "+3 more,Bash,Edit,Read,mcp__my__server__query"}, mcp_servers=[]),
        "g2": Row(labels={"tools_used": "Bash,Read,+5 more"}, mcp_servers=[]),
        # Malformed "mcp__dbsql__" (empty tool name) must NOT match expected_mcp_servers=["dbsql"].
        "b1": Row(labels={"tools_used": "Bash,mcp__dbsql__"}, mcp_servers=[]),
        "b2": Row(labels={}, mcp_servers=["dbsql=https://x"]),  # unrecorded tools_used -> configured fallback
    }
    judged = {"t-good": (0, 2), "t-bad": (2, 2), "t-partly-0": (0, 2), "t-partly-k": (2, 2)}

    line, rep = gate.process_summary(trials, meta, extra, judged, code_dir="/tmp/code")
    assert rep["status"] == "ok"
    assert rep["expected_tools"]["matched"] == 2 and rep["expected_tools"]["recorded"] == 3
    assert rep["expected_tools"]["unrecorded"] == 1 and rep["expected_tools"]["truncated_unmatched"] == 1
    assert rep["expected_mcp_servers"]["matched"] == 2 and rep["expected_mcp_servers"]["total"] == 4
    assert rep["expected_mcp_servers"]["configured_fallback"] == 1 and rep["expected_mcp_servers"]["truncated_unmatched"] == 1
    assert rep["token_budget_p90"]["within"] == 1 and rep["token_budget_p90"]["checked"] == 2
    assert rep["token_budget_p90"]["over_budget"] == ["t-bad"]
    assert rep["calibration"]["aligned"] == 2 and rep["calibration"]["total"] == 4
    assert rep["calibration"]["flags"] == ["t-bad (bad 2/2)", "t-good (good 0/2)"]
    assert "tools: 2/3 trials (1 unrecorded, truncated)" in line
    assert "mcp: 2/4 trials (configured, truncated)" in line
    assert "budget: 1/2 tasks <= p90" in line
    assert "calibration: 2/4 aligned (t-bad (bad 2/2), t-good (good 0/2))" in line


def test_process_summary_p90_ten_trial_boundary_and_calibration_flag_cap():
    # 10 trials: nearest-rank p90 is the 9th sorted value (index 8).
    # t_ok has 9th == 900 (== budget) and 10th == 5000 -> within budget.
    # t_over has 9th == 901 (> budget) -> over budget.
    meta = {
        "t_ok": {"token_budget_p90": 900.0},
        "t_over": {"token_budget_p90": 900.0},
        **{f"g{i}": {"session_label": "good"} for i in range(4)},
    }
    trials = [
        *[Row(trial_id=f"ok{i}", task_name="t_ok", input_tokens=(5000 if i == 9 else 100 * (i + 1)), output_tokens=0) for i in range(10)],
        *[Row(trial_id=f"ov{i}", task_name="t_over", input_tokens=(901 if i >= 8 else 100 * (i + 1)), output_tokens=0) for i in range(10)],
    ]
    judged = {f"g{i}": (0, 2) for i in range(4)}
    line, rep = gate.process_summary(trials, meta, {}, judged, code_dir="/tmp/code")
    assert rep["token_budget_p90"]["within"] == 1 and rep["token_budget_p90"]["over_budget"] == ["t_over"]
    assert rep["token_budget_p90"]["tasks"]["t_ok"]["p90"] == 900.0
    assert rep["token_budget_p90"]["tasks"]["t_over"]["p90"] == 901.0
    assert "calibration: 0/4 aligned (g0 (good 0/2), g1 (good 0/2), g2 (good 0/2), +1 more)" in line


def test_process_summary_backwards_compat_without_tools_used_and_configured_mcp_fallback():
    meta = {
        "t1": {"expected_tools": ["Read"], "expected_mcp_servers": ["dbsql"]},
    }
    trials = [Row(trial_id="id1", task_name="t1", input_tokens=100, output_tokens=10)]
    extra = {"id1": Row(labels={}, mcp_servers=["dbsql=https://host/mcp"])}
    line, rep = gate.process_summary(trials, meta, extra, {"t1": (1, 1)}, code_dir="/tmp/code")
    assert "tools: not recorded (1 trials)" in line
    assert "mcp: 1/1 trials (configured)" in line
    assert rep["expected_mcp_servers"]["configured_fallback"] == 1


# --- 3. Widened invariance proof: EVERYTHING except card.process and report['process'] is identical ---

def _run_two_arm_gate(monkeypatch, capsys, code_dir: Path | None, prices_path: Path, suite_rel: str):
    """Run gate.main() end-to-end (non-print-only, writing harbor_gate_results + comparison.md) on a 2-arm comparison."""
    tasks = [f"t{i}" for i in range(6)]

    def make_rows(run, model, passing_count, variant, arm, comparison="job-2", dest="gpt-6.1-sol"):
        usage_rows, trial_rows_list = [], []
        for i, task in enumerate(tasks):
            for j in range(3):
                passed = 1.0 if (i * 3 + j) < passing_count else 0.0
                u = {
                    **usage_row(run, f"{task}__{j}", task, passed),
                    "suite": suite_rel,
                    "input_tokens": 900_000,
                    "output_tokens": 50_000,
                    "model": model,
                    "destination_models": [dest],
                    "cache_tokens": 400_000,
                }
                usage_rows.append(u)
                trial_rows_list.append({
                    **gate_trial(run, task, model=model, variant=variant, mcp_servers=[]),
                    "trial_id": u["trial_id"],
                    "reward": u["reward"],
                    "suite": suite_rel,
                    "labels": {
                        "harbor_version": "0.26.0",
                        "tools_used": "Bash",
                        **({"comparison": comparison, "arm": arm} if comparison else {}),
                    },
                    "initial_context_tokens": 50,
                    **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")},
                })
        return usage_rows, trial_rows_list

    # Give current 14/18 (t4 passes 2/3, t5 0/3) and fast 15/18 (t4 3/3, t5 0/3) so fast vs current has non-zero task variance
    # (genuinely Safe, not zero-width) while both arms still violate calibration on all 6 tasks (t0..t4 bad >=2/3, t5 good 0/3).
    cu, ct = make_rows("job-2", "anthropic/c.cap_gateway.coding_default", 14, None, "current", dest="model-big")
    fu, ft = make_rows("job-2-fast", "anthropic/c.cap_gateway.coding_fast", 15, "arm:fast", "fast", dest="model-small")
    bu, bt = make_rows("job-1", "anthropic/c.cap_gateway.coding_default", 15, None, None, comparison=None, dest="model-big")
    fake_gate_env(monkeypatch, {"v": cu + fu + bu, "t": ct + ft + bt, "r": []}, logged_runs=["job-2", "job-2-fast"])

    # Capture the exact payloads written to harbor_gate_results and MLflow (tags, metrics, dicts, texts).
    import contextlib
    import mlflow as fake_mlflow
    import pyspark.sql as fake_sql

    captured: dict = {"rows": [], "dicts": {}, "texts": {}, "tags": {}, "metrics": {}}
    active_run = [None]

    @contextlib.contextmanager
    def _start_run(run_id=None, **_k):
        prev = active_run[0]
        active_run[0] = run_id
        try:
            yield None
        finally:
            active_run[0] = prev

    fake_mlflow.start_run = _start_run
    fake_mlflow.log_metrics = lambda m: captured["metrics"].__setitem__(active_run[0], dict(m))
    fake_mlflow.set_tags = lambda t: captured["tags"].__setitem__(active_run[0], dict(t))
    fake_mlflow.log_dict = lambda d, p: captured["dicts"].__setitem__((active_run[0], p), d)
    fake_mlflow.log_text = lambda s, p: captured["texts"].__setitem__((active_run[0], p), s)

    spark = fake_sql.SparkSession.builder.getOrCreate()
    orig_create = spark.createDataFrame

    def _capture_create(rows_data, schema):
        cols = schema.fieldNames()
        for tup in rows_data:
            captured["rows"].append(dict(zip(cols, tup)))
        return orig_create(rows_data, schema)

    spark.createDataFrame = _capture_create

    argv = [
        "gate.py", "--run-id", "job-2", "--trials-table", "t", "--usage-view", "v",
        "--results-table", "r", "--experiment", "e", "--baseline-run-ids", "job-1",
        "--attempts", "3", "--prices", str(prices_path),
    ]
    if code_dir is not None:
        argv += ["--code-dir", str(code_dir)]
    monkeypatch.setattr(sys, "argv", argv)
    gate.main()
    return capsys.readouterr().out, captured


def test_full_invariance_with_and_without_process_metadata_across_cards_comparison_and_rows(tmp_path, monkeypatch, capsys):
    prices = tmp_path / "prices.yaml"
    prices.write_text(
        "model-big:\n  input: 3.0\n  cache_read: 0.3\n  output: 15.0\n  kind: fitted\n  source: test\n"
        "model-small:\n  input: 1.0\n  cache_read: 0.1\n  output: 5.0\n  kind: fitted\n  source: test\n",
        encoding="utf-8",
    )
    profile_yaml = "margin: 0.10\nkind: capability\n"

    # Suite A: NO S3a metadata on any task.
    code_plain = tmp_path / "plain" / "evals" / "harbor"
    for i in range(6):
        _write_task(tmp_path / "plain" / "evals" / "kit-tests" / "tasks" / f"t{i}", f"t{i}")
    _write_suite(code_plain, "suites/s.yaml", [f"../kit-tests/tasks/t{i}" for i in range(6)])
    (code_plain / "suites" / "s.profile.yaml").write_text(profile_yaml, encoding="utf-8")

    # Suite B: ALL 4 metadata fields populated AND deliberately violated on every task
    # (good at 0/3 on t5, bad at 3/3 on t0..t4, missing expected_tools/mcp, over token_budget_p90).
    code_meta = tmp_path / "meta" / "evals" / "harbor"
    for i in range(6):
        label = "good" if i == 5 else "bad"
        _write_task(
            tmp_path / "meta" / "evals" / "kit-tests" / "tasks" / f"t{i}",
            f"t{i}",
            f'session_label = "{label}"\nexpected_tools = ["Read", "Edit"]\nexpected_mcp_servers = ["dbsql"]\ntoken_budget_p90 = 100\n',
        )
    _write_suite(code_meta, "suites/s.yaml", [f"../kit-tests/tasks/t{i}" for i in range(6)])
    (code_meta / "suites" / "s.profile.yaml").write_text(profile_yaml, encoding="utf-8")

    _, cap_plain = _run_two_arm_gate(monkeypatch, capsys, code_plain, prices, "suites/s.yaml")
    _, cap_meta = _run_two_arm_gate(monkeypatch, capsys, code_meta, prices, "suites/s.yaml")

    rows_p, dicts_p, texts_p, tags_p, metrics_p = (
        cap_plain["rows"], cap_plain["dicts"], cap_plain["texts"], cap_plain["tags"], cap_plain["metrics"]
    )
    rows_m, dicts_m, texts_m, tags_m, metrics_m = (
        cap_meta["rows"], cap_meta["dicts"], cap_meta["texts"], cap_meta["tags"], cap_meta["metrics"]
    )

    # 1. Exactly 2 harbor_gate_results rows (current + fast); every column & every card.* label EXCEPT card.process is identical.
    assert len(rows_p) == len(rows_m) == 2
    for rp, rm in zip(rows_p, rows_m):
        assert rp["labels"]["card.process"] == "none"
        assert "tools: 0/18 trials" in rm["labels"]["card.process"]
        assert "mcp: 0/18 trials" in rm["labels"]["card.process"]
        assert "budget: 0/6 tasks <= p90" in rm["labels"]["card.process"]
        expected_cal = "calibration: 0/6 aligned" if rm["run_id"] == "job-2-fast" else "calibration: 1/6 aligned"
        assert expected_cal in rm["labels"]["card.process"]

        def strip_row(r):
            out = {k: v for k, v in r.items() if k != "gated_at"}
            out["labels"] = {k: v for k, v in r["labels"].items() if k != "card.process"}
            return out

        assert strip_row(rp) == strip_row(rm)

    # 2. MLflow tags & metrics are 100% identical.
    assert tags_p == tags_m
    assert metrics_p == metrics_m

    # 3. gate/comparison.md and gate/comparison.json (including the provisional pick) are 100% identical.
    assert texts_p == texts_m and any("provisional pick" in v for v in texts_p.values())
    assert set(dicts_p) == set(dicts_m)
    for key in dicts_p:
        if key[1] == "gate/comparison.json":
            assert dicts_p[key] == dicts_m[key]
            assert dicts_p[key]["pick"]["arm"] == "job-2-fast"
        elif key[1] == "gate/report.json":
            assert dicts_p[key]["process"] == {"status": "none"}
            assert dicts_m[key]["process"]["status"] == "ok"

            def strip_report(rep):
                out = {k: v for k, v in rep.items() if k not in ("process", "profile")}
                out["card"] = {k: v for k, v in rep["card"].items() if k != "card.process"}
                return out

            assert strip_report(dicts_p[key]) == strip_report(dicts_m[key])


def test_missing_code_dir_sets_card_process_without_failing(tmp_path, monkeypatch, capsys):
    prices = tmp_path / "prices.yaml"
    prices.write_text("# empty price list\n", encoding="utf-8")
    _, cap = _run_two_arm_gate(monkeypatch, capsys, None, prices, "suites/s.yaml")
    rows = cap["rows"]
    assert len(rows) == 2
    assert all(r["labels"]["card.process"] == "not read: no code dir" for r in rows)
    reports = [v for k, v in cap["dicts"].items() if k[1] == "gate/report.json"]
    assert len(reports) == 2
    assert all(rep["process"] == {"status": "no_code_dir"} for rep in reports)


def test_non_plain_yaml_suite_sets_card_process_and_changes_nothing_else(tmp_path, monkeypatch, capsys):
    cases_path = Path(__file__).parent / "fixtures" / "plain-yaml-cases.json"
    cases = json.loads(cases_path.read_text(encoding="utf-8"))["both_refuse"]
    anchor_case = next(c for c in cases if "&b" in c)
    merge_case = next(c for c in cases if "<<:" in c)

    prices = tmp_path / "prices.yaml"
    prices.write_text(
        "model-big:\n  input: 3.0\n  cache_read: 0.3\n  output: 15.0\n  kind: fitted\n  source: test\n"
        "model-small:\n  input: 1.0\n  cache_read: 0.1\n  output: 5.0\n  kind: fitted\n  source: test\n",
        encoding="utf-8",
    )
    profile_yaml = "margin: 0.10\nkind: capability\n"

    code_plain = tmp_path / "plain" / "evals" / "harbor"
    for i in range(6):
        _write_task(tmp_path / "plain" / "evals" / "kit-tests" / "tasks" / f"t{i}", f"t{i}")
    _write_suite(code_plain, "suites/s.yaml", [f"../kit-tests/tasks/t{i}" for i in range(6)])
    (code_plain / "suites" / "s.profile.yaml").write_text(profile_yaml, encoding="utf-8")

    code_nonplain = tmp_path / "nonplain" / "evals" / "harbor"
    for i in range(6):
        _write_task(tmp_path / "nonplain" / "evals" / "kit-tests" / "tasks" / f"t{i}", f"t{i}", 'session_label = "good"\n')
    (code_nonplain / "suites").mkdir(parents=True, exist_ok=True)
    (code_nonplain / "suites" / "s.profile.yaml").write_text(profile_yaml, encoding="utf-8")

    # Both anchor and merge-key cases from plain-yaml-cases.json fail closed before yaml.safe_load.
    (code_nonplain / "suites" / "merge.yaml").write_text(merge_case, encoding="utf-8")
    assert gate.load_suite_task_metadata(str(code_nonplain), "suites/merge.yaml") == ({}, "not read: suite isn't plain YAML")

    (code_nonplain / "suites" / "s.yaml").write_text(anchor_case + "tasks:\n  - path: ../kit-tests/tasks/t0\n", encoding="utf-8")
    assert gate.load_suite_task_metadata(str(code_nonplain), "suites/s.yaml") == ({}, "not read: suite isn't plain YAML")

    _, cap_plain = _run_two_arm_gate(monkeypatch, capsys, code_plain, prices, "suites/s.yaml")
    _, cap_nonplain = _run_two_arm_gate(monkeypatch, capsys, code_nonplain, prices, "suites/s.yaml")

    assert len(cap_nonplain["rows"]) == 2
    for rp, rn in zip(cap_plain["rows"], cap_nonplain["rows"]):
        assert rn["labels"]["card.process"] == "not read: suite isn't plain YAML"
        stripped_p = {k: v for k, v in rp.items() if k != "gated_at"}
        stripped_n = {k: v for k, v in rn.items() if k != "gated_at"}
        stripped_p["labels"] = {k: v for k, v in rp["labels"].items() if k != "card.process"}
        stripped_n["labels"] = {k: v for k, v in rn["labels"].items() if k != "card.process"}
        assert stripped_p == stripped_n

    assert cap_plain["tags"] == cap_nonplain["tags"]
    assert cap_plain["metrics"] == cap_nonplain["metrics"]
    assert cap_plain["texts"] == cap_nonplain["texts"]
    for key in cap_plain["dicts"]:
        if key[1] == "gate/comparison.json":
            assert cap_plain["dicts"][key] == cap_nonplain["dicts"][key]
        elif key[1] == "gate/report.json":
            assert cap_nonplain["dicts"][key]["process"] == {"status": "not_plain_yaml"}
