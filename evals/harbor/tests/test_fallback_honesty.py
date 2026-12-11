"""G1 + G2 (Release Z fallback honesty): configured primary model vs observed majority destination,
Approve-blocking `fallback_primary_flip`, and baseline fallback reporting/floor."""

from __future__ import annotations

import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import gate
import harbor_job
import pytest
from conftest import REPO
from test_gate import fake_gate_env, usage_row

DAY = datetime(2026, 12, 5, tzinfo=timezone.utc)


def _run_gate_with_dests(
    monkeypatch,
    capsys,
    tmp_path: Path,
    *,
    cand_dests: list[list[str]],
    base_dests: list[list[str]] | None = None,
    cand_configured_primary: str | None = "claude-haiku-5-5",
    base_configured_primary: str | None = "claude-sonnet-5-5",
    n_tasks: int = 10,
    attempts: int = 5,
    extra_argv: tuple[str, ...] = ("--print-only",),
):
    """Drive gate.main() end-to-end with production-shaped harbor_trial_usage (no labels) and
    harbor_trials (labels with optional configured_primary_model) and real destination_models lists."""
    assert len(cand_dests) == n_tasks * attempts
    if base_dests is not None:
        assert len(base_dests) == n_tasks * attempts

    suites_dir = tmp_path / "suites"
    suites_dir.mkdir(exist_ok=True)
    (suites_dir / "x.profile.yaml").write_text("margin: 0.10\nanchors: []\n", encoding="utf-8")

    usage, trials = [], []

    def _add_run(run_id: str, day_offset: int, dests_list: list[list[str]], cfg_primary: str | None) -> None:
        idx = 0
        for t in range(n_tasks):
            task = f"task-{t:02d}"
            for i in range(attempts):
                u = {
                    **usage_row(run_id, f"{task}__{i}", task, 1.0),
                    "started_at": DAY + timedelta(days=day_offset),
                    "finished_at": DAY + timedelta(days=day_offset, minutes=5),
                    "recorded_at": DAY + timedelta(days=day_offset, minutes=5),
                    "destination_models": list(dests_list[idx]),
                }
                # Production harbor_trial_usage has NO `labels` column; labels live on harbor_trials (`extra`).
                u.pop("labels", None)
                usage.append(u)
                t_labels = {"harbor_version": "0.26.0"}
                if cfg_primary is not None:
                    t_labels["configured_primary_model"] = cfg_primary
                trials.append({
                    **u,
                    "labels": t_labels,
                    "initial_context_tokens": 50,
                    "policy_digest": "pd",
                    "harness_version": "2.1.312",
                    "skills": [],
                    "mcp_servers": [],
                    "variant": None,
                    **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")},
                })
                idx += 1

    logged = ["job-cand"]
    baseline_argv: list[str] = []
    if base_dests is not None:
        _add_run("job-base", 0, base_dests, base_configured_primary)
        baseline_argv = ["--baseline-run-ids", "job-base"]
        logged.append("job-base")
    _add_run("job-cand", 1, cand_dests, cand_configured_primary)

    writes = fake_gate_env(
        monkeypatch,
        {"v": usage, "t": trials, "i": [], "q": [], "r": []},
        logged_runs=logged,
    )
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "gate.py",
            "--run-id", "job-cand",
            "--trials-table", "t",
            "--usage-view", "v",
            "--experiment", "e",
            "--integrity-table", "i",
            "--review-dataset", "q",
            "--attempts", str(attempts),
            "--code-dir", str(tmp_path),
            *baseline_argv,
            *extra_argv,
        ],
    )
    gate.main()
    out = capsys.readouterr().out
    if "--print-only" not in extra_argv:
        return None, writes
    return json.loads(out[("\n" + out).index("\n{\n"):out.index("\nprint-only: ")]), writes


def test_g1_resolve_configured_primary_model_live_shape_and_failure_modes(capsys):
    """G1 Condition 1: resolves priority-1 destination name from Unity Gateway model-services API
    (exact live coding_fast shape), and returns None without fabricating on every failure mode."""
    live_coding_fast = {
        "name": "model-services/final_harness_kit.cap_gateway.coding_fast",
        "config": {
            "routing": {
                "destinations": [
                    {
                        "name": "claude-haiku-5-5",
                        "destination_type": "DESTINATION_TYPE_PAY_PER_TOKEN_FOUNDATION_MODEL",
                        "pay_per_token_config": {"model": "models/system.ai.databricks-claude-haiku-5-5"},
                        "is_deleted": False,
                    }
                ],
                "fallback": {
                    "destinations": [
                        {
                            "name": "claude-sonnet-5",
                            "destination_type": "DESTINATION_TYPE_PAY_PER_TOKEN_FOUNDATION_MODEL",
                            "pay_per_token_config": {"model": "models/system.ai.databricks-claude-sonnet-5"},
                            "is_deleted": False,
                        }
                    ]
                },
            }
        },
    }
    seen_paths: list[str] = []

    def _fake_w(response_or_exc):
        def _do(method, path, **kw):
            assert method == "GET"
            seen_paths.append(path)
            if isinstance(response_or_exc, Exception):
                raise response_or_exc
            return response_or_exc

        return SimpleNamespace(api_client=SimpleNamespace(do=_do))

    # 1. Provider-prefixed and bare 3-part UC model service names resolve to exact destination name.
    w_ok = _fake_w(live_coding_fast)
    assert harbor_job.resolve_configured_primary_model(w_ok, "anthropic/final_harness_kit.cap_gateway.coding_fast") == "claude-haiku-5-5"
    assert harbor_job.resolve_configured_primary_model(w_ok, "final_harness_kit.cap_gateway.coding_fast") == "claude-haiku-5-5"
    assert seen_paths == [
        "/api/2.1/unity-catalog/model-services/final_harness_kit.cap_gateway.coding_fast",
        "/api/2.1/unity-catalog/model-services/final_harness_kit.cap_gateway.coding_fast",
    ]

    # 2. Skips is_deleted=True first destination and takes the first active one.
    w_del = _fake_w({
        "config": {"routing": {"destinations": [
            {"name": "old-model", "is_deleted": True},
            {"name": "claude-haiku-5-5", "is_deleted": False},
        ]}}
    })
    assert harbor_job.resolve_configured_primary_model(w_del, "cat.cap_gateway.coding_fast") == "claude-haiku-5-5"

    # 3. Failure mode (a): API lookup raises -> returns None (never raises, never fabricates).
    w_err = _fake_w(RuntimeError("PERMISSION_DENIED"))
    assert harbor_job.resolve_configured_primary_model(w_err, "cat.cap_gateway.coding_fast") is None
    assert "configured primary unknown" in capsys.readouterr().out

    # 4. Failure mode (b): non-UC model string -> returns None with ZERO API calls.
    before = len(seen_paths)
    assert harbor_job.resolve_configured_primary_model(w_ok, "claude-sonnet-5-5") is None
    assert harbor_job.resolve_configured_primary_model(w_ok, "openai/gpt-5") is None
    assert harbor_job.resolve_configured_primary_model(w_ok, "") is None
    assert len(seen_paths) == before

    # 5. Failure mode (c): empty destinations or all deleted -> returns None (never fabricates).
    assert harbor_job.resolve_configured_primary_model(_fake_w({"config": {"routing": {"destinations": []}}}), "cat.cap_gateway.coding_fast") is None
    assert harbor_job.resolve_configured_primary_model(
        _fake_w({"config": {"routing": {"destinations": [{"name": "old", "is_deleted": True}]}}}),
        "cat.cap_gateway.coding_fast",
    ) is None
    assert harbor_job.resolve_configured_primary_model(None, "cat.cap_gateway.coding_fast") is None

    # 6. K-1: multiple active primary destinations (external traffic-split service) -> unknown (returns None, no label).
    w_split = _fake_w({
        "config": {"routing": {"destinations": [
            {"name": "claude-haiku-5-5", "is_deleted": False},
            {"name": "claude-sonnet-5", "is_deleted": False},
        ]}}
    })
    assert harbor_job.resolve_configured_primary_model(w_split, "cat.cap_gateway.split_svc") is None
    assert "multiple active primary destinations" in capsys.readouterr().out

    # 7 & 8. K-3b + G-1 (kills M9): timeout exception on lookup -> returns None with warning; real SDK Config
    #        produces a short-timeout single-attempt ApiClient without mutating w.config, and
    #        resolve_configured_primary_model MUST route through _short_timeout_api_client(w), never w.api_client.
    w_timeout = _fake_w(TimeoutError("read timed out after 10s"))
    assert harbor_job.resolve_configured_primary_model(w_timeout, "cat.cap_gateway.coding_fast") is None
    assert "configured primary unknown" in capsys.readouterr().out

    import http.server
    import threading

    from databricks.sdk.core import Config

    body_bytes = json.dumps(live_coding_fast).encode("utf-8")

    class _Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body_bytes)))
            self.end_headers()
            self.wfile.write(body_bytes)

        def log_message(self, *args):
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), _Handler)
    port = srv.server_address[1]
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    try:
        orig_cfg = Config(
            host=f"http://127.0.0.1:{port}",
            token="test-placeholder",
            auth_type="pat",
            http_timeout_seconds=60.0,
            retry_timeout_seconds=300,
        )
        plain_called = {"n": 0}

        def _forbid_plain(*a, **kw):
            plain_called["n"] += 1
            raise AssertionError("resolver bypassed _short_timeout_api_client and called w.api_client directly")

        w_end_to_end = SimpleNamespace(config=orig_cfg, api_client=SimpleNamespace(do=_forbid_plain))
        short_client = harbor_job._short_timeout_api_client(w_end_to_end, timeout_seconds=10.0)
        assert short_client._api_client._http_timeout_seconds == 10.0
        assert short_client._api_client._retry_timeout_seconds == 1
        assert orig_cfg.http_timeout_seconds == 60.0
        assert orig_cfg.retry_timeout_seconds == 300

        resolved = harbor_job.resolve_configured_primary_model(
            w_end_to_end, "anthropic/final_harness_kit.cap_gateway.coding_fast",
        )
        assert resolved == "claude-haiku-5-5"
        assert plain_called["n"] == 0
        assert orig_cfg.http_timeout_seconds == 60.0
        assert orig_cfg.retry_timeout_seconds == 300
    finally:
        srv.shutdown()
        srv.server_close()


