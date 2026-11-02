# Evidence: an ABAC GRANT policy gives and removes access to a model service (2026-11-02)

Gap 45 says the server limits models only through `EXECUTE`, which on `system.ai` is open to all account users by default. The documented
fix is ABAC `GRANT` policies keyed on governed tags ([Govern models and MCPs with GRANT policies](https://docs.databricks.com/aws/en/ai-gateway/govern-access-to-models-with-grant-policies)).
That fix targets `system.ai`, which the kit never changes. This file records a trial of the same mechanism on a throwaway model service in
the kit's own schema, `cap_gateway`, so the mechanism is known to work before anyone points it at `system.ai`.

## What was tried
Script run by the project owner (auto mode blocks governed-tag changes for the agent), third run at 05:41Z. Everything it created was removed by an exit trap.
1. Created a throwaway model service `zz_abac_trial` as the developer, with no grants. `cap-probe` called it: `404 NOT_FOUND` ("does not exist").
2. Created the governed tag `cap_trial_access` (value `approved`) and tagged the service with entity type `model-services`. `cap-probe`
   still got 404: a tag alone grants nothing.
3. Created a GRANT policy on schema `<catalog>.cap_gateway` through the policies API:
   - `policy_type POLICY_TYPE_GRANT`, `for_securable_type MODEL_SERVICE`, `grant.privileges ["EXECUTE"]`;
   - `to_principals` the application ID of `cap-probe`;
   - `when_condition has_tag_value('cap_trial_access', 'approved')`.
4. Polled `cap-probe` every 20 to 25 s. Then removed the tag and called again.

## Result
| Step | Time (UTC) | Observed |
|---|---|---|
| Policy created | 05:42:24 | |
| `cap-probe` calls | 05:42:29, 05:42:55, 05:43:20 | 404, 404, 404 |
| `cap-probe` call | 05:43:47 | **200** (83 s after the policy was created) |
| Tag removed | 05:43:47 | |
| `cap-probe` call | 05:43:53 | **404** (6 s later) |

- **Grant took effect between 56 and 83 s** after the policy was created (the poll interval hides the exact second). **Removing the tag took
  effect on the next call**, 6 s later. One run each, one principal, one service.
- **A new governed tag was not visible to the policy compiler at first.** Creating the policy 6 s after creating the tag failed with
  `Unknown tag policy key` (also seen once in the second run); a retry 16 s after the first attempt succeeded. A script that creates the tag
  and the policy together should retry.
- **The policy API needs no compute.** The docs show SQL on Databricks Runtime 18 LTS or above; the REST call (`databricks policies create-policy`) worked
  with no cluster. The Terraform resource is `databricks_policy_info`. In provider 1.140.0 `grant` is an attribute (`grant = { privileges = ["EXECUTE"] }`), not a block.
  `terraform plan` for the kit's `grant_policies` variable produced the same fields as the request that worked; it was **not applied**.
- **Principals** can be a service principal's application ID.

## The account's tag-policy limit
- The first run failed with "The maximum number of tag policies allowed is reached for the account". The list held 1121 tag policies; a create
  failed at 1121 and worked at 1120.
- The project owner said to delete one. A test-fixture-looking tag was deleted (a literal `colon:` in its name, no description, one value);
  its definition is saved outside the repo. **I could not check whether it was assigned anywhere**, so its assignments, if any, are gone.
- Consequence for the kit: an adopter account may be at its limit too. The `grant_policies` variable therefore never creates a tag; the
  adopter supplies an existing governed tag key and value.

## What this does not show
- **Nothing was tried on `system.ai`.** The kit does not change its grants. The policy's scope, the `account users` principal, the model, model
  provider service and MCP service types, and the removal of the default schema-level `EXECUTE` are all untested. Removing that grant affects
  every account user and every executable asset in the schema (docs warning).
- **Kill switch interaction is from the docs, not a test.** Effective privileges are "the union of direct grants and applicable GRANT policies"
  (`m2-kill-switch.md`), so a tag-keyed policy keeps a service callable after the kit's kill switch drops its direct grants. To kill a service that a policy covers,
  remove the tag too.
- **Who can create a policy.** The developer created it on a schema in the kit's catalog. The docs require `MANAGE` on the securable.
- **Propagation after the first minute, many principals, and policies on many services** were not measured.
- **AI Functions** need direct grants; policies do not cover Unity Catalog functions (docs).
