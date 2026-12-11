/**
 * Configuration-version display, diff, and popover helpers for next7 Evals.
 *
 * The SQL query (`config/queries/eval_config_versions.obo.sql`) is the single source of truth
 * for the 10-field SHA-256 `config_fingerprint` (`sha2(to_json(named_struct(...)), 256)`).
 * Client and shared code read `config_fingerprint` directly from query rows — never re-hashing.
 */

export const CONFIG_FINGERPRINT_FIELDS = [
  'harness',
  'harness_version',
  'model',
  'configured_primary_model',
  'reasoning_effort',
  'skills',
  'mcp_servers',
  'policy_digest',
  'variant',
  'kit_commit',
] as const;

export type ConfigDiffField = (typeof CONFIG_FINGERPRINT_FIELDS)[number];

export interface ConfigSnapshot {
  harness: string;
  harness_version: string;
  model: string;
  configured_primary_model: string;
  reasoning_effort: string;
  skills: readonly string[];
  mcp_servers: readonly string[];
  policy_digest: string;
  variant: string;
  kit_commit: string;
}

export interface ConfigVersionRow extends ConfigSnapshot {
  run_id: string;
  measurement_id: string;
  is_reference: boolean;
  config_fingerprint: string;
  first_seen_at: string | null;
  first_seen_date: string | null;
  measurement_count: number;
  suite_digest: string | null;
  run_started_at: string | null;
  baseline_config_fingerprint: string | null;
  diff_fields: readonly string[];
  config_version_name: string;
}

export interface ConfigPopoverFieldRow {
  field: ConfigDiffField;
  label: string;
  value: string;
  differsFromBaseline: boolean;
}

export interface ConfigPopoverModel {
  versionName: string;
  fingerprint: string;
  shortFingerprint: string;
  firstSeenAt: string | null;
  firstSeenDate: string | null;
  measurementCount: number;
  diffFields: ConfigDiffField[];
  rows: ConfigPopoverFieldRow[];
}

