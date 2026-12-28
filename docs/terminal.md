# Studio and Evals from the terminal

Start with one question about work your team does today. For example, “Can our agent produce an accurate inventory report when a preliminary close and a revised close disagree?” Studio can propose cases, success criteria and independent checks. A single setup is enough for a first measurement.

The command runs on your machine. A Databricks App hosts the API, Studio conversations use the installed assistant, and workspace Jobs run Harbor. Install either the full kit or the API-only edition in your workspace. Both use the same release process, permissions and study records. You can switch clients at a saved checkpoint.

## First use

Use Python 3.10 or later and the [Databricks CLI](https://docs.databricks.com/aws/en/dev-tools/cli/install) 1.0 or later. Start from a trusted checkout or a verified unpacked release. Replace `team` with your named human OAuth profile. If you need a new profile, use `databricks auth login --profile team` and follow the sign-in instructions. A browser may be needed for OAuth consent. Use a shell without conflicting Databricks host or credential overrides.

```bash
uv tool install ./clients/harnessops
harnessops --profile team setup
harnessops --profile team doctor
```

Running `harnessops --profile team` alone also opens setup. The checks are read-only. They can wake the SQL warehouse. They never start a trial, call a model or grant access. The operator who can inspect permissions should also run setup. Use `setup --study STUDY_ID` to include the study's selected model and any registered reader pair.

Studio lists the dependencies it identified for each design under **What Harbor needs to run**. Setup checks the selected managed MCP services and their parent permissions for the trial identity. An inconclusive grant listing needs verification in the actual environment. Access through the operator account cannot establish trial access.

For a sealed first readout, the known-answer Job uses one temporary Sandbox to discover tools on explicitly selected managed MCP services. It does not invoke arbitrary tools. A comparison with a pinned SDK checks the package version in the exact candidate image and its absence from the control. These checks use compute and make no model calls. Restricted tool and reader comparisons keep their own narrower checks. A customer driver, services inherited from the workspace, access to underlying data and external dependencies can still require separate verification. A successful check cannot establish answer quality.

Select each full, three-part MCP service name once per setup. A study supports up to 32 distinct names. Review all exposed tools before enabling a service. An explicit service comparison grants the candidate the whole selected tool set unless a narrower selection is shown.

### Recover an interrupted environment check

Studio records temporary check Sandboxes under `/Volumes/<kit_catalog>/cap_evals/harbor_runs/_known_answer/_environment/<suite_digest>/<run_id>.json`. The next explicitly approved environment check for that suite verifies the old Job ended and matches both generated identifiers before attempting removal. There is no idle cleanup Job. A stopped Sandbox or an empty listing alone cannot establish deletion.

If cleanup remains unverified, an authorized operator must check the marker privately under the existing workspace controls. Verify the workspace, trial identity, original known-answer Job, task and terminal state. Compare the exact generated Sandbox ID and independent label with the original creation record. Use the operator's authorized audit view to verify removal of that same resource after creation and the absence of any later creation with the same ID. Require a fresh direct lookup to confirm it is gone. If either record is missing or ambiguous, leave the marker in place and escalate to the workspace owner. Only after confirming deletion, record the evidence privately, verify the marker bytes are unchanged and remove that one marker under the normal maintenance approval. Never delete by prefix or clear an entire directory. Review the setup again in Studio before proceeding.

| Check | What to review when blocked |
|---|---|
| User | Workspace sign-in, app and warehouse use, OAuth scopes, approval group, access to the study, conversation and staging areas |
| App | Its service principal can run each required Job under the expected identity. An authorization to use the app alone is insufficient for launch. |
| Evaluation runner | The assigned service principal can use the warehouse, read staged inputs and the evaluation package, publish results and calibration records, and read the trial credential inside the Job. Setup inspects privilege metadata only. |
| Trial identity | The isolated identity can use the selected model and warehouse and lacks privileged access to grading records. A real trial still checks the Sandbox, tools, source and domain. |
| Deployment identity | The deployment Job runs as the expected principal. Benchmark installation requires a direct human approver. |

An unverified check means the available metadata did not establish permission. Ask the named resource owner to confirm it. Keep the trial identity separate from the grader. Use the [installation guide](start-here.md) for a missing service or the [admin playbook](admin-playbook.md) to review an access change through the governed process.

## Design and save

```bash
harnessops --profile team studio --study-id inventory-pilot
harnessops --profile team studio --file inventory-brief.pdf
harnessops --profile team studio --suite inventory
harnessops --profile team studio resume inventory-pilot
```

Choose one starting command. Each new message can incur model charges. Studio shows what it will send. Use `/show`, `/case NAME`, `/edit pass C1 TEXT` or `/edit fail C1 TEXT` to inspect and revise the proposal. Use `/save` to review and save it. Use `/help` for the remaining commands. Opening a saved study performs no paid work. Attachments stay local until you review sending the extracted text. Shared text may appear in workspace traces. Keep answer keys and restricted data out of chat.

### Review the business outcome

Describe the work in your own words. For example, “Can our purchasing team use these orders to restock stores?” Studio proposes the decision, what counts as one work item, a measure of acceptable orders, the original cases that count, a critical condition to protect and the evidence still needed. Review those items alongside the individual checks. If you have an absolute acceptance target, state it directly. A target is optional.

New designs default to two attempts per case. A protected question set starts with one per setup. A saved plan or an explicit request can specify a different count. For a first readout, keep the original questions separate from controls, paraphrases and retries. Confirm that each primary case represents one work item before locking the criteria.

With complete graded attempts on the sealed cases, Studio reports the fraction that met every required check for each primary item, weighted equally across items. For a matched pair it also reports the percentage point difference and how many items improved, regressed or tied. Diagnostic cases remain subject to their checks. A target applies to the observed rate on the selected cases and cannot authorize rollout. A first measurement alone cannot establish improvement.

Recorded model cost per accepted attempt requires a known model cost, at least one acceptance and a run containing only the primary cases. Separate compute, corrections, adoption, revenue and changes in human effort require their own evidence. Missing or inconsistent case coverage leaves the business measure unreported. Older studies retain their original definitions.

For a saved draft with cases but no environment or setup, use `/setup` to review compatible workspace settings without a model call. Work that needs a custom runtime still needs a compatible environment. On a fresh copy, use `/review-source` to confirm that the source is authorized and redacted. Your first edit can also prompt for this review. It saves a separate revision and leaves the criteria editable. If you change copied cases or checks, review the new suite path before saving. Verify and install those changes separately.

To start from examples, use `eval sessions` for permitted workspace sessions and `eval examples` for registered examples. Direct trace selection requires transcript access, which is separate from access to reviewed sessions. Here are two alternative ways to register one example.

```bash
harnessops --profile team eval import-session --example-id close-report --label good --trace-id SESSION_ID
harnessops --profile team eval import-session --example-id close-export --label good --source-kind codex --file redacted.jsonl
harnessops --profile team eval import-status RUN_ID
harnessops --profile team studio --example-id close-report
```

Review each export and remove personal information first. Importing runs a model-free intake Job and retains a redacted example. A workspace session that changed after review needs a fresh selection.

## Prepare the benchmark

```bash
harnessops --profile team eval design inventory-pilot
harnessops --profile team eval lock inventory-pilot
harnessops --profile team eval prepare inventory-pilot
harnessops --profile team eval watch inventory-pilot
harnessops --profile team eval cases inventory-pilot
harnessops --profile team eval prove inventory-pilot
```

Locking preserves the success criteria. For an installed suite the client checks the installed proof and metric definitions. Each task needs a governed proof receipt for its exact files. Earlier trial scores alone cannot clear that check. For a new suite the preparation review covers the exact missing cases, draft and repair limits, expiry and possible charges. The CLI can authorize up to 25 cases at once. The default window is 55 minutes. You can choose a shorter window with `--minutes` or disable automatic repair with `--no-repair`.

After acceptance you can disconnect. The workspace app uses the current delegated authorization and records progress after each case. A restart or lost authorization can interrupt drafting. Reopen the study, check status and explicitly authorize the remaining work. The workspace retains saved files and receipts. It stores no reusable user credential for the batch. Closing a watch leaves submitted work running. Use `eval cancel STUDY_ID` to stop new dispatches during preparation or proof submission. Work already sent may still incur charges.

| Situation | Next step |
|---|---|
| A response was lost | Run `eval status STUDY_ID`. Check the recorded operation or run before considering another request. |
| A saved upload needs reconnecting | Review `eval recover STUDY_ID`, then select the exact `--upload CASE=STAGING_ID`. For an incomplete upload, use `eval prepare STUDY_ID --replace-unconfirmed CASE` only for a case marked replaceable. That single-case action allows one draft and up to one repair. It has no custom expiry and refuses `--minutes` and `--no-repair`. |
| A failed proof is eligible for correction | Read `eval cases STUDY_ID --case CASE`. Use `eval correct STUDY_ID --case CASE --edits edits.json`. The JSON object maps existing example file paths to replacement text. Corrections keep the original and leave the grader intact. Review `eval prove STUDY_ID --case CASE` for that new copy. |
| Checks are still running | Use `eval watch STUDY_ID`. Check the exact run IDs. A submitted Job can finish before a verified report arrives. |

If a verification batch stopped before submitting every case, verify the corrected case first. Review `eval prove STUDY_ID` again for the remaining packages from that batch. Cases outside the original selection get a separate review. Uncertain submissions stay blocked until the service can reconcile them.

If you have already prepared or proved cases, complete their installation on that revision before saving a different setup. This keeps the proof receipts attached to the files you reviewed. Use `eval cases STUDY_ID` to find unfinished work.

Choose a unique benchmark destination. Studio checks the installed default, shipped suite names and every remaining case name before charging for a draft. For example, `smoke` and `calibrated` belong to the kit. When a name conflicts, choose a fresh study ID or revise the destination before preparing cases.

For a new benchmark, use `eval install STUDY_ID` to review the verified packages. Run one `--step` at a time. The order is `draft`, `plan`, `approve`, `apply`. Check `--step status` between steps. Use the returned `--draft-run` number when needed. The dedicated install commands accept only the studied benchmark. They cannot approve arbitrary workspace changes. A batch supports up to 25 cases within the Job argument size limit. Long labels or additional metadata may require a smaller batch. The file preview shows content for up to 50 files. The CLI checks every manifest entry, including its hash, and the governed Jobs check the actual files.

If an installation was interrupted after drafting, check its status first. Studio can look up a saved proof by its original Job run ID after it leaves recent history. If the response was lost and Studio asks for an ID, find the original parent run under **Jobs & Pipelines → cap-benchmark-generate → Runs**. For example, use `eval install inventory-pilot --step status --proof-run ordinary-close=123456789` with the real case and run ID. Repeat the option for each missing receipt and carry it into the next installation step. Studio checks the original caller, package and proof. Supplying a run ID cannot approve an installation or start another proof.

## Choose a first readout or full confirmation

For an early look at an installed benchmark, keep all its questions and use one or two attempts
per case. Start a new draft to change the attempt count. The original result and its settings stay
intact. Here is one way to compare two setups on the same fixed questions.

```bash
harnessops --profile team eval reuse inventory-pilot --as inventory-first --attempts 2
harnessops --profile team eval design inventory-first
harnessops --profile team eval lock inventory-first
harnessops --profile team eval seal inventory-first --pilot
harnessops --profile team eval known-answer inventory-first
harnessops --profile team eval watch inventory-first
harnessops --profile team eval run inventory-first --preview
harnessops --profile team eval run inventory-first
harnessops --profile team eval watch inventory-first
harnessops --profile team eval results inventory-first
```

The browser offers **Lock first readout** for eligible plans. The grader still has to accept every
reference, reject negative controls, and satisfy the false-pass bound. Access and integrity checks
still apply. Review the paid measurement separately. A first readout skips the paid consistency run.
It describes these specific cases, gives limited evidence of repeatability and cannot promote a
baseline. Distinct readers require full confirmation unless using the protected question workflow. A spending reservation can differ from the
invoice. Job compute, Sandboxes, shared SQL and app usage may have separate charges.

For example, 14 cases with two attempts on two setups use 56 measurement trials. Full confirmation
on those same cases with five attempts runs 210 consistency trials before the 140 measurement trials.
The time and price of a trial vary with the work and model. Inspect failures and check more examples
before drawing conclusions about other work.

## Full confirmation

For a comparison of current and modeled data, run `eval access STUDY_ID` first. For a new comparison with public questions and a managed private key, see [protected scoring](studio-readers.md#compare-an-existing-public-question-set). That path seals a first readout and skips `calibrate`. If no pair is registered,
use `/readers` in terminal Studio or `eval access STUDY_ID --prepare-readers` for a private review.
The [operator registration guide](studio-readers.md#prepare-an-existing-pair-from-terminal-studio)
explains who may submit it through `--register-readers`. Keep identities and protected reference names
out of the conversation. Confirm the benchmark separately before approving temporary access.

For protected questions, the default request uses [restricted Sandboxes](studio-readers.md#restricted-sandboxes-for-protected-questions).
Review this scope before approving access. If an earlier registration needs different permissions,
use `eval reuse ORIGINAL --as NEW` and register the readers on the copy. The original stays intact.

For a protected first readout using only synthetic data and two dedicated existing readers, you can
request [equivalent visibility of known names](studio-readers.md#optional-name-visibility-for-synthetic-studies)
with `eval access STUDY_ID --prepare-readers --allow-synthetic-names`. The flag applies only during
preparation. Type the full attestation shown at each prompt. Chat and `/readers` cannot enable this option.
If the registration Job ended without registering the pair, repeat the same preparation command
with the flag to review a fresh request.

For protected questions, use `eval access STUDY_ID --approve` after sealing, then review
`eval known-answer STUDY_ID`. The same model-free Job checks the two readers and the private grader
and verifies cleanup before testing controls. Job, warehouse and Sandbox compute may be billed.
If access fails, use `eval status STUDY_ID` to review the affected side and cleanup. After correction,
confirm the check again only when Studio offers a retry. Keep the same cases. A paid measurement
needs its own confirmation after both access and controls pass.

To repeat an existing study with a new ID, use `eval reuse ORIGINAL --as NEW`, review the draft and lock its criteria. An exact, already installed benchmark can go straight to sealing. Prior launches and approvals stay with the original.

```bash
harnessops --profile team eval seal inventory-pilot
harnessops --profile team eval known-answer inventory-pilot
harnessops --profile team eval watch inventory-pilot
harnessops --profile team eval calibrate inventory-pilot --preview
harnessops --profile team eval calibrate inventory-pilot
harnessops --profile team eval watch inventory-pilot
harnessops --profile team eval run inventory-pilot
harnessops --profile team eval watch inventory-pilot
harnessops --profile team eval results inventory-pilot
harnessops --profile team eval results inventory-pilot --format json
```

Review each stage before proceeding. Sealing records the task checksums as a suite digest. A change to the task files, checks or scoring rules needs fresh verification. If a sealed study refers to older tests, reuse the setup under a new study ID and review the current benchmark. You can supply a reviewed setup with `--setup PLAN.json`. Use `--domain` with the exact published name when the comparison needs a specific Ontology domain. For a [data comparison](studio-readers.md), check `eval access STUDY_ID` and review temporary access with `--approve` after sealing. Access approval itself never starts the measurement.

Known-answer checks use compute. Consistency and measurement use models too. A small rehearsal may lack enough scored negative controls for calibration. With zero false passes the existing 95% upper bound needs at least 13 scored negatives to reach 25% or less. An excluded mutation contributes no score. A pricing gap requires an explicit acknowledgement. Keep the first verified result as the original reference. Review the actual metric denominators, task coverage, intervals and failure reasons before interpreting a difference.

### When a check takes longer than expected

Use `eval watch STUDY_ID` to follow the submitted Job. A round counts only after every setup
finishes and any retry of excluded attempts resolves. The Codex and Claude Code Harbor tasks
allow up to four hours for the full set of rounds. Individual trial limits, attempt counts and
separate reader expiry still apply. Rate limits can delay a round even if the warehouse is warm.
Closing the terminal stops the watch without cancelling the Job. Check the outcome before reviewing
another paid launch. A timeout without a verified result is missing evidence.

## Automation and coding agents

Use `--format json` for machine output and `--non-interactive` to stop at decisions. A review response authorizes nothing. A ready `eval results --format json` emits the same versioned aggregate export as the web app. Withheld and pending responses give the state and reason without scores. Exit codes are 0 for a completed command, 1 for an error, 2 for invalid arguments, 3 for an incomplete setup and 130 for interruption. Always check the returned state before using a measurement.

For optional Model Context Protocol support, install the extra from the verified source.

```bash
uv tool install --reinstall './clients/harnessops[mcp]'
harnessops --profile team mcp
```

Configure your coding assistant to run the second command as a standard input/output MCP server. It can list accessible studies, read status and inspect verified summaries. It has no tools for approving work or launching Jobs. Only connect a client authorized to see those summaries.

## Operator packaging

Use the existing workspace installation process. From a reviewed checkout the following command creates an API-only kit release.

```bash
python3 evals/harbor/build_wheel.py --write-release cap-kit-studio.zip --studio-only
```

The archive and its manifest have a distinct release anchor. It removes the web frontend from the package and retains the Databricks App service, infrastructure, identities, policy enforcement, telemetry and evaluation Jobs. The standard release continues to include the web frontend. Keep the selected variant on upgrades. Install only one variant for a given kit. A CLI install alone never changes a workspace. Use the normal verified release and upgrade process to return to a previously reviewed version.
