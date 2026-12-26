"""Adopt the saved Studio cases for one study, one reviewed action at a time."""

import hashlib
import json
import re
import time
from dataclasses import dataclass
from datetime import datetime

from .errors import CliError, safe_text
from .review import checked_study, interactive, render_decision, review, study_id


_API = "/api/cc"
_BENCH = f"{_API}/benchmarks"
_HARBOR = "evals/harbor"
_SLUG = r"[a-z0-9][a-z0-9_-]{0,63}"
_SHA = r"[0-9a-f]{64}"
_PROOF = r"proof-[0-9a-f]{20}-[0-9a-f]{32}"
_MAX_CASES = 25
# server/assistant/study-task-files.ts and server/changes.ts. A generated
# case has 12 fixed files, up to 12 starters and one added proof receipt.
_MAX_MANIFEST_FILES = _MAX_CASES * (12 + 12 + 1) + 2  # suite and optional profile
_MAX_TASK_FILES = 128  # server/tasks-staging.ts
_MAX_JOB_BYTES = 10_000
_PREVIEW_FILES = 50
_ACTIVE = {"QUEUED", "PENDING", "RUNNING", "BLOCKED", "TERMINATING", "WAITING"}
_CHANGED = "The study, installed inputs or reviewed change moved. Refresh and review this revision again."
_SCOPE = "This change does not match the study's proven tasks and targeted suite. Review it in Change sets."
_PLAN = "The plan cannot be verified as a benchmark-only installation. Check its full impact in Change sets."
_PROOFS = "The latest saved cases and proof receipts do not match. Review the study's verification activity."
_SUITE = "The installed suite, task identities or scoring rules conflict with this study. Review the benchmark."


def register(subparsers):
    parser = subparsers.add_parser("install", help="Review or install a study's proven benchmark cases")
    parser.add_argument("study_id", type=study_id)
    parser.add_argument(
        "--step",
        choices=("review", "status", "draft", "plan", "approve", "apply"),
        default="review",
        help="Review and status are read-only. Each other step requires separate interactive review.",
    )
    parser.add_argument("--draft-run", type=_run_argument, help="Check a submitted draft run with status or plan")
    parser.add_argument(
        "--proof-run",
        action="append",
        metavar="CASE=RUN_ID",
        help="After drafting, verify a missing proof receipt by its parent Job run ID. Repeat for other missing cases.",
    )
    parser.set_defaults(handler=install, render=render_install)


def render_install(result):
    if result["state"] in ("review", "declined"):
        return render_decision(result)
    lines = [f"{result['studyId']} · revision {result['revision']} · {result['state'].replace('_', ' ')}"]
    if "tasks" in result:
        tasks = result["tasks"]
        passed = sum(t["proof"] in ("passed", "proven") for t in tasks)
        lines.append(f"{result['suiteName']} · {passed} of {len(tasks)} saved cases verified")
        for task in tasks:
            if task["proof"] not in ("passed", "proven"):
                lines.append(f"{task['taskSlug']} · proof {task['proof']}")
        if result["missingCases"]:
            lines.append("Cases still needed · " + ", ".join(result["missingCases"]))
    lines.append(result["changeId"])
    if "run" in result:
        lines.append(f"{result['step'].capitalize()} run {result['run']}")
    if result.get("activeRuns"):
        lines.append("Active runs · " + ", ".join(map(str, result["activeRuns"])))
    if "planRun" in result:
        lines.append(f"Plan {result['planRun']} · envelope {result['envelopeSha']}")
    if "approval" in result:
        approval = result["approval"]
        lines.append(f"Approved by {approval['approver']} until {approval['expiresAt']}")
    return "\n".join([*lines, result["next"]])


def _run_argument(value, kind="draft"):
    if not re.fullmatch(r"[1-9][0-9]{0,15}", value) or not _run(int(value)):
        raise CliError(f"Expected a positive numeric {kind} run ID.", code=2)
    return int(value)


def _proof_runs(values):
    runs = {}
    for value in values or ():
        slug, sep, number = value.partition("=")
        if not sep or not _matches(_SLUG, slug):
            raise CliError("Use --proof-run CASE=RUN_ID with the case ID and the parent proof Job run ID.", code=2)
        run = _run_argument(number, "proof")
        if slug in runs or run in runs.values() or len(runs) >= _MAX_CASES:
            raise CliError(f"Use --proof-run once per case with distinct runs for up to {_MAX_CASES} cases.", code=2)
        runs[slug] = run
    return runs


def _proof_flags(proof_runs):
    return "".join(f" --proof-run {slug}={run}" for slug, run in sorted(proof_runs.items()))


def _run(n):
    return type(n) is int and 0 < n < 2**53


def _matches(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def _require(condition, problem=_CHANGED):
    if not condition:
        raise CliError(problem)


def _records(items, problem):
    _require(isinstance(items, list) and all(isinstance(x, dict) for x in items), problem)
    return items


def _hash(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _digest(data):
    return _hash(json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False))


def _timestamp(iso):
    _require(
        _matches(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})", iso),
        "Missing or invalid review deadline. Refresh the installation.",
    )
    return datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()


def _load_preparation(client, name):
    from .operations import load_preparation

    return load_preparation(client, name)


def _repos(name):
    # shared/studio-task-repo.ts. The upload normalizer changes some valid study IDs.
    prefix = _hash(name)[:32]
    if len(name) > 48 or "--" in name or name.endswith("-"):
        current = f"studyref-{int(prefix, 16)}"
    else:
        current = f"studio-{name}"
    return current, f"study-{prefix}"


def _change_id(study, prepared):
    # Exactly suiteChangeId in studio-operations.ts. This is a lookup key only.
    refs = [[name, t["stagingId"], t["taskChecksum"]] for name, t in sorted(prepared.items())]
    return (
        "chg-batch-"
        + _digest(
            [
                study["study_id"],
                study["revision_num"],
                study["value_card_digest"],
                study["claims_matrix"]["suite_name"],
                refs,
            ]
        )[:48]
    )


