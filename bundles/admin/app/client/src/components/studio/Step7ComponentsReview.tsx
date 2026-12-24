import { escapeInvisibleChars } from '@/lib/assistant';
import { studioArmPinError } from '../../../../shared/studio-arm-pins';
import { setupDescription } from '../../../../shared/studio-provision';
import type { StudyArmsPlan } from '../../../../shared/study-types';

export const READER_CALIBRATION_NOTICE =
  'Calibration uses isolated consistency controls with no access to either live data reader.';

export function DataComparisonReview({ plan }: { plan: StudyArmsPlan }) {
  const error = studioArmPinError(plan);
  if (error) return <p role="alert">{error}</p>;
  return (
    <div
      className="space-y-2 rounded-md border border-border bg-muted/20 p-3 text-sm"
      data-testid="data-comparison-review"
    >
      <p className="font-medium">
        Current data vs. modeled data ·{' '}
        {plan.job_key === 'cap_harbor_codex' ? 'Codex · Astra · High reasoning' : 'Claude Code · Native model'}
      </p>
      <p>{setupDescription(plan)}</p>
      <p>
        The selected tools support domain listing, search and asset lookup. Other published tools and skills are
        excluded.
      </p>
      <p>{READER_CALIBRATION_NOTICE}</p>
    </div>
  );
}

export function Step7ComponentsReview({ plan }: { plan: StudyArmsPlan }) {
  if (plan.arms.some((arm) => arm.reader_pair !== undefined)) return <DataComparisonReview plan={plan} />;
  return (
    <div className="space-y-1 text-sm [overflow-wrap:anywhere]">
      <p>
        {plan.shipped_components === 'none'
          ? 'All arms start without published skills or MCP servers. Policies still apply.'
          : 'The job includes published skills and MCP servers by default.'}
      </p>
      {plan.arms.map((arm) =>
        arm.skills || arm.mcp_servers ? (
          <p key={arm.name}>
            <span className="font-medium">{escapeInvisibleChars(arm.name)}</span>
            {arm.skills && ` · Skills · ${escapeInvisibleChars(arm.skills)}`}
            {arm.mcp_servers && ` · MCP servers · ${escapeInvisibleChars(arm.mcp_servers)}`}
          </p>
        ) : null
      )}
    </div>
  );
}