function normStr(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normSortedArray(values: readonly string[] | null | undefined): string[] {
  if (!values || !Array.isArray(values)) return [];
  return Array.from(values, (v) => String(v)).sort();
}

export function normalizeConfigSnapshot(input: Partial<ConfigSnapshot>): ConfigSnapshot {
  return {
    harness: normStr(input.harness),
    harness_version: normStr(input.harness_version),
    model: normStr(input.model),
    configured_primary_model: normStr(input.configured_primary_model),
    reasoning_effort: normStr(input.reasoning_effort),
    skills: normSortedArray(input.skills),
    mcp_servers: normSortedArray(input.mcp_servers),
    policy_digest: normStr(input.policy_digest),
    variant: normStr(input.variant),
    kit_commit: normStr(input.kit_commit),
  };
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Returns the exact subset of the 10 fingerprint fields that differ between two snapshots. */
export function diffConfigSnapshots(
  candidate: Partial<ConfigSnapshot>,
  baseline: Partial<ConfigSnapshot>
): ConfigDiffField[] {
  const c = normalizeConfigSnapshot(candidate);
  const b = normalizeConfigSnapshot(baseline);
  const diffs: ConfigDiffField[] = [];
  for (const field of CONFIG_FINGERPRINT_FIELDS) {
    if (field === 'skills' || field === 'mcp_servers') {
      if (!arraysEqual(c[field], b[field])) diffs.push(field);
    } else if (c[field] !== b[field]) {
      diffs.push(field);
    }
  }
  return diffs;
}

const HARNESS_DISPLAY_MAP: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  'gemini-cli': 'Gemini CLI',
  'cursor-agent': 'Cursor Agent',
  'copilot-cli': 'Copilot CLI',
  opencode: 'OpenCode',
  kilo: 'Kilo',
  pi: 'Pi',
};

export function formatHarnessDisplay(harness: string | null | undefined): string {
  const clean = normStr(harness);
  if (!clean) return 'Unknown harness';
  return HARNESS_DISPLAY_MAP[clean.toLowerCase()] ?? clean;
}

export function formatModelShort(
  configuredPrimaryModel: string | null | undefined,
  model: string | null | undefined
): string {
  const configured = normStr(configuredPrimaryModel);
  if (configured) {
    const seg = configured.split('/').pop()?.trim();
    if (seg) return seg;
  }
  const raw = normStr(model);
  if (raw) {
    const seg = raw.split('.').pop()?.trim();
    if (seg) return seg;
  }
  return 'Unknown model';
}

const DIFF_FIELD_SHORT_LABELS: Record<ConfigDiffField, string> = {
  harness: 'harness',
  harness_version: 'harness version',
  model: 'model',
  configured_primary_model: 'primary model',
  reasoning_effort: 'reasoning',
  skills: 'skill',
  mcp_servers: 'MCP',
  policy_digest: 'policy',
  variant: 'variant',
  kit_commit: 'kit commit',
};

const POPOVER_FIELD_LABELS: Record<ConfigDiffField, string> = {
  harness: 'Harness',
  harness_version: 'Harness version',
  model: 'Model endpoint',
  configured_primary_model: 'Primary model',
  reasoning_effort: 'Reasoning effort',
  skills: 'Skills',
  mcp_servers: 'MCP servers',
  policy_digest: 'Policy digest',
  variant: 'Variant',
  kit_commit: 'Kit commit',
};

export function formatConfigDiffLabel(field: ConfigDiffField): string {
  return DIFF_FIELD_SHORT_LABELS[field];
}

export function isConfigDiffField(value: string): value is ConfigDiffField {
  return (CONFIG_FINGERPRINT_FIELDS as readonly string[]).includes(value);
}

/**
 * Formats the content-based configuration-version name matching `eval_config_versions.obo.sql`:
 * derived strictly from the configuration's own contents (harness · model · firstSeenDate, plus
 * skills / non-default reasoning effort / variant), never from its diff vs one baseline.
 */
export function formatConfigVersionName(
  snapshot: Partial<ConfigSnapshot>,
  opts: {
    firstSeenDate?: string | null;
  } = {}
): string {
  const norm = normalizeConfigSnapshot(snapshot);
  const harnessLabel = formatHarnessDisplay(norm.harness);
  const modelLabel = formatModelShort(norm.configured_primary_model, norm.model);
  const base = [harnessLabel, modelLabel, opts.firstSeenDate?.trim() ?? ''].filter(Boolean).join(' · ');

  const extras: string[] = [];
  if (norm.skills.length > 0) {
    const shortSkills = norm.skills.map((sk) => sk.split('@')[0]).filter(Boolean);
    if (shortSkills.length > 0) extras.push(shortSkills.join(', '));
  }
  const effortLower = norm.reasoning_effort.toLowerCase();
  if (effortLower && effortLower !== 'default' && effortLower !== 'medium') {
    extras.push(`reasoning:${norm.reasoning_effort}`);
  }
  const variantLower = norm.variant.toLowerCase();
  if (variantLower && variantLower !== 'default' && !(norm.skills.length > 0 && variantLower.startsWith('arm:'))) {
    extras.push(norm.variant);
  }

  return extras.length > 0 ? `${base} + ${extras.join(', ')}` : base;
}

/**
 * Mirrors SQL `fingerprint_named`: guarantees distinct `config_fingerprint` values never share a
 * `config_version_name` by appending ` · #<fp6>` whenever two distinct fingerprints share a base name.
 */
export function assignUniqueConfigVersionNames(
  rows: ReadonlyArray<Partial<ConfigSnapshot> & { config_fingerprint: string; first_seen_date?: string | null }>
): Map<string, string> {
  const baseByFp = new Map<string, string>();
  for (const r of rows) {
    const fp = r.config_fingerprint.trim();
    if (!fp || baseByFp.has(fp)) continue;
    baseByFp.set(fp, formatConfigVersionName(r, { firstSeenDate: r.first_seen_date }));
  }
  const counts = new Map<string, number>();
  for (const name of baseByFp.values()) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const resolved = new Map<string, string>();
  for (const [fp, baseName] of baseByFp.entries()) {
    resolved.set(fp, (counts.get(baseName) ?? 0) > 1 ? `${baseName} · #${fp.slice(0, 6)}` : baseName);
  }
  return resolved;
}

export function buildConfigVersionMap(rows: readonly ConfigVersionRow[]): Map<string, ConfigVersionRow> {
  const map = new Map<string, ConfigVersionRow>();
  for (const row of rows) {
    if (row.run_id) map.set(row.run_id, row);
  }
  return map;
}

function formatPopoverValue(field: ConfigDiffField, snapshot: ConfigSnapshot): string {
  if (field === 'skills' || field === 'mcp_servers') {
    const list = snapshot[field];
    return list.length > 0 ? list.join(', ') : 'None';
  }
  const raw = snapshot[field];
  if (!raw) return 'Default';
  if (field === 'policy_digest' || field === 'kit_commit') {
    return raw.length > 12 ? raw.slice(0, 12) : raw;
  }
  return raw;
}

/**
 * Builds the 10-field popover / detail-page model for a configuration version,
 * ready for both the list ConfigPopover and measurement detail page (Austin decision #4).
 */
export function buildConfigPopoverModel(
  row: ConfigVersionRow,
  baselineRow?: ConfigVersionRow | null
): ConfigPopoverModel {
  const norm = normalizeConfigSnapshot(row);
  const fingerprint = row.config_fingerprint?.trim() ?? '';
  const computedDiffs = baselineRow
    ? diffConfigSnapshots(norm, baselineRow)
    : (row.diff_fields ?? []).filter(isConfigDiffField);
  const diffSet = new Set<ConfigDiffField>(computedDiffs);

  return {
    versionName:
      row.config_version_name?.trim() ||
      formatConfigVersionName(norm, {
        firstSeenDate: row.first_seen_date,
      }),
    fingerprint,
    shortFingerprint: fingerprint.slice(0, 12),
    firstSeenAt: row.first_seen_at ?? null,
    firstSeenDate: row.first_seen_date ?? null,
    measurementCount: Number.isFinite(row.measurement_count) ? row.measurement_count : 1,
    diffFields: computedDiffs,
    rows: CONFIG_FINGERPRINT_FIELDS.map((field) => ({
      field,
      label: POPOVER_FIELD_LABELS[field],
      value: formatPopoverValue(field, norm),
      differsFromBaseline: diffSet.has(field),
    })),
  };
}
