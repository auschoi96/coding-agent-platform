"""cap-deploy's --change and --change-id on an install whose applied inputs hold a governed model-service overlay
(bundles/core/resources/model_services_<env>.yml) that kit.yaml's extra_model_services and the coding-agent config already name.

main() reads the installed values (checked, before the change is read) after put_inputs(rest=False). That put wrote only config/<env>/'s
four files, so bundle-vars saw a bundles/core/resources/ without the overlay and refused every change: run 484387396279520, S10's plan.
The fix stages the bundles input too (put_inputs returns what it staged) and planned_change takes it out again before the change's
whole tree goes in. These tests read the values with the real Terraform, as cap-deploy does; they need Terraform 1.17 on PATH."""

import hashlib
import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest
import yaml

from test_deploy import CI, HOST, KIT_FOLDER, RECORD_AT, Client, Workspace, deploy_run, real_terraform, record
import test_deploy_change
from test_deploy_change import ENV, Changing, applied, applied_folder, draft, prod_values, steps, volumes  # noqa: F401  (volumes is autouse)

kit_changes = test_deploy_change.kit_changes  # the fixture those helpers expect

OVERLAY = f"bundles/core/resources/model_services_{ENV}.yml"
KIT_YAML_PATH, CONFIG_PATH = f"config/{ENV}/kit.yaml", f"config/{ENV}/coding-agent-config.json"


def service(name: str, model: str) -> str:
    return (f"        {name}:\n"
            "          parent: schemas/${resources.schemas.cap_gateway.id}\n"
            f"          model_service_id: {name}\n"
            "          config:\n"
            "            routing:\n"
            "              destinations:\n"
            f"                - name: {model}\n"
            "                  destination_type: DESTINATION_TYPE_PAY_PER_TOKEN_FOUNDATION_MODEL\n"
            "                  pay_per_token_config:\n"
            f"                    model: models/system.ai.databricks-{model}\n"
            "            rate_limits:\n"
            "              - key: RATE_LIMIT_KEY_USER_DEFAULT\n"
            "                renewal_period: RATE_LIMIT_RENEWAL_PERIOD_MINUTE\n"
            "                requests: ${var.user_requests_per_minute}\n"
            "              - key: RATE_LIMIT_KEY_SERVICE_PRINCIPAL\n"
            "                principal: ${var.probe_application_id}\n"
            "                renewal_period: RATE_LIMIT_RENEWAL_PERIOD_MINUTE\n"
            "                requests: ${var.probe_requests_per_minute}\n")


def overlay(*services: str) -> bytes:
    return ("targets:\n  kit:\n    resources:\n      model_services:\n" + "".join(services)).encode()


OPUS = service("coding_opus", "claude-opus-5-5")
OPUS_EDITED = service("coding_opus", "claude-opus-5")
SECOND = service("coding_sonnet_x", "claude-sonnet-5-5")


def config_naming(*names: str) -> bytes:
    return json.dumps({"enabled_agents": [{"agent": "CODING_AGENT_CLAUDE_CODE", "config": {
        "models": {"model_services": [f"c.cap_gateway.{n}" for n in ("coding_default", *names)]},
        "default_models": {"default_model": f"c.cap_gateway.{(names or ('coding_default',))[-1]}"}}}]}).encode()


needs_terraform = pytest.mark.skipif(not real_terraform(), reason="needs Terraform 1.17 on PATH (ops-tests.yml installs the pinned one)")