def _validate_refs(rows, prepared, submitted):
    _require(isinstance(prepared, dict) and isinstance(submitted, dict), _PROOFS)
    _require(len(prepared) <= _MAX_CASES and submitted.keys() <= prepared.keys() <= rows.keys(), _PROOFS)
    for slug, task in prepared.items():
        _require(
            isinstance(task, dict)
            and set(task) == {"taskSlug", "stagingId", "taskChecksum"}
            and task["taskSlug"] == slug
            and _matches(r"stg-[0-9a-f]{24}", task["stagingId"])
            and _matches(_SHA, task["taskChecksum"])
            and rows[slug].get("origin") == "uploaded"
            and not rows[slug].get("proof_status")
            and _matches(r"[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}", rows[slug].get("work_type")),
            _PROOFS,
        )
        if slug in submitted:
            proof = submitted[slug]
            _require(
                isinstance(proof, dict)
                and set(proof) == set(task) | {"run", "proofId"}
                and all(proof[k] == v for k, v in task.items())
                and _run(proof["run"])
                and _matches(_PROOF, proof["proofId"]),
                _PROOFS,
            )
    for refs, key in [(prepared, "stagingId"), (submitted, "run"), (submitted, "proofId")]:
        _require(len({t[key] for t in refs.values()}) == len(refs), _PROOFS)


def _scoring(row, metrics):
    # Mirror studyTaskDraftMetrics and plannedMetrics for the guided, test-backed flow.
    required = row.get("required_metrics", [m["name"] for m in metrics if m.get("kind") == "gating"])
    side = row.get("report_only_metrics")
    _require(isinstance(required, list) and required and isinstance(side, list), _SUITE)
    names = required + side
    _require(len(names) <= 5 and all(_matches(r"[a-z0-9][a-z0-9_]{0,63}", n) for n in names), _SUITE)
    _require(
        len(set(names)) == len(names)
        and row.get("gating_reward_rule") == " && ".join(f"{name} == 1" for name in required),
        _SUITE,
    )
    specs = {}
    for m in metrics:
        name = m.get("name")
        if name not in names:
            continue
        _require(
            name not in specs
            and m.get("source") == "tests"
            and m.get("kind") in (("gating",) if name in required else ("side", "continuous"))
            and m.get("direction") in ("higher_is_better", "lower_is_better")
            and isinstance(m.get("description"), str)
            and m.get("range") == [0, 1]
            and all(type(x) in (int, float) for x in m["range"])
            and all(m.get(k) is None for k in ("provenance", "command", "parse", "gating_threshold")),
            _SUITE,
        )
        specs[name] = {key: m[key] for key in ("description", "kind", "direction", "source")}
        specs[name]["range"] = [0, 1]
        if m.get("unit"):
            specs[name]["unit"] = m["unit"]
    _require(len(specs) == len(names), _SUITE)
    return _digest(specs)


def _inventory(client, suite):
    # The general listing can count historical trials. The selected-only
    # listing omits names needed to rule out collisions before a draft.
    data = client.get(f"{_BENCH}/suites", params={"studioInventory": suite})
    _require(
        data.get("studioInventory") == suite,
        "Could not confirm Studio proof checks for this suite. Check the service version before installing.",
    )
    _require(
        not data.get("problem")
        and not data.get("proofQueryError")
        and _matches(_SHA, data.get("installInputsDigest"))
        and ("installRelease" not in data or _matches(_SHA, data["installRelease"])),
        _SUITE,
    )
    return data


def _installed(data, card, rows, metrics, prepared, *, applied_proofs):
    """A partial suite can grow only by its full, disjoint remainder."""
    suite, path, repo = card["suiteName"], card["suitePath"], card["taskRepo"]
    active = data.get("activeEvalSuite")
    _require(
        isinstance(active, str)
        and active == active.strip()
        and active
        and active.rsplit("/", 1)[-1] != f"{suite}.yaml",
        _SUITE,
    )
    suites = [
        s for s in _records(data.get("suites"), _SUITE) if s.get("suiteName") == suite or s.get("suitePath") == path
    ]
    _require(len(suites) <= 1, _SUITE)
    catalog = _records(data.get("customTasks"), _SUITE)
    tasks = {t["taskRelPath"]: t for t in catalog}
    _require(len(tasks) == len(catalog), _SUITE)
    installed = {}
    if suites:
        entry = suites[0]
        _require(
            entry.get("suiteName") == suite
            and entry.get("suitePath") == path
            and entry.get("group") == "targeted"
            and entry.get("isActiveDefault") is False
            and entry.get("isEditable") is True
            and isinstance(entry.get("tasks"), list)
            and entry["tasks"]
            and entry.get("unprovenTasks") == [],
            _SUITE,
        )
        for rel in entry["tasks"]:
            t = tasks.get(rel)
            _require(t is not None, _SUITE)
            slug = t.get("taskSlug")
            _require(
                slug in rows
                and slug not in installed
                and _matches(_SLUG, t.get("taskRepo"))
                and rel == f"tasks/{t['taskRepo']}/{slug}"
                and t.get("taskName") == rel.removeprefix("tasks/")
                and t.get("proofStatus") == "proven"
                and t.get("oraclePassed") is True
                and t.get("nopFailed") is True
                and _matches(_SHA, t.get("taskChecksum"))
                and (not rows[slug].get("protected_answer") or _matches(_SHA, rows[slug].get("question_digest")))
                and t.get("studioQuestionDigest") == rows[slug].get("question_digest")
                and t.get("studioMetricsDigest") == metrics[slug],
                _SUITE,
            )
            installed[slug] = t
    if applied_proofs is not None:
        _require(installed.keys() == rows.keys(), _SUITE)
        for slug, original in prepared.items():
            member = installed[slug]
            _require(member["taskRepo"] == repo, _SUITE)
            # Match checkRevisionWork in studies.ts, including a submission
            # recovered from Job history after the draft consumed staging.
            proof_id = applied_proofs[slug]["proofId"]
            _require(
                member.get("studioAdoptionDigest")
                == _digest([proof_id, original["taskChecksum"], member["taskChecksum"]]),
                _PROOFS,
            )
    else:
        _require(not (installed.keys() & prepared.keys()), _SUITE)
        names = {f"{repo}/{slug}" for slug in prepared}
        paths = {"tasks/" + n for n in names}
        for task in catalog:
            _require(
                f"{task.get('taskRepo')}/{task.get('taskSlug')}" not in names
                and task.get("taskName") not in names
                and task["taskRelPath"] not in paths,
                _SUITE,
            )
    card["installedChecksums"] = {s: t["taskChecksum"] for s, t in installed.items()}
    return {t["taskRelPath"] for t in installed.values()}


