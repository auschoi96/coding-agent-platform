import { escapeInvisibleChars as safe } from '@/lib/format';
import type { StudyBusinessOutcome } from '../../../../shared/study-types';

function CaseList({ cases }: { cases: string[] }) {
  return (
    <details>
      <summary className="cursor-pointer text-link">
        {cases.length} primary {cases.length === 1 ? 'case' : 'cases'} · Which cases count?
      </summary>
      <ul className="mt-1 list-disc pl-5">
        {cases.map((slug) => (
          <li key={slug}>{safe(slug)}</li>
        ))}
      </ul>
    </details>
  );
}

export function BusinessOutcome({ outcome }: { outcome?: StudyBusinessOutcome }) {
  if (!outcome) return null;
  return (
    <section
      aria-label="Business outcome"
      className="space-y-1 rounded-lg border border-border bg-card px-3 py-2 text-sm [overflow-wrap:anywhere]"
    >
      <h3 className="text-xs font-medium text-muted-foreground">Delivery decision</h3>
      <p className="font-semibold">{safe(outcome.decision)}</p>
      <p>
        <strong className="font-medium">{safe(outcome.measure)}</strong>
        {outcome.target_percent != null && <span> · Your target · {outcome.target_percent}%</span>}
      </p>
      <p>
        Each primary case represents one {safe(outcome.unit)}. We’ll measure how often attempts pass every required
        check, giving each case equal weight. Repeats and diagnostics don’t add cases to the measure.
      </p>
      <CaseList cases={outcome.primary_cases} />
      <p>
        <strong className="font-medium">Must not regress</strong> · {safe(outcome.guardrail)}
      </p>
      <p>
        <strong className="font-medium">Evidence still needed</strong> · {safe(outcome.evidence_needed)}
      </p>
      <p className="text-xs text-muted-foreground">
        This test alone can’t establish changes in human effort or financial impact.
      </p>
    </section>
  );
}

export function BusinessOutcomeEditor({
  outcome,
  onChange,
}: {
  outcome: StudyBusinessOutcome;
  onChange: (next: StudyBusinessOutcome) => void;
}) {
  const fields = [
    ['decision', 'Delivery decision'],
    ['unit', 'One work item'],
    ['measure', 'Acceptance measure'],
    ['guardrail', 'What must not regress?'],
    ['evidence_needed', 'Evidence still needed'],
  ] as const;
  return (
    <fieldset className="space-y-2 rounded-lg border border-border p-3 text-sm [overflow-wrap:anywhere]">
      <legend className="px-1 font-medium">Business outcome</legend>
      {fields.map(([key, label]) => (
        <label key={key} className="block space-y-1">
          <span className="font-medium">{label}</span>
          <textarea
            className="block w-full resize-y rounded-md border border-border bg-background px-3 py-2"
            rows={key === 'measure' || key === 'unit' ? 1 : 2}
            value={outcome[key]}
            onChange={(e) => onChange({ ...outcome, [key]: e.currentTarget.value })}
          />
        </label>
      ))}
      <label className="flex flex-wrap items-center gap-2">
        Your acceptance target (%) · optional
        <input
          type="number"
          min={0}
          max={100}
          step="any"
          className="w-24 rounded-md border border-border bg-background px-2 py-1"
          value={outcome.target_percent ?? ''}
          onChange={(e) => {
            const next = { ...outcome };
            if (e.currentTarget.value === '') delete next.target_percent;
            else next.target_percent = Number(e.currentTarget.value);
            onChange(next);
          }}
        />
      </label>
      <CaseList cases={outcome.primary_cases} />
    </fieldset>
  );
}
