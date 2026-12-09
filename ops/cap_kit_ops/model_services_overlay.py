"""Strict Narrow Ext 1 validator and plain-YAML renderer for `bundles/core/resources/model_services_<env>.yml`.

Python 3.10 standard-library only (shipped in `cap_kit_ops` wheel and verified releases).
"""
from __future__ import annotations

import copy
import json
import re
from typing import Any

BASE_SERVICES = frozenset({"coding_default", "coding_fast", "coding_codex", "cap_assistant", "cap_judge"})
NON_CODING_SERVICES = frozenset({"cap_assistant", "cap_judge"})
TRIAL_RATE_LIMIT_ENTRY: dict[str, Any] = {
    "key": "RATE_LIMIT_KEY_SERVICE_PRINCIPAL",
    "principal": "${var.trial_application_id}",
    "renewal_period": "RATE_LIMIT_RENEWAL_PERIOD_MINUTE",
    "requests": "${var.trial_requests_per_minute}",
}
SERVICE_KEY_RE = re.compile(r"^[a-z][a-z0-9_]{1,62}$")
DEST_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,62}$")
SYSTEM_AI_MODEL_RE = re.compile(r"^system\.ai\.[a-zA-Z0-9._-]+$")
DABS_SYSTEM_AI_MODEL_RE = re.compile(r"^models/system\.ai\.[a-zA-Z0-9._-]+$")
ENV_NAME_RE = re.compile(r"^[a-z][a-z0-9-]{0,31}$")

ALLOWED_SERVICE_KEYS = frozenset({"model_service_id", "parent", "comment", "config", "lifecycle"})
REQUIRED_SERVICE_KEYS = frozenset({"model_service_id", "parent", "config"})
EXPECTED_PARENT = "schemas/${resources.schemas.cap_gateway.id}"
DESTINATION_TYPE = "DESTINATION_TYPE_PAY_PER_TOKEN_FOUNDATION_MODEL"
EMBEDDING_MODEL_RE = re.compile(r"(?i)(?:^|[._-])(?:bge|gte|embed|embedding|embeddings|rerank|reranker)(?:[._-]|$)")
MAX_USER_REQUESTS_PER_MINUTE = 1000
MAX_SP_REQUESTS_PER_MINUTE = 300


def is_embedding_model(model: str) -> bool:
    short = model.removeprefix("models/").removeprefix("system.ai.")
    return bool(EMBEDDING_MODEL_RE.search(short))

ALLOWED_DABS_VARS = frozenset({
    "resources.schemas.cap_gateway.id",
    "var.catalog",
    "var.environment",
    "var.kit_folder",
    "var.ci_application_id",
    "var.probe_application_id",
    "var.eval_application_id",
    "var.trial_application_id",
    "var.user_requests_per_minute",
    "var.probe_requests_per_minute",
    "var.trial_requests_per_minute",
})

ALLOWED_SP_PRINCIPALS = frozenset({
    "${var.probe_application_id}",
    "${var.eval_application_id}",
    "${var.trial_application_id}",
    "${var.ci_application_id}",
})

ALLOWED_USER_REQUESTS = frozenset({"${var.user_requests_per_minute}"})
ALLOWED_SP_REQUESTS = frozenset({"${var.probe_requests_per_minute}", "${var.trial_requests_per_minute}"})

RULE_204_FALLBACK_WARNING = (
    "Every fallback must accept every client parameter the primary gets, including adaptive thinking "
    "— verify on system.ai before relying on it."
)
GAP_71_INSTALLER_NOTICE = (
    "On machines without MDM, developers pick up the updated routing at their next ug launch (or within 15 minutes, from the "
    "updater), with nothing to run; MDM-managed machines get it at the next MDM run."
)

_VAR_REF_RE = re.compile(r"\$\{([^}]*)\}")
_SAFE_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.-]*$")


def check_var_refs(obj: Any, where: str = "overlay") -> list[str]:
    """Refuse any `${...}` other than allowlisted DABs variables, and any unclosed `${`."""
    problems: list[str] = []

    def _scan_str(value: str, loc: str) -> None:
        pos = 0
        for m in _VAR_REF_RE.finditer(value):
            if "${" in value[pos:m.start()]:
                problems.append(f"{loc}: unclosed '${{' variable reference")
            var_name = m.group(1)
            if var_name not in ALLOWED_DABS_VARS:
                problems.append(f"{loc}: disallowed variable reference '${{{var_name}}}'")
            pos = m.end()
        if "${" in value[pos:]:
            problems.append(f"{loc}: unclosed '${{' variable reference")

    def _walk(node: Any, loc: str) -> None:
        if isinstance(node, str):
            _scan_str(node, loc)
        elif isinstance(node, list):
            for idx, item in enumerate(node):
                _walk(item, f"{loc}[{idx}]")
        elif isinstance(node, dict):
            for k, v in node.items():
                k_loc = f"{loc}.{k}"
                if isinstance(k, str):
                    _scan_str(k, f"{k_loc} (key)")
                _walk(v, k_loc)

    _walk(obj, where)
    return problems


