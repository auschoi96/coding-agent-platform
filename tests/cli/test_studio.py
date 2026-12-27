"""Offline Studio workflows against synthetic responses in the app's wire format."""

import io
import json
import sys
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory

import pytest

from harnessops import cli, studio
from harnessops.errors import CliError
from harnessops.studio_save import edited_benchmark
from harnessops.transport import HttpError

STUDIES = "/api/cc/studies"
CHAT = "/api/cc/assistant/chat"
SESSION = "/api/cc/assistant/sessions/sess-example"
USER = "person@example.org"
ID = "monthly-export"
GOAL = "How good is my agent at fixing monthly exports?"
RULE = "Each order appears once."
ASTRA = "synthetic.cap_gateway.coding_astra"
ONTOLOGY = "system.ai.genie_one_mcp"
TOOLS = "ontology_get_asset_info,ontology_list_domains,ontology_search"
SUITE = f"envs/prod/suites/{ID}.yaml"
OUTCOME = {
    "decision": "Can billing use the monthly export without duplicate charges?",
    "unit": "monthly order export",
    "measure": "Complete, duplicate-free exports",
    "guardrail": "Every fulfilled order is included.",
    "evidence_needed": "Actual billing errors require invoice corrections and reviews.",
    "primary_cases": ["split-order"],
}


def intake():
    execution = {"kind": "offline", "verification": "offline", "harness": "codex"}
    return {
        "studyId": ID,
        "persisted": False,
        "subject": {"example_ids": [], "subject_kind": "workflow", "subject_ref": GOAL},
        "readiness": {
            "canPrepare": False,
            "blockers": ["No verified setup yet."],
            "nextAction": "Review setup.",
            "inventory": {"private": "excluded-inventory"},
            "execution": execution,
        },
        "design": {
            "purpose_brief": {
                "summary": GOAL,
                "execution": execution,
                "citations": [{"source": "Study intake", "ref": "Section 2, page 3."}],
                "pillars": [{"id": "P1", "title": "unique_rows", "description": RULE}],
                "out_of_scope": [],
            },
            "value_card": {
                "claims": [
                    {
                        "claim_id": "C1",
                        "claim_text": RULE,
                        "ground_truth_source": "independent_test_suite",
                        "ground_truth_ref": "Compare with the order ledger.",
                        "falsifier_rule": "Duplicate order.",
                        "sequence_order": 1,
                        "estimand": "fixed_suite",
                        "pre_registered_claim": "baseline",
                    }
                ],
                "planned_attempts": 5,
                "non_productivity_caveat": "These exports only.",
            },
            "metrics": [
                {
                    "name": "unique_rows",
                    "description": RULE,
                    "kind": "gating",
                    "source": "tests",
                    "direction": "higher_is_better",
                    "schema_version": 1,
                    "template_id": "unique_rows",
                    "unit": None,
                    "range": [0, 1],
                }
            ],
            "claims_matrix": {
                "suite_name": None,
                "rows": [
                    {
                        "task_slug": "split-order",
                        "claim_id": "C1",
                        "claims_covered": ["C1"],
                        "origin": "uploaded",
                        "work_type": "bug fix",
                        "prompt_goal": "Reconcile an order with two shipments.",
                        "required_metrics": ["unique_rows"],
                        "gating_reward_rule": "unique_rows == 1",
                        "report_only_metrics": [],
                    }
                ],
            },
            "environment": {"mode": "default_ubuntu", "allowed_cli_executables": []},
            "arms_plan": {
                "baseline_only": True,
                "job_key": "cap_harbor_codex",
                "attempts": 5,
                "n_concurrent": 2,
                "arms": [],
            },
        },
    }


def saved():
    draft = intake()
    return {
        **draft["design"],
        "subject": {**draft["subject"], "redaction_checked": True},
        "status": "draft",
        "study_id": ID,
        "revision_num": 8,
        "current_step": 3,
        "owner_user": USER,
        "assistant_session_id": "sess-example",
        "value_card_digest": None,
        "study_lock_digest": None,
    }


def copied_source():
    source = saved()
    source.update(
        study_id="earlier",
        status="study_locked",
        current_step=8,
        assistant_session_id="sess-original",
        value_card_digest="a" * 64,
        study_lock_digest="b" * 64,
    )
    source["subject"].update(example_ids=["trace-4"], example_source="summary")
    source["claims_matrix"].update(suite_name="envs/prod/suites/earlier.yaml", sealed_suite_digest="c" * 64)
    source["claims_matrix"]["rows"][0]["proof_status"] = {
        "good": True,
        "weak": True,
        "nop": True,
        "integrity": True,
    }
    return source


def fresh_copy(source=None):
    # POST /studies with reuse_from revalidates the recipe, resets source
    # consent, removes every proof and starts without an assistant session.
    copy = deepcopy(source or copied_source())
    copy.update(
        study_id=ID,
        revision_num=1,
        status="draft",
        current_step=1,
        owner_user=USER,
        assistant_session_id=None,
        value_card_digest=None,
        card_locked_by=None,
        card_locked_at=None,
        study_lock_digest=None,
        study_locked_by=None,
        study_locked_at=None,
        created_at="2026-12-25 01:00:00",
    )
    copy["subject"]["redaction_checked"] = False
    matrix = copy["claims_matrix"]
    matrix["reused_suite"] = matrix["suite_name"]
    del matrix["sealed_suite_digest"]
    for row in matrix["rows"]:
        row.pop("proof_status", None)
    return copy


def revised(study):
    card = deepcopy(study["value_card"])
    card["claims"][0]["claim_text"] = "Each order ID appears exactly once."
    return {
        "proposalKind": "study_step_proposal",
        "studyId": ID,
        "expectedRevision": study["revision_num"],
        "step": 3,
        "field": "value_card",
        "persisted": False,
        "before": deepcopy(study["value_card"]),
        "payload": card,
        "guardrailsChecked": ["G1", "G2", "G3", "G4", "G6"],
    }


def pair(n, message, reply):
    return [
        {"id": f"user-{n}", "role": "user", "text": message},
        {"id": f"assistant-{n}", "role": "assistant", "text": reply},
    ]


class Service:
    user = USER
    features = ("studio",)
    workspace_id = "1234"
    can_edit = True
    persist = True
    reply = "I have a proposal for review."

    def __init__(self, *proposals, study=None):
        self.proposals = iter(proposals)
        self.study = study
        self.source = None
        self.history = (
            pair(0, GOAL, "Here is the last saved reply.") if study and study["assistant_session_id"] else []
        )
        self.gets, self.streams, self.posts = [], [], []
        self.inventory = {
            "published": {
                "state": "checked",
                "agents": [{"harness": "codex", "model": ASTRA}],
                "models": [{"harness": "codex", "service": ASTRA}],
                "tools": [ONTOLOGY],
            },
            "ontology": {"state": "checked", "permitsReads": True},
        }
        self.suggestion = None
        self.execution = None
        self.activity = {"operations": [], "pendingRuns": []}
        self.benchmark = {"state": "missing", "installed": []}

    def get(self, path, params=None):
        self.gets.append(path)
        if self.source is not None and path == f"{STUDIES}/earlier":
            return {"study": deepcopy(self.source), "canEdit": self.can_edit}
        if path == "/api/cc/context":
            return {"user": USER, "workspaceId": self.workspace_id, "target": "prod", "catalog": "synthetic"}
        if path == f"{STUDIES}/{ID}/readiness":
            return {
                "studyId": ID,
                "revision": self.study["revision_num"],
                "readiness": {
                    "inventory": deepcopy(self.inventory),
                    "suggestedPlan": self.suggestion,
                    "execution": self.execution or (self.study.get("purpose_brief") or {}).get("execution"),
                },
            }
        if path == f"{STUDIES}/{ID}":
            if params == {"benchmark": 1}:
                return {"study": deepcopy(self.study), "canEdit": self.can_edit, "benchmark": self.benchmark}
            return {"study": deepcopy(self.study), "canEdit": self.can_edit}
        if path == f"{STUDIES}/{ID}/experience":
            return {"study": deepcopy(self.study), **deepcopy(self.activity)}
        if path == f"{STUDIES}/{ID}/reader-access":
            return {"studyId": ID, "revision": self.study["revision_num"], "state": "missing"}
        if path == SESSION:
            return {"sessionId": "sess-example", "messages": deepcopy(self.history)}
        if path == "/api/cc/benchmarks/suites/exports/versions":
            return deepcopy(self.suite)
        raise AssertionError("Unexpected read")

    def stream(self, path, payload):
        assert path == CHAT
        self.streams.append(deepcopy(payload))
        yield {"type": "session", "sessionId": "sess-example", "title": "private-title"}
        yield {"type": "tool", "event": {"toolName": "private-tool", "ok": True}}
        yield {"type": "delta", "text": "private-delta"}
        proposal = next(self.proposals)
        if proposal is not None:
            yield {
                "type": "study_step_proposal" if self.study else "study_intake_proposal",
                "proposal": proposal,
            }
        messages = pair(len(self.streams), payload["message"], self.reply)
        usage = {"priceStatus": "unknown", "estimatedUsd": None}
        yield {"type": "done", "sessionId": "sess-example", "message": messages[-1], "usage": usage}
        if self.persist:  # Must consume through EOF before checking durable storage.
            self.history += messages

    def post(self, path, payload, *, headers=None):
        self.posts.append((path, deepcopy(payload)))
        if path == STUDIES and "reuse_from" in payload:
            assert self.study is None and self.source is not None
            assert payload == {"study_id": ID, "reuse_from": {"study_id": "earlier", "revision_num": 8}}
            self.study = fresh_copy(self.source)
        elif path == STUDIES:
            assert self.study is None
            design = deepcopy(payload.get("design", {}))
            if design:
                design["claims_matrix"]["suite_name"] = f"envs/prod/suites/{ID}.yaml"
            self.study = {
                **dict.fromkeys(studio.FIELDS.values()),
                "value_card_digest": None,
                "study_lock_digest": None,
                **design,
                "study_id": payload["study_id"],
                "status": "draft",
                "revision_num": 1,
                "current_step": 3 if design else 1,
                "owner_user": USER,
                "subject": payload["subject"],
                "assistant_session_id": payload["assistant_session_id"],
            }
        elif path == f"{STUDIES}/{ID}/lock-card":
            assert payload == {
                "expected_revision": self.study["revision_num"],
                "value_card": self.study["value_card"],
            }
            self.study.update(
                revision_num=self.study["revision_num"] + 1,
                status="card_locked",
                value_card_digest="a" * 64,
                current_step=4,
            )
        else:
            assert (
                path == f"{STUDIES}/{ID}/revisions"
                and payload["expected_revision"] == self.study["revision_num"]
            )
            self.study.update({k: v for k, v in payload.items() if k != "expected_revision"})
            self.study["revision_num"] += 1
        return {"study": deepcopy(self.study)}


