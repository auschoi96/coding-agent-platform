// Structured parser and plain-text formatter for `harbor_gate_results.labels['card.fallback']`
// (design-E8 v3.10 §1b, key 44, Part E H2 / E1.2 under D3 carve-out).
// Zero prose parsing: drives the card's fallback badge and notice directly from `card.fallback`
// (and `card.incomplete_kinds` containing `fallback_primary_flip`).

export type FallbackCardStatus = 'flip' | 'floor' | 'warn' | 'unchecked';

export interface ParsedFallbackCard {
  status: FallbackCardStatus;
  candFallback: number;
  candTotal: number;
  baseFallback: number;
  baseTotal: number;
  configured: string;
  observed: string;
  configuredFallbacks: string | null;
  routingUnchecked: boolean;
}

export interface FallbackCardNotice {
  status: FallbackCardStatus;
  tone: 'bad' | 'warn';
  badge: string;
  summary: string;
}

function parseRatio(raw: string | undefined): [number, number] | null {
  if (!raw) return null;
  const m = /^(\d+)\/(\d+)$/.exec(raw.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2])];
}

export function parseFallbackCard(raw: string | null | undefined): ParsedFallbackCard | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const kv: Record<string, string> = {};
  for (const part of trimmed.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k && v) kv[k] = v;
  }
  const status = kv.status;
  if (status !== 'flip' && status !== 'floor' && status !== 'warn' && status !== 'unchecked') return null;
  const cand = parseRatio(kv.cand);
  const base = parseRatio(kv.base);
  if (!cand || !base) return null;
  return {
    status,
    candFallback: cand[0],
    candTotal: cand[1],
    baseFallback: base[0],
    baseTotal: base[1],
    configured: kv.configured || 'unknown',
    observed: kv.observed || 'unknown',
    configuredFallbacks: kv.configured_fallbacks || null,
    routingUnchecked: kv.routing === 'unchecked' || status === 'unchecked',
  };
}

export function hasFallbackPrimaryFlipKind(cardIncompleteKinds: string | null | undefined): boolean {
  if (typeof cardIncompleteKinds !== 'string') return false;
  return cardIncompleteKinds
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .includes('fallback_primary_flip');
}

export function formatFallbackCardNotice(
  cardFallback: string | null | undefined,
  cardIncompleteKinds?: string | null
): FallbackCardNotice | null {
  const parsed = parseFallbackCard(cardFallback);
  const flipKind = hasFallbackPrimaryFlipKind(cardIncompleteKinds);
  if (!parsed) {
    if (!flipKind) return null;
    return {
      status: 'flip',
      tone: 'bad',
      badge: 'Primary flipped to fallback',
      summary:
        'Configured primary model flipped to a fallback destination — Incomplete and blocks approval until re-run.',
    };
  }
  if (parsed.status === 'unchecked' && !flipKind) {
    return {
      status: 'unchecked',
      tone: 'warn',
      badge: 'Routing not checked',
      summary:
        'Model routing was not checked at launch (lookup failed or timed out); per-trial fallback detection still applies.',
    };
  }
  const uncheckedSuffix = parsed.routingUnchecked ? ' (Routing not checked at launch.)' : '';
  if (parsed.status === 'flip' || flipKind) {
    const counts =
      parsed.candTotal > 0 ? ` (${parsed.candFallback} of ${parsed.candTotal} trials ran on fallback)` : '';
    return {
      status: 'flip',
      tone: 'bad',
      badge: 'Primary flipped to fallback',
      summary: `Configured primary ${parsed.configured} flipped to ${parsed.observed}${counts} — Incomplete and blocks approval.${uncheckedSuffix}`,
    };
  }
  const parts: string[] = [];
  if (parsed.candFallback > 0) {
    parts.push(`${parsed.candFallback} of ${parsed.candTotal} candidate trials`);
  }
  if (parsed.baseFallback > 0) {
    parts.push(`${parsed.baseFallback} of ${parsed.baseTotal} baseline trials`);
  }
  const detail = parts.length > 0 ? parts.join(' and ') : 'trials';
  if (parsed.status === 'floor') {
    return {
      status: 'floor',
      tone: 'warn',
      badge: 'Fallback > 20%',
      summary: `Fallback trials exceeded the 20% floor (${detail} ran on fallback; excluded from pass rate).${uncheckedSuffix}`,
    };
  }
  return {
    status: 'warn',
    tone: 'warn',
    badge: parsed.baseFallback > 0 && parsed.candFallback === 0 ? 'Baseline fallback' : 'Fallback trials',
    summary: `Fallback trials present: ${detail} ran on a fallback model (excluded from pass rate).${uncheckedSuffix}`,
  };
}