def _staged(client, repos, prepared, submitted):
    if not prepared:
        return repos[0], {}
    listing = client.get(f"{_BENCH}/staged")
    _require(not listing.get("problem"), _PROOFS)
    entries = _records(listing.get("tasks"), _PROOFS)
    outcomes = {}
    used = set()
    known_files = 0
    for slug, task in prepared.items():
        sid = task["stagingId"]
        matches = [t for t in entries if t.get("stagingId") == sid]
        _require(len(matches) == 1, _PROOFS)
        item = matches[0]
        # After an app restart this count can be unknown. The signed preview
        # always has the full count, including non-editable verifier files.
        count = item.get("fileCount")
        if count is not None:
            _require(_run(count) and count <= _MAX_TASK_FILES, _PROOFS)
            known_files += count
            _check_file_budget(known_files, len(prepared))
        repo = item.get("suggestedRepo")
        _require(
            repo in repos
            and item.get("suggestedSlug") == slug
            and item.get("taskName") == f"{repo}/{slug}"
            and item.get("taskChecksum") in (None, task["taskChecksum"]),
            _PROOFS,
        )
        used.add(repo)
        files = client.get(f"{_BENCH}/staged-task/{sid}/files")
        _require(
            files.get("stagingId") == sid
            and files.get("taskChecksum") == task["taskChecksum"]
            and files.get("studioGenerated") is True,
            _PROOFS,
        )
        proof = submitted.get(slug)
        if not proof:
            outcomes[slug] = "missing"
            continue
        # Only this scoped read checks the current staged bytes and caller against the Job.
        result = client.get(f"{_BENCH}/runs/{proof['run']}", params={**task, "proofId": proof["proofId"]})
        _require(_run(result.get("run")) and result["run"] == proof["run"] and result.get("job") == "generate", _PROOFS)
        summary = result.get("generateSummary")
        if result.get("state") in _ACTIVE:
            outcomes[slug] = "pending"
        elif (
            result.get("state") == "TERMINATED"
            and result.get("result") == "SUCCESS"
            and result.get("studioVerified") is True
            and not result.get("studioCorrectable")
            and not result.get("error")
            and not result.get("proofIssue")
            and isinstance(summary, dict)
            and summary.get("status") == "passed"
            and summary.get("genId") == proof["proofId"]
            and summary.get("taskSlug") == slug
            and summary.get("proofPassed") is True
            and summary.get("proofErrors") in (None, [])
            and _clean_points(summary.get("proofPoints"))
        ):
            outcomes[slug] = "passed"
        else:
            outcomes[slug] = "unverified"
    _require(len(used) <= 1, _PROOFS)
    return next(iter(used), repos[0]), outcomes


def _clean_points(points):
    # An older successful marker can omit individual outcomes.
    return points is None or (
        isinstance(points, dict)
        and points.get("integrity") != "fail"
        and all(points.get(k, {}).get("status") != "fail" for k in ("good", "weak", "nop"))
    )


def _recover_submissions(client, rows, prepared, submitted, proof_runs):
    # The adopted proof file names the proof, but contains no Job run ID.
    # Verify every journal attribution, including apparently complete ones,
    # against the caller's Job history once staging has been consumed.
    history = client.get(f"{_BENCH}/proof-runs")
    truncated = history.get("truncated", False)
    _require(not history.get("problem") and type(truncated) is bool, _PROOFS)
    runs = _records(history.get("runs"), _PROOFS)
    recovered = {}
    for slug, task in prepared.items():
        saved = submitted.get(slug)
        run = saved["run"] if saved else proof_runs.get(slug)
        hits = [
            r
            for r in runs
            if r.get("stagingId") == task["stagingId"]
            or (run is not None and r.get("run") == run)
            or (saved is not None and r.get("proofId") == saved["proofId"])
        ]
        if hits:
            _require(len(hits) == 1, _PROOFS)
            hit = hits[0]
            _require("taskChecksum" not in hit or hit["taskChecksum"] == task["taskChecksum"], _PROOFS)
        else:
            # Only a bounded listing can omit a valid run. Never use a hint
            # to replace a failed, conflicting or inaccessible history entry.
            _require(truncated, "A proof is missing from Job history. Check its receipt before continuing.")
            if run is None:
                raise CliError(
                    f"The proof run for {slug} is missing from the journal and recent history. "
                    f"Use --proof-run {slug}=RUN_ID with the original parent Job run ID. Do not resubmit the proof."
                )
            hit = client.get(f"{_BENCH}/adoption-proof/{run}", params=dict(task))
            _require(
                isinstance(hit, dict)
                and hit.keys() == task.keys() | {"run", "proofId", "proofPassed", "state", "result"}
                and hit["taskChecksum"] == task["taskChecksum"],
                _PROOFS,
            )
        _require(
            hit.get("stagingId") == task["stagingId"]
            and hit.get("taskSlug") == slug
            and (run is None or hit.get("run") == run)
            and hit.get("state") == "TERMINATED"
            and hit.get("result") == "SUCCESS"
            and hit.get("proofPassed") is True
            and not hit.get("proofIssue"),
            _PROOFS,
        )
        recovered[slug] = {**task, "run": hit["run"], "proofId": hit["proofId"]}
        _require(saved is None or recovered[slug] == saved, _PROOFS)
        if saved is None:
            # Recovery can reveal an ID we did not have during the first match.
            _require(
                all(r is hit or (r.get("run") != hit["run"] and r.get("proofId") != hit["proofId"]) for r in runs),
                _PROOFS,
            )
    _validate_refs(rows, prepared, recovered)
    return recovered


def _harbor_checksum(files):
    """Harbor's name/data directory checksum, from per-file hashes (no local task files)."""
    entries = []
    children = {}
    for path, sha in files.items():
        name, sep, rest = path.partition("/")
        if sep:
            children.setdefault(name, {})[rest] = sha
        else:
            entries.append(f"data:{sha}\0name:{name}")
    for name, subtree in children.items():
        _require(name not in files, _SCOPE)
        entries.append(f"dirhash:{_harbor_checksum(subtree)}\0name:{name}")
    return _hash("\0\0".join(sorted(entries)))


def _verified_text(entry):
    text = entry.get("content")
    _require(
        entry.get("verified") is True
        and entry.get("truncated") is False
        and isinstance(text, str)
        and _hash(text) == entry["sha256"],
        _SCOPE,
    )
    return text


def _receipt(pairs):
    fields = {
        "schema_version",
        "task_repo",
        "task_slug",
        "task_checksum",
        "proof_id",
        "oracle_passed",
        "nop_failed",
        "proven_at",
    }
    result = dict(pairs)
    _require(len(pairs) == len(result) and result.keys() == fields, _PROOFS)
    return result


