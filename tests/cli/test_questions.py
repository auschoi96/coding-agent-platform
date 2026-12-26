"""Synthetic public bundles only. The fake exposes no listing or write operations."""

import io
import re

import pytest
from databricks.sdk.service.workspace import ExportFormat, ObjectInfo, ObjectType

from harnessops.errors import CliError
from harnessops.questions import load_questions

ROOT = "/Workspace/Users/reader@example.invalid/public-demo/eval"
SUITE = ROOT + "/suites/value.yaml"
TASK = ROOT + "/tasks/q1/task.toml"
INSTRUCTION = ROOT + "/tasks/q1/instruction.md"


class Workspace:
    def __init__(self, count=1):
        self.workspace = self
        self.calls = []
        self.files = {
            SUITE: (
                "suite: value\nsuite_role: value\nsuite_digest: " + "a" * 64 + "\nspec_version: 0.1.0\n"
                'label_format: "{suite}:{question_id}@{version}"\ntasks:\n'
            )
        }
        for n in range(1, count + 1):
            folder = f"q{n}"
            base = f"{ROOT}/tasks/{folder}/"
            self.files[SUITE] += f"  - {folder}\n"
            self.files[base + "task.toml"] = (
                f'[task]\nname = "{folder}"\nquestion_id = "{folder}"\nkind = "value"\n'
                'suite_role = "value"\npattern = "count"\n\n[answer]\ntype = "integer"\ndecimals = 0\n'
            )
            self.files[base + "instruction.md"] = (
                f"# Question\n\nHow many items shipped in week {n}?\n\n## Answer\n\n"
                'Return one JSON object containing question_id and answer.\n```json\n'
                f'{{"question_id":"{folder}", "answer": <value>}}\n```\n'
            )

    def get_status(self, path):
        self.calls.append(("status", path))
        return ObjectInfo(path=path, object_type=ObjectType.FILE, size=len(self.files[path].encode()))

    def download(self, path, *, format):
        assert format == ExportFormat.AUTO
        self.calls.append(("read", path))
        return io.BytesIO(self.files[path].encode())


def test_public_output_and_exact_reads(capsys):
    ws = Workspace()
    prompt = "Which category had the highest sales?\nUse the displayed café name."
    ws.files[INSTRUCTION] = ws.files[INSTRUCTION].replace("How many items shipped in week 1?", "[question_id=q1] " + prompt)
    ws.files[TASK] = ws.files[TASK].replace('"integer"', "'string'")
    result = load_questions(ws, ROOT)
    digest = result["questions"][0]["protected_answer"]["source_digest"]
    assert re.fullmatch("[0-9a-f]{64}", digest)
    assert result == {
        "version": 1,
        "total": 1,
        "questions": [{
            "prompt": prompt,
            "protected_answer": {"question_id": "q1", "answer_type": "string", "decimals": 0, "source_digest": digest},
        }],
    }
    assert ws.calls == [(op, path) for path in (SUITE, TASK, INSTRUCTION) for op in ("status", "read")]
    assert capsys.readouterr() == ("", "")


def test_location_independent_and_only_strip_matching_tags():
    ws = Workspace()
    ws.files[INSTRUCTION] = (
        "# Question\n\nWhat was the on-time rate in Q1/Q2? (Question ID: q1)\n\n## Answer\n"
        'Return your answer:\n```json\n{ "question_id": "q1", "answer": <value> }\n```\n'
    ).replace("\n", "\r\n")
    result = load_questions(ws, ROOT)
    assert result["questions"][0]["prompt"] == "What was the on-time rate in Q1/Q2?"
    moved = "/Workspace/Users/other/eval"
    ws.files = {path.replace(ROOT, moved): body for path, body in ws.files.items()}
    assert load_questions(ws, moved) == result


def test_pattern_rounds_and_source_bound_before_sampling():
    ws = Workspace(9)
    for n, pattern in [(6, "rank"), (7, "rank"), (8, "sum")]:
        path = TASK.replace("q1", f"q{n}")
        ws.files[path] = ws.files[path].replace('"count"', f'"{pattern}"')
    ws.files[TASK] = ws.files[TASK].replace('"integer"', '"number"').replace("decimals = 0", "decimals = 12")
    result = load_questions(ws, ROOT)
    answers = [item["protected_answer"] for item in result["questions"]]
    assert result["total"] == 9
    assert [item["question_id"] for item in answers] == ["q1", "q6", "q8", "q2", "q7", "q3", "q4"]
    assert len({a["source_digest"] for a in answers}) == 7
    assert answers[0]["decimals"] == 12
    first = load_questions(ws, ROOT, limit=1)["questions"]
    assert first == result["questions"][:1]
    for path in (SUITE, TASK, INSTRUCTION, INSTRUCTION.replace("q1", "q9")):
        ws.files[path] += "\n"
        assert load_questions(ws, ROOT, limit=1)["questions"] != first
        ws.files[path] = ws.files[path][:-1]