def _check_destination(dest: Any, where: str) -> list[str]:
    if not isinstance(dest, dict):
        return [f"{where} must be a mapping"]
    problems: list[str] = []
    if "external_model_config" in dest or "served_entity_name" in dest:
        problems.append(f"{where}: external/served model providers are forbidden (pay-per-token system.ai.* only)")
    allowed = {"name", "destination_type", "pay_per_token_config"}
    extra = sorted(set(dest) - allowed)
    missing = sorted(allowed - set(dest))
    if extra:
        problems.append(f"{where} has disallowed keys: {', '.join(extra)} (pay-per-token system.ai.* only)")
    if missing:
        problems.append(f"{where} is missing required keys: {', '.join(missing)}")
    if problems:
        return problems

    name = dest["name"]
    if not isinstance(name, str) or not DEST_NAME_RE.fullmatch(name):
        problems.append(f"{where}.name {name!r} must match {DEST_NAME_RE.pattern}")
    if dest["destination_type"] != DESTINATION_TYPE:
        problems.append(
            f"{where}.destination_type must be {DESTINATION_TYPE!r}, got {dest['destination_type']!r}"
        )
    ppt = dest["pay_per_token_config"]
    if not isinstance(ppt, dict) or set(ppt) != {"model"}:
        problems.append(f"{where}.pay_per_token_config must be a mapping with only 'model'")
    else:
        model = ppt["model"]
        if not isinstance(model, str) or not DABS_SYSTEM_AI_MODEL_RE.fullmatch(model):
            problems.append(
                f"{where}.pay_per_token_config.model {model!r} must match {DABS_SYSTEM_AI_MODEL_RE.pattern}"
            )
        elif is_embedding_model(model):
            problems.append(
                f"{where}.pay_per_token_config.model {model!r} is an embedding/rerank model (not supported by coding harnesses)"
            )
    return problems


def _check_rate_limits(rate_limits: Any, where: str) -> list[str]:
    if not isinstance(rate_limits, list) or len(rate_limits) < 2:
        return [f"{where} must be a list with at least user default and service principal rate limits"]
    problems: list[str] = []
    has_user_default = False
    seen_sps: set[str] = set()
    for idx, entry in enumerate(rate_limits):
        loc = f"{where}[{idx}]"
        if not isinstance(entry, dict):
            problems.append(f"{loc} must be a mapping")
            continue
        key = entry.get("key")
        if key == "RATE_LIMIT_KEY_USER_DEFAULT":
            if has_user_default:
                problems.append(f"{loc}: duplicate RATE_LIMIT_KEY_USER_DEFAULT entry")
                continue
            expected_keys = {"key", "renewal_period", "requests"}
            if set(entry) != expected_keys:
                problems.append(f"{loc} must have exact keys {sorted(expected_keys)}")
                continue
            if entry.get("renewal_period") != "RATE_LIMIT_RENEWAL_PERIOD_MINUTE":
                problems.append(f"{loc}.renewal_period must be 'RATE_LIMIT_RENEWAL_PERIOD_MINUTE'")
            req = entry.get("requests")
            if not (
                (isinstance(req, str) and req in ALLOWED_USER_REQUESTS)
                or (type(req) is int and 1 <= req <= MAX_USER_REQUESTS_PER_MINUTE)
            ):
                problems.append(
                    f"{loc}.requests {req!r} must be an integer in 1..{MAX_USER_REQUESTS_PER_MINUTE} or '${{var.user_requests_per_minute}}'"
                )
            has_user_default = True
        elif key == "RATE_LIMIT_KEY_SERVICE_PRINCIPAL":
            expected_keys = {"key", "principal", "renewal_period", "requests"}
            if set(entry) != expected_keys:
                problems.append(f"{loc} must have exact keys {sorted(expected_keys)}")
                continue
            principal = entry.get("principal")
            if not isinstance(principal, str) or principal not in ALLOWED_SP_PRINCIPALS:
                problems.append(f"{loc}.principal {principal!r} must be an allowlisted SP variable")
            elif principal in seen_sps:
                problems.append(f"{loc}: duplicate RATE_LIMIT_KEY_SERVICE_PRINCIPAL entry for {principal!r}")
            else:
                seen_sps.add(principal)
            if entry.get("renewal_period") != "RATE_LIMIT_RENEWAL_PERIOD_MINUTE":
                problems.append(f"{loc}.renewal_period must be 'RATE_LIMIT_RENEWAL_PERIOD_MINUTE'")
            req = entry.get("requests")
            if not (
                (isinstance(req, str) and req in ALLOWED_SP_REQUESTS)
                or (type(req) is int and 1 <= req <= MAX_SP_REQUESTS_PER_MINUTE)
            ):
                problems.append(
                    f"{loc}.requests {req!r} must be an integer in 1..{MAX_SP_REQUESTS_PER_MINUTE} or one of {sorted(ALLOWED_SP_REQUESTS)}"
                )
        else:
            problems.append(f"{loc}.key {key!r} is not an allowlisted rate limit key")
    if not has_user_default:
        problems.append(f"{where} is missing RATE_LIMIT_KEY_USER_DEFAULT")
    if not seen_sps:
        problems.append(f"{where} is missing RATE_LIMIT_KEY_SERVICE_PRINCIPAL")
    return problems


