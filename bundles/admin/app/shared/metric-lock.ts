// Shared metric-declaration canonicalization (exact parity with evals/harbor/gate.py:canonical_metric_spec_sha256),
// suite metric lock state machine, and metric-version change detection (next5 Queue Item 6).
//
// Zero Node-only imports so this module runs identically in both the Express server and the Vite browser bundle.

export type MetricKind = 'gating' | 'side' | 'continuous';
export type MetricDirection = 'higher_is_better' | 'lower_is_better';

export const METRIC_KINDS = new Set<MetricKind>(['gating', 'side', 'continuous']);
export const METRIC_DIRECTIONS = new Set<MetricDirection>(['higher_is_better', 'lower_is_better']);
export const METRIC_UNIT_MAX_CHARS = 16;

export const PROMOTE_BASELINE_LOCK_NOTICE =
  "Promoting to accepted baseline locks this suite's metric declarations. Any later change to a metric declaration creates a new metric version with its own history.";

export const DISCARD_DRAFT_BASELINE_LABEL = 'Discard draft baseline & edit metrics';

export interface NormalizedMetricDeclaration {
  kind: MetricKind;
  direction: MetricDirection;
  range_min: number;
  range_max: number;
  unit: string | null;
}

export interface LockedMetricDeclaration {
  metricName: string;
  kind: MetricKind;
  direction: MetricDirection;
  rangeMin: number;
  rangeMax: number;
  unit: string | null;
  metricSpecSha256: string;
}

export type SuiteMetricLockStatus = 'unlocked' | 'locked_baseline_unlinked' | 'locked_change_set';

export interface SuiteMetricLockSummary {
  status: SuiteMetricLockStatus;
  locked: boolean;
  canDiscardDraftBaseline: boolean;
  acceptedBaselineRunIds: string[];
  draftBaselineChangeIds: string[];
  linkedChangeIds: string[];
  lockedMetrics: LockedMetricDeclaration[];
  summaryText: string;
}

export interface LockedMetricChangeItem {
  metricName: string;
  outcome: 'editable_in_place' | 'unchanged' | 'new_metric_version';
  suggestedVersionName: string | null;
  previousSpecSha256: string | null;
  newSpecSha256: string;
  message: string;
}

export interface LockedMetricChangeEvaluation {
  requiresNewVersion: boolean;
  changes: LockedMetricChangeItem[];
  notice: string | null;
}

// ---- Pure FIPS 180-4 SHA-256 over UTF-8 strings (browser + Node identical, zero dependencies) ----

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

export function sha256Utf8Hex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, '0')).join('');
}

// ---- Metric declaration canonicalization (parity with evals/harbor/gate.py:260-330) ----

const FORBIDDEN_UNIT_UNICODE_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}]/u;

export function validateMetricUnit(unit: unknown): string | null {
  if (unit === null || unit === undefined) return null;
  if (typeof unit !== 'string') {
    throw new Error(`metric unit must be a string or null, got ${typeof unit}`);
  }
  if (FORBIDDEN_UNIT_UNICODE_RE.test(unit)) {
    throw new Error('metric unit contains control or format Unicode characters');
  }
  const cleaned = unit.trim();
  if (!cleaned) {
    throw new Error('metric unit must not be empty or whitespace-only (use null for unitless)');
  }
  if (Array.from(cleaned).length > METRIC_UNIT_MAX_CHARS) {
    throw new Error(`metric unit exceeds ${METRIC_UNIT_MAX_CHARS} characters`);
  }
  return cleaned;
}