def _check_members(entry, expected):
    # draft_change.dump_plain_yaml emits the task list as one quoted path per
    # line. Compare that exact block, including existing members of partial suites.
    lines = _verified_text(entry).splitlines()
    _require(lines.count("tasks:") == 1, _SUITE)
    i = lines.index("tasks:") + 1
    paths = sorted(f'- path: "{path}"' for path in expected)
    _require(sorted(lines[i : i + len(paths)]) == paths, _SUITE)
    for line in lines[: i - 1] + lines[i + len(paths) :]:
        _require(
            not line.startswith(("-", "tasks:")) and (not line.startswith("datasets:") or line == "datasets: []"),
            _SUITE,
        )


def _original_metadata(tomls, repo, slug, row):
    # Studio's generated metadata varies by name and public source markers.
    # For a clipped preview, use a visible sibling as a template
    # only if the resulting bytes exactly match the other file's manifest hash.
    entry = tomls[slug]
    if entry.get("truncated") is True:
        source = next((s for s, f in tomls.items() if f.get("truncated") is False), None)
        _require(source, _PROOFS)
        text = _verified_text(tomls[source])
        text = text.replace(f'name = "{repo}/{source}"', f'name = "{repo}/{slug}"')
        text = re.sub(r"^studio_lookup_(?:metric|digest) = .*\n", "", text, flags=re.MULTILINE)
        text = re.sub(r"^studio_answer_(?:id|type|decimals|source_digest) = .*\n", "", text, flags=re.MULTILINE)
        if question := row.get("protected_answer"):
            marker = 'source_kind = "study-plan"\n'
            fields = (
                f'studio_answer_id = "{question["question_id"]}"\n'
                f'studio_answer_type = "{question["answer_type"]}"\n'
                f'studio_answer_decimals = {question["decimals"]}\n'
                f'studio_answer_source_digest = "{question["source_digest"]}"\n'
            )
            text = text.replace(marker, marker + fields)
        if lookup := row.get("lookup"):
            marker = 'source_kind = "study-plan"\n'
            fields = f'studio_lookup_metric = "{lookup["metric"]}"\nstudio_lookup_digest = "{_digest(lookup)}"\n'
            text = text.replace(marker, marker + fields)
        _require(_hash(text) == entry["sha256"], _PROOFS)
    else:
        text = _verified_text(entry)
    marker = '\nproof_status = "proven"\n'
    _require(text.count(marker) == 1 and f'name = "{repo}/{slug}"' in text.splitlines(), _PROOFS)
    return _hash(text.replace(marker, "\n"))