@pytest.fixture
def run(monkeypatch):
    parser = cli.build_parser()

    def invoke(client, *argv, lines=()):
        args = parser.parse_args(["--profile", "synthetic", "studio", *argv])
        monkeypatch.setattr(sys, "stdin", io.StringIO("".join(line + "\n" for line in lines)))
        assert args.render is studio.render
        return args.handler(args, client)

    return invoke


def test_reference_question_cannot_be_edited_in_place(run, capsys):
    proposal = intake()
    selected = proposal["design"]["claims_matrix"]["rows"][0]
    selected.update(protected_answer={"question_id": "may", "answer_type": "number", "decimals": 2,
                                      "source_digest": "c" * 64}, question_digest="a" * 64)
    client = Service(proposal)
    run(client, "--study-id", ID, lines=[GOAL, "send", "/edit case split-order Switch to June.", "/quit"])
    assert "bound to a private reference" in capsys.readouterr().err
    assert not client.posts and len(client.streams) == 1


@pytest.mark.parametrize("limit", ["6", "26"])
def test_protected_bound_precedes_model_and_file_access(run, limit):
    client = Service()
    with pytest.raises(CliError, match="7 to 25"):
        run(client, "--questions", "/Workspace/Users/person/eval", "--question-limit", limit, lines=[GOAL, "send"])
    assert not client.posts and not client.streams


def test_vague_goal_review_create_and_reopen(run, capsys):
    proposal = intake()
    client = Service(proposal)
    result = run(
        client, "--study-id", ID, lines=[GOAL, "send", "/case split-order", "yes", "/save", f"create {ID}"]
    )
    assert result == {"state": "created", "studyId": ID, "revision": 1}
    assert client.streams == [
        {
            "pageContext": {"pathname": "/evals", "studio": "new"},
            "message": f"{GOAL}\nUse {ID} as the new study ID.",
        }
    ]
    assert client.posts == [
        (
            STUDIES,
            {
                "study_id": ID,
                "assistant_session_id": "sess-example",
                "design": proposal["design"],
                "subject": {**proposal["subject"], "redaction_checked": True},
            },
        )
    ]
    out, err = capsys.readouterr()
    assert not out
    for text in (
        "Section 2, page 3.",
        "No verified setup yet.",
        "Required",
        "Compare with the order ledger.",
        "Duplicate order.",
        "split-order",
        "Cost unknown",
        "Conversation saved",
        "Unsaved proposal",
    ):
        assert text in err
    for hidden in ("private-title", "private-delta", "private-tool", "excluded-inventory"):
        assert hidden not in err
    assert run(client, "resume", ID, lines=["/save", "/quit"]) == {"state": "closed", "unsaved": False}
    err = capsys.readouterr().err
    assert "Last reply" in err and client.reply in err and "no unsaved proposal" in err
    assert len(client.streams) == len(client.posts) == 1


def test_business_outcome_from_goal_through_local_edits_resume_and_detail(run, monkeypatch, capsys):
    proposal = intake()
    proposal["design"]["value_card"]["business_outcome"] = deepcopy(OUTCOME)
    rows = proposal["design"]["claims_matrix"]["rows"]
    rows.append({**rows[0], "task_slug": "control", "work_type": "diagnostic", "prompt_goal": "Check empty input."})
    client = Service(proposal, None)
    run(client, lines=[
        GOAL, "send", "/edit attempts 2", "/edit pass C1 One row per order.",
        "/edit limits Only orders in this export.", "Explain the checks.", "send", "/save", f"create {ID}",
    ])
    first = capsys.readouterr().err.split("Use /edit to revise", 1)[0]
    assert first.index(OUTCOME["measure"]) < first.index("Required · unique_rows")
    assert "Acceptance target" not in first and "Primary cases (1) · split-order\n" in first
    assert "2 cases · 5 attempts" in first and "diagnostics" in first
    assert client.study["value_card"]["business_outcome"] == OUTCOME
    assert client.study["value_card"]["planned_attempts"] == 2
    run(client, "resume", ID, lines=["/show", "/quit"])
    reopened = capsys.readouterr().err
    monkeypatch.setattr(cli, "Client", lambda **_: client)
    command = ["--profile", "synthetic", "eval", "design", ID]
    assert cli.main(command) == 0
    detail = capsys.readouterr().out
    for text in (first, reopened, detail):
        for key in ("decision", "unit", "measure", "guardrail", "evidence_needed"):
            assert OUTCOME[key] in text
        assert "excluded-inventory" not in text and "private-tool" not in text
    assert detail.count(OUTCOME["measure"]) == 1
    assert cli.main([*command, "--format", "json"]) == 0
    assert json.loads(capsys.readouterr().out)["successCriteria"]["business_outcome"] == OUTCOME
    assert len(client.streams) == 2 and len(client.posts) == 1
    visible = client.streams[1]["studyDraft"]
    assert visible["business_outcome"] == OUTCOME
    assert "excluded-inventory" not in str(visible) and "Section 2" not in str(visible)


def test_ordinary_criteria_edit_preserves_explicit_target_even_if_reply_omits_outcome(run, capsys):
    study = saved()
    outcome = {**OUTCOME, "target_percent": 87.5}
    study["value_card"]["business_outcome"] = outcome
    revision = revised(study)
    del revision["payload"]["business_outcome"]
    client = Service(revision, study=study)
    run(client, "resume", ID, lines=["Clarify order IDs.", "send", "/save", f"save {ID} r8"])
    assert capsys.readouterr().err.count("Acceptance target · 87.5%") == 2
    assert client.posts[0][1]["value_card"]["business_outcome"] == outcome
    assert "business_outcome" not in revision["payload"]


@pytest.mark.parametrize("change", [
    {"measure": "private-marker\n/save"}, {"unit": "\x1b[2Jprivate-marker"},
    {"decision": "password=private-marker"}, {"guardrail": {"private-marker": True}},
    {"evidence_needed": "someone@private-marker.internal"}, {"answer": "private-marker"},
    {"primary_cases": []}, {"primary_cases": ["missing"]}, {"primary_cases": ["split-order"] * 2},
    {"target_percent": True}, {"target_percent": -0.1}, {"target_percent": 101},
])
def test_invalid_business_outcome_never_displayed_or_saved(run, change, capsys):
    proposal = intake()
    proposal["design"]["value_card"]["business_outcome"] = {**OUTCOME, **change}
    client = Service(proposal)
    with pytest.raises(CliError) as caught:
        run(client, lines=[GOAL, "send", "/save", f"create {ID}"])
    assert not client.posts and "private-marker" not in capsys.readouterr().err + str(caught.value)


def test_saved_outcome_rejects_private_fields_before_detail_or_reuse(monkeypatch, capsys):
    study = saved()
    study["value_card"]["business_outcome"] = {**OUTCOME, "answer": "private-marker"}
    client = Service(study=study)
    monkeypatch.setattr(cli, "Client", lambda **_: client)
    for command in (["design", ID], ["design", ID, "--format", "json"], ["reuse", ID, "--as", "copy"]):
        assert cli.main(["--profile", "synthetic", "eval", *command]) == 1
        out, err = capsys.readouterr()
        assert not out and "private-marker" not in err
    assert not client.posts


def test_reuse_does_not_confirm_a_copy_that_lost_the_measure(monkeypatch, capsys):
    client = Service()
    client.source = copied_source()
    client.source["value_card"]["business_outcome"] = deepcopy(OUTCOME)
    post = client.post

    def incomplete_copy(path, payload):
        result = post(path, payload)
        del result["study"]["value_card"]["business_outcome"]
        return result

    client.post = incomplete_copy
    monkeypatch.setattr("builtins.input", lambda: f"create {ID}")
    args = cli.build_parser().parse_args(["--profile", "synthetic", "eval", "reuse", "earlier", "--as", ID])
    with pytest.raises(CliError, match="copied business outcome"):
        args.handler(args, client)
    assert len(client.posts) == 1 and OUTCOME["measure"] in capsys.readouterr().err


