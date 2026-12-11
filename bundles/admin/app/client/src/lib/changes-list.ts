import type { Tone } from './format';
import type { ChangeStatus, ChangeSummary } from './types';

export type ChangeBucket = 'needs_you' | 'in_flight' | 'shipped' | 'out_of_date';
export type ChangeListTab = 'all_active' | ChangeBucket;
export type ShippedSubView = 'changes' | 'deployments' | 'history';

export type ChangeType = 'Access' | 'Model' | 'Skill' | 'Policy' | 'Benchmark' | 'Prices' | 'Release';

export const CHANGE_TYPES: readonly ChangeType[] = [
  'Access',
  'Benchmark',
  'Model',
  'Policy',
  'Prices',
  'Release',
  'Skill',
] as const;

/** Only changes that affect what agents do show an Evaluation cell (owner 2026-12-11 00:20Z). */
export const AGENT_AFFECTING_CHANGE_TYPES: ReadonlySet<ChangeType> = new Set<ChangeType>([
  'Model',
  'Skill',
  'Policy',
  'Benchmark',
]);

export const CHANGES_PAGE_SIZE = 25;

export interface ChangeStatePresentation {
  bucket: ChangeBucket;
  label: string;
  tone: Tone | 'info';
  icon: 'default' | 'clock' | 'none';
  /** Stage order for Status sorting: needs_you (1-7) -> in_flight (8-11) -> shipped (12) -> out_of_date (13). */
  stageRank: number;
}

/**
 * Exhaustive 1-to-1 mapping of every kit `ChangeStatus` to exactly one bucket and one chip.
 * Every status appears in exactly one bucket of `{ needs_you, in_flight, shipped, out_of_date }`.
 * `All active` = `needs_you` U `in_flight` U `shipped` (strictly excluding `out_of_date`).
 * `Out of date` uses a neutral chip (never red).
 */
export const CHANGE_STATE_MAPPING: Record<ChangeStatus, ChangeStatePresentation> = {
  planned: { bucket: 'needs_you', label: 'Awaiting your approval', tone: 'info', icon: 'none', stageRank: 1 },
  approved: { bucket: 'needs_you', label: 'Ready to apply', tone: 'info', icon: 'none', stageRank: 2 },
  approved_older: { bucket: 'needs_you', label: 'Older plan approved', tone: 'warn', icon: 'default', stageRank: 3 },
  approval_expired: { bucket: 'needs_you', label: 'Approval expired', tone: 'warn', icon: 'default', stageRank: 4 },
  not_approvable: { bucket: 'needs_you', label: "Can't be approved", tone: 'bad', icon: 'default', stageRank: 5 },
  failed: { bucket: 'needs_you', label: 'Failed', tone: 'bad', icon: 'default', stageRank: 6 },
  unreadable: { bucket: 'needs_you', label: 'Unreadable', tone: 'bad', icon: 'default', stageRank: 7 },
  running: { bucket: 'in_flight', label: 'Planning', tone: 'neutral', icon: 'clock', stageRank: 8 },
  drafted: { bucket: 'in_flight', label: 'Draft', tone: 'neutral', icon: 'none', stageRank: 9 },
  plan_expired: { bucket: 'in_flight', label: 'Plan expired', tone: 'neutral', icon: 'none', stageRank: 10 },
  upgrade: { bucket: 'in_flight', label: 'Plan in notebook', tone: 'neutral', icon: 'none', stageRank: 11 },
  applied: { bucket: 'shipped', label: 'Applied', tone: 'good', icon: 'default', stageRank: 12 },
  stale: { bucket: 'out_of_date', label: 'Out of date', tone: 'neutral', icon: 'none', stageRank: 13 },
};

/**
 * Display-only superseded-upgrade check (nothing is deleted):
 * Relies on `statusOf()` (`server/change-binding.ts:585-639`), which already classifies
 * genuinely superseded upgrades as `stale` while preserving recovery upgrades
 * (`appliedChange === change.id` with `adminCodeOwed || !isFinished`) as `approved`,
 * `running`, or `upgrade` even though `record.release` has already moved to `tree.release`.
 * Never demotes a non-`stale` upgrade out of its live server status.
 */
