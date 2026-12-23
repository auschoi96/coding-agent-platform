import {
  MAX_EVAL_CANDIDATE_ARMS,
  type EvalArmSpec,
  type EvalJobKey,
  type EvalPreRegisteredClaim,
  type EvalSuiteRole,
  type SuiteLaunchSpec,
} from '../../../shared/action-types';
import type { BenchmarkSuiteSummary } from '../../../shared/benchmark-types';

export type CandidatePartKind = 'model' | 'mcp' | 'skill';

export interface MeasureCandidateTarget {
  kind: CandidatePartKind;
  /** Display / short name, e.g. `coding_sonnet_next`, `databricks_docs`, `release-notes` */
  name: string;
  /** Full FQN for the candidate arm, e.g. `<catalog>.cap_gateway.coding_sonnet_next`, `system.ai.databricks_docs`, `<catalog>.cap_skills_beta.release-notes-v2` */
  candidateValue: string;
  /** Authoritative LIVE destination model FQN for cost preview (never repo file!) */
  livePricingModel: string | null;
  /** Current arm's LIVE destination model FQN for 2-arm cost preview */
  currentLivePricingModel: string | null;
  /** Number of custom tasks declaring coverage via `task.toml [metadata] covers_*` */
  declaredTaskCount: number;
  declaredTasks: string[];
}

const SKILL_FOLDER_RE = /^skills\/([a-z0-9][a-z0-9_-]*)\/v([0-9]+)$/;
const SKILL_VERSION_SEGMENT_RE = /^([a-z0-9][a-z0-9_-]*)-v([0-9]+)$/;

/**
 * Maps a published Unity Catalog skill FQN (`<catalog>.<schema>.<name>-v<N>`)
 * to its repository/wheel folder (`skills/<name>/v<N>`), matching
 * `evals/harbor/harbor_job.py:skill_folder`. Already-normalized folder paths
 * pass through unchanged.
 */
export function ucSkillFqnToFolder(raw: string): string {
  const trimmed = raw.trim();
  if (SKILL_FOLDER_RE.test(trimmed)) return trimmed;
  const lastSegment = trimmed.split('.').pop()?.trim() ?? '';
  const match = SKILL_VERSION_SEGMENT_RE.exec(lastSegment);
  if (match) {
    return `skills/${match[1]}/v${match[2]}`;
  }
  return trimmed;
}

export interface CodexModelCheckRow {
  shortName: string;
  isAdminOnly?: boolean;
  killed?: boolean;
  healthStatus?: 'live' | 'killed' | 'config_only' | 'uc_only' | 'unknown';
  live?: { apiTypes?: string[] } | null;
  listedInHarnesses?: string[];
}

/**
 * Positive check for Claude Code 2-arm candidate model services:
 * only live, non-admin, non-killed, non-unknown services whose Unity Catalog API types
 * include the Anthropic messages API (`anthropic/v1/messages`) are eligible Claude Code candidates.
 */
export function isClaudeCodeCandidateModelRow(row: CodexModelCheckRow): boolean {
  if (row.isAdminOnly || row.shortName === 'cap_assistant' || row.shortName === 'cap_judge') return false;
  if (row.killed || row.healthStatus === 'killed' || row.healthStatus === 'unknown') return false;
  const apis = row.live?.apiTypes ?? [];
  return apis.includes('anthropic/v1/messages');
}

/**
 * Returns true when a model service is NOT an Anthropic messages API candidate for Claude Code
 * (for example Codex `codex/v1/responses`, OpenAI chat completions, or services without Anthropic messages API).
 */
export function isCodexOnlyModelRow(row: CodexModelCheckRow): boolean {
  const apis = row.live?.apiTypes ?? [];
  if (apis.length > 0) {
    return !apis.includes('anthropic/v1/messages');
  }
  const harnesses = row.listedInHarnesses ?? [];
  if (harnesses.length > 0) {
    return !harnesses.includes('CODING_AGENT_CLAUDE_CODE');
  }
  return row.shortName === 'coding_codex';
}

export function sanitizeCandidateArmName(rawName: string): string {
  const slug = rawName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-')
    .slice(0, 34);
  const candidate = slug ? `cand-${slug}`.slice(0, 40) : 'cand-part';
  return candidate === 'current' ? 'cand-current' : candidate;
}

export interface HarnessModelOption {
  fqn: string;
  shortName: string;
  pricingDestinationModel: string | null;
  isAdminOnly?: boolean;
}

export interface HarnessAgentDefaultsInput {
  agent: string;
  defaults: Record<string, string | undefined>;
  models?: string[];
}

export type InstalledHarnessDefaults = Partial<Record<EvalJobKey, string | null>>;

// An ordinary comparison that omits the model uses the physical Job default.
export function jobDefaultService(jobKey: EvalJobKey) {
  return jobKey === 'cap_harbor_codex' ? 'coding_codex' : 'coding_default';
}

/**
 * Formats a model service FQN as Harbor's `<provider>/<catalog>.cap_gateway.<service>`
 * job parameter. Leaves already-prefixed values untouched.
 */
export function formatHarborModelParam(rawModel: string, jobKey: EvalJobKey = 'cap_harbor_regression'): string {
  const trimmed = rawModel.trim();
  if (!trimmed) return trimmed;
  if (jobKey === 'cap_harbor_codex') {
    const bare = trimmed.includes('/') ? trimmed.slice(trimmed.indexOf('/') + 1) : trimmed;
    return `openai/${bare}`;
  }
  if (trimmed.includes('/')) return trimmed;
  return `anthropic/${trimmed}`;
}

/**
 * Filters installed gateway model options strictly to non-admin models offered
 * by the selected harness in the applied `coding-agent-config.json`
 * (`HarnessAgentDefaultsInput.models`). Selecting an unlisted model would
 * silently fall back to `coding_default` at runtime (gap 77) and mislabel the
 * comparison.
 */
export function filterHarnessOfferedModels(opts: {
  jobKey: EvalJobKey;
  enabledAgents?: ReadonlyArray<HarnessAgentDefaultsInput>;
  modelOptions: ReadonlyArray<HarnessModelOption>;
}): HarnessModelOption[] {
  const nonAdmin = opts.modelOptions.filter(
    (m) => !m.isAdminOnly && m.shortName !== 'cap_assistant' && m.shortName !== 'cap_judge'
  );
  if (!opts.enabledAgents) return nonAdmin;
  const agentId = opts.jobKey === 'cap_harbor_codex' ? 'CODING_AGENT_CODEX' : 'CODING_AGENT_CLAUDE_CODE';
  const entry = opts.enabledAgents.find((a) => a.agent === agentId);
  if (!entry || !Array.isArray(entry.models)) return nonAdmin;
  const offered = new Set(
    entry.models
      .map((raw) => raw.trim())
      .filter(Boolean)
      .map((ref) => (ref.includes('/') ? ref.slice(ref.indexOf('/') + 1) : ref))
  );
  return nonAdmin.filter((m) => offered.has(m.fqn) || offered.has(m.shortName));
}