def check_overlay(doc: Any, env: str) -> list[str]:
    """Validate a parsed `bundles/core/resources/model_services_<env>.yml` overlay document."""
    if not env or env == "dev" or not ENV_NAME_RE.fullmatch(env):
        return [f"environment {env!r} cannot use model_services overlay (dev is forbidden)"]
    if not isinstance(doc, dict):
        return ["overlay must be a YAML mapping"]
    if set(doc) != {"targets"}:
        return [f"overlay top-level keys must be only ['targets'], got {sorted(doc)}"]
    targets = doc["targets"]
    if not isinstance(targets, dict) or set(targets) != {"kit"}:
        return [f"overlay targets must contain only 'kit', got {sorted(targets) if isinstance(targets, dict) else type(targets).__name__}"]
    kit_target = targets["kit"]
    if not isinstance(kit_target, dict) or set(kit_target) != {"resources"}:
        return ["overlay targets.kit must contain only 'resources'"]
    resources = kit_target["resources"]
    if not isinstance(resources, dict) or set(resources) != {"model_services"}:
        return ["overlay targets.kit.resources must contain only 'model_services'"]
    model_services = resources["model_services"]
    if not isinstance(model_services, dict) or not model_services:
        return ["overlay targets.kit.resources.model_services must be a non-empty mapping"]

    problems: list[str] = []
    for svc_key, svc_def in model_services.items():
        loc = f"model_services.{svc_key}"
        if not isinstance(svc_key, str) or not SERVICE_KEY_RE.fullmatch(svc_key):
            problems.append(f"{loc}: service key {svc_key!r} must match {SERVICE_KEY_RE.pattern}")
            continue
        if svc_key in BASE_SERVICES:
            problems.append(f"{loc}: cannot override base service {svc_key!r}")
        if not isinstance(svc_def, dict):
            problems.append(f"{loc} must be a mapping")
            continue
        extra_keys = sorted(set(svc_def) - ALLOWED_SERVICE_KEYS)
        for forbidden_grant_key in ("grants", "permissions"):
            if forbidden_grant_key in extra_keys:
                problems.append(
                    f"{loc}: '{forbidden_grant_key}' is forbidden in model_services overlay "
                    "(access comes strictly from Terraform model_service_users / pilot_model_service_users)"
                )
                extra_keys = [k for k in extra_keys if k != forbidden_grant_key]
        if extra_keys:
            problems.append(f"{loc} has unknown keys: {', '.join(extra_keys)}")
        missing_keys = sorted(REQUIRED_SERVICE_KEYS - set(svc_def))
        if missing_keys:
            problems.append(f"{loc} is missing required keys: {', '.join(missing_keys)}")
        if svc_def.get("parent") != EXPECTED_PARENT:
            problems.append(f"{loc}.parent must be {EXPECTED_PARENT!r}")
        if svc_def.get("model_service_id") != svc_key:
            problems.append(f"{loc}.model_service_id must equal {svc_key!r}")
        if "comment" in svc_def and not isinstance(svc_def["comment"], str):
            problems.append(f"{loc}.comment must be a string")
        if "lifecycle" in svc_def:
            lc = svc_def["lifecycle"]
            if not isinstance(lc, dict):
                problems.append(f"{loc}.lifecycle must be a mapping")
            elif lc and (set(lc) != {"prevent_destroy"} or type(lc["prevent_destroy"]) is not bool or lc["prevent_destroy"] is not True):
                problems.append(f"{loc}.lifecycle may only set prevent_destroy: true (or be empty)")

        cfg = svc_def.get("config")
        if not isinstance(cfg, dict):
            problems.append(f"{loc}.config must be a mapping")
        else:
            if set(cfg) != {"routing", "rate_limits"}:
                problems.append(f"{loc}.config must have exact keys ['rate_limits', 'routing'], got {sorted(cfg)}")
            routing = cfg.get("routing")
            if not isinstance(routing, dict):
                problems.append(f"{loc}.config.routing must be a mapping")
            else:
                extra_r = sorted(set(routing) - {"destinations", "fallback"})
                if extra_r:
                    problems.append(f"{loc}.config.routing has unknown keys: {', '.join(extra_r)}")
                dests = routing.get("destinations")
                if not isinstance(dests, list) or len(dests) != 1:
                    problems.append(f"{loc}.config.routing.destinations must contain exactly 1 primary destination")
                else:
                    problems.extend(_check_destination(dests[0], f"{loc}.config.routing.destinations[0]"))
                if "fallback" in routing:
                    fb = routing["fallback"]
                    if not isinstance(fb, dict) or set(fb) != {"destinations"}:
                        problems.append(f"{loc}.config.routing.fallback must be a mapping with only 'destinations'")
                    else:
                        fb_dests = fb["destinations"]
                        if not isinstance(fb_dests, list) or len(fb_dests) != 1:
                            problems.append(f"{loc}.config.routing.fallback.destinations must contain exactly 1 destination")
                        else:
                            problems.extend(_check_destination(fb_dests[0], f"{loc}.config.routing.fallback.destinations[0]"))
            problems.extend(_check_rate_limits(cfg.get("rate_limits"), f"{loc}.config.rate_limits"))

    problems.extend(check_var_refs(doc, "overlay"))
    return problems


