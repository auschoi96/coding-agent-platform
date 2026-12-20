"""Tests for Ext 5: apply-time Unity Catalog skill validation and publishing in cap-deploy."""
from __future__ import annotations

import base64
import hashlib
import io
import json
import re
from pathlib import Path
from types import SimpleNamespace

import pytest
from databricks.sdk.errors import InternalError, ResourceDoesNotExist
from databricks.sdk.errors import NotImplemented as SdkNotImplemented
from databricks.sdk.service.catalog import Skill
from databricks.sdk.service.files import DirectoryEntry, DownloadResponse, FilesAPI

from conftest import HARBOR_FIXTURES
from test_deploy import CI, HOST, JOB, KIT_FOLDER, RECORD_AT, RUN, Client, InputFiles, Jobs, Reading, Workspace, bundle_plan_json, deploy_run, record, values

ENV = "prod"
PLAN_RUN, PLAN_TASK, GROUP = 9001, 9002, "555"
KIT_YAML = (
    f'catalog: "c"\nworkspace_host: "{HOST}"\nworkspace_id: "1"\naccount_id: "acct"\nkit_folder: "{KIT_FOLDER}"\n'
    f'ci_client_id: "{CI}"\nprobe_client_id: "p"\neval_client_id: "e"\ntrial_client_id: "t"\nbundles:\n  evals:\n'
    '    alert_email: "a@example.invalid"\nterraform:\n  obs_readers: ["a@example.invalid"]\n'
)
APP = {
    "name": "cap-admin",
    "compute_status": {"state": "ACTIVE"},
    "app_status": {"state": "RUNNING"},
    "active_deployment": {
        "status": {"state": "SUCCEEDED"},
        "source_code_path": f"{KIT_FOLDER}/.bundle/cap-admin/{ENV}/files/app",
    },
}
APPROVED = {
    "change_id": "chg-skill-1",
    "version": 3,
    "approver": "admin@example.invalid",
    "approved_at": "2026-11-28T09:00:00+00:00",
    "expires_at": "2026-11-29T09:00:00+00:00",
}


def _parse_test_yaml(text: str) -> dict:
    """Parse simple block/inline YAML used in KIT_YAML without requiring PyYAML in .venv-py310-ops."""
    try:
        import yaml  # type: ignore[import-not-found]

        return yaml.safe_load(text)
    except ImportError:
        pass
    root: dict = {}
    stack: list[tuple[int, dict]] = [(-1, root)]
    for raw in text.splitlines():
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(raw) - len(raw.lstrip(" "))
        while stack and stack[-1][0] >= indent:
            stack.pop()
        parent = stack[-1][1]
        key, _, rest = stripped.partition(":")
        val = rest.strip()
        if not val:
            child: dict = {}
            parent[key] = child
            stack.append((indent, child))
        else:
            parent[key] = json.loads(val)
    return root


class Seeing(Reading):
    """Reading + yamldecode console responder compatible with both .venv-py310-ops and .venv-evals-v026."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, env=ENV, **kwargs)

    def __call__(self, cmd, env, cwd, stdin=""):
        if cmd[0] == "terraform" and "console" in cmd and "yamldecode" in stdin:
            self.calls.append({"cmd": cmd, "env": env, "cwd": Path(cwd), "stdin": stdin})
            found = re.findall(
                r'"([0-9]+)" = try\(base64encode\(jsonencode\(yamldecode\(file\(("[^"]*")\)\)\)\), "!unparsable"\)',
                stdin,
            )
            out = {}
            for key, path in found:
                doc = json.dumps(_parse_test_yaml(Path(json.loads(path)).read_text(encoding="utf-8")))
                out[key] = base64.b64encode(doc.encode("utf-8")).decode("ascii")
            return 0, json.dumps(json.dumps(out)) + "\n", ""
        return super().__call__(cmd, env, cwd, stdin)


def prod_values(commit: str) -> dict:
    v = values(commit, target="kit")
    v["vars"]["core"]["kit_folder"] = KIT_FOLDER
    return v


def apply_values(commit: str) -> dict:
    v = prod_values(commit)
    v["vars"]["admin"].update(kit_folder=KIT_FOLDER, environment=ENV)
    v.update(warehouse="wh1", workspace_id="1")
    return v


def applied(tmp_path: Path, kit_yaml: str = KIT_YAML) -> Path:
    folder = tmp_path / "config" / ENV
    folder.mkdir(parents=True)
    for name, text in {
        "kit.yaml": kit_yaml,
        "coding-agent-config.json": "{}\n",
        "kill-switch.json": '{"killed_model_services": []}\n',
        "client.json": "{}\n",
        "identities.json": "{}\n",
    }.items():
        (folder / name).write_text(text, encoding="utf-8")
    return folder


def draft(kit: dict, name: str) -> Path:
    return kit["deploy"].VOLUMES / "c" / "cap_ops" / "changes" / name


def change_set(kit: dict, folder: Path, config: Path, edits: dict) -> dict:
    changes = kit["changes"]
    applied_tree = {f"config/{ENV}/{n}": ("100644", (config / n).read_bytes()) for n in changes.REQUIRED}
    new, files = dict(applied_tree), []
    for path, data in edits.items():
        files.append(
            {
                "path": path,
                "op": "modify" if path in applied_tree else "add",
                "mode": "100644",
                "sha256": hashlib.sha256(data).hexdigest(),
            }
        )
        (folder / "files" / path).parent.mkdir(parents=True, exist_ok=True)
        (folder / "files" / path).write_bytes(data)
        new[path] = ("100644", data)
    body = {
        "format": 1,
        "id": folder.name,
        "env": ENV,
        "base": {"release": kit["anchor"], "inputs": changes.digest(applied_tree)},
        "tree": {"release": kit["anchor"], "inputs": changes.digest(new)},
        "files": files,
    }
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "change.json").write_text(json.dumps(body), encoding="utf-8")
    return body


def steps(out: str, name: str) -> list[dict]:
    return [json.loads(line) for line in out.splitlines() if line.startswith("{") and json.loads(line).get("step") == name]

VALID_SKILL_MD = (
    "---\n"
    "name: team-style\n"
    'description: "Follow team changelog and error-handling conventions."\n'
    "---\n\n"
    "# Team style\n\n"
    "Always include clear error context.\n"
).encode("utf-8")

VALID_EXTRA_MD = b"# Checklist\n\n- Verify inputs\n- Check edge cases\n"


class FakeSkillRegistry:
    """In-memory fake for `client.ai_gateway` skill methods and `client.files.upload`."""

    def __init__(self) -> None:
        self.skills: dict[str, SimpleNamespace] = {}
        self.uploaded_files: dict[str, bytes] = {}
        self.calls: list[tuple] = []
        self.fail_get: BaseException | None = None
        self.fail_create: BaseException | None = None
        self.fail_upload_on: str | None = None
        self.fail_upload_exc: BaseException | None = None
        self.fail_finalize: BaseException | None = None
        self.skip_finalize_timestamp: bool = False

    def get_skill(self, name: str):
        self.calls.append(("get_skill", name))
        if self.fail_get is not None:
            raise self.fail_get
        if name not in self.skills:
            raise ResourceDoesNotExist(f"{name} does not exist", error_code="RESOURCE_DOES_NOT_EXIST")
        return self.skills[name]

    def create_skill(self, skill: Skill, parent: str, skill_id: str):
        self.calls.append(("create_skill", parent, skill_id, skill.comment))
        if self.fail_create is not None:
            raise self.fail_create
        assert parent.startswith("schemas/")
        schema_fqn = parent[len("schemas/") :]
        resource_name = f"skills/{schema_fqn}.{skill_id}"
        entry = SimpleNamespace(
            name=resource_name,
            comment=skill.comment,
            etag=f"etag-{skill_id}",
            finalize_time=None,
        )
        self.skills[resource_name] = entry
        return entry

    def upload(self, file_path: str, contents, *, overwrite: bool | None = None):
        raw = contents.read()
        self.calls.append(("upload", file_path, raw, overwrite))
        if self.fail_upload_exc is not None and (
            self.fail_upload_on is None or file_path.endswith(self.fail_upload_on)
        ):
            raise self.fail_upload_exc
        self.uploaded_files[file_path] = raw

    def list_directory_contents(self, directory_path: str):
        self.calls.append(("list_directory_contents", directory_path))
        prefix = directory_path.rstrip("/") + "/"
        seen_dirs: set[str] = set()
        entries: list[DirectoryEntry] = []
        for path, raw in sorted(self.uploaded_files.items()):
            if not path.startswith(prefix):
                continue
            rest = path[len(prefix) :]
            if "/" in rest:
                dname = rest.split("/", 1)[0]
                if dname not in seen_dirs:
                    seen_dirs.add(dname)
                    entries.append(DirectoryEntry(name=dname, path=f"{prefix}{dname}", is_directory=True))
            else:
                entries.append(DirectoryEntry(name=rest, path=path, is_directory=False, file_size=len(raw)))
        if not entries:
            raise ResourceDoesNotExist(f"{directory_path} does not exist", error_code="RESOURCE_DOES_NOT_EXIST")
        return iter(entries)

    def download(self, file_path: str) -> DownloadResponse:
        self.calls.append(("download", file_path))
        if file_path not in self.uploaded_files:
            raise ResourceDoesNotExist(f"{file_path} does not exist", error_code="RESOURCE_DOES_NOT_EXIST")
        raw = self.uploaded_files[file_path]
        return DownloadResponse(content_length=len(raw), contents=io.BytesIO(raw))

    def finalize_skill(self, name: str):
        self.calls.append(("finalize_skill", name))
        if self.fail_finalize is not None:
            raise self.fail_finalize
        entry = self.skills[name]
        if not self.skip_finalize_timestamp:
            entry.finalize_time = "2026-12-01T04:00:00Z"
        return entry

    def delete_skill(self, name: str, *, etag: str | None = None):
        self.calls.append(("delete_skill", name, etag))
        self.skills.pop(name, None)

    def attach(self, client) -> None:
        client.ai_gateway = SimpleNamespace(
            get_skill=self.get_skill,
            create_skill=self.create_skill,
            finalize_skill=self.finalize_skill,
            delete_skill=self.delete_skill,
        )
        inputs = InputFiles()

        def upload(file_path, contents, *, overwrite):
            writer = self.upload if file_path.startswith("/Skills/") else inputs.upload
            writer(file_path, contents, overwrite=overwrite)

        client.files = SimpleNamespace(
            get_metadata=inputs.get_metadata,
            upload=upload,
            list_directory_contents=self.list_directory_contents,
            download=self.download,
        )


@pytest.fixture(autouse=True)
def volumes(kit, tmp_path, monkeypatch):
    monkeypatch.setattr(kit["deploy"], "VOLUMES", tmp_path / "Volumes")
    return tmp_path / "Volumes"


@pytest.fixture
def sp(kit):
    import cap_kit_ops.skills_publish as skills_publish

    return skills_publish


@pytest.fixture
def kit_changes(kit):
    import cap_kit_ops.changes as changes

    return {**kit, "changes": changes}


def _make_kit_tree(
    root: Path,
    *,
    env: str = ENV,
    catalog: str = "c",
    skill_fqns: list[str] | None = None,
    files: dict[str, bytes] | None = None,
) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    cfg_dir = root / "config" / env
    cfg_dir.mkdir(parents=True, exist_ok=True)
    cfg_body: dict = {}
    if skill_fqns is not None:
        cfg_body["skills"] = {"names": skill_fqns}
    (cfg_dir / "coding-agent-config.json").write_text(json.dumps(cfg_body, indent=2) + "\n", encoding="utf-8")
    (cfg_dir / "kit.yaml").write_text(f'catalog: "{catalog}"\n', encoding="utf-8")
    (cfg_dir / "kill-switch.json").write_text('{"killed_model_services": []}\n', encoding="utf-8")
    (cfg_dir / "client.json").write_text("{}\n", encoding="utf-8")
    if files is not None:
        for rel, data in files.items():
            dst = root / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            dst.write_bytes(data)
    return root


def _approved_envelope(kit, pairs_tf: list[tuple[str, str]]) -> dict:
    base = ("a" * 64, "b" * 64)
    tree = (kit["anchor"], "d" * 64)
    stages = {s: [] for s in kit["deploy"].STAGES}
    stages["terraform"] = pairs_tf
    return kit["deploy"].envelope.envelope(kit["anchor"], base, tree, stages)


# ---- 1. Verified databricks-sdk==0.168.0 FilesAPI.upload path check ----


def test_sdk_files_api_upload_hits_fs_files_skills_path_without_rewriting():
    """Verify databricks-sdk==0.168.0 FilesAPI.upload preserves /Skills/{catalog}/{schema}/{skill_id}/{rel_path}."""
    recorded: list[tuple] = []

    class FakeApiClient:
        _cfg = SimpleNamespace(workspace_id="12345")

        def do(self, method, path, query=None, headers=None, data=None):
            recorded.append((method, path, query, headers, data.read()))
            return {}

    files_api = FilesAPI(FakeApiClient())
    files_api.upload(
        "/Skills/cat/cap_skills_stable/team-style-v1/refs/checklist.md",
        io.BytesIO(VALID_EXTRA_MD),
        overwrite=True,
    )
    assert len(recorded) == 1
    method, url_path, query, headers, sent_bytes = recorded[0]
    assert method == "PUT"
    assert url_path == "/api/2.0/fs/files/Skills/cat/cap_skills_stable/team-style-v1/refs/checklist.md"
    assert query == {"overwrite": True}
    assert headers["Content-Type"] == "application/octet-stream"
    assert sent_bytes == VALID_EXTRA_MD


# ---- 2. Independent validation in cap-deploy (M5, M6, M7) ----


def test_validator_rejects_wrong_schema_and_wrong_catalog(sp, tmp_path):
    """M7: only cap_skills_stable and cap_skills_beta in kit.yaml's catalog are accepted."""
    for bad_fqn, match in [
        ("c.cap_gateway.team-style-v1", "allowed schemas are cap_skills_beta, cap_skills_stable"),
        ("c.default.team-style-v1", "allowed schemas are cap_skills_beta, cap_skills_stable"),
        ("system.ai.team-style-v1", "targets catalog 'system'"),
        ("other_cat.cap_skills_stable.team-style-v1", "targets catalog 'other_cat', expected kit.yaml catalog 'c'"),
        ("c.cap_skills_stable.team-style-v0", "version 'v0'"),
        ("c.cap_skills_stable.team-style-v01", "version 'v01'"),
        ("c.cap_skills_stable.Team_Style-v1", "name 'Team_Style'"),
    ]:
        root = _make_kit_tree(
            tmp_path / bad_fqn.replace(".", "_"),
            skill_fqns=[bad_fqn],
            files={"skills/team-style/v1/team-style/SKILL.md": VALID_SKILL_MD},
        )
        reg = FakeSkillRegistry()
        client = SimpleNamespace()
        reg.attach(client)
        env_step = _approved_envelope(
            {"anchor": "a" * 64, "deploy": SimpleNamespace(STAGES=list(sp.envelope.STAGES), envelope=sp.envelope)},
            [(f"skills.{bad_fqn}", "create")],
        )
        with pytest.raises(sp.SkillPublishError, match=match):
            sp.publish_skills(client, root, ENV, "c", approved_envelope=env_step)
        assert reg.calls == []


