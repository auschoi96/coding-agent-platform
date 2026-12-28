"""Preflight and evidence checks for isolated native harness measurements."""

import hashlib
import json
import re
import tomllib
from pathlib import Path

from cap_harbor import arms, plain_yaml


def validate_context(a, candidate, kind: str) -> None:
    if kind != "measurement" or a.shipped_components != "none" or a.variant != "study:explicit-components":
        raise ValueError("native candidates require a sealed study measurement with shipped_components=none")
    if not a.suite or a.dataset or a.task_path or a.include:
        raise ValueError("native candidates require a local study suite")
    if not a.policy_tier or a.claude_settings or a.command_allow_apt_venv:
        raise ValueError("native candidates require the policy tier without driver overlays")
    if candidate.runtime_image and arms.image_schema(candidate.runtime_image) != a.image_schema:
        raise ValueError("runtime_image is outside the Job's trusted image_schema")
    if candidate.reader_pair:
        table = re.fullmatch(r"([a-z0-9_]{1,255})\.cap_evals\.harbor_trials", a.results_table or "")
        if a.ontology_access:
            raise ValueError("--ontology-access must be empty for paired readers")
        if (not table or not re.fullmatch(r"job-[1-9][0-9]{0,18}", a.run_id)
                or a.skills or a.mcp_servers or a.allow_fallback_route or not a.trial_client_id.strip()
                or not 1 <= a.attempts <= 5 or not 1 <= a.n_concurrent <= 4):
            raise ValueError("paired readers require a Studio measurement Job without component or access overrides")
        catalog = table[1]
        if a.agent == "codex":
            if a.model != f"openai/{catalog}.cap_gateway.coding_astra" or a.agent_kwarg != ["reasoning_effort=high"]:
                raise ValueError("paired Codex readers require coding_astra with high reasoning effort")
        elif a.model != f"anthropic/{catalog}.cap_gateway.coding_default":
            raise ValueError("paired Claude Code readers require the approved Claude service")
    if a.agent == "claude-code":
        if a.agent_kwarg or a.codex_config or a.codex_model_catalog:
            raise ValueError("unexpected Claude Code driver overrides")
        claude_tools(a.policy_tier_kwarg, candidate.mcp_tools)
    elif a.agent == "codex":
        if (a.policy_tier_kwarg or a.developer_settings or len(a.agent_kwarg) > 1
                or any(not re.fullmatch(r"reasoning_effort=(minimal|low|medium|high|xhigh|none)", v) for v in a.agent_kwarg)):
            raise ValueError("unexpected Codex driver overrides")
    else:
        raise ValueError("unsupported native harness")


def claude_tools(kwargs: list[str], tools: str) -> list[str]:
    """The tier must default-deny everything outside its built-ins and the named MCP tools."""
    allowed = [v for v in kwargs if v.startswith("allowed_tools=")]
    builtins = {"Bash", "Read", "Edit", "Write", "Glob", "Grep", "NotebookEdit", "TodoWrite", "Agent", "WebFetch", "Skill"}
    if (len(kwargs) != 2 or "permission_mode=dontAsk" not in kwargs or len(allowed) != 1
            or not set(allowed[0].removeprefix("allowed_tools=").split(",")) <= builtins):
        raise ValueError("native Claude Code requires dontAsk and one built-in allowed_tools list")
    if not tools:
        return kwargs
    if tools != arms.ONTOLOGY_TOOLS:
        raise ValueError("unexpected mcp_tools")
    server = arms.ONTOLOGY_SERVER.replace(".", "-")
    suffix = "".join(f",mcp__{server}__{tool}" for tool in tools.split(","))
    return [v + suffix if v == allowed[0] else v for v in kwargs]


def validate_settings(agent: str, dirs: list[str]) -> None:
    """Reject additional permissions from published settings that could widen the trial."""
    if agent == "codex":
        for folder in dirs:
            path = Path(folder) / "config.toml"
            if path.is_file() and tomllib.loads(path.read_text()).get("mcp_servers"):
                raise ValueError("Codex config.toml adds MCP servers to the study")
        return
    managed_only = False
    for folder in dirs:
        for path in sorted(Path(folder).glob("*.json")):
            doc = json.loads(path.read_text())
            if ((doc.get("permissions") or {}).get("allow") or doc.get("managedMcpServers")
                    or doc.get("allowManagedPermissionRulesOnly") is not None):
                raise ValueError("additional Claude Code permissions are unsupported for native studies")
            if "allowManagedMcpServersOnly" in doc:
                managed_only = doc["allowManagedMcpServersOnly"] is True
    if not managed_only:
        raise ValueError("native Claude Code requires allowManagedMcpServersOnly")