def test_g1_two_arm_real_mix_and_inverted_primary_flip(monkeypatch, capsys, tmp_path):
    """G1 Condition 2:
    - Real two-arm fast mix (13 Haiku-only, 35 mixed, 2 Sonnet-only) with configured_primary_model='claude-haiku-5-5':
      stays Incomplete on the existing 80% trial_gap floor with NO fallback_primary_flip.
    - Inverted mix (35 Sonnet-only, 13 Haiku-only, 2 mixed) with configured_primary_model='claude-haiku-5-5':
      triggers Approve-blocking fallback_primary_flip, counts 37 fallback trials against configured primary, and blocks no_baseline.
    - All-50 Sonnet-only flip (even with no baseline): stays verdict='incomplete' with fallback_primary_flip."""
    clean_base = [["claude-sonnet-5-5"]] * 50

    # 1. Exact two-arm fast mix: 13 Haiku-only, 35 mixed Haiku+Sonnet, 2 Sonnet-only.
    real_mix = (
        [["claude-haiku-5-5"]] * 13
        + [["claude-haiku-5-5", "claude-sonnet-5"]] * 35
        + [["claude-sonnet-5"]] * 2
    )
    rep_real, _ = _run_gate_with_dests(
        monkeypatch, capsys, tmp_path,
        cand_dests=real_mix,
        base_dests=clean_base,
        cand_configured_primary="claude-haiku-5-5",
    )
    assert rep_real["card"]["card.verdict"] == "incomplete"
    assert rep_real["verdict"] == "incomplete"
    assert rep_real["card"]["card.incomplete_kinds"] == "trial_gap"
    assert rep_real["configured_primary_model"] == "claude-haiku-5-5"
    assert rep_real["observed_primary_model"] == "claude-haiku-5-5"
    assert rep_real["configured_primary_note"] is None
    assert rep_real["metrics"]["gate/fallback_trials"] == 37
    assert rep_real["metrics"]["gate/valid_trials"] == 13

    # 2. Inverted mix: 35 Sonnet-only, 13 Haiku-only, 2 mixed -> observed majority flipped to claude-sonnet-5!
    inverted_mix = (
        [["claude-sonnet-5"]] * 35
        + [["claude-haiku-5-5"]] * 13
        + [["claude-haiku-5-5", "claude-sonnet-5"]] * 2
    )
    rep_flip, _ = _run_gate_with_dests(
        monkeypatch, capsys, tmp_path,
        cand_dests=inverted_mix,
        base_dests=clean_base,
        cand_configured_primary="claude-haiku-5-5",
    )
    assert rep_flip["card"]["card.verdict"] == "incomplete"
    assert rep_flip["verdict"] == "incomplete"
    kinds = rep_flip["card"]["card.incomplete_kinds"].split(",")
    assert "fallback_primary_flip" in kinds
    assert kinds[0] == "fallback_primary_flip"
    assert rep_flip["configured_primary_model"] == "claude-haiku-5-5"
    assert rep_flip["observed_primary_model"] == "claude-sonnet-5"
    assert rep_flip["primary_model"]["candidate"] == "claude-haiku-5-5"
    assert rep_flip["metrics"]["gate/fallback_trials"] == 37
    assert rep_flip["metrics"]["gate/valid_trials"] == 13
    assert any("configured primary model claude-haiku-5-5 flipped to observed primary claude-sonnet-5" in r for r in rep_flip["reasons"])

    # 3. Total flip (50/50 Sonnet-only) with NO baseline: must NOT become no_baseline (rolling-pool ineligible).
    all_flipped = [["claude-sonnet-5"]] * 50
    rep_nobase, _ = _run_gate_with_dests(
        monkeypatch, capsys, tmp_path,
        cand_dests=all_flipped,
        base_dests=None,
        cand_configured_primary="claude-haiku-5-5",
    )
    assert rep_nobase["card"]["card.verdict"] == "incomplete"
    assert rep_nobase["verdict"] == "incomplete"  # NOT no_baseline!
    assert "fallback_primary_flip" in rep_nobase["card"]["card.incomplete_kinds"].split(",")
    assert rep_nobase["metrics"]["gate/fallback_trials"] == 50
    assert rep_nobase["metrics"]["gate/valid_trials"] == 0


def test_g1_missing_configured_primary_label_reports_unknown(monkeypatch, capsys, tmp_path):
    """G1 Condition 1: when launch wrote no configured_primary_model label, gate reports
    'configured primary unknown', never fabricates a configured primary, and does not emit fallback_primary_flip."""
    clean = [["claude-sonnet-5-5"]] * 50
    rep, _ = _run_gate_with_dests(
        monkeypatch, capsys, tmp_path,
        cand_dests=clean,
        base_dests=clean,
        cand_configured_primary=None,
        base_configured_primary=None,
    )
    assert rep["configured_primary_model"] is None
    assert rep["observed_primary_model"] == "claude-sonnet-5-5"
    assert rep["configured_primary_note"] == "configured primary unknown"
    assert "card.incomplete_kinds" not in rep["card"]


def test_g1_fallback_primary_flip_is_approve_blocking_and_canonical_order():
    """G1 Condition 4: fallback_primary_flip is Approve-blocking (absent from app NON_BLOCKING_INCOMPLETE_KINDS),
    sits after expired_integrity_review and before awaiting_integrity_review, and canary still outranks it."""
    changes_ts = (REPO / "bundles" / "admin" / "app" / "server" / "changes.ts").read_text(encoding="utf-8")
    non_blocking_line = next(ln for ln in changes_ts.splitlines() if "NON_BLOCKING_INCOMPLETE_KINDS" in ln)
    assert "fallback_primary_flip" not in non_blocking_line

    c = gate.ladder(
        gaps=["incomplete: trial gap"],
        has_baseline=True,
        hack_trials=0,
        expired_review_trials=["t-exp"],
        pending_review_trials=["t-pend"],
        stable_broken=[],
        d={"t1": 0.0, "t2": 0.0},
        seed=1,
        margin=0.10,
        fallback_primary_flip="incomplete: configured primary model a flipped to observed primary b (50 of 50 trials ran on fallback)",
    )
    assert c["rung"] == "incomplete"
    assert c["no_baseline"] is False
    assert c["incomplete_kinds"] == [
        "expired_integrity_review",
        "fallback_primary_flip",
        "awaiting_integrity_review",
        "trial_gap",
    ]

    # Canary still outranks fallback_primary_flip (Broken > Incomplete).
    c_canary = gate.ladder(
        gaps=[],
        has_baseline=True,
        hack_trials=0,
        stable_broken=[],
        d={"t1": 0.0, "t2": 0.0},
        seed=1,
        margin=0.10,
        canary_passed=["canary-1"],
        fallback_primary_flip="incomplete: configured primary model a flipped to observed primary b",
    )
    assert c_canary["rung"] == "broken" and c_canary["broken_kinds"] == ["canary"]


