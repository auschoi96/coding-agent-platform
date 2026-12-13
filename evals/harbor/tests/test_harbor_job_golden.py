"""The single-run path of harbor_job.main, pinned: the Harbor argv, the env it adds and the files it writes before Harbor starts.

M16 PR-I runs several arms per Job run; with no arms a run must stay exactly what it was. fixtures/harbor-job-single.json was generated
from main's code before that change (`REGEN_GOLDEN=1 python -m pytest evals/harbor/tests/test_harbor_job_golden.py`). Regenerate it only
from code a review has accepted, and say so in the PR."""

import json
import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

import harbor_job
from conftest import HARBOR_DIR, REPO

FIXTURE = Path(__file__).parent / "fixtures" / "harbor-job-single.json"
REGEN = os.environ.get("REGEN_GOLDEN") == "1"  # read now: run_main clears the environment
DEVELOPER = Path(__file__).parent / "fixtures" / "developer-drop-ins"
MODEL = "anthropic/c.cap_gateway.coding_default"
COMMON = ["--trial-secret", "c.cap_secrets.cap_trial_oauth", "--trial-client-id", "app-trial", "--code-dir", str(HARBOR_DIR),
          "--kit-commit", "0" * 40, "--attempts", "2", "--n-concurrent", "4"]

CASES = {
    "suite-policy-tier": ["--suite", "suites/smoke.yaml", "--model", MODEL, "--developer-settings", str(DEVELOPER),
                          "--policy-tier", "<tier>", "--policy-tier-kwarg", "permission_mode=dontAsk",
                          "--policy-tier-kwarg", "allowed_tools=Bash,Read", "--agent-kwarg", "reasoning_effort=high",
                          "--image-schema", "c.cap_images"],
    "skills-mcp-variant": ["--task", "release-notes/release-notes", "--model", MODEL, "--developer-settings", str(DEVELOPER),
                           "--skills", "release-notes/v2", "--skills-root", str(REPO / "skills"), "--mcp-servers", "c.tools.sql",
                           "--variant", "skill:release-notes@v2", "--agent-kwarg", "allowed_tools=Bash"],
    "no-policy-tier": ["--dataset", "terminal-bench@2.0", "--include", "regex-log", "--include", "extract-elf", "--model", MODEL,
                       "--developer-settings", str(DEVELOPER), "--policy-tier", "<tier>", "--variant", "no-policy-tier"],
}


class FakeWorkspace:
    def __init__(self, *_, **__):
        self.config = SimpleNamespace(host="https://ws.example/", authenticate=lambda: {"Authorization": "Bearer tok-eval"})
        self.secrets_uc = SimpleNamespace(get_secret=lambda name, include_value: SimpleNamespace(effective_value="secret-trial"))
        self.current_user = SimpleNamespace(me=lambda: SimpleNamespace(user_name="app-trial"))


def run_main(monkeypatch, tmp_path: Path, name: str, args: list[str]) -> dict:
    """main() with the workspace and Harbor faked; returns what it would run, normalised so the record doesn't depend on this machine."""
    tier = tmp_path / "tier"
    tier.mkdir()
    (tier / "60-cap-standard.json").write_text('{"permissions": {"defaultMode": "dontAsk"}}\n')
    run_id = f"job-golden-{name}-{os.getpid()}"
    volume = tmp_path / "volume"
    volume.mkdir()
    argv = ["harbor_job.py", *[str(tier) if a == "<tier>" else a for a in args], *COMMON, "--volume", str(volume), "--run-id", run_id]
    calls = []

    def fake_run(cmd, env=None, cwd=None, **_):
        env_copy = dict(env or {})
        sf = Path(env_copy["CAP_TRIAL_CLIENT_SECRET_FILE"])
        assert sf.is_file() and not sf.is_symlink() and sf.read_text() == "secret-trial"
        assert (sf.stat().st_mode & 0o777) == 0o600 and (sf.parent.stat().st_mode & 0o777) == 0o700
        calls.append({"cmd": list(cmd), "env": env_copy, "cwd": cwd, "secret_file": sf})
        return SimpleNamespace(returncode=0)

    # Only HOME and PATH from the caller, so the record doesn't depend on the shell (developer shells export DATABRICKS_* and ANTHROPIC_*).
    for key in [k for k in os.environ if k not in ("HOME", "PATH")]:
        monkeypatch.delenv(key)
    monkeypatch.setattr(sys, "argv", argv)
    monkeypatch.setattr(harbor_job, "WorkspaceClient", FakeWorkspace)
    monkeypatch.setattr(harbor_job, "Config", lambda **k: SimpleNamespace(**k))
    monkeypatch.setattr(subprocess, "run", fake_run)
    local_out = Path("/tmp/harbor-jobs") / run_id
    try:
        assert harbor_job.main() == 0
        written = sorted(str(p.relative_to(local_out)) for p in local_out.rglob("*") if p.is_file())
        contents = {f: (local_out / f).read_text() for f in written if f.startswith("trial-settings/")}
    finally:
        harbor_job.shutil.rmtree(local_out, ignore_errors=True)

    assert len(calls) == 1, "one Harbor process, no resume (nothing was excluded)"
    call = calls[0]
    secret_file = call["secret_file"]
    assert not secret_file.exists() and not secret_file.parent.exists()

    def norm(s: str) -> str:
        # The interpreter first: in CI it lives inside the checkout (<repo>/.venv/bin/python).
        for real, label in ((sys.executable, "<python>"), (str(secret_file), "<secret-file>"), (str(local_out), "<run>"),
                            (run_id, "<run-id>"), (str(tier), "<tier>"), (str(volume), "<volume>"), (str(REPO), "<repo>")):
            s = s.replace(real, label)
        return s

    added = {k: norm(v) for k, v in sorted(call["env"].items()) if k not in ("HOME", "PATH")}
    return {"argv": [norm(a) for a in call["cmd"]], "cwd": norm(call["cwd"]), "env": added, "files": written, "trial_settings": contents}


@pytest.mark.parametrize("name", sorted(CASES))
def test_single_run_is_unchanged(monkeypatch, tmp_path, name):
    got = run_main(monkeypatch, tmp_path, name, CASES[name])
    if REGEN:
        record = json.loads(FIXTURE.read_text()) if FIXTURE.exists() else {}
        record[name] = got
        FIXTURE.write_text(json.dumps(record, indent=1, sort_keys=True) + "\n")
        pytest.skip("fixture regenerated")
    assert got == json.loads(FIXTURE.read_text())[name]
