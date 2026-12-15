// Canonical, strictly read-only catalog of terminal / release / account-admin / metastore-admin / MDM
// admin recipes for the Kit Assistant (`get_admin_recipe_guide`).
//
// Invariants:
// - Pure static data + deterministic bounded keyword matching; zero network calls, zero file I/O, zero writes.
// - Every `doc_links` entry references a real repo doc path and an exact existing markdown heading
//   (verified by `tests/admin/shared/admin-recipes.test.ts`).
// - Zero placeholder secrets or fake tokens in `terminal_steps`.

export const ADMIN_RECIPE_TOPICS = [
  'how_change_sets_work',
  'add_governed_model',
  'change_backing_model',
  'change_rate_limits',
  'restrict_system_ai',
  'external_provider',
  'smart_defaults_and_spend_limits',
  'policy_tiers',
  'mlflow_tracing',
  'command_center_code_or_viewers',
  'client_version_pins',
  'remove_model_service',
] as const;

export type AdminRecipeTopic = (typeof ADMIN_RECIPE_TOPICS)[number];

export interface AdminRecipeDocLink {
  path: string;
  heading: string;
}

export interface AdminRecipe {
  topic: AdminRecipeTopic;
  title: string;
  summary: string;
  why_terminal_or_release: string;
  who_can_run: string;
  terminal_steps: string[];
  doc_links: AdminRecipeDocLink[];
  in_app_alternatives: string[];
  keywords: string[];
}