def write_claude_permissions(out: Path, kwargs: list[str]) -> None:
    # With managed-only rules, Claude ignores project/user grants AND --allowedTools.
    # Mirror the exact tier + scoped list here (docs/evidence/m2-claude-tiers.md).
    allowed = next(v.removeprefix("allowed_tools=") for v in kwargs if v.startswith("allowed_tools="))
    policy = {"allowManagedPermissionRulesOnly": True, "permissions": {"allow": allowed.split(",")}}
    with (out / "59-native-permissions.json").open("x") as f:
        json.dump(policy, f, indent=2)


def check_matching_settings(control, candidate) -> None:
    """A concurrent change to the published client files must not become another delta."""
    def common(plan):
        files = {}
        for directory in plan.settings_dirs:
            for path in Path(directory).iterdir():
                if not path.is_file():
                    continue
                key = path.relative_to(plan.local_out)
                if candidate.arm.mcp_tools and not candidate.arm.reader_pair:
                    if path.name in ("57-trial-mcp.json", "59-native-permissions.json"):
                        continue  # Generated solely from the validated server and tool lists.
                    if path.name in ("requirements.toml", "managed_config.toml"):
                        doc = tomllib.loads(path.read_text())
                        doc.pop("mcp_servers", None)
                        files[key] = doc
                        continue
                files[key] = path.read_bytes()
        return files

    if common(control) != common(candidate):
        raise ValueError("published settings changed between native study arms")


def check_evidence(root: Path, arm: arms.Arm, *, verify_codex_sql=False, controlled_query=False) -> None:
    """A missing setup receipt must never reach the results table as a valid reward."""
    from harbor.models.trial.result import TrialResult

    settings = arm.native_settings()
    for path in root.glob("*/*/result.json"):
        result = TrialResult.model_validate_json(path.read_text())
        if not arm.reader_pair and not result.reward_valid:
            continue
        kwargs = result.config.environment.kwargs
        if any(kwargs.get(k) != v for k, v in settings.items()):
            raise ValueError("missing or mismatched native study setup evidence")
        if arm.reader_pair:
            from cap_harbor.databricks_sandbox import pinned_reader_service

            # Even failed setup attempts carry the requested configuration.
            # They can lack a receipt, but cannot be attributed to another arm.
            if (kwargs.get("trial_run_id") != arm.run_id or kwargs.get("trial_arm") != arm.name
                    or not pinned_reader_service(kwargs.get("mcp_servers"))
                    or any(kwargs.get(k) for k in ("runtime_image", "sdk_package", "absent_sdk_package", "ontology_control"))):
                raise ValueError("mismatched paired reader trial")
        if not result.reward_valid:
            continue
        expected = {"arm": arm.name, "trial": result.trial_name}
        if verify_codex_sql:
            expected["codex_sql_verified"] = True
        if controlled_query:
            from cap_harbor.reader_tool import DIGEST, MCP_TOOLS, VERSION

            expected["controlled_query"] = {"version": VERSION, "client": DIGEST, "enabled_tools": list(MCP_TOOLS)}
        if package := arm.sdk_package or arm.absent_sdk_package:
            expected.update(runtime_image=arm.runtime_image or "default", sdk_package=package,
                            sdk_status="present" if arm.sdk_package else "absent")
        elif arm.mcp_tools:
            expected.update(mcp_servers=list(arm.mcp_servers), mcp_tools=arm.mcp_tools, tools_list_verified=True)
        else:
            expected.update(mcp_servers=[])
        receipt = path.with_name("runtime-evidence.json")
        if (not receipt.is_file() or receipt.is_symlink() or
                json.dumps(json.loads(receipt.read_text()), sort_keys=True) != json.dumps(expected, sort_keys=True)):
            raise ValueError("missing or mismatched native study setup evidence")


