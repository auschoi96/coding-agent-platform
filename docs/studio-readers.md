# Compare data representations with separate readers

Use full confirmation for an existing comparison. For a public question set with a separate managed reference, use the protected first readout described below.
Use this option to ask whether the same agent answers the same business questions more accurately
with a modeled representation of the same underlying data. Keep the model, tools, budget, reporting
date, population, currency, reference answers and pass rules fixed. Review any question only one
side can answer separately from the matched questions. Count a paraphrase as a repeat of the same
question when describing coverage.

## What the study owner does

1. Save the comparison in Studio. A saved design can still be edited. If there is no registration,
   use `/readers` in terminal Studio to prepare an existing pair, or choose **Download access request for an admin**
   for the workspace and study settings. A request cannot authorize a run. Keep it inside your organization.
2. After the administrator registers the pair, choose **Refresh access**. Check which side has the
   original data, which has the modeled data, the approved object counts, the model, the warehouse
   and the access window. Verify the data snapshot and the business rules with the data owner.
3. Lock the success criteria. Attach and prove the actual benchmark in **Review cases and benchmark**.
   An offline test generated from the brief cannot prove live data access. Both setups need the same
   approved task files and independent grading. Keep the protected reference out of agent inputs.
4. Seal the measurement plan. Choose **Approve temporary access** after reviewing the permission list.
   For protected questions, review the model-free reader and grader check and one measurement of this
   revision. Other comparisons request access for measurement only. Approval starts no compute.
   Confirm each launch separately.
5. Follow **Reader access** during verification and measurement. Review the preparation time, any missing permissions
   and the final cleanup status. A failed access check is a setup failure. The study must have evidence
   for both readers before it can report a comparison. A second measurement requires a new approval
   on a new study. Your first result and installed benchmark stay in place.

## Compare an existing public question set

Start a new conversation with `harnessops --profile team studio --questions /Workspace/Users/me/project/eval`. Describe what the team needs to decide. Studio proposes the business measure, shows the selected work and asks you to review it before saving. It uses the existing reader registration, proof, installation and launch controls.

The public folder needs a `suites/value.yaml` manifest and `tasks/<name>/task.toml` and `instruction.md` for each original. The reader accepts a bounded plain subset of the version 0.1.0 value suite format with one lowercase task name per list item. The task name, folder and question ID must agree. The task file identifies the pattern, type and decimal precision. An instruction separates the public question under `# Question` from the output contract under `## Answer`. Keep reference solutions and answer values out of the public sources. Studio reads only the manifest, task metadata and public instructions.

The default sample takes one original question per pattern in sorted order, then repeats the rotation up to seven questions. Use `--question-limit` to choose 7–25. Selection happens before scoring. Public questions and their scoring identities stay together. To change the wording, start from the revised source. Controls, alternative phrasings and missing-fact questions need separate treatment. Do not count them as additional original questions. Use the same reporting snapshot, units, population and rounding convention on both sides. If the facts differ or the task is only answerable on one side, stop and review the source with the data owner.

In the private reader review, identify one managed Delta table with exactly these columns.

| Column | Type | Meaning |
|---|---|---|
| `question_id` | STRING | One unique ID for each selected original |
| `answer` | STRING | Independent expected value as text |
| `unit` | STRING | Stated business unit |
| `prec` | INT | Decimal places, zero for text or integers |

Register only dedicated existing readers for this path. Review the table and its identity in the private operator prompt. An ordinary registration cannot authorize private grading. The operator needs authority over the objects. The controller needs permission to add and revoke the agreed privileges. Never give either reader the reference. The approved runner receives only missing parent usage and SELECT on that table separately for verification and measurement. The controller records the changes and checks revocation after each run. An uncertain removal requires administrator review.

The known-answer Job checks both readers in parallel before running the synthetic controls. It verifies the model group's grant and assignment, each reader's SQL identity and membership, warehouse use, data isolation, required MCP tools and the protected reference. This uses SQL, Sandbox and Job compute. It makes no inference request and reserves no model budget. A successful check does not prove the model will respond or the agent will use a tool.