def _manifest(client, card, change, prepared, submitted, installed, rows):
    # Drafting consumes the uploads. Check the governed proof receipts, which
    # the draft Job wrote *after* adding proof_status to each task.toml.
    files = change.get("files")
    _require(
        isinstance(files, list) and 0 < len(files) <= _MAX_MANIFEST_FILES and len(set(files)) == len(files),
        _SCOPE,
    )
    for path in files:
        _require(
            isinstance(path, str)
            and len(path) <= 512
            and all(
                _matches(r"[A-Za-z0-9_.][A-Za-z0-9_.-]*", p) and p.lower() not in (".", "..", ".git")
                for p in path.split("/")
            ),
            _SCOPE,
        )
    suite = f"{_HARBOR}/{card['suitePath']}"
    profile = suite[:-5] + ".profile.yaml"
    repo = card["taskRepo"]
    roots = {s: f"{_HARBOR}/tasks/{repo}/{s}/" for s in prepared}
    receipts = {s: f"{_HARBOR}/envs/{card['target']}/proofs/{repo}/{s}.json" for s in prepared}
    required = {suite, *receipts.values(), *(root + "task.toml" for root in roots.values())}
    _require(
        required <= set(files)
        and all(path in required or path == profile or path.startswith(tuple(roots.values())) for path in files),
        _SCOPE,
    )
    document = client.get(f"{_API}/changes/{card['changeId']}/files")
    entries = _records(document.get("files"), _SCOPE)
    by_path = {f["path"]: f for f in entries}
    _require(
        document.get("changeId") == card["changeId"] and len(entries) == len(files) and by_path.keys() == set(files),
        _SCOPE,
    )
    _require(document.get("truncatedFileList") is (len(files) > _PREVIEW_FILES), _SCOPE)
    _check_members(by_path[suite], installed | {f"tasks/{repo}/{s}" for s in prepared})
    for index, f in enumerate(entries):
        # All hashes remain in change.json beyond the 50-file content preview.
        # Only the plan and apply Jobs can verify every byte against the manifest.
        skipped = index >= _PREVIEW_FILES
        _require(
            f.get("op") in (("add", "modify") if f["path"] in (suite, profile) else ("add",))
            and _matches(_SHA, f.get("sha256"))
            and f.get("mode") in ("100644", "100755")
            and f.get("integrityMismatch") is False
            and f.get("binary") is False
            and (
                f.get("verified") is False and f.get("truncated") is True and f.get("content") is None
                if skipped
                else f.get("verified") is True
            )
            and (not f.get("refusedReason") or f.get("truncated") is True),
            _SCOPE,
        )
    digest = _digest(sorted((f["path"], f["op"], f["mode"], f["sha256"]) for f in entries))
    # Older services silently stop at 500 paths. At that boundary and
    # beyond, require the explicit complete manifest commitment.
    if len(files) >= 500 or "manifestDigest" in change:
        _require(change.get("manifestDigest") == digest, _SCOPE)
    tomls = {s: by_path[root + "task.toml"] for s, root in roots.items()}
    checksums = {}
    for slug, path in receipts.items():
        proof = json.loads(_verified_text(by_path[path]), object_pairs_hook=_receipt)
        hashes = {k[len(roots[slug]) :]: v["sha256"] for k, v in by_path.items() if k.startswith(roots[slug])}
        checksums[slug] = _harbor_checksum(hashes)
        _require(
            isinstance(proof, dict)
            and type(proof.get("schema_version")) is int
            and proof["schema_version"] == 1
            and _matches(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?Z", proof.get("proven_at"))
            and proof.get("task_repo") == repo
            and proof.get("task_slug") == slug
            and proof.get("task_checksum") == checksums[slug]
            and proof.get("oracle_passed") is True
            and proof.get("nop_failed") is True
            and slug in submitted
            and proof.get("proof_id") == submitted[slug]["proofId"],
            _PROOFS,
        )
        hashes["task.toml"] = _original_metadata(tomls, repo, slug, rows[slug])
        _require(_harbor_checksum(hashes) == prepared[slug]["taskChecksum"], _PROOFS)
    card["manifestOnlyFiles"] = sum(f.get("truncated") is True for f in entries)
    card["adoptedChecksums"] = checksums
    card["manifestDigest"] = digest
    card["inputChanges"] = sorted(f"{f['op']} {f['path']}" for f in entries)


def _change(client, key):
    try:
        return client.get(f"{_API}/change-sets/{key}", params={"studioReview": "1"})
    except CliError as error:
        if getattr(error, "status", None) != 404:
            raise
        return None


def _draft_status(client, change_id, requested):
    # Never fall back to the browser watcher. It performs staging cleanup.
    selected = requested if requested is not None else "active"
    result = client.get(f"{_API}/draft/changes/{change_id}/runs/{selected}")
    _require(result.get("changeId") == change_id and not result.get("refusedReason"), _SCOPE)
    if requested is None and result.get("state") == "absent":
        _require(result == {"changeId": change_id, "state": "absent", "run": None}, _SCOPE)
        return None
    _require(_run(result.get("run")) and (requested is None or result["run"] == requested), _SCOPE)
    if result.get("state") in _ACTIVE:
        _require(result.get("result") is None and result.get("changeUrl") is None, _SCOPE)
        return result
    _require(
        result.get("state") == "TERMINATED"
        and result.get("result") == "SUCCESS"
        and result.get("changeUrl") == f"/change-sets/{change_id}",
        _SCOPE,
    )
    return result


def _note(card):
    return f"Add proven tasks for study {card['studyId']} revision {card['revision']}"


def _check_change(detail, card, repos, prepared):
    change = detail["change"]
    base, tree, record = change["base"], change["tree"], detail["record"]
    release, key, user = detail["jobRelease"], card["changeId"], card["user"]
    applied = change.get("status") == "applied"
    _require(
        detail.get("user") == user
        and change.get("id") == key
        and change.get("author") in (None, user)
        and change.get("note") in (_note(card), f"by {user}: {_note(card)}")
        and not change.get("verdictId")
        and change.get("upgrade") is False
        and _matches(_SHA, release)
        and base["release"] == tree["release"] == record["release"] == release
        and _matches(_SHA, base["inputs"])
        and _matches(_SHA, tree["inputs"])
        and base["inputs"] != tree["inputs"]
        and record.get("status") == "finished"
        and record.get("adminCodeAt", "legacy") is not None
        and (record.get("appliedChange") == key) == applied
        and record.get("inputsDigest") == card["installInputsDigest"] == (tree if applied else base)["inputs"]
        and isinstance(detail.get("can"), dict)
        and isinstance(detail.get("approvals"), list)
        and isinstance(detail.get("active"), list)
        and isinstance(change.get("files"), list),
        _SCOPE,
    )
    matches = [r for r in repos if all(f"{_HARBOR}/tasks/{r}/{s}/task.toml" in change["files"] for s in prepared)]
    _require(len(matches) == 1 and prepared, _SCOPE)
    card.update(taskRepo=matches[0], baseRelease=release, baseInputs=base["inputs"], treeInputs=tree["inputs"])
    return applied


def _plan(card, detail):
    plan = detail["plan"]
    user = card["user"]
    _require(
        isinstance(plan, dict)
        and _run(plan.get("run"))
        and plan.get("state") == "TERMINATED"
        and plan.get("result") == "SUCCESS"
        and _matches(_SHA, plan.get("envelopeSha"))
        and not plan.get("problem")
        and not plan.get("approversProblem")
        and not plan.get("remoteDrift")
        and _run(plan.get("approveBy"))
        and _run(plan.get("endedAt"))
        and plan["endedAt"] <= time.time() * 1000
        and 0 < plan["approveBy"] - plan["endedAt"] <= 86_400_000
        and isinstance(plan.get("approvers"), list)
        and user in plan["approvers"]
        and isinstance(plan.get("flags"), list)
        and len(plan["flags"]) == len(card["inputChanges"]),
        _PLAN,
    )
    remaining = set(card["inputChanges"])
    for flag in plan["flags"]:
        _require(
            isinstance(flag, str)
            and flag == safe_text(flag)
            and not any(
                w in flag.lower()
                for w in (
                    "this weakens the gate",
                    "this undoes a change made outside the kit",
                    "access changed:",
                    "downloads from harbor",
                    "integrity scope changed:",
                )
            ),
            _PLAN,
        )
        change = flag.partition(" [")[0]
        _require(change in remaining, _PLAN)
        remaining.remove(change)
    _require(not remaining, _PLAN)
    stages = plan["stages"]
    envelope = plan["envelopeStages"]
    _require(
        isinstance(stages, dict)
        and isinstance(envelope, dict)
        and stages.keys() == envelope.keys() == {"core", "admin", "terraform", "telemetry", "evals"},
        _PLAN,
    )
    pairs = {}
    for stage, entries in envelope.items():
        _require(
            isinstance(entries, list)
            and len(set(entries)) == len(entries)
            and (not entries or stage == "evals")
            and all(_matches(r"update resources\.jobs\.(?!permissions$|grants$)[a-zA-Z0-9_-]+", e) for e in entries),
            _PLAN,
        )
        expected = {"counts": {"update": len(entries)} if entries else {}, "access": [], "deletes_and_replaces": []}
        _require(_digest(stages[stage]) == _digest(expected), _PLAN)
        pairs[stage] = sorted([e.split(" ", 1)[1], "update"] for e in entries)
    # ops/cap_kit_ops/envelope.py canonical format 1 signs (key, action) pairs.
    reader_scope = {}
    if "readerScopeSha" in plan:
        _require(_matches(_SHA, plan["readerScopeSha"]), _PLAN)
        reader_scope["reader_scope_sha256"] = plan["readerScopeSha"]
    release = card["baseRelease"]
    _require(
        _digest(
            {
                "format": 1,
                "release": release,
                "base": [release, card["baseInputs"]],
                "tree": [release, card["treeInputs"]],
                "stages": pairs,
                **reader_scope,
            }
        )
        == plan["envelopeSha"],
        _PLAN,
    )
    card.update(
        planRun=plan["run"],
        envelopeSha=plan["envelopeSha"],
        inputChanges=plan["flags"],
        workspaceChanges=envelope["evals"],
        accessChanges=[],
        destructiveChanges=[],
        onlyApprover=plan["approvers"] == [user],
        approveByMs=plan.get("approveBy"),
    )
    now = time.time()
    valid = []
    for approval in _records(detail["approvals"], _PLAN):
        if approval.get("envelopeSha") != plan["envelopeSha"]:
            continue
        approver = approval.get("approver")
        if approver not in plan["approvers"]:
            continue
        start = _timestamp(approval.get("approvedAt"))
        end = _timestamp(approval.get("expiresAt"))
        if start <= now < end:
            _require(
                isinstance(approver, str)
                and approver
                and safe_text(approver) == approver
                and approval.get("byYou") is (approver == user)
                and end - start <= 86400
                and not approval.get("verdictId"),
                _PLAN,
            )
            valid.append(approval)
    if detail["change"]["status"] == "approved":
        _require(len(valid) == 1 and detail["can"].get("apply", False) is None, _PLAN)
        card["approval"] = {k: valid[0][k] for k in ("approver", "approvedAt", "expiresAt")}
        return "apply"
    _require(
        not valid
        and detail["can"].get("approve", False) is None
        and detail["can"].get("apply") == "approve the latest plan first"
        and plan["approveBy"] > now * 1000,
        _PLAN,
    )
    return "approve"


def _next_action(card, detail):
    change = detail["change"]
    state = change.get("status")
    last = detail.get("lastApply")
    if detail["active"]:
        card["activeRuns"] = [
            r["run"]
            for r in detail["active"]
            if r.get("change") == card["changeId"] and r.get("mode") in ("apply", "plan") and _run(r.get("run"))
        ]
        return ("running" if card["activeRuns"] else "busy"), None
    if state == "applied":
        if last:
            _require(
                last.get("change") == card["changeId"]
                and last.get("mode") == "apply"
                and _run(last.get("run"))
                and last.get("state") == "TERMINATED"
                and last.get("result") == "SUCCESS",
                _SCOPE,
            )
            card["applyRun"] = last["run"]
        _require(all(card["installedChecksums"].get(s) == sha for s, sha in card["adoptedChecksums"].items()), _SUITE)
        return state, None
    _require(last is None, "An apply run already exists. Verify its outcome in Change sets before continuing.")
    if state == "drafted":
        _require(
            detail["can"].get("plan", False) is None and not detail["approvals"] and detail.get("plan") is None, _PLAN
        )
        return state, "plan"
    _require(state in ("planned", "approved_older", "approved"), _PLAN)
    return state, _plan(card, detail)


@dataclass(frozen=True)
class _Snapshot:
    state: str
    action: str | None
    card: dict
    binding: str
    approvals: tuple


def _snapshot(client, name, draft_run, proof_runs, expected=None):
    context = client.get(f"{_API}/context")
    actor = context.get("user")
    target = context.get("target")
    _require(
        isinstance(actor, str)
        and actor.lower() == client.user
        and actor == safe_text(actor)
        and context.get("workspaceId") == client.workspace_id
        and _matches(r"[0-9]+", client.workspace_id)
        and _matches(r"[a-z][a-z0-9-]{0,31}", target)
        and _matches(r"[a-zA-Z0-9_]+", context.get("catalog")),
    )
    preparation = _load_preparation(client, name)
    study, prepared, submitted = preparation
    revision = study["revision_num"]
    current = checked_study(client.get(f"{_API}/studies/{name}"), name, revision)
    _require(
        _run(revision)
        and _digest(study) == _digest(current)
        and study.get("owner_user") == actor
        and study.get("status") == "card_locked"
        and _matches(_SHA, study.get("value_card_digest"))
        and not study.get("study_lock_digest")
        and study["environment"]["mode"] == "default_ubuntu"
        and not study.get("subject", {}).get("byo_runtime"),
    )
    path = study["claims_matrix"]["suite_name"]
    _require(_matches(rf"envs/{target}/suites/{_SLUG}\.yaml", path), _SUITE)
    suite = path.split("/")[-1][:-5]
    matrix = _records(study["claims_matrix"]["rows"], _SUITE)
    rows = {r["task_slug"]: r for r in matrix}
    _require(rows and len(rows) == len(matrix) and all(_matches(_SLUG, s) for s in rows), _SUITE)
    specs = _records(study["metrics"], _SUITE)
    metrics = {s: _scoring(row, specs) for s, row in rows.items()}
    _validate_refs(rows, prepared, submitted)
    missing_runs = prepared.keys() - submitted.keys()
    saved_runs = {proof["run"] for proof in submitted.values()}
    if not proof_runs.keys() <= missing_runs or not saved_runs.isdisjoint(proof_runs.values()):
        raise CliError("Use --proof-run only for saved cases with missing run IDs. Each run must be unique.", code=2)
    key = _change_id(study, prepared)
    if expected is not None:
        _require(
            key == expected["changeId"]
            and actor == expected["user"]
            and target == expected["target"]
            and context["catalog"] == expected["catalog"]
            and client.workspace_id == expected["workspaceId"]
        )
    repos = _repos(name)
    data = _inventory(client, suite)
    card = {
        "studyId": name,
        "revision": revision,
        "valueCardDigest": study["value_card_digest"],
        "user": actor,
        "workspaceId": client.workspace_id,
        "target": target,
        "catalog": context["catalog"],
        "suitePath": path,
        "suiteName": suite,
        "changeId": key,
        "installInputsDigest": data["installInputsDigest"],
    }
    detail = _change(client, key) if prepared else None
    if proof_runs and detail is None:
        raise CliError("Use --proof-run only after the draft appears in Change sets.", code=2)
    if draft_run is not None or (prepared and detail is None):
        _require(prepared, _SCOPE)
        draft = _draft_status(client, key, draft_run)
        if draft is not None:
            card["draftRun"] = draft["run"]
            if draft["state"] in _ACTIVE:
                if proof_runs:
                    raise CliError("Wait for the draft to finish before using --proof-run.", code=2)
                card["activeRuns"] = [draft["run"]]
                return _Snapshot("running", None, card, "", ())
            _require(detail is not None, "The draft has not appeared in Change sets yet. Check status again.")
    applied = False
    if detail is not None:
        applied = _check_change(detail, card, repos, prepared)
        if "installRelease" in data:
            _require(data["installRelease"] == card["baseRelease"])
        submitted = _recover_submissions(client, rows, prepared, submitted, proof_runs)
        outcomes = {s: "proven" for s in prepared}
    else:
        card["taskRepo"], outcomes = _staged(client, repos, prepared, submitted)
    installed = _installed(data, card, rows, metrics, prepared, applied_proofs=submitted if applied else None)
    source = study["claims_matrix"].get("reused_suite")
    if source and source != path:
        # As in installedStudyTasks, edited copies need their own suite and cases.
        roots = tuple(f"tasks/{r}/" for r in repos)
        _require(suite == name and all(rel.startswith(roots) for rel in installed), _SUITE)
    card["tasks"] = [
        {
            **submitted.get(slug, prepared[slug]),
            "workType": rows[slug]["work_type"],
            "scoringDigest": metrics[slug],
            "proof": outcomes[slug],
        }
        for slug in sorted(prepared)
    ]
    card["missingCases"] = sorted(rows.keys() - card["installedChecksums"].keys() - prepared.keys())
    card["evaluationLaunches"] = 0
    approvals = ()
    if detail is None:
        if not prepared and not card["missingCases"]:
            state, action = "installed", None
        elif card["missingCases"] or any(o != "passed" for o in outcomes.values()):
            state, action = "awaiting_proofs", None
        else:
            _require(
                _job_parameter_bytes(card) <= _MAX_JOB_BYTES,
                "Draft Job parameters exceed 10,000 UTF-8 bytes. Review batch size and names before drafting.",
            )
            state, action = "verified", "draft"
    else:
        _require(not card["missingCases"], _SUITE)
        _manifest(client, card, detail["change"], prepared, submitted, installed, rows)
        state, action = _next_action(card, detail)
        approvals = tuple(sorted(_digest(a) for a in detail["approvals"]))
        if state == "applied":
            # A correction or a new install can land during history and manifest
            # reads. Compare the saved references before adding recovered proofs.
            _require(_digest(_load_preparation(client, name)) == _digest(preparation))
            latest = _inventory(client, suite)
            _require(
                latest["installInputsDigest"] == card["installInputsDigest"]
                and latest.get("installRelease") == data.get("installRelease")
            )
    # Freeze the evidence before prompting. An approval changes status and adds
    # one receipt, but must never change the draft or the reviewed plan.
    change = detail["change"] if detail else {}
    binding = _digest(
        [
            study,
            prepared,
            submitted,
            data["activeEvalSuite"],
            {k: v for k, v in card.items() if k != "approval"},
            change.get("note"),
            change.get("author"),
            detail.get("plan") if detail else None,
        ]
    )
    if expected is not None:
        # Proof and manifest reads can take time. Check the editable revision
        # again at the write boundary even if the tool refreshed its identity.
        live = checked_study(client.get(f"{_API}/studies/{name}"), name, revision)
        _require(_digest(study) == _digest(live))
    return _Snapshot(state, action, card, binding, approvals)


def _draft_body(card):
    return {
        "kind": "draft_benchmark_task",
        "changeId": card["changeId"],
        "note": _note(card),
        "tasks": [
            {
                "stagingId": task["stagingId"],
                "taskSlug": task["taskSlug"],
                "taskRepo": card["taskRepo"],
                "proofId": task["proofId"],
                "overwriteTask": False,
                "suiteName": card["suiteName"],
                "workType": task["workType"],
            }
            for task in card["tasks"]
        ],
    }


def _check_file_budget(task_files, count):
    _require(
        task_files + count + 2 <= _MAX_MANIFEST_FILES,
        f"Draft could exceed the {_MAX_MANIFEST_FILES}-file Studio review limit. Check the staged cases.",
    )


def _job_parameter_bytes(card):
    """Size the compact import with the nested JSON escaping used by benchmarkJobParameters."""

    def compact(value):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))

    # The app resolves the release and file digests. Fixed-width placeholders
    # suffice for sizing only. No manifest or user hash is sent by the CLI.
    edits = {
        "mode": "import_task",
        "staging_user_hash": "0" * 16,
        "tasks": [
            {
                "staging_id": task["stagingId"],
                "task_repo": card["taskRepo"],
                "task_slug": task["taskSlug"],
                "manifest_digest": "0" * 64,
                "overwrite_task": False,
                "proof_id": task["proofId"],
                "suite_name": card["suiteName"],
                "work_type": task["workType"].strip(),
            }
            for task in card["tasks"]
        ],
    }
    params = {
        "action": "draft_benchmark_task",
        "change_id": card["changeId"],
        "base_release": "0" * 64,
        "installed_digest": card["installInputsDigest"],
        "edits_json": compact(edits),
        "note": _note(card),
        "by": card["user"],
    }
    return len(compact(params).encode("utf-8"))


