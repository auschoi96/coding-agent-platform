import { escapeInvisibleChars as safe } from '@/lib/assistant';
import type { StudyLookup } from '../../../../shared/study-types';

export function LookupCounts({ lookups, total }: { lookups: number; total: number }) {
  const controls = total - lookups;
  return (
    <>
      {lookups} {lookups === 1 ? 'lookup case' : 'lookup cases'} · {controls} {controls === 1 ? 'control' : 'controls'}
    </>
  );
}

export function LookupGuidance() {
  return (
    <p className="text-xs text-muted-foreground">
      Confirm the source version and rule with the customer before freezing the reference. Grading uses the frozen
      reference offline. The agent can consult the source only if it has authorized tool access.
    </p>
  );
}

export function LookupReference({ lookup }: { lookup: StudyLookup }) {
  return (
    <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
      <div>
        <dt className="text-xs text-muted-foreground">Required metric</dt>
        <dd>{safe(lookup.metric.replaceAll('_', ' '))}</dd>
      </div>
      <div>
        <dt className="text-xs text-muted-foreground">Proposed source</dt>
        <dd>{safe(lookup.source)}</dd>
      </div>
      <div>
        <dt className="text-xs text-muted-foreground">Governing rule</dt>
        <dd>{safe(lookup.rule)}</dd>
      </div>
      <div>
        <dt className="text-xs text-muted-foreground">Plausible wrong alternative</dt>
        <dd>{safe(lookup.alternative)}</dd>
      </div>
    </dl>
  );
}