def summarize_overlay(doc: Any) -> list[tuple[str, str, str | None]]:
    """Return `[(service_key, primary_model, fallback_model_or_none), ...]` from a parsed overlay."""
    if not isinstance(doc, dict):
        return []
    svcs = (((doc.get("targets") or {}).get("kit") or {}).get("resources") or {}).get("model_services")
    if not isinstance(svcs, dict):
        return []
    out: list[tuple[str, str, str | None]] = []
    for svc_key, svc_def in sorted(svcs.items()):
        if not isinstance(svc_def, dict):
            continue
        routing = ((svc_def.get("config") or {}).get("routing") or {}) if isinstance(svc_def.get("config"), dict) else {}
        dests = routing.get("destinations") or []
        primary = ""
        if isinstance(dests, list) and dests and isinstance(dests[0], dict):
            raw = ((dests[0].get("pay_per_token_config") or {}).get("model")) or ""
            if isinstance(raw, str):
                primary = raw.removeprefix("models/")
        fb_dests = ((routing.get("fallback") or {}).get("destinations")) or []
        fallback: str | None = None
        if isinstance(fb_dests, list) and fb_dests and isinstance(fb_dests[0], dict):
            raw_fb = ((fb_dests[0].get("pay_per_token_config") or {}).get("model")) or ""
            if isinstance(raw_fb, str) and raw_fb:
                fallback = raw_fb.removeprefix("models/")
        out.append((str(svc_key), primary, fallback))
    return out


def extract_services(doc: Any) -> dict[str, dict[str, Any]]:
    """Extract `{svc_key: {primary_model, fallback_model?, comment?}}` from an existing valid overlay."""
    if not isinstance(doc, dict):
        return {}
    svcs = (((doc.get("targets") or {}).get("kit") or {}).get("resources") or {}).get("model_services")
    if not isinstance(svcs, dict):
        return {}
    out: dict[str, dict[str, Any]] = {}
    for svc_key, primary, fallback in summarize_overlay(doc):
        spec: dict[str, Any] = {"primary_model": primary}
        if fallback:
            spec["fallback_model"] = fallback
        comment = svcs.get(svc_key, {}).get("comment")
        if isinstance(comment, str) and comment:
            spec["comment"] = comment
        lifecycle = svcs.get(svc_key, {}).get("lifecycle")
        if isinstance(lifecycle, dict) and type(lifecycle.get("prevent_destroy")) is bool and lifecycle["prevent_destroy"] is True:
            spec["lifecycle"] = {"prevent_destroy": True}
        out[svc_key] = spec
    return out