class RealModule(Changing):
    """Changing, but the module's own console call (the bundle values) is the real Terraform's, on the folder the run staged; each of
    those reads' view of the overlay is kept (its bytes, or None)."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.overlay_seen = []

    def __call__(self, cmd, env, cwd, stdin=""):
        if cmd[0] == "terraform" and "console" in cmd and "local.problems" in stdin:
            self.calls.append({"cmd": cmd, "env": env, "cwd": Path(cwd), "stdin": stdin})
            seen = Path(cwd) / OVERLAY
            self.overlay_seen.append(seen.read_bytes() if seen.is_file() else None)
            terraform = shutil.which("terraform")
            real_env = {"PATH": f"{Path(terraform).parent}:/usr/bin:/bin", "HOME": env["HOME"], "TF_IN_AUTOMATION": "1", "CHECKPOINT_DISABLE": "1"}
            done = subprocess.run([terraform, *cmd[1:]], cwd=cwd, env=real_env, input=stdin, capture_output=True, text=True)
            return done.returncode, done.stdout, done.stderr
        return super().__call__(cmd, env, cwd, stdin)


def kit_yaml(kit, *extra: str, catalog: str = "c") -> bytes:
    """The repo's own dev kit.yaml (a valid, plain input to the real module), its text edited line by line: this test's workspace
    identities and catalog, and `extra` as terraform.extra_model_services."""
    text = (kit["release"] / "config/dev/kit.yaml").read_text()
    for key, value in (("catalog", catalog), ("workspace_host", HOST), ("kit_folder", KIT_FOLDER), ("ci_client_id", CI)):
        text, n = re.subn(rf"(?m)^{key}: .*$", f"{key}: {json.dumps(value)}", text)
        assert n == 1, key
    text, n = re.subn(r"(?m)^(\s+)extra_model_services: .*$", lambda m: f"{m[1]}extra_model_services: {json.dumps(list(extra))}", text)
    assert n == 1
    return text.encode()


def an_install_with_an_overlay(kit, tmp_path):
    """Applied inputs holding the governed Add: the overlay, a kit.yaml with the service in extra_model_services, a config naming it."""
    config = applied(tmp_path, kit_yaml(kit, "coding_opus").decode())
    (config / "coding-agent-config.json").write_text(config_naming("coding_opus").decode())
    digest, tree = applied_folder(kit, config, {OVERLAY: overlay(OPUS)})
    workspace = Workspace(files={RECORD_AT: record(kit, environment=ENV, status="finished", inputs_digest=digest)})
    return config, digest, tree, workspace


def drafted(kit, name, digest, tree, edits, *, base_release: str | None = None):
    """A change set on the applied tree `tree` (digest), by `edits` (path -> bytes, or None to delete), at the drafts' path."""
    changes, folder = kit["changes"], draft(kit, name)
    new, files = dict(tree), []
    for path, data in edits.items():
        if data is None:
            files.append({"path": path, "op": "delete"})
            new.pop(path)
            continue
        files.append({"path": path, "op": "modify" if path in tree else "add", "mode": "100644", "sha256": hashlib.sha256(data).hexdigest()})
        (folder / "files" / path).parent.mkdir(parents=True, exist_ok=True)
        (folder / "files" / path).write_bytes(data)
        new[path] = ("100644", data)
    body = {"format": 1, "id": name, "env": ENV, "base": {"release": base_release or kit["anchor"], "inputs": digest},
            "tree": {"release": kit["anchor"], "inputs": changes.digest(new)}, "files": files}
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "change.json").write_text(json.dumps(body))
    return folder


def planned(kit, tools, tmp_path, config, workspace, runner, *args):
    (tmp_path / "w").mkdir(exist_ok=True)
    return deploy_run(kit, tools, "--env", ENV, "--config", str(config), *args, runner=runner, client=Client(workspace=workspace),
                      work_root=tmp_path / "w")


def planned_ok(kit, tools, tmp_path, config, workspace, runner, *args):
    try:
        rc, runner, _ = planned(kit, tools, tmp_path, config, workspace, runner, *args)
    except SystemExit as stop:
        pytest.fail(f"refused: {stop}")
    assert rc == 0
    return runner


CLIENT = {f"config/{ENV}/client.json": b"{}\n\n"}


def upgraded_overlay(kit, *services: str) -> bytes:
    """Expected staged bytes after cap-deploy upgrades a 2-entry legacy overlay with the cap-trial SP entry."""
    doc = yaml.safe_load(overlay(*services).decode("utf-8"))
    rendered, _ = kit["deploy"].model_services_overlay.ensure_trial_rate_limit(doc, ENV)
    assert rendered is not None
    return rendered.encode("utf-8")


# ---- the install with an overlay ----

@needs_terraform
def test_a_plain_plan_of_the_install_with_an_overlay_passes(kit_changes, tools, tmp_path):
    """The control: no change, so main puts the whole applied tree (the overlay too, upgraded with cap-trial rate limit)
    before the first checked read of the values. The first read only locates the catalog and kit folder."""
    kit = kit_changes
    config, _, _, workspace = an_install_with_an_overlay(kit, tmp_path)
    runner = planned_ok(kit, tools, tmp_path, config, workspace, RealModule(prod_values(kit["commit"])))
    assert runner.overlay_seen == [None, upgraded_overlay(kit, OPUS)]