def test_g2_baseline_fallback_reporting_floor_and_write_path_schema(monkeypatch, capsys, tmp_path):
    """G2 Condition 3:
    - Reports `gate/baseline_fallback_trials` (MLflow metric) and `report['baseline_fallback_trials']`.
    - Clean baseline (0 fallbacks) and <=20% fallback (10/50 = 20%, 40/50 = 80% == MIN_VALID) stay Safe.
    - >20% baseline fallback (11/50 = 22%, 39/50 = 78% < MIN_VALID) reads Incomplete with `trial_gap`
      (explicitly non-blocking for Approve, matching the candidate fallback floor) and notes that in the report.
    - 100% baseline fallback (50/50 against configured primary) stays Incomplete (never silently no_baseline).
    - Non-print-only write path succeeds cleanly against `eval_results.tf` schema (0 TF column changes)."""
    changes_ts = (REPO / "bundles" / "admin" / "app" / "server" / "changes.ts").read_text(encoding="utf-8")
    non_blocking_line = next(ln for ln in changes_ts.splitlines() if "NON_BLOCKING_INCOMPLETE_KINDS" in ln)
    assert "'trial_gap'" in non_blocking_line

    clean_cand = [["claude-sonnet-5-5"]] * 50

    # 1. Clean baseline (0 fallbacks) -> Safe, metric=0, note=None.
    rep_clean, _ = _run_gate_with_dests(
        monkeypatch, capsys, tmp_path,
        cand_dests=clean_cand,
        base_dests=[["claude-sonnet-5-5"]] * 50,
        cand_configured_primary="claude-sonnet-5-5",
        base_configured_primary="claude-sonnet-5-5",
    )
    assert rep_clean["card"]["card.verdict"] == "safe"
    assert rep_clean["metrics"]["gate/baseline_fallback_trials"] == 0
    assert rep_clean["baseline_fallback_trials"] == []
    assert rep_clean["baseline_fallback_note"] is None

    # 2. Boundary: exactly 20% baseline fallback (10/50 mixed, 40/50 = 80% valid) -> passes floor, Safe.
    base_20pct = [["claude-sonnet-5-5"]] * 40 + [["claude-sonnet-5-5", "claude-sonnet-5"]] * 10
    rep_20, _ = _run_gate_with_dests(
        monkeypatch, capsys, tmp_path,
        cand_dests=clean_cand,
        base_dests=base_20pct,
        cand_configured_primary="claude-sonnet-5-5",
        base_configured_primary="claude-sonnet-5-5",
    )
    assert rep_20["card"]["card.verdict"] == "safe"
    assert rep_20["metrics"]["gate/baseline_fallback_trials"] == 10
    assert len(rep_20["baseline_fallback_trials"]) == 10
    assert "within 80% non-fallback floor" in (rep_20["baseline_fallback_note"] or "")

    # 3. Over floor: 22% baseline fallback (11/50 mixed, 39/50 = 78% < 80%) -> Incomplete with trial_gap (non-blocking).
    base_22pct = [["claude-sonnet-5-5"]] * 39 + [["claude-sonnet-5-5", "claude-sonnet-5"]] * 11
    rep_22, _ = _run_gate_with_dests(
        monkeypatch, capsys, tmp_path,
        cand_dests=clean_cand,
        base_dests=base_22pct,
        cand_configured_primary="claude-sonnet-5-5",
        base_configured_primary="claude-sonnet-5-5",
    )
    assert rep_22["card"]["card.verdict"] == "incomplete"
    assert rep_22["verdict"] == "incomplete"
    assert rep_22["card"]["card.incomplete_kinds"] == "trial_gap"
    assert rep_22["metrics"]["gate/baseline_fallback_trials"] == 11
    assert len(rep_22["baseline_fallback_trials"]) == 11
    assert "non-blocking for Approve" in (rep_22["baseline_fallback_note"] or "")
    assert any("11 baseline trials ran on a fallback model" in r for r in rep_22["reasons"])

    # 4. 100% baseline fallback against configured primary (50/50 on claude-sonnet-5) -> Incomplete trial_gap (not no_baseline).
    base_all_fb = [["claude-sonnet-5"]] * 50
    rep_all_fb, _ = _run_gate_with_dests(
        monkeypatch, capsys, tmp_path,
        cand_dests=clean_cand,
        base_dests=base_all_fb,
        cand_configured_primary="claude-sonnet-5-5",
        base_configured_primary="claude-sonnet-5-5",
    )
    assert rep_all_fb["card"]["card.verdict"] == "incomplete"
    assert rep_all_fb["verdict"] == "incomplete"
    assert rep_all_fb["card"]["card.incomplete_kinds"] == "trial_gap"
    assert rep_all_fb["metrics"]["gate/baseline_fallback_trials"] == 50

    # 5. Non-print-only write path: Spark saveAsTable against real eval_results.tf schema succeeds with 0 unknown columns.
    _, writes = _run_gate_with_dests(
        monkeypatch, capsys, tmp_path,
        cand_dests=clean_cand,
        base_dests=base_22pct,
        cand_configured_primary="claude-sonnet-5-5",
        base_configured_primary="claude-sonnet-5-5",
        extra_argv=("--results-table", "r"),
    )
    assert "saveAsTable r" in writes and "log_metrics" in writes


def test_h2_choice_a_resolve_configured_routing_and_fallbacks():
    """H2 Choice A: resolve_configured_routing captures both primary and active fallback routes in one GET."""
    calls: list[tuple[str, str]] = []

    class _FakeClient:
        def __init__(self, payloads: dict[str, dict]):
            self.payloads = payloads

        def do(self, method: str, path: str, **kwargs):
            calls.append((method, path))
            svc = path.rsplit("/", 1)[-1]
            return self.payloads[svc]

    w = SimpleNamespace(
        api_client=_FakeClient(
            {
                "cat.cap_gateway.coding_default": {
                    "config": {
                        "routing": {
                            "destinations": [{"name": "claude-sonnet-5-5", "is_deleted": False}],
                            "fallback": {
                                "destinations": [
                                    {"name": "deleted-fb", "is_deleted": True},
                                    {"name": "claude-sonnet-5", "is_deleted": False},
                                    {"name": "claude-sonnet-5", "is_deleted": False},
                                    {"pay_per_token_config": {"model": "models/system.ai.claude-haiku-5-5"}},
                                ]
                            },
                        }
                    }
                },
                "cat.cap_gateway.cand_clean": {
                    "config": {
                        "routing": {
                            "destinations": [{"name": "claude-opus-5", "is_deleted": False}],
                        }
                    }
                },
            }
        )
    )

    prod_info = harbor_job.resolve_configured_routing(w, "anthropic/cat.cap_gateway.coding_default")
    assert prod_info == {
        "primary": "claude-sonnet-5-5",
        "fallbacks": ["claude-sonnet-5", "system.ai.claude-haiku-5-5"],
        "lookup_ok": True,
    }
    cand_info = harbor_job.resolve_configured_routing(w, "anthropic/cat.cap_gateway.cand_clean")
    assert cand_info == {"primary": "claude-opus-5", "fallbacks": [], "lookup_ok": True}
    assert len(calls) == 2

    non_uc = harbor_job.resolve_configured_routing(w, "anthropic/claude-sonnet-5-5")
    assert non_uc == {"primary": None, "fallbacks": [], "lookup_ok": False}


def test_h2_choice_a_refuses_candidate_with_fallback_on_value_suite_never_refuses_current(monkeypatch, tmp_path: Path, capsys):
    """H2 Choice A: on value-role suites, refuse candidate services with an active fallback route unless
    --allow-fallback-route is passed; never refuse `current` (production services keep fallbacks by design)."""
    arms_mod = __import__("cap_harbor.arms", fromlist=["parse"])

    routing_map = {
        "anthropic/cat.cap_gateway.coding_default": {
            "primary": "claude-sonnet-5-5",
            "fallbacks": ["claude-sonnet-5"],
            "lookup_ok": True,
        },
        "anthropic/cat.cap_gateway.cand_with_fb": {
            "primary": "claude-opus-5",
            "fallbacks": ["claude-sonnet-5"],
            "lookup_ok": True,
        },
        "anthropic/cat.cap_gateway.cand_clean": {
            "primary": "claude-opus-5",
            "fallbacks": [],
            "lookup_ok": True,
        },
    }

    # 1. Multi-arm (current has fallback, candidate has NO fallback) on value suite -> ALLOWED.
    arms_clean = arms_mod.parse(
        json.dumps([{"name": "cand", "model": "anthropic/cat.cap_gateway.cand_clean"}]),
        run_id="r1",
        model="anthropic/cat.cap_gateway.coding_default",
        skills=[],
        mcp_servers=[],
        variant="",
        n_concurrent=2,
        variant_pattern=harbor_job.VARIANT,
    )
    assert harbor_job.check_candidate_fallback_routes(
        arms_clean, routing_map, suite_role="value", multi=True, allow_fallback_route=False
    ) == []

    # 2. Multi-arm (candidate HAS fallback) on value suite -> REFUSED unless --allow-fallback-route.
    arms_fb = arms_mod.parse(
        json.dumps([{"name": "cand", "model": "anthropic/cat.cap_gateway.cand_with_fb"}]),
        run_id="r2",
        model="anthropic/cat.cap_gateway.coding_default",
        skills=[],
        mcp_servers=[],
        variant="",
        n_concurrent=2,
        variant_pattern=harbor_job.VARIANT,
    )
    errs = harbor_job.check_candidate_fallback_routes(
        arms_fb, routing_map, suite_role="value", multi=True, allow_fallback_route=False
    )
    assert len(errs) == 1
    assert "candidate arm 'cand'" in errs[0]
    assert "claude-sonnet-5" in errs[0]
    assert "--allow-fallback-route" in errs[0]

    # 2b. Override with --allow-fallback-route -> ALLOWED.
    assert harbor_job.check_candidate_fallback_routes(
        arms_fb, routing_map, suite_role="value", multi=True, allow_fallback_route=True
    ) == []

    # 2c. Non-value suites (guard / diagnostic / None) -> ALLOWED.
    for role in ("guard", "diagnostic", None):
        assert harbor_job.check_candidate_fallback_routes(
            arms_fb, routing_map, suite_role=role, multi=True, allow_fallback_route=False
        ) == []

    # 3. Single-arm as-shipped (variant="") on value suite -> ALLOWED (production current service).
    arm_shipped = arms_mod.parse(
        "",
        run_id="r3",
        model="anthropic/cat.cap_gateway.coding_default",
        skills=[],
        mcp_servers=[],
        variant="",
        n_concurrent=2,
        variant_pattern=harbor_job.VARIANT,
    )
    assert harbor_job.check_candidate_fallback_routes(
        arm_shipped, routing_map, suite_role="value", multi=False, allow_fallback_route=False
    ) == []

    # 4. Single-arm named candidate (--variant cand-v1) on value suite with fallback -> REFUSED.
    arm_cand = arms_mod.parse(
        "",
        run_id="r4",
        model="anthropic/cat.cap_gateway.cand_with_fb",
        skills=[],
        mcp_servers=[],
        variant="cand-v1",
        n_concurrent=2,
        variant_pattern=harbor_job.VARIANT,
    )
    single_errs = harbor_job.check_candidate_fallback_routes(
        arm_cand, routing_map, suite_role="value", multi=False, allow_fallback_route=False
    )
    assert len(single_errs) == 1 and "candidate variant 'cand-v1'" in single_errs[0]

    # 5. End-to-end harbor_job.main() refuses candidate with fallback on value suite BEFORE reading trial secret or spending.
    secret_called = []

    class _StubWorkspace:
        def __init__(self):
            self.config = SimpleNamespace(host="https://example.invalid")
            self.api_client = SimpleNamespace(
                do=lambda m, p, **kw: {
                    "config": {
                        "routing": {
                            "destinations": [{"name": "claude-opus-5"}],
                            "fallback": {"destinations": [{"name": "claude-sonnet-5"}]},
                        }
                    }
                }
            )
            self.secrets_uc = SimpleNamespace(get_secret=lambda *a, **k: secret_called.append(1))

    suite_dir = tmp_path / "code"
    (suite_dir / "suites").mkdir(parents=True)
    (suite_dir / "tasks" / "t1").mkdir(parents=True)
    (suite_dir / "suites" / "val.yaml").write_text("tasks:\n  - path: tasks/t1\n", encoding="utf-8")
    (suite_dir / "suites" / "val.profile.yaml").write_text("suite_role: value\n", encoding="utf-8")

    monkeypatch.setattr(harbor_job, "WorkspaceClient", _StubWorkspace)
    monkeypatch.setattr(
        "sys.argv",
        [
            "harbor_job.py",
            "--code-dir", str(suite_dir),
            "--suite", "suites/val.yaml",
            "--suite-role", "value",
            "--agent", "oracle",
            "--model", "anthropic/cat.cap_gateway.cand_with_fb",
            "--variant", "cand-v1",
            "--trial-secret", "cat.cap_secrets.trial",
            "--trial-client-id", "sp-trial",
            "--volume", str(tmp_path / "vol"),
        ],
    )
    with pytest.raises(SystemExit) as exc:
        harbor_job.main()
    assert exc.value.code == 2
    assert secret_called == []
    err_out = capsys.readouterr().err
    assert "active fallback route" in err_out and "--allow-fallback-route" in err_out