/**
 * Resolves the installed default model service FQN for a harness from the applied
 * `coding-agent-config.json` (as returned by `/api/cc/parts`), falling back to
 * `<catalog>.cap_gateway.coding_default` (Claude Code) or `coding_codex` (Codex)
 * only when no agent default is configured.
 */
export function resolveInstalledHarnessDefaultModel(opts: {
  jobKey: EvalJobKey;
  enabledAgents: ReadonlyArray<HarnessAgentDefaultsInput>;
  modelRows: ReadonlyArray<HarnessModelOption>;
  catalog: string;
}): { fqn: string; pricingDestinationModel: string | null } {
  const agentId = opts.jobKey === 'cap_harbor_codex' ? 'CODING_AGENT_CODEX' : 'CODING_AGENT_CLAUDE_CODE';
  const entry = opts.enabledAgents.find((a) => a.agent === agentId);
  const defs = entry?.defaults ?? {};
  const rawDefault =
    (typeof defs.default_model === 'string' && defs.default_model.trim()) ||
    (typeof defs.default === 'string' && defs.default.trim()) ||
    Object.values(defs)
      .find((d) => typeof d === 'string' && d.trim().length > 0)
      ?.trim() ||
    null;

  const isAdminModelRef = (ref: string): boolean => {
    const stripped = ref.includes('/') ? ref.slice(ref.indexOf('/') + 1) : ref;
    if (
      stripped === 'cap_assistant' ||
      stripped.endsWith('.cap_assistant') ||
      stripped === 'cap_judge' ||
      stripped.endsWith('.cap_judge')
    ) {
      return true;
    }
    const anyRow = opts.modelRows.find((r) => r.fqn === stripped || r.shortName === stripped);
    return Boolean(anyRow?.isAdminOnly);
  };

  const findRow = (ref: string | null): HarnessModelOption | undefined => {
    if (!ref) return undefined;
    const stripped = ref.includes('/') ? ref.slice(ref.indexOf('/') + 1) : ref;
    return opts.modelRows.find(
      (r) =>
        !r.isAdminOnly &&
        r.shortName !== 'cap_assistant' &&
        r.shortName !== 'cap_judge' &&
        (r.fqn === stripped || r.shortName === stripped)
    );
  };

  if (rawDefault && !isAdminModelRef(rawDefault)) {
    const matched = findRow(rawDefault);
    if (matched) {
      return { fqn: matched.fqn, pricingDestinationModel: matched.pricingDestinationModel };
    }
    const cleanCatalog = opts.catalog.trim();
    const normalized = rawDefault.includes('.')
      ? rawDefault
      : cleanCatalog
        ? `${cleanCatalog}.cap_gateway.${rawDefault}`
        : '';
    return { fqn: normalized, pricingDestinationModel: null };
  }

  const fallbackShort = jobDefaultService(opts.jobKey);
  const fallbackRow = findRow(fallbackShort);
  if (fallbackRow) {
    return { fqn: fallbackRow.fqn, pricingDestinationModel: fallbackRow.pricingDestinationModel };
  }
  const cleanCatalog = opts.catalog.trim();
  return {
    fqn: cleanCatalog ? `${cleanCatalog}.cap_gateway.${fallbackShort}` : '',
    pricingDestinationModel: null,
  };
}

/**
 * Human-readable labels naming BOTH arms' real model services (never hiding the
 * underlying model behind bare "current" / "candidate").
 */
export function describeArmModels(opts: {
  target: MeasureCandidateTarget;
  jobKey: EvalJobKey;
  currentModel: string | null | undefined;
}): { currentModelLabel: string; candidateModelLabel: string } {
  const currentNorm = opts.currentModel?.trim() || `job default (${jobDefaultService(opts.jobKey)})`;
  if (opts.target.kind === 'model') {
    return {
      currentModelLabel: currentNorm,
      candidateModelLabel: opts.target.candidateValue.trim(),
    };
  }
  return {
    currentModelLabel: currentNorm,
    candidateModelLabel: `${currentNorm} + ${opts.target.kind} ${opts.target.name}`,
  };
}

export interface PartSkillOption {
  fqn: string;
  skillName: string;
  version: string | null;
  /** Repository/wheel folder path, e.g. `skills/example/v2` */
  folder: string;
  inConfig: boolean;
  inRepoOverlay: boolean;
  declaredTasks?: ReadonlyArray<string>;
}

export interface PartMcpOption {
  fqn: string;
  shortName: string;
  inConfig: boolean;
  declaredTasks?: ReadonlyArray<string>;
}

export interface CurrentSetupSpec {
  model?: string | null;
  /** Currently installed skill folders (normalized via `ucSkillFqnToFolder`) */
  skills?: ReadonlyArray<string>;
  /** Currently installed MCP server FQNs */
  mcpServers?: ReadonlyArray<string>;
  /** Currently configured governed Claude Code subagents directory (optional) */
  subagentsDir?: string | null;
  variant?: string | null;
}

export interface MultiPartArmDraft {
  id: string;
  name: string;
  /** True once user manually edits the arm name so auto-suggest does not overwrite it */
  nameEdited?: boolean;
  /** Optional arm runtime kind: `'default'` inherits harness; `'command'` launches BYO CommandAgent. */
  agent?: 'default' | 'command';
  /** Selected model service FQN (empty string = inherit current model) */
  model: string;
  /** Selected FULL list of skill folders for this arm (e.g. `skills/example/v2`) */
  skills: string[];
  /** Selected FULL list of MCP server FQNs for this arm */
  mcpServers: string[];
  /** Selected governed Claude Code subagents overlay directory (empty string = none / inherit current) */
  subagentsDir?: string;
  /** Selected governed Claude Code lead instructions `.md` file (Claude Code only) */
  instructionsFile?: string;
  /** Selected governed extra Claude Code drop-ins directory (`5[6-9]-*.json`, `56-trial-attribution.json` reserved) */
  claudeDropinsDir?: string;
  /** For `agent: 'command'`: JSON array of argv strings (argv[0] under /opt/ or /usr/local/bin/) */
  commandArgvJson?: string;
  /** For `agent: 'command'`: governed config_dir path */
  commandConfigDir?: string;
  /** For `agent: 'command'`: governed hash-pinned requirements lockfile path */
  commandSetupRequirements?: string;
  /** For `agent: 'command'`: governed air-gapped wheelhouse directory path */
  commandPipFindLinks?: string;
  /** For `agent: 'command'`: newline-separated non-secret KEY=VALUE env entries */
  commandEnvAllowlistRaw?: string;
  /** Optional freeform comma-separated skills override (used when skill checkboxes are absent or for manual additions) */
  skillsExtraRaw?: string;
  /** Optional freeform comma-separated MCP servers override */
  mcpExtraRaw?: string;
}