def _dest_name(model: str) -> str:
    short = model.removeprefix("system.ai.").removeprefix("databricks-")
    cleaned = re.sub(r"[^a-z0-9._-]+", "-", short.lower()).strip("-._")
    return cleaned[:63] or "model"


def _render_plain_yaml(obj: Any, indent: int = 0) -> list[str]:
    """Deterministic plain-YAML serializer (stdlib-only; double-quoted strings, safe unquoted keys)."""
    pad = " " * indent
    if isinstance(obj, dict):
        lines: list[str] = []
        for k, v in obj.items():
            if not isinstance(k, str) or not _SAFE_KEY_RE.fullmatch(k):
                raise ValueError(f"unsafe YAML key {k!r}")
            if isinstance(v, (dict, list)):
                lines.append(f"{pad}{k}:")
                lines.extend(_render_plain_yaml(v, indent + 2))
            elif isinstance(v, str):
                lines.append(f"{pad}{k}: {json.dumps(v, ensure_ascii=False)}")
            elif type(v) is bool:
                lines.append(f"{pad}{k}: {'true' if v else 'false'}")
            elif type(v) is int:
                lines.append(f"{pad}{k}: {v}")
            else:
                raise ValueError(f"unsupported YAML value type for {k!r}: {type(v).__name__}")
        return lines
    if isinstance(obj, list):
        lines = []
        for item in obj:
            if isinstance(item, dict):
                first = True
                for k, v in item.items():
                    if not isinstance(k, str) or not _SAFE_KEY_RE.fullmatch(k):
                        raise ValueError(f"unsafe YAML key {k!r}")
                    prefix = f"{pad}- " if first else f"{pad}  "
                    first = False
                    if isinstance(v, (dict, list)):
                        lines.append(f"{prefix}{k}:")
                        lines.extend(_render_plain_yaml(v, indent + 4))
                    elif isinstance(v, str):
                        lines.append(f"{prefix}{k}: {json.dumps(v, ensure_ascii=False)}")
                    elif type(v) is bool:
                        lines.append(f"{prefix}{k}: {'true' if v else 'false'}")
                    elif type(v) is int:
                        lines.append(f"{prefix}{k}: {v}")
                    else:
                        raise ValueError(f"unsupported YAML value type for {k!r}: {type(v).__name__}")
            else:
                raise ValueError(f"unsupported YAML list item type: {type(item).__name__}")
        return lines
    raise ValueError(f"unsupported YAML root type: {type(obj).__name__}")