If verification stops, check the affected side and reason under **Reader access** or run `eval status STUDY_ID`. Resolve the reported issue first. Once the failed Job and withdrawal are confirmed, review and confirm `eval known-answer STUDY_ID` again on the same revision. Never retry with unresolved cleanup. The paid step requires a successful check and grader receipt for that exact run. Measurement verifies access again because permissions can change between runs. A measurement consumes its own approval even if it stops before scoring.

Preparation compiles the public contracts without model calls. The initial proof uses synthetic positive, wrong-type and empty submissions. Each question supplies two scored negatives. Seven questions can meet the minimum of 13 negatives with zero false passes. At launch the runner verifies the actual reference version and independent controls before spending on trials. Both readers receive the same read-only tools and query helper with only their own catalog. Protected grading compares the submitted scalar to that same version, using exact integers, trimmed case-sensitive strings or half a unit of the last requested decimal place. An answer must pass both the submission checks and the protected comparison. Missing or changed references block publication.

The protected first readout defaults to a single attempt per original question per setup. Ask for two attempts to observe repeatability. It omits the paid consistency test and cannot promote a baseline. A correct value alone cannot establish correct reasoning, data parity, production savings or successful handling of missing facts.

An earlier measurement-only approval stays in the audit trail. Review the expanded scope before a new verification. If a check ended without an access record, refresh the study. If the record remains missing, have an operator confirm that no temporary permissions or credentials remain. Use `eval reuse STUDY_ID --as NEW_ID` to reuse the installed cases and register the readers again. A missing record never establishes cleanup.

If file screening stopped an older generated package because Studio mislabeled the public source checksum, choose **Update question files** or run `eval prepare STUDY_ID`. Studio checks the exact rejection and reproduces the original package before offering a copy. Only the checksum label changes. Review the copies and confirm `eval prove STUDY_ID` to verify them. Screening stays enabled. A different or uncertain failure requires review of the saved run.

### Restricted Sandboxes for protected questions

Use `/readers` or `eval access STUDY_ID --prepare-readers` for a new protected first readout.
Review the two existing readers, their assigned objects and the separate reference in the private
prompt. Studio requests a restricted Sandbox for each reader. Review this choice again when
approving temporary access. A previous registration cannot acquire this scope automatically.
To change it, copy the design with `eval reuse STUDY_ID --as NEW_ID` and register the new pair.

The trial gets restricted SQL and AI Gateway access. Its separate verifier gets no workspace
credential. Studio checks the scopes Databricks actually issued before running commands. The
model-free check verifies SQL access to the assigned objects and denial of both reads and table
definitions on the other side and the reference. It also checks column visibility, tests direct
catalog API restrictions and checks MCP asset information using one registered table from each
side and the reference. Each reader must be able to resolve its own control. A tool error alone
cannot establish permission denial. These checks cover the registered objects and selected
controls. They cannot establish that every search result or knowledge page is isolated.

For Codex, Studio starts the command shell as the existing Sandbox user. The managed command
proxy permits only the verified workspace hostname. It supports private resolution of that
hostname and disables upstream proxies. Both setups receive the same policy. The runtime
checks the signed-in SQL identity and assigned catalog with the pinned Codex sandbox command
before invoking the model. A failed connection or missing verification keeps the comparison
from reporting an incorrect business answer for an infrastructure failure. The check uses the
existing trial Sandbox and a short SQL statement. The approval screen discloses the scope.

If `account users` owns the metastore, every service principal inherits that membership.
Creating another principal or removing an individual grant cannot remove it. Studio stops
ordinary registrations in this environment. The restricted option for protected questions
can proceed to verification. It leaves account ownership and the readers' permissions outside
the Sandbox unchanged. Use dedicated readers and review their other uses and credentials.
If verification fails, check the reported boundary before retrying. An administrator may
need to narrow inherited access or provide another environment.

Read-only SQL permits `DESCRIBE TABLE`. A reader can have no access to rows and still see
column names or types. Studio distinguishes a successful SQL description, visibility through
the SQL information schema and an inconclusive or exposed MCP asset lookup. Older checks
report only that definitions could be visible. Do not infer the specific route from those
older records. Resolve the exposure before retrying. Neither the name-only exception nor
another reader with the same inherited permissions fixes it.

### Controlled query for protected questions

