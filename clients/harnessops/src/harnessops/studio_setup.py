"""Review the stock Studio setup against the current installation and saved criteria."""

import re
import unicodedata

from .errors import CliError
from .intake import check_text
from .review import study_id
from .studio_design import Draft, same

_JOBS = {"codex": "cap_harbor_codex", "claude-code": "cap_harbor_regression"}
_SERVER = "system.ai.genie_one_mcp"
_TOOLS = "ontology_get_asset_info,ontology_list_domains,ontology_search"
_UNVERIFIED = (
    "Could not verify this setup for the saved revision. Check eval design and the published settings."
)
_ENVIRONMENT = (
    "Keep the requested runtime. Stock Ubuntu cannot replace a custom, live or clean-install environment."
)
_STOCK = {"mode": "default_ubuntu", "allowed_cli_executables": []}
_STOCK_OPTIONS = (_STOCK, {**_STOCK, "base_image": "ubuntu:24.04"})
_PLAN_KEYS = {
    "job_key",
    "arms",
    "attempts",
    "n_concurrent",
    "current_model",
    "reasoning_effort",
    "baseline_only",
    "shipped_components",
    "ontology_domain",
}
_ARM_KEYS = {"name", "agent", "kind", "model", "mcp_servers", "mcp_tools"}


def _require(condition, message=_UNVERIFIED):
    if not condition:
        raise CliError(message)


def _readiness(client, study):
    result = client.get(f"/api/cc/studies/{study_id(study['study_id'])}/readiness")
    _require(
        result.get("studyId") == study["study_id"]
        and type(result.get("revision")) is int
        and result["revision"] == study["revision_num"]
        and isinstance(result.get("readiness"), dict)
    )
    return result["readiness"]


def _domain(name):
    check_text(name)
    _require(
        name == unicodedata.normalize("NFKC", name).strip()
        and len(name.encode("utf-16-le")) <= 256
        and name[0].isalnum()
        and all(c.isalnum() or unicodedata.category(c).startswith("M") or c in " .&/()_'-" for c in name)
        and not re.match(
            r"(?:dapi|dkea|dose|gh[pousr]_|github_pat_|sk-|xox[a-z]-|AKIA|ASIA)[\w-]{6,}", name, re.I
        ),
        "Supply the exact published Ontology domain display name.",
    )


def local_setup(client, study, domain):
    target = study_id(study["study_id"])
    _require(
        study["status"] == "card_locked" and not study.get("study_lock_digest"),
        "Open a study with locked criteria and an unlocked measurement plan.",
    )
    if domain is None:
        return Draft(target, study["revision_num"], 6, {})
    _domain(domain)
    plan = study.get("arms_plan") or _readiness(client, study).get("suggestedPlan")
    _require(isinstance(plan, dict), "No verified Ontology setup is available. Review eval design.")
    return Draft(target, study["revision_num"], 7, {"arms_plan": {**plan, "ontology_domain": domain}})


def _agent(published, harness, catalog):
    """Only a unique, published agent and offered services can supply a pin."""
    if published.get("state") != "checked":
        return None, set()
    agents = [a for a in published.get("agents", []) if a.get("harness") == harness]
    if len(agents) != 1:
        return None, set()
    service = agents[0].get("model")
    offered = [m.get("service") for m in published.get("models", []) if m.get("harness") == harness]
    if harness == "claude-code":
        offered = [service]
    prefix = "openai/" if harness == "codex" else "anthropic/"
    models = {
        prefix + name
        for name in offered
        if isinstance(name, str)
        and offered.count(name) == 1
        and re.fullmatch(rf"{re.escape(catalog)}\.cap_gateway\.[a-z][a-z0-9_-]{{0,62}}", name)
    }
    default = prefix + service if isinstance(service, str) else None
    return default if default in models else None, models


