"""Translate reviewed Studio proposals to draft fields. The service compiles and validates the design."""

import json
import re
from copy import deepcopy
from dataclasses import dataclass, field

from .errors import CliError, safe_text
from .intake import MAX_TEXT_BYTES, body_bytes, check_text
from .review import study_id

FIELDS = {
    2: "purpose_brief",
    3: "value_card",
    4: "metrics",
    5: "claims_matrix",
    6: "environment",
    7: "arms_plan",
}
_INVALID = "This proposal does not match the open design. Reopen the study or ask for a fresh proposal."
_LINKS = (
    "These criteria cannot be updated together with the saved checks and cases. "
    "Keep their IDs, order, targets, evidence sources, attempts and links unchanged."
)
_LOCKED = (
    "This part of the design is locked. Review the saved study before making changes."
)
_TEXT_FIELDS = {
    "pass": "claim_text",
    "check": "ground_truth_ref",
    "fail": "falsifier_rule",
}
_NO_CHANGE = "The proposal leaves the saved design unchanged."


class SourceReviewRequired(CliError):
    """An otherwise valid local edit needs an explicit review of the saved source."""

    def __init__(self):
        super().__init__(
            "Review the existing subject and examples with /review-source first."
        )


def needs_source_review(study: dict | None) -> bool:
    return (
        study is not None
        and study.get("status") == "draft"
        and (study.get("subject") or {}).get("redaction_checked") is not True
    )


def same(a, b) -> bool:
    # Python equality treats true and 1 as identical. They are different on the wire.
    return json.dumps(a, sort_keys=True, allow_nan=False) == json.dumps(
        b, sort_keys=True, allow_nan=False
    )


def _require(condition, message=_INVALID):
    if not condition:
        raise CliError(message)


