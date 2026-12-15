"""PR-10c's binding plain-YAML check (cap_harbor/plain_yaml.py), where PyYAML reads an overlaid file: harbor_job.py's --suite (and the
suite rule on checkout installs) and gate.py's profile, accepted.yaml and prices.yaml."""

import json
import subprocess
import time
from pathlib import Path

import pytest

import gate
import harbor_job
from cap_harbor import plain_yaml
from conftest import HARBOR_DIR, REPO

CASES = json.loads((Path(__file__).parent / "fixtures/plain-yaml-cases.json").read_text())


@pytest.mark.parametrize("text", CASES["both_refuse"] + CASES["binding_refuses"])
def test_every_shared_refusal_is_refused(text):
    assert plain_yaml.problems(text), text


@pytest.mark.parametrize("text", CASES["both_pass"])
def test_every_shared_plain_document_passes(text):
    assert plain_yaml.problems(text) == []


def test_an_alias_bomb_stops_at_its_first_anchor_within_a_budget():
    """Refused on the parse events, before compose(): nothing is expanded, so a bomb costs what its text costs."""
    bomb = CASES["both_refuse"][-1]
    assert bomb.count("*") > 60
    start = time.monotonic()
    assert plain_yaml.problems(bomb) == ["line 1: an anchor (&a): write the value out"]
    assert time.monotonic() - start < CASES["budget_seconds"]


@pytest.mark.parametrize("text, says", [
    (".inf: x\n", "the key '.inf' unquoted, which PyYAML reads as float"),  # the verifier's LOWs (#247), the scan's bound
    ("k: {true}\n", "the key 'true' unquoted, which PyYAML reads as bool"),
    ("k: .NaN\n", "'.NaN' unquoted"),
    ("o:\n  <<: {x: 1}\n", "line 2: a merge key (<<), quoted or not"),
    ("? [a, b]\n: c\n", "a key that isn't a scalar"),
    ("k: =\n", "'=' unquoted, which PyYAML refuses as a value"),
    ("a: 1\n---\nb: 2\n", "a directive or document marker"),
    ("a: [\n", "isn't YAML"),
    ('"<<": {x: 1}\n', "a merge key (<<), quoted or not"),  # Terraform merges a quoted << over the keys before it (the verifier, #250)
    ("x: " + "[" * 2000 + "]" * 2000 + "\n", "isn't YAML that can be checked (RecursionError)"),
    ('k: "\\U00110000"\n', "isn't YAML"),
    ('a: 1\nword: "می\u200cخواهم"\n', "line 2: character U+200C"),
    ('a: 1\nword: "می\\u200cخواهم"\n', "line 2: character U+200C"),
    ('k: "bidi\\u202eoverride"\n', "line 1: character U+202E"),
    ('k: "tag\\U000e0041char"\n', "line 1: character U+E0041"),
    ('k: "pua\\U000f0000supp"\n', "line 1: character U+F0000"),
])
def test_what_each_refusal_names(text, says):
    assert any(says in p for p in plain_yaml.problems(text)), plain_yaml.problems(text)


def test_the_kits_own_yaml_is_plain():
    paths = [p for p in subprocess.run(["git", "-C", str(REPO), "ls-files"], capture_output=True, text=True, check=True).stdout.split()
             if p.endswith(".yaml") and (p.startswith("config/") or "/envs/" in p or "/suites/" in p)]
    assert len(paths) >= 10
    for path in paths:
        assert plain_yaml.problems((REPO / path).read_text()) == [], path


# ---- the gate's readers ----

@pytest.mark.parametrize("loader, text", [
    (gate.load_accepted, "- {run_id: job-1, accepted_on: 2026-11-20, reason: x}\n"),  # an unquoted date: a date to PyYAML
    (gate.load_accepted, "- &a {run_id: job-1, accepted_on: '2026-11-20', reason: x}\n- *a\n"),
    (gate.load_prices, "m: {input: 0777, cache_read: 0, output: 1, kind: fitted, source: x}\n"),
    (gate.load_profile, "margin: !!float 0.1\n"),
])
def test_the_gates_readers_refuse_yaml_that_isnt_plain(tmp_path, loader, text):
    path = tmp_path / "f.yaml"
    path.write_text(text)
    with pytest.raises(ValueError, match="not plain YAML, which cap-deploy and this gate would read differently"):
        loader(path)