def render_model_services_overlay(env: str, services: dict[str, dict[str, Any]]) -> str:
    """Render a deterministic plain-YAML `bundles/core/resources/model_services_<env>.yml` overlay."""
    if not env or env == "dev" or not ENV_NAME_RE.fullmatch(env):
        raise ValueError(f"environment {env!r} cannot use model_services overlay (dev is forbidden)")
    if not isinstance(services, dict) or not services:
        raise ValueError("services must be a non-empty mapping")

    rendered_services: dict[str, Any] = {}
    for svc_key in sorted(services):
        if not isinstance(svc_key, str) or not SERVICE_KEY_RE.fullmatch(svc_key):
            raise ValueError(f"invalid service_name {svc_key!r}: must match {SERVICE_KEY_RE.pattern}")
        if svc_key in BASE_SERVICES:
            raise ValueError(f"cannot override base service {svc_key!r}")
        spec = services[svc_key]
        if not isinstance(spec, dict):
            raise ValueError(f"service {svc_key!r} spec must be a mapping")
        primary = spec.get("primary_model")
        if not isinstance(primary, str) or not SYSTEM_AI_MODEL_RE.fullmatch(primary):
            raise ValueError(f"{svc_key}: primary_model {primary!r} must match {SYSTEM_AI_MODEL_RE.pattern}")
        if is_embedding_model(primary):
            raise ValueError(f"{svc_key}: primary_model {primary!r} is an embedding/rerank model (not supported)")
        fallback = spec.get("fallback_model")
        if fallback is not None and fallback != "":
            if not isinstance(fallback, str) or not SYSTEM_AI_MODEL_RE.fullmatch(fallback):
                raise ValueError(f"{svc_key}: fallback_model {fallback!r} must match {SYSTEM_AI_MODEL_RE.pattern}")
            if is_embedding_model(fallback):
                raise ValueError(f"{svc_key}: fallback_model {fallback!r} is an embedding/rerank model (not supported)")
        else:
            fallback = None
        comment = spec.get("comment")
        if comment is None or comment == "":
            comment_str = f"Org model service {svc_key} ({primary})."
        elif isinstance(comment, str):
            comment_str = comment.replace("\r", " ").replace("\n", " ").strip()
        else:
            raise ValueError(f"{svc_key}: comment must be a string")

        routing: dict[str, Any] = {
            "destinations": [
                {
                    "name": _dest_name(primary),
                    "destination_type": DESTINATION_TYPE,
                    "pay_per_token_config": {"model": f"models/{primary}"},
                }
            ]
        }
        if fallback is not None:
            routing["fallback"] = {
                "destinations": [
                    {
                        "name": _dest_name(fallback),
                        "destination_type": DESTINATION_TYPE,
                        "pay_per_token_config": {"model": f"models/{fallback}"},
                    }
                ]
            }

        rate_limits: list[dict[str, Any]] = [
            {
                "key": "RATE_LIMIT_KEY_USER_DEFAULT",
                "renewal_period": "RATE_LIMIT_RENEWAL_PERIOD_MINUTE",
                "requests": "${var.user_requests_per_minute}",
            },
            {
                "key": "RATE_LIMIT_KEY_SERVICE_PRINCIPAL",
                "principal": "${var.probe_application_id}",
                "renewal_period": "RATE_LIMIT_RENEWAL_PERIOD_MINUTE",
                "requests": "${var.probe_requests_per_minute}",
            },
        ]
        if svc_key not in NON_CODING_SERVICES:
            rate_limits.append(dict(TRIAL_RATE_LIMIT_ENTRY))

        svc_obj: dict[str, Any] = {
            "parent": EXPECTED_PARENT,
            "model_service_id": svc_key,
            "comment": comment_str,
            "config": {
                "routing": routing,
                "rate_limits": rate_limits,
            },
        }
        lifecycle = spec.get("lifecycle")
        if isinstance(lifecycle, dict) and lifecycle:
            svc_obj["lifecycle"] = lifecycle
        rendered_services[svc_key] = svc_obj

    doc = {
        "targets": {
            "kit": {
                "resources": {
                    "model_services": rendered_services,
                }
            }
        }
    }
    problems = check_overlay(doc, env)
    if problems:
        raise ValueError("; ".join(problems))
    return "\n".join(_render_plain_yaml(doc)) + "\n"


def overlay_rel_path(env: str) -> str:
    """Canonical repo-relative path for `<env>`'s model_services overlay."""
    return f"bundles/core/resources/model_services_{env}.yml"


def _has_trial_rate_limit(rate_limits: Any) -> bool:
    if not isinstance(rate_limits, list):
        return False
    return any(
        isinstance(entry, dict)
        and entry.get("key") == "RATE_LIMIT_KEY_SERVICE_PRINCIPAL"
        and entry.get("principal") == "${var.trial_application_id}"
        for entry in rate_limits
    )


def ensure_trial_rate_limit(doc: Any, env: str) -> tuple[str | None, list[str]]:
    """Upgrade a valid legacy `model_services_<env>.yml` overlay doc so every non-assistant, non-judge
    coding service carries the `cap-trial` SP rate-limit entry (`${var.trial_requests_per_minute}`), idempotently.

    Returns `(rendered_plain_yaml, upgraded_service_keys)` when at least one service gained the entry,
    or `(None, [])` when every eligible service already has a `${var.trial_application_id}` entry (or when
    `doc` is invalid, leaving refusal to `check_overlay`).
    """
    if check_overlay(doc, env):
        return None, []
    upgraded_doc = copy.deepcopy(doc)
    svcs = upgraded_doc["targets"]["kit"]["resources"]["model_services"]
    upgraded: list[str] = []
    for svc_key in sorted(svcs):
        if svc_key in NON_CODING_SERVICES:
            continue
        rate_limits = svcs[svc_key]["config"]["rate_limits"]
        if _has_trial_rate_limit(rate_limits):
            continue
        rate_limits.append(dict(TRIAL_RATE_LIMIT_ENTRY))
        upgraded.append(svc_key)
    if not upgraded:
        return None, []
    problems = check_overlay(upgraded_doc, env)
    if problems:
        raise ValueError("; ".join(problems))
    return "\n".join(_render_plain_yaml(upgraded_doc)) + "\n", upgraded