export function isSupersededUpgradeDraft(
  c: Pick<ChangeSummary, 'upgrade' | 'status' | 'base' | 'tree' | 'id'>,
  installedRelease: string | null | undefined
): boolean {
  const isUpgrade = c.upgrade || c.id.startsWith('up-');
  if (!isUpgrade) return false;
  if (c.status !== 'stale') return false;
  const installed = installedRelease?.trim() || '';
  const baseRel = c.base?.release?.trim() || '';
  if (!baseRel) return false;
  return !installed || baseRel !== installed;
}

/**
 * Classifies a change into its single bucket, chip presentation, and superseded-upgrade flag.
 */
export function classifyChangeState(
  c: Pick<ChangeSummary, 'status' | 'detail' | 'upgrade' | 'base' | 'tree' | 'id'>,
  installedRelease?: string | null
): ChangeStatePresentation & { supersededUpgrade: boolean } {
  const supersededUpgrade = isSupersededUpgradeDraft(c, installedRelease);
  const base = CHANGE_STATE_MAPPING[c.status];
  if (c.status === 'running' && /\(apply\)/i.test(c.detail ?? '')) {
    return { ...base, label: 'Applying', supersededUpgrade: false };
  }
  return { ...base, supersededUpgrade };
}

/**
 * Deterministic 7-type classifier derived from `files` paths, `planFlags`, `upgrade`, and change ID/note.
 * Returns one of: Access, Model, Skill, Policy, Benchmark, Prices, Release.
 */
export function deriveChangeType(
  c: Pick<ChangeSummary, 'id' | 'upgrade' | 'status' | 'note' | 'files' | 'planFlags'>
): ChangeType {
  if (c.upgrade || c.status === 'upgrade' || c.id.startsWith('up-')) {
    return 'Release';
  }

  const files = (c.files ?? []).map((f) => f.trim()).filter(Boolean);
  const flags = (c.planFlags ?? []).join('\n').toLowerCase();
  const idLower = c.id.toLowerCase();
  const noteLower = (c.note ?? '').toLowerCase();

  // 1. Prices
  if (files.some((f) => /(?:^|\/)prices\.yaml$/i.test(f)) || /(?:^|[-_])prices?(?:[-_]|$)/.test(idLower)) {
    return 'Prices';
  }

  // 2. Skill
  if (files.some((f) => f.startsWith('skills/')) || /(?:^|[-_])skills?(?:[-_]|$)/.test(idLower)) {
    return 'Skill';
  }

  // 3. Benchmark (tasks, suites, profiles, accepted baselines, proofs)
  if (
    files.some(
      (f) =>
        f.startsWith('evals/harbor/tasks/') ||
        /evals\/harbor\/envs\/[^/]+\/(?:suites\/|proofs\/|accepted\.yaml$)/i.test(f) ||
        /\.profile\.yaml$/i.test(f)
    ) ||
    /(?:^|[-_])(benchmark|benchmarks|suite|suites|task|tasks|adopt|batch|promote-job|profile|accepted)(?:[-_]|$)/.test(
      idLower
    )
  ) {
    return 'Benchmark';
  }

  // 4. Model (model_services_*.yml, coding-agent-config.json, kill-switch.json)
  const touchesModelFiles = files.some(
    (f) =>
      /(?:^|\/)model_services_[^/]+\.ya?ml$/i.test(f) ||
      /(?:^|\/)coding-agent-config\.json$/i.test(f) ||
      /(?:^|\/)kill-switch\.json$/i.test(f)
  );
  if (touchesModelFiles) {
    return 'Model';
  }

  // 5. Access (kit.yaml access keys, planFlags "access changed:", or tester/reader/viewer/access IDs)
  const onlyKitYaml = files.length > 0 && files.every((f) => /(?:^|\/)kit\.yaml$/i.test(f));
  const looksLikeAccess =
    flags.includes('access changed:') ||
    /(?:^|[-_])(tester|testers|viewer|viewers|reader|readers|access|approver|approvers|obs-reader|eval-reader)(?:[-_]|$)/.test(
      idLower
    ) ||
    /\b(model_service_users|obs_readers|eval_readers|cap_approvers|read access|gateway model access|as a tester|as tester)\b/.test(
      noteLower
    );
  if (looksLikeAccess && (onlyKitYaml || files.length === 0)) {
    return 'Access';
  }

  // 6. Model by ID when no files array was supplied
  if (
    files.length === 0 &&
    /(?:^|[-_])(model|models|opus|sonnet|claude|codex|gemini|kill-?switch|harness-models|coding)(?:[-_]|$)/.test(
      idLower
    )
  ) {
    return 'Model';
  }

  // 7. Policy (kit.yaml non-access settings like rate limits, eval launch spend cap, policy tier, client.json, fallback)
  return 'Policy';
}