def test_document_selection_and_registered_examples(run, capsys):
    draft = intake()
    draft["design"]["value_card"]["business_outcome"] = deepcopy(OUTCOME)
    draft["subject"].update(example_ids=["trace-8", "session-1"], example_source="summary")
    doc = '{"case":"Example ID: private-attachment", "amount": 25.00, "amount": 36.00}\r\n'
    with TemporaryDirectory(dir=Path(__file__).parent) as folder:
        path = Path(folder) / "cases.json"
        path.write_bytes(doc.encode("utf-8-sig"))
        args = [
            "--file",
            str(path),
            "--example-id",
            "trace-8",
            "--example",
            "trace-8",
            "--example-id",
            "session-1",
        ]
        client = Service(draft)
        assert run(client, *args, lines=["yes"])["state"] == "declined"
        assert not client.streams and not client.posts
        result = run(client, *args, lines=["share document", "", "send", "/save", f"create {ID}"])
    assert result["state"] == "created"
    (request,) = client.streams
    assert request["studyDocument"] == {"name": "cases.json", "text": doc}
    assert request["studyExampleIds"] == ["trace-8", "session-1"]
    assert "private-attachment" not in request["message"] and "private-attachment" not in str(client.posts)
    err = capsys.readouterr().err
    assert OUTCOME["measure"] in err and client.study["value_card"]["business_outcome"] == OUTCOME
    assert "25.00" in err and "36.00" in err and str(path) not in err
    assert err.index("Local document preview") < err.index("share document") < err.index("paid Studio turn")


def test_declining_or_plain_chat_cannot_create(run):
    client = Service(intake())
    assert run(client, lines=[GOAL, "yes"])["state"] == "declined"
    assert not client.streams
    assert run(client, lines=[GOAL, "send", "save", "yes", "/save", "yes"])["state"] == "declined"
    assert len(client.streams) == 1 and not client.posts


@pytest.mark.parametrize("flag", [["--non-interactive"], ["--format", "json"]])
def test_no_paid_or_local_content_in_automation(run, flag, capsys):
    client = Service(study=saved())
    decision = run(client, *flag, "--file", "/nonexistent/private.csv", "--example-id", "example-2")
    assert decision["state"] == "review" and "private" not in json.dumps(decision)
    assert client.gets == []
    status = run(client, *flag, "resume", ID)
    assert status["revision"] == 8 and status["studyId"] == ID and "nextAction" in status
    assert SESSION not in client.gets and not client.streams and not client.posts
    assert "sess-example" not in json.dumps(status) and GOAL not in json.dumps(status)
    assert capsys.readouterr() == ("", "")


def test_resume_edited_criteria_syncs_the_linked_fields_only(run, capsys):
    study = saved()
    proposed = revised(study)
    client = Service(proposed, study=study)
    result = run(
        client,
        "resume",
        ID,
        lines=[
            "Be precise about order IDs.",
            "send",
            "/edit fail C1 A shipment ID replaces an order ID.",
            "/save",
            f"save {ID} r8",
        ],
    )
    assert result == {"state": "saved", "studyId": ID, "revision": 9}
    (request,) = client.streams
    assert request == {
        "pageContext": {"pathname": "/evals", "studio": {"studyId": ID, "step": 3, "revision": 8}},
        "sessionId": "sess-example",
        "expectedLastMessageId": "assistant-0",
        "message": "Be precise about order IDs.",
    }
    ((path, patch),) = client.posts
    assert path == f"{STUDIES}/{ID}/revisions"
    assert set(patch) == {"purpose_brief", "value_card", "metrics", "expected_revision", "current_step"}
    assert patch["expected_revision"] == 8
    assert patch["value_card"]["claims"][0]["falsifier_rule"] == "A shipment ID replaces an order ID."
    assert (
        patch["metrics"][0]["description"]
        == patch["purpose_brief"]["pillars"][0]["description"]
        == (proposed["payload"]["claims"][0]["claim_text"])
    )
    output = capsys.readouterr().err
    assert "value_card.claims[0].claim_text" in output and '"before"' in output and '"after"' in output


def test_local_manual_edit_without_model_or_linked_conversation(run):
    original = {**saved(), "assistant_session_id": None}
    client = Service(study=original)
    result = run(
        client,
        "resume",
        ID,
        lines=[
            "/edit pass C1 Keep each order exactly once.",
            "/edit pass C2 Never use this.",
            "/save",
            f"save {ID} r8",
        ],
    )
    assert result["revision"] == 9 and not client.streams and SESSION not in client.gets
    assert client.posts[0][1]["metrics"][0]["description"] == "Keep each order exactly once."
    assert "assistant_session_id" not in client.posts[0][1]


def test_multiturn_design_projects_only_visible_context_and_pins_examples(run):
    draft = intake()
    draft["subject"].update(example_ids=["case-3"], example_source="summary")
    client = Service(draft, None)
    result = run(
        client,
        lines=[
            "Example ID: case-3",
            "send",
            "/edit evidence Revised citation.",
            "/edit attempts 2",
            "/edit goal Retain unique orders.",
            "/edit case split-order Check duplicate shipments.",
            "/edit pass C1 A row per unique order.",
            "Why is this a useful baseline?",
            "send",
            "/save",
            f"create {ID}",
        ],
    )
    assert result["state"] == "created"
    first, second = client.streams
    assert first["studyExampleIds"] == second["studyExampleIds"] == ["case-3"]
    assert second["sessionId"] == "sess-example"
    assert "expectedLastMessageId" not in first
    assert second["expectedLastMessageId"] == "assistant-1"
    assert second["studyDraft"] == {
        "mode": "current",
        "attempts": 2,
        "execution": intake()["readiness"]["execution"],
        "goal": "Retain unique orders.",
        "checks": [
            {
                "name": "unique_rows",
                "description": "A row per unique order.",
                "required": True,
                "verify": "Compare with the order ledger.",
                "fail": "Duplicate order.",
            }
        ],
        "tasks": [
            {
                "slug": "split-order",
                "work": "bug fix",
                "checks": ["unique_rows"],
                "goal": "Check duplicate shipments.",
            }
        ],
    }
    assert "Revised citation." not in str(second) and "excluded-inventory" not in str(second)
    design = client.posts[0][1]["design"]
    assert design["value_card"]["planned_attempts"] == design["arms_plan"]["attempts"] == 2
    assert design["purpose_brief"]["citations"][0]["ref"] == "Revised citation."
    assert draft == {**intake(), "subject": draft["subject"]}  # Local edits do not mutate the SSE payload.


@pytest.mark.parametrize(
    "reason", ["wrong_id", "persisted", "examples", "redaction", "proof", "extra", "secret"]
)
def test_unrelated_or_unreviewable_intake_never_written(run, reason, capsys):
    proposal = intake()
    if reason == "wrong_id":
        proposal["studyId"] = "different"
    elif reason == "persisted":
        proposal["persisted"] = True
    elif reason == "examples":
        proposal["subject"]["example_ids"] = ["invented"]
    elif reason == "redaction":
        proposal["subject"]["redaction_checked"] = True
    elif reason == "proof":
        proposal["design"]["claims_matrix"]["rows"][0]["proof_status"] = {"good": True}
    elif reason == "extra":
        proposal["design"]["study_lock_digest"] = "f" * 64
    else:
        proposal["design"]["purpose_brief"]["citations"][0]["ref"] = "password=private-marker"
    client = Service(proposal)
    with pytest.raises(CliError) as caught:
        run(client, "--study-id", ID, lines=[GOAL, "send", "/save", f"create {ID}"])
    assert not client.posts
    assert "private-marker" not in str(caught.value) + capsys.readouterr().err


@pytest.mark.parametrize(
    "change",
    [
        {"studyId": "other"},
        {"expectedRevision": 7},
        {"expectedRevision": True},
        {"step": 2},
        {"field": "arms_plan"},
        {"before": None},
        {"persisted": 0},
        {"proposedTasks": {"rows": []}},
        {"proposalKind": "draft_proposal"},
    ],
)
def test_step_identity_preconditions(run, change):
    study = saved()
    client = Service({**revised(study), **change}, study=study)
    with pytest.raises(CliError, match="proposal"):
        run(client, "resume", ID, lines=["Revise it.", "send", "/save", f"save {ID} r8"])
    assert not client.posts


@pytest.mark.parametrize(
    "bad",
    [
        "attempts",
        "claim_id",
        "sequence_order",
        "pre_registered_claim",
        "ground_truth_source",
        "caveat",
        "metric",
        "pillar",
        "rule",
        "mapping",
        "lookup",
        "proof",
        "source",
        "locks",
        "noop",
    ],
)
def test_incompatible_criteria_do_not_break_existing_links(run, bad):
    study = saved()
    proposal = revised(study)
    row = study["claims_matrix"]["rows"][0]
    if bad == "attempts":
        proposal["payload"]["planned_attempts"] = 4
    elif bad == "caveat":
        del proposal["payload"]["non_productivity_caveat"]
    elif bad == "metric":
        study["metrics"][0]["description"] = "An unrelated condition"
    elif bad == "pillar":
        study["purpose_brief"]["pillars"][0]["title"] = "changed"
    elif bad == "rule":
        row["gating_reward_rule"] = "unique_rows == 0"
    elif bad == "mapping":
        row["claims_covered"] = ["C2"]
    elif bad == "source":
        row["origin"] = "from_session"
    elif bad == "lookup":
        row["lookup"] = {"source": "Another rule"}
    elif bad == "proof":
        row["proof_status"] = {"good": True}
    elif bad == "locks":
        study["value_card_digest"] = "a" * 64
    elif bad == "noop":
        proposal["payload"] = proposal["before"]
    else:
        proposal["payload"]["claims"][0][bad] = "changed"
    client = Service(proposal, study=study)
    with pytest.raises(CliError):
        run(client, "resume", ID, lines=["Change one condition.", "send", "/save", f"save {ID} r8"])
    assert not client.posts


