// Structured parser and plain-text formatter for the H3 (E1.4) `; invalid: ...` tail on
// `harbor_gate_results.labels['card.tested']` (reuses existing `card.tested`, zero new card keys).

export interface ParsedInvalidAttempts {
  candInvalid: number;
  candTotal: number;
  candPct: number;
  baseInvalid: number;
  baseTotal: number;
  basePct: number;
  gapPp: number | null;
  boundsLoPp: number | null;
  boundsHiPp: number | null;
  status: 'flag' | 'ok';
  verifierTimeouts: number;
}

export interface InvalidAttemptsNotice {
  tone: 'warn' | 'neutral';
  flagged: boolean;
  badge: string;
  summary: string;
}

const INVALID_SEGMENT_RE =
  /;\s*invalid:\s*cand=(\d+)\/(\d+)\s*\(([\d.]+)%\),\s*base=(\d+)\/(\d+)\s*\(([\d.]+)%\),\s*gap=([\d.]+pp|na),\s*bounds=(\[[+-]?[\d.]+pp,[+-]?[\d.]+pp\]|na),\s*status=(flag|ok)/;
const VERIFIER_TIMEOUTS_RE = /;\s*verifier_timeouts=(\d+)/;

export function parseInvalidAttemptsFromCardTested(
  cardTested: string | null | undefined
): ParsedInvalidAttempts | null {
  if (typeof cardTested !== 'string' || !cardTested.trim()) return null;
  const invMatch = INVALID_SEGMENT_RE.exec(cardTested);
  const vtMatch = VERIFIER_TIMEOUTS_RE.exec(cardTested);
  if (!invMatch && !vtMatch) return null;
  const verifierTimeouts = vtMatch ? Number(vtMatch[1]) : 0;
  if (!invMatch) {
    return {
      candInvalid: 0,
      candTotal: 0,
      candPct: 0,
      baseInvalid: 0,
      baseTotal: 0,
      basePct: 0,
      gapPp: null,
      boundsLoPp: null,
      boundsHiPp: null,
      status: 'ok',
      verifierTimeouts,
    };
  }
  const gapRaw = invMatch[7];
  const gapPp = gapRaw === 'na' ? null : Number(gapRaw.replace(/pp$/, ''));
  let boundsLoPp: number | null = null;
  let boundsHiPp: number | null = null;
  const boundsRaw = invMatch[8];
  if (boundsRaw !== 'na') {
    const bm = /^\[([+-]?[\d.]+)pp,([+-]?[\d.]+)pp\]$/.exec(boundsRaw);
    if (bm) {
      boundsLoPp = Number(bm[1]);
      boundsHiPp = Number(bm[2]);
    }
  }
  return {
    candInvalid: Number(invMatch[1]),
    candTotal: Number(invMatch[2]),
    candPct: Number(invMatch[3]),
    baseInvalid: Number(invMatch[4]),
    baseTotal: Number(invMatch[5]),
    basePct: Number(invMatch[6]),
    gapPp,
    boundsLoPp,
    boundsHiPp,
    status: invMatch[9] === 'flag' ? 'flag' : 'ok',
    verifierTimeouts,
  };
}

function fmtSignedPp(v: number): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(1)} pp`;
}

export function formatCardTestedReadable(cardTested: string | null | undefined): string | null {
  if (typeof cardTested !== 'string' || !cardTested.trim()) return null;
  const trimmed = cardTested.trim();
  const parsed = parseInvalidAttemptsFromCardTested(trimmed);
  if (!parsed) return trimmed;
  const base = trimmed.replace(INVALID_SEGMENT_RE, '').replace(VERIFIER_TIMEOUTS_RE, '').trim();
  const tags: string[] = [];
  if (parsed.candInvalid > 0 || parsed.baseInvalid > 0) {
    tags.push(
      `${parsed.candInvalid}/${parsed.candTotal} candidate invalid (${parsed.candPct.toFixed(1)}%), ` +
        `${parsed.baseInvalid}/${parsed.baseTotal} baseline invalid (${parsed.basePct.toFixed(1)}%)`
    );
  }
  if (parsed.verifierTimeouts > 0) {
    tags.push(
      `${parsed.verifierTimeouts} verifier ${parsed.verifierTimeouts === 1 ? 'timeout' : 'timeouts'} counted as failed`
    );
  }
  if (tags.length === 0) return base || trimmed;
  return base ? `${base} (${tags.join('; ')})` : tags.join('; ');
}

export function formatInvalidAttemptsNotice(cardTested: string | null | undefined): InvalidAttemptsNotice | null {
  const parsed = parseInvalidAttemptsFromCardTested(cardTested);
  if (!parsed) return null;
  const hasInvalid = parsed.candInvalid > 0 || parsed.baseInvalid > 0;
  if (!hasInvalid && parsed.verifierTimeouts <= 0) return null;

  const parts: string[] = [];
  if (hasInvalid) {
    parts.push(
      `Invalid attempts: candidate ${parsed.candInvalid}/${parsed.candTotal} (${parsed.candPct.toFixed(1)}%), baseline ${parsed.baseInvalid}/${parsed.baseTotal} (${parsed.basePct.toFixed(1)}%)`
    );
    if (parsed.gapPp !== null) {
      parts.push(`gap ${parsed.gapPp.toFixed(1)} pp`);
    }
    if (parsed.boundsLoPp !== null && parsed.boundsHiPp !== null) {
      parts.push(`worst-case bounds [${fmtSignedPp(parsed.boundsLoPp)}, ${fmtSignedPp(parsed.boundsHiPp)}]`);
    }
  }
  if (parsed.verifierTimeouts > 0) {
    parts.push(
      `${parsed.verifierTimeouts} verifier ${parsed.verifierTimeouts === 1 ? 'timeout' : 'timeouts'} counted as failed`
    );
  }
  const flagged = parsed.status === 'flag';
  return {
    tone: flagged ? 'warn' : 'neutral',
    flagged,
    badge: flagged
      ? 'Invalid attempts flagged'
      : hasInvalid
        ? 'Invalid attempts'
        : `${parsed.verifierTimeouts} verifier timeout${parsed.verifierTimeouts === 1 ? '' : 's'}`,
    summary: parts.join(' · '),
  };
}