export function shouldShowEvaluationCell(type: ChangeType, bucket: ChangeBucket): boolean {
  return bucket !== 'out_of_date' && AGENT_AFFECTING_CHANGE_TYPES.has(type);
}

/** Strips a leading `by <email/user>:` or standalone `by <email/user>` author prefix from legacy change notes. */
export function stripNoteAuthorPrefix(note: string | null | undefined): string {
  const raw = (note ?? '').trim();
  if (!raw) return '';
  if (/^by\s+\S+$/i.test(raw)) return '';
  return raw.replace(/^by\s+\S+:\s*/i, '').trim();
}

const shortSha7 = (sha: string | null | undefined): string => {
  const s = (sha ?? '').trim();
  return s ? s.slice(0, 7) : '—';
};

function summarizeFromPlanFlags(planFlags: readonly string[]): string | null {
  for (const raw of planFlags) {
    const line = raw.trim();
    if (!line) continue;
    // Direct changes.py report facts (e.g. "spend permission: ...", "access changed: ...").
    const bracketParts = [...line.matchAll(/\[([^\]]+)\]/g)].map((m) => m[1].trim()).filter(Boolean);
    for (const part of bracketParts) {
      if (
        /^(spend permission:|access changed:|prices changed|accepted runs changed|verdict profile changed|eval suite changed|developer client pins changed|grader changed|kill switch)/i.test(
          part
        )
      ) {
        return part;
      }
    }
    if (
      /^(spend permission:|access changed:|prices changed|accepted runs changed|verdict profile changed|eval suite changed|developer client pins changed|grader changed|kill switch)/i.test(
        line
      )
    ) {
      return line;
    }
  }
  return null;
}