@pytest.mark.parametrize("field, marker", [
    ("kind", "control"), ("pattern", "missing_fact"), ("suite_role", "diagnostic"), ("kind", "rephrase"),
])
def test_excludes_known_variants_without_opening_their_instructions(field, marker):
    ws = Workspace(2)
    ws.files[TASK] = re.sub(rf'{field} = "\w+"', f'{field} = "{marker}"', ws.files[TASK])
    del ws.files[INSTRUCTION]
    result = load_questions(ws, ROOT)
    assert result["total"] == 1
    assert result["questions"][0]["protected_answer"]["question_id"] == "q2"
    assert all(path != INSTRUCTION for _, path in ws.calls)


def test_no_original_and_excessive_manifest_both_stop():
    ws = Workspace()
    ws.files[TASK] = ws.files[TASK].replace('"count"', '"rephrased"')
    with pytest.raises(CliError, match="original"):
        load_questions(ws, ROOT)
    ws = Workspace(257)
    with pytest.raises(CliError, match="256"):
        load_questions(ws, ROOT)
    assert len(ws.calls) == 2


@pytest.mark.parametrize("root", [
    "eval", "/Workspace/Shared/eval", ROOT + "/", ROOT + "/../eval", ROOT + "//eval",
    ROOT + "/%2e%2e/eval", ROOT + "/hidden/eval", ROOT + "?x", ROOT + "\\eval", ROOT + "\n",
])
def test_invalid_root_never_reads(root):
    ws = Workspace()
    with pytest.raises(CliError):
        load_questions(ws, root)
    assert not ws.calls


@pytest.mark.parametrize("limit", [-1, 0, True, "1", 1.5, 99999])
def test_invalid_limit_never_reads(limit):
    ws = Workspace()
    with pytest.raises(CliError):
        load_questions(ws, ROOT, limit)
    assert not ws.calls


@pytest.mark.parametrize("before, after", [
    ("  - q1", "  - tasks/q1"), ("  - q1", "  - ../hidden"), ("  - q1", "  - tests"),
    ("  - q1", "  - q1\n  - q1"), ("  - q1", "  - &id q1\n  - *id"),
    ("  - q1", "  - !!str q1"), ("  - q1", "  - Q1"), ("  - q1", "  - q%2f1"),
    ("  - q1", "  - " + "q" * 65), ("tasks:", "tasks: []\ntasks:"),
    ("suite: value", "suite: other"), ("suite_role: value", "suite_role: guard"),
    ("a" * 64, "A" * 64), ("spec_version:", "unknown:"), ("label_format:", "label_format: !unsafe"),
])
def test_bad_manifest_stops_before_task_reads(before, after):
    ws = Workspace()
    ws.files[SUITE] = ws.files[SUITE].replace(before, after)
    with pytest.raises(CliError):
        load_questions(ws, ROOT)
    assert ws.calls == [("status", SUITE), ("read", SUITE)]