def checked_outcome(card, rows=None) -> dict | None:
    """Check the optional card before showing it, including in JSON reviews."""
    if not card or "business_outcome" not in card:
        return None
    outcome = card["business_outcome"]
    fields = {"decision": 500, "unit": 100, "measure": 240, "guardrail": 500, "evidence_needed": 500}
    invalid = "Check the business outcome, its primary cases and any percentage target in Studio."
    _require(isinstance(outcome, dict) and set(outcome) <= fields.keys() | {"primary_cases", "target_percent"}, invalid)
    for name, limit in fields.items():
        value = outcome.get(name)
        check_text(value)
        _require(len(value) <= limit and value.isprintable() and safe_text(value) == value.strip(), invalid)
    cases = outcome.get("primary_cases")
    _require(
        isinstance(cases, list) and cases
        and all(isinstance(slug, str) and re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", slug) for slug in cases)
        and len(set(cases)) == len(cases),
        invalid,
    )
    for slug in cases:
        check_text(slug)
    if rows:
        slugs = [row.get("task_slug") for row in rows]
        _require(len(set(slugs)) == len(slugs) and set(cases) <= set(slugs), invalid)
    if "target_percent" in outcome:
        target = outcome["target_percent"]
        _require(type(target) in (int, float) and 0 <= target <= 100, invalid)
    return outcome


def outcome_lines(outcome: dict) -> list[str]:
    cases = outcome["primary_cases"]
    lines = [
        f"Business decision · {outcome['decision']}",
        f"  Acceptance measure · {outcome['measure']}",
        f"  Unit · {outcome['unit']}",
        f"  Primary cases ({len(cases)}) · {', '.join(cases)}",
        "  Each primary case has equal weight. An accepted attempt passes all required checks.",
        "  Repeats and diagnostics add no work items.",
    ]
    if "target_percent" in outcome:
        lines.append(f"  Acceptance target · {outcome['target_percent']}%")
    return [
        *lines,
        f"  Must not regress · {outcome['guardrail']}",
        f"  Outside evidence needed · {outcome['evidence_needed']}",
        "  Human effort and financial impact require separate evidence.",
    ]


@dataclass(frozen=True)
class Draft:
    study_id: str
    revision: int  # 0 only for a new study
    step: int
    changes: dict = field(repr=False)
    readiness: dict = field(default_factory=dict, repr=False)

    def __post_init__(self):
        # review() escapes terminal controls, but must never receive sensitive content.
        check_text(json.dumps(self.changes, ensure_ascii=False, allow_nan=False))

    def preview(self, study: dict | None) -> dict:
        return (
            {**(study or {}), **self.changes}
            if self.revision
            else {"subject": self.changes["subject"], **self.changes.get("design", {})}
        )


def _matrix(matrix: dict) -> list:
    rows = matrix.get("rows")
    _require(
        isinstance(rows, list)
        and rows
        and all(
            isinstance(row, dict) and row.get("proof_status") is None for row in rows
        )
    )
    return rows


def _check_cases(matrix: dict, card: dict, metrics: list) -> None:
    # A first case plan must cover the actual criteria. Never infer a pass rule
    # from prose or let a report-only measurement become a requirement.
    claims = {claim["claim_id"] for claim in card["claims"]}
    kinds = {metric["name"]: metric["kind"] for metric in metrics}
    _require(claims and len(kinds) == len(metrics) and "gating" in kinds.values())
    covered = set()
    rows = _matrix(matrix)
    checked_outcome(card, rows)
    for row in rows:
        required = row["required_metrics"]
        reported = row["report_only_metrics"]
        _require(
            row["claim_id"] in claims
            and required
            and len(set(required + reported)) == len(required) + len(reported)
            and all(kinds.get(name) == "gating" for name in required)
            and all(kinds.get(name) in ("side", "continuous") for name in reported)
        )
        if all(metric["source"] == "tests" for metric in metrics):
            _require(
                row["gating_reward_rule"]
                == " && ".join(f"{name} == 1" for name in required)
            )
        covered.update(row["claims_covered"])
    _require(
        claims == covered,
        "Review the cases. Each saved criterion needs a matching case.",
    )


def _check_brief(brief: dict) -> None:
    _require(
        brief["summary"].strip()
        and any(c["source"].strip() and c["ref"].strip() for c in brief["citations"])
        and any(
            p["title"].strip() and p["description"].strip() for p in brief["pillars"]
        ),
        "Ask Studio for a goal, a source citation and an evaluation focus.",
    )


def _intake(proposal: dict, selected: list[str], requested_id: str | None) -> Draft:
    target = study_id(proposal.get("studyId"))
    check_text(target)
    _require(
        requested_id is None or target == requested_id,
        "Studio proposed a different study ID. Ask for the requested ID again.",
    )
    _require(
        set(proposal) <= {"studyId", "persisted", "subject", "design", "readiness"}
    )
    subject = proposal["subject"]
    _require(
        set(subject)
        <= {
            "subject_ref",
            "subject_kind",
            "example_ids",
            "example_source",
            "byo_runtime",
        }
    )
    _require(
        subject.get("example_ids") == selected
        and (not selected or subject.get("example_source") == "summary")
    )
    _require(subject.get("subject_ref") or selected)
    changes = {"subject": subject}
    if "design" in proposal:
        design = proposal["design"]
        _require(
            subject.get("subject_kind") == "workflow" and not subject.get("byo_runtime")
        )
        _require(isinstance(design, dict) and set(design) == set(FIELDS.values()))
        _require(design["purpose_brief"]["summary"] == subject["subject_ref"])
        _check_brief(design["purpose_brief"])
        _require(all(metric["source"] == "tests" for metric in design["metrics"]))
        _check_cases(design["claims_matrix"], design["value_card"], design["metrics"])
        _require(not design["claims_matrix"].get("suite_name"))
        _require(
            all(row["origin"] == "uploaded" for row in _matrix(design["claims_matrix"]))
        )
        _require(design["environment"]["mode"] == "default_ubuntu")
        changes["design"] = design
    status = proposal.get("readiness", {})
    _require(isinstance(status, dict))
    return Draft(
        target,
        0,
        1,
        changes,
        {k: status[k] for k in ("execution", "blockers", "nextAction", "environmentChecks") if k in status},
    )


def _structure(card: dict) -> dict:
    return {
        **card,
        "business_outcome": (card.get("business_outcome") or {}).get("primary_cases"),
        "non_productivity_caveat": "",
        "claims": [
            {k: v for k, v in c.items() if k not in _TEXT_FIELDS.values()}
            for c in card["claims"]
        ],
    }


def _linked_changes(study: dict, card: dict) -> dict:
    """Mirror client/src/lib/studio-criteria.ts for a linked wording-only revision."""
    before, metrics, brief = (
        study["value_card"],
        study["metrics"],
        study["purpose_brief"],
    )
    subject = study["subject"]
    _require(
        before
        and metrics
        and brief
        and study.get("claims_matrix")
        and subject.get("subject_kind") == "workflow"
        and not subject.get("byo_runtime")
        and same(_structure(before), _structure(card))
        and (
            not before.get("non_productivity_caveat")
            or card.get("non_productivity_caveat")
        )
        and len(metrics) == len(before["claims"]) == len(brief["pillars"]),
        _LINKS,
    )
    links = {}
    for metric, claim, pillar in zip(
        metrics, before["claims"], brief["pillars"], strict=True
    ):
        _require(
            metric["name"] == pillar["title"]
            and metric["name"] not in links
            and metric["description"] == claim["claim_text"] == pillar["description"]
            and metric["source"] == "tests"
            and metric["range"] == [0, 1]
            and metric.get("gating_threshold") is None
            and not any(metric.get(key) for key in ("provenance", "command", "parse")),
            _LINKS,
        )
        links[metric["name"]] = (claim["claim_id"], metric["kind"] == "gating")
    for row in _matrix(study["claims_matrix"]):
        required, reported = row.get("required_metrics"), row["report_only_metrics"]
        _require(
            row["origin"] == "uploaded" and not row.get("lookup") and required, _LINKS
        )
        names = required + reported
        _require(
            len(set(names)) == len(names) == len(row["claims_covered"]) <= 5
            and all(
                name in links and links[name][1] == (name in required) for name in names
            )
            and row["gating_reward_rule"]
            == " && ".join(f"{name} == 1" for name in required)
            and row["claim_id"] == links[required[0]][0]
            and {links[name][0] for name in names} == set(row["claims_covered"]),
            _LINKS,
        )
    descriptions = [claim["claim_text"] for claim in card["claims"]]
    _require(
        all(0 < len(text) <= 200 and text.isprintable() for text in descriptions),
        "Keep each linked pass condition on one line of up to 200 characters.",
    )

    def updated(items):
        return [
            {**item, "description": text}
            for item, text in zip(items, descriptions, strict=True)
        ]

    return {
        "value_card": card,
        "metrics": updated(metrics),
        "purpose_brief": {**brief, "pillars": updated(brief["pillars"])},
    }


def _criteria_changes(study: dict, card: dict) -> dict:
    _require(
        study["status"] == "draft"
        and not study.get("value_card_digest")
        and not study.get("study_lock_digest"),
        _LOCKED,
    )
    _require(study.get("purpose_brief") and card.get("claims"))
    checked_outcome(card, (study.get("claims_matrix") or {}).get("rows"))
    count = card.get("planned_attempts")
    _require(
        count is None or (type(count) is int and 1 <= count <= 5),
        "Choose 1 to 5 attempts per case.",
    )
    if study["subject"].get("byo_runtime"):
        _require(
            all(claim["pre_registered_claim"] != "baseline" for claim in card["claims"])
        )
    for claim in card["claims"]:
        _require(
            all(
                isinstance(claim.get(k), str) and claim[k].strip()
                for k in _TEXT_FIELDS.values()
            )
        )
    if study.get("metrics") or (study.get("claims_matrix") or {}).get("rows"):
        return _linked_changes(study, card)
    return {"value_card": card}


def _step(proposal: dict, study: dict, step: int) -> Draft:
    if needs_source_review(study):
        raise SourceReviewRequired()
    key = FIELDS.get(step)
    _require(
        key
        and proposal.get("proposalKind") == "study_step_proposal"
        and proposal.get("studyId") == study["study_id"]
        and type(proposal.get("expectedRevision")) is int
        and proposal["expectedRevision"] == study["revision_num"]
        and type(proposal.get("step")) is int
        and proposal["step"] == step
        and proposal.get("field") == key
        and same(proposal["before"], study[key])
        and ("proposedTasks" not in proposal or step == 4)
    )
    payload = proposal["payload"]
    _require(payload and isinstance(payload, list if step == 4 else dict))
    if step == 3 and "business_outcome" not in payload:
        # A wording edit from an older assistant may omit the optional field.
        previous = checked_outcome(study[key])
        if previous:
            payload = {**payload, "business_outcome": previous}
    _require(not same(payload, proposal["before"]), _NO_CHANGE)
    _require(
        not study.get("study_lock_digest")
        and study["status"] in ("draft", "card_locked"),
        _LOCKED,
    )
    changes = {key: payload}
    if step == 2:
        _require(
            study["status"] == "draft" and not study.get("value_card_digest"), _LOCKED
        )
        _require(not payload.get("byo_execution_brief"))
        _check_brief(payload)
        if study.get(key):
            # Preserve execution settings and links when editing a saved goal.
            _require(
                same({**study[key], "summary": payload["summary"]}, payload), _LINKS
            )
    elif step == 3:
        changes = _criteria_changes(study, payload)
    elif step in (4, 5):
        # Only the first checks and task plan after a separate card lock.
        _require(
            study["status"] == "card_locked"
            and study.get("value_card_digest")
            and study.get("value_card"),
            _LOCKED,
        )
        _require(not (study.get("claims_matrix") or {}).get("rows"))
        if step == 4:
            _require(
                not study.get("metrics")
                and all(metric["source"] == "tests" for metric in payload)
            )
            if "proposedTasks" in proposal:
                changes["claims_matrix"] = proposal["proposedTasks"]
        if "claims_matrix" in changes:
            metrics = changes.get("metrics") or study.get("metrics")
            _require(metrics)
            _check_cases(changes["claims_matrix"], study["value_card"], metrics)
    elif step in (6, 7):
        # The setup reviewer checks the environment, installation and published
        # services separately. A proposal cannot introduce a case or lock here.
        _require(
            study["status"] == "card_locked"
            and study.get("value_card_digest")
            and study.get("metrics")
            and (study.get("claims_matrix") or {}).get("rows"),
            "Lock the criteria and save the checks and cases before reviewing setup.",
        )
    return Draft(study["study_id"], study["revision_num"], step, changes)


def accept_proposal(
    proposal: dict,
    study: dict | None,
    step: int,
    selected: list[str],
    requested_id: str | None,
) -> Draft:
    try:
        _require(proposal.get("persisted") is False)
        if study is None:
            return _intake(proposal, selected, requested_id)
        return _step(proposal, study, step)
    except (
        KeyError,
        AttributeError,
        IndexError,
        TypeError,
        ValueError,
        RecursionError,
    ):
        raise CliError(_INVALID) from None


def _edit(view: dict, instruction: str, new: bool) -> tuple[int, dict]:
    command, _, value = instruction.partition(" ")
    identifier = None
    if command in (*_TEXT_FIELDS, "case"):
        identifier, _, value = value.strip().partition(" ")
    value = value.strip()
    _require(value, "Include the replacement text. Use /help for the edit commands.")
    check_text(value)
    if command == "goal":
        if new:
            view["subject"]["subject_ref"] = value
        brief = view.get("purpose_brief")
        if brief:
            return 2, {"purpose_brief": {**brief, "summary": value}}
        _require(new, "Ask Studio to draft the goal first.")
        return 1, {}
    if command == "evidence" and new:
        brief = view["purpose_brief"]
        evidence = [c for c in brief["citations"] if c["source"] == "Study intake"]
        _require(len(evidence) == 1, "Ask Studio to revise the citations.")
        evidence[0]["ref"] = value
        return 2, {"purpose_brief": brief}
    if command == "case":
        matrix = view["claims_matrix"]
        matches = [r for r in _matrix(matrix) if r["task_slug"] == identifier]
        _require(len(matches) == 1, "Use the case name shown by /show.")
        row = matches[0]
        _require("protected_answer" not in row, "This question is bound to a private reference. Select a new version to change its wording.")
        _require(
            row["origin"] == "uploaded" and not row.get("lookup"),
            "Review this linked case in Studio.",
        )
        generation = value + "\nAcceptance check — " + row["gating_reward_rule"]
        _require(
            len(generation.encode("utf-16-le")) <= 1000,
            "Shorten the case goal and pass rule to 500 characters.",
        )
        row["prompt_goal"] = value
        return 5, {"claims_matrix": matrix}
    if command == "attempts" and new:
        _require(value in {"1", "2", "3", "4", "5"}, "Choose 1 to 5 attempts per case.")
        view["value_card"]["planned_attempts"] = int(value)
        if view["arms_plan"]:
            view["arms_plan"]["attempts"] = int(value)
            view["arms_plan"].pop("estimated_cost_usd", None)
        return 3, {"value_card": view["value_card"], "arms_plan": view["arms_plan"]}
    _require(
        command in _TEXT_FIELDS or command == "limits",
        "Use /help for the supported edits.",
    )
    card = deepcopy(view["value_card"])
    if command == "limits":
        card["non_productivity_caveat"] = value
    else:
        matches = [c for c in card["claims"] if c["claim_id"] == identifier]
        _require(len(matches) == 1, "Use the criterion ID shown by /show.")
        matches[0][_TEXT_FIELDS[command]] = value
    return 3, _linked_changes(view, card) if new else _criteria_changes(view, card)


def manual_edit(study: dict | None, draft: Draft | None, instruction: str) -> Draft:
    """Edit a copy. A refused or incomplete edit cannot change the proposal under review."""
    _require(study or draft, "Describe your goal first so Studio can propose a design.")
    if study:
        _require(
            study["status"] == "draft"
            and not study.get("value_card_digest")
            and not study.get("study_lock_digest"),
            _LOCKED,
        )
    try:
        view = deepcopy(draft.preview(study) if draft else study)
        step, fields = _edit(view, instruction, study is None)
        if study is None:
            changes = {"subject": view["subject"]}
            if "design" in draft.changes:
                changes["design"] = {**draft.changes["design"], **fields}
            _require(
                not same(changes, draft.changes),
                "That value is already in the proposal.",
            )
            # The original readiness advice may no longer apply to a manual edit.
            execution = draft.readiness.get("execution")
            return Draft(
                draft.study_id,
                0,
                1,
                changes,
                {"execution": execution} if execution else {},
            )
        _require(
            not draft or step == draft.step,
            "Save or discard the proposed change before editing another section.",
        )
        _require(any(not same(study[k], v) for k, v in fields.items()), _NO_CHANGE)
        # Validate the edit and its links first. An invalid edit must never
        # prompt for a write. Rebuild it against the confirmed revision.
        if needs_source_review(study):
            raise SourceReviewRequired()
        return Draft(study["study_id"], study["revision_num"], step, fields)
    except (KeyError, AttributeError, IndexError, TypeError, ValueError):
        raise CliError(
            "This design does not support that edit. Review /show or ask for a revised proposal."
        ) from None


def visible_design(draft: Draft) -> dict:
    """The web client's studyDraft projection excludes citations, inventory and runtime settings."""
    try:
        design = draft.changes["design"]
        brief, card = design["purpose_brief"], design["value_card"]
        plan = design["arms_plan"] or {}
        execution = draft.readiness.get("execution") or brief["execution"]
        visible = {
            "goal": brief["summary"],
            "mode": "current" if plan.get("baseline_only") else "compare",
            "execution": {
                k: execution[k]
                for k in ("kind", "verification", "harness", "target")
                if k in execution
            },
            "attempts": card.get("planned_attempts") or plan["attempts"],
            "checks": [
                {
                    "name": metric["name"],
                    "description": metric["description"],
                    "required": metric["kind"] == "gating",
                    "verify": card["claims"][i]["ground_truth_ref"],
                    "fail": card["claims"][i]["falsifier_rule"],
                }
                for i, metric in enumerate(design["metrics"])
            ],
            "tasks": [
                {
                    "slug": row["task_slug"],
                    "work": row["work_type"],
                    "goal": row["prompt_goal"],
                    "checks": row["required_metrics"] + row["report_only_metrics"],
                    **(
                        {
                            "lookup": {
                                k: row["lookup"][k]
                                for k in ("metric", "source", "rule", "alternative")
                            }
                        }
                        if row.get("lookup")
                        else {}
                    ),
                }
                for row in design["claims_matrix"]["rows"]
            ],
        }
        if outcome := checked_outcome(card, design["claims_matrix"]["rows"]):
            visible["business_outcome"] = outcome
        check_text(json.dumps(visible, ensure_ascii=False, allow_nan=False))
        _require(
            body_bytes(visible) <= MAX_TEXT_BYTES,
            "The draft exceeds the 48 KiB follow-up limit. Review it locally.",
        )
        return visible
    except (KeyError, AttributeError, IndexError, TypeError, ValueError):
        raise CliError(
            "Cannot send this draft as follow-up context. Review it locally with /show."
        ) from None