def _preview(card, proposal):
    problem = "The change preview does not match the proven tests, suite or installed inputs. Draft stopped."
    tasks = card["tasks"]
    params = proposal.get("params")
    expected = {
        "mode": "import_task",
        "batchTaskCount": len(tasks),
        "changeId": card["changeId"],
        "suiteName": card["suiteName"],
        "note": _note(card),
        "taskRepo": card["taskRepo"],
        "taskSlug": tasks[0]["taskSlug"],
    }
    _require(
        proposal.get("action") == "draft_benchmark_task"
        and proposal.get("displayAction", "draft_benchmark_task") == "draft_benchmark_task"
        and proposal.get("changeId") == card["changeId"]
        and proposal.get("touchesAccess") is False
        and not any(
            proposal.get(k)
            for k in (
                "isSafetyControl",
                "requiresRiskAcknowledgement",
                "requiresFallbackCompatibilityAck",
                "warnings",
                "gateWeakeningWarnings",
                "hasInvisibleUnicode",
                "overlayFiles",
                "publishCommands",
            )
        )
        and proposal.get("installedDigest") == card["installInputsDigest"]
        and _matches(_SHA, proposal.get("baseRelease"))
        and _matches(r"[!-~]+", proposal.get("proposalToken"))
        and isinstance(params, dict)
        and _digest(params) == _digest(expected),
        problem,
    )
    lines = _records(proposal.get("diffLines"), problem)
    additions = set()
    for task in tasks:
        name = f"{card['taskRepo']}/{task['taskSlug']}"
        additions.add(("add", f"{_HARBOR}/tasks/{name}", name))
        additions.add(("add_unique", f"{_HARBOR}/{card['suitePath']}", f"tasks/{name}"))
    changes = []
    task_files = 0
    for line in lines:
        match = (line.get("op"), line.get("file"), line.get("newValue"))
        _require(
            line.get("accessImpact") is False
            and "oldValue" in line
            and line["oldValue"] is None
            and match in additions
            and (line["op"] == "add" or line.get("path") == "tasks"),
            problem,
        )
        if line["op"] == "add":
            count = re.fullmatch(r"([1-9][0-9]{0,2}) UTF-8 text files \([0-9]{1,7} B\)", line.get("path") or "")
            _require(count and int(count[1]) <= _MAX_TASK_FILES, problem)
            task_files += int(count[1])
        additions.remove(match)
        changes.append({"op": line["op"], "file": line["file"], "value": line["newValue"]})
    _require(not additions, problem)
    _check_file_budget(task_files, len(tasks))
    _require(_timestamp(proposal.get("expiresAt")) > time.time(), "The draft preview expired. Review it again.")
    return {
        "baseRelease": proposal["baseRelease"],
        "expiresAt": proposal["expiresAt"],
        "overwriteTasks": False,
        "stagedFiles": task_files,
        "accessChanges": [],
        "inputChanges": changes,
    }


