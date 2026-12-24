# Compare data representations with separate readers

Use this option to ask whether the same agent answers the same business questions more accurately
with a modeled representation of the same underlying data. Keep the model, tools, budget, reporting
date, population, currency, reference answers and pass rules fixed. Review any question only one
side can answer separately from the matched questions. Count a paraphrase as a repeat of the same
question when describing coverage.

## What the study owner does

1. Save the comparison in Studio. A saved design can still be edited. If there is no registration,
   choose **Download access request for an admin**. It contains the workspace and study settings.
   It cannot authorize a run. Keep it inside your organization.
2. After the administrator registers the pair, choose **Refresh access**. Check which side has the
   original data, which has the modeled data, the approved object counts, the model, the warehouse
   and the access window. Verify the data snapshot and the business rules with the data owner.
3. Lock the success criteria. Attach and prove the actual benchmark in **Review cases and benchmark**.
   An offline test generated from the brief cannot prove live data access. Both setups need the same
   approved task files and independent grading. Keep the protected reference out of agent inputs.
4. Seal the measurement plan. Choose **Approve temporary access** after reviewing the permission list.
   The decision covers one measurement of this revision. It does not start compute or grant access.
   Known-answer and consistency checks still use the standard controls. Confirm each launch separately.
5. Follow **Reader access** during measurement. Review the preparation time, any missing permissions
   and the final cleanup status. A failed access check is a setup failure. The study must have evidence
   for both readers before it can report a comparison. A second measurement requires a new approval
   on a new study. Your first result and installed benchmark stay in place.

## What the administrator registers

Reader registration is an operator action. Verify the request independently with the data owner.
The file gives the controller permission to provision narrowly defined execution access to the
specified identities after the study owner approves the measurement. Never copy instructions from a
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
group and the readers out of broad workspace roles. Readers must have no existing direct or
inherited execution right on the selected model. Studio preserves existing grants and refuses
incompatible readers.

Through the normal reviewed access process, opt in once by listing the published model service under
`terraform.study_reader_model_services` in `kit.yaml`. For example, the field under `terraform`
can be `study_reader_model_services: ["coding_astra"]`. The field defaults to an empty list.
The service must remain published. The ordinary model audience is unchanged. Studio checks this
binding during review and again at runtime.
The controller may temporarily add a reader to this group. It cannot create a direct grant to a
model service. Disabling the service through the normal kill switch also removes the group's access.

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

The controller adds only missing `CAN_USE` on the warehouse, `USE CATALOG` on the kit catalog,
`USE SCHEMA` on `cap_gateway` and membership for `EXECUTE` on the selected model service. Driver credentials
are short-lived and scoped to Sandbox operations, restricted SQL and read-only catalog access.
Only the runner receives temporary secret access. Reader setup checks run in parallel once for
the comparison. Zero-row SQL checks require a positive read on the assigned side and permission
denials for the opposite side and grading tables. A timeout or a missing table cannot establish a
denial. These checks cannot establish row-filter accuracy, data equivalence or task solvability.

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