@pytest.mark.parametrize("mode", ["stale", "access", "different_body", "changed_session"])
def test_recheck_after_action_specific_review(run, mode):
    study = saved()
    client = Service(revised(study), study=study)
    original = client.get

    def change_after_review(path, params=None):
        # A third history read follows resume and pre-send, then the save checks again.
        if client.gets.count(SESSION) == 3:
            if mode == "stale":
                study["revision_num"] += 1
            elif mode == "access":
                client.can_edit = False
            elif mode == "different_body":
                study["purpose_brief"]["summary"] = "Something else."
            else:
                client.history += pair(6, "Changed", "Revised elsewhere.")
        return original(path)

    client.get = change_after_review
    with pytest.raises(CliError, match="changed"):
        run(client, "resume", ID, lines=["Revise it.", "send", "/save", f"save {ID} r8"])
    assert len(client.streams) == 1 and not client.posts


@pytest.mark.parametrize(
    "mode", ["conflict", "drop", "different_revision", "different_case", "different_owner", "lost_outcome"]
)
def test_missing_or_mismatched_save_receipt_is_not_retried(run, mode):
    proposal = intake()
    if mode == "lost_outcome":
        proposal["design"]["value_card"]["business_outcome"] = deepcopy(OUTCOME)
    client = Service(proposal)
    post = client.post

    def interrupted(path, payload):
        response = post(path, payload)
        if mode == "conflict":
            raise HttpError(409)
        if mode == "drop":
            raise CliError("Network error")
        if mode == "different_revision":
            response["study"]["revision_num"] = 4
        if mode == "different_owner":
            response["study"]["owner_user"] = "another@example.org"
        if mode == "different_case":
            response["study"]["claims_matrix"]["rows"][0]["prompt_goal"] = "Changed"
        if mode == "lost_outcome":
            del response["study"]["value_card"]["business_outcome"]
        return response

    client.post = interrupted
    with pytest.raises(CliError, match="studio resume"):
        run(client, lines=[GOAL, "send", "/save", f"create {ID}"])
    assert len(client.posts) == 1


@pytest.mark.parametrize("status", [401, 403, 409, 429])
def test_refusal_after_stream_headers_is_visible_without_exposing_text_or_retrying(run, status, capsys):
    client = Service(intake())
    stream = client.stream

    def refused(path, payload):
        frames = list(stream(path, payload))
        yield from frames[:-1]
        yield {"type": "error", "status": status, "error": "private-marker"}

    client.stream = refused
    with pytest.raises(CliError, match=f"HTTP {status}") as exc:
        run(client, lines=[GOAL, "send", "/save", f"create {ID}"])
    assert len(client.streams) == 1 and not client.posts
    assert "private-marker" not in str(exc.value) + capsys.readouterr().err


@pytest.mark.parametrize(
    "mode",
    [
        "truncated",
        "duplicate_done",
        "late_error",
        "no_session",
        "second_session",
        "bad_role",
        "admin",
        "wrong_context",
        "multiple",
        "mismatched_done",
        "stream_failed",
        "embedded",
    ],
)
def test_incomplete_or_ambiguous_stream_never_yields_an_action(run, mode, capsys):
    client = Service(intake())
    stream = client.stream

    def malformed(path, payload):
        frames = list(stream(path, payload))
        if mode == "truncated":
            frames.pop()
        elif mode == "duplicate_done":
            frames.append(frames[-1])
        elif mode == "late_error":
            frames.append({"type": "error", "error": "private-marker"})
        elif mode == "no_session":
            frames.pop(0)
        elif mode == "second_session":
            frames.insert(1, frames[0])
        elif mode == "bad_role":
            frames[-1]["message"]["role"] = "user"
        elif mode == "admin":
            frames[-2] = {"type": "draft_proposal", "proposal": {"proposalToken": "private-marker"}}
        elif mode == "wrong_context":
            frames[-2]["type"] = "study_step_proposal"
        elif mode == "multiple":
            frames.insert(-1, frames[-2])
        elif mode == "mismatched_done":
            frames[-1]["sessionId"] = "sess-other"
        elif mode == "embedded":
            frames[-1]["message"]["studyProposals"] = [intake()]
        yield from frames
        if mode == "stream_failed":
            raise CliError("private-marker")

    client.stream = malformed
    with pytest.raises(CliError, match="complete") as caught:
        run(client, lines=[GOAL, "send", "/save", f"create {ID}"])
    assert len(client.streams) == 1 and not client.posts
    output = capsys.readouterr().err
    assert "private-marker" not in output + str(caught.value) and "Conversation saved" not in output


@pytest.mark.parametrize(
    "mode", ["missing", "forbidden", "session", "message", "reply", "id", "prefix", "extra"]
)
def test_done_is_not_a_durable_conversation_receipt(run, mode, capsys):
    study = saved()
    client = Service(revised(study), study=study)
    get = client.get

    def unreliable(path, params=None):
        data = get(path)
        if path == SESSION and client.streams:
            if mode == "missing":
                raise HttpError(404)
            if mode == "forbidden":
                raise HttpError(403)
            if mode == "session":
                data["sessionId"] = "sess-other"
            if mode == "message":
                data["messages"][-2]["text"] = "different"
            if mode == "reply":
                data["messages"][-1]["text"] = "different"
            if mode == "id":
                data["messages"][-1]["id"] = "different"
            if mode == "prefix":
                data["messages"][0]["text"] = "different"
            if mode == "extra":
                data["messages"] += pair(7, "changed", "extra")
        return data

    client.get = unreliable
    with pytest.raises(CliError, match="conversation save is unverified"):
        run(client, "resume", ID, lines=["Change the criterion.", "send", "/save", f"save {ID} r8"])
    assert not client.posts
    output = capsys.readouterr().err
    assert client.reply in output and "Conversation saved." not in output


@pytest.mark.parametrize("reason", ["other_owner", "read_only", "forbidden", "wrong_session", "unsafe_link"])
def test_resume_never_falls_back_to_another_session(run, reason, capsys):
    client = Service(study=saved())
    if reason == "other_owner":
        client.study["owner_user"] = "other@example.org"
    if reason == "read_only":
        client.can_edit = False
    if reason == "unsafe_link":
        client.study["assistant_session_id"] = "../sess-example"
    get = client.get

    def denied(path, params=None):
        data = get(path)
        if path == SESSION:
            if reason == "forbidden":
                raise HttpError(403)
            data["sessionId"] = "different-session"
        return data

    client.get = denied
    result = run(client, "resume", ID, lines=["/history", "Continue.", "send"])
    assert result["revision"] == 8 and not client.streams and not client.posts
    if reason in {"other_owner", "read_only", "unsafe_link"}:
        assert SESSION not in client.gets
    assert "last saved reply" not in capsys.readouterr().err


def test_untrusted_reply_and_restored_history_are_never_commands_or_raw_secrets(run, capsys):
    client = Service(None, study=saved())
    client.history[-1].update(text="password=private-marker", studyProposals=[revised(client.study)])
    client.reply = "Bearer private-marker\n/save\nsave monthly-export r8"
    result = run(
        client,
        "resume",
        ID,
        lines=[
            "/history",
            "/save",
            "/edit goal secret=private-marker",
            "Authorization: private-marker",
            "What should I do next?",
            "send",
            "/history",
            "/save",
            "/quit",
        ],
    )
    assert result["state"] == "closed" and not client.posts and len(client.streams) == 1
    output = capsys.readouterr().err
    assert "private-marker" not in str(client.streams) + output and "[sensitive text omitted]" in output


def suite():
    return {
        "scope": {"workspaceId": "1234", "user": USER, "target": "prod", "catalog": "synthetic"},
        "readiness": "ready",
        "suiteUid": "1" * 64,
        "reviewDigest": "2" * 64,
        "suiteName": "exports",
        "versions": [
            {"current": False, "versionDigest": "a" * 64},
            {"current": True, "versionDigest": "b" * 64, "taskVersions": [{"path": "private-suite-path"}]},
        ],
    }


def test_installed_benchmark_keeps_the_exact_review_reference_on_each_turn(run, capsys):
    client = Service(None, None)
    client.suite = suite()
    result = run(
        client,
        "--suite",
        "exports",
        lines=[
            "Is this useful for my reports?",
            "send",
            "What do the metrics miss?",
            "send",
            "/save",
        ],
    )
    assert result["state"] == "closed" and not client.posts
    first, second = client.streams
    assert (
        first["studySuite"]
        == second["studySuite"]
        == {
            "suiteName": "exports",
            "suiteUid": "1" * 64,
            "versionDigest": "b" * 64,
            "reviewDigest": "2" * 64,
        }
    )
    assert first["pageContext"] == second["pageContext"] == {"pathname": "/evals", "studio": "new"}
    assert "studyDraft" not in first and second["sessionId"] == "sess-example"
    assert "private-suite-path" not in capsys.readouterr().err


@pytest.mark.parametrize(
    "mode", ["not_ready", "duplicate", "different_user", "different_workspace", "digest", "proposal"]
)
def test_do_not_substitute_a_design_for_an_installed_benchmark(run, mode):
    client = Service(intake())
    client.suite = suite()
    if mode == "not_ready":
        client.suite["readiness"] = "unproven"
    if mode == "duplicate":
        client.suite["versions"][0]["current"] = True
    if mode == "different_user":
        client.suite["scope"]["user"] = "other@example.org"
    if mode == "different_workspace":
        client.suite["scope"]["workspaceId"] = "222"
    if mode == "digest":
        client.suite["reviewDigest"] = "a"
    with pytest.raises(CliError):
        run(client, "--suite", "exports", lines=["What can I learn?", "send", "/save", f"create {ID}"])
    assert len(client.streams) == (1 if mode == "proposal" else 0) and not client.posts