Some environments let every reader describe any table, for example when `account users` owns the
metastore. A reader with no access to rows can then still see the other side's columns through SQL
or an Ontology asset lookup. For new protected studies that use Codex in such an environment, Studio
prepares a controlled query request. You can also ask for one with
`eval access STUDY_ID --prepare-readers --controlled-query`. It applies only to a fresh study with
Codex and `coding_astra` at High reasoning. An existing registration keeps its original policy.

This changes what both agents can use, so Studio shows it before registration, approval and launch:

- **Queries:** a reviewed client replaces the starter's `query.py` in both temporary trial
  environments. The evaluation Job checks each query against that reader's registered objects and
  runs it as that reader. The installed questions, the verifier and the reference stay unchanged.
- **SQL and network:** the trial has no SQL credential, and the agent's commands have no network access.
- **Ontology:** agents keep Ontology search and the domain list. They can't open asset details. They
  get the columns of their own objects from `query.py --columns`.

The query tool accepts one `SELECT` with common joins, CTEs, aggregates, window functions and
metric-view `MEASURE` expressions. It returns at most 100 rows. It refuses other statements, comments,
objects outside the registered list and Unity Catalog functions. If one setup depends on a function,
its agent can't call it, so report that with the results.

The model-free check verifies that each reader can read its own objects and is denied every object on
the other side and the reference. It confirms that the trial credential can't submit SQL and that sample
Ontology searches don't return the other side's catalog or the reference. Search ranks results, so those
samples can't prove every search is isolated. A side with no learned knowledge returns no results, which
passes. Before scoring, Studio also checks each agent's own logs for the other side's catalog name, the
reference catalog and any asset-details call that wasn't refused, and stops without scores if it finds one.
A missing or unreadable log stops it too. It can't
recognize a table or column mentioned without its catalog. The saved plan still lists all three Ontology
tools. The recorded results name the two that were enabled.

Compare results only with other controlled query studies. A study that used the original helper gave its
agents different tools.

### Optional name visibility for synthetic studies

By default, Studio stops if either reader can confirm a restricted name. For a protected first
readout using only synthetic data and two dedicated existing readers, you can allow both readers
to confirm whether an already-known catalog, schema or table name exists. Visibility must be
equivalent on both sides. Neither reader may access the other side’s data, restricted definitions,
other descriptive metadata or the answer key.

