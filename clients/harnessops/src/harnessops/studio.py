"""Interactive, proposal-only Studio chat and reviewed draft saves."""

import argparse
import json
import re
import sys
from dataclasses import dataclass

from . import read
from .errors import CliError, safe_text
from .intake import MAX_CHAT_MESSAGE_BYTES, check_text, read_document
from .review import checked_study, interactive, render_decision, review, study_id
from .studio_chat import DISABLED, Conversation, load_conversation, send_turn, studio_enabled, suite_reference
from .studio_design import (
    FIELDS,
    Draft,
    SourceReviewRequired,
    accept_proposal,
    checked_outcome,
    manual_edit,
    needs_source_review,
    outcome_lines,
    visible_design,
)
from .studio_save import STUDIES, recheck_study, review_source, save_draft
from .studio_setup import bind_setup, local_setup
from .transport import Client

_HELP = """Type a goal, correction or question. Each paid turn needs a separate review.
  /paste                 Enter a multiline message ending with /end on its own line
  /show                  Review the current design and evidence
  /case NAME             Inspect one case and its required checks
  /history               Read the verified conversation
  /review-source         Review the saved subject and examples without locking criteria
  /edit goal TEXT        Change the goal locally
  /edit pass C1 TEXT     Revise a pass condition and its linked descriptions
  /edit fail C1 TEXT     Describe a mistake the check must catch
  /edit check C1 TEXT    Set the independent check
  /edit case NAME TEXT   Revise an unproved case
  /edit limits TEXT      Explain what the results will cover
  /edit evidence TEXT    Change the citation in a new design
  /edit attempts N       Set 1 to 5 attempts for a new design
  /step N                Discuss goal (2), criteria (3), checks (4), cases (5) or setup (6–7)
  /setup                 Review missing suite, stock Ubuntu and first-measurement defaults
  /setup --domain NAME   Review the suggested Ontology comparison with an exact domain
  /readers               Check access and prepare a private request for two existing readers
  /detach                Remove the local document from future turns
  /undo or /discard      Restore the previous proposal or clear unsaved changes
  /save                  Review and save the displayed draft
  /quit                  Leave without saving a proposal"""
_PAID = "Send one paid Studio turn. Cost unknown. The conversation may be saved in the workspace."


class _Single(argparse.Action):
    def __call__(self, parser, namespace, values, option_string=None):
        if getattr(namespace, self.dest, None) is not None:
            raise CliError(f"Specify {option_string} only once.", code=2)
        setattr(namespace, self.dest, values)


def _id(value: str) -> str:
    check_text(study_id(value))
    return value


def _attachments(parser, prefix=""):
    parser.add_argument(
        "--file",
        dest=prefix + "file",
        action=_Single,
        metavar="PATH",
        help="Preview a PDF or UTF-8 MD, TXT, CSV or JSON file",
    )
    parser.add_argument(
        "--example-id",
        "--example",
        type=_id,
        action="append",
        dest=prefix + "example_id",
        default=[],
        metavar="ID",
        help="Attach a registered session or trace example by ID (repeatable, summaries only)",
    )


def register(studio_parser):
    studio_parser.epilog = "Start with a goal in ordinary language. Use /help inside Studio for local controls."
    target = studio_parser.add_mutually_exclusive_group()
    studio_parser.add_argument("--questions", action=_Single, metavar="WORKSPACE_FOLDER",
                               help="Use an existing public question set in a matched data comparison")
    studio_parser.add_argument("--question-limit",type=int,metavar="N",help="Original questions to sample before scoring (default 7)")
    target.add_argument("--study-id", type=_id, action=_Single, help="Request this ID for a new study")
    target.add_argument(
        "--suite", type=_id, action=_Single, help="Discuss a current installed benchmark by name"
    )
    _attachments(studio_parser)
    studio_parser.set_defaults(handler=studio, render=render, resume_id=None)
    commands = studio_parser.add_subparsers(dest="studio_command")
    resume = commands.add_parser("resume", help="Open the saved study without starting any work")
    resume.add_argument("resume_id", type=_id, metavar="ID")
    _attachments(resume, "resume_")
    return commands