@pytest.mark.parametrize(
    "bad_bytes, expected_msg",
    [
        (b"---\nname: team-style\ndescription: ok\n---\n\nbody\x00nul\n", "NUL bytes are forbidden"),
        (b"\xff\xfe\x00\x01binary", "NUL bytes are forbidden"),
        (b"---\nname: team-style\ndescription: ok\n---\n\n\xff\xfebad utf8\n", "binary or non-UTF-8 content is forbidden"),
        ("\ufeff---\nname: team-style\ndescription: ok\n---\n\nbody\n".encode("utf-8"), "line 1: .*U\\+FEFF"),
        (b"---\r\nname: team-style\r\ndescription: ok\r\n---\r\n\r\nbody\r\n", "line 1: CR/CRLF"),
        (b"---\nname: team-style\ndescription: ok\n---\n\nbell\x07\n", "line 6: .*control characters .*U\\+0007"),
    ],
)
def test_validator_rejects_binary_nul_non_utf8_bom_crlf_and_controls(sp, tmp_path, bad_bytes, expected_msg):
    """M5: cap-deploy independently rejects NUL, binary/non-UTF-8, BOM, CRLF, and control chars before UC calls."""
    fqn = "c.cap_skills_stable.team-style-v1"
    root = _make_kit_tree(
        tmp_path,
        skill_fqns=[fqn],
        files={"skills/team-style/v1/team-style/SKILL.md": bad_bytes},
    )
    reg = FakeSkillRegistry()
    client = SimpleNamespace()
    reg.attach(client)
    env_step = _approved_envelope(
        {"anchor": "a" * 64, "deploy": SimpleNamespace(STAGES=list(sp.envelope.STAGES), envelope=sp.envelope)},
        [(f"skills.{fqn}", "create")],
    )
    with pytest.raises(sp.SkillPublishError, match=expected_msg):
        sp.publish_skills(client, root, ENV, "c", approved_envelope=env_step)
    assert reg.calls == []


@pytest.mark.parametrize(
    "char, expected_codepoint, line_no",
    [
        ("\u202a", "U+202A", 6),       # Bidi Left-to-Right Embedding
        ("\u202e", "U+202E", 6),       # Bidi Right-to-Left Override
        ("\u2066", "U+2066", 6),       # Bidi Left-to-Right Isolate
        ("\u2069", "U+2069", 6),       # Bidi Pop Directional Isolate
        ("\U000e0041", "U+E0041", 6),  # Tag: Unicode Tag Latin Capital Letter A
        ("\U000e007f", "U+E007F", 6),  # Tag: Cancel Tag
        ("\ue000", "U+E000", 6),       # Co: BMP Private Use Area
        ("\U000f0001", "U+F0001", 6),  # Co: Supplementary Private Use Area-A
        ("\U00100001", "U+100001", 6), # Co: Supplementary Private Use Area-B
    ],
)
def test_validator_split_unicode_rule_refuses_bidi_tags_and_co_while_allowing_zwnj_and_other_cf(
    sp, tmp_path, char, expected_codepoint, line_no
):
    """Two-tier Unicode rule (Co-owner + M17):
    - ALLOW non-bidi/non-tag/non-BOM Cf in skill text (Persian ZWNJ `می‌خواهم`, Hindi ZWNJ, ZWJ emoji, LRM, RLM,
      ZWSP, word joiner, soft hyphen) + ordinary whitespace (space, tab, LF).
    - REFUSE Tag (`0xE0000..0xE007F`), bidi (`0x202A..0x202E`, `0x2066..0x2069`), and Private-Use (`Co`, all planes),
      naming 1-based line and `U+XXXX`."""
    fqn = "c.cap_skills_stable.team-style-v1"
    allowed_skill_md = (
        "---\n"
        "name: team-style\n"
        "description: ok\n"
        "---\n\n"
        "Normal\ttext with spaces\n"
        "Persian ZWNJ word: می\u200cخواهم and compound emoji 👨\u200d💻 and ❤\ufe0f\n"
        "Allowed Cf/ignorable: LRM\u200e RLM\u200f ZWSP\u200b WJ\u2060 SHY\u00ad CGJ\u034f HF\u3164.\n"
        "Four spaced emoji on one line: ❤\ufe0f ☀\ufe0f ☁\ufe0f ✨\ufe0f\n"
    ).encode("utf-8")
    good_root = _make_kit_tree(
        tmp_path / "good_cf",
        skill_fqns=[fqn],
        files={
            "skills/team-style/v1/team-style/SKILL.md": allowed_skill_md,
            "skills/team-style/v1/team-style/refs/fa.md": "راهنما: می\u200cخواهم\n".encode("utf-8"),
        },
    )
    bundle = sp.validate_skill_source_dir(good_root, "team-style", "v1")
    assert len(bundle.files) == 2

    bad_md = f"---\nname: team-style\ndescription: ok\n---\n\nhidden {char} payload\n".encode("utf-8")
    bad_root = _make_kit_tree(
        tmp_path / f"bad_{expected_codepoint.replace('+', '_')}",
        skill_fqns=[fqn],
        files={"skills/team-style/v1/team-style/SKILL.md": bad_md},
    )
    reg = FakeSkillRegistry()
    client = SimpleNamespace()
    reg.attach(client)
    env_step = _approved_envelope(
        {"anchor": "a" * 64, "deploy": SimpleNamespace(STAGES=list(sp.envelope.STAGES), envelope=sp.envelope)},
        [(f"skills.{fqn}", "create")],
    )
    with pytest.raises(sp.SkillPublishError) as exc_info:
        sp.publish_skills(client, bad_root, ENV, "c", approved_envelope=env_step)
    msg = str(exc_info.value)
    assert f"line {line_no}:" in msg and expected_codepoint in msg
    assert reg.calls == []


@pytest.mark.parametrize(
    ("payload_line", "expected_codepoint"),
    [
        ("a\ufe0f\ufe0f", "U+FE0F"),             # >= 2 consecutive BMP variation selectors
        ("a\U000e0100\U000e0101", "U+E0101"),    # >= 2 consecutive supplementary variation selectors
        ("a\u180b\u180c", "U+180C"),             # >= 2 consecutive Mongolian variation selectors
        ("a\u180f\u180f", "U+180F"),             # >= 2 consecutive Mongolian FVS4
        ("a\ufe0f b\ufe0f c\ufe0f d\ufe0f e\ufe0f", "U+FE0F"),  # > 4 variation selectors on one line
    ],
)
def test_validator_refuses_variation_selector_runs_and_line_excess(sp, tmp_path, payload_line, expected_codepoint):
    """Co-owner 06:12Z rule: refuse >= 2 consecutive variation selectors or > 4 per line, naming line & U+XXXX."""
    fqn = "c.cap_skills_stable.team-style-v1"
    bad_md = f"---\nname: team-style\ndescription: ok\n---\n\n{payload_line}\n".encode("utf-8")
    root = _make_kit_tree(
        tmp_path,
        skill_fqns=[fqn],
        files={"skills/team-style/v1/team-style/SKILL.md": bad_md},
    )
    with pytest.raises(sp.SkillPublishError) as exc_info:
        sp.validate_skill_source_dir(root, "team-style", "v1")
    msg = str(exc_info.value)
    assert "line 6:" in msg and expected_codepoint in msg