@pytest.mark.parametrize(
    "arguments",
    [
        ["--study-id", "../other"],
        ["--suite", "UPPER"],
        ["--example-id", "other/evil"],
        ["--study-id", ID, "resume", ID],
        ["--file", "first.md", "--file", "second.md"],
        ["--suite", "other", "resume", ID],
        [item for i in range(101) for item in ("--example-id", f"case-{i}")],
    ],
)
def test_invalid_selection_is_local_only(run, arguments):
    client = Service()
    with pytest.raises(CliError) as caught:
        run(client, *arguments)
    assert caught.value.code == 2 and not (client.gets or client.posts or client.streams)


def test_paste_including_slash_commands_is_just_text(run):
    proposal = intake()
    proposal["subject"].update(example_ids=["t-123"], example_source="summary")
    client = Service(proposal)
    pasted = ["One report.", "", "Example ID: t-123", "/save", f"create {ID}"]
    result = run(client, lines=["/paste", *pasted, "/end", "send", "/quit"])
    assert result == {"state": "closed", "unsaved": True}
    assert not client.posts
    (request,) = client.streams
    assert request["message"] == "\n".join(pasted) and request["studyExampleIds"] == ["t-123"]


def test_payload_and_paste_limits_in_utf8(run):
    client = Service(None)
    limit = "合" * 2730 + "ab"
    run(client, lines=[limit + "x", "/paste", limit + "x", "/end", limit, "send", "/quit"])
    (request,) = client.streams
    assert request["message"] == limit


def test_resume_with_evidence_reads_only_until_a_message_and_can_detach(run):
    client = Service(None, None, study=saved())
    with TemporaryDirectory(dir=Path(__file__).parent) as folder:
        path = Path(folder) / "notes.md"
        path.write_text("Monthly report.")
        args = ["--example-id", "t1", "resume", ID, "--file", str(path), "--example-id", "t2"]
        run(client, *args, lines=["share document", "/quit"])
        assert not (client.posts or client.streams)
        run(client, *args, lines=["share document", "Check this.", "send", "/detach", "Why?", "send", "/quit"])
        with pytest.raises(CliError, match="only once"):
            run(client, "--file", str(path), *args)
    first, second = client.streams
    assert first["studyDocument"] == {"name": "notes.md", "text": "Monthly report."}
    assert "studyDocument" not in second
    assert first["studyExampleIds"] == second["studyExampleIds"] == ["t1", "t2"]


def test_subject_only_creation_does_not_lock_or_ask_for_another_turn(run):
    proposal = intake()
    del proposal["design"], proposal["readiness"]
    client = Service(proposal)
    run(client, lines=[GOAL, "send", "/edit goal Fix monthly exports.", "/save", f"create {ID}"])
    assert len(client.streams) == len(client.posts) == 1
    payload = client.posts[0][1]
    assert "design" not in payload and payload["subject"]["subject_ref"] == "Fix monthly exports."
    run(client, "resume", ID, lines=["/quit"])
    assert len(client.streams) == len(client.posts) == 1


def section(step, revision, payload, before=None):
    return {
        "proposalKind": "study_step_proposal",
        "studyId": ID,
        "step": step,
        "field": studio.FIELDS[step],
        "expectedRevision": revision,
        "before": before,
        "payload": payload,
        "persisted": False,
        "guardrailsChecked": ["G1", "G2", "G3", "G4", "G6"],
    }


def incomplete():
    return {
        **saved(),
        "current_step": 6,
        "status": "card_locked",
        "value_card_digest": "a" * 64,
        "arms_plan": None,
        "environment": None,
    }


def ontology_plan():
    return {
        "job_key": "cap_harbor_codex",
        "current_model": f"openai/{ASTRA}",
        "reasoning_effort": "high",
        "attempts": 5,
        "n_concurrent": 2,
        "shipped_components": "none",
        "arms": [{"name": "with-ontology", "mcp_servers": ONTOLOGY, "mcp_tools": TOOLS}],
    }


def comparison():
    study = incomplete()
    study["claims_matrix"]["suite_name"] = SUITE
    study["environment"] = {"mode": "default_ubuntu", "allowed_cli_executables": []}
    study["value_card"]["claims"][0]["pre_registered_claim"] = "better"
    study["purpose_brief"]["execution"].update(kind="tool", target="Unity Ontology")
    return study


@pytest.mark.parametrize("combined", [True, False])
def test_subject_only_to_reviewed_cases_after_separate_lock(run, monkeypatch, capsys, combined):
    first = intake()
    design = first.pop("design")
    first.pop("readiness")
    tasks = {**design["claims_matrix"], "suite_name": SUITE}
    metrics = section(4, 4, design["metrics"])
    if combined:
        metrics["proposedTasks"] = tasks
    client = Service(
        first,
        section(2, 1, design["purpose_brief"]),
        section(3, 2, design["value_card"]),
        metrics,
        section(5, 5, tasks),
    )
    run(client, lines=[GOAL, "send", "/save", f"create {ID}"])
    for rev in (1, 2):
        run(client, "resume", ID, lines=["Draft the next section.", "send", "/save", f"save {ID} r{rev}"])
    assert client.study["status"] == "draft" and client.study["environment"] is None
    assert not any(path.endswith("lock-card") for path, _ in client.posts)
    lock = cli.build_parser().parse_args(["--profile", "synthetic", "eval", "lock", ID])
    monkeypatch.setattr(sys, "stdin", io.StringIO("lock criteria\n"))
    assert lock.handler(lock, client)["state"] == "card_locked"
    assert client.study["environment"] is None
    for rev in (4,) if combined else (4, 5):
        run(client, "resume", ID, lines=["Draft the checks and cases.", "send", "/save", f"save {ID} r{rev}"])
        if rev == 4 and not combined:
            assert client.study["current_step"] == 5 and not client.study["environment"]
    assert client.study["status"] == "card_locked" and client.study["current_step"] == 6
    assert client.study["environment"] == {"mode": "default_ubuntu", "allowed_cli_executables": []}
    assert client.study["arms_plan"] == {
        **design["arms_plan"],
        "current_model": f"openai/{ASTRA}",
        "reasoning_effort": "high",
    }
    assert client.study["claims_matrix"] == tasks
    assert [p["pageContext"]["studio"]["step"] for p in client.streams[1:]] == (
        [2, 3, 4] if combined else [2, 3, 4, 5]
    )
    assert len(client.posts) == (5 if combined else 6)
    review_text = capsys.readouterr().err
    for value in [ASTRA, SUITE, "High reasoning", "default_ubuntu"]:
        assert value in review_text


@pytest.mark.parametrize("mode", ["manual", "step6"])
def test_repair_missing_environment_and_suite_without_replacing_rows(run, mode):
    study = incomplete()
    original = deepcopy(study["claims_matrix"]["rows"])
    client = Service(section(6, 8, {"mode": "default_ubuntu", "allowed_cli_executables": []}), study=study)
    lines = ["/setup"] if mode == "manual" else ["Propose the stock environment.", "send"]
    run(client, "resume", ID, lines=[*lines, "/save", f"save {ID} r8"])
    assert len(client.streams) == (mode == "step6")
    if client.streams:
        assert client.streams[0]["pageContext"]["studio"]["step"] == 6
    ((path, patch),) = client.posts
    assert path.endswith("/revisions") and patch["current_step"] == 7
    assert patch["claims_matrix"] == {"suite_name": SUITE, "rows": original}
    assert patch["environment"] == {"mode": "default_ubuntu", "allowed_cli_executables": []}
    assert "value_card" not in patch and "status" not in patch


@pytest.mark.parametrize("mode", ["manual", "step7"])
def test_verified_ontology_plan_reviewed_with_domain_without_grant(run, capsys, mode):
    plan = {**ontology_plan(), "ontology_domain": "Order Operations"}
    client = Service(section(7, 8, plan), study=comparison())
    client.suggestion = ontology_plan()
    lines = ["/setup --domain Order Operations"] if mode == "manual" else ["Compare with Ontology.", "send"]
    run(client, "resume", ID, lines=[*lines, "/save", f"save {ID} r8"])
    assert client.posts == [
        (f"{STUDIES}/{ID}/revisions", {"expected_revision": 8, "arms_plan": plan, "current_step": 7})
    ]
    output = capsys.readouterr().err
    assert "Order Operations" in output and "access unverified" in output and TOOLS in output


def test_explicit_non_ontology_service_matches_the_requested_published_target(run):
    target = "synthetic.services.orders"
    plan = {**ontology_plan(), "arms":[{"name":"with-tool","mcp_servers":target}]}
    study = comparison()
    study["purpose_brief"]["execution"]["target"] = target
    study["claims_matrix"]["rows"][0]["lookup"] = {
        "metric":"unique_rows", "source":"Orders manual", "rule":"Only fulfilled orders", "alternative":"All orders"
    }
    client = Service(section(7, 8, plan), study=study)
    client.inventory["published"]["tools"] = [target]
    run(client, "resume", ID, lines=["Compare the orders service.", "send", "/save", f"save {ID} r8"])
    assert client.posts[0][1]["arms_plan"] == plan
    for advertised in ([], [target, target], [target + "X"]):
        other = Service(section(7, 8, plan), study=study)
        other.inventory["published"]["tools"] = advertised
        with pytest.raises(CliError):
            run(other, "resume", ID, lines=["Compare the orders service.", "send", "/save", f"save {ID} r8"])
        assert not other.posts


