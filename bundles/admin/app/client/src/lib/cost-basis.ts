// Head 5: Cost-basis provenance display for `gate/est_list_cost_per_success` (252d5cab, owner 09:26Z).
// Reads `card.cost_basis` ("billing" | "price_list"), `card.cost_priced`, `card.cost_left_out`,
// `card.cost_left_out_reason`, and `card.price_list_version` ("<sha256[:12]> as_of=<v>" or "mtime=<YYYY-MM-DD>").
// Legacy rows without `card.cost_basis` show the cost value with NO basis claim; unpriced rows never show $0.

export interface CostBasisInput {
  card_cost_basis?: string | null;
  card_cost_priced?: string | null;
  card_cost_left_out?: string | null;
  card_cost_left_out_reason?: string | null;
  card_price_list_version?: string | null;
}

export interface CostBasisDisplay {
  kind: 'billing' | 'price_list' | 'legacy';
  /** "billed", "estimated from the price list of <date>", "estimated from the price list", or null on legacy rows. */
  basisLabel: string | null;
  /** "N of M trials priced" when price_list counts are present, else null. */
  coverageLabel: string | null;
  /** Concise combined label (e.g. "estimated from the price list of 2026-12-01 · 38 of 40 trials priced"), or null on legacy rows. */
  summary: string | null;
  /** Tooltip explaining excluded/unpriced trials (`card.cost_left_out_reason`) or version metadata. */
  tooltip: string | null;
  pricedCount: number | null;
  leftOutCount: number | null;
  totalCount: number | null;
  priceListDate: string | null;
}

function parseNonNegInt(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const val = Number(trimmed);
  return Number.isSafeInteger(val) && val >= 0 ? val : null;
}

/**
 * Extracts the date/version string from `card.price_list_version`:
 * - `"<sha256[:12]> as_of=<value>"` -> `<value>`
 * - `"<sha256[:12]> mtime=<YYYY-MM-DD>"` -> `<YYYY-MM-DD>`
 */
export function extractPriceListDate(version: string | null | undefined): string | null {
  if (typeof version !== 'string') return null;
  const trimmed = version.trim();
  if (!trimmed) return null;
  const asOfMatch = /\bas_of=(.+)$/.exec(trimmed);
  if (asOfMatch && asOfMatch[1].trim()) {
    return asOfMatch[1].trim();
  }
  const mtimeMatch = /\bmtime=(\d{4}-\d{2}-\d{2})\b/.exec(trimmed);
  if (mtimeMatch) {
    return mtimeMatch[1];
  }
  return null;
}

/**
 * Formats the cost provenance labels emitted by `evals/harbor/gate.py:resolve_cost_per_success()`.
 * Legacy rows (null/absent `card.cost_basis`) return `kind: 'legacy'` with `basisLabel: null` so
 * no unverified basis claim is attached to historical runs.
 */
export function parseCostBasis(input: CostBasisInput | null | undefined): CostBasisDisplay {
  const basis = typeof input?.card_cost_basis === 'string' ? input.card_cost_basis.trim().toLowerCase() : '';
  if (basis === 'billing') {
    return {
      kind: 'billing',
      basisLabel: 'billed',
      coverageLabel: null,
      summary: 'billed',
      tooltip: null,
      pricedCount: null,
      leftOutCount: null,
      totalCount: null,
      priceListDate: null,
    };
  }

  if (basis === 'price_list') {
    const versionRaw = typeof input?.card_price_list_version === 'string' ? input.card_price_list_version.trim() : '';
    const priceListDate = extractPriceListDate(versionRaw);
    const basisLabel = priceListDate
      ? `estimated from the price list of ${priceListDate}`
      : 'estimated from the price list';

    const pricedCount = parseNonNegInt(input?.card_cost_priced);
    const leftOutCount = parseNonNegInt(input?.card_cost_left_out);
    let totalCount: number | null = null;
    let coverageLabel: string | null = null;
    if (pricedCount !== null && leftOutCount !== null && pricedCount + leftOutCount > 0) {
      totalCount = pricedCount + leftOutCount;
      coverageLabel = `${pricedCount} of ${totalCount} ${totalCount === 1 ? 'trial' : 'trials'} priced`;
    } else if (pricedCount !== null && pricedCount > 0) {
      totalCount = pricedCount;
      coverageLabel = `${pricedCount} of ${pricedCount} ${pricedCount === 1 ? 'trial' : 'trials'} priced`;
    }

    const reason = typeof input?.card_cost_left_out_reason === 'string' ? input.card_cost_left_out_reason.trim() : '';
    const tooltip = reason
      ? versionRaw
        ? `${reason} (price list: ${versionRaw})`
        : reason
      : versionRaw
        ? `Price list version: ${versionRaw}`
        : null;

    const summary = [basisLabel, coverageLabel].filter(Boolean).join(' · ');
    return {
      kind: 'price_list',
      basisLabel,
      coverageLabel,
      summary,
      tooltip,
      pricedCount,
      leftOutCount,
      totalCount,
      priceListDate,
    };
  }

  return {
    kind: 'legacy',
    basisLabel: null,
    coverageLabel: null,
    summary: null,
    tooltip: null,
    pricedCount: null,
    leftOutCount: null,
    totalCount: null,
    priceListDate: null,
  };
}