def test_validator_rejects_symlinks_anywhere_in_skill_tree(sp, tmp_path):
    """M6: symlinks on SKILL.md, extra files, or parent skill directories are refused before any UC call."""
    outside = tmp_path / "outside.md"
    outside.write_bytes(VALID_SKILL_MD)

    # Case 1: SKILL.md is a symlink
    fqn = "c.cap_skills_stable.team-style-v1"
    r1 = _make_kit_tree(tmp_path / "r1", skill_fqns=[fqn], files={})
    sdir = r1 / "skills" / "team-style" / "v1" / "team-style"
    sdir.mkdir(parents=True)
    (sdir / "SKILL.md").symlink_to(outside)

    reg = FakeSkillRegistry()
    client = SimpleNamespace()
    reg.attach(client)
    env_step = _approved_envelope(
        {"anchor": "a" * 64, "deploy": SimpleNamespace(STAGES=list(sp.envelope.STAGES), envelope=sp.envelope)},
        [(f"skills.{fqn}", "create")],
    )
    with pytest.raises(sp.SkillPublishError, match="symlink is forbidden"):
        sp.publish_skills(client, r1, ENV, "c", approved_envelope=env_step)
    assert reg.calls == []

    # Case 2: extra file is a symlink
    r2 = _make_kit_tree(
        tmp_path / "r2",
        skill_fqns=[fqn],
        files={"skills/team-style/v1/team-style/SKILL.md": VALID_SKILL_MD},
    )
    (r2 / "skills/team-style/v1/team-style/leak.md").symlink_to(outside)
    with pytest.raises(sp.SkillPublishError, match="symlink is forbidden"):
        sp.publish_skills(client, r2, ENV, "c", approved_envelope=env_step)
    assert reg.calls == []

    # Case 3: v1 directory itself is a symlink
    real_v1 = tmp_path / "real_v1"
    (real_v1 / "team-style").mkdir(parents=True)
    (real_v1 / "team-style" / "SKILL.md").write_bytes(VALID_SKILL_MD)
    r3 = _make_kit_tree(tmp_path / "r3", skill_fqns=[fqn], files={})
    (r3 / "skills" / "team-style").mkdir(parents=True)
    (r3 / "skills" / "team-style" / "v1").symlink_to(real_v1)
    with pytest.raises(sp.SkillPublishError, match="symlink is forbidden"):
        sp.publish_skills(client, r3, ENV, "c", approved_envelope=env_step)
    assert reg.calls == []


@pytest.mark.parametrize(
    "bad_md, match",
    [
        (b"# No frontmatter\n", r"must start with '---\\n'"),
        (b"---\nname: other-name\ndescription: ok\n---\n\n# Body\n", "doesn't match skill folder name 'team-style'"),
        (b"---\nname: team-style\n---\n\n# Body\n", "missing required field\\(s\\): description"),
        (b"---\nname: team-style\ndescription: &a ok\n---\n\n# Body\n", "isn't plain YAML"),
        (b"---\nname: team-style\ndescription: yes\n---\n\n# Body\n", "isn't plain YAML"),
        (b"---\nname: team-style\ndescription: ok\nextra: 1\n---\n\n# Body\n", "unsupported field\\(s\\): extra"),
        (b"---\nname: team-style\ndescription: ok\n---\n   \n", "markdown body after frontmatter cannot be empty"),
    ],
)
def test_validator_checks_plain_yaml_frontmatter_and_missing_skill_md(sp, tmp_path, bad_md, match):
    root = _make_kit_tree(
        tmp_path,
        skill_fqns=["c.cap_skills_stable.team-style-v1"],
        files={"skills/team-style/v1/team-style/SKILL.md": bad_md},
    )
    with pytest.raises(sp.SkillPublishError, match=match):
        sp.validate_skill_source_dir(root, "team-style", "v1")

    empty_root = _make_kit_tree(tmp_path / "missing", skill_fqns=["c.cap_skills_stable.team-style-v1"], files={})
    with pytest.raises(sp.SkillPublishError, match="does not exist"):
        sp.validate_skill_source_dir(empty_root, "team-style", "v1")


def test_validator_enforces_file_and_total_byte_limits(sp, tmp_path, monkeypatch):
    assert sp.MAX_SKILL_FILE_BYTES == 256 * 1024
    assert sp.MAX_SKILL_TOTAL_BYTES == 2 * 1024 * 1024
    monkeypatch.setattr(sp, "MAX_SKILL_FILE_BYTES", 80)
    root = _make_kit_tree(
        tmp_path / "fmax",
        skill_fqns=["c.cap_skills_stable.team-style-v1"],
        files={"skills/team-style/v1/team-style/SKILL.md": VALID_SKILL_MD},
    )
    with pytest.raises(sp.SkillPublishError, match="exceeds maximum file size of 80 bytes"):
        sp.validate_skill_source_dir(root, "team-style", "v1")

    monkeypatch.setattr(sp, "MAX_SKILL_FILE_BYTES", 256 * 1024)
    monkeypatch.setattr(sp, "MAX_SKILL_TOTAL_BYTES", len(VALID_SKILL_MD) + 5)
    root2 = _make_kit_tree(
        tmp_path / "tmax",
        skill_fqns=["c.cap_skills_stable.team-style-v1"],
        files={
            "skills/team-style/v1/team-style/SKILL.md": VALID_SKILL_MD,
            "skills/team-style/v1/team-style/refs/checklist.md": VALID_EXTRA_MD,
        },
    )
    with pytest.raises(sp.SkillPublishError, match="total size .* exceeds maximum"):
        sp.validate_skill_source_dir(root2, "team-style", "v1")


# ---- 3. Envelope enforcement, idempotency, cleanup, and 501 Gap 41 (M1, M2, M3, M4, M8, M9) ----


def test_refuses_to_publish_skill_missing_from_approved_envelope(kit, sp, tmp_path):
    """M1: zero out-of-envelope writes when ('skills.<fqn>', 'create') is absent from approved envelope."""
    fqn = "c.cap_skills_stable.team-style-v1"
    root = _make_kit_tree(
        tmp_path,
        skill_fqns=[fqn],
        files={"skills/team-style/v1/team-style/SKILL.md": VALID_SKILL_MD},
    )
    reg = FakeSkillRegistry()
    client = SimpleNamespace()
    reg.attach(client)
    unapproved_env = _approved_envelope(kit, [("restful_resource.coding_agent_config", "update")])

    with pytest.raises(sp.SkillPublishError, match="is not in the approved plan envelope"):
        sp.publish_skills(client, root, ENV, "c", approved_envelope=unapproved_env)

    assert [c[0] for c in reg.calls] == ["get_skill"]
    assert reg.uploaded_files == {} and reg.skills == {}


def test_refuses_preexisting_unfinalized_shell_without_deleting_it(kit, sp, tmp_path):
    """M2: never delete an unfinalized shell that this run did not create."""
    fqn = "c.cap_skills_beta.team-style-v1"
    root = _make_kit_tree(
        tmp_path,
        skill_fqns=[fqn],
        files={"skills/team-style/v1/team-style/SKILL.md": VALID_SKILL_MD},
    )
    reg = FakeSkillRegistry()
    reg.skills[f"skills/{fqn}"] = SimpleNamespace(
        name=f"skills/{fqn}",
        etag="etag-someone-elses",
        finalize_time=None,
    )
    client = SimpleNamespace()
    reg.attach(client)
    approved = _approved_envelope(kit, [(f"skills.{fqn}", "create")])

    with pytest.raises(sp.SkillPublishError, match="already exists as an unfinalized shell .* delete-skill"):
        sp.publish_skills(client, root, ENV, "c", approved_envelope=approved)

    assert [c[0] for c in reg.calls] == ["get_skill"]
    assert f"skills/{fqn}" in reg.skills  # shell left intact


def test_idempotently_skips_already_finalized_skill_without_recreating_or_deleting(kit, sp, tmp_path):
    """M3: an already-finalized skill with identical content is skipped cleanly on plan & re-apply (never deleted or overwritten)."""
    fqn = "c.cap_skills_stable.team-style-v1"
    root = _make_kit_tree(
        tmp_path,
        skill_fqns=[fqn],
        files={
            "skills/team-style/v1/team-style/SKILL.md": VALID_SKILL_MD,
            "skills/team-style/v1/team-style/refs/checklist.md": VALID_EXTRA_MD,
        },
    )
    reg = FakeSkillRegistry()
    reg.skills[f"skills/{fqn}"] = SimpleNamespace(
        name=f"skills/{fqn}",
        etag="etag-finalized",
        finalize_time="2026-11-30T12:00:00Z",
    )
    reg.uploaded_files["/Skills/c/cap_skills_stable/team-style-v1/SKILL.md"] = VALID_SKILL_MD
    reg.uploaded_files["/Skills/c/cap_skills_stable/team-style-v1/refs/checklist.md"] = VALID_EXTRA_MD
    client = SimpleNamespace()
    reg.attach(client)

    expected_sha = sp.skill_content_sha256([("SKILL.md", VALID_SKILL_MD), ("refs/checklist.md", VALID_EXTRA_MD)])
    plan_digests: dict[str, str] = {}
    planned, plan_skipped = sp.plan_skills(client, root, ENV, "c", digests_out=plan_digests)
    assert planned == [] and plan_skipped == [fqn]
    assert plan_digests == {fqn: expected_sha}
    assert set(c[0] for c in reg.calls) == {"get_skill", "list_directory_contents", "download"}

    # Both an empty-create envelope AND a retry of the original create-approved envelope skip idempotently.
    for pairs in ([], [(f"skills.{fqn}", "create")]):
        reg.calls.clear()
        pub_digests: dict[str, str] = {}
        approved = _approved_envelope(kit, pairs)
        published, skipped = sp.publish_skills(client, root, ENV, "c", approved_envelope=approved, digests_out=pub_digests)
        assert published == [] and skipped == [fqn]
        assert pub_digests == {fqn: expected_sha}
        assert set(c[0] for c in reg.calls) == {"get_skill", "list_directory_contents", "download"}
        assert reg.skills[f"skills/{fqn}"].etag == "etag-finalized"


