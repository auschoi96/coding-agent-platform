// Shared TypeScript contracts, invisible-Unicode helpers, and zero-token payload builders for
// Item (9): Parts & access (`/parts`), per-part `rollback_part`, Zero-Token "Add model service" form,
// "Measure it first" modal, and `task.toml [metadata] covers_*` coverage badges.

import type { InputEditDiffLine } from './assistant-types';
import type { ServiceView } from './cc-types';

export type PartTabId = 'models' | 'mcp' | 'skills' | 'harnesses';

export const ROLLBACK_PART_KINDS = [
  'model_service',
  'mcp_servers',
  'skills',
  'coding_agent_config',
  'client_pins',
  'kill_switch',
] as const;

export type RollbackPartKind = (typeof ROLLBACK_PART_KINDS)[number];

export const UPGRADE_NOT_FINISHED_NOTE = 'Not available until the upgrade finishes';

export const RULE_204_FALLBACK_WARNING =
  'Every fallback must accept every client parameter the primary gets, including adaptive thinking — verify on system.ai before relying on it.';

export const MODEL_SERVICE_ROLLBACK_ROUTING_NOTE =
  "Routing (primary/fallback) isn't rolled back; to change it, edit the service.";

export const CONFIG_ACCESS_SOURCE_LABEL = "per the kit's config" as const;

export function formatFallbackCompatibilityAckLabel(fallbackModel: string, primaryModel: string): string {
  const fb = fallbackModel.trim() || '<fallback>';
  const pri = primaryModel.trim() || '<primary>';
  return `I checked that ${fb} accepts every parameter ${pri} takes (adaptive thinking included)`;
}

export const DEFAULT_MODEL_RATE_LIMITS_NOTE =
  'Applies the kit default per-user RPM (${var.user_requests_per_minute}), probe SP RPM (${var.probe_requests_per_minute}), and trial SP RPM (${var.trial_requests_per_minute}) rate limits.';

export const CODEX_MCP_SANDBOX_WARNING =
  'Default-image Sandboxes inject the platform Genie One MCP configuration on Codex, which overrides custom Codex MCP arm settings unless run with a custom Sandbox image.';

export const DRIFT_BADGE_LABEL = 'Drift (live differs from repo)';

// ---- Invisible / Default-Ignorable / Private-Use / Tag Unicode Escaper ----

export interface VisibleUnicodeSegment {
  offset: number;
  text: string;
  isInvisible: boolean;
  codePointHex?: string;
}

const DEFAULT_IGNORABLE_RE = /^\p{Default_Ignorable_Code_Point}$/u;
const FORMAT_CF_RE = /^\p{Cf}$/u;
const PRIVATE_USE_CO_RE = /^\p{Co}$/u;

export function isInvisibleOrPrivateCodePoint(codePoint: number): boolean {
  if (codePoint >= 0xe0000 && codePoint <= 0xe007f) return true;
  if (
    (codePoint <= 0x1f && codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d) ||
    (codePoint >= 0x7f && codePoint <= 0x9f)
  ) {
    return true;
  }
  const ch = String.fromCodePoint(codePoint);
  return DEFAULT_IGNORABLE_RE.test(ch) || FORMAT_CF_RE.test(ch) || PRIVATE_USE_CO_RE.test(ch);
}

export function formatUnicodeTag(codePoint: number): string {
  return `<U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}>`;
}

export function segmentVisibleUnicode(input: string): VisibleUnicodeSegment[] {
  const segments: VisibleUnicodeSegment[] = [];
  let plain = '';
  let plainStart = 0;
  let pos = 0;
  for (const ch of input) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && isInvisibleOrPrivateCodePoint(cp)) {
      if (plain) {
        segments.push({ offset: plainStart, text: plain, isInvisible: false });
        plain = '';
      }
      const tag = formatUnicodeTag(cp);
      segments.push({ offset: pos, text: tag, isInvisible: true, codePointHex: tag });
      pos += ch.length;
      plainStart = pos;
    } else {
      if (!plain) plainStart = pos;
      plain += ch;
      pos += ch.length;
    }
  }
  if (plain) {
    segments.push({ offset: plainStart, text: plain, isInvisible: false });
  }
  return segments;
}