def _submit(client, step, snapshot, draft_token, proof_runs):
    card = snapshot.card
    key = card["changeId"]
    body = {}
    route = f"{_API}/change-sets/{key}/{step}"
    header = step
    if step == "draft":
        header = "draft-quick-confirm"
        route = f"{_API}/draft/quick-confirm"
        body = {"proposalToken": draft_token}
    elif step in ("approve", "apply"):
        body = {"plan_run": str(card["planRun"])}
        if step == "approve":
            _require(card["approveByMs"] > time.time() * 1000, _PLAN)
            body["sha256"] = card["envelopeSha"]
        else:
            _require(_timestamp(card["approval"]["expiresAt"]) > time.time(), _PLAN)
    flags = _proof_flags(proof_runs)
    command = f"eval install {card['studyId']} --step status{flags}"
    notice = f"Could not verify {step} for {key}. No retry was sent. Check {command} before continuing."
    result = {
        "studyId": card["studyId"],
        "revision": card["revision"],
        "changeId": key,
        "step": step,
    }
    try:
        receipt = client.post(route, body, headers={"X-CC-Action": header})
    except Exception as error:
        if isinstance(error, CliError) and getattr(error, "status", None) in (400, 401, 403, 409, 410, 422):
            raise
        raise CliError(notice) from None
    _require(isinstance(receipt, dict), notice)
    if step == "approve":
        _require(
            receipt.get("approved") == key
            and _run(receipt.get("plan_run"))
            and receipt["plan_run"] == card["planRun"]
            and receipt.get("sha256") == card["envelopeSha"]
            and receipt.get("verdict") is None,
            notice,
        )
        try:
            after = _snapshot(client, card["studyId"], None, proof_runs, expected=card)
        except Exception:
            raise CliError(notice) from None
        _require(
            after.action == "apply"
            and after.binding == snapshot.binding
            and after.card["approval"]["approver"] == card["user"]
            and len(after.approvals) == len(snapshot.approvals) + 1
            and set(snapshot.approvals) <= set(after.approvals),
            notice,
        )
        return {
            **result,
            "state": "approved",
            "planRun": card["planRun"],
            "envelopeSha": card["envelopeSha"],
            "next": f"Approval recorded. Review the approved plan separately with --step apply{flags}.",
        }
    run = receipt.get("runId" if step == "draft" else "run")
    _require(_run(run) and run != card.get("planRun"), notice)
    if step == "draft":
        _require(
            receipt.get("changeId") == key and receipt.get("changeUrl", f"/change-sets/{key}") == f"/change-sets/{key}",
            notice,
        )
        command += f" --draft-run {run}"
    return {**result, "state": "submitted", "run": run, "next": f"Check the submitted run with {command}."}