def test_refuses_already_finalized_skill_when_on_disk_content_differs_requiring_new_version(kit, sp, tmp_path):
    """Co-Owner 13:53Z #3: if a finalized skill in UC differs from on-disk files (byte edit, added/deleted/renamed file,
    or missing remote files), NEVER silently skip — refuse with 'publish a new version' on both plan and apply."""
    fqn = "c.cap_skills_stable.team-style-v1"
    approved = _approved_envelope(kit, [(f"skills.{fqn}", "create")])

    def _make_published_reg() -> FakeSkillRegistry:
        r = FakeSkillRegistry()
        r.skills[f"skills/{fqn}"] = SimpleNamespace(
            name=f"skills/{fqn}",
            etag="etag-finalized",
            finalize_time="2026-11-30T12:00:00Z",
        )
        r.uploaded_files["/Skills/c/cap_skills_stable/team-style-v1/SKILL.md"] = VALID_SKILL_MD
        r.uploaded_files["/Skills/c/cap_skills_stable/team-style-v1/refs/checklist.md"] = VALID_EXTRA_MD
        return r

    mismatch_trees = {
        "modified_byte": {
            "skills/team-style/v1/team-style/SKILL.md": VALID_SKILL_MD[:-1] + b"!\n",
            "skills/team-style/v1/team-style/refs/checklist.md": VALID_EXTRA_MD,
        },
        "modified_companion": {
            "skills/team-style/v1/team-style/SKILL.md": VALID_SKILL_MD,
            "skills/team-style/v1/team-style/refs/checklist.md": VALID_EXTRA_MD + b"- Extra bullet\n",
        },
        "added_file": {
            "skills/team-style/v1/team-style/SKILL.md": VALID_SKILL_MD,
            "skills/team-style/v1/team-style/refs/checklist.md": VALID_EXTRA_MD,
            "skills/team-style/v1/team-style/refs/new.md": b"# Sneaky addition\n",
        },
        "deleted_file": {
            "skills/team-style/v1/team-style/SKILL.md": VALID_SKILL_MD,
        },
        "renamed_file": {
            "skills/team-style/v1/team-style/SKILL.md": VALID_SKILL_MD,
            "skills/team-style/v1/team-style/refs/checklist-renamed.md": VALID_EXTRA_MD,
        },
    }

    pub_sha = sp.skill_content_sha256([("SKILL.md", VALID_SKILL_MD), ("refs/checklist.md", VALID_EXTRA_MD)])

    for label, disk_files in mismatch_trees.items():
        root = _make_kit_tree(tmp_path / label, skill_fqns=[fqn], files=disk_files)
        bundle = sp.validate_skill_source_dir(root, "team-style", "v1")
        assert bundle.content_sha256 != pub_sha

        reg = _make_published_reg()
        client = SimpleNamespace()
        reg.attach(client)

        with pytest.raises(sp.SkillPublishError, match="publish a new version") as exc_plan:
            sp.plan_skills(client, root, ENV, "c")
        assert "already finalized with different content" in str(exc_plan.value)
        assert f"published sha256:{pub_sha}" in str(exc_plan.value)
        assert f"sha256:{bundle.content_sha256}" in str(exc_plan.value)
        assert all(c[0] in {"get_skill", "list_directory_contents", "download"} for c in reg.calls)

        reg.calls.clear()
        with pytest.raises(sp.SkillPublishError, match="publish a new version") as exc_pub:
            sp.publish_skills(client, root, ENV, "c", approved_envelope=approved)
        assert "already finalized with different content" in str(exc_pub.value)
        assert f"published sha256:{pub_sha}" in str(exc_pub.value)
        assert f"sha256:{bundle.content_sha256}" in str(exc_pub.value)
        assert all(c[0] in {"get_skill", "list_directory_contents", "download"} for c in reg.calls)
        assert reg.skills[f"skills/{fqn}"].etag == "etag-finalized"

    # Also refuse if finalized skill exists in UC metadata but /Skills/... directory is missing/unreadable
    empty_reg = FakeSkillRegistry()
    empty_reg.skills[f"skills/{fqn}"] = SimpleNamespace(
        name=f"skills/{fqn}", etag="etag-empty", finalize_time="2026-11-30T12:00:00Z"
    )
    client_empty = SimpleNamespace()
    empty_reg.attach(client_empty)
    same_root = _make_kit_tree(
        tmp_path / "same_disk",
        skill_fqns=[fqn],
        files={
            "skills/team-style/v1/team-style/SKILL.md": VALID_SKILL_MD,
            "skills/team-style/v1/team-style/refs/checklist.md": VALID_EXTRA_MD,
        },
    )
    with pytest.raises(sp.SkillPublishError, match="can't read the published version; refusing"):
        sp.plan_skills(client_empty, same_root, ENV, "c")
    with pytest.raises(sp.SkillPublishError, match="can't read the published version; refusing"):
        sp.publish_skills(client_empty, same_root, ENV, "c", approved_envelope=approved)

    # Also refuse with "can't read the published version; refusing" when list_directory_contents raises a read error
    err_reg = FakeSkillRegistry()
    err_reg.skills[f"skills/{fqn}"] = SimpleNamespace(
        name=f"skills/{fqn}", etag="etag-err", finalize_time="2026-11-30T12:00:00Z"
    )
    client_err = SimpleNamespace()
    err_reg.attach(client_err)

    def _broken_list(_path: str):
        raise InternalError("transient storage read error")

    client_err.files.list_directory_contents = _broken_list
    with pytest.raises(sp.SkillPublishError, match="can't read the published version; refusing"):
        sp.publish_skills(client_err, same_root, ENV, "c", approved_envelope=approved)


def test_cleans_up_shell_created_by_this_run_when_upload_or_finalize_fails(kit, sp, tmp_path):
    """M4: if upload or finalize_skill raises after create_skill succeeded, delete_skill cleans up this run's shell."""
    fqn = "c.cap_skills_stable.team-style-v1"
    root = _make_kit_tree(
        tmp_path,
        skill_fqns=[fqn],
        files={
            "skills/team-style/v1/team-style/SKILL.md": VALID_SKILL_MD,
            "skills/team-style/v1/team-style/refs/checklist.md": VALID_EXTRA_MD,
        },
    )
    approved = _approved_envelope(kit, [(f"skills.{fqn}", "create")])

    # Failure during upload of second file
    reg = FakeSkillRegistry()
    reg.fail_upload_on = "refs/checklist.md"
    reg.fail_upload_exc = InternalError("storage write timeout")
    client = SimpleNamespace()
    reg.attach(client)

    with pytest.raises(sp.SkillPublishError, match="cleaned up unfinalized shell skills/c.cap_skills_stable.team-style-v1"):
        sp.publish_skills(client, root, ENV, "c", approved_envelope=approved)

    assert [c[0] for c in reg.calls] == ["get_skill", "create_skill", "upload", "upload", "delete_skill"]
    assert reg.calls[-1] == ("delete_skill", f"skills/{fqn}", "etag-team-style-v1")
    assert f"skills/{fqn}" not in reg.skills

    # Failure during finalize_skill
    reg2 = FakeSkillRegistry()
    reg2.fail_finalize = InternalError("finalize validation failed")
    reg2.attach(client)

    with pytest.raises(sp.SkillPublishError, match="failed finalizing .* cleaned up unfinalized shell"):
        sp.publish_skills(client, root, ENV, "c", approved_envelope=approved)

    assert [c[0] for c in reg2.calls] == ["get_skill", "create_skill", "upload", "upload", "finalize_skill", "delete_skill"]
    assert f"skills/{fqn}" not in reg2.skills


def test_http_501_default_storage_surfaces_clear_gap_41_refusal_and_cleans_up_shell(kit, sp, tmp_path):
    """M8: HTTP 501 / NOT_IMPLEMENTED on Default Storage surfaces Gap 41 clearly and deletes any created shell."""
    fqn = "c.cap_skills_stable.team-style-v1"
    root = _make_kit_tree(
        tmp_path,
        skill_fqns=[fqn],
        files={"skills/team-style/v1/team-style/SKILL.md": VALID_SKILL_MD},
    )
    approved = _approved_envelope(kit, [(f"skills.{fqn}", "create")])

    # Real AWS Default Storage failure mode: create_skill succeeds, Files API upload returns 501 NOT_IMPLEMENTED.
    reg = FakeSkillRegistry()
    reg.fail_upload_exc = SdkNotImplemented(
        "Operation is not supported for this skill's storage location",
        error_code="NOT_IMPLEMENTED",
    )
    client = SimpleNamespace()
    reg.attach(client)

    with pytest.raises(sp.SkillPublishError) as exc_info:
        sp.publish_skills(client, root, ENV, "c", approved_envelope=approved)

    msg = str(exc_info.value)
    assert "501" in msg and "gap 41" in msg and "Default Storage" in msg and "external location" in msg
    assert "cleaned up unfinalized shell" in msg
    assert ("delete_skill", f"skills/{fqn}", "etag-team-style-v1") in reg.calls

    # 501 directly on create_skill (no shell created -> no delete_skill)
    reg_create = FakeSkillRegistry()
    reg_create.fail_create = SdkNotImplemented("Default storage not supported", error_code="NOT_IMPLEMENTED")
    reg_create.attach(client)
    with pytest.raises(sp.SkillPublishError) as exc_create:
        sp.publish_skills(client, root, ENV, "c", approved_envelope=approved)
    assert "gap 41" in str(exc_create.value) and "Default Storage" in str(exc_create.value)
    assert [c[0] for c in reg_create.calls] == ["get_skill", "create_skill"]


def test_publishes_sorted_files_and_requires_finalize_skill(kit, sp, tmp_path):
    """M9: files upload in sorted relative-path order to /Skills/... and finalize_skill must run and set finalize_time."""
    fqn = "c.cap_skills_stable.team-style-v2"
    root = _make_kit_tree(
        tmp_path,
        skill_fqns=[fqn],
        files={
            "skills/team-style/v2/team-style/z-last.md": b"# Last\n",
            "skills/team-style/v2/team-style/SKILL.md": VALID_SKILL_MD,
            "skills/team-style/v2/team-style/a-first.md": b"# First\n",
        },
    )
    approved = _approved_envelope(kit, [(f"skills.{fqn}", "create")])
    reg = FakeSkillRegistry()
    client = SimpleNamespace()
    reg.attach(client)

    published, skipped = sp.publish_skills(client, root, ENV, "c", approved_envelope=approved)
    assert published == [fqn] and skipped == []
    assert [c[0] for c in reg.calls] == ["get_skill", "create_skill", "upload", "upload", "upload", "finalize_skill"]
    uploaded_paths = [c[1] for c in reg.calls if c[0] == "upload"]
    assert uploaded_paths == [
        "/Skills/c/cap_skills_stable/team-style-v2/SKILL.md",
        "/Skills/c/cap_skills_stable/team-style-v2/a-first.md",
        "/Skills/c/cap_skills_stable/team-style-v2/z-last.md",
    ]
    assert all(c[3] is True for c in reg.calls if c[0] == "upload")
    assert reg.calls[-1] == ("finalize_skill", f"skills/{fqn}")
    assert reg.skills[f"skills/{fqn}"].finalize_time is not None

    # If finalize_skill leaves finalize_time unset, cap-deploy refuses and cleans up!
    reg_nofin = FakeSkillRegistry()
    reg_nofin.skip_finalize_timestamp = True
    reg_nofin.attach(client)
    with pytest.raises(sp.SkillPublishError, match="unset finalize_time"):
        sp.publish_skills(client, root, ENV, "c", approved_envelope=approved)


# ---- 4. End-to-end cap-deploy plan (report + envelope_sha256) and apply stage ordering ----


