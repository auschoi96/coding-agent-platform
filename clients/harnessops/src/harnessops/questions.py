"""Read the public, original questions of an existing value benchmark."""

import hashlib
import re
import unicodedata
from collections import defaultdict
from itertools import islice, zip_longest

from databricks.sdk.service.workspace import ExportFormat, ObjectType

from .errors import CliError
from .intake import check_text

_ID = r"[a-z0-9][a-z0-9_-]{0,63}"
_ROOT = re.compile(
    r"/Workspace/Users/[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}(?:@[A-Za-z0-9.-]{1,127})?/"
    r"(?:(?:\.bundle|[\w-][\w .-]{0,127})/)*eval", re.ASCII,
)
_PRIVATE = {"solution", "solutions", "hidden", "tests", "labels", "specs", "answers", "keys"}
_MAX_TASKS = 256
_FIELD = r"\{[a-zA-Z0-9_.:-]{1,64}\}"
_SUITE = {
    "suite": "value",
    "suite_role": "value",
    "suite_digest": r"[a-f0-9]{64}",
    "spec_version": r"0\.1\.0",
    "label_format": rf'"{_FIELD}:{_FIELD}@{_FIELD}"',
    "tasks": "",
}
_INVALID = f"Check the value suite fields and use 1 to {_MAX_TASKS} unique bare task names with two-space list indentation."
_OTHER = re.compile(
    r"(?:^|[-_ ./])(?:control|diagnostic|guard|rephrased?|paraphrased?|repeat|missing[-_ ]?facts?)\d*(?:$|[-_ ./])",
    re.I,
)


def _read(ws, prefix, label, size, digest):
    path = prefix + "/" + label
    try:
        info = ws.workspace.get_status(path)
        # AUTO can export whole directories. Only download a single workspace file.
        if (
            info.object_type != ObjectType.FILE
            or info.path not in (path, path.removeprefix("/Workspace"))
            or (info.size is not None and info.size > size)
        ):
            raise ValueError
        with ws.workspace.download(path, format=ExportFormat.AUTO) as stream:
            data = stream.read(size + 1)
        if len(data) > size or (info.size is not None and info.size != len(data)):
            raise ValueError
        text = data.decode("utf-8")
    except Exception:
        raise CliError(f"Check read access and that {label} is a UTF-8 file of at most {size} bytes.") from None
    check_text(text)
    # Frame each complete file, including comments, whitespace and the original line endings.
    digest.update(len(data).to_bytes(4, "big"))
    digest.update(data)
    return text


def _folders(text):
    # A flat mapping and one block list. No YAML tags, aliases or type conversions.
    fields, names = set(), []
    in_tasks = False
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if in_tasks and line.startswith("  - "):
            name = line[4:]
            if not re.fullmatch(_ID, name) or name in _PRIVATE or name in names or len(names) >= _MAX_TASKS:
                raise CliError(_INVALID)
            names.append(name)
            continue
        key, sep, value = line.partition(":")
        if key not in _SUITE or not sep or (value and not value.startswith(" ")):
            raise CliError(_INVALID)
        if key in fields or not re.fullmatch(_SUITE[key], value.strip()):
            raise CliError(f"Check {key} in value.yaml. Supply one valid value for this field.")
        fields.add(key)
        in_tasks = key == "tasks"
    if fields != _SUITE.keys() or not names:
        raise CliError(_INVALID)
    return names


def _metadata(text, folder):
    # Strict TOML subset also available on Python 3.10. Never evaluate a value.
    invalid = "Check task.toml for plain [task] and [answer] fields with no duplicates."
    sections = {}
    section = None
    version = None
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if section is None and version is None and re.fullmatch(r'version\s*=\s*"[0-9]+(?:\.[0-9]+){0,2}"', line):
            version = line
            continue
        if line in ("[task]", "[answer]", "[verifier]", "[agent]") and line not in sections:
            section = sections[line] = {}
            continue
        key, sep, value = (part.strip() for part in line.partition("="))
        if section is None or not sep or key in section:
            raise CliError(invalid)
        if key == "timeout_sec" and re.fullmatch(r"[1-9][0-9]{0,5}(?:\.0)?", value):
            section[key] = value
        elif key == "decimals":
            if not re.fullmatch(r"[0-9]|1[0-2]", value):
                raise CliError("Set [answer].decimals to an integer from 0 to 12.")
            section[key] = int(value)
        elif m := re.fullmatch(r"""(["'])([a-zA-Z0-9][a-zA-Z0-9_. +/-]{0,95})\1""", value):
            section[key] = m[2]
        else:
            raise CliError(invalid)
    if any(key in sections and set(sections[key]) != {"timeout_sec"} for key in ("[agent]", "[verifier]")):
        raise CliError(invalid)
    task, answer = sections.get("[task]", {}), sections.get("[answer]", {})
    if task.keys() != {"name", "question_id", "kind", "suite_role", "pattern"} or answer.keys() - {"type", "decimals"}:
        raise CliError(invalid)
    if task["name"] != folder or not re.fullmatch(_ID, task["question_id"]):
        raise CliError("Match the folder to [task].name and use a lowercase question_id.")
    if any(role != "value" and not _OTHER.search(role) for role in (task["kind"], task["suite_role"])):
        raise CliError("Check [task].kind and suite_role. Only value tasks are eligible.")
    if any(_OTHER.search(value) for value in task.values()):
        return None
    if task["question_id"] != folder:
        raise CliError("Use original value tasks with matching folder, name and question_id.")
    if answer.get("type") in ("integer", "string"):
        answer.setdefault("decimals", 0)
    if (
        answer.keys() != {"type", "decimals"}
        or answer["type"] not in ("integer", "number", "string")
        or (answer["type"] != "number" and answer["decimals"] != 0)
    ):
        raise CliError("Check [answer]. Use integer, number or string and zero decimals except for numbers.")
    return task["pattern"].strip().casefold(), {
        "question_id": folder, "answer_type": answer["type"], "decimals": answer["decimals"]
    }