@needs_terraform
def test_a_change_plan_of_the_install_with_an_overlay_is_not_refused_before_the_change_is_read(kit_changes, tools, tmp_path, capsys):
    """S10's refusal: 'the coding-agent config names it, but bundles/core doesn't create it for target kit'."""
    kit = kit_changes
    config, digest, tree, workspace = an_install_with_an_overlay(kit, tmp_path)
    folder = drafted(kit, "chg", digest, tree, CLIENT)
    runner = planned_ok(kit, tools, tmp_path, config, workspace, RealModule(prod_values(kit["commit"])), "--change", str(folder))
    # located; installed values (rest=False raw); change's tree (rest=True upgraded with cap-trial rate limit)
    assert runner.overlay_seen == [None, overlay(OPUS), upgraded_overlay(kit, OPUS)]
    [change] = steps(capsys.readouterr().out, "change")
    assert change["id"] == "chg" and not change["problems"]


@needs_terraform
def test_the_jobs_change_id_form_is_the_same(kit_changes, tools, tmp_path, capsys):
    """The Job passes --change-id, which main turns into the drafts' path: the form the notebook's upgrade and the app's plans run."""
    kit = kit_changes
    config, digest, tree, workspace = an_install_with_an_overlay(kit, tmp_path)
    drafted(kit, "chg", digest, tree, CLIENT)
    runner = planned_ok(kit, tools, tmp_path, config, workspace, RealModule(prod_values(kit["commit"])), "--change-id", "chg")
    assert runner.overlay_seen == [None, overlay(OPUS), upgraded_overlay(kit, OPUS)]
    assert [s["id"] for s in steps(capsys.readouterr().out, "change")] == ["chg"]


@needs_terraform
def test_a_change_that_deletes_the_overlay_and_its_entries_plans_without_it(kit_changes, tools, tmp_path):
    """The installed values are read with the overlay; the change's own tree has none, so none is left over from the staging."""
    kit = kit_changes
    config, digest, tree, workspace = an_install_with_an_overlay(kit, tmp_path)
    folder = drafted(kit, "drop", digest, tree, {OVERLAY: None, KIT_YAML_PATH: kit_yaml(kit), CONFIG_PATH: config_naming()})
    runner = planned_ok(kit, tools, tmp_path, config, workspace, RealModule(prod_values(kit["commit"])), "--change", str(folder))
    assert runner.overlay_seen == [None, overlay(OPUS), None]


@needs_terraform
def test_a_change_that_edits_the_overlay_plans_with_the_edit(kit_changes, tools, tmp_path):
    kit = kit_changes
    config, digest, tree, workspace = an_install_with_an_overlay(kit, tmp_path)
    folder = drafted(kit, "edit", digest, tree, {OVERLAY: overlay(OPUS_EDITED)})
    runner = planned_ok(kit, tools, tmp_path, config, workspace, RealModule(prod_values(kit["commit"])), "--change", str(folder))
    assert runner.overlay_seen == [None, overlay(OPUS), upgraded_overlay(kit, OPUS_EDITED)]


@needs_terraform
def test_a_second_add_on_an_install_that_has_an_overlay(kit_changes, tools, tmp_path):
    """The overlay grows: the installed values need the first service alone, the change's tree needs both (kit.yaml and the config
    name the second), so each read must see its own overlay."""
    kit = kit_changes
    config, digest, tree, workspace = an_install_with_an_overlay(kit, tmp_path)
    both = {OVERLAY: overlay(OPUS, SECOND), KIT_YAML_PATH: kit_yaml(kit, "coding_opus", "coding_sonnet_x"),
            CONFIG_PATH: config_naming("coding_opus", "coding_sonnet_x")}
    folder = drafted(kit, "second", digest, tree, both)
    runner = planned_ok(kit, tools, tmp_path, config, workspace, RealModule(prod_values(kit["commit"])), "--change", str(folder))
    assert runner.overlay_seen == [None, overlay(OPUS), upgraded_overlay(kit, OPUS, SECOND)]