def test_cap_deploy_plan_and_apply_end_to_end_skill_publish_before_terraform_apply(kit_changes, tools, tmp_path, monkeypatch, capsys):
    """End-to-end proof through cap-deploy:
    - STAGES stays untouched;
    - plan records ('skills.<fqn>', 'create') in envelope_sha256 and renders human-readable changes.report() line;
    - apply publishes UC skill AFTER core deploys and BEFORE terraform apply writes coding-agent-config.json;
    - apply refuses if ('skills.<fqn>', 'create') is absent from the approved envelope."""
    kit = kit_changes
    assert kit["deploy"].STAGES == ["core", "admin", "terraform", "telemetry", "evals"]

    fqn = "c.cap_skills_stable.team-style-v1"
    cfg_bytes = (json.dumps({"skills": {"names": [fqn]}}, indent=2) + "\n").encode("utf-8")
    edits = {
        f"config/{ENV}/coding-agent-config.json": cfg_bytes,
        "skills/team-style/v1/team-style/SKILL.md": VALID_SKILL_MD,
        "skills/team-style/v1/team-style/refs/checklist.md": VALID_EXTRA_MD,
    }
    expected_bytes = len(VALID_SKILL_MD) + len(VALID_EXTRA_MD)
    expected_sha = kit["changes"].skill_content_sha256(
        [("SKILL.md", VALID_SKILL_MD), ("refs/checklist.md", VALID_EXTRA_MD)]
    )

    # 1. Run --mode plan --change and verify changes.report() + envelope_sha256
    cfg_dir = applied(tmp_path / "plan_cfg")
    chg_folder = draft(kit, "chg-skill-1")
    change_set(kit, chg_folder, cfg_dir, edits)
    ws_plan = Workspace(files={RECORD_AT: record(kit, environment=ENV, status="finished")})
    plan_client = Client(workspace=ws_plan)
    reg_plan = FakeSkillRegistry()
    reg_plan.attach(plan_client)
    plan_show = {
        "resource_changes": [{"address": "restful_resource.coding_agent_config", "change": {"actions": ["update"]}}],
        "planned_values": {"outputs": {"catalog_users": {"sensitive": False, "value": []}}},
    }
    plan_runner = Seeing(prod_values(kit["commit"]), show=plan_show)
    (tmp_path / "w_plan").mkdir()
    rc_plan, _, _ = deploy_run(
        kit,
        tools,
        "--env",
        ENV,
        "--config",
        str(cfg_dir),
        "--change",
        str(chg_folder),
        runner=plan_runner,
        client=plan_client,
        work_root=tmp_path / "w_plan",
    )
    assert rc_plan == 0
    plan_out = capsys.readouterr().out
    [change_step] = steps(plan_out, "change")
    assert any(
        fqn in line
        and "skills/team-style/v1/" in line
        and "2 files" in line
        and f"{expected_bytes} bytes" in line
        and f"sha256:{expected_sha}" in line
        for line in change_step["diff"]
    ), change_step["diff"]
    [splan_step] = steps(plan_out, "skills_plan")
    assert splan_step["digests"] == {fqn: expected_sha}
    [env_step] = steps(plan_out, "envelope")
    assert env_step["stages"]["terraform"] == [
        "update restful_resource.coding_agent_config",
        f"create skills.{fqn}",
    ]

    # 2. Run --mode apply WITHOUT ('skills.<fqn>', 'create') in the approved envelope -> MUST REFUSE before writes!
    unapproved_pairs = {
        "core": [("resources.schemas.cap_skills_stable", "create")],
        "admin": [],
        "terraform": [("restful_resource.coding_agent_config", "update")],
        "telemetry": [],
        "evals": [],
    }
    base_pair = (kit["anchor"], hashlib.sha256(kit["changes"].manifest({
        f"config/{ENV}/{n}": ("100644", (cfg_dir / n).read_bytes()) for n in kit["changes"].REQUIRED
    })).hexdigest())
    tree_pair = tuple(env_step["tree"])
    bad_env = kit["deploy"].envelope.envelope(kit["anchor"], base_pair, tree_pair, unapproved_pairs)

    argv_apply = [
        "--env", ENV, "--config", str(cfg_dir), "--mode", "apply",
        "--change-id", "chg-skill-1", "--plan-run", str(PLAN_RUN),
        "--approvers-group", GROUP, "--job-run", str(RUN),
    ]
    parsed_a = kit["deploy"].parse(["--release-zip", str(kit["zip"]), "--release", kit["anchor"], "--env", "dev", *argv_apply])

    def _run_apply_with_envelope(signed_step: dict, registry: FakeSkillRegistry):
        jobs = Jobs(parsed_a)
        jobs.runs[PLAN_RUN] = {
            "run_id": PLAN_RUN,
            "job_id": JOB,
            "status": {"state": "TERMINATED", "termination_details": {"code": "SUCCESS"}},
            "job_parameters": [{"name": "mode", "value": "plan"}, {"name": "change", "value": "chg-skill-1"}],
            "tasks": [{"run_id": PLAN_TASK}],
        }
        start_line = {"step": "start", "t": 0.1, "release": kit["anchor"], "env": ENV, "mode": "plan"}
        jobs.outputs[PLAN_TASK] = {
            "logs": "\n".join([json.dumps(start_line), json.dumps({"step": "envelope", "t": 9, **signed_step})])
        }
        ws = Workspace({RECORD_AT: record(kit, environment=ENV, status="finished", finished_at="2026-11-27T00:00:00Z")})
        monkeypatch.setattr(kit["deploy"].approvals, "check", lambda *a, **kw: (APPROVED, []))
        c = Client(workspace=ws)
        c.api_client.jobs = jobs
        registry.attach(c)

        order_log: list[str] = []
        orig_create = registry.create_skill
        orig_finalize = registry.finalize_skill

        def tracked_create(*a, **kw):
            order_log.append("uc_create_skill")
            return orig_create(*a, **kw)

        def tracked_finalize(*a, **kw):
            order_log.append("uc_finalize_skill")
            return orig_finalize(*a, **kw)

        c.ai_gateway.create_skill = tracked_create
        c.ai_gateway.finalize_skill = tracked_finalize

        class OrderRunner(Seeing):
            def __call__(self, cmd, env_vars, cwd, stdin=""):
                if cmd[:3] == ["databricks", "bundle", "deploy"] and Path(cwd).name == "core":
                    order_log.append("core_bundle_deploy")
                if cmd[:2] == ["terraform", "apply"]:
                    order_log.append("terraform_apply")
                return super().__call__(cmd, env_vars, cwd, stdin)

        core_plans = [
            bundle_plan_json({"resources.schemas.cap_skills_stable": "create"}),
            bundle_plan_json({"resources.schemas.cap_skills_stable": "skip"}),
        ]
        r = OrderRunner(
            apply_values(kit["commit"]),
            app=APP,
            show=plan_show,
            tf_plans=[2, 0],
            applies=[0],
            plans={"core": core_plans},
        )
        wdir = tmp_path / f"w_apply_{len(registry.calls)}"
        wdir.mkdir(exist_ok=True)
        rc = deploy_run(kit, tools, *argv_apply, runner=r, client=c, work_root=wdir)[0]
        return rc, order_log

    reg_unapproved = FakeSkillRegistry()
    with pytest.raises(SystemExit, match=f"beyond the approved envelope: create skills.{fqn}"):
        _run_apply_with_envelope(bad_env, reg_unapproved)
    assert [c[0] for c in reg_unapproved.calls] == ["get_skill"]  # zero UC writes!

    # 3. Run --mode apply WITH the signed envelope containing ('skills.<fqn>', 'create') + core schema create
    approved_pairs = {
        **unapproved_pairs,
        "core": [("resources.schemas.cap_skills_stable", "create")],
        "terraform": [("restful_resource.coding_agent_config", "update"), (f"skills.{fqn}", "create")],
    }
    good_env = kit["deploy"].envelope.envelope(kit["anchor"], base_pair, tree_pair, approved_pairs)
    reg_good = FakeSkillRegistry()
    capsys.readouterr()
    rc_apply, order_log = _run_apply_with_envelope(good_env, reg_good)
    apply_out = capsys.readouterr().out
    assert rc_apply == 0, apply_out
    # Core creates cap_skills_stable -> UC skill is created & finalized -> Terraform writes coding-agent-config.json!
    assert order_log == ["core_bundle_deploy", "uc_create_skill", "uc_finalize_skill", "terraform_apply"]
    [pub_step] = steps(apply_out, "skills_publish")
    assert pub_step["published"] == [fqn] and pub_step["already_published"] == []
    assert pub_step["digests"] == {fqn: expected_sha}
    assert pub_step["lines"] == [f"published skills.{fqn} (sha256:{expected_sha})"]
    assert f"sha256:{expected_sha}" in reg_good.skills[f"skills/{fqn}"].comment


def _ci_rows(client) -> list[tuple[str, str, str, str, str]]:
    if not client.api_client.statements:
        return []
    [body] = client.api_client.statements
    p = {x["name"]: x["value"] for x in body["parameters"]}
    count = sum(k.startswith("job") for k in p)
    return [(p[f"job{n}"], p[f"con{n}"], p[f"add{n}"], p[f"change{n}"], p[f"del{n}"]) for n in range(count)]