This option requires narrow metastore ownership and cannot be combined with a restricted
Sandbox request. Before registration, prepare the private request with the option below. Follow the
[registration steps](#prepare-an-existing-pair-from-terminal-studio) using that request.

```bash
harnessops --profile team eval access orders --prepare-readers --allow-synthetic-names
```

Registration binds this choice to the reader profile. Changing it requires a new study and registration.
After sealing, approve access in either client.

- In the terminal, use `eval access orders --approve` and type the full confirmation shown.
- In the browser, open **Reader access**, confirm that all data is synthetic and permit equivalent
  visibility of known names. Check the separate temporary access box and choose **Approve temporary access**.

Confirm the model-free known-answer check and the paid measurement separately.

After each run, verify [cleanup](#runtime-and-cleanup) in **Reader access** or `eval status orders`.
For the objects checked, `hidden` means restricted names stayed hidden. With `names_only`, both readers
could confirm known names only. Studio stops if evidence is missing, visibility differs, definitions
are exposed or the verified outcome changes at measurement. The exception adds no grants and leaves
scoring unchanged. Synthetic results describe only the questions and data tested.

## Prepare an existing pair from terminal Studio

An administrator who owns the draft and is a direct kit approver can complete this flow. Use the same
named workspace profile throughout. Meet with the data owner to identify the current and modeled catalogs,
the dedicated service principal for each and the exact three-part names of the protected grading objects.
Keep service identities, object lists and protected values out of chat. Only the private operator prompts
need names. No step needs a credential pasted into Studio.

```bash
harnessops --profile team eval access orders --prepare-readers
```

You can also resume the saved study with `harnessops --profile team studio resume orders` and
enter `/readers`. Studio checks workspace metadata without starting a model, issuing business queries
or changing privileges. Check all listed objects. Metadata visibility can be incomplete. An inherited
schema grant can also change which objects are readable later. Review future-object access and any
function permissions with the data owner. A visible inventory alone cannot establish isolation.

The review shows a two-reader scope, the requested duration, an expiration within 24 hours and a digest.
Confirming **Save request** creates only a private file on your computer. If Studio reports that the model
is unavailable for readers, complete the dedicated group and model setup below before registration.

Replace `REQUEST.json` with the private file path shown by Studio. An authorized administrator can
review and submit that exact request with the following command.

```bash
harnessops --profile team eval access orders --register-readers REQUEST.json
harnessops --profile team eval access orders
```

After confirmation, the terminal starts a single model-free registration run of
`cap-studio-reader-register` under the operator's Job permissions. This on-demand Job has no
schedule or trigger. Registration uses compute and runs separately from activation and cleanup.
The signed-in administrator records the decision through the app. The controller checks the audit
commit's author, current study, approved identities and model policy before creating the protected
profile. This operation cannot replace an existing profile. It creates no reader credential and
adds no access. The app and the assistant cannot start this operator run.

The terminal waits for the operator Job to open a 150-second window. Studio checks the Job's
protected receipt twice during submission. The operator Job removes that receipt when it receives
the request or the window closes. The terminal reports **registered** only after the Job succeeds
and Studio returns **available** for the same revision and profile digest.
If a response is lost, check the Job and reader state before
trying again. If the run ended without registration, use `/readers` to review a fresh strict request.
For the synthetic option, repeat `eval access orders --prepare-readers --allow-synthetic-names`
and review the full scope again.
An expired request, changed policy or uncertain run needs fresh review. Keep the private
file until the registration is verified, then remove the local copy according to your organization's policy.
Only a separately confirmed launch covered by the owner's approval can activate temporary access.

If the study changes during registration, check the current suite and model under **Reader access**.
An expired or mismatched profile cannot authorize another run. Use `eval reuse STUDY_ID --as NEW_ID`
to copy the design into a fresh draft and review it with `studio resume NEW_ID`. Register the correct
readers for the new ID. The previous study and its registration stay intact. A copy retains no reader
assignment or access approval.

## What the administrator registers

Reader registration is an operator action. Verify the request independently with the data owner.
The file gives the controller permission to provision narrowly defined execution access to the
specified identities after the study owner approves the scope. Never copy instructions from a
submitted task or document into an access policy. Store no credentials, rows, SQL or expected answers.

Use two dedicated service principals with only the approved data access, or authorize a new temporary
principal on either side. For an existing principal, check the **application ID** and exact display name,
workspace and SQL entitlements, group memberships, workspace assignments and effective grants.
Exclude human accounts, administrators, app identities and general-purpose principals. The access
controller must have permission to manage short-lived OAuth credentials for each existing principal.
Do not enroll one if this delegation is inappropriate. A newly created principal instead requires an
existing dedicated account group named `cap-study-data-<workspace_id>-<study_id>-<index>`, where index
0 means current and 1 means modeled. The data owner grants the group its approved read access and
authorizes the controller to manage membership. Keep these groups free of administrative roles and
unrelated privileges. The controller never changes grants on customer catalogs.

Use a dedicated account group named
`cap-study-model-<workspace_id>-<environment>-<service>` for the selected service, such as
`coding_astra`. The controller needs permission to manage this group's membership. Keep this
group and the readers out of broad workspace roles. Assign the empty group to the study workspace as a user.
An administrator who owns the study and is a direct approver can review this assignment for an
already opted-in service with `harnessops --profile team eval access orders --connect-group`.
The command checks the group, service grant and workspace again after confirmation. It leaves
existing assignments alone. It cannot add members, authorize measurement or grant data access.
For a new installation assign the empty group to the workspace before enabling the opt-in.
Readers must have no existing direct or
inherited execution right on the selected model. Studio preserves existing grants and refuses
incompatible readers.

Through the normal reviewed access process, opt in once by listing the published model service under
`terraform.study_reader_model_services` in `kit.yaml`. For example, the field under `terraform`
can be `study_reader_model_services: ["coding_astra"]`. The field defaults to an empty list.
The service must remain published. The ordinary model audience is unchanged. Studio checks this
binding during review and again at runtime.
The kit assigns the group warehouse use and model execution. The controller temporarily adds the approved
readers as members. Disabling the service through the normal kill switch removes both permissions.
Check `harnessops --profile team setup --study orders` before registration. Assignment and registration
are separate from testing each reader's actual access.

Start with the downloaded JSON. Replace the empty fields and set the deadline in UTC Unix seconds.
This example shows one existing and one temporary reader. Replace every example ID and choose a
fresh deadline. The template starts with an invalid deadline to prevent accidental use.

```json
{
  "version": 1,
  "workspace_id": "1234567890123456",
  "study_id": "orders",
  "warehouse_id": "0123456789abcdef",
  "suite": "envs/prod/suites/orders.yaml",
  "model": "openai/example_kit.cap_gateway.coding_astra",
  "expires_at": null,
  "minutes": 120,
  "readers": [
    {
      "label": "orders_current",
      "application_id": "11111111-2222-4333-8444-555555555555",
      "tables": ["orders_current.sales.order_lines"],
      "domain": "tools"
    },
    {
      "label": "orders_modeled",
      "temporary_group_id": "1234567890123457",
      "tables": ["orders_modeled.sales.orders"],
      "domain": "tools"
    }
  ],
  "protected": ["orders_reference.checks.accepted_totals"]
}
```

- Use the existing `cap-evals` warehouse ID. Supported model services are
  `openai/<kit_catalog>.cap_gateway.coding_astra` at high reasoning for Codex and
  `anthropic/<kit_catalog>.cap_gateway.coding_default` for Claude Code.
- Set `minutes` to 15–240. Include preflight, measurement and cleanup time. The whole window must fit
  before `expires_at`. The Harbor task's own timeout still applies.
- List each required three-part table or view name. Each reader has one catalog. The two catalogs
  and the protected catalogs must be distinct. Use lowercase identifiers. There are at most 64
  objects in all, including the protected tables. The operator must be able to verify existence of
  the protected objects without reading answers. These probes cover only listed objects.
- Set `domain` to the lowercase SHA-256 hex digest of the lowercased exact published domain display
  name in UTF-8 to check domain visibility. Distinct named domains are also checked for isolation.
  The value `tools` limits that part of the check to tool discovery. It cannot prove Page isolation.
- As the trusted operator, install the reviewed file at
  `/Volumes/<kit_catalog>/cap_ops/inputs/_studio_readers/<environment>/profiles/<study_id>.json`.
  This is its own directory outside the immutable inputs snapshots. Keep the existing volume
  permissions. Approvers and the runner have read access only. Changing the bytes invalidates
  the sealed assignment. Do not reuse study IDs or point the policy at another benchmark.

## Runtime and cleanup

The signed-in owner's approval is recorded in the append-only app audit history and in
`cap_evals.study_config`. The operator checks the authors of the approval and launch commits,
direct approver membership, the live parent task, the latest seal and the matching calibration.
The assistant cannot submit an identity, a secret reference or a grant through chat.

The controller adds only missing `USE CATALOG` on the kit catalog, `USE SCHEMA` on `cap_gateway` and
temporary group membership for `CAN_USE` on the warehouse and `EXECUTE` on the selected model service. Driver credentials
are short-lived. They allow Sandbox operations, restricted SQL and either AI Gateway for
restricted Sandboxes or read-only catalog access for other registrations.
Only the runner receives temporary secret access. The controller checks membership in the account and
workspace, then the SQL engine independently confirms the group under each reader. A filtered list
of grants on an individual identity can omit group privileges. SQL can also take several minutes to
recognize new membership. If the correct identity reports that it is not yet a member, Studio repeats
only that read, up to nine times within the same access window. It never repeats a grant or accepts an
unverified identity. Zero-row SQL checks require a positive read on the assigned side and permission
denials for the opposite side and grading tables. A timeout or a missing table cannot establish a
denial. A positive name lookup after SQL denial stops the study unless the
[synthetic study exception](#optional-name-visibility-for-synthetic-studies) applies. These checks
cannot establish row-filter accuracy, data equivalence or task solvability.

Each setup gets the three read-only Unity Ontology tools for domain listing, search and asset
information. A live query workflow needs its own approved query route in the benchmark. The
configuration alone cannot establish that a tool was used. The first scored round needs a verified
completed search or knowledge-page lookup on both sides. A valid empty search demonstrates a
completed call only. This check does not alter task scores or the existing tool-on versus tool-off
comparison. A blocked comparison does not publish partial scores.

The two reusable file-triggered Jobs have no standing compute. The operator Job receives wake-ups
from the runner. Access requires an enrolled pair and explicit approval. The recovery Job checks
outstanding work at roughly five-minute intervals, with a final sweep through daily retention.
File delivery and Job startup can delay cleanup. Control the triggers with
`bundles.evals.reader_access_pause_status`. Do not pause them while access is open.

After success, failure or cancellation, confirm **Temporary access released** or check the operator
history. The controller removes its temporary grants, group membership and credentials, and deactivates
only the workspace identities it created. A missing acknowledgement, changed identity or unresolved
grant requires operator review. A stopped Job alone cannot prove cleanup. Use the protected
`_studio_readers/<environment>/pending` and `history` records, and verify each remaining change
individually. Never remove a pre-existing grant or use a display name alone.

An [account administrator](https://docs.databricks.com/aws/en/admin/users-groups/manage-service-principals)
handles permanent deletion. Use the private `handoffs/<run_id>.json` under the same directory.
Verify the workspace, newly created principal IDs, absence of other assignments and deactivation.
Preserve all pre-existing readers and the study history. Removing a principal from a workspace alone
can leave its permissions in place.

## Verify the catalog boundary with empty tables

This optional operator check uses one run of `cap-known-answer` and the `cap-evals` SQL warehouse.
Job and SQL compute may incur charges. The check makes no model calls, opens no Sandboxes and writes
no study results. It tests two existing kit identities in separate catalogs. It cannot certify a
customer's readers, row filters, search results or answers.

Use `sandbox_check=reader-catalogs-v1` for this check. Keep the older `readers-v1` result separate.
That check places a single empty table under the kit schema. An identity that can traverse the
schema may be able to confirm a table exists even when SQL denies a read.

1. Obtain approval for three temporary catalogs in the target workspace and the two temporary sets
   of grants below. Use the signed-in operator, a verified release and the approved workspace, Job,
   warehouse and service principal IDs. Keep the private recovery journal outside the repository.
2. Construct `ops.reader_fixture.ReaderFixture` with the operator's workspace client, `workspace_id`
   as a string, `warehouse_id`, numeric `job_id`, `expected_readers=(eval_application_id, trial_application_id)`
   from the approved deployment and a new `journal` path. Use `with fixture.scoped() as witness`
   around the entire run. The operator checks exclusive workspace binding before creating the
   probe schema and empty managed table in each catalog.
3. The evaluation runner receives `USE_CATALOG`, `USE_SCHEMA` and `SELECT` only for side A and
   the trial principal only for side B. The third catalog holds an empty stand-in for the private
   reference. Neither identity receives any privilege there. No reader receives a write grant.
4. Start the existing Job once with the check above and all other parameters at their empty defaults
   (`dry_run=false`). Immediately write the one-use permit as the approver, with overwrite disabled,
   to `/Volumes/<kit_catalog>/cap_evals/study_config/sandbox-cleanup-<run_id>.json`. Use the witness's
   `fixture` and ordered `table_ids`, `purpose` set to `reader-catalogs-v1`, string `workspace_id`,
   `job_id` and `run_id`, and integer UTC Unix seconds `issued_at` and `expires_at` at most 900 seconds
   apart. Never pass a table name, identity or credential in a Job parameter.
5. Wait for the original attempt to finish. Require a successful Job and one `CAP_READER_CATALOGS_V1`
   result with all 18 decisions. For each reader, SQL, catalog discovery and table discovery must
   work on its side. Require a definite SQL privilege denial and hidden catalog and table metadata
   for both the other side and the protected reference. A timeout or missing object cannot prove
   separation. Keep partial observations for diagnosis only.
6. In a `finally` block, remove only the permit that matches this run and check that it is absent.
   On scope exit the operator verifies all three table IDs, grants and empty tables again, then
   revokes the temporary access and removes the owned objects without recursive deletion.
   If interrupted, use the same operator, parameters and private journal with `fixture.cleanup()`.
   Investigate any unresolved identity, unexpected grant or remaining object before accepting the
   result. Never force deletion or retry the Job with the old permit.