@needs_terraform
def test_upgrade_change_migrates_legacy_two_entry_overlay_with_trial_rate_limit_idempotently(kit_changes, tools, tmp_path, capsys):
    """Verifier MUST on next5: a zero-file release upgrade over a legacy 2-entry prod overlay (coding_opus + coding_sonnet_eval)
    injects `${var.trial_requests_per_minute}` for `${var.trial_application_id}` into every coding overlay service without
    requiring a dummy add_model_service, and is idempotent on already-migrated 3-entry overlays."""
    old_release = "1" * 64
    kit = kit_changes
    sonnet_eval = service("coding_sonnet_eval", "claude-sonnet-5-5")
    legacy_two = overlay(OPUS, sonnet_eval)
    config = applied(tmp_path / "inst1", kit_yaml(kit, "coding_opus", "coding_sonnet_eval").decode())
    (config / "coding-agent-config.json").write_text(config_naming("coding_opus", "coding_sonnet_eval").decode())
    digest, tree = applied_folder(kit, config, {OVERLAY: legacy_two})
    workspace = Workspace(files={RECORD_AT: record(kit, environment=ENV, status="finished", release=old_release, inputs_digest=digest)})

    # Zero-file release upgrade change set (exact shape of a release upgrade `up-*` from old_release -> kit["anchor"])
    drafted(kit, "up-next5", digest, tree, {}, base_release=old_release)
    (tmp_path / "run1").mkdir()
    runner = planned_ok(kit, tools, tmp_path / "run1", config, workspace, RealModule(prod_values(kit["commit"])), "--change-id", "up-next5")
    out1 = capsys.readouterr().out
    upgraded_seen = runner.overlay_seen[-1]
    assert upgraded_seen is not None
    parsed = yaml.safe_load(upgraded_seen.decode("utf-8"))
    for svc_name in ("coding_opus", "coding_sonnet_eval"):
        rls = parsed["targets"]["kit"]["resources"]["model_services"][svc_name]["config"]["rate_limits"]
        assert len(rls) == 3
        assert rls[2] == {
            "key": "RATE_LIMIT_KEY_SERVICE_PRINCIPAL",
            "principal": "${var.trial_application_id}",
            "renewal_period": "RATE_LIMIT_RENEWAL_PERIOD_MINUTE",
            "requests": "${var.trial_requests_per_minute}",
        }
    [mig_step] = steps(out1, "overlay_trial_rate_limit")
    assert mig_step["services"] == ["coding_opus", "coding_sonnet_eval"]

    # Idempotency: an install whose overlay already carries the 3rd cap-trial entry produces byte-identical output and zero migration event
    config2 = applied(tmp_path / "inst2", kit_yaml(kit, "coding_opus", "coding_sonnet_eval").decode())
    (config2 / "coding-agent-config.json").write_text(config_naming("coding_opus", "coding_sonnet_eval").decode())
    digest2, tree2 = applied_folder(kit, config2, {OVERLAY: upgraded_seen})
    workspace2 = Workspace(files={RECORD_AT: record(kit, environment=ENV, status="finished", release=old_release, inputs_digest=digest2)})
    drafted(kit, "up-next5-again", digest2, tree2, {}, base_release=old_release)
    (tmp_path / "run2").mkdir()
    runner2 = planned_ok(kit, tools, tmp_path / "run2", config2, workspace2, RealModule(prod_values(kit["commit"])), "--change-id", "up-next5-again")
    out2 = capsys.readouterr().out
    assert runner2.overlay_seen[-1] == upgraded_seen
    assert steps(out2, "overlay_trial_rate_limit") == []


def test_put_inputs_migrated_overlay_matches_inputs_manifest_for_build_wheel(kit_changes, tmp_path):
    """Verifier MUST on 0e635904: when put_inputs(rest=True) migrates a legacy 2-entry overlay (coding_opus +
    coding_sonnet_eval), INPUTS must record the migrated overlay's SHA-256 so build_wheel.input_files() passes
    without aborting on a SHA-256 mismatch, while the caller's tree / stored inputs_digest stays untouched."""
    kit = kit_changes
    release = tmp_path / "kit"
    (release / "config" / ENV).mkdir(parents=True)
    sonnet_eval = service("coding_sonnet_eval", "claude-sonnet-5-5")
    legacy_two = overlay(OPUS, sonnet_eval)
    suite_path = f"evals/harbor/envs/{ENV}/suites/own.yaml"
    suite_bytes = b"tasks: []\n"
    tree = tree_of(kit, **{OVERLAY: legacy_two, suite_path: suite_bytes})
    digest_before = kit["changes"].digest(tree)
    legacy_doc = yaml.safe_load(legacy_two.decode("utf-8"))

    staged = kit["deploy"].put_inputs(release, ENV, tree, "upgrade", rest=True, overlay_doc=legacy_doc)
    assert (release / OVERLAY) in staged

    # Caller's tree and inputs_digest must NOT be mutated
    assert tree[OVERLAY][1] == legacy_two
    assert kit["changes"].digest(tree) == digest_before

    # Staged overlay on disk is migrated to 3 entries
    staged_bytes = (release / OVERLAY).read_bytes()
    assert staged_bytes != legacy_two
    staged_doc = yaml.safe_load(staged_bytes.decode("utf-8"))
    for svc_name in ("coding_opus", "coding_sonnet_eval"):
        assert len(staged_doc["targets"]["kit"]["resources"]["model_services"][svc_name]["config"]["rate_limits"]) == 3

    # End-to-end build_wheel.input_files() check passes (checked_file verifies EVERY listed entry including OVERLAY!)
    build_wheel = kit["deploy"].build_wheel
    wheel_inputs = build_wheel.input_files(release, release.resolve(), build_wheel.ROOTS, set())
    by_path = {p: data for p, _, data in wheel_inputs}
    assert by_path[OVERLAY] == staged_bytes
    assert by_path[suite_path] == suite_bytes
    manifest_entries = dict((p, d) for p, _, d in build_wheel.read_manifest(release, build_wheel.INPUTS_FILE))
    assert manifest_entries[OVERLAY] == hashlib.sha256(staged_bytes).hexdigest()