@pytest.mark.parametrize(
    "bad", ["broad", "command", "scope", "effort", "attempts", "model", "access", "domain", "reader"]
)
def test_unverified_or_broader_setup_cannot_be_saved(run, capsys, bad):
    plan = ontology_plan()
    client = Service(section(7, 8, plan), study=comparison())
    if bad == "broad":
        del plan["arms"][0]["mcp_tools"]
    if bad == "command":
        plan["arms"][0]["command_argv_json"] = '["private-marker"]'
    if bad == "scope":
        plan["arms"][0]["mcp_tools"] = "*"
    if bad == "effort":
        del plan["reasoning_effort"]
    if bad == "attempts":
        plan["attempts"] = 1
    if bad == "model":
        client.inventory["published"]["models"] = []
    if bad == "access":
        client.inventory["ontology"]["permitsReads"] = False
    if bad == "domain":
        plan["ontology_domain"] = "token=private-marker"
    if bad == "reader":
        client.study["purpose_brief"]["execution"]["kind"] = "data"
    with pytest.raises(CliError):
        run(client, "resume", ID, lines=["Revise the plan.", "send", "/save", f"save {ID} r8"])
    assert not client.posts and "private-marker" not in capsys.readouterr().err


@pytest.mark.parametrize(
    "bad", ["custom", "runtime", "commands", "clean_install", "live_workspace", "wrong_target"]
)
def test_never_replace_requested_environment_or_cross_workspace_suite(run, bad):
    study = incomplete()
    env = {"mode": "default_ubuntu", "allowed_cli_executables": []}
    if bad == "custom":
        study["environment"] = {"mode": "custom_image", "image_slug": "important"}
    elif bad == "runtime":
        study["subject"]["byo_runtime"] = {"runtime_kind": "container_baked"}
    elif bad == "commands":
        env["allowed_cli_executables"] = ["bash"]
    elif bad == "wrong_target":
        study["claims_matrix"] = None
    else:
        study["purpose_brief"]["execution"]["verification"] = bad
    proposal = section(6, 8, env, study["environment"])
    if bad == "wrong_target":
        matrix = {**saved()["claims_matrix"], "suite_name": f"envs/other/suites/{ID}.yaml"}
        proposal = section(5, 8, matrix)
    client = Service(proposal, study=study)
    with pytest.raises(CliError):
        run(
            client,
            "resume",
            ID,
            lines=[f"/step {proposal['step']}", "Set this up.", "send", "/save", f"save {ID} r8"],
        )
    assert not client.posts


def test_disappearing_model_after_review_invalidates_the_setup(run):
    client = Service(study=incomplete())
    get = client.get

    def changed(path, params=None):
        data = get(path, params)
        if path.endswith("/readiness") and client.gets.count(path) == 2:
            data["readiness"]["inventory"]["published"]["models"] = []
        return data

    client.get = changed
    with pytest.raises(CliError, match="changed"):
        run(client, "resume", ID, lines=["/setup", "/save", f"save {ID} r8"])
    assert not client.posts


def test_unverified_default_is_not_pinned_and_saving_requires_explicit_review(run, capsys):
    client = Service(study=incomplete())
    client.inventory["published"]["models"] = []
    assert run(client, "resume", ID, lines=["/setup", "/save", "yes"])["state"] == "declined"
    assert not client.posts
    run(client, "resume", ID, lines=["/setup", "/save", f"save {ID} r8"])
    assert "Job default" in capsys.readouterr().err
    assert client.study["arms_plan"] == saved()["arms_plan"]
    assert not client.streams


def test_case_proposal_preserves_explicit_prior_environment_and_setup(run):
    study = incomplete()
    matrix = study.pop("claims_matrix")
    matrix["suite_name"] = SUITE
    study.update(
        claims_matrix=None,
        environment={"mode": "custom_image", "image_slug": "existing"},
        arms_plan=saved()["arms_plan"],
    )
    client = Service(section(5, 8, matrix), study=study)
    run(client, "resume", ID, lines=["Add the cases.", "send", "/save", f"save {ID} r8"])
    patch = client.posts[0][1]
    assert patch == {"expected_revision": 8, "current_step": 6, "claims_matrix": matrix}


def test_discovery_outage_leaves_offline_defaults_unpinned(run):
    client = Service(study=incomplete())
    get = client.get

    def unavailable(path, params=None):
        if path.endswith("/readiness"):
            raise HttpError(503)
        return get(path, params)

    client.get = unavailable
    run(client, "resume", ID, lines=["/setup", "/save", f"save {ID} r8"])
    assert client.study["arms_plan"] == saved()["arms_plan"]
    assert client.study["environment"] == saved()["environment"]


@pytest.mark.parametrize("step", [2, 3, 4, 5])
def test_first_section_for_an_existing_study_is_a_revision_only(run, step):
    original = saved()
    field = {2: "purpose_brief", 3: "value_card", 4: "metrics", 5: "claims_matrix"}
    original["claims_matrix"]["suite_name"] = f"envs/prod/suites/{ID}.yaml"
    study = {
        **original,
        "current_step": step,
        "assistant_session_id": None,
        **{name: None for i, name in field.items() if i >= step},
    }
    if step > 3:
        study.update(status="card_locked", value_card_digest="a" * 64)
    proposal = {
        "proposalKind": "study_step_proposal",
        "studyId": ID,
        "expectedRevision": 8,
        "step": step,
        "field": field[step],
        "persisted": False,
        "before": None,
        "payload": original[field[step]],
        "guardrailsChecked": ["G1", "G2", "G3", "G4", "G6"],
    }
    if step == 4:
        proposal["proposedTasks"] = original["claims_matrix"]
    client = Service(proposal, study=study)
    result = run(client, "resume", ID, lines=["Draft the next part.", "send", "/save", f"save {ID} r8"])
    assert result["revision"] == 9
    assert client.streams[0]["pageContext"]["studio"]["step"] == step
    ((path, patch),) = client.posts
    assert path == f"{STUDIES}/{ID}/revisions" and patch["assistant_session_id"] == "sess-example"
    assert patch[field[step]] == proposal["payload"]
    assert "status" not in patch and "value_card_digest" not in patch
    if step == 4:
        assert patch["claims_matrix"] == proposal["proposedTasks"]


def test_locked_criteria_remain_locked_for_chat_and_manual_edits(run):
    study = {**saved(), "status": "card_locked", "value_card_digest": "a" * 64}
    client = Service(revised(study), study=study)
    with pytest.raises(CliError, match="locked"):
        run(
            client,
            "resume",
            ID,
            lines=[
                "/edit pass C1 Changed.",
                "/save",
                "/step 3",
                "Change this.",
                "send",
                "/save",
                f"save {ID} r8",
            ],
        )
    assert len(client.streams) == 1 and not client.posts


@pytest.mark.parametrize("bad", ["claims", "missing", "side", "rule", "proof", "citation"])
def test_incomplete_or_unbound_combined_design_is_not_offered_for_saving(run, bad):
    proposal = intake()
    design = proposal["design"]
    row = design["claims_matrix"]["rows"][0]
    if bad == "claims":
        row["claims_covered"] = ["C2"]
    if bad == "missing":
        row["required_metrics"] = ["other"]
    if bad == "side":
        design["metrics"][0]["kind"] = "side"
    if bad == "rule":
        row["gating_reward_rule"] = "unique_rows == 0"
    if bad == "proof":
        row["proof_status"] = {}
    if bad == "citation":
        design["purpose_brief"]["citations"] = []
    client = Service(proposal)
    with pytest.raises(CliError):
        run(client, lines=[GOAL, "send", "/save", f"create {ID}"])
    assert not client.posts


def test_execution_metadata_cannot_smuggle_secrets_into_followup(run, capsys):
    proposal = intake()
    proposal["readiness"]["execution"] = {
        **proposal["readiness"]["execution"],
        "target": "token=private-marker",
    }
    client = Service(proposal)
    run(client, lines=[GOAL, "send", "How do I revise it?", "/quit"])
    assert len(client.streams) == 1
    assert "private-marker" not in capsys.readouterr().err + str(client.streams)


@pytest.mark.parametrize("flags", [(), ("--format", "json"), ("--non-interactive",)])
@pytest.mark.parametrize(
    "selection", [(), ("--suite", "exports"), ("--example-id", "trace-8"), ("--file", "x.md")]
)
def test_disabled_studio_refuses_before_attachment_or_review(run, flags, selection, monkeypatch, capsys):
    client = Service()
    client.features = ("read", "results")
    monkeypatch.setattr(studio, "read_document", lambda *_: pytest.fail("Opened a disabled attachment"))
    with pytest.raises(CliError, match="disabled"):
        run(client, *flags, *selection, lines=["share document", GOAL, "send"])
    assert not (client.gets or client.streams or client.posts)
    assert capsys.readouterr() == ("", "")


@pytest.mark.parametrize("flags", [(), ("--format", "json")])
def test_disabled_resume_keeps_public_status_only(run, flags, monkeypatch, capsys):
    client = Service(study=saved())
    client.features = ()
    monkeypatch.setattr(studio, "read_document", lambda *_: pytest.fail("Opened a disabled attachment"))
    status = run(
        client, *flags, "resume", ID, "--file", "x.md", "--example-id", "trace-8", lines=[GOAL, "send"]
    )
    assert status["revision"] == 8 and status["studyId"] == ID
    assert SESSION not in client.gets and not (client.streams or client.posts)
    assert "paid Studio turn" not in capsys.readouterr().err


