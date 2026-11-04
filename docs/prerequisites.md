# Prerequisites

What your account, workspace, network and machines need before `docs/quickstart.md`. Each row says whether every installation needs
it (**Required**), only some (**If …**), or only the optional eval layer (**Evals**). The evidence files under `docs/evidence/` show where
each one came up.

## Account and workspace
| Prerequisite | Scope | Why |
|---|---|---|
| A Unity Catalog workspace with serverless compute (SQL warehouse, Jobs) | Required | Everything the kit deploys is a UC object, a Job or a SQL alert; the T0 views, alerts and dashboards need a warehouse (`m1-probes-t0.md`). |
| A catalog for the kit's `cap_*` schemas, with managed storage | Required | The kit creates its schemas there. MLflow's UC trace locations work on Databricks default storage (`m1-preflight.md`). |
| Unity Gateway coding-agent previews on: `unity_gateway_managed_config`, `ai_gateway_ga_ws`, `unity_ai_gateway_service_policies`, `governed_vibe_coding`, `agent_monitoring`; `genie_uc_skills` for UC skills | Required (the exact subset is not yet confirmed) | The coding-agent config, model services and service policies (`m0-dais-demo-state.md`, `m1-preflight.md`). |
| Claude models in `system.ai` in your region (Sonnet 5.5, Haiku 5.5; Sonnet 5 and Haiku 4.5 as fallbacks) and an OpenAI model for Codex | Required | Backing models of the org services `coding_default`, `coding_fast` and `coding_codex` (`m1-core-bundle.md`). |
| Lakebase (Autoscaling) | Required, if Terraform state stays in Lakebase | `bundles/core` creates the project `cap-tfstate` that holds `infra/terraform/workspace`'s state (`m1-terraform-workspace.md`). |
| Customer storage (an external location) for the UC skills schemas | If you use UC skills | Skill files fail on Databricks default storage with a 501 (gap 41, `m3-codex-skills.md`). |

## People and their rights
| Prerequisite | Scope | Why |
|---|---|---|
| A workspace admin for the bootstrap | Required | Creates the kit's service principals, makes `cap-ci` a workspace admin and the kit catalog's owner (quickstart step 1). |
| A metastore admin grants `cap-ci` `SELECT` on `system.ai_gateway` and `system.billing` | Required | The T0 views run with their owner's rights, and a metastore normally restricts `system` (`m1-probes-t0.md`). |
| Readers listed explicitly (Terraform `obs_readers`, `eval_readers`) | Required | Owning the catalog doesn't give read access to objects other principals own: dashboard viewers and alert owners need `SELECT` (`m1-probes-t0.md`). |
| A metastore admin removes `account users`' default `EXECUTE` on `system.ai` and grants `EXECUTE` on each backing model to the services' owner (`cap-ci`) | If model use must be limited to the org services | All account users have `EXECUTE` on `system.ai` by default; the client-side model list doesn't stop direct calls (`docs/admin-playbook.md` section 3, `m2-spend-and-model-policy.md`). |
| An account admin creates the built-in Unity Gateway usage dashboard and enables the "Enhanced Unity Gateway" preview | If you want the managed dashboard or the unified trace table | Neither has an API or Terraform resource (`m5-observability-review.md`). |
| A metastore admin sets up the unified trace table (Govern > Traces), grants read, and adds a row filter and a retention policy | If you turn on client tracing | The table holds prompts and responses and grows without a retention policy. |
| An account admin, for SP federation (CI OIDC instead of stored secrets), account groups and budgets | If you want those | `infra/terraform/account` (budgets) is plan-and-validate only in the kit's own tests. |

## Identities and secrets
The admin creates these before the first deploy (quickstart step 1); Terraform then manages their entitlements and access.

