import { STUDIO_MCP_SERVER, STUDIO_MCP_TOOLS, defaultStudioEnvironment, studioArmPinError } from './studio-arm-pins';
import type { StudioExecution, StudioInventory, StudyScope } from './studio-readiness';
import type { StudyArmDraft, StudyArmsPlan } from './study-types';
import { MAX_EVAL_ATTEMPTS } from './action-types';

// Pin only a unique, published and offered service. Never rewrite an existing
// plan, infer a destination from its name or change the Job for legacy studies.
export function codexDefaults(published?: StudioInventory['published']) {
  const codex = published?.agents.filter(({ harness }) => harness === 'codex');
  const service = codex?.length === 1 && codex[0].model;
  if (!service || published?.models?.filter((m) => m.service === service && m.harness === 'codex').length !== 1) return;
  return {
    current_model: 'openai/' + service,
    ...(service.endsWith('.cap_gateway.coding_astra') && { reasoning_effort: 'high' as const }),
  };
}

export function ontologyRequested(
  study: Pick<StudyScope, 'purpose_brief'> & Partial<Pick<StudyScope, 'claims_matrix'>>
) {
  const intent = study.purpose_brief?.execution;
  if (intent?.kind !== 'tool') return false;
  return (
    /^(?:unity[ ._-])?ontology(?: mcp(?: tools)?)?$/i.test(intent.target ?? '') ||
    (intent.target?.toLowerCase() === STUDIO_MCP_SERVER &&
      (!!study.claims_matrix?.rows.some((row) => row.lookup) ||
        /\b(?:unity ontology|ontology_(?:search|list_domains|get_asset_info))\b/i.test(
          study.purpose_brief?.summary ?? ''
        )))
  );
}

function requestedPackage(target?: string) {
  const match = target?.trim().match(/^([a-z0-9]+(?:[ _.-]+[a-z0-9]+)*?)(?: v?(\d+(?:\.\d+){1,3}))?$/i);
  if (!match) return null;
  return { name: match[1].toLowerCase().replace(/[ ._-]+/g, '-'), version: match[2] };
}

// One public brief goes to both setups. Never put a registry path, build
// identifier, arbitrary user text or a guessed import name into that brief.
export function optionalBuildPackage(study: StudyScope): string | undefined {
  const intent = study.purpose_brief?.execution;
  if (
    intent?.kind !== 'sdk' ||
    intent.verification !== 'offline' ||
    !intent.target ||
    !study.value_card?.claims.some((c) => c.pre_registered_claim !== 'baseline') ||
    !defaultStudioEnvironment(study.environment) ||
    ('subject' in study && study.subject.byo_runtime)
  )
    return;
  return requestedPackage(intent.target)?.name;
}

// Only the kit's published base-image convention can supply a native SDK.
// Names help select a candidate. The runner checks the actual distribution
// inside both sandboxes before handing the task to either agent.
function matchesImage(leaf: string, pkg: string) {
  return [pkg, pkg + '-base', 'local-' + pkg, 'local-' + pkg + '-base'].includes(leaf);
}

export function requestedSkill(target: string | undefined, path: string | undefined) {
  const parsed = /^skills\/([a-z0-9][a-z0-9-]{0,62})\/(v[1-9][0-9]{0,2})$/.exec(path ?? '');
  if (!parsed || !target) return false;
  const name = target.trim().toLowerCase().replace(/ +/g, '-');
  return name === parsed[1] || name === parsed[1] + '-' + parsed[2];
}

export function nativeSetupError(study: StudyScope, plan: StudyArmsPlan) {
  const intent = study.purpose_brief?.execution;
  const invalid = studioArmPinError(plan);
  if (invalid) return invalid;
  const candidate = plan.arms[0];
  if (!candidate || (!candidate.runtime_image && !candidate.mcp_tools)) return null;
  if (!defaultStudioEnvironment(study.environment) || ('subject' in study && study.subject.byo_runtime))
    return 'Use the standard task environment for this comparison. A custom workflow needs its own setup.';
  if (candidate.reader_pair)
    return intent?.kind === 'data' && intent.verification === 'live_workspace'
      ? null
      : 'Separate readers require a live data comparison.';
  if (candidate.mcp_tools) return ontologyRequested(study) ? null : 'The requested tool must match Unity Ontology.';
  const spec = requestedPackage(intent?.target);
  const [pkg, version] = candidate.sdk_package?.split('==') ?? [];
  const leaf = candidate.runtime_image?.split('@')[0].split('.')[2] ?? '';
  if (
    intent?.kind !== 'sdk' ||
    !spec ||
    pkg !== spec.name ||
    !matchesImage(leaf, pkg) ||
    (spec.version && spec.version !== version)
  )
    return 'The requested SDK, version and registry image must match.';
  return null;
}

// Stateless, deterministic resolution. A partial search or two possible
// versions must never silently choose what runs. The returned plan is a
// suggestion until reviewed and bound to the current study revision.
export function suggestInstalledSetup(study: StudyScope, inventory: StudioInventory): StudyArmsPlan | undefined {
  const intent = study.purpose_brief?.execution;
  const attempts = study.value_card?.planned_attempts;
  if (
    !intent ||
    !intent.target ||
    study.arms_plan ||
    !attempts ||
    attempts > MAX_EVAL_ATTEMPTS ||
    !study.value_card?.claims.some((c) => c.pre_registered_claim !== 'baseline') ||
    !defaultStudioEnvironment(study.environment) ||
    ('subject' in study && study.subject.byo_runtime) ||
    !inventory.published.agents.some((a) => a.harness === intent.harness)
  )
    return;
  const candidate = installedCandidate(study, intent, inventory);
  if (!candidate) return;
  const plan: StudyArmsPlan = {
    job_key: intent.harness === 'codex' ? 'cap_harbor_codex' : 'cap_harbor_regression',
    ...(intent.harness === 'codex' && codexDefaults(inventory.published)),
    attempts,
    n_concurrent: 2,
    shipped_components: 'none',
    arms: [candidate],
  };
  return nativeSetupError(study, plan) ? undefined : plan;
}