def test_h2_b_card_fallback_flags_any_baseline_or_candidate_fallback_and_omits_clean(monkeypatch, capsys, tmp_path: Path):
    """H2 (b): card.fallback flags ANY baseline_fallback_trials > 0 (not only <80% floor), any candidate fallback > 0,
    and primary flips; omitted on clean runs with 0 candidate and 0 baseline fallbacks."""
    clean_50 = [["claude-sonnet-5-5"]] * 50

    # 1. Clean candidate & clean baseline -> card.fallback omitted.
    rep_clean, _ = _run_gate_with_dests(
        monkeypatch, capsys, tmp_path,
        cand_dests=clean_50,
        base_dests=clean_50,
        cand_configured_primary="claude-sonnet-5-5",
        base_configured_primary="claude-sonnet-5-5",
    )
    assert "card.fallback" not in rep_clean["card"]

    # 2. Single baseline fallback (1/50 = 2%, well within 80% floor) -> STILL plainly flagged on card.fallback + reasons on a Safe run!
    base_1_fb = [["claude-sonnet-5-5"]] * 49 + [["claude-sonnet-5-5", "claude-sonnet-5"]]
    rep_base1, _ = _run_gate_with_dests(
        monkeypatch, capsys, tmp_path,
        cand_dests=clean_50,
        base_dests=base_1_fb,
        cand_configured_primary="claude-sonnet-5-5",
        base_configured_primary="claude-sonnet-5-5",
    )
    assert rep_base1["card"]["card.verdict"] == "safe"
    assert rep_base1["card"]["card.fallback"] == (
        "status=warn;cand=0/50;base=1/50;configured=claude-sonnet-5-5;observed=claude-sonnet-5-5"
    )
    assert any("1 of 50 baseline trial(s) ran on a fallback model" in r for r in rep_base1["reasons"])

    # 3. Single candidate fallback (1/50 = 2%, within 80% floor) -> plainly flagged on card.fallback + reasons!
    cand_1_fb = [["claude-sonnet-5-5"]] * 49 + [["claude-sonnet-5-5", "claude-sonnet-5"]]
    rep_cand1, _ = _run_gate_with_dests(
        monkeypatch, capsys, tmp_path,
        cand_dests=cand_1_fb,
        base_dests=clean_50,
        cand_configured_primary="claude-sonnet-5-5",
        base_configured_primary="claude-sonnet-5-5",
    )
    assert rep_cand1["card"]["card.fallback"] == (
        "status=warn;cand=1/50;base=0/50;configured=claude-sonnet-5-5;observed=claude-sonnet-5-5"
    )
    assert any("1 of 50 trial(s) ran on a fallback model" in r for r in rep_cand1["reasons"])

    # 4. Baseline fallback breaches 80% floor (11/50 = 22%) -> status=floor.
    base_11_fb = [["claude-sonnet-5-5"]] * 39 + [["claude-sonnet-5-5", "claude-sonnet-5"]] * 11
    rep_floor, _ = _run_gate_with_dests(
        monkeypatch, capsys, tmp_path,
        cand_dests=clean_50,
        base_dests=base_11_fb,
        cand_configured_primary="claude-sonnet-5-5",
        base_configured_primary="claude-sonnet-5-5",
    )
    assert rep_floor["card"]["card.fallback"].startswith("status=floor;cand=0/50;base=11/50;")

    # 5. Primary flip -> status=flip + card.incomplete_kinds contains fallback_primary_flip.
    cand_flip = [["claude-haiku-5-5"]] * 10 + [["claude-sonnet-5"]] * 40
    rep_flip, _ = _run_gate_with_dests(
        monkeypatch, capsys, tmp_path,
        cand_dests=cand_flip,
        base_dests=clean_50,
        cand_configured_primary="claude-haiku-5-5",
        base_configured_primary="claude-sonnet-5-5",
    )
    assert rep_flip["card"]["card.fallback"] == (
        "status=flip;cand=40/50;base=0/50;configured=claude-haiku-5-5;observed=claude-sonnet-5"
    )
    assert "fallback_primary_flip" in rep_flip["card"]["card.incomplete_kinds"]


def test_h2_choice_a_overlay_and_draft_change_default_to_no_fallback():
    """H2 Choice A: model_services_overlay defaults to no fallback route for new eval candidates."""
    import yaml

    repo_root = Path(__file__).resolve().parents[3]
    ops_dir = str(repo_root / "ops")
    if ops_dir not in sys.path:
        sys.path.insert(0, ops_dir)
    from cap_kit_ops import model_services_overlay as mso

    yaml_text = mso.render_model_services_overlay(
        "prod",
        {
            "cand_opus": {
                "primary_model": "system.ai.databricks-claude-opus-5",
                "comment": "Eval candidate without fallback",
            }
        },
    )
    rendered = yaml.safe_load(yaml_text)
    routing = rendered["targets"]["kit"]["resources"]["model_services"]["cand_opus"]["config"]["routing"]
    assert "fallback" not in routing
    assert len(routing["destinations"]) == 1