export const ADMIN_RECIPES: readonly AdminRecipe[] = [
  {
    topic: 'how_change_sets_work',
    title: 'How a change set works (Draft, Plan, Approve, Apply, Check)',
    summary:
      'Every kit change goes through five steps—Draft, Plan, Approve, Apply, and Check—so an approver reads the exact list of changes (the envelope) and its fingerprint before anything changes in the workspace.',
    why_terminal_or_release:
      'Change sets can be drafted from the app, the Assistant, or the upgrade notebook, then planned, approved as yourself, and applied directly on the Change sets page; only release upgrades require the bootstrap notebook to update the deploy job.',
    who_can_run:
      'You (direct member of the approvers group) for Approve; cap-ci service account for Plan, Apply, and Check',
    terminal_steps: [
      '1. Draft (Who: you, from Catalog, Benchmarks, Evals, the upgrade notebook, or the Assistant): you propose one or more changes to the kit, and the app writes your proposal as files in a draft change set. Next: open the draft and click Plan.',
      '2. Plan (Who: cap-ci service account): you click Plan, and cap-ci runs a dry run that changes nothing. It builds the list of changes (the envelope) and its fingerprint. Next: read the list of changes before you click Approve plan.',
      '3. Approve (Who: you, as yourself): you review the list of changes and click Approve plan. Approve authorizes ONLY that exact list of changes and its fingerprint; nobody else can sign for you (not the assistant, not an agent, and not another admin), and nothing changes in the workspace until Apply. Next: click Apply.',
      '4. Apply (Who: cap-ci service account): you click Apply, and cap-ci runs the approved list stage by stage (core, admin, terraform, telemetry, evals), stopping if anything outside your approved list appears. The page may blink when the app restarts at the admin stage. Next: wait for Apply to finish, then Check.',
      '5. Check (Who: cap-ci re-checks as it goes, and you can confirm): after each stage, cap-ci plans that stage again and records the result in the Job run. Next: nothing more to do. Open the Changes log for the record.',
    ],
    doc_links: [
      { path: 'docs/start-here.md', heading: 'Changing things later' },
      { path: 'docs/admin-playbook.md', heading: '6. Rolling out a change: staging, evals, production' },
    ],
    in_app_alternatives: [
      'Open `/change-sets` to read the collapsible "How a change set works" panel or open any change set to inspect its plain-language plan card, files, and "What happens next" guidance.',
      'Call `list_change_sets` or `get_change_set` to inspect a specific change set, its latest plan card, and its approvals.',
    ],
    keywords: [
      'change set',
      'change sets',
      'how a change set works',
      'what is a change set',
      'approve authorize',
      'what does approve',
      'envelope',
      'fingerprint',
      'draft plan approve apply check',
      'who does each step',
    ],
  },
  {
    topic: 'add_governed_model',
    title: 'Add a brand-new governed model service',
    summary:
      'Create a new environment-scoped org model service in bundles/core, grant access via kit.yaml extra_model_services, and publish it to harnesses.',
    why_terminal_or_release:
      'New model services are declared in release-managed bundle files (bundles/core/resources/model_services_<env>.yml) and require a cap-ci bundle deploy plus Terraform grants; they cannot be created from installed inputs alone.',
    who_can_run: 'workspace admin + cap-ci release',
    terminal_steps: [
      'Confirm the repository supports environment services: grep -q \'"extra_model_services"\' infra/terraform/workspace/kit.tf',
      'List available backing models: databricks api get /api/2.1/unity-catalog/model-services -p <profile> -o json (Claude Code requires anthropic/v1/messages; Codex requires codex/v1/responses).',
      'Add the service under targets.<env>.resources.model_services in bundles/core/resources/model_services_<env>.yml (matching parent, rate_limits, routing, and optional same-generation fallback) and ensure <env> target exists in all four bundles/*/databricks.yml.',
      'Note before creating: the new service is owned by cap-ci for good (gap 46). Deploy bundles/core via the release/upgrade flow (cap-ci), then verify live: databricks ai-gateway get-model-service model-services/<catalog>.cap_gateway.<name> -p <profile> -o json.',
      'Add <name> to terraform.extra_model_services and model_labels in config/<env>/kit.yaml, add <catalog>.cap_gateway.<name> to coding-agent-config.json (and for Codex, add <model>.json.tftpl under infra/terraform/workspace/modules/client-files/templates/codex-models/), then apply Terraform / change set and push a new MDM package if using MDM.',
    ],
    doc_links: [
      { path: 'docs/admin-playbook.md', heading: '3. Governing models' },
      { path: 'docs/admin-playbook.md', heading: '6. Rolling out a change: staging, evals, production' },
    ],
    in_app_alternatives: [
      'Once the service is deployed and listed in terraform.extra_model_services, use `propose_draft_set_harness_models` to add it to a harness model list, or `propose_draft_edit_inputs` to update `model_labels` in `kit.yaml`.',
      'To temporarily block an existing service without deleting it, use `propose_draft_kill_model_service`.',
    ],
    keywords: [
      'add model',
      'add a model',
      'new model',
      'governed model',
      'org service',
      'model service',
      'extra_model_services',
      'model_services',
    ],
  },
  {
    topic: 'change_backing_model',
    title: 'Change a model service backing model or fallbacks',
    summary:
      'Update routing destinations, fallback, or comment on an existing model service in bundles/core/resources/model_services*.yml.',
    why_terminal_or_release:
      'Model service routing and fallback destinations live in bundles/core/resources/model_services.yml (or model_services_<env>.yml), which are release-managed bundle files deployed by cap-ci.',
    who_can_run: 'workspace admin + cap-ci release',
    terminal_steps: [
      'Check the current service definition: databricks ai-gateway get-model-service model-services/<catalog>.cap_gateway.<name> -p <profile> -o json.',
      'Verify any fallback model is the same API generation (for Claude Code, prove adaptive thinking works against system.ai first).',
      'Warning: bundles/core/resources/model_services.yml is shared, so changing a service there reaches every environment on the next core deploy (to stage first, add a new service in model_services_<env>.yml instead). Update destinations and comment in the chosen file, and update model_labels in config/<env>/kit.yaml if the label names the model.',
      'Recommended side-by-side path: add a new service (see the add_governed_model recipe), measure it first, point the harness list at it with propose_draft_set_harness_models, then kill the old one with propose_draft_kill_model_service.',
      'If changing a Codex service backing model, ensure infra/terraform/workspace/modules/client-files/templates/codex-models/<model>.json.tftpl exists.',
      'Ship bundles/core through the release/upgrade flow (confirm the bundle plan updates in place with zero recreate lines, which would drop grants), then verify .config.routing via get-model-service.',
    ],
    doc_links: [
      { path: 'docs/admin-playbook.md', heading: '3. Governing models' },
      { path: 'docs/admin-playbook.md', heading: '6. Rolling out a change: staging, evals, production' },
    ],
    in_app_alternatives: [
      'Use `propose_draft_edit_inputs` to update `model_labels` in `kit.yaml`, or `propose_draft_set_harness_models` to switch which deployed services a harness shows.',
    ],
    keywords: [
      'backing model',
      'fallback',
      'routing',
      'destination',
      'change model',
      'swap model',
      'model_services.yml',
    ],
  },
  {
    topic: 'change_rate_limits',
    title: 'Change gateway rate limits on a model service',
    summary:
      'Adjust per-user rate limits via bundles.core.user_requests_per_minute in kit.yaml (and ship bundles/core), or customize per-group limits in model_services.yml.',
    why_terminal_or_release:
      'Applying rate limits to AI Gateway model services requires deploying bundles/core via the release/upgrade pipeline (and finer per-group or per-principal limits require editing bundles/core/resources/model_services.yml).',
    who_can_run: 'workspace admin + cap-ci release',
    terminal_steps: [
      'For the per-user limit, set bundles.core.user_requests_per_minute (as a quoted number) in config/<env>/kit.yaml; for per-group or per-principal limits, edit rate_limits in bundles/core/resources/model_services.yml.',
      "Verify the YAML value: yq '.bundles.core.user_requests_per_minute' config/<env>/kit.yaml.",
      'Ship bundles/core via the release/upgrade flow (cap-deploy / bundle handoff).',
      'Wait ~80-115 seconds for AI Gateway propagation, then read back: databricks ai-gateway get-model-service model-services/<catalog>.cap_gateway.coding_default -p <profile> -o json | jq \'[.config.rate_limits[]? | select(.key == "RATE_LIMIT_KEY_USER_DEFAULT") | .requests]\'.',
    ],
    doc_links: [
      { path: 'docs/admin-playbook.md', heading: '3. Governing models' },
      { path: 'docs/admin-playbook.md', heading: '6. Rolling out a change: staging, evals, production' },
    ],
    in_app_alternatives: [
      'For the per-user limit, draft a change set directly with `propose_draft_edit_inputs` setting `bundles.core.user_requests_per_minute` to a quoted string (creates `bundles.core` and the key in `kit.yaml` even when not present yet), then plan, approve, and apply it on `/change-sets` (`cap-deploy` runs `bundles/core` on apply). Use the terminal recipe for per-group or per-principal limits in `bundles/core/resources/model_services.yml`.',
    ],
    keywords: [
      'rate limit',
      'rate limits',
      'user_requests_per_minute',
      'requests per minute',
      'rpm',
      'throttle',
      'quota',
    ],
  },
  {
    topic: 'restrict_system_ai',
    title: 'Restrict direct calls to system.ai',
    summary:
      'Prevent developers from bypassing kit model services by locking down direct EXECUTE grants on system.ai (requires a Databricks Metastore Admin).',
    why_terminal_or_release:
      'Revoking or restricting grants on the shared system.ai catalog/schema is a metastore-level privilege outside the kit catalog and cannot be performed by workspace-scoped kit tools or cap-ci.',
    who_can_run: 'Metastore Admin',
    terminal_steps: [
      'Caveat: this has not been done or tested on system.ai; treat it as a plan to rehearse before applying broadly.',
      'Have a Metastore Admin follow Admin Playbook section 3 ("Governing models") to review and restrict direct EXECUTE privileges on system.ai.',
      'Warn before revoking: revoking broad system.ai EXECUTE also removes access to the Genie One MCP server unless it is explicitly re-granted.',
      'Optionally configure terraform.grant_policies in config/<env>/kit.yaml (ABAC GRANT policies, off by default) for kit-managed fine-grained policies.',
    ],
    doc_links: [
      { path: 'docs/admin-playbook.md', heading: '3. Governing models' },
      { path: 'infra/terraform/workspace/README.md', heading: 'ABAC GRANT policies (off by default)' },
    ],
    in_app_alternatives: [
      'Use `get_models_and_access` to inspect current kit model services and effective `EXECUTE` grants on `<catalog>.cap_gateway.*`.',
    ],
    keywords: [
      'system.ai',
      'restrict system.ai',
      'direct calls',
      'bypass',
      'metastore admin',
      'grant_policies',
      'gap 45',
    ],
  },
  {
    topic: 'external_provider',
    title: 'Add an external model provider (spike-first workflow)',
    summary:
      'Run a controlled staging spike against a single external-provider service before adding it to any production harness config.',
    why_terminal_or_release:
      'External model providers are untested in the kit (gap 66) and require a staging bundle/provider spike in terminal/release files rather than an in-app input change.',
    who_can_run: 'workspace admin + cap-ci release',
    terminal_steps: [
      'Do not write production config files for an external provider first; run a spike in staging against a single service.',
      'Inspect the ug model-source path and how the Claude Code picker builds entries (gap 66) in your staging checkout.',
      'Verify routing, authentication, and client picker behavior end-to-end on one staging test machine and document what worked, what failed, and any Databricks feature gaps.',
      'Once the spiked path is proven, follow the standard `add_governed_model` release recipe to promote it.',
    ],
    doc_links: [
      { path: 'docs/admin-playbook.md', heading: '9. What the kit cannot do yet' },
      { path: 'docs/admin-playbook.md', heading: '3. Governing models' },
    ],
    in_app_alternatives: [],
    keywords: [
      'external provider',
      'external model',
      'anthropic direct',
      'openai direct',
      'bedrock',
      'vertex',
      'gap 66',
      'spike',
    ],
  },
  {
    topic: 'smart_defaults_and_spend_limits',
    title: 'Configure smart defaults and Unity Gateway monthly spend limits',
    summary:
      'Create a monthly USD Unity Gateway budget via infra/terraform/account (Account Admin) and wire budget_id + tiers into coding-agent-config.json smart_defaults.',
    why_terminal_or_release:
      'Creating a Unity Gateway budget uses account-level resources in infra/terraform/account that require Databricks Account Admin privileges, and wiring smart_defaults updates coding-agent-config.json.',
    who_can_run: 'Databricks Account Admin (for budget) + workspace admin (for config)',
    terminal_steps: [
      'Review infra/terraform/account/README.md and prepare the monthly USD budget variables for an Account Admin to plan and apply.',
      'Have the Databricks Account Admin run Terraform in infra/terraform/account to create the Unity Gateway budget and note the resulting budget_id.',
      'Caveat: smart_defaults is untested in the kit. Add smart_defaults (budget_id and tiers with spending_percentage as a 0..1 fraction, recommended_agent, and recommended_model) to config/<env>/coding-agent-config.json.',
      'Ship the config change (via change set / Terraform), then verify with: databricks api get /api/ai-gateway/v2/coding-agent-configs -p <profile> -o json.',
    ],
    doc_links: [
      { path: 'infra/terraform/account/README.md', heading: 'Account layer: spend limits' },
      { path: 'infra/terraform/account/README.md', heading: 'Use (an account admin)' },
      { path: 'infra/terraform/account/README.md', heading: 'Wiring to the coding-agent config' },
    ],
    in_app_alternatives: [],
    keywords: [
      'smart defaults',
      'smart_defaults',
      'spend limit',
      'spend limits',
      'budget',
      'budget_id',
      'account admin',
      'infra/terraform/account',
    ],
  },
  {
    topic: 'policy_tiers',
    title: 'Tighten policy tiers (e.g. strict tier and MDM scoping)',
    summary:
      'Enable the strict policy tier in client.json (policy_tiers: ["standard", "strict"]) and scope 70-cap-strict.json via MDM or volume rollout.',
    why_terminal_or_release:
      'client.json is a release/Terraform-rendered client artifact (not editable via in-app kit.yaml edits), and per-machine tier scoping requires MDM package distribution.',
    who_can_run: 'workspace admin + MDM admin (for per-machine scoping)',
    terminal_steps: [
      'Inspect the strict tier drop-in at policies/claude/strict/managed-settings.d/70-cap-strict.json.',
      'In config/<env>/client.json, set "policy_tiers": ["standard", "strict"] (note: without MDM, every machine in the environment receives all listed tiers).',
      'Ship the change via Terraform / change set so Terraform publishes client.json and the strict drop-in to dbfs:/Volumes/<catalog>/cap_gateway/clients/.',
      'Verify on the volume: databricks fs cat dbfs:/Volumes/<catalog>/cap_gateway/clients/policies/claude/strict/managed-settings.d/70-cap-strict.json -p <profile>.',
      'If using MDM, build and scope a new MDM package containing 70-cap-strict.json to the target machines.',
    ],
    doc_links: [
      { path: 'docs/admin-playbook.md', heading: '5. The client fleet' },
      { path: 'infra/terraform/workspace/README.md', heading: 'Client files (`clients.tf`)' },
    ],
    in_app_alternatives: [],
    keywords: ['policy tier', 'policy tiers', 'strict tier', '70-cap-strict', 'policy_tiers', 'mdm', 'client.json'],
  },
  {
    topic: 'mlflow_tracing',
    title: 'Enable MLflow tracing of Claude Code sessions',
    summary:
      'Create the trace row-filter SQL function once, configure trace_row_filter_function / trace_readers / trace_writers in kit.yaml, and distribute tracing drop-ins.',
    why_terminal_or_release:
      'Requires a one-time admin SQL CREATE FUNCTION + GRANT EXECUTE to cap-ci (outside Terraform/app write scope) plus distributing policies/claude/tracing/ drop-ins and plugin fetch to developer machines.',
    who_can_run: 'workspace admin (SQL function + grant) + MDM admin',
    terminal_steps: [
      'Caveat: MLflow tracing captures prompts and responses in full. Confirm privacy and retention expectations first (Admin Playbook section 5): trace writers cannot read their own traces, and old traces are not auto-deleted.',
      'As workspace admin via SQL statements API, create the row-filter function once: CREATE FUNCTION <catalog>.cap_traces.cap_trace_hide_rows() RETURNS BOOLEAN RETURN FALSE; then run GRANT EXECUTE ON FUNCTION <catalog>.cap_traces.cap_trace_hide_rows TO `<cap-ci-application-id>`.',
      'In config/<env>/kit.yaml under terraform:, set trace_row_filter_function, trace_readers, and trace_writers (non-empty trace_writers fails Terraform plan if the function is missing).',
      'Apply Terraform / change set, then distribute policies/claude/tracing/ drop-ins (and fetch the tracing plugin per policies/claude/tracing/ README; without MDM, adding "tracing" to client.json policy_tiers deploys to all machines).',
    ],
    doc_links: [
      { path: 'infra/terraform/workspace/README.md', heading: 'Trace row filter (off by default)' },
      { path: 'docs/admin-playbook.md', heading: '5. The client fleet' },
    ],
    in_app_alternatives: [
      'After the SQL row-filter function exists and `cap-ci` holds `EXECUTE`, you can use `propose_draft_edit_inputs` to set `terraform.trace_row_filter_function`, `terraform.trace_readers`, and `terraform.trace_writers` in `kit.yaml`.',
    ],
    keywords: [
      'mlflow tracing',
      'tracing',
      'trace_row_filter_function',
      'trace_readers',
      'trace_writers',
      'cap_trace_hide_rows',
      'claude code sessions',
    ],
  },
  {
    topic: 'command_center_code_or_viewers',
    title: 'Add a Command Center page/query or update viewer groups',
    summary:
      'Update app permissions in bundles/admin/resources/app.yml (+ sql_warehouses.yml), or edit app code/queries under bundles/admin/app/ and redeploy.',
    why_terminal_or_release:
      'Command Center source code, queries, generated analytics types, and bundle resource permissions (app.yml, sql_warehouses.yml) live in git and ship via release/upgrade.',
    who_can_run: 'workspace admin + cap-ci release',
    terminal_steps: [
      'For viewer groups: update group_name in bundles/admin/resources/app.yml (or admin_user in kit.yaml), grant CAN_READ on KIT_FOLDER, and add CAN_USE on cap-evals in bundles/core/resources/sql_warehouses.yml (UI grants are overwritten at next core deploy).',
      'For new pages or queries: follow bundles/admin/README.md ("Changing it"), edit server/client files under bundles/admin/app/, and regenerate types with pnpm run typegen using your admin profile.',
      'Run all gates in bundles/admin/app: pnpm run typecheck && pnpm run lint && pnpm run lint:ast-grep && pnpm test && pnpm run format && pnpm run build.',
      'Ship bundles/admin (and bundles/core if sql_warehouses.yml changed) through the release/upgrade flow, then verify permissions: databricks apps get-permissions cap-admin -p <profile> -o json.',
    ],
    doc_links: [
      { path: 'bundles/admin/README.md', heading: 'What the viewing admin needs' },
      { path: 'bundles/admin/README.md', heading: 'Changing it' },
      { path: 'bundles/admin/README.md', heading: 'Install and deploy' },
    ],
    in_app_alternatives: ['To change `bundles.admin.admin_user` in `kit.yaml`, use `propose_draft_edit_inputs`.'],
    keywords: [
      'command center',
      'cap-admin',
      'viewer group',
      'app.yml',
      'sql_warehouses.yml',
      'add page',
      'add query',
      'typegen',
    ],
  },
  {
    topic: 'client_version_pins',
    title: 'Bump harness, Databricks CLI, or ug version pins',
    summary:
      'Update claude_code, codex, databricks_cli, or ug versions in config/<env>/client.json and matching kit.yaml eval pins, then ship bundles/evals and Terraform.',
    why_terminal_or_release:
      'client.json is a release/Terraform-published client artifact and must stay aligned with bundles.evals pins in kit.yaml and MDM packages.',
    who_can_run: 'workspace admin + cap-ci release (+ MDM admin if using MDM)',
    terminal_steps: [
      'Update the target versions in config/<env>/client.json (staging first) and keep claude_code_version / codex_version under bundles.evals in config/<env>/kit.yaml in step.',
      "Ensure pinned Claude Code, Codex, and Databricks CLI versions meet or exceed ug's minimum version requirement (static checks fail if older).",
      'If bumping Codex, rebuild or verify the Codex model catalog if required (see policies/codex/README.md), and leave kit-owned copies (config/dev, clients/Dockerfile, evals/harbor/harbor_job.py, docs/toolchain.md) untouched.',
      'Ship bundles/evals and Terraform (via release/upgrade or change set), verify dbfs:/Volumes/<catalog>/cap_gateway/clients/config/<env>/client.json matches, and build a new MDM package if using MDM.',
    ],
    doc_links: [
      { path: 'docs/admin-playbook.md', heading: '5. The client fleet' },
      { path: 'docs/admin-playbook.md', heading: '6. Rolling out a change: staging, evals, production' },
      { path: 'docs/toolchain.md', heading: 'Toolchain (pinned for development and CI)' },
    ],
    in_app_alternatives: [
      'Only if `bundles.evals.claude_code_version` or `bundles.evals.codex_version` is already in your `kit.yaml`, you can use `propose_draft_edit_inputs` to update it after `client.json` is updated; otherwise use the terminal recipe.',
    ],
    keywords: [
      'version pin',
      'version pins',
      'bump version',
      'claude_code',
      'codex',
      'ug version',
      'databricks cli',
      'client.json',
    ],
  },
  {
    topic: 'remove_model_service',
    title: 'Permanently remove a model service',
    summary:
      'Remove the model from harness configs and extra_model_services first, apply Terraform, then delete the service from model_services_<env>.yml and ship bundles/core.',
    why_terminal_or_release:
      'Deleting an org model service is irreversible and requires removing the resource from bundles/core/resources/model_services_<env>.yml and shipping bundles/core via cap-ci.',
    who_can_run: 'workspace admin + cap-ci release',
    terminal_steps: [
      "Proceed only after the admin's explicit yes. If you only want to stop traffic without deleting the service, use the kill switch instead (reversible after the change set is applied).",
      'Remove <catalog>.cap_gateway.<name> from coding-agent-config.json (every harness) and remove <name> from terraform.extra_model_services (and model_labels) in config/<env>/kit.yaml.',
      'Ship Terraform / change set first so clients and grants are cleaned up, and confirm config check prints no drift and volume drop-in/catalog diffs are clean.',
      'Delete the service block from bundles/core/resources/model_services_<env>.yml and ship bundles/core via the release/upgrade flow.',
      'Verify deletion: databricks ai-gateway get-model-service model-services/<catalog>.cap_gateway.<name> -p <profile> returns not found.',
    ],
    doc_links: [
      { path: 'docs/admin-playbook.md', heading: '3. Governing models' },
      { path: 'docs/admin-playbook.md', heading: '6. Rolling out a change: staging, evals, production' },
    ],
    in_app_alternatives: [
      'Use `propose_draft_kill_model_service` to cut grants after the change set is applied without deleting the service.',
      'Use `propose_draft_set_harness_models` to remove the service from a harness model list, and `propose_draft_edit_inputs` to remove it from `terraform.extra_model_services` in `kit.yaml`.',
    ],
    keywords: ['remove model', 'delete model', 'remove service', 'delete service', 'decommission', 'model_services'],
  },
];

