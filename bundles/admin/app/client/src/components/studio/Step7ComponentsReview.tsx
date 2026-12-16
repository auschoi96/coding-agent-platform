import { escapeInvisibleChars } from '@/lib/assistant';
import type { StudyArmsPlan } from '../../../../shared/study-types';

export function Step7ComponentsReview({ plan }: { plan: StudyArmsPlan }) {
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
