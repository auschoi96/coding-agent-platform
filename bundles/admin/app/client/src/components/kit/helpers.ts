import { ago } from '@/lib/format';

// Kit §8.1 exact evidence vocabulary. Never claim "Measured" for live telemetry.
export const EVIDENCE_LEVELS = ['Measured', 'Observed', 'Estimated', 'Partial', 'Unknown'] as const;
export type EvidenceLevel = (typeof EVIDENCE_LEVELS)[number];

export function formatUpdatedLabel(updatedAt: string | null | undefined, now?: number): string | null {
  if (!updatedAt) return null;
  const rel = ago(updatedAt, now);
  if (rel === 'never') return null;
  return rel === 'just now' ? 'Updated just now' : `Updated ${rel}`;
}

export const MAX_ATTENTION_ITEMS = 3;

export type AttentionSeverity = 'risk' | 'caution' | 'info';

export interface AttentionItemData {
  id: string;
  severity: AttentionSeverity;
  /** Lower rank appears first. Ties break by severity (risk -> caution -> info), then input order. */
  rank?: number;
  icon?: import('react').ReactNode;
  /** One sentence stating the finding with its numbers (kit §6). */
  sentence: string;
  /** Optional short supporting detail line. */
  detail?: string;
  /** Worded link text (kit §7: never a raw URL). */
  linkLabel: string;
  to?: string;
  onAction?: () => void;
}

const SEVERITY_ORDER: Record<AttentionSeverity, number> = {
  risk: 0,
  caution: 1,
  info: 2,
};

export function sortAttentionItems(items: ReadonlyArray<AttentionItemData>): AttentionItemData[] {
  return items
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      const ra = a.item.rank ?? Number.MAX_SAFE_INTEGER;
      const rb = b.item.rank ?? Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
      const sa = SEVERITY_ORDER[a.item.severity];
      const sb = SEVERITY_ORDER[b.item.severity];
      if (sa !== sb) return sa - sb;
      return a.idx - b.idx;
    })
    .map((entry) => entry.item);
}

export function rankAttentionItems(items: ReadonlyArray<AttentionItemData>): AttentionItemData[] {
  return sortAttentionItems(items).slice(0, MAX_ATTENTION_ITEMS);
}