export function normalizeMetricDeclaration(
  raw: Record<string, unknown> | null | undefined
): NormalizedMetricDeclaration {
  const entry = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawKind = entry.kind === undefined ? 'gating' : entry.kind;
  if (typeof rawKind !== 'string' || !METRIC_KINDS.has(rawKind as MetricKind)) {
    throw new Error(`metric kind must be one of continuous, gating, side; got ${JSON.stringify(rawKind)}`);
  }
  const kind = rawKind as MetricKind;

  const rawDir = entry.direction === undefined ? 'higher_is_better' : entry.direction;
  if (typeof rawDir !== 'string' || !METRIC_DIRECTIONS.has(rawDir as MetricDirection)) {
    throw new Error(`metric direction must be higher_is_better or lower_is_better; got ${JSON.stringify(rawDir)}`);
  }
  const direction = rawDir as MetricDirection;

  let lo = 0;
  let hi = 1;
  if ('range' in entry && entry.range !== undefined && entry.range !== null) {
    const rng = entry.range;
    if (!Array.isArray(rng) || rng.length !== 2) {
      throw new Error('metric range must be a 2-element [min, max] array');
    }
    if (typeof rng[0] !== 'number' || typeof rng[1] !== 'number') {
      throw new Error('metric range bounds must be finite numbers');
    }
    lo = rng[0];
    hi = rng[1];
  } else if ('range_min' in entry || 'range_max' in entry) {
    const rLo = entry.range_min;
    const rHi = entry.range_max;
    if (typeof rLo !== 'number' || typeof rHi !== 'number') {
      throw new Error('metric range_min/range_max must both be finite numbers');
    }
    lo = rLo;
    hi = rHi;
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || !(lo < hi)) {
    throw new Error(`metric range must satisfy finite min < max, got [${String(lo)}, ${String(hi)}]`);
  }

  const unit = validateMetricUnit(entry.unit);
  return {
    kind,
    direction,
    range_min: lo,
    range_max: hi,
    unit,
  };
}

/**
 * Matches Python 3's `json.dumps(float(v))` (CPython shortest round-trip repr) for all finite numbers:
 * - switches to scientific notation (`e+NN` / `e-NN`, 2-digit zero-padded exponent) when `0 < |v| < 1e-4` or `|v| >= 1e16`;
 * - appends `.0` to fixed-point integers (`0` -> `"0.0"`, `1000` -> `"1000.0"`).
 */
export function formatPythonFloatJson(value: number): string {
  const normalized = Object.is(value, -0) ? 0 : value;
  const abs = Math.abs(normalized);
  if (abs === 0) return '0.0';

  const sign = normalized < 0 ? '-' : '';
  const absStr = String(abs);

  if (abs < 1e-4 || abs >= 1e16) {
    let digits: string;
    let exp: number;
    const eIdx = absStr.search(/[eE]/);
    if (eIdx !== -1) {
      const mant = absStr.slice(0, eIdx);
      const baseExp = Number.parseInt(absStr.slice(eIdx + 1), 10);
      const dotIdx = mant.indexOf('.');
      const rawDigits = dotIdx === -1 ? mant : mant.slice(0, dotIdx) + mant.slice(dotIdx + 1);
      const firstNonZero = rawDigits.search(/[1-9]/);
      const intLen = dotIdx === -1 ? mant.length : dotIdx;
      digits = rawDigits.slice(firstNonZero).replace(/0+$/, '');
      exp = baseExp + (intLen - 1 - firstNonZero);
    } else {
      const dotIdx = absStr.indexOf('.');
      const rawDigits = dotIdx === -1 ? absStr : absStr.slice(0, dotIdx) + absStr.slice(dotIdx + 1);
      const firstNonZero = rawDigits.search(/[1-9]/);
      const intLen = dotIdx === -1 ? absStr.length : dotIdx;
      digits = rawDigits.slice(firstNonZero).replace(/0+$/, '');
      exp = intLen - 1 - firstNonZero;
    }
    const mantissa = digits.length === 1 ? digits : `${digits[0]}.${digits.slice(1)}`;
    const expSign = exp >= 0 ? '+' : '-';
    const expMag = String(Math.abs(exp)).padStart(2, '0');
    return `${sign}${mantissa}e${expSign}${expMag}`;
  }

  if (!absStr.includes('.')) {
    return `${sign}${absStr}.0`;
  }
  return `${sign}${absStr}`;
}

/**
 * Exact SHA-256 of the canonical metric declaration matching `evals/harbor/gate.py:canonical_metric_spec_sha256`.
 * Keys sorted lexicographically, compact separators (`,`, `:`), UTF-8 (`ensure_ascii=False`), Python float literals.
 */