def _plan(study, proposed, info, catalog):
    brief = study.get("purpose_brief") or {}
    execution = brief.get("execution") or info.get("execution") or {}
    harness = execution.get("harness")
    _require(harness in _JOBS)
    card = study["value_card"]
    attempts = card.get("planned_attempts")
    directions = {c["pre_registered_claim"] for c in card["claims"]}
    baseline = directions == {"baseline"}
    _require(baseline or (directions and directions <= {"better", "safe"}))
    inventory = info.get("inventory", {})
    published = inventory.get("published", {})
    default, models = _agent(published, harness, catalog)
    if proposed is None:
        if not baseline or study.get("arms_plan"):
            return None
        plan = {
            "job_key": _JOBS[harness],
            "attempts": attempts if attempts is not None else 5,
            "n_concurrent": 2,
            "baseline_only": True,
            "arms": [],
        }
        if harness == "codex" and default:
            plan["current_model"] = default
            if default.endswith(".cap_gateway.coding_astra"):
                plan["reasoning_effort"] = "high"
    else:
        plan = proposed
        _require(models and set(plan) <= _PLAN_KEYS)
    _require(
        plan["job_key"] == _JOBS[harness]
        and type(plan["attempts"]) is int
        and 1 <= plan["attempts"] <= 5
        and (attempts is None or same(attempts, plan["attempts"]))
        and type(plan.get("n_concurrent", 2)) is int
        and 1 <= plan.get("n_concurrent", 2) <= 4
        and plan.get("shipped_components", "none") == "none"
        and ("current_model" not in plan or plan["current_model"] in models)
        and ("reasoning_effort" not in plan or (harness == "codex" and plan["reasoning_effort"] == "high"))
        and (
            not plan.get("current_model", "").endswith(".cap_gateway.coding_astra")
            or plan.get("reasoning_effort") == "high"
        )
    )
    previous = study.get("arms_plan") or {}
    _require(set(previous) <= _PLAN_KEYS and all(set(a) <= _ARM_KEYS for a in previous.get("arms", [])))
    _require(
        all(
            k not in previous or k in plan
            for k in ("current_model", "reasoning_effort", "ontology_domain", "shipped_components")
        )
    )
    if baseline:
        _require(plan.get("baseline_only") is True and plan["arms"] == [] and "ontology_domain" not in plan)
        return plan
    _require("baseline_only" not in plan and isinstance(plan["arms"], list) and len(plan["arms"]) == 1)
    arm = plan["arms"][0]
    _require(
        set(arm) <= _ARM_KEYS
        and re.fullmatch("[a-z][a-z0-9-]{0,39}", arm["name"])
        and arm["name"] != "current"
        and arm.get("agent", harness) == harness
        and arm.get("kind", "harness") == "harness"
    )
    if execution.get("kind") == "offline":
        _require(
            "ontology_domain" not in plan
            and not ({"mcp_servers", "mcp_tools"} & set(arm))
            and plan.get("current_model") in models
            and arm.get("model") in models
            and arm["model"] != plan["current_model"]
            and (
                not arm["model"].endswith(".cap_gateway.coding_astra") or plan.get("reasoning_effort") == "high"
            )
        )
        return plan
    # Exactly the three read tools on one candidate. A service offer does
    # not establish trial permissions, domain visibility or reader isolation.
    ontology = inventory.get("ontology", {})
    target = execution.get("target", "")
    if (execution.get("kind") == "tool" and target.lower() != _SERVER
            and re.fullmatch(r"[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+){2}", target)):
        _require(
            isinstance(published.get("tools"), list)
            and published["tools"].count(target) == 1
            and plan.get("shipped_components") == "none"
            and arm.get("mcp_servers") == target
            and not ({"reader_pair", "mcp_tools"} & arm.keys())
            and "ontology_domain" not in plan
            and arm.get("model", plan.get("current_model")) == plan.get("current_model")
        )
        return plan
    _require(
        execution.get("kind") == "tool"
        and (
            re.fullmatch(r"(?:unity[ ._-])?ontology(?: mcp(?: tools)?)?", target, re.I)
            or (
                target.lower() == _SERVER
                and (
                    any(r.get("lookup") for r in study["claims_matrix"]["rows"])
                    or re.search(
                        r"\b(?:unity ontology|ontology_(?:search|list_domains|get_asset_info))\b",
                        brief.get("summary", ""),
                        re.I,
                    )
                )
            )
        )
        and ontology.get("state") == "checked"
        and ontology.get("permitsReads") is True
        and isinstance(published.get("tools"), list)
        and published["tools"].count(_SERVER) == 1
        and plan.get("shipped_components") == "none"
        and arm.get("mcp_servers") == _SERVER
        and arm.get("mcp_tools") == _TOOLS
        and ("model" not in arm or arm["model"] == plan.get("current_model"))
    )
    if "ontology_domain" in plan:
        _domain(plan["ontology_domain"])
    return plan


