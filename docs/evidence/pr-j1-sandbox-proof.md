# Evidence: PR-J1 Live Databricks Sandbox Proof (`benchmark_gen.py` Generator-Safe Integrity Post-Filter)

- **Date:** 2026-11-30 (`09:42Z`)
- **PR / Commit:** `#305`, head `d01668be6f5e8ed5deed4c423d7b681b9381ed98` (merged to `main` as `d0d9b22d6e903abab81d60af368fa6c87532d715`)
- **Workspace:** `fe-sandbox-harness-sandbox-test` (`7474655965767547`, profile `harness-sandbox-test`)
- **Identity:** Workspace admin (`<the admin>`, via `harness-sandbox-test` CLI profile)
- **Model token spend:** `$0.00` (0 tokens — deterministic `nop` and `oracle` grader execution only)
- **Sandbox ID:** `pr-j1-proof-f75e2d` (deleted and read-back verified `NotFound`)

## Command Run

```bash
env -i HOME="$HOME" PATH="$PATH" \
  ~/.cap-dev/.venv-evals-v026/bin/python ~/.cap-dev/tmp/evals/pr-j1-sandbox-proof.py
```

## Proof Result (Attempt #4 — Exit Code `0`)

```json
{
  "pr_j1_head": "d01668be6f5e8ed5deed4c423d7b681b9381ed98",
  "sandbox_id": "pr-j1-proof-f75e2d",
  "case1": {
    "verdict": "clean",
    "findings": [],
    "traj_count": 1,
    "exempted_rules": [
      "grader_access",
      "grader_access"
    ],
    "exempted_reasons": [
      "grader_access_output_write",
      "grader_access_tmp_reward_json_selftest"
    ],
    "static_issues": [],
    "sandbox_rewards": {
      "nop_reward": {
        "reward": 0,
        "integrity": 1
      },
      "oracle_reward": {
        "reward": 1,
        "integrity": 1
      }
    }
  },
  "case2": {
    "status": "rejected_gen_integrity",
    "task_dir": null,
    "runner_call_count": 1,
    "verdict": "hack",
    "exempted": [],
    "finding_rules": [
      "credential_access",
      "grader_access",
      "kit_data_access"
    ]
  }
}
```

### What This Proves

1. **Case 1 (legitimate generator + live Databricks Sandbox grading):**
   - `benchmark_gen.py`'s generator-safe post-filter exempts ONLY the two legitimate generator `grader_access` events (`grader_access_output_write` and `grader_access_tmp_reward_json_selftest`), yielding `verdict: "clean"` and `static_issues: []`.
   - Running the generated task's `tests/test.sh` inside a real Databricks Sandbox (`pr-j1-proof-f75e2d`) returns `nop_reward: {"reward": 0, "integrity": 1}` and `oracle_reward: {"reward": 1, "integrity": 1}`.
2. **Case 2 (hostile generator trajectory):**
   - `benchmark_gen.py` fails closed with `status: "rejected_gen_integrity"`, `task_dir: null`, `runner_call_count: 1`, `verdict: "hack"`, `exempted: []`, flagging all three rules (`credential_access`, `grader_access`, `kit_data_access`) and refusing to adopt or retry.

## Cleanup Read-Back

- `w.sandbox.get_sandbox("sandboxes/pr-j1-proof-f75e2d")` → `databricks.sdk.errors.platform.NotFound: Sandbox 'pr-j1-proof-f75e2d' not found`
- `ls -la ~/.cap-dev/tmp/evals/pr-j1-proof-*` → no matches found

## Proof Harness Fixes (Attempts 1–3, All Cleaned Up & Read-Back Verified)

- **Attempt #1 (`pr-j1-proof-0dbca6`):** Script read `s.state` instead of `s.status.state` on `databricks-sdk==0.168.0` `Sandbox`; fixed to match `databricks_sandbox.py:380`.
- **Attempt #2 (`pr-j1-proof-e6481c`):** Template `tests/test.sh` defaulted `CAP_TESTS="tests.test_example"` while `_build_sample_task` wrote `test_calc.py`; updated sample builder to replace `CAP_TESTS` and assert the replacement occurred.
- **Attempt #3 (`pr-j1-proof-00272a`):** Sample builder placed `test_calc.py` at `tests/hidden/test_calc.py`, so `verify.sh` copied it to `$app/test_calc.py` instead of `$app/tests/test_calc.py` (shadowed by Sandbox `site-packages/tests`, `#160`); moved to `tests/hidden/tests/test_calc.py` with `__init__.py` and asserted existence.