def _say(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


def _text(value) -> str:
    if not isinstance(value, str) or not value.strip():
        return "unspecified"
    try:
        check_text(value)
    except CliError:
        return "[sensitive text omitted]"
    return safe_text(value)


def _display_message(label: str, text: str) -> None:
    # Check the whole message before splitting it. Quoted text cannot supply
    # a terminal control sequence or an unmarked instruction to the operator.
    if _text(text) == "[sensitive text omitted]":
        _say(f"{label} │ [sensitive text omitted]")
    else:
        for line in text.splitlines():
            _say(f"{label} │ {safe_text(line)}")


def _case(row: dict) -> None:
    _say(f"  {_text(row.get('task_slug'))} · {_text(row.get('prompt_goal'))}")
    _say(f"    Pass rule · {_text(row.get('gating_reward_rule'))}")
    if row.get("report_only_metrics"):
        _say("    Report only · " + ", ".join(_text(v) for v in row["report_only_metrics"]))
    if row.get("lookup"):
        _say(f"    Source · {_text(row['lookup'].get('source'))}")


def _show(study, draft, case=None) -> None:
    view = draft.preview(study) if draft else study
    if not view:
        _say("No design yet. Describe one task you care about.")
        return
    rows = (view.get("claims_matrix") or {}).get("rows") or []
    if case is not None:
        for row in rows:
            if row.get("task_slug") == case:
                _case(row)
                return
        _say("Choose a case name from /show.")
        return
    if draft:
        _say(f"Unsaved proposal · {_text(draft.study_id)}")
    else:
        _say(f"Saved design · {study['study_id']} · revision {study['revision_num']}")
    brief = view.get("purpose_brief") or {}
    card = view.get("value_card") or {}
    metrics = view.get("metrics") or []
    _say("Goal · " + _text(brief.get("summary") or view["subject"].get("subject_ref")))
    if outcome := checked_outcome(card, rows):
        for line in outcome_lines(outcome):
            _say(line)
    for ref in brief.get("citations", []):
        _say(f"  Evidence · {_text(ref.get('source'))} · {_text(ref.get('ref'))}")
    if suite := (view.get("claims_matrix") or {}).get("suite_name"):
        _say("Benchmark path · " + _text(suite))
    if view.get("environment"):
        _say("Environment · " + _text(view["environment"].get("mode")))
    plan = view.get("arms_plan") or {}
    if plan:
        model = _text(plan["current_model"]) if plan.get("current_model") else "Job default"
        effort = " · High reasoning" if plan.get("reasoning_effort") == "high" else ""
        _say(f"Setup · {_text(plan.get('job_key'))} · {model}{effort}")
        if plan.get("ontology_domain"):
            _say("Requested Ontology domain · " + _text(plan["ontology_domain"]) + " · access unverified")
    if plan.get("baseline_only") is True:
        _say("Current setup only. A first measurement cannot establish a gain.")
    for metric in metrics:
        role = "Required" if metric.get("kind") == "gating" else "Report only"
        _say(f"  {role} · {_text(metric.get('name'))} · {_text(metric.get('description'))}")
    for claim in card.get("claims", []):
        _say(f"  {_text(claim.get('claim_id'))} · Pass · {_text(claim.get('claim_text'))}")
        _say(f"    Check · {_text(claim.get('ground_truth_ref'))}")
        _say(f"    Fail · {_text(claim.get('falsifier_rule'))}")
    if card.get("non_productivity_caveat"):
        _say("Limits · " + _text(card["non_productivity_caveat"]))
    attempts = card.get("planned_attempts")
    if rows:
        _say(
            f"{len(rows)} cases"
            + (f" · {attempts} attempts per case per setup" if type(attempts) is int else "")
        )
        for row in rows:
            _case(row)
    if not draft and needs_source_review(study):
        _say("Use /review-source or start with /edit. Source review saves a separate draft revision.")
    elif not draft and view.get("status") == "draft" and card and not rows:
        _say(f"Review the criteria with eval lock {study['study_id']}, then resume to draft checks and cases.")
    if not draft and view.get("status") == "card_locked" and not rows:
        _say("Ask Studio to propose cases." if metrics else "Ask Studio to propose checks and cases together.")
    if (
        not draft
        and view.get("status") == "card_locked"
        and rows
        and (not view.get("environment") or not view["claims_matrix"].get("suite_name") or not plan)
    ):
        _say("Use /setup to review missing defaults, or /step 7 to discuss a specific setup.")
    if draft:
        checks = draft.readiness.get("environmentChecks")
        if isinstance(checks, list) and checks:
            _say("What Harbor needs to run")
            for check in checks[:8]:
                if isinstance(check, dict) and all(isinstance(check.get(k), str) for k in ("role", "resource", "status")):
                    _say("  " + " · ".join(_text(check[key]) for key in ("role", "resource", "status")))
        if view.get("status") == "card_locked" and rows and not view.get("environment"):
            _say("The requested environment still needs review. These cases alone cannot start preparation.")
        for blocker in draft.readiness.get("blockers", []):
            _say("Before running · " + _text(blocker))
        if draft.readiness.get("nextAction"):
            _say("Studio guidance · " + _text(draft.readiness["nextAction"]))
        _say("Use /edit to revise, /save to review an editable draft or /discard to start over.")


def _resume_step(study: dict) -> int:
    if study["status"] == "draft":
        if study.get("value_card") or study.get("purpose_brief"):
            return 3
        return 2 if study["subject"].get("redaction_checked") else 1
    if study["status"] == "card_locked":
        if not study.get("metrics"):
            return 4
        if not (study.get("claims_matrix") or {}).get("rows"):
            return 5
        return 7 if study.get("environment") else 6
    return 10 if study["status"] == "completed" else max(8, study["current_step"])


def _select_examples(existing, message=""):
    ids = list(existing)
    for line in message.splitlines():
        if line.strip().startswith("Example ID: "):
            ids.append(_id(line.strip().removeprefix("Example ID: ")))
    unique = list(dict.fromkeys(ids))
    if len(unique) > 100:
        raise CliError("Choose up to 100 registered example IDs.", code=2)
    return unique


def _attach(args, document):
    _say("Local document preview · quoted lines include any original tabs and line endings")
    for line in document["text"].splitlines(keepends=True):
        _say("  │ " + json.dumps(line, ensure_ascii=False))
    return review(
        args,
        "Confirm you can share the filename and extracted text on each design turn until /detach or exit. "
        "The original file stays local. Workspace traces and saved replies may include excerpts.",
        {"filename": document["name"], "utf8Bytes": len(document["text"].encode())},
        "share document",
    )


def _paste() -> str:
    _say("Paste a goal or question. Type /end on a separate line to review it.")
    lines = []
    size = 0
    while True:
        line = input()
        if line == "/end":
            break
        size += len(line.encode()) + bool(lines)
        if size <= MAX_CHAT_MESSAGE_BYTES:
            lines.append(line)
    if size > MAX_CHAT_MESSAGE_BYTES:
        _say("The pasted message exceeded 8 KiB. Try a shorter excerpt or attach a document.")
        return ""
    return "\n".join(lines).strip()


def _review_turn(args, payload):
    info = {
        "studio": payload["pageContext"]["studio"],
        "message": payload["message"],
        "useSavedConversation": "sessionId" in payload,
        "includeVisibleDraft": "studyDraft" in payload,
    }
    if "studySuite" in payload:
        suite = payload["studySuite"]
        info["installedBenchmark"] = {"name": suite["suiteName"], "version": suite["versionDigest"]}
    if "studyQuestions" in payload:
        source=payload["studyQuestions"]
        info["selectedQuestions"]=[q["prompt"] for q in source["questions"]]
        info["eligibleQuestions"]=source["total"]
        info["scoring"]="Protected reference match only. Check the source, reporting period and comparability before confirmation."
    if "studyDocument" in payload:
        info["reviewedDocument"] = payload["studyDocument"]["name"]
    if "studyExampleIds" in payload:
        info["exampleSummariesOnly"] = payload["studyExampleIds"]
    return review(args, _PAID, info, "send")


@dataclass(repr=False)
class _Interview:
    """Ephemeral UI state. Reopening a study only restores service-owned records."""

    args: argparse.Namespace
    client: Client
    examples: list[str]
    study: dict | None = None
    step: int = 1
    conversation: Conversation | None = None
    document: dict | None = None
    suite: dict | None = None
    questions: dict | None = None
    draft: Draft | None = None
    previous: Draft | None = None

    def resume(self) -> dict | None:
        target = self.args.resume_id
        summary = read.status(argparse.Namespace(study_id=target), self.client)
        if not studio_enabled(self.client):
            if interactive(self.args):
                _say(DISABLED)
            return summary
        if not interactive(self.args) or not summary["canEdit"] or summary["status"] == "archived":
            return summary
        detail = self.client.get(f"{STUDIES}/{target}")
        study = checked_study(detail, target, summary["revision"])
        if study["status"] != summary["status"] or study.get("current_step") != summary["currentStep"]:
            raise CliError("The study changed while opening it. Resume the latest revision.")
        if not isinstance(study.get("owner_user"), str) or study["owner_user"].lower() != self.client.user:
            _say("This profile cannot resume the owner's draft or private conversation. Showing status only.")
            return summary
        if "assistant_session_id" not in study or not isinstance(study.get("subject"), dict):
            raise CliError("The saved study is incomplete. Check its source and conversation before editing.")
        if study["assistant_session_id"] is not None:
            try:
                self.conversation = load_conversation(self.client, study["assistant_session_id"])
            except CliError:
                _say("Could not verify the saved conversation. Check your access before continuing.")
                return summary
        self.study = study
        self.step = _resume_step(study)
        _say(read.render_status(summary))
        _show(study, None)
        if "readers" not in summary and ((study.get("purpose_brief") or {}).get("execution") or {}).get("kind") == "data":
            self.reader_status()
        if self.conversation:
            _say("Conversation resumed. Previous replies are history only. Unsaved proposals are unavailable.")
            _display_message("Last reply", self.conversation.messages[-1].text)
        return None

    def payload(self, message: str) -> dict:
        context = "new"
        if self.study:
            context = {
                "studyId": self.study["study_id"],
                "revision": self.study["revision_num"],
                "step": self.step,
            }
        elif self.args.study_id and not self.conversation:
            message += f"\nUse {self.args.study_id} as the new study ID."
        if len(message.encode()) > MAX_CHAT_MESSAGE_BYTES:
            raise CliError("Shorten this message to 8 KiB of UTF-8 including any requested study ID.")
        check_text(message)
        payload = {"message": message, "pageContext": {"pathname": "/evals", "studio": context}}
        if self.conversation:
            payload["sessionId"] = self.conversation.session_id
        if self.suite:
            payload["studySuite"] = self.suite
        if self.questions and not self.study:
            payload["studyQuestions"]=self.questions
        selected = _select_examples(self.examples, message)
        if self.step > 7 and selected:
            raise CliError("Use examples during design, before the run lock.")
        if self.document:
            payload["studyDocument"] = self.document
        if selected:
            payload["studyExampleIds"] = selected
        if self.draft and "design" in self.draft.changes:
            payload["studyDraft"] = visible_design(self.draft)
        return payload

    def stage(self, updated: Draft) -> None:
        if self.study:
            updated = bind_setup(self.client, self.study, updated)
        self.previous, self.draft = self.draft, updated
        _show(self.study, updated)
        if self.previous:
            _say("Use /undo to restore the previous proposal.")

    def ask(self, message: str) -> dict | None:
        if needs_source_review(self.study):
            _say("Use /review-source before sending this draft to Studio, or /edit to work locally.")
            return None
        try:
            payload = self.payload(message)
        except CliError as error:
            _say(str(error))
            return None
        if self.draft and self.study:
            _say("Studio will see the saved revision. Pending edits stay local.")
        decision = _review_turn(self.args, payload)
        if decision:
            return decision
        if self.conversation:
            self.conversation.recheck(self.client)
        if self.study:
            recheck_study(self.client, self.study)
        _say("Waiting for Studio…")
        turn = send_turn(self.client, payload, self.conversation)
        _display_message("Studio", turn.reply.text)
        _say(turn.cost)
        if not turn.conversation:
            raise CliError(
                "Reply received, but its conversation save is unverified. No design was saved. "
                "Check saved history before requesting another paid turn."
            )
        self.conversation = turn.conversation
        self.examples = payload.get("studyExampleIds", [])
        _say("Conversation saved.")
        if turn.proposal is not None:
            self.stage(accept_proposal(turn.proposal, self.study, self.step, self.examples, self.args.study_id))
        elif self.draft:
            _say("The previous proposal remains unsaved and unchanged.")
        return None

    def confirm_source(self) -> dict | None:
        if not needs_source_review(self.study) or self.draft:
            _say("Source review is available for an unchecked saved draft without pending edits.")
            return None
        saved = review_source(self.args, self.client, self.study, self.conversation)
        if not saved:
            return {"state": "declined", "action": "Review source"}
        self.study = saved
        self.step = _resume_step(saved)
        self.previous = None
        _say(
            f"Source review saved · {saved['study_id']} · revision {saved['revision_num']}. Criteria remain editable."
        )
        return None

    def reader_status(self, *, prepare=False) -> None:
        from .design import _readers, metastore_blocked, metastore_message, protected_study, reader_message, reader_status
        from .reader_plan import METASTORE_BLOCK, PREPARE_RESTRICTED, RESTRICTED_SANDBOX_NOTICE
        from .reader_request import prepare_readers

        study = self.study
        if not study or self.draft or ((study.get("purpose_brief") or {}).get("execution") or {}).get("kind") != "data":
            _say("Open a saved data comparison and finish reviewing any pending edits first.")
            return
        sid = study["study_id"]
        try:
            if study.get("study_lock_digest") and protected_study(study):
                # Reuse the lock-checked launch history. A stale controller
                # record alone cannot establish which check can be retried.
                current = read.status(argparse.Namespace(study_id=sid), self.client)
                if current["revision"] != study["revision_num"] or "readers" not in current:
                    _say("Reopen the saved study to verify access and recent activity.")
                    return
                readers = current["readers"]
                _say(f"Reader access · {readers['state']}")
                if (message := reader_message(readers)) and message != current["nextAction"]:
                    _say(message)
                _say(current["nextAction"])
                return
            access = _readers(self.client, study)
            if metastore_blocked(access):
                _say(metastore_message(study))
                return
            if (
                access.get("state") == "missing"
                and not study.get("study_lock_digest")
                and study.get("status") in ("draft", "card_locked")
            ):
                if prepare:
                    result = prepare_readers(self.args, self.client, study, access)
                    _say(render_decision(result))
                else:
                    _say("No pair is registered. Use /readers for a private request. Keep account details out of chat.")
                    if access.get("protectedGrading"):
                        _say(RESTRICTED_SANDBOX_NOTICE)
                return
            summary = {
                "missing": "Ask the administrator to check the original registration for this sealed plan.",
                "available": "Two readers are registered. Review the benchmark, scope and expiry before approval.",
                "approved": "Access is approved for one measurement. Launch and runtime checks remain separate.",
                "expired": f"The reader window expired. Use eval reuse {sid} --as NEW_ID to request a fresh pair.",
                "changed": f"Reader settings changed. Check the scope, then use eval reuse {sid} --as NEW_ID for a fresh request.",
                "released": "Temporary access was released. Review the recorded measurement.",
                "cleaning": "Temporary reader access is being removed.",
                "running": "A reader comparison is running.",
            }.get(access.get("state"), "Verify reader status and any required operator action.")
            if message := reader_message(reader_status(access, study)):
                _say(message)
            _say(f"{summary} Use eval access {sid} for details.")
        except CliError as exc:
            # The local planner can independently detect the same condition.
            _say(str(exc) if str(exc) in (METASTORE_BLOCK, PREPARE_RESTRICTED) else
                 f"Studio couldn’t verify reader access. Check eval access {sid} privately.")

    def command(self, message: str) -> dict | None:
        if message == "/save":
            if self.draft:
                return save_draft(self.args, self.client, self.study, self.draft, self.conversation)
            _say("There is no unsaved proposal. Describe an edit or use /help.")
        elif message == "/review-source":
            return self.confirm_source()
        elif message == "/readers":
            self.reader_status(prepare=True)
        elif message == "/setup" or message.startswith("/setup --domain "):
            if not self.study or self.draft:
                _say("Open a saved study and finish reviewing any pending proposal first.")
            else:
                domain = message.removeprefix("/setup --domain ") if message != "/setup" else None
                self.stage(local_setup(self.client, self.study, domain))
        elif message == "/history":
            if not self.conversation:
                _say("No verified messages yet.")
            else:
                for item in self.conversation.messages:
                    _display_message("You" if item.role == "user" else "Studio", item.text)
        elif message == "/help":
            _say(_HELP)
        elif message == "/detach":
            self.document = None
            _say("Future turns omit the document. Earlier replies may still contain quotes.")
        elif message == "/show" or message.startswith("/case "):
            _show(self.study, self.draft, message[6:].strip() if message.startswith("/case ") else None)
        elif message == "/discard":
            self.draft = self.previous = None
            _say("Unsaved changes cleared. Saved work is unchanged.")
        elif message == "/undo":
            if self.previous:
                self.draft, self.previous = self.previous, None
                _show(self.study, self.draft)
            else:
                _say("No previous proposal. Use /discard to clear unsaved changes.")
        elif message.startswith("/step "):
            number = message[6:].strip()
            if not self.study or self.draft or self.step > 7 or number not in {str(i) for i in FIELDS}:
                _say("Choose a step from 2 to 7 in an open design after saving or discarding any proposal.")
            else:
                self.step = int(number)
                _say("Discussing " + FIELDS[self.step].replace("_", " ") + ".")
        elif message.startswith("/edit "):
            instruction = message[6:].strip()
            try:
                self.stage(manual_edit(self.study, self.draft, instruction))
            except SourceReviewRequired:
                decision = self.confirm_source()
                if decision:
                    return decision
                # Rebuild the local proposal against the new, verified revision.
                self.stage(manual_edit(self.study, self.draft, instruction))
            except CliError as error:
                _say(str(error))
        else:
            _say("Use /help for available commands.")
        return None

    def chat(self) -> dict:
        _say(
            "Studio · /help for local controls · /quit to leave. Keep credentials and private answers out of chat."
        )
        if not self.study:
            _say(
                "What work should this benchmark represent?"
                if self.suite
                else "What work should your agent do well?"
            )
        default = ""
        if self.document or self.examples:
            if self.suite:
                default = "Explain how the selected benchmark covers this work."
            elif self.study:
                default = "Use the attached evidence to review this study."
            else:
                default = "Draft a benchmark from the attached evidence."
            _say("Press Enter to review this request or type your own · " + default)
        while True:
            print("You > ", file=sys.stderr, end="", flush=True)
            try:
                message = input().strip() or default
                default = ""
                pasted = message == "/paste"
                if pasted:
                    message = _paste()
            except EOFError:
                message, pasted = "/quit", False
            if not message:
                continue
            if not pasted and message in ("/quit", "/exit"):
                return {"state": "closed", "unsaved": self.draft is not None}
            if not pasted and message.startswith("/"):
                result = self.command(message)
            elif self.draft and re.fullmatch(
                r"(?:yes|save|create|approve|accept)(?: it| this)?[.!]?", message, re.I
            ):
                _say("Use /save to review the proposal. Chat cannot save or approve changes.")
                continue
            else:
                result = self.ask(message)
            if result:
                return result


def studio(args, client) -> dict:
    filename = args.file
    examples = args.example_id
    if getattr(args,"question_limit",None) is not None and not getattr(args,"questions",None):
        raise CliError("Choose a public question set with --questions first.",code=2)
    if getattr(args,"questions",None) and (args.resume_id or args.suite or examples):
        raise CliError("Start a new comparison with the public question set and an optional brief.",code=2)
    if getattr(args,"question_limit",None) is not None and not 7 <= args.question_limit <= 25:
        raise CliError("Choose 7 to 25 originals. Each supplies two negative controls and at least 13 are needed.",code=2)
    if args.resume_id:
        if args.study_id or args.suite:
            raise CliError("Use resume ID on its own to return to an existing study.", code=2)
        if args.resume_file is not None:
            if filename is not None:
                raise CliError("Specify --file only once.", code=2)
            filename = args.resume_file
        examples = examples + args.resume_example_id
    session = _Interview(args, client, _select_examples(examples))
    if args.resume_id:
        status = session.resume()
        if status:
            return status
        if session.step > 7 and (examples or filename is not None):
            raise CliError("Attachments are available during design only.", code=2)
    elif not studio_enabled(client):
        raise CliError(DISABLED)
    elif not interactive(args) and not getattr(args,"questions",None):
        return review(
            args,
            _PAID,
            {
                "studyId": args.study_id,
                "suite": args.suite,
                "documentRequested": filename is not None,
                "exampleCount": len(session.examples),
                "estimatedUsd": None,
            },
            "send",
        )
    elif args.suite:
        session.suite = suite_reference(client, args.suite)
        _say(f"Installed benchmark · {args.suite} · version {session.suite['versionDigest']}")
        _say("Discuss this version and its metrics. The benchmark stays unchanged.")
    if getattr(args,"questions",None):
        from contextlib import closing
        from .questions import load_questions
        from .transport import _WorkspaceAdapter, _workspace, _human, _sdk_call

        if interactive(args) and "protected_questions" not in client.features:
            raise CliError("Update Studio to support a protected question set.")
        with _sdk_call(), closing(_WorkspaceAdapter()) as adapter:
            ws=_workspace(args.profile,adapter)
            if ws.config.host!=client.workspace_url or str(ws.get_workspace_id())!=client.workspace_id or _human(ws)!=client.user:
                raise CliError("Check your selected workspace and identity.")
            session.questions=load_questions(ws,args.questions,args.question_limit if args.question_limit is not None else 7)
        if not 7 <= len(session.questions["questions"]) <= 25:
            raise CliError("Studio needs 7 to 25 eligible original questions to verify the grader before measuring. No model call was sent.")
        if not interactive(args):
            return {"state":"review","selected":len(session.questions["questions"]),"eligible":session.questions["total"],
                    "gradingAvailable":"protected_questions" in client.features,
                    "next":"Review the public questions in interactive Studio. No answers were read and nothing was sent to a model."}
        _say(f"Selected {len(session.questions['questions'])} of {session.questions['total']} original questions before scoring. Review the wording before sending.")
    if filename is not None:
        session.document = read_document(filename)
        decision = _attach(args, session.document)
        if decision:
            return decision
    return session.chat()


def render(result: dict) -> str:
    if "currentStep" in result:
        return read.render_status(result)
    if result["state"] in ("created", "saved"):
        name = result["studyId"]
        return f"Saved {name} · revision {result['revision']}. Continue with studio resume {name}."
    if result["state"] == "closed":
        return "Closed without saving the pending proposal." if result["unsaved"] else "Studio closed."
    return render_decision(result)