def test_fresh_install_no_data_first_skill_publish_and_ci_runs_rows(kit_changes, tools, tmp_path, monkeypatch):
    """Fresh install, no data + PR #324 ci_runs integration:
    - Version-0 fresh install (`install.json` finished with NO `inputs_digest`, zero prior `cap_obs/inputs/`,
      empty `{}` `coding-agent-config.json`, zero UC skills in `cap_skills_*`, zero prior `ci_runs` rows)
      cleanly plans & applies the very first `v1` skill and records `('skills', 'success', '', '', '')`
      (no plan counts) in `cap_obs.ci_runs`.
    - When UC skill publish fails (e.g. HTTP 501 Default Storage), `cap_obs.ci_runs` records
      `('skills', 'failure', '', '', '')` (no plan counts) and no stages after `skills`."""
    kit = kit_changes
    fqn = "c.cap_skills_stable.first-skill-v1"
    first_md = b"---\nname: first-skill\ndescription: First skill on a clean workspace install.\n---\n\n# First\n"
    cfg_bytes = (json.dumps({"skills": {"names": [fqn]}}, indent=2) + "\n").encode("utf-8")
    edits = {
        f"config/{ENV}/coding-agent-config.json": cfg_bytes,
        "skills/first-skill/v1/first-skill/SKILL.md": first_md,
    }
    cfg_dir = applied(tmp_path / "fresh_v0_cfg")
    chg_folder = draft(kit, "chg-fresh-1")
    body = change_set(kit, chg_folder, cfg_dir, edits)

    approved_pairs = {
        "core": [],
        "admin": [],
        "terraform": [("restful_resource.coding_agent_config", "update"), (f"skills.{fqn}", "create")],
        "telemetry": [],
        "evals": [],
    }
    base_pair = (body["base"]["release"], body["base"]["inputs"])
    tree_pair = (body["tree"]["release"], body["tree"]["inputs"])
    signed_step = kit["deploy"].envelope.envelope(kit["anchor"], base_pair, tree_pair, approved_pairs)

    argv_apply = [
        "--env", ENV, "--config", str(cfg_dir), "--mode", "apply",
        "--change-id", "chg-fresh-1", "--plan-run", str(PLAN_RUN),
        "--approvers-group", GROUP, "--job-run", str(RUN),
    ]
    parsed_a = kit["deploy"].parse(["--release-zip", str(kit["zip"]), "--release", kit["anchor"], "--env", "dev", *argv_apply])
    plan_show = {
        "resource_changes": [{"address": "restful_resource.coding_agent_config", "change": {"actions": ["update"]}}],
        "planned_values": {"outputs": {"catalog_users": {"sensitive": False, "value": []}}},
    }

    def _run_fresh_apply(registry: FakeSkillRegistry, tag: str):
        jobs = Jobs(parsed_a)
        jobs.runs[PLAN_RUN] = {
            "run_id": PLAN_RUN,
            "job_id": JOB,
            "status": {"state": "TERMINATED", "termination_details": {"code": "SUCCESS"}},
            "job_parameters": [{"name": "mode", "value": "plan"}, {"name": "change", "value": "chg-fresh-1"}],
            "tasks": [{"run_id": PLAN_TASK}],
        }
        start_line = {"step": "start", "t": 0.1, "release": kit["anchor"], "env": ENV, "mode": "plan"}
        jobs.outputs[PLAN_TASK] = {
            "logs": "\n".join([json.dumps(start_line), json.dumps({"step": "envelope", "t": 9, **signed_step})])
        }
        # Fresh version-0 install record: no inputs_digest, no applied_change!
        fresh_rec = record(kit, environment=ENV, status="finished", finished_at="2026-12-01T00:00:00Z")
        assert "inputs_digest" not in json.loads(fresh_rec)
        ws = Workspace({RECORD_AT: fresh_rec})
        monkeypatch.setattr(kit["deploy"].approvals, "check", lambda *a, **kw: ({**APPROVED, "change_id": "chg-fresh-1"}, []))
        c = Client(workspace=ws)
        c.api_client.jobs = jobs
        registry.attach(c)
        r = Seeing(apply_values(kit["commit"]), app=APP, show=plan_show, tf_plans=[2, 0], applies=[0])
        wdir = tmp_path / f"w_{tag}"
        wdir.mkdir()
        rc = deploy_run(kit, tools, *argv_apply, runner=r, client=c, work_root=wdir)[0]
        return rc, c

    # 1. Success on fresh v0 install -> records ("skills", "success", "", "", "") with no plan counts!
    reg_ok = FakeSkillRegistry()
    rc_ok, client_ok = _run_fresh_apply(reg_ok, "ok")
    assert rc_ok == 0
    assert _ci_rows(client_ok) == [
        ("core", "success", "0", "0", "0"),
        ("admin", "success", "0", "0", "0"),
        ("skills", "success", "", "", ""),
        ("terraform", "success", "0", "1", "0"),
        ("telemetry", "success", "0", "0", "0"),
        ("evals", "success", "0", "0", "0"),
    ]

    # 2. Failure during UC skill publish -> records ("skills", "failure", "", "", "") and stops before terraform!
    reg_fail = FakeSkillRegistry()
    reg_fail.fail_upload_exc = SdkNotImplemented("Default storage not supported", error_code="NOT_IMPLEMENTED")
    jobs_fail = Jobs(parsed_a)
    jobs_fail.runs[PLAN_RUN] = {
        "run_id": PLAN_RUN,
        "job_id": JOB,
        "status": {"state": "TERMINATED", "termination_details": {"code": "SUCCESS"}},
        "job_parameters": [{"name": "mode", "value": "plan"}, {"name": "change", "value": "chg-fresh-1"}],
        "tasks": [{"run_id": PLAN_TASK}],
    }
    start_line = {"step": "start", "t": 0.1, "release": kit["anchor"], "env": ENV, "mode": "plan"}
    jobs_fail.outputs[PLAN_TASK] = {
        "logs": "\n".join([json.dumps(start_line), json.dumps({"step": "envelope", "t": 9, **signed_step})])
    }
    ws_fail = Workspace({RECORD_AT: record(kit, environment=ENV, status="finished", finished_at="2026-12-01T00:00:00Z")})
    monkeypatch.setattr(kit["deploy"].approvals, "check", lambda *a, **kw: ({**APPROVED, "change_id": "chg-fresh-1"}, []))
    client_fail = Client(workspace=ws_fail)
    client_fail.api_client.jobs = jobs_fail
    reg_fail.attach(client_fail)
    runner_fail = Seeing(apply_values(kit["commit"]), app=APP, show=plan_show, tf_plans=[2, 0], applies=[0])
    (tmp_path / "w_fail").mkdir()
    with pytest.raises(SystemExit, match="gap 41"):
        deploy_run(kit, tools, *argv_apply, runner=runner_fail, client=client_fail, work_root=tmp_path / "w_fail")
    assert _ci_rows(client_fail) == [
        ("core", "success", "0", "0", "0"),
        ("admin", "success", "0", "0", "0"),
        ("skills", "failure", "", "", ""),
    ]


def test_changes_report_renders_skill_publish_line_directly(kit_changes):
    """changes.report() names exact UC skill FQN, source skills/<name>/v<N>/ folder, file count, byte total, and content SHA-256."""
    changes = kit_changes["changes"]
    base = {f"config/{ENV}/{n}": ("100644", b"{}\n") for n in changes.REQUIRED}
    fqn = "c.cap_skills_beta.team-style-v1"
    new = {
        **base,
        f"config/{ENV}/coding-agent-config.json": ("100644", json.dumps({"skills": {"names": [fqn]}}).encode("utf-8")),
        "skills/team-style/v1/team-style/SKILL.md": ("100644", VALID_SKILL_MD),
    }
    expected_sha = changes.skill_content_sha256([("SKILL.md", VALID_SKILL_MD)])
    diff = changes.report(base, new, ENV, kit_yaml=({"catalog": "c"}, {"catalog": "c"}))
    assert any(
        fqn in line
        and "skills/team-style/v1/" in line
        and "1 file," in line
        and f"{len(VALID_SKILL_MD)} bytes" in line
        and f"sha256:{expected_sha}" in line
        for line in diff
    ), diff


def test_skill_content_digest_changes_on_any_byte_or_filename_edit_and_shows_in_report_and_publish(kit_changes, sp, tmp_path):
    """Co-Owner 13:53Z #1: deterministic SHA-256 over sorted (rel_path, bytes) changes on any single-byte, filename,
    or file-boundary edit, and matches identically across changes.report(), ValidatedSkillBundle, and publish output."""
    changes = kit_changes["changes"]
    fqn = "c.cap_skills_stable.team-style-v1"
    base_tree = {f"config/{ENV}/{n}": ("100644", b"{}\n") for n in changes.REQUIRED}
    cfg_bytes = json.dumps({"skills": {"names": [fqn]}}).encode("utf-8")

    # Verify exact documented framing: sha256(concat of f"{rel_path}\0{len(data)}\0".encode("utf-8") + data)
    files_orig = [("SKILL.md", VALID_SKILL_MD), ("refs/checklist.md", VALID_EXTRA_MD)]
    expected_manual = hashlib.sha256(
        f"SKILL.md\0{len(VALID_SKILL_MD)}\0".encode("utf-8")
        + VALID_SKILL_MD
        + f"refs/checklist.md\0{len(VALID_EXTRA_MD)}\0".encode("utf-8")
        + VALID_EXTRA_MD
    ).hexdigest()
    assert changes.skill_content_sha256(files_orig) == expected_manual
    assert changes.skill_content_sha256(list(reversed(files_orig))) == expected_manual

    # Nested layout and root layout produce the exact same normalized digest
    root_nested = _make_kit_tree(
        tmp_path / "nested",
        skill_fqns=[fqn],
        files={
            "skills/team-style/v1/team-style/SKILL.md": VALID_SKILL_MD,
            "skills/team-style/v1/team-style/refs/checklist.md": VALID_EXTRA_MD,
        },
    )
    root_flat = _make_kit_tree(
        tmp_path / "flat",
        skill_fqns=[fqn],
        files={
            "skills/team-style/v1/SKILL.md": VALID_SKILL_MD,
            "skills/team-style/v1/refs/checklist.md": VALID_EXTRA_MD,
        },
    )
    b_nested = sp.validate_skill_source_dir(root_nested, "team-style", "v1")
    b_flat = sp.validate_skill_source_dir(root_flat, "team-style", "v1")
    assert b_nested.content_sha256 == expected_manual == b_flat.content_sha256

    # Single-byte edit in SKILL.md, single-byte edit in companion file, filename rename, and boundary shift all change digest
    variants = [
        {
            "skills/team-style/v1/team-style/SKILL.md": VALID_SKILL_MD[:-2] + b"?\n",
            "skills/team-style/v1/team-style/refs/checklist.md": VALID_EXTRA_MD,
        },
        {
            "skills/team-style/v1/team-style/SKILL.md": VALID_SKILL_MD,
            "skills/team-style/v1/team-style/refs/checklist.md": VALID_EXTRA_MD[:-2] + b"?\n",
        },
        {
            "skills/team-style/v1/team-style/SKILL.md": VALID_SKILL_MD,
            "skills/team-style/v1/team-style/refs/checklist2.md": VALID_EXTRA_MD,
        },
    ]
    seen_digests = {expected_manual}
    for idx, var_files in enumerate(variants):
        vroot = _make_kit_tree(tmp_path / f"var_{idx}", skill_fqns=[fqn], files=var_files)
        vbundle = sp.validate_skill_source_dir(vroot, "team-style", "v1")
        assert vbundle.content_sha256 not in seen_digests
        seen_digests.add(vbundle.content_sha256)

        # Both changes.report() and publish_skills record/show the exact digest
        new_tree = {
            **base_tree,
            f"config/{ENV}/coding-agent-config.json": ("100644", cfg_bytes),
            **{p: ("100644", d) for p, d in var_files.items()},
        }
        report_lines = changes.report(base_tree, new_tree, ENV, kit_yaml=({"catalog": "c"}, {"catalog": "c"}))
        assert any(f"publish skills.{fqn}" in ln and f"sha256:{vbundle.content_sha256}" in ln for ln in report_lines), report_lines

        reg = FakeSkillRegistry()
        client = SimpleNamespace()
        reg.attach(client)
        approved = _approved_envelope(kit_changes, [(f"skills.{fqn}", "create")])
        pub_digests: dict[str, str] = {}
        published, _ = sp.publish_skills(client, vroot, ENV, "c", approved_envelope=approved, digests_out=pub_digests)
        assert published == [fqn]
        assert pub_digests == {fqn: vbundle.content_sha256}
        assert sp.format_published_skill(fqn, pub_digests[fqn]) == f"published skills.{fqn} (sha256:{vbundle.content_sha256})"
        assert f"sha256:{vbundle.content_sha256}" in reg.skills[f"skills/{fqn}"].comment

    # Boundary-shift check: moving 1 byte across adjacent files changes digest
    d1 = changes.skill_content_sha256([("a.md", b"xy\n"), ("b.md", b"z\n")])
    d2 = changes.skill_content_sha256([("a.md", b"x\n"), ("b.md", b"yz\n")])
    assert d1 != d2