def test_disabled_during_review_blocks_the_next_stream(run, monkeypatch):
    client = Service(None)

    def disable(*_):
        client.features = ()

    monkeypatch.setattr(studio, "_review_turn", disable)
    with pytest.raises(CliError, match="disabled"):
        run(client, lines=[GOAL])
    assert not (client.streams or client.posts)


def test_each_continuation_passes_only_its_verified_last_reply_and_version(run):
    client = Service(None, None, study=saved())
    get = client.get

    def versioned(path):
        data = get(path)
        if path == SESSION:
            data["historyVersion"] = str(len(client.streams)) * 64
        return data

    client.get = versioned
    run(client, "resume", ID, lines=["Why?", "send", "What else?", "send", "/quit"])
    for i, payload in enumerate(client.streams):
        assert payload["expectedLastMessageId"] == f"assistant-{i}"
        assert payload["expectedHistoryVersion"] == str(i) * 64
        assert "last saved reply" not in json.dumps(payload)
    assert len(client.streams) == 2


def test_replaced_session_with_same_last_message_refuses_preflight(run):
    client = Service(study=saved())
    get = client.get

    def replaced(path):
        data = get(path)
        if path == SESSION:
            data["historyVersion"] = str(client.gets.count(SESSION)) * 64
        return data

    client.get = replaced
    with pytest.raises(CliError, match="conversation changed"):
        run(client, "resume", ID, lines=["Continue.", "send"])
    assert not (client.streams or client.posts)


@pytest.mark.parametrize("stamped", [True, False])
@pytest.mark.parametrize(
    "edit",
    [
        "/edit case split-order Reconcile a changed reporting day.",
        "/edit pass C1 Retain every order and no duplicates.",
        "/edit check C1 Check the current order ledger.",
    ],
)
def test_case_edit_of_copied_setup_proposes_a_fresh_suite(run, capsys, stamped, edit):
    study = fresh_copy()
    original = "envs/prod/suites/earlier.yaml"
    if not stamped:
        del study["claims_matrix"]["reused_suite"]
    subject = deepcopy(study["subject"])
    client = Service(study=study)
    result = run(
        client,
        "resume",
        ID,
        lines=[
            edit,
            f"review source {ID} r1",
            "/save",
            f"save {ID} r2",
        ],
    )
    assert result == {"state": "saved", "studyId": ID, "revision": 3}
    [(path, review), (save_path, patch)] = client.posts
    assert path == save_path == f"{STUDIES}/{ID}/revisions"
    assert review == {"expected_revision": 1, "subject": {**subject, "redaction_checked": True}}
    assert patch["expected_revision"] == 2 and "subject" not in patch
    assert "assistant_session_id" not in patch and not client.streams
    assert patch["claims_matrix"]["suite_name"] == f"envs/prod/suites/{ID}.yaml"
    assert patch["claims_matrix"]["reused_suite"] == original
    assert "new suite path" in capsys.readouterr().err


def test_real_cli_reuse_then_review_and_edit_without_chat_or_lock(monkeypatch):
    class Terminal(io.StringIO):
        def isatty(self):
            return True

    client = Service()
    client.source = copied_source()
    client.source["value_card"]["business_outcome"] = deepcopy(OUTCOME)
    source = deepcopy(client.source)
    stdout, stderr = Terminal(), Terminal()
    monkeypatch.setattr(sys, "stdout", stdout)
    monkeypatch.setattr(sys, "stderr", stderr)
    monkeypatch.setattr(cli, "Client", lambda **_: client)
    monkeypatch.setattr(sys, "stdin", Terminal(f"create {ID}\n"))
    assert cli.main(["--profile", "synthetic", "eval", "reuse", "earlier", "--as", ID]) == 0
    assert client.study == fresh_copy(source)
    stderr.truncate(0)
    stderr.seek(0)
    monkeypatch.setattr(
        sys,
        "stdin",
        Terminal(
            "/edit pass C1 Each order has one row.\n"
            f"review source {ID} r1\n"
            "/edit check C1 Compare with an independent export.\n"
            f"/save\nsave {ID} r2\n"
        ),
    )
    assert cli.main(["--profile", "synthetic", "studio", "resume", ID]) == 0
    assert [p for p, _ in client.posts] == [STUDIES, *[f"{STUDIES}/{ID}/revisions"] * 2]
    assert client.posts[1][1] == {"expected_revision": 1, "subject": source["subject"]}
    patch = client.posts[2][1]
    assert set(patch) == {
        "expected_revision",
        "current_step",
        "purpose_brief",
        "metrics",
        "value_card",
        "claims_matrix",
    }
    assert patch["expected_revision"] == 2 and patch["current_step"] == 3
    claim = patch["value_card"]["claims"][0]
    assert patch["value_card"]["business_outcome"] == OUTCOME
    assert claim["claim_text"] == patch["metrics"][0]["description"] == "Each order has one row."
    assert patch["purpose_brief"]["pillars"][0]["description"] == claim["claim_text"]
    assert claim["ground_truth_ref"] == "Compare with an independent export."
    assert patch["claims_matrix"]["suite_name"] == SUITE
    assert patch["claims_matrix"]["reused_suite"] == source["claims_matrix"]["suite_name"]
    assert "sealed_suite_digest" not in patch["claims_matrix"]
    assert "proof_status" not in patch["claims_matrix"]["rows"][0]
    assert client.study["status"] == "draft" and client.study["revision_num"] == 3
    assert client.study["assistant_session_id"] is None and client.source == source
    assert not client.streams and not any("/assistant/" in p for p in client.gets)
    output = stderr.getvalue()
    assert output.count(f"review source {ID} r1") == 1
    assert output.index("trace-4") < output.index("Source review saved") < output.index("Unsaved proposal")
    assert "sess-original" not in output and "Lock the criteria" not in output


@pytest.mark.parametrize(
    "lines",
    [
        ["/quit"],
        ["/show", "/history", "/save"],
        ["/edit pass C9 No match."],
        ["/edit pass C1 " + RULE],
        ["/edit check C1"],
        ["reviewed source", "yes", "send"],
        ["/paste", "/review-source", "/end", "send"],
    ],
)
def test_no_source_consent_on_open_invalid_edit_or_chat_text(run, lines):
    client = Service(study=fresh_copy())
    assert run(client, "resume", ID, lines=lines)["state"] == "closed"
    assert not client.posts and not client.streams and client.study == fresh_copy()


@pytest.mark.parametrize(
    "answer", ["", "yes", "save", "review source earlier r1", f"review source {ID} r2", None]
)
def test_review_decline_or_wrong_revision_does_not_stage_or_save(run, answer, capsys):
    client = Service(study=fresh_copy())
    result = run(
        client, "resume", ID, lines=["/edit pass C1 Review each ID.", *([] if answer is None else [answer])]
    )
    assert result["state"] == "declined" and client.study == fresh_copy()
    assert not client.posts and not client.streams and "Unsaved proposal" not in capsys.readouterr().err


@pytest.mark.parametrize("command", ["/review-source", "/edit check C1 Compare to a signed report."])
def test_source_consent_saves_only_the_subject_and_never_implies_saving_an_edit(run, command):
    client = Service(study=fresh_copy())
    run(client, "resume", ID, lines=[command, f"review source {ID} r1", "/quit"])
    expected = fresh_copy()
    expected["revision_num"] = 2
    expected["subject"]["redaction_checked"] = True
    assert client.study == expected and not client.streams
    assert client.posts == [
        (f"{STUDIES}/{ID}/revisions", {"subject": expected["subject"], "expected_revision": 1})
    ]
    result = run(client, "resume", ID, lines=["/edit pass C1 Preserve unique IDs.", "/save", f"save {ID} r2"])
    assert result["revision"] == 3 and len(client.posts) == 2


def test_original_revision_cannot_confirm_the_edit_after_source_review(run):
    client = Service(study=fresh_copy())
    result = run(
        client,
        "resume",
        ID,
        lines=["/edit check C1 Use a separate ledger.", f"review source {ID} r1", "/save", f"save {ID} r1"],
    )
    assert result["state"] == "declined"
    assert client.study["revision_num"] == 2 and client.study["subject"]["redaction_checked"] is True
    assert client.study["value_card"] == fresh_copy()["value_card"]
    assert len(client.posts) == 1 and not client.streams


def test_linked_source_review_preserves_session_and_uses_readback_revision(run):
    client = Service(study={**fresh_copy(), "assistant_session_id": "sess-example"})
    post = client.post

    def timestamp(path, payload):
        result = post(path, payload)
        client.study["created_at"] = "2026-12-25 01:05:00"
        result["study"]["created_at"] = "2026-12-25T01:05:00.000Z"
        return result

    client.post = timestamp
    result = run(
        client,
        "resume",
        ID,
        lines=[
            "/review-source",
            f"review source {ID} r1",
            "/review-source",
            "/edit fail C1 Two rows for one order.",
            "/save",
            f"save {ID} r2",
        ],
    )
    assert result["revision"] == 3 and len(client.posts) == 2
    assert client.study["assistant_session_id"] == "sess-example" and not client.streams
    assert all("assistant_session_id" not in payload for _, payload in client.posts)