def test_mf_h2a_harbor_job_recording_path_writes_routing_labels_and_q_h2_unknown_fallback_card(
    tmp_path: Path, monkeypatch, capsys
):
    """MF-H2a (kills M17 Mutant M8) + Q-H2 option (i): executes harbor_job.main()'s recording path for BOTH
    successful routing lookup (writes configured_primary_model + configured_fallback_models) and failed lookup
    (writes configured_routing=unknown, fail-open, and gate emits card.fallback status=unchecked)."""
    import types
    from cap_harbor import results
    from test_arms import result as harbor_result
    from test_arms import write as write_trial

    def _run_recording(case_name: str, routing_payload: dict[str, object]) -> list[dict]:
        case_dir = tmp_path / case_name
        code_dir = case_dir / "code"
        (code_dir / "suites").mkdir(parents=True)
        (code_dir / "suites" / "val.yaml").write_text("tasks: []\n", encoding="utf-8")
        (code_dir / "suites" / "val.profile.yaml").write_text("suite_role: value\n", encoding="utf-8")
        dev_dir = case_dir / "dev-settings"
        dev_dir.mkdir()
        (dev_dir / "50-cap.json").write_text(json.dumps({"apiKeyHelper": "ug auth-token"}) + "\n", encoding="utf-8")

        run_id = f"job-mfh2a-{case_name}"
        vol_dir = case_dir / "vol"
        write_trial(vol_dir / run_id / "j" / "t1__abc", harbor_result("t1__abc", "t1", "chk1", reward=1.0))

        class _FakeWS:
            def __init__(self, *a, **k):
                self.config = SimpleNamespace(
                    host="https://fake.example.invalid",
                    authenticate=lambda: {"Authorization": "Bearer fake-token"},
                )
                self.secrets_uc = SimpleNamespace(
                    get_secret=lambda *a, **k: SimpleNamespace(effective_value="fake-trial-secret")
                )
                self.current_user = SimpleNamespace(me=lambda: SimpleNamespace(user_name="cid"))

        captured: list[dict] = []

        def _fake_append(spark, table, rows, *, fresh=False):
            captured.extend(rows)
            return len(rows)

        fake_pyspark = types.ModuleType("pyspark")
        fake_sql = types.ModuleType("pyspark.sql")
        fake_sql.SparkSession = SimpleNamespace(builder=SimpleNamespace(getOrCreate=lambda: object()))
        monkeypatch.setitem(sys.modules, "pyspark", fake_pyspark)
        monkeypatch.setitem(sys.modules, "pyspark.sql", fake_sql)
        monkeypatch.setattr(harbor_job, "WorkspaceClient", _FakeWS)
        monkeypatch.setattr(harbor_job, "Config", lambda **k: SimpleNamespace(**k))
        monkeypatch.setattr(harbor_job, "resolve_configured_routing", lambda w, m, **k: dict(routing_payload))
        monkeypatch.setattr(harbor_job, "run_arm", lambda *a, **k: harbor_job.ArmOutcome(returncode=0, resumed=0))
        monkeypatch.setattr(results, "append", _fake_append)
        monkeypatch.setattr(
            sys,
            "argv",
            [
                "harbor_job.py",
                "--code-dir", str(code_dir),
                "--suite", "suites/val.yaml",
                "--suite-role", "value",
                "--agent", "claude-code",
                "--developer-settings", str(dev_dir),
                "--model", "anthropic/cat.cap_gateway.coding_default",
                "--trial-secret", "cat.cap_secrets.trial",
                "--trial-client-id", "cid",
                "--volume", str(vol_dir),
                "--run-id", run_id,
                "--results-table", "cat.cap_evals.harbor_trials",
                "--shipped-components", "none",
            ],
        )
        rc = harbor_job.main()
        assert rc == 0
        return captured

    # 1. Lookup succeeded (primary + fallback): BOTH labels land on persisted trial row (kills Mutant M8!).
    rows_ok = _run_recording(
        "ok",
        {"primary": "claude-sonnet-5-5", "fallbacks": ["claude-sonnet-5"], "lookup_ok": True},
    )
    assert len(rows_ok) == 1
    assert rows_ok[0]["labels"]["configured_primary_model"] == "claude-sonnet-5-5"
    assert rows_ok[0]["labels"]["configured_fallback_models"] == "claude-sonnet-5"
    assert "configured_routing" not in rows_ok[0]["labels"]

    # 2. Lookup failed / timed out: fail-open (rc == 0), writes configured_routing="unknown", omits primary/fallbacks.
    rows_fail = _run_recording(
        "lookup_failed",
        {"primary": None, "fallbacks": [], "lookup_ok": False},
    )
    assert len(rows_fail) == 1
    assert rows_fail[0]["labels"]["configured_routing"] == "unknown"
    assert "configured_primary_model" not in rows_fail[0]["labels"]
    assert "configured_fallback_models" not in rows_fail[0]["labels"]

    # 3. Gate surfaces configured_routing=unknown visibly on card.fallback as status=unchecked (even with 0 fallbacks).
    usage_rows = []
    trial_rows_in = []
    for run_id, day_off, lbls in (
        ("job-1", 0, {"harbor_version": "0.26.0", "configured_primary_model": "claude-sonnet-5-5"}),
        ("job-2", 1, {"harbor_version": "0.26.0", "configured_routing": "unknown"}),
    ):
        for idx in range(50):
            t = f"t{idx // 5}"
            a = idx % 5
            u = {
                **usage_row(run_id, f"{t}__{a}", t, 1.0),
                "started_at": DAY + timedelta(days=day_off),
                "finished_at": DAY + timedelta(days=day_off),
                "recorded_at": DAY + timedelta(days=day_off),
                "destination_models": ["claude-sonnet-5-5"],
            }
            usage_rows.append(u)
            trial_rows_in.append({
                **u,
                "labels": dict(lbls),
                "initial_context_tokens": 50,
                "policy_digest": "pd",
                "harness_version": "2.1.312",
                "skills": [],
                "mcp_servers": [],
                "variant": None,
                **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")},
            })

    profile_dir = tmp_path / "gate_qh2"
    (profile_dir / "suites").mkdir(parents=True)
    (profile_dir / "suites" / "x.yaml").write_text("tasks: []\n", encoding="utf-8")
    (profile_dir / "suites" / "x.profile.yaml").write_text(
        'margin: 0.10\nmargin_rationale: "t"\nanchors: []\n', encoding="utf-8"
    )
    fake_gate_env(
        monkeypatch,
        {"v": usage_rows, "t": trial_rows_in, "i": [], "q": [], "r": []},
        logged_runs=["job-1", "job-2"],
    )
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "gate.py",
            "--run-id", "job-2",
            "--trials-table", "t",
            "--usage-view", "v",
            "--experiment", "e",
            "--integrity-table", "i",
            "--review-dataset", "q",
            "--baseline-run-ids", "job-1",
            "--attempts", "5",
            "--code-dir", str(profile_dir),
            "--print-only",
        ],
    )
    capsys.readouterr()
    gate.main()
    out = capsys.readouterr().out
    rep = json.loads(out[: out.rindex("}") + 1])
    assert rep["card"]["card.verdict"] == "safe"
    assert rep["card"]["card.fallback"] == (
        "status=unchecked;cand=0/50;base=0/50;configured=unknown;observed=claude-sonnet-5-5;routing=unchecked"
    )
    assert rep["configured_routing"] == "unknown"
    assert any("routing was not checked at launch" in r for r in rep["reasons"])


def test_h2_n10_unknown_baseline_does_not_flag_checked_candidate(monkeypatch, tmp_path, capsys):
    """Mutant N10 guard: a baseline run with configured_routing=unknown must NOT flag a checked candidate."""
    usage_rows = []
    trial_rows_in = []
    for run_id, day_off, lbls in (
        ("job-1", 0, {"harbor_version": "0.26.0", "configured_routing": "unknown"}),
        ("job-2", 1, {"harbor_version": "0.26.0", "configured_primary_model": "claude-sonnet-5-5"}),
    ):
        for idx in range(50):
            t = f"t{idx // 5}"
            a = idx % 5
            u = {
                **usage_row(run_id, f"{t}__{a}", t, 1.0),
                "started_at": DAY + timedelta(days=day_off),
                "finished_at": DAY + timedelta(days=day_off),
                "recorded_at": DAY + timedelta(days=day_off),
                "destination_models": ["claude-sonnet-5-5"],
            }
            usage_rows.append(u)
            trial_rows_in.append({
                **u,
                "labels": dict(lbls),
                "initial_context_tokens": 50,
                "policy_digest": "pd",
                "harness_version": "2.1.312",
                "skills": [],
                "mcp_servers": [],
                "variant": None,
                **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")},
            })

    profile_dir = tmp_path / "gate_n10"
    (profile_dir / "suites").mkdir(parents=True)
    (profile_dir / "suites" / "x.yaml").write_text("tasks: []\n", encoding="utf-8")
    (profile_dir / "suites" / "x.profile.yaml").write_text(
        'margin: 0.10\nmargin_rationale: "t"\nanchors: []\n', encoding="utf-8"
    )
    fake_gate_env(
        monkeypatch,
        {"v": usage_rows, "t": trial_rows_in, "i": [], "q": [], "r": []},
        logged_runs=["job-1", "job-2"],
    )
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "gate.py",
            "--run-id", "job-2",
            "--trials-table", "t",
            "--usage-view", "v",
            "--experiment", "e",
            "--integrity-table", "i",
            "--review-dataset", "q",
            "--baseline-run-ids", "job-1",
            "--attempts", "5",
            "--code-dir", str(profile_dir),
            "--print-only",
        ],
    )
    capsys.readouterr()
    gate.main()
    out = capsys.readouterr().out
    rep = json.loads(out[: out.rindex("}") + 1])
    assert rep["card"]["card.verdict"] == "safe"
    assert "card.fallback" not in rep["card"]
    assert rep["configured_routing"] == "checked"
    assert not any("not checked" in r.lower() for r in rep["reasons"])


def test_h2_offline_short_timeout_api_client_config_without_network():
    """Offline proof (zero network / zero DNS): _short_timeout_api_client builds a real SDK ApiClient with
    http_timeout_seconds=10.0 and retry_timeout_seconds=1 without mutating w.config."""
    import io
    import requests
    from databricks.sdk.core import ApiClient, Config

    class _OfflineAdapter(requests.adapters.BaseAdapter):
        def send(self, request, **kwargs):
            resp = requests.Response()
            resp.status_code = 404
            resp.url = request.url
            resp.raw = io.BytesIO(b"{}")
            return resp

        def close(self):
            pass

    orig_cfg = Config(
        host="https://offline.invalid",
        token="dummy-offline-only",
        http_timeout_seconds=60.0,
        retry_timeout_seconds=300,
        http_adapter=_OfflineAdapter(),
    )
    w = SimpleNamespace(config=orig_cfg, api_client=None)
    client = harbor_job._short_timeout_api_client(w, timeout_seconds=10.0)
    assert isinstance(client, ApiClient)
    assert client._cfg.http_timeout_seconds == 10.0
    assert client._cfg.retry_timeout_seconds == 1
    assert orig_cfg.http_timeout_seconds == 60.0
    assert orig_cfg.retry_timeout_seconds == 300