function summarizeFromFiles(files: readonly string[], type: ChangeType, id: string): string | null {
  if (files.length === 0) return null;

  const hasPrices = files.some((f) => /(?:^|\/)prices\.yaml$/i.test(f));
  if (hasPrices) return 'prices changed';

  const hasAccepted = files.some((f) => /(?:^|\/)accepted\.yaml$/i.test(f));
  if (hasAccepted) return 'accepted runs changed';

  const skillMatches = new Set<string>();
  const skillVersions = new Set<string>();
  for (const f of files) {
    const m = /^skills\/([^/]+)(?:\/(v[0-9][^/]*))?\//.exec(f);
    if (m) {
      skillMatches.add(m[1]);
      if (m[2]) skillVersions.add(`${m[1]} ${m[2]}`);
    }
  }
  if (skillMatches.size > 0) {
    const label = skillVersions.size === 1 ? Array.from(skillVersions)[0] : Array.from(skillMatches).join(', ');
    return `skill changed: ${label}`;
  }

  const taskNames = new Set<string>();
  const suiteNames = new Set<string>();
  const profileNames = new Set<string>();
  for (const f of files) {
    const tm = /^evals\/harbor\/tasks\/[^/]+\/([^/]+)\//.exec(f);
    if (tm) taskNames.add(tm[1]);
    const pm = /\/suites\/([^/]+)\.profile\.yaml$/i.exec(f);
    if (pm) profileNames.add(pm[1]);
    else {
      const sm = /\/suites\/([^/]+)\.yaml$/i.exec(f);
      if (sm) suiteNames.add(sm[1]);
    }
  }
  if (taskNames.size > 0 || suiteNames.size > 0 || profileNames.size > 0) {
    if (taskNames.size > 0 && suiteNames.size > 0) {
      const s = Array.from(suiteNames)[0];
      const n = taskNames.size;
      return `benchmark suite ${s} (${n} ${n === 1 ? 'task' : 'tasks'})`;
    }
    if (taskNames.size > 0) {
      const n = taskNames.size;
      return n === 1 ? `benchmark task ${Array.from(taskNames)[0]}` : `benchmark tasks (${n} tasks)`;
    }
    if (profileNames.size > 0 && suiteNames.size === 0) {
      return `verdict profile changed: ${Array.from(profileNames).join(', ')}`;
    }
    return `eval suite changed: ${Array.from(suiteNames).join(', ')}`;
  }

  const hasKillSwitch = files.some((f) => /(?:^|\/)kill-switch\.json$/i.test(f));
  if (hasKillSwitch) return 'model kill switch changed';

  const hasModelServices = files.some((f) => /(?:^|\/)model_services_[^/]+\.ya?ml$/i.test(f));
  const hasCodingConfig = files.some((f) => /(?:^|\/)coding-agent-config\.json$/i.test(f));
  if (hasModelServices && hasCodingConfig) return 'model services and harness models changed';
  if (hasModelServices) return 'model services changed';
  if (hasCodingConfig) return 'harness model config changed';

  const hasClientJson = files.some((f) => /(?:^|\/)client\.json$/i.test(f));
  if (hasClientJson) return 'developer client pins changed';

  const hasKitYaml = files.some((f) => /(?:^|\/)kit\.yaml$/i.test(f));
  if (hasKitYaml) {
    if (type === 'Access') return 'access changed (kit.yaml)';
    if (/rate[-_]?limit/i.test(id)) return 'rate limit changed (kit.yaml)';
    if (/eval[-_]?launch|spend/i.test(id)) return 'spend permission changed (kit.yaml)';
    return 'environment settings changed (kit.yaml)';
  }

  return files.length === 1 ? `Update ${files[0]}` : `Update ${files.length} files`;
}

export interface ChangeTitleInfo {
  title: string;
  /** Mono line directly beneath the title: `<id>` (or `<id>, from <short>` for upgrades). */
  subtitle: string;
  /** True when the title fell back to a deterministic summary or upgrade template rather than a user note. */
  isDerived: boolean;
}

/**
 * Deterministic display title + mono subtitle (NO LLM):
 * - Upgrades read `"Upgrade to <short>"` with `"<id>, from <short>"` beneath (unless a custom non-bootstrap note exists).
 * - Other changes use the note (with legacy `by <user>:` prefix stripped) when present, else a deterministic summary
 *   matching `changes.py` report facts (`planFlags` first, then `files` paths, then `id`).
 */
export function deriveChangeTitle(
  c: Pick<ChangeSummary, 'id' | 'note' | 'upgrade' | 'status' | 'base' | 'tree' | 'files' | 'planFlags'>,
  type?: ChangeType
): ChangeTitleInfo {
  const isUpgrade = c.upgrade || c.status === 'upgrade' || c.id.startsWith('up-');
  const cleanedNote = stripNoteAuthorPrefix(c.note);

  if (isUpgrade) {
    const toShort = shortSha7(c.tree?.release);
    const fromShort = shortSha7(c.base?.release);
    const isAutoUpgradeNote = !cleanedNote || /^upgrade\s+[0-9a-f]+\s+to\s+[0-9a-f]+/i.test(cleanedNote);
    const title = isAutoUpgradeNote ? `Upgrade to ${toShort}` : cleanedNote;
    const subtitle = fromShort !== '—' ? `${c.id}, from ${fromShort}` : c.id;
    return { title, subtitle, isDerived: isAutoUpgradeNote };
  }

  if (cleanedNote) {
    return { title: cleanedNote, subtitle: c.id, isDerived: false };
  }

  const resolvedType = type ?? deriveChangeType(c);
  const fromFlags = summarizeFromPlanFlags(c.planFlags ?? []);
  if (fromFlags) {
    return { title: fromFlags, subtitle: c.id, isDerived: true };
  }

  const fromFiles = summarizeFromFiles(c.files ?? [], resolvedType, c.id);
  if (fromFiles) {
    return { title: fromFiles, subtitle: c.id, isDerived: true };
  }

  return { title: c.id, subtitle: c.id, isDerived: true };
}

