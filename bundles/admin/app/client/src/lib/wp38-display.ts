// WP3.8-Lite live client display helpers (`packets/value-proof/wp3.8-lite-client-display-spec.md` §1):
// - §1.1 Expired / awaiting integrity review (`card.incomplete_kinds`)
// - §1.2 Review provenance pill (`card.review_provenance`, amended 02:45Z: commas not "·", malformed -> "Review answers: unreadable")

export const EXPIRED_INTEGRITY_REVIEW_BADGE = 'Integrity review expired (>7d)';
export const AWAITING_INTEGRITY_REVIEW_BADGE = 'Awaiting integrity review';
export const EXPIRED_INTEGRITY_REVIEW_CALLOUT_TITLE = 'Why this is Incomplete';
export const EXPIRED_INTEGRITY_REVIEW_SUBTITLE =
  'Unreviewed integrity flag(s) passed the 7-day window. The run stays Incomplete (blocking baseline promotion and Change Approve) until a reviewer marks each item in Integrity Review and repairs the gate task.';
export const UNREADABLE_REVIEW_PROVENANCE_TEXT = 'Review answers: unreadable';

export type IntegrityReviewIncompleteState = 'expired_integrity_review' | 'awaiting_integrity_review' | null;

export interface IntegrityReviewIncompleteDisplay {
  kind: Exclude<IntegrityReviewIncompleteState, null>;
  badgeText: string;
  calloutTitle: string | null;
  subtitle: string | null;
  tone: 'warn';
}

export function parseIncompleteKinds(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * §1.1: Distinguishes `expired_integrity_review` from `awaiting_integrity_review`
 * on Incomplete runs. Always maps to `tone: 'warn'` (amber — never red Broken, never green Safe/Better).
 */
export function resolveIntegrityReviewIncomplete(
  cardIncompleteKinds: string | null | undefined,
  rung?: string | null
): IntegrityReviewIncompleteDisplay | null {
  if (rung !== undefined && rung !== null && rung.trim().toLowerCase() !== 'incomplete') {
    return null;
  }
  const kinds = parseIncompleteKinds(cardIncompleteKinds);
  if (kinds.includes('expired_integrity_review')) {
    return {
      kind: 'expired_integrity_review',
      badgeText: EXPIRED_INTEGRITY_REVIEW_BADGE,
      calloutTitle: EXPIRED_INTEGRITY_REVIEW_CALLOUT_TITLE,
      subtitle: EXPIRED_INTEGRITY_REVIEW_SUBTITLE,
      tone: 'warn',
    };
  }
  if (kinds.includes('awaiting_integrity_review')) {
    return {
      kind: 'awaiting_integrity_review',
      badgeText: AWAITING_INTEGRITY_REVIEW_BADGE,
      calloutTitle: null,
      subtitle: null,
      tone: 'warn',
    };
  }
  return null;
}

export type ReviewProvenanceParseResult =
  | {
      kind: 'counts';
      human: number;
      rule: number;
      expired: number;
      pending: number;
      text: string;
    }
  | {
      kind: 'unreadable';
      text: typeof UNREADABLE_REVIEW_PROVENANCE_TEXT;
    };

const NON_NEG_INT_RE = /^\d+$/;

/**
 * §1.2 (amended 02:45Z): Parses `harbor_gate_results.labels['card.review_provenance']`:
 * - absent, empty, or `"none"` -> `null` (hide pill).
 * - `"human=<H>,rule=<R>,expired=<E>,pending=<P>"` -> structured counts + comma-separated display string.
 * - any other non-empty malformed string -> `{ kind: 'unreadable', text: 'Review answers: unreadable' }`.
 * Never collapses `rule` or `expired` into `human`.
 */
export function parseReviewProvenance(raw: string | null | undefined): ReviewProvenanceParseResult | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return null;

  const kv = new Map<string, number>();
  for (const part of trimmed.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) return { kind: 'unreadable', text: UNREADABLE_REVIEW_PROVENANCE_TEXT };
    const key = part.slice(0, eq).trim().toLowerCase();
    const valStr = part.slice(eq + 1).trim();
    if (!NON_NEG_INT_RE.test(valStr)) return { kind: 'unreadable', text: UNREADABLE_REVIEW_PROVENANCE_TEXT };
    const val = Number(valStr);
    if (!Number.isSafeInteger(val) || val < 0) return { kind: 'unreadable', text: UNREADABLE_REVIEW_PROVENANCE_TEXT };
    kv.set(key, val);
  }

  const human = kv.get('human');
  const rule = kv.get('rule');
  const expired = kv.get('expired');
  const pending = kv.get('pending');
  if (human === undefined || rule === undefined || expired === undefined || pending === undefined) {
    return { kind: 'unreadable', text: UNREADABLE_REVIEW_PROVENANCE_TEXT };
  }

  return {
    kind: 'counts',
    human,
    rule,
    expired,
    pending,
    text: `Review answers: ${human} human, ${rule} rule, ${expired} expired, ${pending} pending`,
  };
}