export interface ChangedPartItem {
  kind: CandidatePartKind | 'subagents' | 'instructions' | 'dropins' | 'byo';
  action: 'change' | 'add' | 'remove';
  /** Normalized value (model FQN, skill folder, MCP FQN, or governed overlay path) */
  value: string;
  /** Short human-readable label (e.g. `coding_opus`, `example`, `docs`, `factory-v1`) */
  label: string;
  /** Compact slug token for auto-suggested arm names (e.g. `opus`, `example`, `docs`, `factory-v1`) */
  slugToken: string;
}

export interface WhatChangedWhatResult {
  arms: MultiPartArmDraft[];
  truncatedNotice: string | null;
}

export interface PartCoverageLookup {
  /** Map from skill FQN, skillName, or `skills/<name>/v<N>` folder -> declared `covers_skills` task names */
  skills?: Readonly<Record<string, ReadonlyArray<string>>>;
  /** Map from MCP FQN or shortName -> declared `covers_mcp_servers` task names */
  mcpServers?: Readonly<Record<string, ReadonlyArray<string>>>;
  /** Optional fallback from the initial MeasureCandidateTarget (preserves legacy callers without a coverage map) */
  targetFallback?: Pick<MeasureCandidateTarget, 'kind' | 'name' | 'candidateValue' | 'declaredTasks'> | null;
}

export function stripHarborModelProvider(rawModel: string | null | undefined): string {
  const trimmed = (rawModel ?? '').trim();
  if (!trimmed) return '';
  const slashIdx = trimmed.indexOf('/');
  return slashIdx >= 0 ? trimmed.slice(slashIdx + 1).trim() : trimmed;
}

export function normalizeSkillList(items: ReadonlyArray<string> | undefined): string[] {
  if (!items || items.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const folder = ucSkillFqnToFolder(raw);
    if (!folder || seen.has(folder)) continue;
    seen.add(folder);
    out.push(folder);
  }
  return out;
}