/**
 * Author cell formatter: strictly reads `change.json`'s `author` field (`changes.ts:987`).
 * Returns `"—"` when absent, `"You"` when it matches the signed-in user, else the trimmed author string.
 */
export function formatChangeAuthor(author: string | null | undefined, currentUser: string | null | undefined): string {
  const trimmed = (author ?? '').trim();
  if (!trimmed) return '—';
  const me = (currentUser ?? '').trim().toLowerCase();
  if (me && trimmed.toLowerCase() === me) return 'You';
  return trimmed;
}

const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/**
 * Compact Updated / Drafted timestamp matching Fable's ChangesList board:
 * relative (`just now`, `12 min ago`, `3 h ago`) within 48h, short UTC date (`Dec 9`) beyond 48h, `'—'` when absent.
 */
export function formatChangeTimestamp(iso: string | null | undefined, nowMs: number = Date.now()): string {
  if (!iso || !iso.trim()) return '—';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffMin = Math.round((nowMs - ts) / 60_000);
  if (diffMin < 1 && diffMin >= -5) return 'just now';
  if (diffMin >= 1 && diffMin < 60) return `${diffMin} min ago`;
  const diffHours = Math.round(diffMin / 60);
  if (diffHours >= 1 && diffHours < 48) return `${diffHours} h ago`;
  const d = new Date(ts);
  const nowDate = new Date(nowMs);
  const monthDay = `${MONTH_SHORT[d.getUTCMonth()]} ${d.getUTCDate()}`;
  return d.getUTCFullYear() === nowDate.getUTCFullYear() ? monthDay : `${monthDay}, ${d.getUTCFullYear()}`;
}

export function parseChangeListLocation(
  search: string,
  hash: string
): { tab: ChangeListTab; shippedSubView: ShippedSubView } {
  const params = new URLSearchParams(search);
  const view = params.get('view')?.trim().toLowerCase() ?? '';
  const rawTab = params.get('tab')?.trim().toLowerCase() ?? '';

  if (view === 'deployments') {
    return { tab: 'shipped', shippedSubView: 'deployments' };
  }
  if (view === 'history') {
    return { tab: 'shipped', shippedSubView: 'history' };
  }
  if (hash === '#change-then-effect') {
    return { tab: 'shipped', shippedSubView: 'changes' };
  }

  switch (rawTab) {
    case 'needs_you':
    case 'needs_review':
      return { tab: 'needs_you', shippedSubView: 'changes' };
    case 'in_flight':
    case 'in_progress':
      return { tab: 'in_flight', shippedSubView: 'changes' };
    case 'shipped':
      return { tab: 'shipped', shippedSubView: 'changes' };
    case 'out_of_date':
    case 'stale':
      return { tab: 'out_of_date', shippedSubView: 'changes' };
    default:
      return { tab: 'all_active', shippedSubView: 'changes' };
  }
}

export type ChangeSortKey = 'change' | 'type' | 'status' | 'evaluation' | 'author' | 'updated';
export type SortDirection = 'asc' | 'desc';

export interface EnrichedChangeRow {
  change: ChangeSummary;
  bucket: ChangeBucket;
  statusLabel: string;
  statusTone: Tone | 'info';
  statusIcon: 'default' | 'clock' | 'none';
  stageRank: number;
  supersededUpgrade: boolean;
  type: ChangeType;
  showEvaluation: boolean;
  title: string;
  subtitle: string;
  isDerivedTitle: boolean;
  authorDisplay: string;
  authorFilterKey: string;
  updatedMs: number;
  draftedMs: number;
  evalSortRank: number;
  evalSortLabel: string;
}

