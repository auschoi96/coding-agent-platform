"""The approved data comparison contract, shared by the runner and the access Job.

The policy in cap_ops.inputs is written by the operator. It never comes from
a task, a prompt, a trial, a Job parameter or the app. The signed-in approver
can consent to that exact profile, and cannot expand it. All paths below
are derived from installed constants, validated slugs and digests.
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
import time
import uuid
from dataclasses import dataclass

from databricks.sdk.errors import NotFound
from databricks.sdk.service import jobs

from cap_harbor.study_receipts import _valid_reader_plan

ISSUES = ("reader", "warehouse", "model", "tools", "isolation", "access", "approval", "cleanup", "timeout", "handoff", "grader",
          "membership", "execution", "credential", "identity", "metadata", "definition", "metastore", "sandbox_scope",
          "sql_definition", "sql_columns", "mcp_definition")
VISIBILITY = ("hidden", "names_only")
CONTROLLED_MARKERS = {"restrictedSandbox": True, "controlledQuery": True}
ID = re.compile(r"[1-9][0-9]{0,18}")
PIN = re.compile(r"[a-f0-9]{64}")
STUDY = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
IDENT = re.compile(r"[a-z][a-z0-9_]{0,127}")
KIT_CATALOG = re.compile(r"[A-Za-z0-9_]{1,255}")
ENV = re.compile(r"[a-z][a-z0-9-]{0,39}")
SUITE = re.compile(rf"envs/({ENV.pattern})/suites/[a-z0-9][a-z0-9_-]{{0,63}}\.yaml")
SIDES = ("current", "modeled-data")
FIELDS = ("study_id", "study_revision", "value_card_digest", "study_lock_digest", "study_run_kind", "study_suite_digest")
# Driver-side control plane only. Trials receive the Sandbox's own managed
# identity. No group, token, Job, grant, storage or workspace-management scope.
READER_SCOPES = ("sandbox", "sql:restricted-query", "unity-catalog:read")


class ReaderError(RuntimeError):
    """A safe category only. Never format a platform error or query result."""

    def __init__(self, issue="approval", side=None):
        self.issue = issue if issue in ISSUES else "access"
        self.side = side if side in SIDES else None
        super().__init__("Studio reader check stopped (" + self.issue + ")")


def require(ok, issue="approval"):
    if not ok:
        raise ReaderError(issue)


def _unique(items):
    result = dict(items)
    require(len(items) == len(result))
    return result


def decode(blob):
    value = json.loads(blob, object_pairs_hook=_unique, parse_constant=lambda _: require(False))
    require(isinstance(value, dict))
    return value


def encode(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def sha(blob):
    return hashlib.sha256(blob).hexdigest()


def read(w, path, *, optional=False, limit=65536):
    try:
        with w.files.download(path).contents as stream:
            payload = stream.read(limit + 1)
    except NotFound:
        if optional:
            return None
        raise ReaderError() from None
    require(payload and len(payload) <= limit)
    return payload


def write(w, path, doc, *, replace=False):
    w.files.upload(path, io.BytesIO(encode(doc)), overwrite=replace)


def is_uuid(s):
    try:
        return isinstance(s, str) and str(uuid.UUID(s)) == s
    except ValueError:
        return False


def reader_metastore(w, workspace, *, restricted=False):
    """Reject administrative metadata access before creating a reader lease.

    Ownership is not a grant. It need not appear in effective permissions
    and SQL can deny SELECT even to an administrator. Databricks includes
    all service principals in the built-in account users group. Only the
    explicitly restricted Sandbox path can establish isolation in that case.
    """
    try:
        binding = w.metastores.current()
        store = w.metastores.summary()
        valid = (str(binding.workspace_id) == workspace and is_uuid(store.metastore_id) and store.metastore_id.strip("0-")
                 and store.metastore_id == binding.metastore_id)
        owner = store.owner
    except Exception:
        pass
    else:
        require(valid and type(restricted) is bool, "isolation")
        if owner is not None:  # A metastore can have no assigned administrator.
            require(isinstance(owner, str) and owner.strip() and owner.isprintable(), "isolation")
            require(owner.strip().lower() != "account users" or restricted is True, "metastore")
            require(owner == owner.strip(), "isolation")
        return store
    # No SDK response, owner identifier or chained error in the Job output.
    raise ReaderError("access")


def live(w):
    require(os.getenv("DATABRICKS_RUNTIME_VERSION") and w.config.auth_type == "runtime"
            and re.fullmatch(r"https://[A-Za-z0-9.-]+/?", w.config.host))


def live_run(w, run_id):
    live(w)
    require(ID.fullmatch(run_id))
    run = w.jobs.get_run(run_id=int(run_id), include_history=True)
    state = run.status.state if run.status else None
    legacy = run.state.life_cycle_state if run.state else None
    require(run.run_id == int(run_id) and run.job_run_id in (None, run.run_id)
            and run.run_type == jobs.RunType.JOB_RUN and type(run.job_id) is int and run.job_id > 0
            and (state or legacy) and state in (None, jobs.RunLifecycleStateV2State.RUNNING)
            and legacy in (None, jobs.RunLifeCycleState.RUNNING))
    return run


def live_task(run, *, preflight=False):
    key = "known_answer_check" if preflight else "harbor"
    task, = (t for t in run.tasks or [] if t.task_key == key)
    current = task.status.state if task.status else None
    legacy = task.state.life_cycle_state if task.state else None
    require((current or legacy) and current in (None, jobs.RunLifecycleStateV2State.RUNNING)
            and legacy in (None, jobs.RunLifeCycleState.RUNNING) and task.attempt_number in (None, 0)
            and run.attempt_number in (None, 0) and run.trigger == jobs.TriggerType.ONE_TIME
            and all(i.type == jobs.RepairHistoryItemType.ORIGINAL for i in getattr(run, "repair_history", None) or []))


def run_params(run):
    params = {p.name: p.default if p.value is None else p.value for p in run.job_parameters}
    require(len(params) == len(run.job_parameters))
    return params


def reader_flags(profile):
    """Bind consent, dispatch and issuance to the private profile, never a launch override."""
    restricted = "restricted_sandbox" in profile
    controlled = "controlled_query" in profile
    synthetic = "allow_synthetic_names" in profile
    if controlled:
        require(profile["controlled_query"] is True and restricted, "sandbox_scope")
        require(isinstance(profile.get("model"), str) and
                re.fullmatch(rf"openai/{KIT_CATALOG.pattern}\.cap_gateway\.coding_astra", profile["model"]), "model")
    if restricted:
        require(profile["restricted_sandbox"] is True and "grading" in profile and not synthetic, "sandbox_scope")
    if synthetic:
        # The operator attests the inputs are synthetic in the private
        # registration. A second, versioned decision is required after seal.
        require(profile["allow_synthetic_names"] is True and "grading" in profile, "metadata")
    if "grading" in profile:
        grading, readers = profile["grading"], profile.get("readers")
        require(isinstance(grading, dict) and set(grading) == {"table_id"} and is_uuid(grading["table_id"])
                and grading["table_id"].strip("0-") and isinstance(profile.get("protected"), list)
                and len(profile["protected"]) == 1 and isinstance(readers, list) and len(readers) == 2
                and all(isinstance(r, dict) and is_uuid(r.get("application_id")) and "temporary_group_id" not in r
                        for r in readers) and readers[0]["application_id"] != readers[1]["application_id"], "grader")
    return {"synthetic": synthetic, "restricted": restricted, "controlled": controlled}


def _public_flags(synthetic, restricted, controlled):
    require(type(synthetic) is bool and type(restricted) is bool and type(controlled) is bool
            and not (synthetic and restricted) and (not controlled or restricted))
    if controlled:
        return CONTROLLED_MARKERS
    if restricted:
        return {"restrictedSandbox": True}
    return {"allowSyntheticNames": True} if synthetic else {}


def validate_profile(raw, workspace, catalog, env, study_id, *, now=None):
    """Keep in sync with server/studio-readers.ts. Reject unknown fields and partial permissions."""
    policy = decode(raw.decode("utf-8"))
    require(set(policy) - {"grading", "allow_synthetic_names", "restricted_sandbox", "controlled_query"} == {
        "version", "workspace_id", "study_id", "suite", "model", "warehouse_id", "expires_at",
        "minutes", "readers", "protected"})
    if reader_flags(policy)["controlled"]:
        require(raw == encode(policy))
    require(ID.fullmatch(workspace) and policy["workspace_id"] == workspace and KIT_CATALOG.fullmatch(catalog)
            and ENV.fullmatch(env) and STUDY.fullmatch(study_id) and policy["study_id"] == study_id
            and type(policy["version"]) is int and policy["version"] == 1)
    require(re.fullmatch(r"[a-f0-9]{16}", policy["warehouse_id"]), "warehouse")
    require(policy["model"] in {f"openai/{catalog}.cap_gateway.coding_astra", f"anthropic/{catalog}.cap_gateway.coding_default"},
            "model")
    suite = SUITE.fullmatch(policy["suite"])
    require(suite and suite[1] == env)
    require(type(policy["minutes"]) is int and 15 <= policy["minutes"] <= 240
            and type(policy["expires_at"]) is int
            and (now if now is not None else time.time()) + policy["minutes"] * 60 < policy["expires_at"] <= 9007199254740991,
            "timeout")
    readers = policy["readers"]
    require(isinstance(readers, list) and len(readers) == 2)
    names, ids = set(), set()
    for spec in readers:
        common = {"tables", "label", "domain"}
        require(set(spec) in (common | {"application_id"}, common | {"temporary_group_id"}))
        require(re.fullmatch(r"[A-Za-z][A-Za-z0-9 _-]{0,47}", spec["label"]) and
                (spec["domain"] == "tools" or PIN.fullmatch(spec["domain"])))
        if "application_id" in spec:
            require(is_uuid(spec["application_id"]) and not spec["label"].lower().startswith(("cap-", "databricks", "app-")))
            ids.add(spec["application_id"])
        else:
            require(ID.fullmatch(spec["temporary_group_id"]))
            ids.add(spec["temporary_group_id"])
        names.add(spec["label"].strip().lower())
    require(len(names) == len(ids) == 2, "isolation")
    visited = {catalog.lower(), "system", "hive_metastore", "samples"}
    total = 0
    for tables in (readers[0]["tables"], readers[1]["tables"], policy["protected"]):
        require(isinstance(tables, list) and tables and len(set(tables)) == len(tables))
        total += len(tables)
        require(total <= 64)
        for name in tables:
            parts = name.split(".")
            require(len(parts) == 3 and all(IDENT.fullmatch(t) for t in parts))
        catalogs = {t.split(".")[0] for t in tables}
        require(not (visited & catalogs) and (tables is policy["protected"] or len(catalogs) == 1), "isolation")
        visited.update(catalogs)
    return policy


@dataclass(frozen=True)
class Request:
    catalog: str
    env: str
    run: str
    study: str
    revision: int
    lock: str
    pair: str
    preflight: bool = False

    def __post_init__(self):
        require(KIT_CATALOG.fullmatch(self.catalog) and ENV.fullmatch(self.env) and ID.fullmatch(self.run) and
                STUDY.fullmatch(self.study) and type(self.revision) is int and self.revision > 0 and
                PIN.fullmatch(self.lock) and PIN.fullmatch(self.pair) and type(self.preflight) is bool)

    @property
    def root(self):
        return f"/Volumes/{self.catalog}/cap_ops/inputs/_studio_readers/{self.env}"

    @property
    def status(self):
        return self.check_status if self.preflight else self.measurement_status

    @property
    def measurement_status(self):
        return f"{self.root}/status/{self.lock}-{self.pair}.json"

    @property
    def check_status(self):
        return f"{self.root}/status/check-{self.lock}-{self.pair}.json"

    @property
    def activation(self):
        return f"{self.root}/leases/{self.run}.json"

    @property
    def approval(self):
        return f"/Volumes/{self.catalog}/cap_evals/study_config/reader-approval-{self.lock}-{self.pair}.json"

    @property
    def protected_approval(self):
        return f"/Volumes/{self.catalog}/cap_evals/study_config/reader-approval-v2-{self.lock}-{self.pair}.json"

    @property
    def synthetic_approval(self):
        return f"/Volumes/{self.catalog}/cap_evals/study_config/reader-approval-v3-{self.lock}-{self.pair}.json"

    @property
    def restricted_approval(self):
        return f"/Volumes/{self.catalog}/cap_evals/study_config/reader-approval-v4-{self.lock}-{self.pair}.json"

    @property
    def controlled_approval(self):
        return f"/Volumes/{self.catalog}/cap_evals/study_config/reader-approval-v5-{self.lock}-{self.pair}.json"

    def secret(self, index):
        require(index in (0, 1))
        return f"{self.catalog}.cap_evals.cap_studio_reader_{self.run}_{index}"

    def notice(self, w, event, *, seconds=None, side=None, visibility=None, controlled=False):
        require(event in ("open", "running", "close", *ISSUES))
        if event == "open":
            w.files.create_directory(inbox(self.catalog))
        require(type(controlled) is bool and (not controlled or (event == "running" and visibility == "hidden")), "sandbox_scope")
        marker = {"version": 1, **(CONTROLLED_MARKERS if controlled else {})}
        if event == "running" and seconds is not None:
            marker["seconds"] = max(0, int(seconds))
        if visibility is not None:
            require(event == "running" and visibility in VISIBILITY, "metadata")
            marker["visibility"] = visibility
        if event in ISSUES and side in SIDES:
            marker["side"] = side
        write(w, f"{inbox(self.catalog)}/{event}-{self.run}.json", marker)

    def consent(self, owner, *, protected=False, synthetic=False, restricted=False, controlled=False):
        flags = _public_flags(synthetic, restricted, controlled)
        require(type(protected) is bool and (not flags or protected))
        return {"version": 5 if controlled else 4 if restricted else 3 if synthetic else 2 if protected else 1,
                **({"verifyBeforeLaunch": True} if protected else {}), **flags,
                "study_id": self.study, "revision": self.revision, "lock": self.lock, "pair": self.pair,
                "owner": sha(owner.encode())}

    def require_consent(self, w, owner, profile):
        consent = self.consent(owner, protected="grading" in profile, **reader_flags(profile))
        path = {1: self.approval, 2: self.protected_approval, 3: self.synthetic_approval,
                4: self.restricted_approval, 5: self.controlled_approval}[consent["version"]]
        require(read(w, path, limit=2048) == encode(consent))

    def profile(self, w, *, admitted_at=None):
        raw = read(w, f"{self.root}/profiles/{self.study}.json")
        require(sha(raw) == self.pair)
        profile = validate_profile(raw, str(w.get_workspace_id()), self.catalog, self.env, self.study, now=admitted_at)
        if admitted_at is not None:
            # The full window must fit at admission and the same lease must still be live.
            require(admitted_at <= time.time() < admitted_at + profile["minutes"] * 60, "timeout")
        return profile

    def status_record(self, state, seconds=0, issue=None, *, synthetic=False, visibility=None, restricted=False, controlled=False):
        flags = _public_flags(synthetic, restricted, controlled)
        if restricted:
            require(visibility == "hidden" or (visibility is None and state != "released"), "sandbox_scope")
        else:
            require(visibility is None or (synthetic and visibility in VISIBILITY), "metadata")
            require(not synthetic or state != "released" or visibility is not None, "metadata")
        return {"version": 1, **({"run": self.run} if self.preflight else {}), **flags,
                **({"visibility": visibility} if visibility is not None else {}),
                "lock": self.lock, "pair": self.pair, "revision": self.revision, "state": state,
                "seconds": max(0, int(seconds)), **({"issue": issue} if issue in ISSUES else {})}

    def checked(self, w, run_id, *, synthetic=False, restricted=False, controlled=False):
        flags = _public_flags(synthetic, restricted, controlled)
        record = decode(read(w, self.check_status, limit=2048))
        visibility = record.get("visibility")
        require(not restricted or (record.get("restrictedSandbox") is True and visibility == "hidden"), "sandbox_scope")
        require(not controlled or record.get("controlledQuery") is True, "sandbox_scope")
        require(not synthetic or (record.get("allowSyntheticNames") is True and visibility in VISIBILITY), "metadata")
        require(type(run_id) is int and ID.fullmatch(str(run_id))
                and type(record.get("seconds")) is int and 0 <= record["seconds"] <= 14400
                and type(record.get("revision")) is int and type(record.get("version")) is int
                and record == {"version": 1, "run": str(run_id), "state": "released", "lock": self.lock,
                               **flags, **({"visibility": visibility} if flags else {}),
                               "pair": self.pair, "revision": self.revision, "seconds": record["seconds"]}, "cleanup")
        return visibility


def inbox(catalog):
    require(KIT_CATALOG.fullmatch(catalog))
    return f"/Volumes/{catalog}/cap_evals/harbor_runs/_studio_reader_events"


def watch_folder(catalog):
    require(KIT_CATALOG.fullmatch(catalog))
    return f"/Volumes/{catalog}/cap_evals/harbor_runs/_studio_reader_watch"


def arm_watch(w, catalog):
    w.files.create_directory(watch_folder(catalog))
    write(w, f"{watch_folder(catalog)}/{time.time_ns()}.json", {"version": 1})


def request_recovery(w, table, env):
    """Reuse the nightly retention run. Write one wake-up only if a lease was left behind."""
    live(w)
    catalog = table.split(".")[0]
    require(ENV.fullmatch(env) and KIT_CATALOG.fullmatch(catalog) and table == catalog + ".cap_evals.benchmark_examples")
    try:
        outstanding = any(not f.is_directory and re.fullmatch(r"[1-9][0-9]{0,18}\.json", f.name)
                          for f in w.files.list_directory_contents(f"/Volumes/{catalog}/cap_ops/inputs/_studio_readers/{env}/pending"))
    except NotFound:
        return
    if outstanding:
        write(w, f"{inbox(catalog)}/sweep-{time.time_ns()}.json", {"version": 1})


def request_for(run_id, catalog, params):
    suite = SUITE.fullmatch(params["suite"])
    require(not {"controlled_query", "controlledQuery"}.intersection(params)
            and suite and params["study_run_kind"] == "measurement" and ID.fullmatch(params["study_revision"])
            and PIN.fullmatch(params["value_card_digest"]) and PIN.fullmatch(params["study_suite_digest"])
            and params.get("shipped_components") == "none" and params.get("variant") == "study:explicit-components"
            and not any(params.get(k) for k in ("skills", "mcp_servers", "subagents_dir", "ontology_access",
                                               "measurement_group", "pre_registered_claim", "change_ref")))
    arms = json.loads(params["arms"], object_pairs_hook=_unique)
    require(isinstance(arms, list) and len(arms) == 1)
    return Request(catalog, suite[1], run_id, params["study_id"], int(params["study_revision"]),
                   params["study_lock_digest"], arms[0]["reader_pair"])


def check_seal(req, params, row, calibration):
    """Match submitted settings to the latest sealed revision and independently stored controls."""
    require(row["study_id"] == req.study and row["revision_num"] == req.revision
            and row["status"] in {"study_locked", "calibrated", "running"}
            and row["owner_user"] and row["study_locked_by"] == row["owner_user"])
    plan = decode(row["arms_plan_json"])
    require(_valid_reader_plan(plan, req.catalog + ".cap_evals.study_specs_v1"))
    payload = {k: row[k] for k in ("value_card_digest", "metrics_json", "claims_matrix_json", "environment_json", "arms_plan_json")}
    # The columns are saved as canonical JSON. Preserve their exact spelling, including decimal values.
    require(req.lock == row["study_lock_digest"] == sha(encode(payload)) and
            params["value_card_digest"] == row["value_card_digest"] == sha(row["value_card_json"].encode()))
    execution = decode(row["purpose_brief_json"])["execution"]
    codex = plan["job_key"] == "cap_harbor_codex"
    require(execution["kind"] == "data" and execution["verification"] == "live_workspace"
            and execution["harness"] == ("codex" if codex else "claude-code")
            and decode(row["environment_json"])["mode"] == "default_ubuntu"
            and decode(row["claims_matrix_json"])["suite_name"] == params["suite"]
            and plan["current_model"] == params["model"] and plan["arms"][0]["reader_pair"] == req.pair
            and json.loads(params["arms"], object_pairs_hook=_unique) == plan["arms"]
            and str(plan["attempts"]) == params["attempts"] and str(plan["n_concurrent"]) == params["n_concurrent"]
            and (not codex or params["reasoning_effort"] == "high"))
    require(calibration["overall_trust_status"] in {"pass", "warn"}
            and calibration["suite_digest"] == params["study_suite_digest"])
    return row["owner_user"]


def _latest(spark, catalog, study):
    from pyspark.sql import functions as F

    latest = (spark.table(catalog + ".cap_evals.study_specs_v1").where(F.col("study_id") == study)
              .orderBy(F.col("revision_num").desc()).limit(2).collect())
    require(latest and (len(latest) == 1 or latest[0].revision_num != latest[1].revision_num))
    return latest[0]


def preflight_study(w, spark, catalog, environment, run_id, raw, suite, *, admitted_at=None):
    """Before the first control, verify the actual sealed study without relying on a calibration that does not exist yet."""
    from cap_harbor import study_receipts

    require(KIT_CATALOG.fullmatch(catalog) and ENV.fullmatch(environment) and ID.fullmatch(run_id)
            and SUITE.fullmatch(suite) and SUITE.fullmatch(suite)[1] == environment
            and isinstance(raw, str) and 0 < len(raw) <= 1024)
    binding = decode(raw)
    require(set(binding) == set(FIELDS) - {"study_run_kind"} and STUDY.fullmatch(binding["study_id"])
            and type(binding["study_revision"]) is int)
    row = _latest(spark, catalog, binding["study_id"])
    spec = study_receipts._pilot_spec(row, catalog + ".cap_evals.study_specs_v1")
    require(spec.get("protected_questions") and row["study_id"] == binding["study_id"]
            and row["status"] == "study_locked" and row["owner_user"] and row["study_locked_by"] == row["owner_user"]
            and row["revision_num"] == binding["study_revision"] and row["study_lock_digest"] == binding["study_lock_digest"]
            and row["value_card_digest"] == binding["value_card_digest"]
            and decode(row["claims_matrix_json"])["suite_name"] == suite
            and spec["sealed_suite_digest"] == binding["study_suite_digest"])
    plan = decode(row["arms_plan_json"])
    req = Request(catalog, environment, run_id, binding["study_id"], binding["study_revision"],
                  binding["study_lock_digest"], plan["arms"][0]["reader_pair"], preflight=True)
    profile = req.profile(w, admitted_at=admitted_at)
    require(profile["suite"] == suite and profile["model"] == plan["current_model"] and "grading" in profile)
    owner = row["owner_user"]
    req.require_consent(w, owner, profile)
    require(read(w, req.measurement_status, optional=True, limit=2048) is None)
    return req, profile, owner, spec["protected_questions"]


def verify_study(w, req, params, spark, *, admitted_at=None):
    from pyspark.sql import functions as F

    require(not req.preflight)
    profile = req.profile(w, admitted_at=admitted_at)
    require(profile["model"] == params["model"] and profile["suite"] == params["suite"])
    latest = _latest(spark, req.catalog, req.study)
    receipts = (spark.table(req.catalog + ".cap_evals.study_calibration_v1")
                .where((F.col("study_id") == req.study) & (F.col("study_lock_digest") == req.lock)
                       & (F.col("value_card_digest") == params["value_card_digest"]))
                .orderBy(F.col("recorded_at").desc()).limit(2).collect())
    require(receipts and (len(receipts) == 1 or receipts[0].recorded_at != receipts[1].recorded_at))
    owner = check_seal(req, params, latest, receipts[0])
    matrix = decode(latest["claims_matrix_json"])
    if "grading" in profile or matrix.get("measurement_mode") == "pilot":
        from cap_harbor import study_receipts

        require("grading" in profile and matrix.get("measurement_mode") == "pilot"
                and matrix.get("sealed_suite_digest") == params["study_suite_digest"]
                and study_receipts.protected_questions(matrix), "grader")
        if profile.get("controlled_query"):
            # The access Job independently checks first-readout eligibility at measurement.
            spec = study_receipts._pilot_spec(latest, req.catalog + ".cap_evals.study_specs_v1")
            require(spec["pilot_setups"]["current"]["harness"] == params.get("agent", "codex") == "codex", "model")
        receipt = receipts[0]
        require(receipt["overall_trust_status"] == "warn" and type(receipt["known_answer_job_run_id"]) is int
                and receipt["calibration_id"] == f"pilot-{receipt['known_answer_job_run_id']}"
                and receipt["known_answer_reference_pass"] == 1 and receipt["known_answer_nop_pass"] == 0
                and 0 <= receipt["known_answer_fp_upper_bound"] <= 0.25
                and all(receipt[k] is None for k in ("gate_cal_run_id", "aa_verdict", "known_good_verdict", "known_bad_verdict")),
                "grader")
        observed = req.checked(w, receipt["known_answer_job_run_id"], **reader_flags(profile))
        if observed:
            # Internal only. The registered profile is immutable.
            profile["verified_visibility"] = observed
    req.require_consent(w, owner, profile)
    return profile, owner