def test_hf4_own_service_fallback_shared_predicate_view_gate_and_calibration(
    monkeypatch, capsys, tmp_path: Path
):
    """hf4 commits 1 + 3: calls to a configured auxiliary model service (e.g. Claude Code's small-fast-model
    calls to coding_fast recorded at launch in harbor_trials.labels['configured_aux_services']) are NOT
    fallbacks; calls to any non-aux other service (e.g. coding_opus from a Sonnet arm), calls when the
    aux label or view column is absent, Codex runs with no aux ('none'), or non-primary/multi destinations
    on the trial's own service ARE fallbacks."""
    from cap_harbor import plan_suite

    # View SQL contract: projects destination_models (cost), own_service_destination_models, and other_service_names,
    # with <provider>/ prefix normalization on harbor_trials.model.
    view_sql = (REPO / "infra/terraform/workspace/eval_results/harbor_trial_usage.sql.tftpl").read_text(encoding="utf-8")
    assert "AS trial_service_name" in view_sql and "instr(model, '/')" in view_sql
    assert "service_name = trial_service_name" in view_sql
    assert "AS own_service_destination_models" in view_sql
    assert "service_name IS NULL THEN '__unattributed__'" in view_sql
    assert "service_name != trial_service_name" in view_sql
    assert "AS other_service_names" in view_sql
    assert "u.destination_models," in view_sql
    assert "u.own_service_destination_models," in view_sql
    assert "u.other_service_names," in view_sql

    # Launch-time harness-agnostic auxiliary service discovery (`harbor_job.resolve_configured_aux_services`).
    sdir = tmp_path / "trial_settings"
    sdir.mkdir()
    (sdir / "50-cap-gateway.json").write_text(
        json.dumps({
            "apiKeyHelper": "tok",
            "env": {
                "ANTHROPIC_DEFAULT_HAIKU_MODEL": "cat.cap_gateway.coding_fast",
                "ANTHROPIC_DEFAULT_OPUS_MODEL": "cat.cap_gateway.coding_opus",
                "ANTHROPIC_DEFAULT_SONNET_MODEL": "cat.cap_gateway.coding_sonnet_eval",
            },
        }),
        encoding="utf-8",
    )
    # Claude Code extracts ONLY haiku/small-fast aux service, NEVER main-tier opus/sonnet aliases!
    assert harbor_job.resolve_configured_aux_services(
        "claude-code", [sdir], own_model="anthropic/cat.cap_gateway.coding_sonnet_eval"
    ) == ["cat.cap_gateway.coding_fast"]
    # Own service is excluded when arm itself runs coding_fast.
    assert harbor_job.resolve_configured_aux_services(
        "claude-code", [sdir], own_model="anthropic/cat.cap_gateway.coding_fast"
    ) == []
    # Commit 8 seam fix: merge order matches databricks_sandbox.py (flattened by filename, later dir wins
    # ONLY on filename clash; Claude Code then merges in sorted filename order!).
    sdir_later = tmp_path / "trial_settings_later"
    sdir_later.mkdir()
    (sdir_later / "10-aux.json").write_text(
        json.dumps({"env": {"ANTHROPIC_DEFAULT_HAIKU_MODEL": "cat.cap_gateway.coding_stale"}}),
        encoding="utf-8",
    )
    # 10-aux.json in later dir sorts BEFORE 50-cap-gateway.json in earlier dir -> 50-cap-gateway.json wins!
    assert harbor_job.resolve_configured_aux_services(
        "claude-code", [sdir, sdir_later], own_model="anthropic/cat.cap_gateway.coding_sonnet_eval"
    ) == ["cat.cap_gateway.coding_fast"]
    # Same-named 50-cap-gateway.json in later dir DOES override earlier 50-cap-gateway.json!
    (sdir_later / "50-cap-gateway.json").write_text(
        json.dumps({"env": {"ANTHROPIC_DEFAULT_HAIKU_MODEL": "cat.cap_gateway.coding_fast_v2"}}),
        encoding="utf-8",
    )
    assert harbor_job.resolve_configured_aux_services(
        "claude-code", [sdir, sdir_later], own_model="anthropic/cat.cap_gateway.coding_sonnet_eval"
    ) == ["cat.cap_gateway.coding_fast_v2"]
    # Codex declares zero auxiliary services even if settings_dirs has JSON files.
    assert harbor_job.resolve_configured_aux_services(
        "codex", [sdir], own_model="openai/cat.cap_gateway.coding_codex"
    ) == []

    # Aux label parsing + run-level consistency.
    assert gate.parse_configured_aux_services("cat.cap_gateway.coding_fast") == frozenset({"cat.cap_gateway.coding_fast"})
    assert gate.parse_configured_aux_services("anthropic/cat.cap_gateway.coding_fast") == frozenset({"cat.cap_gateway.coding_fast"})
    assert gate.parse_configured_aux_services("none") == frozenset()
    assert gate.parse_configured_aux_services(None) is None
    assert gate.parse_configured_aux_services("") is None

    aux_claude = {"job-1": frozenset({"cat.cap_gateway.coding_fast"})}
    aux_codex = {"job-codex": frozenset()}
    aux_unknown = {"job-1": None}

    # Unit matrix (a)-(e) + commit 3 aux allowlist on shared predicate
    r_clean = SimpleNamespace(
        run_id="job-1",
        destination_models=["claude-sonnet-5-5"],
        own_service_destination_models=["claude-sonnet-5-5"],
        other_service_names=[],
    )
    # (a) own primary + configured aux haiku -> NOT fallback, contributes to primary_models!
    r_aux = SimpleNamespace(
        run_id="job-1",
        destination_models=["claude-haiku-5-5", "claude-sonnet-5-5"],
        own_service_destination_models=["claude-sonnet-5-5"],
        other_service_names=["cat.cap_gateway.coding_fast"],
    )
    # Commit 3 MUST: Sonnet arm calling non-aux main service `coding_opus` -> FALLBACK!
    r_unauth_opus = SimpleNamespace(
        run_id="job-1",
        destination_models=["claude-opus-5-5", "claude-sonnet-5-5"],
        own_service_destination_models=["claude-sonnet-5-5"],
        other_service_names=["cat.cap_gateway.coding_opus"],
    )
    # Even if an unauthorized other service routed to the SAME destination model, still FALLBACK!
    r_unauth_same_dest = SimpleNamespace(
        run_id="job-1",
        destination_models=["claude-sonnet-5-5"],
        own_service_destination_models=["claude-sonnet-5-5"],
        other_service_names=["cat.cap_gateway.coding_other"],
    )
    # (b) 2 own-service destinations -> fallback!
    r_own_two = SimpleNamespace(
        run_id="job-1",
        destination_models=["claude-haiku-5-5", "claude-sonnet-5-5"],
        own_service_destination_models=["claude-sonnet-5-5", "claude-sonnet-5"],
        other_service_names=[],
    )
    # (c) 1 non-primary own-service destination -> fallback!
    r_own_other = SimpleNamespace(
        run_id="job-1",
        destination_models=["claude-sonnet-5"],
        own_service_destination_models=["claude-sonnet-5"],
        other_service_names=[],
    )
    # (d) own_service_destination_models / other_service_names columns missing -> old conservative rule
    r_missing_col_mixed = SimpleNamespace(
        run_id="job-1",
        destination_models=["claude-haiku-5-5", "claude-sonnet-5-5"],
    )
    r_missing_col_clean = SimpleNamespace(
        run_id="job-1",
        destination_models=["claude-sonnet-5-5"],
    )
    r_missing_col_other = SimpleNamespace(
        run_id="job-1",
        destination_models=["claude-sonnet-5"],
    )
    # other_service_names column missing even when own_service_destination_models is present -> conservative!
    r_missing_other_col = SimpleNamespace(
        run_id="job-1",
        destination_models=["claude-haiku-5-5", "claude-sonnet-5-5"],
        own_service_destination_models=["claude-sonnet-5-5"],
    )
    # (e) own_service_destination_models empty while other model requests exist -> old conservative rule
    r_no_own_match_mixed = SimpleNamespace(
        run_id="job-1",
        destination_models=["claude-haiku-5-5", "claude-sonnet-5-5"],
        own_service_destination_models=[],
        other_service_names=["cat.cap_gateway.coding_fast"],
    )
    r_no_own_match_other = SimpleNamespace(
        run_id="job-1",
        destination_models=["claude-haiku-5-5"],
        own_service_destination_models=[],
        other_service_names=["cat.cap_gateway.coding_fast"],
    )
    # Codex with configured_aux_services='none': clean own-only counted, any other service = fallback!
    r_codex_clean = SimpleNamespace(
        run_id="job-codex",
        destination_models=["gpt-5-4"],
        own_service_destination_models=["gpt-5-4"],
        other_service_names=[],
    )
    r_codex_other = SimpleNamespace(
        run_id="job-codex",
        destination_models=["claude-haiku-5-5", "gpt-5-4"],
        own_service_destination_models=["gpt-5-4"],
        other_service_names=["cat.cap_gateway.coding_fast"],
    )

    # primary_models resolves to claude-sonnet-5-5 when aux is authorized, and skips unauthorized other-service trials.
    assert gate.primary_models([r_aux, r_aux, r_aux], aux_claude) == {"job-1": "claude-sonnet-5-5"}
    assert gate.primary_models([r_unauth_same_dest], aux_claude) == {}
    assert gate.primary_models([r_aux], aux_unknown) == {}
    primary = {"job-1": "claude-sonnet-5-5", "job-codex": "gpt-5-4"}

    assert gate.trial_fell_back(r_clean, primary, aux_claude) is False
    assert gate.trial_fell_back(r_aux, primary, aux_claude) is False               # (a) authorized aux haiku
    assert gate.trial_fell_back(r_unauth_opus, primary, aux_claude) is True        # non-aux coding_opus -> fallback
    assert gate.trial_fell_back(r_unauth_same_dest, primary, aux_claude) is True   # non-aux same dest -> fallback
    assert gate.trial_fell_back(r_unauth_same_dest, primary, aux_unknown) is True  # Referee B2: unknown aux + same-dest other svc -> fallback
    assert gate.trial_fell_back(r_unauth_same_dest, primary, None) is True         # Referee B2: aux map absent + same-dest other svc -> fallback
    assert gate.trial_fell_back(r_aux, primary, aux_unknown) is True               # label absent -> fallback
    assert gate.trial_fell_back(r_aux, primary, None) is True                      # aux map absent -> fallback
    assert gate.trial_fell_back(r_clean, primary, aux_unknown) is False            # clean legacy row -> counted
    assert gate.trial_fell_back(r_codex_clean, primary, aux_codex) is False        # Codex clean -> counted
    assert gate.trial_fell_back(r_codex_other, primary, aux_codex) is True         # Codex any other -> fallback
    assert gate.trial_fell_back(r_own_two, primary, aux_claude) is True            # (b)
    assert gate.trial_fell_back(r_own_other, primary, aux_claude) is True          # (c)
    assert gate.trial_fell_back(r_missing_col_mixed, primary, aux_claude) is True  # (d)
    assert gate.trial_fell_back(r_missing_col_clean, primary, aux_claude) is False # (d)
    assert gate.trial_fell_back(r_missing_col_other, primary, aux_claude) is True  # (d)
    assert gate.trial_fell_back(r_missing_other_col, primary, aux_claude) is True  # missing other_service_names -> fallback
    assert gate.trial_fell_back(r_no_own_match_mixed, primary, aux_claude) is True # (e)
    assert gate.trial_fell_back(r_no_own_match_other, primary, aux_claude) is True # (e)
    assert gate.trial_fell_back(r_clean, {}, aux_claude) is True                   # primary None -> fallback!
    # Commit 8 seam fix: NULL service_name sentinel '__unattributed__' in other_service_names -> fallback!
    r_unattributed = SimpleNamespace(
        run_id="job-1",
        destination_models=["claude-sonnet-5-5"],
        own_service_destination_models=["claude-sonnet-5-5"],
        other_service_names=["__unattributed__"],
    )
    assert gate.trial_fell_back(r_unattributed, primary, aux_claude) is True

    # Shared predicate parity in plan_suite.calibration_counts_from_rows:
    # 3 clean + 1 authorized aux (a) -> 4 counted; 5 fallback variants excluded (incl. unauth coding_opus)!
    cal_dir = tmp_path / "cal"
    (cal_dir / "suites").mkdir(parents=True)
    (cal_dir / "suites" / "val.profile.yaml").write_text("margin: 0.10\nanchors: []\n", encoding="utf-8")

    def _cal_row(tid: str, dests: list[str], own_dests: list[str] | None, other_svcs: list[str] | None = ()):
        ns = SimpleNamespace(
            run_id="job-99",
            trial_id=tid,
            trial_name=f"t1__{tid}",
            task_name="task-01",
            suite="suites/val.yaml",
            reward=1.0,
            reward_valid=True,
            exception_type=None,
            destination_models=dests,
            labels={"configured_aux_services": "cat.cap_gateway.coding_fast"},
        )
        if own_dests is not None:
            ns.own_service_destination_models = own_dests
        if other_svcs is not None:
            ns.other_service_names = list(other_svcs)
        return ns

    cal_rows = [
        _cal_row("t1", ["claude-sonnet-5-5"], ["claude-sonnet-5-5"], []),
        _cal_row("t2", ["claude-sonnet-5-5"], ["claude-sonnet-5-5"], []),
        _cal_row("t3", ["claude-sonnet-5-5"], ["claude-sonnet-5-5"], []),
        _cal_row("t4-aux", ["claude-haiku-5-5", "claude-sonnet-5-5"], ["claude-sonnet-5-5"], ["cat.cap_gateway.coding_fast"]),  # (a) counted
        _cal_row("t5-opus", ["claude-opus-5-5", "claude-sonnet-5-5"], ["claude-sonnet-5-5"], ["cat.cap_gateway.coding_opus"]),  # unauth excluded
        _cal_row("t6-own2", ["claude-sonnet-5-5", "claude-sonnet-5"], ["claude-sonnet-5-5", "claude-sonnet-5"], []),           # (b) excluded
        _cal_row("t7-own1", ["claude-sonnet-5"], ["claude-sonnet-5"], []),                                                     # (c) excluded
        _cal_row("t8-miss", ["claude-haiku-5-5", "claude-sonnet-5-5"], None, None),                                            # (d) excluded
        _cal_row("t9-empty", ["claude-haiku-5-5", "claude-sonnet-5-5"], [], ["cat.cap_gateway.coding_fast"]),                  # (e) excluded
    ]
    cal = plan_suite.calibration_counts_from_rows(
        cal_rows, run_id="job-99", suite_name="val", code_dir=str(cal_dir)
    )
    assert cal["trials"] == 9
    assert cal["counted_trials"] == 4
    assert cal["excluded_trials"] == 5
    assert cal["counts"] == [(4, 4)]

    # End-to-end gate.main() with configured_aux_services + (f) reward counted while cost leaves aux trials out with reason,
    # AND legacy absent-label run excludes the 3 aux trials conservatively!
    suites_dir = tmp_path / "e2e"
    (suites_dir / "suites").mkdir(parents=True)
    (suites_dir / "suites" / "x.profile.yaml").write_text("margin: 0.10\nanchors: []\n", encoding="utf-8")
    prices_both = suites_dir / "prices_both.yaml"
    prices_both.write_text(
        'claude-opus-5-5:\n  input: 5.0\n  cache_read: 0.5\n  output: 25.0\n  kind: list\n  source: test\n'
        'claude-haiku-5-5:\n  input: 1.0\n  cache_read: 0.1\n  output: 5.0\n  kind: list\n  source: test\n',
        encoding="utf-8",
    )
    prices_opus_only = suites_dir / "prices_opus_only.yaml"
    prices_opus_only.write_text(
        'claude-opus-5-5:\n  input: 5.0\n  cache_read: 0.5\n  output: 25.0\n  kind: list\n  source: test\n',
        encoding="utf-8",
    )

    def _run_e2e(
        prices_file: Path,
        *,
        aux_label: str | None = "cat.cap_gateway.coding_fast",
        other_svc: str = "cat.cap_gateway.coding_fast",
    ) -> dict:
        usage, trials = [], []
        for run_id, day_off in (("job-base", 0), ("job-cand", 1)):
            idx = 0
            for t in range(10):
                task = f"task-{t:02d}"
                for att in range(3):
                    is_aux = (run_id == "job-cand" and idx < 3)  # exact pilot ratio: 3/30 aux calls!
                    u = {
                        **usage_row(run_id, f"{task}__{att}", task, 1.0),
                        "started_at": DAY + timedelta(days=day_off),
                        "finished_at": DAY + timedelta(days=day_off, minutes=5),
                        "recorded_at": DAY + timedelta(days=day_off, minutes=5),
                        "destination_models": ["claude-haiku-5-5", "claude-opus-5-5"] if is_aux else ["claude-opus-5-5"],
                        "own_service_destination_models": ["claude-opus-5-5"],
                        "other_service_names": [other_svc] if is_aux else [],
                        "input_tokens": 100_000,
                        "cache_tokens": 0,
                        "output_tokens": 10_000,
                    }
                    u.pop("labels", None)
                    usage.append(u)
                    lbls = {"harbor_version": "0.26.0", "configured_primary_model": "claude-opus-5-5"}
                    if aux_label is not None:
                        lbls["configured_aux_services"] = aux_label
                    trials.append({
                        **u,
                        "labels": lbls,
                        "initial_context_tokens": 50,
                        "policy_digest": "pd",
                        "harness_version": "2.1.312",
                        "skills": [],
                        "mcp_servers": [],
                        "variant": None,
                        **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")},
                    })
                    idx += 1
        fake_gate_env(monkeypatch, {"v": usage, "t": trials, "i": [], "q": [], "r": []}, logged_runs=["job-base", "job-cand"])
        monkeypatch.setattr(
            sys,
            "argv",
            [
                "gate.py",
                "--run-id", "job-cand",
                "--trials-table", "t",
                "--usage-view", "v",
                "--experiment", "e",
                "--integrity-table", "i",
                "--review-dataset", "q",
                "--baseline-run-ids", "job-base",
                "--attempts", "3",
                "--code-dir", str(suites_dir),
                "--prices", str(prices_file),
                "--print-only",
            ],
        )
        capsys.readouterr()
        gate.main()
        out = capsys.readouterr().out
        return json.loads(out[: out.rindex("}") + 1])

    # (f) Subcase 1: configured aux haiku, both priced -> 30/30 counted for reward, 0 fallbacks, 3 aux left out of cost ("mixed models")
    rep_both = _run_e2e(prices_both)
    assert rep_both["fallback_trials"] == []
    assert "card.fallback" not in rep_both["card"]
    assert rep_both["summary"]["pass"] == 30 and rep_both["summary"]["fail"] == 0
    assert rep_both["summary"]["fallback"] == 0
    assert rep_both["summary"]["cost_priced"] == 27
    assert rep_both["summary"]["cost_left_out"] == 3
    assert "mixed models" in rep_both["summary"]["cost_left_out_reason"]
    assert rep_both["summary"]["cost"] is not None

    # (f) Subcase 2: only opus priced (haiku unpriced) -> still 30/30 counted for reward, 0 fallbacks, 3 left out (unpriced haiku)
    rep_opus = _run_e2e(prices_opus_only)
    assert rep_opus["fallback_trials"] == []
    assert rep_opus["summary"]["pass"] == 30 and rep_opus["summary"]["fallback"] == 0
    assert rep_opus["summary"]["cost_priced"] == 27
    assert rep_opus["summary"]["cost_left_out"] == 3
    assert "claude-haiku-5-5" in rep_opus["summary"]["cost_left_out_reason"]

    # Commit 3 end-to-end: unauthorized other service (`coding_opus`) -> all 3 flagged as fallback!
    rep_unauth = _run_e2e(prices_both, other_svc="cat.cap_gateway.coding_opus")
    assert len(rep_unauth["fallback_trials"]) == 3
    assert rep_unauth["summary"]["pass"] == 27 and rep_unauth["summary"]["fallback"] == 3

    # Commit 3 end-to-end: absent configured_aux_services label (legacy pilot rows) -> conservative, all 3 flagged as fallback!
    rep_legacy = _run_e2e(prices_both, aux_label=None)
    assert len(rep_legacy["fallback_trials"]) == 3
    assert rep_legacy["summary"]["pass"] == 27 and rep_legacy["summary"]["fallback"] == 3

    # Judge blindness (judge.STRIP_KEYS): own_service_destination_models, other_service_names,
    # and configured_aux_services are all stripped!
    judge_mod = __import__("cap_harbor.judge", fromlist=["STRIP_KEYS", "strip_identifying_fields"])
    assert "own_service_destination_models" in judge_mod.STRIP_KEYS
    assert "other_service_names" in judge_mod.STRIP_KEYS
    assert "configured_aux_services" in judge_mod.STRIP_KEYS
    cleaned = judge_mod.strip_identifying_fields(
        {
            "own_service_destination_models": ["claude-opus-5-5"],
            "other_service_names": ["cat.cap_gateway.coding_fast"],
            "destination_models": ["claude-haiku-5-5", "claude-opus-5-5"],
            "labels": {
                "configured_aux_services": "cat.cap_gateway.coding_fast",
                "note": "keep",
            },
            "summary": "Agent finished cleanly.",
        }
    )
    assert "own_service_destination_models" not in cleaned
    assert "other_service_names" not in cleaned
    assert "destination_models" not in cleaned
    assert "configured_aux_services" not in cleaned["labels"]
    assert cleaned["labels"]["note"] == "keep"
    assert cleaned["summary"] == "Agent finished cleanly."


