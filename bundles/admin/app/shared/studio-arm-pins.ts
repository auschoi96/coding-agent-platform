// Pure validation shared by draft, seal, prepare and signed-confirmation paths.
// Inspect submitted keys before any CSV normalization or optional-field projection.
export const STUDIO_MCP_SERVER = 'system.ai.genie_one_mcp';
export const STUDIO_MCP_TOOLS = 'ontology_get_asset_info,ontology_list_domains,ontology_search';
export const READER_ARM = 'modeled-data';
export const READER_PIN = /^[0-9a-f]{64}$/;

export function validOntologyDomain(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 128 &&
    value === value.normalize('NFKC').trim() &&
    /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .&/()_'-]*$/u.test(value) &&
    !/^(?:dapi|dkea|dose|gh[pousr]_|github_pat_|sk-|xox[a-z]-|AKIA|ASIA)[\w-]{6,}/i.test(value)
  );
}
export const STUDIO_RUNTIME_IMAGE_RE =
  /^([a-z0-9_]{1,255})\.cap_images\.(?![a-z0-9_-]*(?:___|_-|-_))[a-z0-9](?:[a-z0-9_-]{0,122}[a-z0-9])?@sha256:[0-9a-f]{64}$/;
export const STUDIO_SDK_PACKAGE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*==[0-9]+(?:\.[0-9]+){1,3}$/;

export function hasStudioArmPins(arm: unknown): boolean {
  return (
    !!arm &&
    typeof arm === 'object' &&
    ('runtime_image' in arm || 'sdk_package' in arm || 'mcp_tools' in arm || 'reader_pair' in arm)
  );
}

const PLAN_KEYS = new Set([
  'ontology_domain',
  'job_key',
  'current_model',
  'reasoning_effort',
  'arms',
  'attempts',
  'n_concurrent',
  'shipped_components',
  'estimated_cost_usd',
  'mde_note',
]);
const ARM_KEYS = new Set([
  'name',
  'kind',
  'agent',
  'model',
  'runtime_image',
  'sdk_package',
  'mcp_servers',
  'mcp_tools',
]);

export function studioEffortError(plan: {
  job_key?: unknown;
  reasoning_effort?: unknown;
  arms: readonly unknown[];
}): string | null {
  if (!Array.isArray(plan.arms)) return 'Provide the study arms as an array.';
  if (plan.arms.some((a) => a && typeof a === 'object' && 'reasoning_effort' in a))
    return 'Set reasoning_effort on the study plan only. It applies to every Codex arm.';
  if (plan.reasoning_effort === undefined) return null;
  if (
    plan.job_key !== 'cap_harbor_codex' ||
    plan.reasoning_effort !== 'high' ||
    plan.arms.some(
      (a: unknown) =>
        a && typeof a === 'object' && (('kind' in a && a.kind === 'command') || ('agent' in a && a.agent !== 'codex'))
    )
  )
    return "Set reasoning_effort to 'high' for Codex only, or omit it for the Job default.";
  return null;
}

// The broker emits exactly one effort field for an override and none for inheritance.
export function matchesStudioEffort(summary: string | undefined, expected: 'high' | undefined): boolean {
  const fields = summary?.split(' ').filter((field) => field.startsWith('effort=')) ?? [];
  return expected ? fields.length === 1 && fields[0] === 'effort=' + expected : !fields.length;
}

