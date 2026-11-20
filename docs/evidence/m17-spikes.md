# M17 Phase 0: can the install run from the workspace with no stored secret? (2026-11-20)

M17 (`docs/plan.md`) moves the install off the admin's laptop. A bootstrap notebook runs as the workspace admin, and a deploy Job runs
the bundles and Terraform as `cap-ci` on serverless. This file records the spikes behind that design, and the first change it led to:
`ci_client_secret` is now an ephemeral Terraform variable.

## S-A, the deploy Job (dev half, plan only)
**What ran.** A one-time serverless Job as `cap-ci` (run `449098836569409`) did these steps:
- downloaded the CLI and Terraform at their pinned versions;
- authenticated both with the Job's own runtime token from the SDK (`w.config.authenticate()`), passed through the subprocess
  environment;
- ran `bundle plan` for `bundles/core` and `terraform plan` for `infra/terraform/workspace` against the real state;
- waited 65 minutes and checked the token again.

Nothing was deployed or applied. For the plan only, the `restful` provider authenticated with the runtime token, as an ephemeral
bearer-token variable, instead of `cap-ci`'s client secret.

| Check | Result |
|---|---|
| Identity | `cap-ci`, user name = its application ID |
| Downloads | CLI 1.26.0 (17.5 MB, 0.3 s) and Terraform 1.17.1 (38.2 MB, 0.2 s), both matching their published SHA-256 |
| `bundle plan -t dev` (core) | 0 to add, 0 to change, 0 to delete (1.6 s). The bundles use the direct engine: cap-ci's `.bundle/cap-core/dev/state` holds `metadata.json`, `deployment.json` and `resources.json`, and no `terraform.tfstate` |
| Lakebase state credential | minted as `cap-ci`; a JWT that expires after 3,599 s |
| `terraform init -lockfile=readonly` | both providers from the registry, checked against the lock file (3.3 s) |
| `terraform plan -detailed-exitcode` | exit 0, "No changes" (7.6 s), with `restful` on the runtime token |
| Credentials in the saved plan | neither the token nor the Lakebase password appears in any member of the saved plan, in `.terraform/terraform.tfstate` or in `terraform show -json` |
| Runtime token lifetime | not a JWT; in this one run it still worked after 65 minutes, and the SDK returned the same token |

Every step before the wait took 19 seconds. Only plans were timed, not applies (clean room 3's Terraform apply took about 7 minutes).
The plans take seconds; what's left of an install's time is the applies and the waits for previews and grants.

A Manager of a service principal can't name it as a Job's `run_as`; that needs `roles/servicePrincipal.user`. The spike was
submitted as `cap-ci` itself.

## The change in this PR: `ci_client_secret` is ephemeral
`infra/terraform/workspace/variables.tf` marks `ci_client_secret` `ephemeral = true` (Terraform 1.10 and later; the kit pins 1.17.1).
Terraform then never writes it to a saved plan or to state. Clean room 3 found the earlier behaviour: the saved plans in `$HOME`
held `cap-ci`'s secret unencrypted (a saved plan is a zip anyone can `unzip`), mode 644. Applying a saved plan now needs the variable set again;
`docs/quickstart.md` step 4 runs plan and apply in the same shell with `TF_VAR_ci_client_secret` exported. Terraform 1.17.1
refuses a saved-plan apply without the value ("Ephemeral variable must be set for apply", `internal/backend/local/backend_apply.go`
at tag `v1.17.1`) and takes it from `TF_VAR_`.

CI sets the variable for the whole workflow (top-level `env` in `terraform-workspace.yml`). dflook's apply
(`dflook/terraform-github-actions@dd5fb128`, v3.1.2, `image/entrypoints/apply.sh`) plans, compares the plan text with the approved
one, and applies that plan in the same container step, so the value is there for both. Marking the variable ephemeral doesn't change
the plan text.

**Proof, on dev, as `cap-ci`, from this branch:**
- `terraform plan -detailed-exitcode -out` exits 0 with "No changes";
- `terraform show -json` of the saved plan lists 29 variables, and `ci_client_secret` isn't one of them.

The spike above showed the same for an ephemeral token variable, member by member.

## Other findings
- **Pre-flight check 2, preview titles.** `databricks workspace-settings-v2 list-workspace-settings-metadata` gives every preview
  key's display title, so the checks can print what the Previews page shows:

  | Key | Previews page title |
  |---|---|
  | `ai_gateway_ga_ws` | Unity AI Gateway |
  | `unity_gateway_managed_config` | Unity Gateway Managed Configuration |
  | `unity_ai_gateway_service_policies` | Unity Gateway Service Policies |
  | `genie_uc_skills` | Unity Gateway skills in Genie |
  | `agent_monitoring` | Production Monitoring for MLflow |
  | `governed_vibe_coding` | Governed agentic app-building |

- **Catalog dropdowns.** In the dev workspace, a catalog dropdown in the bootstrap prototype (scratch, not in the repo yet) failed with
  `TooManyDefaultChoices` (more than 1,024 catalogs, the limit). The prototype now offers only the catalogs the admin owns, and
  the real bootstrap (M17 PR-4) will do the same.
- **Reading an imported release.** The same prototype read an imported release from serverless through the Workspace export API, one
  file at a time, and every file matched its SHA-256 in the release's MANIFEST.