@pytest.mark.parametrize(
    ("name_label", "char", "expected_escape"),
    [
        ("ZWJ", "\u200d", "<U+200D>"),
        ("ZWNJ", "\u200c", "<U+200C>"),
        ("LRM", "\u200e", "<U+200E>"),
        ("RLM", "\u200f", "<U+200F>"),
        ("ZWSP", "\u200b", "<U+200B>"),
        ("WJ", "\u2060", "<U+2060>"),
        ("SHY", "\u00ad", "<U+00AD>"),
    ],
)
def test_all_seven_allowed_invisible_chars_accepted_and_shown_escaped_in_approval_text(
    kit_changes, sp, tools, tmp_path, capsys, name_label, char, expected_escape
):
    """Co-Owner 13:53Z #2: 'allowed but visible' — each of the 7 allowed invisible characters
    (ZWJ U+200D, ZWNJ U+200C, LRM U+200E, RLM U+200F, ZWSP U+200B, WJ U+2060, SHY U+00AD) is accepted by skill
    validation AND rendered escaped as <U+XXXX> in the approval text / change report with zero raw invisible chars."""
    kit = kit_changes
    changes = kit["changes"]
    fqn = "c.cap_skills_stable.team-style-v1"
    skill_md = (
        "---\n"
        "name: team-style\n"
        "description: ok\n"
        "---\n\n"
        f"# Team style ({name_label})\n\n"
        f"Example token a{char}b in skill instructions.\n"
    ).encode("utf-8")

    root = _make_kit_tree(
        tmp_path / f"inv_{name_label}",
        skill_fqns=[fqn],
        files={"skills/team-style/v1/team-style/SKILL.md": skill_md},
    )
    bundle = sp.validate_skill_source_dir(root, "team-style", "v1")
    assert bundle.total_bytes == len(skill_md)

    # Verify through cap-deploy --mode plan --change (the exact approval diff surface read by bootstrap.py & Command Center)
    cfg_dir = applied(tmp_path / f"cfg_{name_label}")
    chg_folder = draft(kit, f"chg-inv-{name_label.lower()}")
    cfg_bytes = (json.dumps({"skills": {"names": [fqn]}}, indent=2) + "\n").encode("utf-8")
    change_set(
        kit,
        chg_folder,
        cfg_dir,
        {
            f"config/{ENV}/coding-agent-config.json": cfg_bytes,
            "skills/team-style/v1/team-style/SKILL.md": skill_md,
        },
    )
    ws_plan = Workspace(files={RECORD_AT: record(kit, environment=ENV, status="finished")})
    plan_client = Client(workspace=ws_plan)
    reg = FakeSkillRegistry()
    reg.attach(plan_client)
    plan_show = {
        "resource_changes": [{"address": "restful_resource.coding_agent_config", "change": {"actions": ["update"]}}],
        "planned_values": {"outputs": {"catalog_users": {"sensitive": False, "value": []}}},
    }
    wdir = tmp_path / f"w_inv_{name_label}"
    wdir.mkdir()
    capsys.readouterr()
    rc, _, _ = deploy_run(
        kit,
        tools,
        "--env",
        ENV,
        "--config",
        str(cfg_dir),
        "--change",
        str(chg_folder),
        runner=Seeing(prod_values(kit["commit"]), show=plan_show),
        client=plan_client,
        work_root=wdir,
    )
    assert rc == 0
    plan_out = capsys.readouterr().out
    [change_step] = steps(plan_out, "change")
    diff_lines = change_step["diff"]
    joined = "\n".join(diff_lines)

    assert char not in joined, f"raw invisible char {expected_escape} leaked unescaped into approval diff"
    assert f"a{expected_escape}b" in joined, diff_lines
    skill_file_lines = [ln for ln in diff_lines if ln.startswith("add skills/team-style/v1/team-style/SKILL.md")]
    publish_lines = [ln for ln in diff_lines if ln.startswith(f"publish skills.{fqn}")]
    assert len(skill_file_lines) == 1 and expected_escape in skill_file_lines[0] and "invisible Unicode" in skill_file_lines[0]
    assert len(publish_lines) == 1 and expected_escape in publish_lines[0] and f"sha256:{bundle.content_sha256}" in publish_lines[0]
    assert changes.escape_skill_invisible_text(f"x{char}y") == f"x{expected_escape}y"


def test_sdk_files_api_list_and_download_hit_fs_skills_paths_without_rewriting():
    """Verify databricks-sdk==0.168.0 FilesAPI.list_directory_contents and FilesAPI.download preserve /Skills/... paths."""
    recorded: list[tuple] = []

    class FakeApiClient:
        _cfg = SimpleNamespace(workspace_id="12345")

        def do(self, method, path, query=None, headers=None, data=None, response_headers=None, raw=False):
            recorded.append((method, path, query, raw))
            if path.startswith("/api/2.0/fs/directories/"):
                return {
                    "contents": [
                        {
                            "name": "SKILL.md",
                            "path": "/Skills/cat/cap_skills_stable/team-style-v1/SKILL.md",
                            "is_directory": False,
                            "file_size": len(VALID_SKILL_MD),
                        }
                    ]
                }
            return {"contents": io.BytesIO(VALID_SKILL_MD), "content-length": str(len(VALID_SKILL_MD))}

    files_api = FilesAPI(FakeApiClient())
    entries = list(files_api.list_directory_contents("/Skills/cat/cap_skills_stable/team-style-v1"))
    assert len(entries) == 1 and entries[0].name == "SKILL.md" and not entries[0].is_directory
    dl = files_api.download("/Skills/cat/cap_skills_stable/team-style-v1/SKILL.md")
    assert dl.contents.read() == VALID_SKILL_MD
    assert recorded == [
        ("GET", "/api/2.0/fs/directories/Skills/cat/cap_skills_stable/team-style-v1", {}, False),
        ("GET", "/api/2.0/fs/files/Skills/cat/cap_skills_stable/team-style-v1/SKILL.md", None, True),
    ]


def test_skill_docs_explain_no_unpublish_and_rollback():
    """Co-Owner 13:53Z #4 + 17:52Z #4: skill docs state clearly that published skill versions cannot be unpublished,
    how to roll back, and how per-file manifest SHA-256s differ from the bundle content digest."""
    repo = Path(__file__).resolve().parents[2]
    for rel in ("skills/README.md", ".agents/skills/kit-admin/change.md", "docs/admin-playbook.md"):
        text = re.sub(r"\s+", " ", (repo / rel).read_text(encoding="utf-8").lower())
        assert "cannot be unpublished" in text, rel
        assert "coding-agent-config.json" in text, rel
        assert "earlier version" in text, rel
        assert "v<n+1>" in text, rel

    readme = re.sub(r"\s+", " ", (repo / "skills/README.md").read_text(encoding="utf-8").lower())
    assert "files_manifest" in readme
    assert "per-file" in readme
    assert "bundle content digest" in readme
    assert "differs from" in readme


def test_escape_skill_invisible_text_matches_shared_display_escape_fixture_and_all_extra_cf(kit_changes, sp):
    """Co-Owner 17:52Z Fix #2 & #3: escape_skill_invisible_text escapes EVERY character in
    Default_Ignorable_Code_Point ∪ Cf ∪ Co ∪ Cc against shared display-escape-cases.json PLUS
    U+061C, U+2061..U+2064, U+206A..U+206F, U+FFF9..U+FFFB, and U+180E."""
    changes = kit_changes["changes"]
    fixture = json.loads((HARBOR_FIXTURES / "display-escape-cases.json").read_text(encoding="utf-8"))

    for case in fixture["multiline_cases"]:
        raw = case["input"]
        assert changes.skill_invisible_codes(raw) == case["expected_codes"], case["name"]
        assert changes.escape_skill_invisible_text(raw, multiline=True) == case["expected_escaped"], case["name"]
        assert sp.escape_skill_invisible_text(raw, multiline=True) == case["expected_escaped"], case["name"]

    for case in fixture["inline_cases"]:
        assert changes.escape_skill_invisible_text(case["input"], inline=True) == case["expected"], case["name"]
        assert sp.escape_skill_invisible_text(case["input"], inline=True) == case["expected"], case["name"]

    extra_cf_codepoints = [
        0x061C,  # Arabic Letter Mark
        0x2061, 0x2062, 0x2063, 0x2064,  # Invisible math operators
        0x206A, 0x206B, 0x206C, 0x206D, 0x206E, 0x206F,  # Deprecated format characters
        0xFFF9, 0xFFFA, 0xFFFB,  # Interlinear annotations
        0x180E,  # Mongolian vowel separator
    ]
    for cp in extra_cf_codepoints:
        ch = chr(cp)
        expected = f"<U+{cp:04X}>"
        assert changes.is_skill_invisible_char(ch) is True, expected
        assert changes.skill_invisible_codes(f"pre{ch}post\n") == [f"U+{cp:04X}"]
        assert changes.escape_skill_invisible_text(f"pre{ch}post\n") == f"pre{expected}post\n"
        assert sp.escape_skill_invisible_text(f"pre\t{ch}\npost", inline=True) == f"pre {expected} post"