_JSON = re.compile(rf'\{{\s*"question_id"\s*:\s*"({_ID})"\s*,\s*"answer"\s*:\s*<value>\s*\}}')
_UNSAFE = re.compile(
    r"[{}@\\]|://|(?<!\w)/[\w.-]|^[ \t]*#|(?:expected|gold|correct)[ _-]?answer\b|"
    r"\b(?:question[ _-]?id|answer|solution|login|username)[\"']?\s*[:=]|\banswer\s+is\b",
    re.I | re.M,
)


def _prompt(text, folder):
    invalid = "Check instruction.md for # Question, ## Answer and one matching question_id and <value> template."
    header, _, body = text.strip().replace("\r\n", "\n").partition("\n")
    question, sep, contract = body.partition("\n## Answer\n")
    request = _JSON.search(contract)
    if header != "# Question" or not sep or not request or request[1] != folder:
        raise CliError(invalid)
    label = rf"(?i:question[ _-]?id)\s*[:=]\s*{folder}"
    tag = rf"(?:\[(?:{label}|{folder})\]|\({label}\)|{label})"
    question = re.sub(rf"^{tag}(?=\s|$)|(?<=\s){tag}$", "", question.strip()).strip()
    intro = re.sub(r"(?i)\banswer:\s*(?:```(?:json)?\s*)?$", "", contract[:request.start()])
    rest = intro + "\n" + contract[request.end():]
    if (
        not question
        or re.search(r"\bquestion[ _-]?id\b|\[[a-z0-9_-]+\]|```|~~~", question, re.I)
        or _UNSAFE.search(unicodedata.normalize("NFKC", question + "\n" + rest))
    ):
        raise CliError("Use only public question text and one blank answer template. Remove paths, logins and extra fields.")
    return question


def load_questions(ws, root: str, limit: int = 7) -> dict:
    """Inspect the full public source, then take one question per pattern per round."""
    if (
        not isinstance(root, str)
        or len(root) > 1024
        or not _ROOT.fullmatch(root)
        or any(part.lower() in _PRIVATE or part.endswith((" ", ".")) for part in root.split("/"))
    ):
        raise CliError("Supply an absolute public benchmark folder under /Workspace/Users/ ending in /eval.")
    if type(limit) is not int or not 1 <= limit <= _MAX_TASKS:
        raise CliError(f"Choose a question limit from 1 to {_MAX_TASKS}.")
    check_text(root.replace("@", " "))
    digest = hashlib.sha256()
    suite = _read(ws, root + "/suites", "value.yaml", 32768, digest)
    cases = []
    prompts = set()
    for index, folder in enumerate(_folders(suite), 1):
        prefix = f"{root}/tasks/{folder}"
        try:
            parsed = _metadata(_read(ws, prefix, "task.toml", 8192, digest), folder)
            if parsed is None:
                continue
            pattern, answer = parsed
            question = _prompt(_read(ws, prefix, "instruction.md", 16384, digest), folder)
            normalized = " ".join(unicodedata.normalize("NFKC", question).casefold().split())
            if normalized in prompts:
                raise CliError("Keep only one original task per distinct question.")
            prompts.add(normalized)
            cases.append((pattern, question, answer))
        except CliError as error:
            raise CliError(f"Value task {index}. {error}") from None
    if not prompts:
        raise CliError("Include at least one original value question.")
    # Bind each ID to the full inspected source, independent of the requested limit or location.
    groups = defaultdict(list)
    for pattern, question, answer in cases:
        answer["source_digest"] = hashlib.sha256(digest.digest() + answer["question_id"].encode()).hexdigest()
        groups[pattern].append({"prompt": question, "protected_answer": answer})
    rounds = zip_longest(*(groups[key] for key in sorted(groups)))
    questions = list(islice((item for row in rounds for item in row if item), limit))
    return {"version": 1, "total": len(prompts), "questions": questions}