function installedCandidate(
  study: StudyScope,
  intent: StudioExecution,
  inventory: StudioInventory
): StudyArmDraft | undefined {
  if (ontologyRequested(study)) {
    if (
      inventory.ontology?.state !== 'checked' ||
      !inventory.ontology.permitsReads ||
      inventory.published.tools.filter((t) => t === STUDIO_MCP_SERVER).length !== 1
    )
      return;
    return { name: 'with-ontology', mcp_servers: STUDIO_MCP_SERVER, mcp_tools: STUDIO_MCP_TOOLS };
  }
  if (
    intent.kind === 'tool' &&
    intent.target &&
    intent.target.toLowerCase() !== STUDIO_MCP_SERVER &&
    /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+){2}$/.test(intent.target) &&
    inventory.published.state === 'checked' &&
    inventory.published.tools.filter((name) => name === intent.target).length === 1
  ) {
    return { name: 'with-tool', mcp_servers: intent.target };
  }
  if (intent.kind === 'skill' && inventory.installedSkills?.state === 'checked') {
    const paths = inventory.installedSkills.paths.filter((p) => requestedSkill(intent.target, p));
    if (paths.length === 1) return { name: 'with-skill', skills: paths[0] };
  }
  if (intent.kind !== 'sdk' || inventory.registry?.state !== 'checked') return;
  const spec = requestedPackage(intent.target);
  if (!spec) return;
  const candidates = inventory.registry.matches.flatMap((image) => {
    const version = /^v?(\d+(?:\.\d+){1,3})-sandbox$/.exec(image.tag)?.[1];
    if (
      !version ||
      (spec.version && spec.version !== version) ||
      !matchesImage(image.name.split('.')[2] ?? '', spec.name)
    )
      return [];
    return [{ image, version }];
  });
  if (candidates.length !== 1 || !candidates[0].image.accelerated) return;
  const { image, version } = candidates[0];
  return { name: 'with-sdk', runtime_image: image.name + '@' + image.digest, sdk_package: spec.name + '==' + version };
}

// Return explicit alternatives only from a complete search. Preserve the
// requested version and all the same checks as single-match resolution.
export function setupAlternatives(study: StudyScope, inventory: StudioInventory): StudyArmsPlan[] {
  const kind = study.purpose_brief?.execution?.kind;
  const choices: StudioInventory[] = [];
  if (kind === 'skill' && inventory.installedSkills?.state === 'checked') {
    for (const path of inventory.installedSkills.paths)
      choices.push({ ...inventory, installedSkills: { state: 'checked', paths: [path] } });
  }
  if (kind === 'sdk' && inventory.registry?.state === 'checked') {
    for (const match of inventory.registry.matches)
      choices.push({ ...inventory, registry: { state: 'checked', matches: [match] } });
  }
  if (choices.length < 2) return [];
  const valid = choices.flatMap((choice) => suggestInstalledSetup(study, choice) ?? []);
  return valid.length > 1 ? valid : [];
}

export function isOntologySetup(plan: StudyArmsPlan) {
  return (
    !plan.baseline_only &&
    plan.shipped_components === 'none' &&
    plan.arms.length === 1 &&
    !plan.arms[0].reader_pair &&
    plan.arms[0].mcp_servers === STUDIO_MCP_SERVER &&
    plan.arms[0].mcp_tools === STUDIO_MCP_TOOLS
  );
}

export function setupDescription(plan?: StudyArmsPlan | null): string | null {
  const arm = plan?.arms[0];
  if (arm?.reader_pair)
    return 'Both setups use the same model and three read-only Unity Ontology tools. Each uses a different approved reader. Before measurement, Studio checks both readers and stops if their access overlaps. Afterward it removes temporary access. Access alone cannot establish whether an answer was correct.';
  if (arm?.runtime_image && arm.sdk_package)
    return (
      'Only the second setup gets the image for ' +
      arm.sdk_package.replace('==', ' ') +
      '. The runner checks its version and its absence from the control. Other image contents may differ. ' +
      'Both setups get the same task. The SDK is optional. This tests whether access helps, even if the agent never uses it.'
    );
  if (plan && isOntologySetup(plan))
    return (
      'Only the second setup gets Unity Ontology search, domain listing and asset lookup. Genie answers and writes are excluded. ' +
      (plan.ontology_domain
        ? 'With a domain name, the runner uses the trial identity to check all three tools and domain visibility before any model calls. '
        : 'Without a domain name, the runner checks only the three tools and domain access remains unknown. ') +
      'This check does not verify pages or source data. It grants no access.'
    );
  if (
    arm?.mcp_servers &&
    !arm.mcp_tools &&
    !arm.reader_pair &&
    plan?.shipped_components === 'none' &&
    plan.arms.length === 1 &&
    !arm.skills &&
    !arm.subagents_dir &&
    arm.name === 'with-tool'
  ) {
    return 'Only the second setup gets the selected MCP service. Review all tools it exposes. Discovery cannot establish that the agent used a tool or returned a correct answer.';
  }
  if (arm?.name === 'with-skill' && arm.skills && plan?.shipped_components === 'none')
    return (
      'Only the second setup gets the installed skill ' + arm.skills + '. The runner will load it for this evaluation.'
    );
  return null;
}