def bind_setup(client, study, draft):
    """Complete a first case proposal or an explicit setup repair before review and again after confirmation."""
    if draft.step < 6 and (
        "claims_matrix" not in draft.changes or (study.get("claims_matrix") or {}).get("rows")
    ):
        return draft
    try:
        target = study_id(study["study_id"])
        _require(
            study["status"] == "card_locked"
            and study.get("value_card_digest")
            and not study.get("study_lock_digest")
            and draft.study_id == target
            and draft.revision == study["revision_num"]
            and study["owner_user"].lower() == client.user
        )
        context = client.get("/api/cc/context")
        env, catalog = context["target"], context["catalog"]
        _require(
            context["user"].lower() == client.user
            and context["workspaceId"] == client.workspace_id
            and re.fullmatch("[a-z][a-z0-9-]{0,31}", env)
            and re.fullmatch("[a-zA-Z0-9_]+", catalog)
        )
        changes = dict(draft.changes)
        matrix = changes.get("claims_matrix") or study["claims_matrix"]
        _require(
            matrix and matrix["rows"] and (changes.get("metrics") or study.get("metrics")),
            "Review the checks and cases first. Use /step 4 for checks or /step 5 for cases.",
        )
        path = f"envs/{env}/suites/{target}.yaml"
        if not matrix.get("suite_name"):
            _require(not any(row.get("proof_status") for row in matrix["rows"]))
            changes["claims_matrix"] = {**matrix, "suite_name": path}
        elif "claims_matrix" in changes:
            _require(matrix["suite_name"] == path, "Ask for the study's own suite in the active environment.")

        saved = study.get("environment")
        brief = study.get("purpose_brief") or {}
        info = {}
        if draft.step == 7 or not study.get("arms_plan") or saved is None:
            try:
                info = _readiness(client, study)
            except CliError as error:
                # Like the browser, an explicitly offline first measurement
                # can inherit Job defaults when optional discovery is down.
                if (
                    draft.step == 7
                    or getattr(error, "status", None) not in (404, 503)
                    or (brief.get("execution") or {}).get("verification") != "offline"
                ):
                    raise
        declared, verified = brief.get("execution") or {}, info.get("execution") or {}
        # Older studies can have a locked card without a purpose brief.
        # Only the revision-bound readiness service may resolve their harness.
        if not declared and (draft.step == 7 or not study.get("arms_plan") or saved is None):
            _require(verified.get("harness") in _JOBS and verified.get("kind") and verified.get("verification"))
        intents = (declared, verified)
        stock = (
            not study["subject"].get("byo_runtime")
            and study["subject"].get("subject_kind") != "byo_agent_runtime"
            and not brief.get("byo_execution_brief")
            and (
                bool(declared)
                or not verified
                or (verified.get("kind") == "offline" and verified.get("verification") == "offline")
            )
            and not any(intent.get("kind") == "data" for intent in intents)
            and (
                saved in _STOCK_OPTIONS
                or (
                    saved is None
                    and all(intent.get("verification", "offline") == "offline" for intent in intents)
                )
            )
        )
        if draft.step >= 6:
            _require(stock, _ENVIRONMENT)
        if "environment" in changes:
            _require(stock and saved is None and changes["environment"] in _STOCK_OPTIONS, _ENVIRONMENT)
        elif stock and saved is None:
            changes["environment"] = dict(_STOCK)
        if stock and (draft.step == 7 or not study.get("arms_plan")):
            plan = _plan(study, changes.get("arms_plan") if draft.step == 7 else None, info, catalog)
            if plan:
                changes["arms_plan"] = plan
        _require(
            any(not same(study.get(k), v) for k, v in changes.items()),
            "No stock defaults are missing. Use /step 7 to discuss a comparison setup.",
        )
        return Draft(target, draft.revision, draft.step, changes)
    except (KeyError, TypeError, ValueError, AttributeError, IndexError):
        raise CliError(_UNVERIFIED) from None