def test_the_gates_readers_still_read_plain_yaml(tmp_path):
    (tmp_path / "accepted.yaml").write_text("- {run_id: job-1, accepted_on: '2026-11-20', reason: x}\n")
    (tmp_path / "prices.yaml").write_text("m: {input: 1.5, cache_read: 0.1, output: 3, kind: fitted, source: x}\n")
    (tmp_path / "p.profile.yaml").write_text("margin: 0.1\n")
    assert gate.load_accepted(tmp_path / "accepted.yaml")[0]["accepted_on"] == "2026-11-20"
    assert gate.load_prices(tmp_path / "prices.yaml")["m"]["input"] == 1.5
    assert gate.load_profile(tmp_path / "p.profile.yaml")["margin"] == 0.1


# ---- harbor_job's --suite ----

@pytest.mark.parametrize("suite", ["suites/calibrated.yaml", "suites/smoke.yaml", "../kit-tests/suites/customer.yaml",
                                   "../kit-tests/suites/components/release-notes.yaml"])
def test_the_release_suites_run(suite):
    assert harbor_job.suite_problem(str(HARBOR_DIR), suite) is None


def own_kit(tmp_path, text="tasks: []\n") -> Path:
    code = tmp_path / "kit" / "evals" / "harbor"
    (code / "envs" / "prod" / "suites").mkdir(parents=True)
    (code / "envs" / "prod" / "suites" / "own.yaml").write_text(text)
    (code / "envs" / "prod" / "prices.yaml").write_text("{}\n")
    return code


def test_an_own_work_suite_runs(tmp_path):
    assert harbor_job.suite_problem(str(own_kit(tmp_path)), "envs/prod/suites/own.yaml") is None


@pytest.mark.parametrize("suite, says", [
    ("https://example.invalid/s.yaml", "with no scheme"),
    ("/etc/s.yaml", "with no scheme"),
    ("suites\\x.yaml", "with no scheme"),
    ("", "with no scheme"),
    ("./envs/prod/suites/own.yaml", "write 'envs/prod/suites/own.yaml'"),
    ("../harbor/envs/prod/suites/own.yaml", "write 'envs/prod/suites/own.yaml'"),
    ("envs/prod/suites/../suites/own.yaml", "write 'envs/prod/suites/own.yaml'"),
    ("envs/prod/prices.yaml", "neither a release suite"),
    ("envs/prod/suites/own.profile.yaml", "neither a release suite"),
    ("../../ops/x.yaml", "neither a release suite"),
    ("envs/prod/suites/missing.yaml", "isn't a file"),
])
def test_a_suite_that_cant_run_is_refused(tmp_path, suite, says):
    why = harbor_job.suite_problem(str(own_kit(tmp_path)), suite)
    assert why and says in why, why


def test_a_suite_behind_a_link_or_not_plain_is_refused(tmp_path):
    code = own_kit(tmp_path / "a")
    (code / "envs" / "prod" / "suites" / "own.yaml").unlink()
    (tmp_path / "elsewhere.yaml").write_text("tasks: []\n")
    (code / "envs" / "prod" / "suites" / "own.yaml").symlink_to(tmp_path / "elsewhere.yaml")
    assert "is a link" in harbor_job.suite_problem(str(code), "envs/prod/suites/own.yaml")
    code = own_kit(tmp_path / "b", text="tasks: [{path: tasks/x}]\nimport_path: &a x\n")
    assert "isn't plain YAML: line 2: an anchor (&a)" in harbor_job.suite_problem(str(code), "envs/prod/suites/own.yaml")