# ---- the staging itself ----

def tree_of(kit, **extra):
    return {f"config/{ENV}/{n}": ("100644", b"{}\n") for n in kit["changes"].REQUIRED} | {p: ("100644", d) for p, d in extra.items()}


def test_without_the_rest_only_the_bundles_input_goes_in_and_is_returned(kit_changes, tmp_path):
    kit = kit_changes
    release = tmp_path / "kit"
    (release / "config" / ENV).mkdir(parents=True)
    tree = tree_of(kit, **{OVERLAY: overlay(OPUS), f"evals/harbor/envs/{ENV}/suites/own.yaml": b"tasks: []\n"})
    staged = kit["deploy"].put_inputs(release, ENV, tree, "the applied inputs", rest=False)
    assert staged == [release / OVERLAY] and (release / OVERLAY).read_bytes() == overlay(OPUS)
    assert not (release / "evals").exists() and not (release / "INPUTS").exists()
    assert sorted(p.name for p in (release / "config" / ENV).iterdir()) == sorted(kit["deploy"].INPUTS)


def test_the_whole_tree_still_goes_in_with_the_rest_and_the_manifest_with_it(kit_changes, tmp_path):
    kit = kit_changes
    release = tmp_path / "kit"
    (release / "config" / ENV).mkdir(parents=True)
    tree = tree_of(kit, **{OVERLAY: overlay(OPUS), f"evals/harbor/envs/{ENV}/suites/own.yaml": b"tasks: []\n"})
    staged = kit["deploy"].put_inputs(release, ENV, tree, "the applied inputs")
    assert sorted(p.relative_to(release).as_posix() for p in staged) == [OVERLAY, f"evals/harbor/envs/{ENV}/suites/own.yaml"]
    assert (release / "INPUTS").read_bytes() == kit["changes"].manifest(tree)


@pytest.mark.parametrize("rest", [False, True])
def test_the_bundles_input_may_not_shadow_the_release(kit_changes, tmp_path, rest):
    """The write's own guard, kept for the staging: a release that carries the path already, as a file or a link."""
    kit = kit_changes
    release = tmp_path / "kit"
    (release / "config" / ENV).mkdir(parents=True)
    (release / OVERLAY).parent.mkdir(parents=True)
    (release / OVERLAY).write_text("targets: {}\n")
    with pytest.raises(SystemExit, match=f"the applied inputs: {OVERLAY} is in the release already"):
        kit["deploy"].put_inputs(release, ENV, tree_of(kit, **{OVERLAY: overlay(OPUS)}), "the applied inputs", rest=rest)
    (release / OVERLAY).unlink()
    (release / OVERLAY).symlink_to(tmp_path)
    with pytest.raises(SystemExit, match="is in the release already"):
        kit["deploy"].put_inputs(release, ENV, tree_of(kit, **{OVERLAY: overlay(OPUS)}), "the applied inputs", rest=rest)


@needs_terraform
def test_a_refused_change_leaves_nothing_behind_and_the_next_run_plans(kit_changes, tools, tmp_path):
    """The refusal comes after the staging (an immutable key moved): its own message, not 'in the release already', the run's folder
    is gone, and the same install plans a good change in the same work folder afterwards."""
    kit = kit_changes
    config, digest, tree, workspace = an_install_with_an_overlay(kit, tmp_path)
    bad = drafted(kit, "bad", digest, tree, {KIT_YAML_PATH: kit_yaml(kit, "coding_opus", catalog="elsewhere")})
    with pytest.raises(SystemExit) as stop:
        planned(kit, tools, tmp_path, config, workspace, RealModule(prod_values(kit["commit"])), "--change", str(bad))
    assert "--change" in str(stop.value) and "in the release already" not in str(stop.value)
    assert list((tmp_path / "w").iterdir()) == []
    good = drafted(kit, "good", digest, tree, CLIENT)
    planned_ok(kit, tools, tmp_path, config, workspace, RealModule(prod_values(kit["commit"])), "--change", str(good))