def test_optional_chat_after_source_review_starts_from_the_verified_revision(run):
    client = Service(revised({**fresh_copy(), "revision_num": 2}), study=fresh_copy())
    run(
        client,
        "resume",
        ID,
        lines=[
            "/review-source",
            f"review source {ID} r1",
            "Clarify the pass condition.",
            "send",
            "/save",
            f"save {ID} r2",
        ],
    )
    (request,) = client.streams
    assert request == {
        "message": "Clarify the pass condition.",
        "pageContext": {"pathname": "/evals", "studio": {"studyId": ID, "step": 3, "revision": 2}},
    }
    assert "assistant_session_id" not in client.posts[0][1]
    assert client.posts[1][1]["assistant_session_id"] == "sess-example"
    assert client.posts[1][1]["expected_revision"] == 2


@pytest.mark.parametrize("mode", ["owner", "read_only", "noninteractive", "json"])
def test_unlinked_copy_requires_an_interactive_owner(run, mode, capsys):
    client = Service(study=fresh_copy())
    if mode == "owner":
        client.study["owner_user"] = "other@example.org"
    if mode == "read_only":
        client.can_edit = False
    flags = {"noninteractive": ["--non-interactive"], "json": ["--format", "json"]}.get(mode, [])
    result = run(client, "resume", ID, *flags, lines=["/review-source", f"review source {ID} r1"])
    assert result["revision"] == 1 and not client.posts and not client.streams
    assert "trace-4" not in capsys.readouterr().err + json.dumps(result)


@pytest.mark.parametrize(
    "changes",
    [
        {"subject_ref": "password=private-marker"},
        {"example_ids": ["token=private-marker"]},
        {"example_ids": ["example", "example"]},
        {"redaction_checked": 0},
        {"unknown": "private-marker"},
    ],
)
def test_unsafe_or_noncanonical_subject_is_never_confirmed(run, changes, capsys):
    client = Service(study=fresh_copy())
    client.study["subject"].update(changes)
    with pytest.raises(CliError) as caught:
        run(client, "resume", ID, lines=["/review-source", f"review source {ID} r1"])
    assert not client.posts and not client.streams
    assert "private-marker" not in capsys.readouterr().err + str(caught.value)


@pytest.mark.parametrize("mode", ["stale", "owner", "session", "access", "subject", "history"])
def test_recheck_source_identity_after_consent_before_post(run, mode, monkeypatch):
    client = Service(
        study={**fresh_copy(), "assistant_session_id": "sess-example" if mode == "history" else None}
    )
    answers = iter(["/edit pass C1 New wording.", f"review source {ID} r1"])

    def answer():
        line = next(answers)
        if line.startswith("review source"):
            if mode == "stale":
                client.study["revision_num"] += 1
            elif mode == "owner":
                client.study["owner_user"] = "other@example.org"
            elif mode == "session":
                client.study["assistant_session_id"] = "new-session"
            elif mode == "access":
                client.can_edit = False
            elif mode == "subject":
                client.study["subject"]["example_ids"] = ["new-example"]
            else:
                client.history += pair(3, "Another message.", "Another reply.")
        return line

    monkeypatch.setattr("builtins.input", answer)
    with pytest.raises(CliError, match="changed"):
        run(client, "resume", ID)
    assert not client.posts and not client.streams


@pytest.mark.parametrize(
    "mode",
    [
        "session",
        "missing_link",
        "owner",
        "revision",
        "lock",
        "subject",
        "cases",
        "lost",
        "unconfirmed",
        "readback",
    ],
)
def test_do_not_retry_or_edit_on_unverified_source_review(run, mode, capsys):
    client = Service(study=fresh_copy())
    post = client.post

    def inconsistent(path, payload):
        data = post(path, payload)
        row = data["study"]
        if mode == "session":
            row["assistant_session_id"] = "other"
        elif mode == "missing_link":
            del row["assistant_session_id"]
        elif mode == "owner":
            row["owner_user"] = "other@example.org"
        elif mode == "revision":
            row["revision_num"] = 3
        elif mode == "lock":
            row["status"] = "card_locked"
        elif mode == "subject":
            row["subject"]["example_ids"] = []
        elif mode == "cases":
            row["claims_matrix"]["rows"][0]["prompt_goal"] = "Another case"
        elif mode == "lost":
            raise CliError("private-marker")
        elif mode == "unconfirmed":
            row["subject"]["redaction_checked"] = 1
        elif mode == "readback":
            client.study["assistant_session_id"] = "newly-linked"
        return data

    client.post = inconsistent
    with pytest.raises(CliError, match="studio resume") as caught:
        run(
            client,
            "resume",
            ID,
            lines=["/edit pass C1 Updated.", f"review source {ID} r1", "/save", f"save {ID} r2"],
        )
    assert len(client.posts) == 1 and not client.streams
    output = capsys.readouterr().err + str(caught.value)
    assert "private-marker" not in output and "Unsaved proposal" not in output


def test_legacy_copy_setup_only_retains_source_without_inventing_stamp(run):
    study = incomplete()
    study["claims_matrix"]["suite_name"] = "envs/prod/suites/source.yaml"
    client = Service(study=study)
    run(client, "resume", ID, lines=["/setup", "/save", f"save {ID} r8"])
    assert "claims_matrix" not in client.posts[0][1]
    assert "reused_suite" not in client.study["claims_matrix"]


@pytest.mark.parametrize("length", [32, 33])
def test_legacy_copy_inference_respects_target_length(length):
    study = saved()
    target = "a" * length
    source = f"envs/{target}/suites/original.yaml"
    study["claims_matrix"]["suite_name"] = source
    matrix = deepcopy(study["claims_matrix"])
    matrix["rows"][0]["prompt_goal"] = "Reconcile daily amounts."
    patch = edited_benchmark(study, {"claims_matrix": matrix})
    if length == 32:
        assert patch["suite_name"] == f"envs/{target}/suites/{ID}.yaml"
        assert patch["reused_suite"] == source
    else:
        assert patch is None


@pytest.mark.parametrize("harness", ["codex", "claude-code"])
def test_null_brief_uses_current_execution_without_guessing_from_subject(run, harness):
    study = incomplete()
    study["purpose_brief"] = None
    study["subject"]["subject_ref"] = "Compare against the earlier Codex report."
    client = Service(study=study)
    client.execution = {"kind": "offline", "verification": "offline", "harness": harness}
    run(client, "resume", ID, lines=["/setup", "/save", f"save {ID} r8"])
    patch = client.posts[0][1]
    assert patch["environment"] == saved()["environment"]
    assert "purpose_brief" not in patch
    plan = patch["arms_plan"]
    if harness == "codex":
        assert plan["current_model"] == "openai/" + ASTRA and plan["reasoning_effort"] == "high"
    else:
        assert plan["job_key"] == "cap_harbor_regression" and "current_model" not in plan


@pytest.mark.parametrize("case", ["missing", "unknown", "live", "data", "custom", "byo", "stale"])
def test_null_brief_never_relaxes_execution_requirements(run, case):
    study = incomplete()
    study["purpose_brief"] = None
    client = Service(study=study)
    if case != "missing":
        client.execution = {"kind": "offline", "verification": "offline", "harness": "codex"}
    if case == "unknown":
        client.execution["harness"] = "unknown"
    if case == "live":
        client.execution["verification"] = "live_workspace"
    if case == "data":
        client.execution["kind"] = "data"
    if case == "custom":
        study["environment"] = {"mode": "custom_image", "image_slug": "saved"}
    if case == "byo":
        study["subject"]["subject_kind"] = "byo_agent_runtime"
    if case == "stale":
        get = client.get

        def stale(path, params=None):
            data = get(path, params)
            if path.endswith("/readiness"):
                data["revision"] -= 1
            return data

        client.get = stale
    with pytest.raises(CliError):
        run(client, "resume", ID, lines=["/setup", "/save", f"save {ID} r8"])
    assert not client.posts and not client.streams


def journal_operation(status):
    return {
        "studyId": ID,
        "revision": 8,
        "operationId": "e" * 64,
        "version": 4,
        "command": "prove" if status == "submitted" else "prepare",
        "status": status,
        "tasks": [] if status in ("running", "reconcile") else [{"taskSlug": "split-order"}],
    }


@pytest.mark.parametrize("status", ["running", "ready", "paused", "submitted", "reconcile", "pending"])
def test_setup_cannot_strand_revision_work(run, status):
    client = Service(study=comparison())
    client.suggestion = ontology_plan()
    if status == "pending":
        client.activity["pendingUploads"] = [{"taskSlug": "split-order"}]
    else:
        client.activity["operations"] = [journal_operation(status)]
    if status == "submitted":
        client.activity["pendingRuns"] = [107]
    if status == "running":
        client.benchmark = {"state": "ready", "installed": ["split-order"]}
    with pytest.raises(CliError, match="eval watch" if status == "running" else "eval install") as error:
        run(client, "resume", ID, lines=["/setup --domain Orders", "/save", f"save {ID} r8"])
    assert "revision 8" in str(error.value) and not client.posts and not client.streams


def test_setup_after_proof_requires_verified_installation_even_after_confirmation(run):
    client = Service(study=comparison())
    client.suggestion = ontology_plan()
    client.activity.update(operations=[journal_operation("submitted")], pendingRuns=[107])
    client.benchmark = {"state": "ready", "installed": ["split-order"]}
    get = client.get

    def changed(path, params=None):
        if path.endswith("/experience") and client.gets.count(path) == 2:
            client.activity["operations"].insert(0, journal_operation("running"))
        return get(path, params)

    client.get = changed
    lines = ["/setup --domain Orders", "/save", f"save {ID} r8"]
    with pytest.raises(CliError, match="active"):
        run(client, "resume", ID, lines=lines)
    assert not client.posts
    client.get = get
    client.activity["operations"].pop(0)
    assert run(client, "resume", ID, lines=lines)["revision"] == 9
    assert len(client.posts) == 1