export function defaultSortDirection(key: ChangeSortKey): SortDirection {
  return key === 'updated' ? 'desc' : 'asc';
}

export function filterChangeRows(
  rows: readonly EnrichedChangeRow[],
  filters: { search: string; typeFilter: ChangeType | 'all'; authorFilter: string }
): EnrichedChangeRow[] {
  const q = filters.search.trim().toLowerCase();
  return rows.filter((row) => {
    if (filters.typeFilter !== 'all' && row.type !== filters.typeFilter) return false;
    if (filters.authorFilter !== 'all' && row.authorFilterKey !== filters.authorFilter) return false;
    if (q) {
      const hay =
        `${row.title} ${row.change.id} ${row.change.note ?? ''} ${row.authorDisplay} ${row.change.author ?? ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function sortChangeRows(
  rows: readonly EnrichedChangeRow[],
  sortKey: ChangeSortKey,
  sortDir: SortDirection,
  useDraftedTimestamp = false
): EnrichedChangeRow[] {
  const mult = sortDir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    let cmp = 0;
    switch (sortKey) {
      case 'change':
        cmp = a.title.localeCompare(b.title, undefined, { sensitivity: 'base' });
        break;
      case 'type':
        cmp = a.type.localeCompare(b.type);
        break;
      case 'status':
        // Stage sort (NOT alphabetical): needs_you -> in_flight -> shipped -> out_of_date
        cmp = a.stageRank - b.stageRank;
        break;
      case 'evaluation':
        if (a.evalSortRank !== b.evalSortRank) cmp = a.evalSortRank - b.evalSortRank;
        else cmp = a.evalSortLabel.localeCompare(b.evalSortLabel);
        break;
      case 'author': {
        const aMissing = a.authorDisplay === '—';
        const bMissing = b.authorDisplay === '—';
        if (aMissing !== bMissing) cmp = aMissing ? 1 : -1;
        else cmp = a.authorDisplay.localeCompare(b.authorDisplay, undefined, { sensitivity: 'base' });
        break;
      }
      case 'updated': {
        const aTime = useDraftedTimestamp ? a.draftedMs : a.updatedMs;
        const bTime = useDraftedTimestamp ? b.draftedMs : b.updatedMs;
        cmp = aTime - bTime;
        break;
      }
    }
    if (cmp !== 0) return cmp * mult;
    // Deterministic tie-breaker: newest updated first, then change ID.
    if (a.updatedMs !== b.updatedMs) return b.updatedMs - a.updatedMs;
    return a.change.id.localeCompare(b.change.id);
  });
}

export function paginateChangeRows<T>(
  rows: readonly T[],
  requestedPage: number,
  pageSize: number = CHANGES_PAGE_SIZE
): {
  pageRows: T[];
  page: number;
  totalPages: number;
  startIndex: number;
  endIndex: number;
  total: number;
} {
  const total = rows.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(1, Math.floor(requestedPage)), totalPages);
  const startIndex = total === 0 ? 0 : (page - 1) * pageSize;
  const endIndex = Math.min(startIndex + pageSize, total);
  return {
    pageRows: rows.slice(startIndex, endIndex),
    page,
    totalPages,
    startIndex,
    endIndex,
    total,
  };
}

export function splitOutOfDateRows(rows: readonly EnrichedChangeRow[]): {
  regularDrafts: EnrichedChangeRow[];
  supersededUpgrades: EnrichedChangeRow[];
} {
  const regularDrafts: EnrichedChangeRow[] = [];
  const supersededUpgrades: EnrichedChangeRow[] = [];
  for (const row of rows) {
    if (row.supersededUpgrade) supersededUpgrades.push(row);
    else regularDrafts.push(row);
  }
  return { regularDrafts, supersededUpgrades };
}