export function canonicalMetricSpecSha256(
  metricName: string,
  spec: Record<string, unknown> | null | undefined
): string {
  const norm = normalizeMetricDeclaration(spec);
  const payload =
    `{"direction":${JSON.stringify(norm.direction)}` +
    `,"kind":${JSON.stringify(norm.kind)}` +
    `,"name":${JSON.stringify(metricName)}` +
    `,"range_max":${formatPythonFloatJson(norm.range_max)}` +
    `,"range_min":${formatPythonFloatJson(norm.range_min)}` +
    `,"unit":${JSON.stringify(norm.unit)}}`;
  return sha256Utf8Hex(payload);
}

/**
 * Parse a `tests/metrics.json` document (v1 flat object or v2 `{ schema_version: 2, metrics: {...} }`)
 * into canonical `LockedMetricDeclaration[]` sorted by metricName. Invalid entries are skipped safely.
 */
export function parseMetricsJsonDeclarations(rawText: string): LockedMetricDeclaration[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const doc = parsed as Record<string, unknown>;
  const metricsMap =
    doc.metrics && typeof doc.metrics === 'object' && !Array.isArray(doc.metrics)
      ? (doc.metrics as Record<string, unknown>)
      : doc;

  const out: LockedMetricDeclaration[] = [];
  for (const [name, entry] of Object.entries(metricsMap)) {
    if (name === 'schema_version' || !name.trim()) continue;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    try {
      const norm = normalizeMetricDeclaration(entry as Record<string, unknown>);
      out.push({
        metricName: name,
        kind: norm.kind,
        direction: norm.direction,
        rangeMin: norm.range_min,
        rangeMax: norm.range_max,
        unit: norm.unit,
        metricSpecSha256: canonicalMetricSpecSha256(name, entry as Record<string, unknown>),
      });
    } catch {
      // Invalid metric declaration is handled fail-closed by gate.py; skip here.
    }
  }
  out.sort((a, b) => (a.metricName < b.metricName ? -1 : a.metricName > b.metricName ? 1 : 0));
  return out;
}

// ---- Suite metric lock state machine ----

export function evaluateSuiteMetricLock(opts: {
  acceptedBaselineRunIds: ReadonlyArray<string>;
  draftBaselineChangeIds?: ReadonlyArray<string>;
  linkedChangeIds: ReadonlyArray<string>;
  lockedMetrics: ReadonlyArray<LockedMetricDeclaration>;
}): SuiteMetricLockSummary {
  const acceptedBaselineRunIds = Array.from(new Set(opts.acceptedBaselineRunIds.filter(Boolean))).sort();
  const draftBaselineChangeIds = Array.from(new Set((opts.draftBaselineChangeIds ?? []).filter(Boolean))).sort();
  const linkedChangeIds = Array.from(new Set(opts.linkedChangeIds.filter(Boolean))).sort();
  const lockedMetrics = [...opts.lockedMetrics].sort((a, b) =>
    a.metricName < b.metricName ? -1 : a.metricName > b.metricName ? 1 : 0
  );

  if (linkedChangeIds.length > 0) {
    return {
      status: 'locked_change_set',
      locked: true,
      canDiscardDraftBaseline: false,
      acceptedBaselineRunIds,
      draftBaselineChangeIds,
      linkedChangeIds,
      lockedMetrics,
      summaryText:
        `Locked — linked to change set${linkedChangeIds.length === 1 ? '' : 's'} ${linkedChangeIds.slice(0, 3).join(', ')}` +
        `${linkedChangeIds.length > 3 ? ` (+${linkedChangeIds.length - 3} more)` : ''}. ` +
        'Changing a metric declaration creates a new metric version with its own history.',
    };
  }

  if (acceptedBaselineRunIds.length > 0 || draftBaselineChangeIds.length > 0) {
    const srcLabel =
      draftBaselineChangeIds.length > 0 && acceptedBaselineRunIds.length === 0
        ? `draft baseline (${draftBaselineChangeIds[0]})`
        : `accepted baseline (${acceptedBaselineRunIds[0] ?? draftBaselineChangeIds[0]})`;
    return {
      status: 'locked_baseline_unlinked',
      locked: true,
      canDiscardDraftBaseline: true,
      acceptedBaselineRunIds,
      draftBaselineChangeIds,
      linkedChangeIds: [],
      lockedMetrics,
      summaryText:
        `Locked at ${srcLabel} (no change sets linked yet). ` +
        'Changes create a new metric version with its own history, or you can discard the draft baseline to edit metrics in place.',
    };
  }

  return {
    status: 'unlocked',
    locked: false,
    canDiscardDraftBaseline: false,
    acceptedBaselineRunIds: [],
    draftBaselineChangeIds: [],
    linkedChangeIds: [],
    lockedMetrics,
    summaryText: 'Unlocked — metric declarations lock at the first Promote to accepted baseline or change-set link.',
  };
}