| Prerequisite | Scope | Why |
|---|---|---|
| SP `cap-ci`: workspace admin, owner of the kit catalog, `SELECT` on `system.ai_gateway` and `system.billing` | Required | Deploys every bundle and Terraform, so it owns the schemas, the model services and the state project. A model service's owner can never be changed and the service runs with its owner's rights (gap 46): create `cap-ci` as an identity your account policy won't delete. |
| SP `cap-probe` | Required | Calls the gateway like a developer for the scheduled probes and policy checks (consumer entitlement and `EXECUTE` from Terraform). |
| SP `cap-eval` | Evals | Runs the Harbor eval Jobs. Terraform gives it workspace and SQL access (MLflow's UC trace path uses the Warehouses API) and its grants. |
| SP `cap-image-publisher` | Evals, with custom task images | Pushes `-sandbox` images to Artifact Registry (`m1-harbor-on-databricks.md`). |
| OAuth secrets for `cap-ci` and `cap-probe` in your CI's secret store, rotated before they expire | Required, unless you use federation | CI and probes. UC secrets can't bootstrap an external runner (gap 25). |
| The account ID | Required | Names the SP rule sets (Terraform `account_id`); a workspace admin can read it from the account console or `system.access.audit`. |

## CI
| Prerequisite | Scope | Why |
|---|---|---|
| A runner that can reach the workspace | If your workspace has an IP access list or Private Link | Hosted runners are then blocked (gap 28, `m0-runner-reachability.md`). |
| Docker on the runner, plus `jq` and `curl` | Required | The Terraform actions are container actions; the probes build `clients/Dockerfile` (`m1-probes-t0.md`). |
| Outbound access from the runner to npm, PyPI, nodejs.org, GitHub and raw.githubusercontent.com, or mirrors (`NPM_REGISTRY`, `UV_DEFAULT_INDEX`) | If your network restricts egress | The client image build and `ug`'s bootstrap fetch packages. |
| A runner that can pull the public task images and reach the workspace's Artifact Registry | Evals, with custom task images | `.github/workflows/sandbox-images.yml`. |

## Admin workstation
| Prerequisite | Scope | Why |
|---|---|---|
| Databricks CLI 1.23 or later, Terraform 1.17.x | Required | Bundle resources `model_services`, `mcp_services` and `postgres_*` need CLI 1.23 (`docs/toolchain.md`). |
| Docker | If you run the client container tests | `clients/`. |

## Developers' machines
| Prerequisite | Scope | Why |
|---|---|---|
| Device management or config management that installs the managed settings (`/etc/claude-code/managed-settings.d/` on Linux, a profile on macOS; Codex's managed files) | Required | The managed files are what enforce the policy tiers on a bare `claude` or `codex` (`m1-client-e2e.md`). |
| Claude Code, Codex and the Databricks CLI pre-installed at the pinned versions | Required | `ug configure` otherwise installs the latest, and installs the Databricks CLI with `sudo` (`m1-client-e2e.md`, `docs/toolchain.md`). |
| PyPI and GitHub reachable for `ug`'s install, or a mirror | If your network restricts egress | `ug` installs from its git tag (`UG_INSTALL_SPEC`). |
| `~/.local/bin` on `PATH` | Required | The managed `apiKeyHelper` runs `ug auth-token`; without it every call fails with `ug: not found` (`m1-probes-t0.md`). |
| Per-user OAuth (`ug login`) for people; an SP and a bearer (`DATABRICKS_BEARER`) for headless use | Required | The CLI's `auth token` is U2M only. |

## Eval layer
| Prerequisite | Scope | Why |
|---|---|---|
| A region with Databricks Sandboxes | Evals | Each Harbor trial runs in its own sandbox (`m1-harbor-on-databricks.md`). |
| Artifact Registry and Databricks Container Services enabled | Evals, with custom task images | Custom sandbox images failed with "not enabled in this region" until both were on (`m1-harbor-on-databricks.md`). |
| Serverless Jobs that can install from PyPI (`harbor` from its git commit, `litellm`, `ruff`, `bandit`, `detect-secrets`, `databricks-agents`, `mlflow`) | Evals (a proxy or mirror if PyPI is restricted) | The eval Jobs' environments (`m6-quality.md`, `m6-integrity.md`). |
| MLflow Review Queues (`/api/2.0/managed-evals`, the Reviews page) | Evals | The `review` task's queue `integrity-review`; the MLflow API is experimental (`m6-integrity.md`). |
| Reviewers (`integrity_reviewers`) also listed in Terraform `eval_readers` | Evals | They need `USE_CATALOG` and `USE_SCHEMA` on `cap_evals`; without the dataset grant the Reviews page shows PERMISSION_DENIED (gap 53). |
| Budget for the nightly canary | Evals | Both product eval Jobs run nightly with 5 attempts per task: about $1.60 a night at list price on the default suites (2026-11-03, a lower bound), plus about an hour of serverless compute per Job (`m6-nightly-canary.md`). |
| For tasks from your own pull requests: images with a base copy `/opt/cap-base` and its manifest `/opt/cap-base.sha256` | Evals, with from-pr tasks | The verifier's integrity check and quality export need them; they double the repository's size in the image (`docs/customer-tasks.md`). |

## Not yet confirmed
- Which of the previews each layer actually needs.
- The maximum lifetime of an SP OAuth secret, and whether federation is the realistic default.
- The bootstrap order in `docs/quickstart.md` in a fresh workspace (the first clean-room install will check it).
