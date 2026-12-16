import { escapeInvisibleChars } from '@/lib/assistant';
import {
  isBaselineCard,
  type StudyClaimSpec,
  type StudyMetricTemplateSpec,
  type StudyStepProposal,
} from '../../../../shared/study-types';

function SummaryLine({ label, text }: { label: string; text: string }) {
  const value = escapeInvisibleChars(text);
  const heading = <strong className="font-medium">{escapeInvisibleChars(label)}</strong>;
  if (value.length <= 150) {
    return (
      <p>
        {heading} · {value}
      </p>
    );
  }
  const preview = Array.from(value).slice(0, 120).join('');
  return (
    <details className="group/line">
      <summary className="cursor-pointer">
        {heading}
        <span className="group-open/line:hidden"> · {preview.replace(/\s+\S*$/, '')}…</span>
        <span className="text-link group-open/line:hidden"> Read more</span>
      </summary>
      <p>{value}</p>
    </details>
  );
}

function comparisonGoal({ pre_registered_claim, margin }: StudyClaimSpec) {
  if (pre_registered_claim === 'baseline') return '';
  if (pre_registered_claim === 'better') {
    return margin == null ? ' · Test for improvement' : ` · Test for improvement · Margin of ${margin}`;
  }
  if (margin == null) return ' · Check for a drop';
  const points = Number((margin * 100).toPrecision(15));
  return ` · Allowed drop of ${points} percentage ${points === 1 ? 'point' : 'points'}`;
}

function MetricGroup({ title, metrics }: { title: string; metrics: StudyMetricTemplateSpec[] }) {
  if (!metrics.length) return null;
  return (
    <div className="space-y-1">
      <p className="font-semibold">{title}</p>
      {metrics.map((metric) => {
        const { name, kind, direction, gating_threshold, unit } = metric;
        const limit = direction === 'higher_is_better' ? 'at least' : 'at most';
        const rule =
          kind === 'gating' && gating_threshold != null
            ? ` · ${limit} ${gating_threshold}${unit ? ' ' + unit : ''}`
            : '';
        return <SummaryLine key={name} label={name.replaceAll('_', ' ') + rule} text={metric.description} />;
      })}
    </div>
  );
}

export function StudioProposalSummary({ proposal }: { proposal: StudyStepProposal }) {
  let summary;
  switch (proposal.step) {
    case 2: {
      const { summary: goal, pillars, out_of_scope } = proposal.payload;
      summary = (
        <>
          <SummaryLine label="Goal" text={goal} />
          {pillars.length > 0 && <SummaryLine label="Focus areas" text={pillars.map((p) => p.title).join(', ')} />}
          {out_of_scope.length > 0 && <SummaryLine label="Out of scope" text={out_of_scope.join(', ')} />}
        </>
      );
      break;
    }
    case 3: {
      const card = proposal.payload;
      summary = (
        <>
          {isBaselineCard(card) && (
            <p>
              This measures the current setup only. It cannot show a gain and leaves the accepted baseline unchanged.
            </p>
          )}
          {card.claims.map((claim) => (
            <div key={claim.claim_id}>
              <p className="font-medium">
                {escapeInvisibleChars(claim.claim_id)} ·{' '}
                {claim.estimand === 'fixed_suite' ? 'These tasks only' : 'Estimate for similar work'}
                {comparisonGoal(claim)}
              </p>
              <SummaryLine label="Pass" text={claim.claim_text} />
              <SummaryLine label="Fail" text={claim.falsifier_rule} />
              <SummaryLine label="Check" text={claim.ground_truth_ref} />
            </div>
          ))}
          {card.planned_attempts != null && <p>{card.planned_attempts} attempts per task</p>}
          {card.non_productivity_caveat && <SummaryLine label="Limits" text={card.non_productivity_caveat} />}
        </>
      );
      break;
    }
    case 4: {
      const metrics = proposal.payload;
      summary = (
        <>
          {!metrics.length && <p>No metrics proposed.</p>}
          <MetricGroup title="Required to pass" metrics={metrics.filter((m) => m.kind === 'gating')} />
          <MetricGroup title="Descriptive only" metrics={metrics.filter((m) => m.kind !== 'gating')} />
        </>
      );
      break;
    }
    case 5: {
      const { rows } = proposal.payload;
      const coverage = new Map<string, number>();
      for (const row of rows) {
        for (const id of new Set(row.claims_covered)) coverage.set(id, (coverage.get(id) ?? 0) + 1);
      }
      const workTypes = new Set(rows.map((row) => row.work_type));
      summary = (
        <>
          <p>
            {rows.length} {rows.length === 1 ? 'task covers' : 'tasks cover'} {coverage.size}{' '}
            {coverage.size === 1 ? 'claim' : 'claims'} across {workTypes.size} {workTypes.size === 1 ? 'type' : 'types'}{' '}
            of work.
          </p>
          <SummaryLine
            label="Tasks per claim"
            text={Array.from(coverage, ([id, count]) => `${id} (${count})`).join(', ')}
          />
        </>
      );
      break;
    }
    default:
      return null;
  }

  return (
    <div className="space-y-2 text-sm [overflow-wrap:anywhere]" data-testid="studio-proposal-summary">
      {summary}
    </div>
  );
}