def check_reader_rows(rows: list[dict], a, host: str, tasks: dict[str, str], canaries: set[str]) -> None:
    """Check every attempt, including invalid rewards and exclusions, before publishing either side."""
    server = arms.ONTOLOGY_SERVER
    mcp = [f"{server.replace('.', '-')}={host}/ai-gateway/mcp-services/{server}"]
    expected = {(i, name, checksum) for i in range(1, a.attempts + 1) for name, checksum in tasks.items()}
    observed = set()
    for row in rows:
        if (row["harness"] != a.agent or not row["harness_version"] or row["model"] not in (a.model, a.model.split("/", 1)[1])
                or row["reasoning_effort"] != ("high" if a.agent == "codex" else None)
                or row["skills"] or row["mcp_servers"] != mcp or not row["policy_digest"]
                or row["suite_digest"] != a.study_suite_digest.strip().lower()):
            raise ValueError("Unexpected paired reader trial setup")
        if row["task_name"] not in canaries:
            observed.add((row["round_id"], row["task_name"], row["task_checksum"]))
    if not expected or observed != expected:
        raise ValueError("Paired reader trials do not match the sealed tasks and rounds")


def validate_suite(code_dir: Path, suite: str, expected_digest: str, is_canary, *,
                   paired: bool = False) -> dict[str, tuple[str, str, str]] | dict[str, str]:
    """Return tagged cases for tool studies or every sealed non-canary task checksum for a reader comparison."""
    import yaml
    from harbor.models.task.task import Task

    from cap_harbor.databricks_sandbox import native_replay_plan

    raw = (code_dir / suite).read_text()
    if plain_yaml.problems(raw):
        raise ValueError("native study suite must be plain YAML")
    doc = yaml.safe_load(raw)
    if (not isinstance(doc, dict) or set(doc) - {"tasks", "environment"}
            or not isinstance(doc.get("tasks"), list) or not doc["tasks"]):
        raise ValueError("native study suite must contain only local tasks")
    # adopt_benchmark._update_suite_files requests a fresh starter replay.
    # No other suite-level overrides may cross the sealed environment boundary.
    if "environment" in doc:
        env = doc["environment"]
        if not isinstance(env, dict) or set(env) != {"force_build"} or not isinstance(env["force_build"], bool):
            raise ValueError("only a boolean environment.force_build is supported")
    scored = {}
    names = set()
    lookups = {}
    for entry in doc["tasks"]:
        if not isinstance(entry, dict) or set(entry) != {"path"} or not isinstance(entry["path"], str):
            raise ValueError("native study requires local path-only task entries")
        rel = entry["path"]
        if not re.fullmatch(r"(?:\.\./kit-tests/)?tasks/[a-zA-Z0-9_.-]+(?:/[a-zA-Z0-9_.-]+)*", rel) or (
            any(part in (".", "..") for part in rel.split("tasks/", 1)[1].split("/"))
        ):
            raise ValueError("native study task must be under a kit task root")
        path = code_dir / rel
        if any(p.is_symlink() for p in (path, *path.parents)) or not path.is_dir():
            raise ValueError("missing or linked native study task")
        task = Task(path)
        cfg = task.config
        if (task.name in names or task.has_steps or cfg.verifier.environment is not None
                or cfg.verifier.environment_mode != "separate" or cfg.agent.user is not None
                or (path / "tests/Dockerfile").exists() or (path / "tests/docker-compose.yaml").exists()):
            raise ValueError("native studies need distinct single-step tasks with the standard separate verifier")
        names.add(task.name)
        native_replay_plan(task.paths.environment_dir, cfg.environment)
        if not is_canary(path):
            scored[task.name] = task.checksum
            if "studio_lookup_metric" in cfg.metadata or "studio_lookup_digest" in cfg.metadata:
                if paired:
                    raise ValueError("paired reader studies cannot use guided lookup cases")
                metric = cfg.metadata.get("studio_lookup_metric")
                digest = cfg.metadata.get("studio_lookup_digest")
                from cap_harbor.benchmark_metrics import METRIC_NAME_RE
                if (not isinstance(metric, str) or not METRIC_NAME_RE.fullmatch(metric)
                        or not isinstance(digest, str) or not re.fullmatch("[a-f0-9]{64}", digest)):
                    raise ValueError("incomplete lookup metadata")
                lookups[task.name] = (task.checksum, metric, digest)
    if not scored or hashlib.sha256("\n".join(sorted(set(scored.values()))).encode()).hexdigest() != expected_digest:
        raise ValueError("local tasks do not match the sealed study_suite_digest")
    return scored if paired else lookups


