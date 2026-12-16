import { useMemo } from 'react';
import { TrendingUp } from 'lucide-react';
import { Failed, Loading, Panel } from '@/components/ui';
import { UsageRollupStamp } from '@/components/UsageRollupStamp';
import { EvidenceChip } from '@/components/kit/EvidenceChip';
import { useCatalogParams } from '@/lib/kit';
import { useSwrAnalyticsQuery } from '@/lib/swr-query';
import { computeUsageRollupFreshness } from '@/lib/usage-rollup-freshness';
import { count, money, pct, shortModel } from '@/lib/format';

/**
 * Existing "Model mix (7d)" and "Skill & MCP adoption (30d)" cards relocated from Home to Usage › Overview (R2),
 * keeping their approved copy and states until Step 8 restyles Usage.
 */
export function UsageAdoptionBreakdown() {
  const params = useCatalogParams();
  const serviceUsage = useSwrAnalyticsQuery('service_usage_7d', params);
  const adoption = useSwrAnalyticsQuery('value_adoption_7d', params);
  const rollupFreshness = useMemo(() => computeUsageRollupFreshness(serviceUsage.data), [serviceUsage.data]);

  const stats = useMemo(() => {
    const services = (serviceUsage.data ?? []).slice(0, 6);
    const totalServiceReqs = services.reduce((acc, s) => acc + (s.requests ?? 0), 0);

    const rows = adoption.data ?? [];
    const total30d = rows.find((r) => r.kind === 'total_30d')?.sessions_30d ?? 0;
    const components = rows
      .filter((r) => r.kind === 'component' && (r.sessions_30d ?? 0) > 0)
      .sort((a, b) => (b.sessions_30d ?? 0) - (a.sessions_30d ?? 0))
      .slice(0, 8);

    return {
      services,
      totalServiceReqs,
      total30d,
      components,
    };
  }, [adoption.data, serviceUsage.data]);

  return (
    <section id="adoption-breakdown" data-testid="usage-adoption-breakdown">
      <Panel
        title="Model mix & skill adoption"
        evidenceChip={<EvidenceChip level="Observed" />}
        description="Observed 7-day gateway model mix and 30-day shipped skill & MCP use in human sessions."
        source="cap_obs.service_usage_7d_rollup, cap_obs.agent_sessions"
        icon={<TrendingUp />}
        iconTone="primary"
        asOf={adoption.asOf ?? serviceUsage.asOf}
        refreshing={adoption.refreshing || serviceUsage.refreshing}
      >
        <div className="grid gap-4 md:grid-cols-2">
          <div className="rounded-md border border-border/80 p-3 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold text-foreground">Model mix (7d)</div>
              {!serviceUsage.error && !(serviceUsage.loading && serviceUsage.data === null) && (
                <UsageRollupStamp freshness={rollupFreshness} testId="usage-adoption-rollup-stamp" />
              )}
            </div>
            {serviceUsage.error ? (
              <Failed error={serviceUsage.error} />
            ) : serviceUsage.loading && serviceUsage.data === null ? (
              <Loading warming={serviceUsage.warming} />
            ) : stats.services.length === 0 ? (
              <div className="text-xs text-muted-foreground">No model service usage yet — awaiting first rollup.</div>
            ) : (
              <div className="space-y-2">
                {stats.services.map((s) => {
                  const share = stats.totalServiceReqs > 0 ? (s.requests ?? 0) / stats.totalServiceReqs : 0;
                  return (
                    <div key={s.service_name} className="space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-mono truncate">{shortModel(s.service_name)}</span>
                        <span className="text-muted-foreground tabular-nums shrink-0">
                          {pct(share)},{' '}
                          {s.list_cost !== null && s.list_cost !== undefined ? money(s.list_cost) : 'unknown'}
                        </span>
                      </div>
                      <div className="h-1.5 rounded-full bg-muted overflow-hidden">
                        <div
                          className="h-full rounded-full bg-primary"
                          style={{ width: `${Math.max(4, Math.round(share * 100))}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="rounded-md border border-border/80 p-3 space-y-2.5">
            <div className="text-xs font-semibold text-foreground">Skill & MCP adoption (30d)</div>
            {adoption.error ? (
              <Failed error={adoption.error} />
            ) : adoption.loading && adoption.data === null ? (
              <Loading warming={adoption.warming} />
            ) : stats.components.length === 0 ? (
              <div className="text-xs text-muted-foreground">
                {stats.total30d > 0
                  ? 'No shipped skill or MCP calls recorded in human sessions over the last 30 days.'
                  : 'Skill and tool usage is unknown. No human session traces are available for the last 30 days.'}
              </div>
            ) : (
              <div className="space-y-2">
                {stats.components.map((c) => {
                  const share = stats.total30d > 0 ? (c.sessions_30d ?? 0) / stats.total30d : 0;
                  return (
                    <div key={c.component} className="space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-mono truncate">{c.component}</span>
                        <span className="text-muted-foreground tabular-nums shrink-0">
                          {count(c.sessions_30d)} sessions ({pct(share)})
                        </span>
                      </div>
                      <div className="h-1.5 rounded-full bg-muted overflow-hidden">
                        <div
                          className="h-full rounded-full bg-success"
                          style={{ width: `${Math.max(4, Math.round(share * 100))}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </Panel>
    </section>
  );
}