def test_unified_skill_text_rule_matches_shared_skill_text_fixture_and_escapes_in_report_and_publish(
    kit_changes, sp, tools, tmp_path, monkeypatch, capsys
):
    """Co-Owner 17:52Z Fix #1, #2, #3 (kills mutant E1):
    - Every refused case in tests/harbor/fixtures/skill-text-cases.json is rejected by skills_publish with exact
      expected_codepoint and 1-based expected_line.
    - Every allowed case in tests/harbor/fixtures/skill-text-cases.json passes validation AND has every invisible
      character visibly escaped as <U+XXXX> in BOTH changes.report() (approval text) AND skills_publish output
      (format_published_skill / publish_skills lines_out / cap-deploy skills_publish step)."""
    kit = kit_changes
    changes = kit["changes"]
    fixture = json.loads((HARBOR_FIXTURES / "skill-text-cases.json").read_text(encoding="utf-8"))
    assert len(fixture["allowed"]) >= 11
    assert len(fixture["refused"]) >= 40

    base_tree = {f"config/{ENV}/{n}": ("100644", b"{}\n") for n in changes.REQUIRED}

    for idx, case in enumerate(fixture["allowed"]):
        cid = case["id"]
        sname = case["skill_name"]
        fqn = f"c.cap_skills_stable.{sname}-v1"
        raw_bytes = case["text"].encode("utf-8")
        rel_skill = f"skills/{sname}/v1/{sname}/SKILL.md"

        root = _make_kit_tree(tmp_path / f"allow_{idx}_{cid}", skill_fqns=[fqn], files={rel_skill: raw_bytes})
        bundle = sp.validate_skill_source_dir(root, sname, "v1")
        assert bundle.name == sname

        # 1. Approval diff text (changes.report) escapes every invisible char as <U+XXXX> with zero raw invisible chars
        cfg_bytes = json.dumps({"skills": {"names": [fqn]}}).encode("utf-8")
        new_tree = {
            **base_tree,
            f"config/{ENV}/coding-agent-config.json": ("100644", cfg_bytes),
            rel_skill: ("100644", raw_bytes),
        }
        diff_lines = changes.report(base_tree, new_tree, ENV, kit_yaml=({"catalog": "c"}, {"catalog": "c"}))
        diff_joined = "\n".join(diff_lines)

        # 2. Publish output (skills_publish.publish_skills lines_out & format_published_skill) also escapes every invisible char
        reg = FakeSkillRegistry()
        client = SimpleNamespace()
        reg.attach(client)
        approved = _approved_envelope(kit, [(f"skills.{fqn}", "create")])
        pub_digests: dict[str, str] = {}
        pub_lines: list[str] = []
        published, skipped = sp.publish_skills(
            client, root, ENV, "c", approved_envelope=approved, digests_out=pub_digests, lines_out=pub_lines
        )
        assert published == [fqn] and skipped == []
        assert len(pub_lines) == 1
        pub_line = pub_lines[0]
        assert pub_line == sp.format_published_skill(fqn, bundle.content_sha256, bundle.files)

        expected_codes = case["expected_invisible"]
        assert changes.skill_invisible_codes(case["text"]) == expected_codes, cid
        for code in expected_codes:
            cp = int(code[2:], 16)
            raw_ch = chr(cp)
            escaped_tok = f"<{code}>"
            assert raw_ch not in diff_joined, f"{cid}: raw {code} leaked unescaped into changes.report()"
            assert raw_ch not in pub_line, f"{cid}: raw {code} leaked unescaped into publish_skills output"
            assert escaped_tok in diff_joined, f"{cid}: {escaped_tok} missing from changes.report(): {diff_lines}"
            assert escaped_tok in pub_line, f"{cid}: {escaped_tok} missing from publish_skills output: {pub_line}"
        if not expected_codes:
            assert "invisible Unicode" not in diff_joined, cid
            assert "invisible Unicode" not in pub_line, cid

    for idx, case in enumerate(fixture["refused"]):
        cid = case["id"]
        sname = case["skill_name"]
        fqn = f"c.cap_skills_stable.{sname}-v1"
        raw_bytes = case["text"].encode("utf-8")
        rel_skill = f"skills/{sname}/v1/{sname}/SKILL.md"

        # Direct _find_forbidden_skill_char parity check
        found = sp._find_forbidden_skill_char(case["text"], allow_newlines_and_tabs=True)
        assert found == (case["expected_codepoint"], case["expected_line"]), f"{cid}: got {found}"

        # End-to-end validation refusal check
        root = _make_kit_tree(tmp_path / f"refuse_{idx}_{cid}", skill_fqns=[fqn], files={rel_skill: raw_bytes})
        with pytest.raises(sp.SkillPublishError) as exc_info:
            sp.validate_skill_source_dir(root, sname, "v1")
        msg = str(exc_info.value)
        assert case["expected_codepoint"] in msg, f"{cid}: expected {case['expected_codepoint']} in {msg!r}"
        assert f"line {case['expected_line']}:" in msg, f"{cid}: expected line {case['expected_line']} in {msg!r}"

    # Verify end-to-end cap-deploy --mode apply skills_publish step lines also escape sneaky Cf (e.g. U+061C & U+2061)
    sneaky_fqn = "c.cap_skills_stable.sneaky-cf-v1"
    sneaky_md = (
        "---\n"
        "name: sneaky-cf\n"
        'description: "Sneaky Cf visibility proof"\n'
        "---\n\n"
        "# Check\n\n"
        "Arabic mark\u061cand math\u2061and annotation\ufff9and mvs\u180ehere.\n"
    ).encode("utf-8")
    cfg_dir = applied(tmp_path / "sneaky_cfg")
    chg_folder = draft(kit, "chg-sneaky-1")
    cfg_bytes = (json.dumps({"skills": {"names": [sneaky_fqn]}}, indent=2) + "\n").encode("utf-8")
    body = change_set(
        kit,
        chg_folder,
        cfg_dir,
        {
            f"config/{ENV}/coding-agent-config.json": cfg_bytes,
            "skills/sneaky-cf/v1/sneaky-cf/SKILL.md": sneaky_md,
        },
    )
    approved_pairs = {
        "core": [],
        "admin": [],
        "terraform": [("restful_resource.coding_agent_config", "update"), (f"skills.{sneaky_fqn}", "create")],
        "telemetry": [],
        "evals": [],
    }
    signed_step = kit["deploy"].envelope.envelope(
        kit["anchor"],
        (body["base"]["release"], body["base"]["inputs"]),
        (body["tree"]["release"], body["tree"]["inputs"]),
        approved_pairs,
    )
    argv_apply = [
        "--env", ENV, "--config", str(cfg_dir), "--mode", "apply",
        "--change-id", "chg-sneaky-1", "--plan-run", str(PLAN_RUN),
        "--approvers-group", GROUP, "--job-run", str(RUN),
    ]
    parsed_a = kit["deploy"].parse(["--release-zip", str(kit["zip"]), "--release", kit["anchor"], "--env", "dev", *argv_apply])
    jobs = Jobs(parsed_a)
    jobs.runs[PLAN_RUN] = {
        "run_id": PLAN_RUN,
        "job_id": JOB,
        "status": {"state": "TERMINATED", "termination_details": {"code": "SUCCESS"}},
        "job_parameters": [{"name": "mode", "value": "plan"}, {"name": "change", "value": "chg-sneaky-1"}],
        "tasks": [{"run_id": PLAN_TASK}],
    }
    start_line = {"step": "start", "t": 0.1, "release": kit["anchor"], "env": ENV, "mode": "plan"}
    jobs.outputs[PLAN_TASK] = {
        "logs": "\n".join([json.dumps(start_line), json.dumps({"step": "envelope", "t": 9, **signed_step})])
    }
    monkeypatch.setattr(kit["deploy"].approvals, "check", lambda *a, **kw: ({**APPROVED, "change_id": "chg-sneaky-1"}, []))
    apply_client = Client(workspace=Workspace({RECORD_AT: record(kit, environment=ENV, status="finished", finished_at="2026-12-01T00:00:00Z")}))
    apply_client.api_client.jobs = jobs
    reg_sneaky = FakeSkillRegistry()
    reg_sneaky.attach(apply_client)
    plan_show = {
        "resource_changes": [{"address": "restful_resource.coding_agent_config", "change": {"actions": ["update"]}}],
        "planned_values": {"outputs": {"catalog_users": {"sensitive": False, "value": []}}},
    }
    (tmp_path / "w_sneaky").mkdir()
    capsys.readouterr()
    rc_sneaky, _, _ = deploy_run(
        kit,
        tools,
        *argv_apply,
        runner=Seeing(apply_values(kit["commit"]), app=APP, show=plan_show, tf_plans=[2, 0], applies=[0]),
        client=apply_client,
        work_root=tmp_path / "w_sneaky",
    )
    apply_out = capsys.readouterr().out
    assert rc_sneaky == 0, apply_out
    [pub_step] = steps(apply_out, "skills_publish")
    [pub_summary_line] = pub_step["lines"]
    for tok in ("<U+061C>", "<U+2061>", "<U+FFF9>", "<U+180E>"):
        assert tok in pub_summary_line, pub_summary_line
    for raw_ch in ("\u061c", "\u2061", "\ufff9", "\u180e"):
        assert raw_ch not in pub_summary_line


def test_fresh_install_no_data_no_skills_configured_makes_zero_uc_calls(kit_changes, sp, tools, tmp_path, monkeypatch, capsys):
    """Fresh install, no data: version-0 install with no inputs_digest, no skills/ overlay folder, and no skills key in
    coding-agent-config.json makes zero ai_gateway/files calls and adds zero skills.* envelope entries in plan & apply."""
    kit = kit_changes
    cfg_dir = applied(tmp_path / "fresh_cfg")
    # Client intentionally has NO ai_gateway or files attributes at all (like a fresh install with zero skills configured).
    fresh_root = _make_kit_tree(tmp_path / "fresh_tree", skill_fqns=None, files=None)
    bare_client = SimpleNamespace()
    assert sp.plan_skills(bare_client, fresh_root, ENV, "c") == ([], [])
    empty_env = _approved_envelope(kit, [])
    assert sp.publish_skills(bare_client, fresh_root, ENV, "c", approved_envelope=empty_env) == ([], [])

    chg_folder = draft(kit, "chg-fresh-1")
    change_set(kit, chg_folder, cfg_dir, {f"config/{ENV}/client.json": b'{"fresh": true}\n'})
    ws_fresh = Workspace(files={RECORD_AT: record(kit, environment=ENV, status="finished")})  # version 0: no inputs_digest
    plan_show = {
        "resource_changes": [],
        "planned_values": {"outputs": {"catalog_users": {"sensitive": False, "value": []}}},
    }
    (tmp_path / "w_fresh_plan").mkdir()
    rc_plan, _, _ = deploy_run(
        kit,
        tools,
        "--env",
        ENV,
        "--config",
        str(cfg_dir),
        "--change",
        str(chg_folder),
        runner=Seeing(prod_values(kit["commit"]), show=plan_show),
        client=Client(workspace=ws_fresh),
        work_root=tmp_path / "w_fresh_plan",
    )
    assert rc_plan == 0
    plan_out = capsys.readouterr().out
    assert steps(plan_out, "skills_plan") == []
    [env_step] = steps(plan_out, "envelope")
    assert env_step["stages"]["terraform"] == []

    # Apply on fresh version-0 install also completes with zero UC skill API calls and zero skills_publish steps.
    argv_apply = [
        "--env", ENV, "--config", str(cfg_dir), "--mode", "apply",
        "--change-id", "chg-fresh-1", "--plan-run", str(PLAN_RUN),
        "--approvers-group", GROUP, "--job-run", str(RUN),
    ]
    parsed_a = kit["deploy"].parse(["--release-zip", str(kit["zip"]), "--release", kit["anchor"], "--env", "dev", *argv_apply])
    jobs = Jobs(parsed_a)
    jobs.runs[PLAN_RUN] = {
        "run_id": PLAN_RUN,
        "job_id": JOB,
        "status": {"state": "TERMINATED", "termination_details": {"code": "SUCCESS"}},
        "job_parameters": [{"name": "mode", "value": "plan"}, {"name": "change", "value": "chg-fresh-1"}],
        "tasks": [{"run_id": PLAN_TASK}],
    }
    start_line = {"step": "start", "t": 0.1, "release": kit["anchor"], "env": ENV, "mode": "plan"}
    printed_env = {k: v for k, v in env_step.items() if k not in ("step", "t")}
    jobs.outputs[PLAN_TASK] = {
        "logs": "\n".join([json.dumps(start_line), json.dumps({"step": "envelope", "t": 9, **printed_env})])
    }
    monkeypatch.setattr(kit["deploy"].approvals, "check", lambda *a, **kw: (APPROVED, []))
    apply_client = Client(workspace=Workspace({RECORD_AT: record(kit, environment=ENV, status="finished", finished_at="2026-11-27T00:00:00Z")}))
    apply_client.api_client.jobs = jobs
    (tmp_path / "w_fresh_apply").mkdir()
    rc_apply, _, _ = deploy_run(
        kit,
        tools,
        *argv_apply,
        runner=Seeing(apply_values(kit["commit"]), app=APP, show=plan_show, tf_plans=[0, 0], applies=[]),
        client=apply_client,
        work_root=tmp_path / "w_fresh_apply",
    )
    apply_out = capsys.readouterr().out
    assert rc_apply == 0, apply_out
    assert steps(apply_out, "skills_publish") == []


def test_e4_lone_variation_selector_u_fe00_escaped_in_publish_report_and_preview(sp):
    """Ext 5 E4 fold-in (2026-12-01 21:32Z): a single U+FE00 variation selector (allowed in skill text)
    is visibly escaped as <U+FE00> in both changes.report() publish output and format_published_skill() preview
    via Finding 0's shared pinned Unicode 15.1 helper."""
    fqn = "c.cap_skills_stable.team-style-v1"
    skill_bytes = b"---\nname: team-style\ndescription: ok\n---\n\nCheck a\xef\xb8\x80b.\n"
    assert "\ufe00" in skill_bytes.decode("utf-8")

    applied: dict = {
        f"config/{ENV}/coding-agent-config.json": ("100644", b'{"skills": {"names": []}}\n'),
    }
    new: dict = {
        f"config/{ENV}/coding-agent-config.json": ("100644", json.dumps({"skills": {"names": [fqn]}}).encode("utf-8")),
        "skills/team-style/v1/team-style/SKILL.md": ("100644", skill_bytes),
    }
    report_lines = sp.changes.report(applied, new, ENV, kit_yaml=({"catalog": "c"}, {"catalog": "c"}))
    pub_lines = [line for line in report_lines if line.startswith(f"publish skills.{fqn}")]
    assert len(pub_lines) == 1, report_lines
    assert "<U+FE00>" in pub_lines[0]
    assert "Check a<U+FE00>b." in pub_lines[0]

    bundle_files = [("SKILL.md", skill_bytes)]
    sha = sp.skill_content_sha256(bundle_files)
    preview = sp.format_published_skill(fqn, sha, bundle_files)
    assert "<U+FE00>" in preview
    assert "Check a<U+FE00>b." in preview