def bind_lookups(matrix: dict, tagged: dict[str, tuple[str, str, str]]) -> dict[str, str]:
    """Bind the installed tasks to the independently sealed rules, including the empty legacy case."""
    expected = {}
    for case in matrix["rows"]:
        if "lookup" not in case:
            continue
        slug, lookup = case["task_slug"], case["lookup"]
        if (slug in expected or set(lookup) != {"source", "rule", "alternative", "metric"}
                or not all(isinstance(v, str) and v for v in lookup.values())
                or lookup["metric"] not in case["required_metrics"]):
            raise ValueError("invalid study lookup")
        # Match canonicalJsonStringify on this fixed object of string values.
        encoded = json.dumps(lookup, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
        expected[slug] = (lookup["metric"], hashlib.sha256(encoded).hexdigest())
    found = {name.split("/")[-1]: (metric, digest) for name, (_, metric, digest) in tagged.items()}
    if len(found) != len(tagged) or found != expected:
        raise ValueError("installed tasks do not match the sealed lookup cases")
    return {name: checksum for name, (checksum, _, _) in tagged.items()}


def sealed_lookups(results_table, labels, suite, tagged):
    """Read only this study as cap-eval before model spend. Never infer intent from an uploaded tag."""
    from pyspark.sql import SparkSession, functions as F

    try:
        if not re.fullmatch(r"[A-Za-z_0-9]+\.cap_evals\.harbor_trials", results_table or ""):
            raise ValueError
        table = results_table.removesuffix("harbor_trials") + "study_specs_v1"
        rows = (SparkSession.builder.getOrCreate().table(table)
                .where(F.col("study_id") == labels["study_id"])
                .select("revision_num", "status", "value_card_digest", "study_lock_digest", "claims_matrix_json")
                .orderBy(F.col("revision_num").desc()).limit(2).collect())
        row = rows[0]
        if (len(rows) == 2 and rows[1].revision_num == row.revision_num
                or str(row.revision_num) != labels["study_revision"]
                or row.status not in {"study_locked", "calibrated", "running", "completed"}
                or row.value_card_digest != labels["value_card_digest"]
                or row.study_lock_digest != labels["study_lock_digest"]):
            raise ValueError
        matrix = json.loads(row.claims_matrix_json)
        if matrix["suite_name"] != suite:
            raise ValueError
        return bind_lookups(matrix, tagged)
    except Exception:
        raise ValueError("could not verify the sealed lookup cases against the installed suite") from None


def observed_lookup(root: Path, arm: arms.Arm, harness: str, targets: dict[str, str], *, verify_codex_sql=False,
                    controlled_query=False) -> bool:
    """Verify a scored first-round lookup on a tagged case or on either side of a reader comparison."""
    from harbor.models.trial.result import TrialResult
    from cap_harbor.ontology_lookup import lookup_tools
    from cap_harbor.benchmark_metrics import incomplete_required_grading

    if (not targets or (arm.name == arms.CURRENT and not arm.reader_pair)
            or arm.mcp_tools != arms.ONTOLOGY_TOOLS or arm.mcp_servers != (arms.ONTOLOGY_SERVER,)):
        return False
    check_evidence(root, arm, verify_codex_sql=verify_codex_sql, controlled_query=controlled_query)
    for path in (root / "round-01").glob("*/result.json"):
        trial = TrialResult.model_validate_json(path.read_text())
        settings = trial.config.environment.kwargs
        if (trial.reward_valid and trial.verifier_result and not incomplete_required_grading(trial.verifier_result.rewards or {})
                and trial.task_name in targets and trial.task_checksum == targets[trial.task_name]
                and trial.trial_name == path.parent.name and trial.agent_info.name == harness
                and trial.agent_result is not None and not trial.config.agent.load_trajectory
                and not trial.config.source_trial and settings.get("trial_arm") == arm.name
                and settings.get("trial_run_id") == arm.run_id
                and lookup_tools(path.parent, harness, **({"completion_only": True} if arm.reader_pair else {}))):
            return True
    return False