export function suggestNextMetricVersionName(metricName: string): string {
  const m = /^(.+)_v(\d+)$/.exec(metricName);
  if (m) {
    const nextNum = Number(m[2]) + 1;
    return `${m[1]}_v${nextNum}`;
  }
  return `${metricName}_v2`;
}

export function evaluateLockedMetricChanges(
  lock: SuiteMetricLockSummary | null | undefined,
  proposedMetrics: ReadonlyArray<LockedMetricDeclaration>
): LockedMetricChangeEvaluation {
  if (!proposedMetrics.length) {
    return { requiresNewVersion: false, changes: [], notice: null };
  }
  if (!lock || !lock.locked) {
    return {
      requiresNewVersion: false,
      changes: proposedMetrics.map((m) => ({
        metricName: m.metricName,
        outcome: 'editable_in_place',
        suggestedVersionName: null,
        previousSpecSha256: null,
        newSpecSha256: m.metricSpecSha256,
        message: `${m.metricName} is unlocked and editable in place.`,
      })),
      notice: null,
    };
  }

  const lockedByName = new Map(lock.lockedMetrics.map((m) => [m.metricName, m]));
  const changes: LockedMetricChangeItem[] = [];
  const versionedNames: string[] = [];

  for (const prop of proposedMetrics) {
    const existing = lockedByName.get(prop.metricName);
    if (existing && existing.metricSpecSha256 === prop.metricSpecSha256) {
      changes.push({
        metricName: prop.metricName,
        outcome: 'unchanged',
        suggestedVersionName: null,
        previousSpecSha256: existing.metricSpecSha256,
        newSpecSha256: prop.metricSpecSha256,
        message: `${prop.metricName} matches locked declaration (${prop.metricSpecSha256.slice(0, 12)}).`,
      });
    } else {
      const nextName = existing ? suggestNextMetricVersionName(prop.metricName) : prop.metricName;
      versionedNames.push(existing ? `${prop.metricName} → ${nextName}` : prop.metricName);
      changes.push({
        metricName: prop.metricName,
        outcome: 'new_metric_version',
        suggestedVersionName: nextName,
        previousSpecSha256: existing?.metricSpecSha256 ?? null,
        newSpecSha256: prop.metricSpecSha256,
        message: existing
          ? `Changed ${prop.metricName} (${existing.metricSpecSha256.slice(0, 12)} → ${prop.metricSpecSha256.slice(0, 12)}): creates new metric version ${nextName} with its own history.`
          : `New metric ${prop.metricName} (${prop.metricSpecSha256.slice(0, 12)}) starts its own history on this locked suite.`,
      });
    }
  }

  const requiresNewVersion = versionedNames.length > 0;
  const notice = requiresNewVersion
    ? `Metric declarations are locked for this suite. Updating ${versionedNames.join(', ')} creates a new metric version with its own history (prior baseline CIs stay separate).`
    : null;

  return { requiresNewVersion, changes, notice };
}

// ---- Plain-YAML helpers for `evals/harbor/envs/<env>/accepted.yaml` ----

export interface AcceptedYamlEntry {
  run_id: string;
  accepted_on: string;
  reason: string;
  by?: string;
}

/**
 * Strip an inline YAML `# ...` comment ONLY when `#` occurs at column 0 or after whitespace OUTSIDE quotes.
 */