export function normalizeMcpList(items: ReadonlyArray<string> | undefined): string[] {
  if (!items || items.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const clean = raw.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function splitCsvItems(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function getEffectiveArmSkills(draft: Pick<MultiPartArmDraft, 'skills' | 'skillsExtraRaw'>): string[] {
  return normalizeSkillList([...draft.skills, ...splitCsvItems(draft.skillsExtraRaw)]);
}

export function getEffectiveArmMcpServers(draft: Pick<MultiPartArmDraft, 'mcpServers' | 'mcpExtraRaw'>): string[] {
  return normalizeMcpList([...draft.mcpServers, ...splitCsvItems(draft.mcpExtraRaw)]);
}

function canonicalSortedKey(items: ReadonlyArray<string>): string {
  return Array.from(new Set(items)).sort().join(',');
}

function skillFolderToDisplayName(folder: string): string {
  const m = SKILL_FOLDER_RE.exec(folder.trim());
  if (m) return m[1];
  const last = folder.split('.').pop()?.trim() ?? folder.trim();
  const vm = SKILL_VERSION_SEGMENT_RE.exec(last);
  if (vm) return vm[1];
  return last || folder.trim();
}

function modelFqnToShortName(fqn: string): string {
  const stripped = stripHarborModelProvider(fqn);
  return stripped.split('.').pop()?.trim() || stripped;
}

function mcpFqnToShortName(fqn: string): string {
  return fqn.split('.').pop()?.trim() || fqn.trim();
}

export function subagentsDirToSlug(dirPath: string): string {
  const trimmed = dirPath.trim().replace(/\/+$/, '');
  const seg = trimmed.split('/').pop()?.trim();
  return seg || trimmed;
}

const CLIENT_BYO_SHELL_BASENAMES = new Set([
  'sh',
  'bash',
  'dash',
  'zsh',
  'ksh',
  'csh',
  'tcsh',
  'fish',
  'ash',
  'busybox',
]);
const CLIENT_BYO_SECRET_ENV_SUBSTRINGS = [
  'TOKEN',
  'SECRET',
  'KEY',
  'PASSWORD',
  'PASSWD',
  'CREDENTIAL',
  'AUTH',
  'BEARER',
  'COOKIE',
  'PRIVATE',
] as const;

export function parseEnvAllowlistLines(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

export function validateClientByoCommandArgv(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed)
    return 'BYO command arms require command_argv_json (JSON array with argv[0] under /opt/ or /usr/local/bin/).';
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return 'command_argv_json must be a valid JSON array of non-empty strings.';
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((x) => typeof x === 'string' && x.length > 0)) {
    return 'command_argv_json must be a non-empty JSON array of non-empty strings.';
  }
  const exe = (parsed as string[])[0];
  if (!exe.startsWith('/') || exe.includes('\\') || exe.split('/').includes('..')) {
    return 'command_argv_json argv[0] must be an absolute path under /opt/ or /usr/local/bin/ with no "..".';
  }
  const parts = exe.split('/').filter(Boolean);
  const underOpt = parts.length >= 2 && parts[0] === 'opt';
  const underUsrLocalBin = parts.length >= 4 && parts[0] === 'usr' && parts[1] === 'local' && parts[2] === 'bin';
  if (!underOpt && !underUsrLocalBin) {
    return 'command_argv_json argv[0] must reside under /opt/ or /usr/local/bin/.';
  }
  if (CLIENT_BYO_SHELL_BASENAMES.has(parts[parts.length - 1].toLowerCase())) {
    return 'command_argv_json refuses shell wrappers (sh, bash, etc.).';
  }
  return null;
}

export function extractByoExecutableLabel(rawArgvJson: string | undefined): string {
  if (!rawArgvJson) return 'command';
  try {
    const parsed = JSON.parse(rawArgvJson) as unknown;
    if (Array.isArray(parsed) && typeof parsed[0] === 'string' && parsed[0].trim()) {
      return subagentsDirToSlug(parsed[0]);
    }
  } catch {
    // ignore malformed preview
  }
  return 'command';
}

function toSlugToken(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-');
}

function modelShortToSlugToken(shortName: string): string {
  const compact = shortName.replace(/^coding[_-]/i, '') || shortName;
  return toSlugToken(compact) || toSlugToken(shortName) || 'model';
}

/**
 * Computes the list of individual parts changed by a candidate arm relative to `current`
 * in canonical order: model, then added/removed skills, then added/removed MCP servers.
 */
export function getArmChangedParts(
  draft: Pick<
    MultiPartArmDraft,
    | 'agent'
    | 'model'
    | 'skills'
    | 'mcpServers'
    | 'subagentsDir'
    | 'instructionsFile'
    | 'claudeDropinsDir'
    | 'commandArgvJson'
    | 'commandConfigDir'
    | 'skillsExtraRaw'
    | 'mcpExtraRaw'
  >,
  current: CurrentSetupSpec
): ChangedPartItem[] {
  const changes: ChangedPartItem[] = [];
  const curModel = stripHarborModelProvider(current.model);
  const draftModel = stripHarborModelProvider(draft.model);
  if (draftModel && draftModel !== curModel) {
    const shortName = modelFqnToShortName(draftModel);
    changes.push({
      kind: 'model',
      action: 'change',
      value: draft.model.trim(),
      label: shortName,
      slugToken: modelShortToSlugToken(shortName),
    });
  }

  const curSkills = normalizeSkillList(current.skills);
  const effSkills = getEffectiveArmSkills(draft);
  const curSkillSet = new Set(curSkills);
  const effSkillSet = new Set(effSkills);

  for (const folder of effSkills) {
    if (!curSkillSet.has(folder)) {
      const label = skillFolderToDisplayName(folder);
      changes.push({
        kind: 'skill',
        action: 'add',
        value: folder,
        label,
        slugToken: toSlugToken(label) || 'skill',
      });
    }
  }
  for (const folder of curSkills) {
    if (!effSkillSet.has(folder)) {
      const label = skillFolderToDisplayName(folder);
      changes.push({
        kind: 'skill',
        action: 'remove',
        value: folder,
        label,
        slugToken: toSlugToken(`no-${label}`) || 'no-skill',
      });
    }
  }

  const curMcps = normalizeMcpList(current.mcpServers);
  const effMcps = getEffectiveArmMcpServers(draft);
  const curMcpSet = new Set(curMcps);
  const effMcpSet = new Set(effMcps);

  for (const fqn of effMcps) {
    if (!curMcpSet.has(fqn)) {
      const label = mcpFqnToShortName(fqn);
      changes.push({
        kind: 'mcp',
        action: 'add',
        value: fqn,
        label,
        slugToken: toSlugToken(label) || 'mcp',
      });
    }
  }
  for (const fqn of curMcps) {
    if (!effMcpSet.has(fqn)) {
      const label = mcpFqnToShortName(fqn);
      changes.push({
        kind: 'mcp',
        action: 'remove',
        value: fqn,
        label,
        slugToken: toSlugToken(`no-${label}`) || 'no-mcp',
      });
    }
  }

  const isByo = draft.agent === 'command';
  if (isByo) {
    const exeLabel = extractByoExecutableLabel(draft.commandArgvJson);
    const cfgLabel = draft.commandConfigDir?.trim() ? subagentsDirToSlug(draft.commandConfigDir) : exeLabel;
    changes.push({
      kind: 'byo',
      action: 'change',
      value: draft.commandArgvJson?.trim() || 'command',
      label: `BYO ${cfgLabel}`,
      slugToken: toSlugToken(`byo-${cfgLabel}`) || 'byo',
    });
  } else {
    const curSubagents = (current.subagentsDir ?? '').trim();
    const draftSubagents = (draft.subagentsDir ?? '').trim();
    if (draftSubagents !== curSubagents) {
      if (draftSubagents) {
        const label = subagentsDirToSlug(draftSubagents);
        changes.push({
          kind: 'subagents',
          action: 'add',
          value: draftSubagents,
          label,
          slugToken: toSlugToken(label) || 'subagents',
        });
      } else if (curSubagents) {
        const label = subagentsDirToSlug(curSubagents);
        changes.push({
          kind: 'subagents',
          action: 'remove',
          value: curSubagents,
          label,
          slugToken: toSlugToken(`no-${label}`) || 'no-subagents',
        });
      }
    }

    const draftInstructions = (draft.instructionsFile ?? '').trim();
    if (draftInstructions) {
      const label = subagentsDirToSlug(draftInstructions);
      changes.push({
        kind: 'instructions',
        action: 'add',
        value: draftInstructions,
        label,
        slugToken: toSlugToken(label.replace(/\.md$/i, '')) || 'instructions',
      });
    }
  }

  const draftDropins = (draft.claudeDropinsDir ?? '').trim();
  if (draftDropins) {
    const label = subagentsDirToSlug(draftDropins);
    changes.push({
      kind: 'dropins',
      action: 'add',
      value: draftDropins,
      label,
      slugToken: toSlugToken(label) || 'dropins',
    });
  }

  return changes;
}

/**
 * Formats a candidate arm as `"current setup + changes"` for human-readable review.
 */
export function formatArmSetupSummary(
  draft: Pick<
    MultiPartArmDraft,
    | 'agent'
    | 'model'
    | 'skills'
    | 'mcpServers'
    | 'subagentsDir'
    | 'instructionsFile'
    | 'claudeDropinsDir'
    | 'commandArgvJson'
    | 'commandConfigDir'
    | 'skillsExtraRaw'
    | 'mcpExtraRaw'
  >,
  current: CurrentSetupSpec
): string {
  const changes = getArmChangedParts(draft, current);
  if (changes.length === 0) {
    return 'current setup (no changes)';
  }
  const phrases = changes.map((c) => {
    if (c.kind === 'model') return `model ${c.label}`;
    if (c.kind === 'skill') return c.action === 'add' ? `skill ${c.label}` : `without skill ${c.label}`;
    if (c.kind === 'subagents') return c.action === 'add' ? `subagents ${c.label}` : `without subagents ${c.label}`;
    if (c.kind === 'instructions') return `instructions ${c.label}`;
    if (c.kind === 'dropins') return `dropins ${c.label}`;
    if (c.kind === 'byo') return c.label;
    return c.action === 'add' ? `MCP ${c.label}` : `without MCP ${c.label}`;
  });
  return `current setup + ${phrases.join(' + ')}`;
}

/**
 * Auto-suggests a valid 40-char `[a-z][a-z0-9-]` arm name from the arm's changed parts
 * (for example `opus-example-docs`), avoiding `"current"` and any names in `existingNames`.
 */
export function suggestMultiPartArmName(
  draft: Pick<
    MultiPartArmDraft,
    | 'agent'
    | 'model'
    | 'skills'
    | 'mcpServers'
    | 'subagentsDir'
    | 'instructionsFile'
    | 'claudeDropinsDir'
    | 'commandArgvJson'
    | 'commandConfigDir'
    | 'skillsExtraRaw'
    | 'mcpExtraRaw'
  >,
  current: CurrentSetupSpec,
  existingNames?: ReadonlySet<string>
): string {
  const changes = getArmChangedParts(draft, current);
  const rawJoined = changes
    .map((c) => c.slugToken)
    .filter(Boolean)
    .join('-');
  let slug = toSlugToken(rawJoined);
  if (!slug) {
    slug = 'candidate';
  }
  if (!/^[a-z]/.test(slug)) {
    slug = `arm-${slug}`;
  }
  slug = slug.slice(0, 40).replace(/-+$/, '') || 'candidate';
  if (slug === 'current') {
    slug = 'cand-current';
  }
  if (!existingNames || !existingNames.has(slug)) {
    return slug;
  }
  for (let i = 2; i <= 99; i++) {
    const suffix = `-${i}`;
    const trimmed = slug.slice(0, 40 - suffix.length).replace(/-+$/, '');
    const candidate = `${trimmed || 'arm'}${suffix}`;
    if (!existingNames.has(candidate)) return candidate;
  }
  return `${slug.slice(0, 36).replace(/-+$/, '') || 'arm'}-alt`;
}

/**
 * Builds the initial multi-part arm draft when Measure opens on a target part.
 * Keeps ALL currently installed skills and MCP servers so adding a part never
 * silently drops existing current skills/MCPs under `arms.py:83-84` replace semantics.
 */
export function buildInitialMultiPartArmDraft(
  target: MeasureCandidateTarget,
  current: CurrentSetupSpec,
  id = 'primary-arm'
): MultiPartArmDraft {
  const curSkills = normalizeSkillList(current.skills);
  const curMcps = normalizeMcpList(current.mcpServers);
  const base: MultiPartArmDraft = {
    id,
    name: sanitizeCandidateArmName(target.name),
    nameEdited: false,
    model: '',
    skills: [...curSkills],
    mcpServers: [...curMcps],
    subagentsDir: (current.subagentsDir ?? '').trim(),
    skillsExtraRaw: '',
    mcpExtraRaw: '',
  };
  if (target.kind === 'model') {
    base.model = target.candidateValue.trim();
  } else if (target.kind === 'skill') {
    const folder = ucSkillFqnToFolder(target.candidateValue);
    base.skills = normalizeSkillList([...curSkills, folder]);
  } else if (target.kind === 'mcp') {
    base.mcpServers = normalizeMcpList([...curMcps, target.candidateValue.trim()]);
  }
  return base;
}

/**
 * Builds the exact `EvalArmSpec` for a multi-part arm draft.
 *
 * CRITICAL (`evals/harbor/cap_harbor/arms.py:83-84`): Harbor REPLACES the Job's
 * `skills` / `mcp_servers` lists whenever the key is present in the arm spec.
 * Therefore:
 * - When skills differ from `current.skills`, emits the FULL comma-separated list
 *   (all kept current skills + added skills). When unchanged, OMITS `skills`.
 * - When MCP servers differ from `current.mcpServers`, emits the FULL comma-separated
 *   list (all kept current MCPs + added MCPs). When unchanged, OMITS `mcp_servers`.
 * - When model differs from `current.model`, emits `<provider>/<fqn>`. When unchanged,
 *   OMITS `model`.
 */
export function buildMultiPartArmSpec(
  draft: MultiPartArmDraft,
  current: CurrentSetupSpec,
  jobKey: EvalJobKey = 'cap_harbor_regression'
): EvalArmSpec {
  const spec: EvalArmSpec = { name: draft.name.trim() };

  const curModel = stripHarborModelProvider(current.model);
  const draftModel = stripHarborModelProvider(draft.model);
  if (draftModel && draftModel !== curModel) {
    spec.model = formatHarborModelParam(draft.model, jobKey);
  }

  const curSkills = normalizeSkillList(current.skills);
  const effSkills = getEffectiveArmSkills(draft);
  if (canonicalSortedKey(effSkills) !== canonicalSortedKey(curSkills)) {
    spec.skills = effSkills.join(',');
  }

  const curMcps = normalizeMcpList(current.mcpServers);
  const effMcps = getEffectiveArmMcpServers(draft);
  if (draft.agent !== 'command' && canonicalSortedKey(effMcps) !== canonicalSortedKey(curMcps)) {
    spec.mcp_servers = effMcps.join(',');
  }

  if (draft.agent === 'command') {
    spec.agent = 'command';
    if (draft.commandArgvJson?.trim()) {
      spec.command_argv_json = draft.commandArgvJson.trim();
    }
    if (draft.commandConfigDir?.trim()) {
      spec.command_config_dir = draft.commandConfigDir.trim();
    }
    if (draft.commandSetupRequirements?.trim()) {
      spec.command_setup_requirements = draft.commandSetupRequirements.trim();
    }
    if (draft.commandPipFindLinks?.trim()) {
      spec.command_pip_find_links = draft.commandPipFindLinks.trim();
    }
    const envLines = parseEnvAllowlistLines(draft.commandEnvAllowlistRaw);
    if (envLines.length > 0) {
      spec.command_env_allowlist = envLines;
    }
    if (draft.claudeDropinsDir?.trim()) {
      spec.claude_dropins_dir = draft.claudeDropinsDir.trim();
    }
  } else if (jobKey === 'cap_harbor_regression') {
    const curSubagents = (current.subagentsDir ?? '').trim();
    const draftSubagents = (draft.subagentsDir ?? '').trim();
    if (draftSubagents && draftSubagents !== curSubagents) {
      spec.subagents_dir = draftSubagents;
    }
    if (draft.instructionsFile?.trim()) {
      spec.instructions_file = draft.instructionsFile.trim();
    }
    if (draft.claudeDropinsDir?.trim()) {
      spec.claude_dropins_dir = draft.claudeDropinsDir.trim();
    }
  }

  return spec;
}

/**
 * Preset "What changed what": when 2 or 3 parts differ from `current`, builds
 * Arm 1 = combined change and Arms 2 & 3 = each single part alone (capped at
 * `MAX_EVAL_CANDIDATE_ARMS = 3`). When 3 parts are picked, builds combined +
 * the first 2 singles and returns an explicit `truncatedNotice` explaining the
 * 3-candidate cap and which 3rd part is included in combined only.
 * Returns `null` when fewer than 2 or more than 3 parts are changed.
 */
export function buildWhatChangedWhatPreset(
  combinedDraft: MultiPartArmDraft,
  current: CurrentSetupSpec
): WhatChangedWhatResult | null {
  const changes = getArmChangedParts(combinedDraft, current);
  if (changes.length < 2 || changes.length > 3) {
    return null;
  }

  const curSkills = normalizeSkillList(current.skills);
  const curMcps = normalizeMcpList(current.mcpServers);
  const usedNames = new Set<string>();

  const combinedName = suggestMultiPartArmName(combinedDraft, current, usedNames);
  usedNames.add(combinedName);
  const combinedArm: MultiPartArmDraft = {
    ...combinedDraft,
    id: combinedDraft.id || 'primary-arm',
    name: combinedName,
    nameEdited: false,
    skills: getEffectiveArmSkills(combinedDraft),
    mcpServers: getEffectiveArmMcpServers(combinedDraft),
    skillsExtraRaw: '',
    mcpExtraRaw: '',
  };

  const buildSingleArm = (item: ChangedPartItem, idx: number): MultiPartArmDraft => {
    const single: MultiPartArmDraft = {
      id: `preset-single-${idx + 1}-${item.slugToken}`,
      name: '',
      nameEdited: false,
      model: '',
      skills: [...curSkills],
      mcpServers: [...curMcps],
      subagentsDir: (current.subagentsDir ?? '').trim(),
      skillsExtraRaw: '',
      mcpExtraRaw: '',
    };
    if (item.kind === 'model') {
      single.model = item.value;
    } else if (item.kind === 'skill') {
      single.skills =
        item.action === 'add'
          ? normalizeSkillList([...curSkills, item.value])
          : curSkills.filter((s) => s !== item.value);
    } else if (item.kind === 'mcp') {
      single.mcpServers =
        item.action === 'add' ? normalizeMcpList([...curMcps, item.value]) : curMcps.filter((m) => m !== item.value);
    } else if (item.kind === 'subagents') {
      single.subagentsDir = item.action === 'add' ? item.value : '';
    }
    single.name = suggestMultiPartArmName(single, current, usedNames);
    usedNames.add(single.name);
    return single;
  };

  const firstSingle = buildSingleArm(changes[0], 0);
  const secondSingle = buildSingleArm(changes[1], 1);

  const truncatedNotice =
    changes.length > 2
      ? `Built combined arm plus the first 2 single-part arms (${changes[0].label}, ${changes[1].label}) due to the ${MAX_EVAL_CANDIDATE_ARMS}-candidate limit; ${changes[2].label} is in the combined arm only.`
      : null;

  return {
    arms: [combinedArm, firstSingle, secondSingle],
    truncatedNotice,
  };
}

/**
 * Computes the deduplicated, sorted union of declared `covers_*` benchmark tasks
 * across all changed parts in a candidate arm.
 */
export function computeArmDeclaredCoverage(
  draft: Pick<MultiPartArmDraft, 'model' | 'skills' | 'mcpServers' | 'subagentsDir' | 'skillsExtraRaw' | 'mcpExtraRaw'>,
  current: CurrentSetupSpec,
  lookup: PartCoverageLookup
): string[] {
  const tasks = new Set<string>();
  const changes = getArmChangedParts(draft, current);
  const fb = lookup.targetFallback;

  for (const item of changes) {
    if (item.kind === 'skill') {
      const fromMap =
        lookup.skills?.[item.value] ??
        lookup.skills?.[item.label] ??
        Object.entries(lookup.skills ?? {}).find(([k]) => ucSkillFqnToFolder(k) === item.value)?.[1];
      if (fromMap) {
        for (const t of fromMap) {
          if (t.trim()) tasks.add(t.trim());
        }
      }
      if (
        fb &&
        fb.kind === 'skill' &&
        (ucSkillFqnToFolder(fb.candidateValue) === item.value || fb.name === item.label)
      ) {
        for (const t of fb.declaredTasks) {
          if (t.trim()) tasks.add(t.trim());
        }
      }
    } else if (item.kind === 'mcp') {
      const fromMap = lookup.mcpServers?.[item.value] ?? lookup.mcpServers?.[item.label];
      if (fromMap) {
        for (const t of fromMap) {
          if (t.trim()) tasks.add(t.trim());
        }
      }
      if (fb && fb.kind === 'mcp' && (fb.candidateValue.trim() === item.value || fb.name === item.label)) {
        for (const t of fb.declaredTasks) {
          if (t.trim()) tasks.add(t.trim());
        }
      }
    } else if (item.kind === 'model') {
      if (
        fb &&
        fb.kind === 'model' &&
        (stripHarborModelProvider(fb.candidateValue) === stripHarborModelProvider(item.value) || fb.name === item.label)
      ) {
        for (const t of fb.declaredTasks) {
          if (t.trim()) tasks.add(t.trim());
        }
      }
    }
  }

  return Array.from(tasks).sort();
}

/**
 * Computes the union of declared `covers_*` tasks across all candidate arms.
 */
export function computeCandidatesDeclaredCoverage(
  drafts: ReadonlyArray<
    Pick<MultiPartArmDraft, 'model' | 'skills' | 'mcpServers' | 'subagentsDir' | 'skillsExtraRaw' | 'mcpExtraRaw'>
  >,
  current: CurrentSetupSpec,
  lookup: PartCoverageLookup
): { declaredTasks: string[]; declaredTaskCount: number } {
  const union = new Set<string>();
  for (const draft of drafts) {
    for (const task of computeArmDeclaredCoverage(draft, current, lookup)) {
      union.add(task);
    }
  }
  const declaredTasks = Array.from(union).sort();
  return { declaredTasks, declaredTaskCount: declaredTasks.length };
}

/**
 * Builds the candidate arm spec matching both `server/actions/broker.ts`
 * (`EvalArmSpec`) and `evals/harbor/cap_harbor/arms.py` (`parse`).
 * `skills` and `mcp_servers` are comma-separated strings (never arrays), and
 * skill FQNs are converted to `skills/<name>/v<N>` wheel folders.
 */
export function buildCandidateArmSpec(
  target: MeasureCandidateTarget,
  jobKey: EvalJobKey = 'cap_harbor_regression'
): EvalArmSpec {
  const name = sanitizeCandidateArmName(target.name);
  if (target.kind === 'model') {
    const model = formatHarborModelParam(target.candidateValue, jobKey);
    return { name, model };
  }
  if (target.kind === 'mcp') {
    return { name, mcp_servers: target.candidateValue.trim() };
  }
  return { name, skills: ucSkillFqnToFolder(target.candidateValue) };
}

export function suiteRoleMismatchReason(suiteInfo: BenchmarkSuiteSummary | null, role: EvalSuiteRole): string | null {
  const profile = suiteInfo?.profile ?? null;
  if (profile?.raw_suite_role && !profile.suite_role) {
    return `Profile declares unrecognized suite_role "${profile.raw_suite_role}".`;
  }
  if (profile?.suite_role && profile.suite_role !== role) {
    return `Profile declares suite_role "${profile.raw_suite_role ?? profile.suite_role}", which cannot be tagged as "${role}".`;
  }
  if (role === 'value' && profile?.suite_role !== 'value') {
    return 'Value slot requires a suite whose .profile.yaml declares suite_role: value.';
  }
  return null;
}

export function filterSuitesForRole(
  suites: ReadonlyArray<BenchmarkSuiteSummary>,
  role: EvalSuiteRole,
  excludePaths: ReadonlySet<string> = new Set()
): BenchmarkSuiteSummary[] {
  return suites.filter((s) => !excludePaths.has(s.suitePath) && suiteRoleMismatchReason(s, role) === null);
}

export interface MeasureProposeRequest {
  action_name: 'launch_eval_run';
  params: {
    job_key: EvalJobKey;
    suite: string;
    suites?: SuiteLaunchSpec[];
    pre_registered_claim?: EvalPreRegisteredClaim;
    arms: EvalArmSpec[];
    attempts: number;
    n_concurrent: number;
    model?: string;
    subagents_dir?: string;
    variant?: string;
    reason?: string;
  };
}

export function makeUniqueCandidateArmName(rawName: string, existingNames: ReadonlySet<string>): string {
  const base = sanitizeCandidateArmName(rawName);
  if (!existingNames.has(base)) return base;
  for (let i = 2; i <= 99; i++) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, 40 - suffix.length)}${suffix}`;
    if (!existingNames.has(candidate)) return candidate;
  }
  return `${base.slice(0, 36)}-alt`;
}

function canonicalizeArmSpecSetup(
  arm: EvalArmSpec,
  current?: CurrentSetupSpec
): {
  changedFromCurrent: boolean;
  signature: string;
} {
  const curModel = current?.model ? stripHarborModelProvider(current.model) : undefined;
  const curSkills = current?.skills !== undefined ? canonicalSortedKey(normalizeSkillList(current.skills)) : undefined;
  const curMcps =
    current?.mcpServers !== undefined ? canonicalSortedKey(normalizeMcpList(current.mcpServers)) : undefined;
  const curVariant = current?.variant !== undefined ? (current.variant ?? '').trim() : undefined;
  const curSubagents = current?.subagentsDir !== undefined ? (current.subagentsDir ?? '').trim() : undefined;

  const armAgent = arm.agent?.trim();
  const armModel = arm.model !== undefined ? stripHarborModelProvider(arm.model) : undefined;
  const armSkills =
    arm.skills !== undefined ? canonicalSortedKey(normalizeSkillList(splitCsvItems(arm.skills))) : undefined;
  const armMcps =
    arm.mcp_servers !== undefined ? canonicalSortedKey(normalizeMcpList(splitCsvItems(arm.mcp_servers))) : undefined;
  const armVariant = arm.variant !== undefined ? arm.variant.trim() : undefined;
  const armSubagents = arm.subagents_dir !== undefined ? arm.subagents_dir.trim() : undefined;
  const armInstructions = arm.instructions_file?.trim();
  const armDropins = arm.claude_dropins_dir?.trim();
  const armCmdArgv = arm.command_argv_json?.trim();
  const armCmdReqs = arm.command_setup_requirements?.trim();
  const armCmdLinks = arm.command_pip_find_links?.trim();
  const armCmdCfg = arm.command_config_dir?.trim();
  const armCmdEnv = arm.command_env_allowlist ? [...arm.command_env_allowlist].sort().join('\0') : undefined;

  const modelChanged = armModel !== undefined && (curModel === undefined ? Boolean(armModel) : armModel !== curModel);
  const skillsChanged = armSkills !== undefined && (curSkills === undefined ? true : armSkills !== curSkills);
  const mcpChanged = armMcps !== undefined && (curMcps === undefined ? true : armMcps !== curMcps);
  const variantChanged =
    armVariant !== undefined && (curVariant === undefined ? Boolean(armVariant) : armVariant !== curVariant);
  const subagentsChanged =
    armSubagents !== undefined && (curSubagents === undefined ? Boolean(armSubagents) : armSubagents !== curSubagents);
  const byoOrExtraChanged = Boolean(
    armAgent === 'command' ||
      armInstructions ||
      armDropins ||
      armCmdArgv ||
      armCmdReqs ||
      armCmdLinks ||
      armCmdCfg ||
      armCmdEnv
  );

  const effModel = armModel !== undefined ? armModel : (curModel ?? '__inherit_model__');
  const effSkills = armSkills !== undefined ? armSkills : (curSkills ?? '__inherit_skills__');
  const effMcps = armMcps !== undefined ? armMcps : (curMcps ?? '__inherit_mcp__');
  const effVariant = armVariant !== undefined ? armVariant : (curVariant ?? '__inherit_variant__');
  const effSubagents = armSubagents !== undefined ? armSubagents : (curSubagents ?? '__inherit_subagents__');

  return {
    changedFromCurrent:
      modelChanged || skillsChanged || mcpChanged || variantChanged || subagentsChanged || byoOrExtraChanged,
    signature: JSON.stringify([
      armAgent ?? '__default_agent__',
      effModel,
      effSkills,
      effMcps,
      effVariant,
      effSubagents,
      armInstructions ?? '',
      armDropins ?? '',
      armCmdArgv ?? '',
      armCmdReqs ?? '',
      armCmdLinks ?? '',
      armCmdCfg ?? '',
      armCmdEnv ?? '',
    ]),
  };
}

export function validateCandidateArmSpecs(arms: ReadonlyArray<EvalArmSpec>, current?: CurrentSetupSpec): string | null {
  if (arms.length > MAX_EVAL_CANDIDATE_ARMS) {
    return `At most ${MAX_EVAL_CANDIDATE_ARMS} candidate arms are allowed (${1 + MAX_EVAL_CANDIDATE_ARMS} arms total including current).`;
  }
  const seenNames = new Set<string>();
  const seenSetups = new Map<string, string>();
  for (const arm of arms) {
    const clean = arm.name.trim();
    if (!clean || !/^[a-z][a-z0-9-]{0,39}$/.test(clean) || clean === 'current') {
      return `Invalid candidate arm name "${arm.name}". Use lowercase letters, digits, and hyphens (not "current").`;
    }
    if (seenNames.has(clean)) {
      return `Duplicate candidate arm name "${clean}". Give each candidate arm a distinct name.`;
    }
    seenNames.add(clean);
    if (arm.agent === 'command') {
      const argvErr = validateClientByoCommandArgv(arm.command_argv_json ?? '');
      if (argvErr) return `Candidate arm "${clean}": ${argvErr}`;
      if (arm.subagents_dir || arm.instructions_file) {
        return `Candidate arm "${clean}": subagents_dir and instructions_file cannot be used with agent="command".`;
      }
      for (const entry of arm.command_env_allowlist ?? []) {
        const eqIdx = entry.indexOf('=');
        if (eqIdx <= 0) {
          return `Candidate arm "${clean}": command_env_allowlist entries must be KEY=VALUE.`;
        }
        const key = entry.slice(0, eqIdx).trim();
        if (CLIENT_BYO_SECRET_ENV_SUBSTRINGS.some((sub) => key.toUpperCase().includes(sub))) {
          return `Candidate arm "${clean}": command_env_allowlist refuses secret/credential variable "${key}".`;
        }
      }
    } else if (
      arm.command_argv_json ||
      arm.command_config_dir ||
      arm.command_setup_requirements ||
      arm.command_pip_find_links ||
      (arm.command_env_allowlist && arm.command_env_allowlist.length > 0)
    ) {
      return `Candidate arm "${clean}": command_* fields require agent="command".`;
    }
  }
  for (const arm of arms) {
    const clean = arm.name.trim();
    const canon = canonicalizeArmSpecSetup(arm, current);
    if (!canon.changedFromCurrent) {
      return `Candidate arm "${clean}" is identical to current — this arm changes nothing.`;
    }
    const priorName = seenSetups.get(canon.signature);
    if (priorName) {
      return `Candidate arms "${priorName}" and "${clean}" have the same setup. Make each candidate arm distinct.`;
    }
    seenSetups.set(canon.signature, clean);
  }
  return null;
}

/**
 * Builds the exact JSON body sent to `POST /api/cc/actions/prepare` (and
 * validated by `validatePrepareRequest` in `server/actions/broker.ts`).
 */
export function buildMeasureProposeRequest(opts: {
  target: MeasureCandidateTarget;
  jobKey: EvalJobKey;
  suite: string;
  suites?: ReadonlyArray<SuiteLaunchSpec>;
  preRegisteredClaim?: EvalPreRegisteredClaim;
  attempts: number;
  nConcurrent: number;
  currentModel?: string | null;
  candidateArms?: ReadonlyArray<EvalArmSpec>;
  extraArms?: ReadonlyArray<EvalArmSpec>;
  variant?: string | null;
  reason?: string | null;
}): MeasureProposeRequest {
  const allArms =
    opts.candidateArms && opts.candidateArms.length > 0
      ? opts.candidateArms.slice(0, MAX_EVAL_CANDIDATE_ARMS)
      : [buildCandidateArmSpec(opts.target, opts.jobKey), ...(opts.extraArms ?? [])].slice(0, MAX_EVAL_CANDIDATE_ARMS);
  const formattedModel = opts.currentModel?.trim() ? formatHarborModelParam(opts.currentModel, opts.jobKey) : undefined;
  const groupSuites = opts.suites && opts.suites.length > 0 ? [...opts.suites] : undefined;
  const cleanVariant = opts.variant?.trim() || undefined;
  const cleanReason = opts.reason?.trim() || undefined;
  return {
    action_name: 'launch_eval_run',
    params: {
      job_key: opts.jobKey,
      suite: groupSuites ? groupSuites[0].suite : opts.suite,
      ...(groupSuites ? { suites: groupSuites } : {}),
      ...(groupSuites && opts.preRegisteredClaim ? { pre_registered_claim: opts.preRegisteredClaim } : {}),
      arms: allArms,
      attempts: opts.attempts,
      n_concurrent: opts.nConcurrent,
      ...(formattedModel ? { model: formattedModel } : {}),
      ...(cleanVariant ? { variant: cleanVariant } : {}),
      ...(cleanReason ? { reason: cleanReason } : {}),
    },
  };
}

const CANONICAL_CLI_ROLE_ORDER: Record<SuiteLaunchSpec['role'], number> = {
  value: 0,
  guard: 1,
  diagnostic: 2,
};

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function resolveCliJobId(selectedJobId: string | null | undefined): number | string {
  const raw = typeof selectedJobId === 'string' ? selectedJobId.trim() : '';
  if (!/^\d+$/.test(raw)) return '<job_id>';
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : '<job_id>';
}

/**
 * Builds the 1-click CLI command(s) (`databricks jobs run-now`) using the
 * exact same arm spec (`skills` / `mcp_servers` as comma-separated strings, and
 * skill FQNs mapped to `skills/<name>/v<N>`), plus measurement-group parameters
 * when `suites` is non-empty, strict numeric `job_id` guarding, and POSIX
 * single-quote shell escaping.
 */
export function buildMeasureCliCommand(opts: {
  target: MeasureCandidateTarget;
  jobKey: EvalJobKey;
  selectedJobId: string | null;
  suite: string;
  suites?: ReadonlyArray<SuiteLaunchSpec>;
  preRegisteredClaim?: EvalPreRegisteredClaim;
  measurementGroupId?: string | null;
  attempts: number;
  nConcurrent: number;
  currentModel?: string | null;
  candidateArms?: ReadonlyArray<EvalArmSpec>;
  extraArms?: ReadonlyArray<EvalArmSpec>;
  variant?: string | null;
}): string {
  const allArms =
    opts.candidateArms && opts.candidateArms.length > 0
      ? opts.candidateArms.slice(0, MAX_EVAL_CANDIDATE_ARMS)
      : [buildCandidateArmSpec(opts.target, opts.jobKey), ...(opts.extraArms ?? [])].slice(0, MAX_EVAL_CANDIDATE_ARMS);
  const jobIdPlaceholder = resolveCliJobId(opts.selectedJobId);
  const formattedModel = opts.currentModel?.trim() ? formatHarborModelParam(opts.currentModel, opts.jobKey) : undefined;
  const cleanVariant = opts.variant?.trim() || undefined;
  const sharedParams: Record<string, string> = {
    ...(formattedModel ? { model: formattedModel } : {}),
    ...(cleanVariant ? { variant: cleanVariant } : {}),
    attempts: String(opts.attempts),
    n_concurrent: String(opts.nConcurrent),
    ...(allArms.length > 0 ? { arms: JSON.stringify(allArms) } : {}),
  };

  const renderOne = (jobParams: Record<string, string>): string => {
    const jsonPayload = JSON.stringify({
      job_id: jobIdPlaceholder,
      job_parameters: jobParams,
    });
    return `databricks jobs run-now --json ${shellSingleQuote(jsonPayload)} --no-wait`;
  };

  if (opts.suites && opts.suites.length > 0) {
    const orderedSuites = [...opts.suites].sort(
      (a, b) => CANONICAL_CLI_ROLE_ORDER[a.role] - CANONICAL_CLI_ROLE_ORDER[b.role]
    );
    const roster = Array.from(new Set(orderedSuites.map((s) => s.role))).join(',');
    const groupId = opts.measurementGroupId?.trim() || '<measurement_group_id>';
    const claim: EvalPreRegisteredClaim = opts.preRegisteredClaim ?? 'better';
    return orderedSuites
      .map((spec) =>
        renderOne({
          suite: spec.suite,
          ...sharedParams,
          measurement_group: groupId,
          measurement_group_roles: roster,
          suite_role: spec.role,
          launch_mode: 'measure_first',
          pre_registered_claim: claim,
        })
      )
      .join('\n');
  }

  return renderOne({
    suite: opts.suite,
    ...sharedParams,
  });
}