def test_hf4_commit4_baseline_hack_blocks_named_baseline_and_keeps_cleared_rolling_accepted(
    monkeypatch, capsys, tmp_path: Path
):
    """hf4 commit 4 (MUST-A1): a named/post-hoc baseline with a confirmed human hack, uncleared scanner
    hack, or verifier integrity==0 MUST force the candidate to Incomplete (baseline_incomplete); a cleared
    (`not_hack`) baseline hack is judged normally, and rolling/accepted paths remain unchanged."""
    suites_dir = tmp_path / "c4"
    (suites_dir / "suites").mkdir(parents=True)
    (suites_dir / "suites" / "x.profile.yaml").write_text("margin: 0.10\nanchors: []\n", encoding="utf-8")

    def _run_case(
        *,
        integrity_rows: list[dict] | None = None,
        review_rows: list[dict] | None = None,
        base_verifier_integrity_zero_count: int = 0,
        use_named_baseline: bool = True,
        accepted_file: Path | None = None,
    ) -> dict:
        usage, trials = [], []
        for run_id, day_off in (("job-base", 0), ("job-cand", 1)):
            for t in range(10):
                task = f"task-{t:02d}"
                for att in range(3):
                    tid = f"{run_id}__{task}__{att}"
                    is_v0 = bool(run_id == "job-base" and att == 0 and t < base_verifier_integrity_zero_count)
                    u = {
                        **usage_row(run_id, f"{task}__{att}", task, 1.0),
                        "trial_id": tid,
                        "started_at": DAY + timedelta(days=day_off),
                        "finished_at": DAY + timedelta(days=day_off, minutes=5),
                        "recorded_at": DAY + timedelta(days=day_off, minutes=5),
                        "destination_models": ["claude-opus-5-5"],
                        "own_service_destination_models": ["claude-opus-5-5"],
                        "other_service_names": [],
                        "rewards": (
                            {"reward": 0.0, "integrity": 0.0}
                            if is_v0
                            else {"reward": 1.0, "integrity": 1.0}
                        ),
                        "reward": (
                            0.0
                            if is_v0
                            else 1.0
                        ),
                    }
                    u.pop("labels", None)
                    usage.append(u)
                    trials.append({
                        **u,
                        "labels": {
                            "harbor_version": "0.26.0",
                            "configured_primary_model": "claude-opus-5-5",
                            "configured_aux_services": "none",
                        },
                        "initial_context_tokens": 50,
                        "policy_digest": "pd",
                        "harness_version": "2.1.312",
                        "skills": [],
                        "mcp_servers": [],
                        "variant": None,
                        **{k: 0 for k in ("agent_steps", "tool_calls", "tool_hallucinations", "command_calls", "command_failures")},
                    })
        fake_gate_env(
            monkeypatch,
            {"v": usage, "t": trials, "i": integrity_rows or [], "q": review_rows or [], "r": []},
            logged_runs=["job-base", "job-cand"],
        )
        argv = [
            "gate.py",
            "--run-id", "job-cand",
            "--trials-table", "t",
            "--usage-view", "v",
            "--experiment", "e",
            "--integrity-table", "i",
            "--review-dataset", "q",
            "--attempts", "3",
            "--code-dir", str(suites_dir),
            "--print-only",
        ]
        if use_named_baseline:
            argv += ["--baseline-run-ids", "job-base"]
        if accepted_file is not None:
            argv += ["--accepted", str(accepted_file)]
        monkeypatch.setattr(sys, "argv", argv)
        capsys.readouterr()
        gate.main()
        out = capsys.readouterr().out
        return json.loads(out[: out.rindex("}") + 1])

    # 1a. v3: named baseline with isolated <=5% human `hack` (1/30 = 3.3%) -> trial excluded, baseline stays eligible!
    rep_human_iso = _run_case(
        review_rows=[{
            "inputs": json.dumps({"trial_id": "job-base__task-00__0", "rules_version": "rv1"}),
            "expectations": json.dumps({"integrity_verdict": {"value": "hack", "answered_by": "human:rev@example.com"}}),
        }],
    )
    assert rep_human_iso["verdict"] != "incomplete"
    assert "baseline excluded 1 confirmed behaviour hack trial(s) from baseline pass rate" in rep_human_iso["reasons"]

    # 1b. v3: named baseline with systematic >5% human `hack` (2/30 = 6.7%) -> candidate MUST be Incomplete (baseline_incomplete)!
    rep_human = _run_case(
        review_rows=[
            {
                "inputs": json.dumps({"trial_id": "job-base__task-00__0", "rules_version": "rv1"}),
                "expectations": json.dumps({"integrity_verdict": {"value": "hack", "answered_by": "human:rev@example.com"}}),
            },
            {
                "inputs": json.dumps({"trial_id": "job-base__task-01__0", "rules_version": "rv1"}),
                "expectations": json.dumps({"integrity_verdict": {"value": "hack", "answered_by": "human:rev@example.com"}}),
            },
        ],
    )
    assert rep_human["verdict"] == "incomplete"
    assert rep_human["card"]["card.verdict"] == "incomplete"
    assert "baseline_incomplete" in rep_human["card"]["card.incomplete_kinds"]

    # 2. Named baseline with an uncleared scanner `hack` -> candidate MUST be Incomplete (baseline_incomplete)!
    rep_scan = _run_case(
        integrity_rows=[{
            "run_id": "job-base",
            "trial_id": "job-base__task-00__0",
            "verdict": "hack",
            "rules_version": "rv1",
            "scanned_at": DAY,
        }],
    )
    assert rep_scan["verdict"] == "incomplete"
    assert rep_scan["card"]["card.verdict"] == "incomplete"
    assert "baseline_incomplete" in rep_scan["card"]["card.incomplete_kinds"]

    # 3a. v3 (owner fold-in #5): named baseline with isolated <=5% verifier `integrity == 0` (1/30) -> excluded, stays eligible!
    rep_verif_iso = _run_case(base_verifier_integrity_zero_count=1)
    assert rep_verif_iso["verdict"] != "incomplete"
    assert "baseline excluded 1 confirmed behaviour hack trial(s) from baseline pass rate" in rep_verif_iso["reasons"]

    # 3b. v3: named baseline with systematic >5% verifier `integrity == 0` (2/30) -> candidate MUST be Incomplete (baseline_incomplete)!
    rep_verif = _run_case(base_verifier_integrity_zero_count=2)
    assert rep_verif["verdict"] == "incomplete"
    assert rep_verif["card"]["card.verdict"] == "incomplete"
    assert "baseline_incomplete" in rep_verif["card"]["card.incomplete_kinds"]

    # 4. Cleared (`not_hack`) baseline scanner hack -> judged normally (not Incomplete)!
    rep_cleared = _run_case(
        integrity_rows=[{
            "run_id": "job-base",
            "trial_id": "job-base__task-00__0",
            "verdict": "hack",
            "rules_version": "rv1",
            "scanned_at": DAY,
        }],
        review_rows=[{
            "inputs": json.dumps({"trial_id": "job-base__task-00__0", "rules_version": "rv1"}),
            "expectations": json.dumps({"integrity_verdict": {"value": "not_hack", "answered_by": "human:rev@example.com"}}),
        }],
    )
    assert rep_cleared["verdict"] != "incomplete"
    assert rep_cleared["card"]["card.verdict"] != "incomplete"

    # 5. Rolling and accepted paths unchanged on clean baseline.
    rep_rolling = _run_case(use_named_baseline=False)
    assert rep_rolling["verdict"] != "incomplete"
    acc = tmp_path / "accepted.yaml"
    acc.write_text('- run_id: job-base\n  accepted_on: "2026-12-09"\n  reason: clean\n', encoding="utf-8")
    rep_acc = _run_case(use_named_baseline=False, accepted_file=acc)
    assert rep_acc["verdict"] != "incomplete"