const RECIPE_BY_TOPIC = new Map<AdminRecipeTopic, AdminRecipe>(ADMIN_RECIPES.map((r) => [r.topic, r]));

export function getAdminRecipe(topic: AdminRecipeTopic): AdminRecipe {
  const found = RECIPE_BY_TOPIC.get(topic);
  if (!found) {
    throw new Error(`Unknown admin recipe topic: ${String(topic)}`);
  }
  return found;
}

export function listAdminRecipeSummaries(): Array<{
  topic: AdminRecipeTopic;
  title: string;
  summary: string;
  who_can_run: string;
}> {
  return ADMIN_RECIPES.map((r) => ({
    topic: r.topic,
    title: r.title,
    summary: r.summary,
    who_can_run: r.who_can_run,
  }));
}

/**
 * Deterministic, bounded keyword search over the canonical admin recipe catalog.
 * Never executes anything and never echoes untrusted input.
 */
export function searchAdminRecipes(rawQuery: string, limit = 3): AdminRecipe[] {
  const normalized = rawQuery
    .toLowerCase()
    .slice(0, 200)
    .replace(/[^a-z0-9._\s-]/g, ' ')
    .trim();
  if (!normalized) return [];

  const tokens = Array.from(new Set(normalized.split(/\s+/).filter((t) => t.length >= 2))).slice(0, 12);
  if (tokens.length === 0) return [];

  const scored: Array<{ recipe: AdminRecipe; score: number }> = [];
  for (const recipe of ADMIN_RECIPES) {
    let score = 0;
    const topicNorm = recipe.topic.replace(/_/g, ' ');
    const titleNorm = recipe.title.toLowerCase();
    const summaryNorm = recipe.summary.toLowerCase();
    const stepsNorm = recipe.terminal_steps.join(' ').toLowerCase();

    for (const kw of recipe.keywords) {
      const kwLow = kw.toLowerCase();
      if (normalized.includes(kwLow)) {
        score += kwLow.includes(' ') ? 12 : 6;
      }
    }

    if (normalized.includes(topicNorm) || normalized.includes(recipe.topic)) {
      score += 15;
    }

    for (const tok of tokens) {
      if (recipe.keywords.some((kw) => kw.toLowerCase().includes(tok))) score += 4;
      if (titleNorm.includes(tok)) score += 3;
      if (summaryNorm.includes(tok)) score += 2;
      if (stepsNorm.includes(tok)) score += 1;
    }

    if (score > 0) {
      scored.push({ recipe, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(1, Math.min(limit, ADMIN_RECIPES.length))).map((s) => s.recipe);
}