function stripYamlInlineComment(rawLine: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i];
    if (inDouble) {
      if (ch === '\\' && i + 1 < rawLine.length) {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'" && rawLine[i + 1] === "'") {
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#' && (i === 0 || /\s/.test(rawLine[i - 1]))) {
      return rawLine.slice(0, i);
    }
  }
  return rawLine;
}

/**
 * Parse plain-YAML `accepted.yaml` (list of `{ run_id, accepted_on, reason, by? }`).
 * Handles both `- run_id: ...` block list entries and empty `[]`.
 * Quote-aware: `#` inside quoted scalars (e.g. `reason: "Release Y — fix #123"`) is preserved intact.
 */
export function parseAcceptedYamlEntries(rawText: string): AcceptedYamlEntry[] {
  const trimmed = rawText.trim();
  if (!trimmed || trimmed === '[]') return [];

  const entries: Array<Record<string, string>> = [];
  let current: Record<string, string> | null = null;

  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = stripYamlInlineComment(rawLine);
    if (!line.trim()) continue;

    const itemMatch = /^\s*-\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line);
    if (itemMatch) {
      if (current) entries.push(current);
      current = { [itemMatch[1]]: unquoteYamlScalar(itemMatch[2]) };
      continue;
    }
    const kvMatch = /^\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line);
    if (kvMatch && current) {
      current[kvMatch[1]] = unquoteYamlScalar(kvMatch[2]);
    }
  }
  if (current) entries.push(current);

  const out: AcceptedYamlEntry[] = [];
  for (const e of entries) {
    if (e.run_id && e.run_id.startsWith('job-')) {
      out.push({
        run_id: e.run_id,
        accepted_on: e.accepted_on ?? '',
        reason: e.reason ?? '',
        ...(e.by ? { by: e.by } : {}),
      });
    }
  }
  return out;
}

function unquoteYamlScalar(raw: string): string {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(s);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // Fallback if non-JSON double-quoted escape
    }
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

/**
 * Remove ONLY the specified `runIdsToRemove` from `accepted.yaml`, preserving all other entries verbatim
 * (so comments, `note`/`reason` with `#` inside quotes, and all fields of other suites stay untouched).
 */
export function removeRunIdsFromAcceptedYaml(
  rawText: string,
  runIdsToRemove: ReadonlySet<string>
): { updatedYaml: string; removedRunIds: string[]; remainingCount: number } {
  const trimmed = rawText.trim();
  if (!trimmed || trimmed === '[]') {
    return { updatedYaml: '[]\n', removedRunIds: [], remainingCount: 0 };
  }

  interface RawYamlBlock {
    runId: string | null;
    lines: string[];
  }
  const blocks: RawYamlBlock[] = [];
  let current: RawYamlBlock | null = null;

  for (const rawLine of rawText.split(/\r?\n/)) {
    const stripped = stripYamlInlineComment(rawLine);
    const itemMatch = /^\s*-\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(stripped);
    if (itemMatch) {
      if (current) blocks.push(current);
      const runId = itemMatch[1] === 'run_id' ? unquoteYamlScalar(itemMatch[2]) : null;
      current = { runId, lines: [rawLine] };
      continue;
    }
    if (current) {
      const kvMatch = /^\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(stripped);
      if (kvMatch && kvMatch[1] === 'run_id') {
        current.runId = unquoteYamlScalar(kvMatch[2]);
      }
      if (rawLine.trim() !== '') {
        current.lines.push(rawLine);
      }
    }
  }
  if (current) blocks.push(current);

  const keptBlocks: string[] = [];
  const removedRunIds: string[] = [];
  for (const b of blocks) {
    if (b.runId && runIdsToRemove.has(b.runId)) {
      removedRunIds.push(b.runId);
    } else if (b.runId && b.runId.startsWith('job-')) {
      keptBlocks.push(b.lines.join('\n'));
    }
  }
  if (keptBlocks.length === 0) {
    return { updatedYaml: '[]\n', removedRunIds, remainingCount: 0 };
  }
  return {
    updatedYaml: `${keptBlocks.join('\n')}\n`,
    removedRunIds,
    remainingCount: keptBlocks.length,
  };
}