def install(args, client):
    """One explicit step. A status read can never continue a previous request."""
    name = study_id(args.study_id)
    step, draft_run = args.step, args.draft_run
    proof_runs = _proof_runs(args.proof_run)
    if proof_runs and step == "draft":
        raise CliError("Use --proof-run only after drafting, with review, status, plan, approve or apply.", code=2)
    if draft_run is not None and step not in ("status", "plan"):
        raise CliError("Use --draft-run only with --step status or --step plan.", code=2)
    try:
        before = _snapshot(client, name, draft_run, proof_runs)
        if step in ("review", "status"):
            guidance = {
                "running": "Check status again when the active run ends.",
                "busy": "Another deployment is active. Check status when it finishes.",
                "applied": "The install record and installed tasks match the approved change.",
                "installed": "All the planned cases are already installed.",
                "awaiting_proofs": "Check the missing cases and verify the current files before drafting.",
            }
            return {
                **before.card,
                "state": before.state,
                "nextStep": before.action,
                "next": guidance.get(
                    before.state, f"Review the next action with --step {before.action}{_proof_flags(proof_runs)}."
                ),
            }
        if step != before.action:
            raise CliError(f"Cannot {step} in this state. Check eval install {name} --step status.")
        card = before.card
        draft_token = None
        details = {
            **card,
            "action": step,
            "impact": "Records approval only. Apply is separate."
            if step == "approve"
            else "Starts a workspace Job. Compute cost is unknown. No evaluation will launch.",
        }
        # Preview only on explicit interactive draft invocation. Keep the signed
        # proposal in this process and out of every review, log and response.
        if step == "draft" and interactive(args):
            try:
                proposal = client.post(
                    f"{_API}/draft/quick-preview", _draft_body(card), headers={"X-CC-Action": "draft-quick-preview"}
                )
            except CliError:
                raise
            except Exception:
                raise CliError("Could not verify the preview. No draft was submitted.") from None
            details.update(_preview(card, proposal))
            draft_token = proposal["proposalToken"]
        phrase = f"{step} {name} r{card['revision']} {_digest(details)[:12]}"
        decision = review(args, f"Review benchmark installation · {step}", details, phrase)
        if decision is not None:
            return decision
        fresh = _snapshot(client, name, draft_run, proof_runs, expected=card)
        _require(fresh == before)
        if step == "draft":
            _require(
                draft_token and _timestamp(details["expiresAt"]) > time.time(),
                "The draft preview expired. Review it again.",
            )
        return _submit(client, step, fresh, draft_token, proof_runs)
    except (AttributeError, KeyError, TypeError, ValueError, OverflowError, RecursionError):
        raise CliError("Unable to verify the installation response. Reload this study.") from None