// Preview callers can validate syntax without a catalog. The server passes the
// installed catalog (including an empty value, which must never match an image).
export function studioArmPinError(
  plan: {
    arms: readonly unknown[];
    job_key?: unknown;
    current_model?: unknown;
    reasoning_effort?: unknown;
    shipped_components?: unknown;
    ontology_domain?: unknown;
  },
  catalog?: string
): string | null {
  if (hasStudioArmPins(plan)) return 'Set runtime_image, sdk_package or mcp_tools on a candidate arm only.';
  const effortError = studioEffortError(plan);
  if (effortError) return effortError;
  if (
    'ontology_domain' in plan &&
    (!validOntologyDomain(plan.ontology_domain) ||
      !plan.arms.some((a) => !!a && typeof a === 'object' && 'mcp_tools' in a))
  ) {
    return 'Use a published domain display name of up to 128 characters only with the Unity Ontology setup.';
  }
  if (!plan.arms.some(hasStudioArmPins)) return null;
  if (plan.arms.length !== 1 || plan.shipped_components !== 'none')
    return "Use one isolated candidate with shipped_components set to 'none'.";
  const arm = plan.arms[0] as Record<string, unknown>;
  // A paired data study varies only the approved data reader. In particular,
  // never interpret a partial reader proposal as the existing tool-on/off test.
  if ('reader_pair' in arm) {
    const model =
      typeof plan.current_model === 'string' &&
      /^(openai|anthropic)\/([a-z0-9_]{1,255})\.cap_gateway\.([a-z][a-z0-9_]{0,99})$/.exec(plan.current_model);
    if (
      !model ||
      (catalog !== undefined && catalog !== model[2]) ||
      !(
        (plan.job_key === 'cap_harbor_codex' &&
          model[1] === 'openai' &&
          model[3] === 'coding_astra' &&
          plan.reasoning_effort === 'high') ||
        (plan.job_key === 'cap_harbor_regression' &&
          model[1] === 'anthropic' &&
          model[3] === 'coding_default' &&
          plan.reasoning_effort === undefined)
      ) ||
      Object.keys(plan).some(
        (key) =>
          ![
            'job_key',
            'current_model',
            'reasoning_effort',
            'attempts',
            'n_concurrent',
            'shipped_components',
            'arms',
          ].includes(key)
      ) ||
      Object.keys(arm).length !== 4 ||
      typeof arm.reader_pair !== 'string' ||
      !READER_PIN.test(arm.reader_pair) ||
      arm.name !== READER_ARM ||
      arm.mcp_servers !== STUDIO_MCP_SERVER ||
      arm.mcp_tools !== STUDIO_MCP_TOOLS
    )
      return 'Use the approved reader pair, identical model and read-only Ontology tools with no other overrides.';
    return null;
  }
  if (typeof arm.name !== 'string' || arm.name === 'current' || !/^[a-z][a-z0-9-]{0,39}$/.test(arm.name))
    return 'Give the isolated candidate a valid name other than current.';
  if (Object.keys(plan).some((key) => !PLAN_KEYS.has(key)) || Object.keys(arm).some((key) => !ARM_KEYS.has(key)))
    return 'An isolated candidate cannot include other setup changes, variants, drivers or overlays.';
  const harness =
    plan.job_key === 'cap_harbor_codex' ? 'codex' : plan.job_key === 'cap_harbor_regression' ? 'claude-code' : null;
  if (
    !harness ||
    ('kind' in arm && arm.kind !== 'harness') ||
    ('agent' in arm && arm.agent !== harness) ||
    (plan.current_model != null && typeof plan.current_model !== 'string') ||
    ('model' in arm && (typeof arm.model !== 'string' || !arm.model.trim() || arm.model !== plan.current_model))
  )
    return 'Use the same native harness and model as current for the isolated candidate.';

  if ('mcp_tools' in arm) {
    if (
      'runtime_image' in arm ||
      'sdk_package' in arm ||
      arm.mcp_servers !== STUDIO_MCP_SERVER ||
      arm.mcp_tools !== STUDIO_MCP_TOOLS
    )
      return 'Use only the exact reviewed mcp_tools and mcp_servers together, without an SDK.';
  } else {
    const image = typeof arm.runtime_image === 'string' && STUDIO_RUNTIME_IMAGE_RE.exec(arm.runtime_image);
    if (!image || (catalog !== undefined && image[1] !== catalog) || 'mcp_servers' in arm)
      return 'Use a digest-pinned runtime_image in the kit catalog under cap_images, without MCP servers.';
    if (
      typeof arm.sdk_package !== 'string' ||
      arm.sdk_package.length > 255 ||
      !STUDIO_SDK_PACKAGE_RE.test(arm.sdk_package)
    )
      return 'Pair runtime_image with a lowercase sdk_package and exact dotted numeric version.';
  }
  return null;
}

export function defaultStudioEnvironment(environment: unknown): boolean {
  if (!environment || typeof environment !== 'object') return false;
  const env = environment as Record<string, unknown>;
  return (
    env.mode === 'default_ubuntu' &&
    (env.base_image == null || env.base_image === 'ubuntu:24.04') &&
    env.image_slug == null &&
    env.change_id == null &&
    env.artifact_registry_uri == null &&
    env.byo_runtime_pin == null
  );
}