@pytest.mark.parametrize("path, before, after", [
    (TASK, 'name = "q1"', 'name = "q2"'), (TASK, 'question_id = "q1"', 'question_id = "q2"'),
    (TASK, 'kind = "value"', 'kind = "other"'), (TASK, "pattern", "unexpected"),
    (TASK, "[answer]", "[answer]\n[answer]"), (TASK, "[answer]", "[answer]\nexpected = 'omitteditem'"),
    (TASK, '"integer"', '"float"'), (TASK, "decimals = 0", "decimals = 0\ndecimals = 0"),
    (TASK, "= 0", "= true"), (TASK, "= 0", '= "0"'), (TASK, "= 0", "= 1"), (TASK, "= 0", "= 13"),
    (INSTRUCTION, "## Answer", "## Output"), (INSTRUCTION, '"q1"', '"q2"'),
    (INSTRUCTION, "<value>", "null"), (INSTRUCTION, "<value>", "<value>, \"other\": 0"),
    (INSTRUCTION, "How many", "[question_id=q2] How many"), (INSTRUCTION, "How many", "Answer: omitteditem\nHow many"),
    (INSTRUCTION, "How many", "[q2] How many"), (INSTRUCTION, "How many", "How [q1] many"),
    (INSTRUCTION, "How many", "(question_id: q2) How many"), (INSTRUCTION, "How many", "How many\n### answer\n"),
    (INSTRUCTION, "<value>", "<value>}\n{\"question_id\":\"q1\", \"answer\": <value>"),
    (INSTRUCTION, "How many", "```text\nomitteditem\n```\nHow many"),
    (INSTRUCTION, "How many", "The answer is omitteditem.\nHow many"),
    (INSTRUCTION, "Return one", "Answer: omitteditem\nReturn one"),
    (INSTRUCTION, "Return one", "The answer is omitteditem.\nReturn one"),
    (INSTRUCTION, "How many", "reader@example.invalid\nHow many"), (INSTRUCTION, "How many", ROOT + "\nHow many"),
    (INSTRUCTION, "How many", "Password: omitteditem\nHow many"), (INSTRUCTION, "How many", "How\u200b many"),
])
def test_public_mismatches_stop_safely(path, before, after, capsys):
    ws = Workspace()
    ws.files[path] = ws.files[path].replace(before, after)
    with pytest.raises(CliError, match="Value task 1") as caught:
        load_questions(ws, ROOT)
    assert all(value not in str(caught.value) for value in ("reader", "omitteditem", ROOT, "How many", "q1", "q2"))
    assert capsys.readouterr() == ("", "")


def test_versioned_workspace_bundle_allows_plain_limits_but_no_runtime_instructions():
    ws = Workspace()
    root = ROOT.replace("/public-demo/", "/.bundle/demo/prod/files/")
    ws.files[TASK] = 'version = "1.1"\n' + ws.files[TASK].replace("decimals = 0", "") + (
        "\n[agent]\ntimeout_sec = 1200\n[verifier]\ntimeout_sec = 300\n"
    )
    ws.files = {name.replace(ROOT, root): body for name, body in ws.files.items()}
    assert load_questions(ws, root)["questions"][0]["protected_answer"]["decimals"] == 0
    ws.files[TASK.replace(ROOT, root)] += 'exec = "other"\n'
    with pytest.raises(CliError):
        load_questions(ws, root)


def test_duplicate_or_unreadable_unselected_question_stops():
    ws = Workspace(2)
    second = INSTRUCTION.replace("q1", "q2")
    ws.files[second] = ws.files[second].replace("week 2", "WEEK   1")
    with pytest.raises(CliError, match="distinct"):
        load_questions(ws, ROOT, 1)
    del ws.files[second]
    with pytest.raises(CliError, match="Value task 2") as error:
        load_questions(ws, ROOT, 1)
    assert ROOT not in str(error.value)


@pytest.mark.parametrize("info", [
    ObjectInfo(path=SUITE, object_type=ObjectType.DIRECTORY),
    ObjectInfo(path=TASK, object_type=ObjectType.FILE),
    ObjectInfo(path=SUITE, object_type=ObjectType.FILE, size=32769),
])
def test_stop_before_unexpected_export(info):
    ws = Workspace()
    ws.get_status = lambda path: info
    with pytest.raises(CliError, match="value.yaml"):
        load_questions(ws, ROOT)
    assert not ws.calls


def test_bounded_read_even_when_metadata_has_no_size():
    ws = Workspace()
    ws.get_status = lambda path: ObjectInfo(path=path, object_type=ObjectType.FILE)
    reads = []

    class Oversize(io.BytesIO):
        def read(self, n=-1):
            reads.append(n)
            return b"x" * n

    ws.download = lambda path, format: Oversize()
    with pytest.raises(CliError, match="bytes"):
        load_questions(ws, ROOT)
    assert reads == [32769]


@pytest.mark.parametrize("body", [b"\xff", b""])
def test_invalid_utf8_or_changed_size(body):
    ws = Workspace()
    ws.download = lambda path, format: io.BytesIO(body)
    if body:
        ws.get_status = lambda path: ObjectInfo(path=path, object_type=ObjectType.FILE, size=len(body))
    with pytest.raises(CliError, match="UTF-8"):
        load_questions(ws, ROOT)