export function escapeVisibleUnicode(input: string): { escaped: string; hasInvisible: boolean; count: number } {
  let escaped = '';
  let count = 0;
  for (const seg of segmentVisibleUnicode(input)) {
    if (seg.isInvisible) count += 1;
    escaped += seg.text;
  }
  return { escaped, hasInvisible: count > 0, count };
}

// ---- Shared Zero-Token "Add model service" Builder (UI Form == Assistant Tool Byte-for-Byte Parity) ----

export const NEW_MODEL_SERVICE_NAME_RE = /^[a-z][a-z0-9_]{1,62}$/;
export const SYSTEM_AI_MODEL_FQN_RE = /^system\.ai\.[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const EMBEDDING_MODEL_NAME_RE = /(?:^|[._-])(?:bge|gte|embed|embedding|embeddings|rerank|reranker)(?:[._-]|$)/i;
export const ALL_DEVELOPERS_MODEL_WARNING = 'Every developer gets this model.';
export const EVAL_ONLY_MODEL_PICKER_NOTICE =
  "eval-only: not in developers' model picker (anyone in model_service_users can still call it by its full name).";
export const EVAL_BASELINE_LISTED_NOTICE =
  "A service you'll use as an eval baseline or arm must be listed (addToClaudeModels/addToCodexModels), so it can't be pilot-only.";
export const GAP_71_INSTALLER_NOTICE =
  'On machines without MDM, developers pick up the updated routing at their next ug launch (or within 15 minutes, from the updater), with nothing to run; MDM-managed machines get it at the next MDM run.';
export const KIT_BASE_AND_ADMIN_SERVICES: ReadonlySet<string> = new Set([
  'coding_default',
  'coding_fast',
  'coding_codex',
  'cap_assistant',
  'cap_judge',
]);

export interface AddModelServiceFormInput {
  serviceName: string;
  primaryModel: string;
  fallbackModel?: string;
  acknowledgedFallbackCompatibility?: boolean;
  comment?: string;
  modelLabel?: string;
  pilotPrincipals?: string[];
  addToExtraModelServices?: boolean;
  addToClaudeModels?: boolean;
  addToCodexModels?: boolean;
}

export interface CanonicalAddModelServicePayload {
  service_name: string;
  primary_model: string;
  fallback_model?: string;
  acknowledged_fallback_compatibility?: boolean;
  comment?: string;
  add_to_extra_model_services: boolean;
  add_to_claude_models: boolean;
  add_to_codex_models: boolean;
  model_label?: string;
  pilot_principals?: string[];
}

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

export type RawAddModelServiceInput =
  | AddModelServiceFormInput
  | CanonicalAddModelServicePayload
  | Record<string, unknown>;

export function normalizeAddModelServiceInput(raw: RawAddModelServiceInput): AddModelServiceFormInput {
  const r = raw as Record<string, unknown>;
  const pickStr = (camel: string, snake: string): string => {
    const v = r[camel] !== undefined ? r[camel] : r[snake];
    return typeof v === 'string' ? v : '';
  };
  const pickBool = (camel: string, snake: string, fallback: boolean): boolean => {
    const v = r[camel] !== undefined ? r[camel] : r[snake];
    return typeof v === 'boolean' ? v : fallback;
  };
  const rawAck =
    r.acknowledgedFallbackCompatibility !== undefined
      ? r.acknowledgedFallbackCompatibility
      : r.acknowledged_fallback_compatibility;
  const rawPilot = r.pilotPrincipals !== undefined ? r.pilotPrincipals : r.pilot_principals;
  const pilotPrincipals = Array.isArray(rawPilot)
    ? rawPilot
        .filter((p): p is string => typeof p === 'string')
        .map((p) => p.trim())
        .filter(Boolean)
    : undefined;
  return {
    serviceName: pickStr('serviceName', 'service_name'),
    primaryModel: pickStr('primaryModel', 'primary_model'),
    fallbackModel: pickStr('fallbackModel', 'fallback_model') || undefined,
    ...(typeof rawAck === 'boolean' ? { acknowledgedFallbackCompatibility: rawAck } : {}),
    comment: pickStr('comment', 'comment') || undefined,
    modelLabel: pickStr('modelLabel', 'model_label') || undefined,
    ...(pilotPrincipals && pilotPrincipals.length > 0 ? { pilotPrincipals } : {}),
    addToExtraModelServices: pickBool('addToExtraModelServices', 'add_to_extra_model_services', true),
    addToClaudeModels: pickBool('addToClaudeModels', 'add_to_claude_models', true),
    addToCodexModels: pickBool('addToCodexModels', 'add_to_codex_models', false),
  };
}

export function validateNewModelServiceInput(
  rawInput: RawAddModelServiceInput,
  existingServices: ReadonlySet<string> = KIT_BASE_AND_ADMIN_SERVICES
): { ok: true; payload: CanonicalAddModelServicePayload } | { ok: false; error: string } {
  const input = normalizeAddModelServiceInput(rawInput);
  const serviceName = input.serviceName.trim();
  if (!serviceName) {
    return { ok: false, error: 'Service name is required.' };
  }
  if (serviceName === 'cap_assistant') {
    return { ok: false, error: 'cap_assistant is reserved for the admin assistant and cannot be used.' };
  }
  if (serviceName === 'cap_judge') {
    return { ok: false, error: 'cap_judge is reserved for the report-only eval judge and cannot be used.' };
  }
  if (KIT_BASE_AND_ADMIN_SERVICES.has(serviceName) || existingServices.has(serviceName)) {
    return {
      ok: false,
      error: `Model service "${serviceName}" already exists (choose a new candidate service name such as coding_sonnet_next).`,
    };
  }
  if (!NEW_MODEL_SERVICE_NAME_RE.test(serviceName)) {
    return {
      ok: false,
      error: 'Service name must be 2–63 lowercase letters, digits, or underscores starting with a lowercase letter.',
    };
  }

  const primaryModel = input.primaryModel.trim();
  if (!primaryModel || !SYSTEM_AI_MODEL_FQN_RE.test(primaryModel)) {
    return {
      ok: false,
      error:
        'Primary model must be a valid system.ai.<name> Unity Gateway model service or pay-per-token destination FQN.',
    };
  }

  const fallbackRaw = (input.fallbackModel ?? '').trim();
  if (fallbackRaw && !SYSTEM_AI_MODEL_FQN_RE.test(fallbackRaw)) {
    return {
      ok: false,
      error:
        'Fallback model must be a valid system.ai.<name> Unity Gateway model service or pay-per-token destination FQN (or left blank).',
    };
  }
  if (fallbackRaw && fallbackRaw === primaryModel) {
    return {
      ok: false,
      error: 'Fallback model must differ from the primary model.',
    };
  }

  const addExtra = input.addToExtraModelServices ?? true;
  const addClaude = input.addToClaudeModels ?? true;
  const addCodex = input.addToCodexModels ?? false;
  if ((addClaude || addCodex) && !addExtra) {
    return {
      ok: false,
      error:
        'Adding a model service to Claude Code or Codex requires adding it to terraform.extra_model_services so developers hold EXECUTE grants.',
    };
  }

  const comment = input.comment?.trim();
  if (comment && (comment.length > 500 || hasControlCharacters(comment))) {
    return {
      ok: false,
      error: 'Comment must be at most 500 plain characters without control characters.',
    };
  }
  const modelLabel = input.modelLabel?.trim();
  if (modelLabel && (modelLabel.length > 128 || hasControlCharacters(modelLabel))) {
    return {
      ok: false,
      error: 'Model label must be at most 128 plain characters without control characters.',
    };
  }

  const payload: CanonicalAddModelServicePayload = {
    service_name: serviceName,
    primary_model: primaryModel,
    ...(fallbackRaw
      ? {
          fallback_model: fallbackRaw,
          ...(input.acknowledgedFallbackCompatibility === true ? { acknowledged_fallback_compatibility: true } : {}),
        }
      : {}),
    ...(comment ? { comment } : {}),
    add_to_extra_model_services: addExtra,
    add_to_claude_models: addClaude,
    add_to_codex_models: addCodex,
    ...(modelLabel ? { model_label: modelLabel } : {}),
    ...(input.pilotPrincipals && input.pilotPrincipals.length > 0 ? { pilot_principals: input.pilotPrincipals } : {}),
  };

  return { ok: true, payload };
}

/**
 * Pure deterministic builder shared by BOTH the Zero-Token "Add model service" UI form AND
 * the `propose_draft_add_model_service` assistant tool so their built payload, editsJson,
 * diffLines, touchesAccess, and warnings match byte-for-byte.
 */
export function buildAddModelServiceOperations(opts: {
  input: RawAddModelServiceInput;
  env: string;
  catalog: string;
  existingExtraServices: readonly string[];
  existingModelLabels?: Readonly<Record<string, string>>;
  enabledAgents?: ReadonlyArray<{ agent: string; modelServices: readonly string[] }>;
  existingServices?: ReadonlySet<string>;
}): {
  payload: CanonicalAddModelServicePayload;
  editsJson: string;
  diffLines: InputEditDiffLine[];
  touchesAccess: boolean;
  warnings: string[];
} {
  if (opts.env === 'dev') {
    throw new Error("add_model_service is not allowed for env='dev' (use model_services_dev.yml in repo)");
  }
  const allExisting = new Set<string>([
    ...KIT_BASE_AND_ADMIN_SERVICES,
    ...opts.existingExtraServices,
    ...(opts.existingServices ?? []),
  ]);
  const validated = validateNewModelServiceInput(opts.input, allExisting);
  if (!validated.ok) {
    throw new Error(validated.error);
  }
  const { payload } = validated;
  const editsJson = JSON.stringify(payload);

  const overlayPath = `bundles/core/resources/model_services_${opts.env}.yml`;
  const diffLines: InputEditDiffLine[] = [
    {
      file: overlayPath,
      path: `targets.kit.resources.model_services.${payload.service_name}`,
      op: 'set',
      oldValue: null,
      newValue: {
        primary_model: payload.primary_model,
        ...(payload.fallback_model ? { fallback_model: payload.fallback_model } : {}),
      },
      accessImpact: false,
    },
  ];

  let touchesAccess = false;
  if (payload.add_to_extra_model_services && !opts.existingExtraServices.includes(payload.service_name)) {
    touchesAccess = true;
    diffLines.push({
      file: 'kit.yaml',
      path: 'terraform.extra_model_services',
      op: 'add_unique',
      oldValue: [...opts.existingExtraServices],
      newValue: [...opts.existingExtraServices, payload.service_name],
      accessImpact: true,
    });
  }

  if (payload.model_label) {
    const prevLabel = opts.existingModelLabels?.[payload.service_name] ?? null;
    diffLines.push({
      file: 'kit.yaml',
      path: `model_labels.${payload.service_name}`,
      op: 'set',
      oldValue: prevLabel,
      newValue: payload.model_label,
      accessImpact: false,
    });
  }

  const fqService = `${opts.catalog}.cap_gateway.${payload.service_name}`;
  const targetAgents: string[] = [];
  if (payload.add_to_claude_models) targetAgents.push('CODING_AGENT_CLAUDE_CODE');
  if (payload.add_to_codex_models) targetAgents.push('CODING_AGENT_CODEX');

  for (const targetAgent of targetAgents) {
    const matched = (opts.enabledAgents ?? []).find((a) => a.agent === targetAgent);
    if (!matched) {
      throw new Error(`expected enabled_agents entry for ${JSON.stringify(targetAgent)} in coding-agent-config.json`);
    }
    if (!matched.modelServices.includes(fqService)) {
      diffLines.push({
        file: 'coding-agent-config.json',
        path: `enabled_agents[${targetAgent}].config.models.model_services`,
        op: 'add_unique',
        oldValue: [...matched.modelServices],
        newValue: [...matched.modelServices, fqService],
        accessImpact: false,
      });
    }
  }

  const warnings: string[] = [];
  if ((!payload.pilot_principals || payload.pilot_principals.length === 0) && payload.add_to_extra_model_services) {
    warnings.push(ALL_DEVELOPERS_MODEL_WARNING);
  }
  if (!payload.add_to_claude_models && !payload.add_to_codex_models) {
    warnings.push(EVAL_ONLY_MODEL_PICKER_NOTICE);
    warnings.push(EVAL_BASELINE_LISTED_NOTICE);
  }
  if (payload.fallback_model) {
    warnings.push(RULE_204_FALLBACK_WARNING);
  }
  warnings.push(GAP_71_INSTALLER_NOTICE);

  return {
    payload,
    editsJson,
    diffLines,
    touchesAccess,
    warnings,
  };
}

// ---- `/api/cc/parts`, `/api/cc/parts/history`, `/api/cc/parts/coverage` Response Shapes ----

export type FoundationModelsSource = 'v3_model_services' | 'registered_models' | 'manual';

export interface FoundationModelOption {
  /** User-facing v3 Unity Gateway service name (`system.ai.<name>`, no `databricks-` prefix). */
  fqn: string;
  /** Short model name without `system.ai.` (and without `databricks-` prefix). */
  shortName: string;
  apiTypes: string[];
  /** Verified backing UC pay-per-token destination model (`system.ai.databricks-<name>`) when already known; otherwise resolved on selection via GET /api/cc/parts/resolve-model. */
  destinationModel?: string | null;
  source?: Exclude<FoundationModelsSource, 'manual'>;
}

export interface ResolveModelDestinationResponse {
  resolved: boolean;
  service: string;
  destinationModel: string | null;
  apiTypes: string[];
  error?: string;
}

const CLAUDE_MODEL_SHORT_NAME_RE = /^claude(?:[._-]|$)/i;

/** Strip any leading `databricks-` prefix so user-facing picker labels always show v3 Unity Gateway names. */
export function stripDatabricksModelPrefix(shortName: string): string {
  return shortName.replace(/^databricks-/i, '');
}

/** Sort foundation model picker options with Claude models first, then alphabetical by shortName. */
export function sortFoundationModelOptions(options: readonly FoundationModelOption[]): FoundationModelOption[] {
  return [...options].sort((a, b) => {
    const aClaude = CLAUDE_MODEL_SHORT_NAME_RE.test(a.shortName);
    const bClaude = CLAUDE_MODEL_SHORT_NAME_RE.test(b.shortName);
    if (aClaude !== bClaude) return aClaude ? -1 : 1;
    return a.shortName.localeCompare(b.shortName);
  });
}

export interface RepoServiceRouting {
  present: boolean;
  destinations: string[];
  fallbacks: string[];
  sourceFile: string | null;
}

export interface PartModelServiceRow {
  shortName: string;
  fqn: string;
  isBaseService: boolean;
  isAdminOnly: boolean;
  killed: boolean;
  listedInHarnesses: string[];
  live: ServiceView | null;
  /** Authoritative model FQN used for live pricing/comparison — strictly from LIVE UC destination when live is present! */
  pricingDestinationModel: string | null;
  repo: RepoServiceRouting;
  hasDrift: boolean;
  driftSummary: string | null;
  healthStatus: 'live' | 'killed' | 'config_only' | 'uc_only' | 'unknown';
}

export interface PartMcpGrantPolicySummary {
  name: string;
  schema: string;
  principals: string[];
  whenCondition: string | null;
}

export interface PartMcpConfigAccess {
  sourceLabel: typeof CONFIG_ACCESS_SOURCE_LABEL;
  modelServiceUsers: string[];
  probeClientId: string | null;
  mcpGrantPolicies: PartMcpGrantPolicySummary[];
}

export interface PartSkillsConfigAccess {
  sourceLabel: typeof CONFIG_ACCESS_SOURCE_LABEL;
  stableReaders: string[];
  betaReaders: string[];
  probeClientId: string | null;
}

export interface PartMcpRow {
  fqn: string;
  shortName: string;
  status: 'live' | 'config_only' | 'uc_only' | 'unknown';
  owner: string | null;
  updateTime: string | null;
  sourceConnection: string | null;
  includeToolSelectors: string[];
  isSystemAi: boolean;
  isExternalConnector: boolean;
  mdmNote: string | null;
}

export interface PartSkillRow {
  skillName: string;
  version: string | null;
  channel: 'stable' | 'beta' | 'repo_only';
  fqn: string;
  inConfig: boolean;
  inRepoOverlay: boolean;
  livePresent: boolean;
  finalizeTime: string | null;
  owner: string | null;
  description: string | null;
  driftStatus: 'in_sync' | 'unpublished_in_uc' | 'unfinalized_in_uc' | 'uc_only' | 'upgrade_pending' | 'unknown';
}

export interface PartHarnessAgentSummary {
  agent: string;
  isDefault: boolean;
  modelServices: string[];
  defaultModels: Record<string, string>;
  smartRoutingEnabled: boolean | null;
  tracingEnabled: boolean | null;
  httpHeaderKeys: string[];
  hasNativeSettings: boolean;
}

export interface PartHarnessesView {
  defaultAgent: string | null;
  specVersion: string | null;
  updateTime: string | null;
  enabledAgents: PartHarnessAgentSummary[];
  policyTiers: string[];
  clientPins: {
    claudeCode: string | null;
    codex: string | null;
    databricksCli: string | null;
    ugTag: string | null;
    ugCommit: string | null;
  };
  tracing: {
    traceTableConfigured: boolean;
    rowFilterConfigured: boolean;
    traceViewDays: number | null;
    mlflowPluginTierEnabled?: boolean;
    traceWritersCount?: number;
  };
  evalSuite: string;
  allowEvalLaunch: boolean;
  regressionJobId: string | null;
  codexJobId: string | null;
}

export interface PartsOverviewResponse {
  catalog: string;
  target: string;
  workspaceUrl: string;
  installedDigest: string | null;
  baseRelease: string | null;
  upgradeNote: string | null;
  models: {
    rows: PartModelServiceRow[];
    principals: Record<string, string>;
    foundationModels: FoundationModelOption[];
    foundationModelsSource?: FoundationModelsSource;
    foundationModelsFallbackReason: string | null;
    upgradeNote: string | null;
  };
  mcp: {
    rows: PartMcpRow[];
    systemAiFallbackReason: string | null;
    upgradeNote: string | null;
    whoCanUse?: PartMcpConfigAccess;
  };
  skills: {
    rows: PartSkillRow[];
    skillsGrantMissing: boolean;
    upgradeNote: string | null;
    whoCanUse?: PartSkillsConfigAccess;
  };
  harnesses: PartHarnessesView;
}

export interface PartHistoryEntry {
  changeId: string;
  treeInputs: string;
  baseInputs: string;
  treeRelease: string;
  approvedBy: string | null;
  approvedAt: string | null;
  note: string | null;
  isCurrent: boolean;
  snapshotReadable: boolean;
  differsFromCurrent: boolean;
  partSummary: string;
  hasInvisibleUnicode: boolean;
}

export interface PartsHistoryResponse {
  partKind: RollbackPartKind;
  partName: string | null;
  currentDigest: string | null;
  entries: PartHistoryEntry[];
  upgradeNote: string | null;
}

export interface PartCoverageItem {
  declaredTasks: string[];
  invokedTrials: number;
  totalTrials: number;
}

export interface PartsCoverageResponse {
  windowDays: 30;
  totalTrials30d: number;
  skills: Record<string, PartCoverageItem>;
  mcpServers: Record<string, PartCoverageItem>;
  harnesses: Record<string, PartCoverageItem>;
  upgradeNote: string | null;
}
