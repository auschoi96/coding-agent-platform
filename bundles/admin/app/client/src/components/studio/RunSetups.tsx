import { escapeInvisibleChars } from '@/lib/format';
import { formatReadoutRunCost } from '@/lib/use-study-readout';
import type { StudyObservedSetup, StudyReadoutRun, StudySpecRevision } from '../../../../shared/study-types';

const genie = (name: string) =>
  ['system-ai-genie_one_mcp', 'system_ai_genie_one_mcp', 'system.ai.genie_one_mcp'].includes(name);
const displayService = (name: string) => (genie(name) ? 'Genie One' : escapeInvisibleChars(name));
const list = (names: string[] | null) =>
  names === null ? 'Unknown' : names.length ? names.map(escapeInvisibleChars).join(', ') : 'None';
const percent = (rate: number) => (100 * rate).toFixed(1) + '%';

function agent(setup: StudyObservedSetup) {
  switch (setup.harness) {
    case 'claude-code':
      return 'Claude Code';
    case 'codex':
      return 'Codex';
    default:
      return setup.harness ? escapeInvisibleChars(setup.harness) : 'Agent unknown';
  }
}

function label(run: StudyReadoutRun) {
  const s = run.observedSetup;
  if (!s) return run.runId === run.comparison ? 'Current setup' : 'Comparison setup';
  if (s.mcpServers?.length === 0 && s.skills?.length === 0) return agent(s) + ' without MCP tools or skills';
  if (s.mcpServers?.length === 1 && !s.skills?.length) return agent(s) + ' with ' + displayService(s.mcpServers[0]);
  return agent(s);
}

function Details({ run }: { run: StudyReadoutRun }) {
  const s = run.observedSetup;
  if (!s) return <p className="text-muted-foreground">Configuration evidence unavailable.</p>;
  const calls = s.mcpUsage;
  const cost = formatReadoutRunCost(run.costUsd);
  return (
    <>
      <dl className="grid grid-cols-[minmax(5rem,auto)_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm [&_dt]:text-muted-foreground">
        <dt>Agent</dt>
        <dd>
          {agent(s)} {s.harnessVersion && escapeInvisibleChars(s.harnessVersion)}
        </dd>
        <dt>Model</dt>
        <dd>
          {s.destinationModels.length ? s.destinationModels.map(escapeInvisibleChars).join(', ') : 'Unverified'}
          <div className="text-xs text-muted-foreground">
            Gateway records for {s.gatewayVerifiedTrials} of {s.trials} trials
          </div>
        </dd>
        <dt>Model service</dt>
        <dd className="font-mono text-xs">{s.modelService ? escapeInvisibleChars(s.modelService) : 'Unknown'}</dd>
        <dt>Skills</dt>
        <dd>{list(s.skills)}</dd>
        <dt>MCP servers</dt>
        <dd>{s.mcpServers?.length ? s.mcpServers.map(displayService).join(', ') : list(s.mcpServers)}</dd>
        <dt>MCP use</dt>
        <dd>
          {calls ? (
            <>
              {calls.usedTrials} of {calls.knownTrials} observed trials
              {calls.knownTrials < s.trials && (
                <div className="text-xs text-muted-foreground">{s.trials - calls.knownTrials} trials unknown</div>
              )}
            </>
          ) : (
            'Unknown'
          )}
        </dd>
        <dt>Est. list cost</dt>
        <dd>{cost.isUnknown ? 'Unavailable' : cost.label}</dd>
      </dl>
      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer">Run and tool details</summary>
        <div className="mt-2 space-y-1">
          <a className="text-link underline" href={'/evals?run=' + encodeURIComponent(run.runId)}>
            {escapeInvisibleChars(run.runId)}
          </a>
          <p>Policy fingerprint · {s.policyDigestPrefix ?? 'Unknown'}</p>
          {s.mcpServers?.map((name) => (
            <p key={name}>Configured · {escapeInvisibleChars(name)}</p>
          ))}
          {calls?.services.map((service) => (
            <div key={service.name}>
              <p>
                {displayService(service.name)} · called in {service.trials} trials
              </p>
              {service.tools.map((tool) => (
                <p key={tool.name}>
                  {escapeInvisibleChars(tool.name)} · {tool.trials} trials
                </p>
              ))}
            </div>
          ))}
        </div>
      </details>
    </>
  );
}

export function RunSetups({ study, runs }: { study: StudySpecRevision; runs: StudyReadoutRun[] }) {
  const baseline = study.arms_plan?.baseline_only;
  const pair = study.arms_plan?.report_pair;
  if (!runs.some((r) => r.observedSetup)) return null;
  const groups = new Map<string, StudyReadoutRun[]>();
  for (const run of runs) {
    const key = run.comparison;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(run);
  }
  return (
    <div className="space-y-4" data-testid="observed-setups">
      {[...groups].map(([id, group], index) => {
        const current = group.find((r) => r.runId === id);
        const others = group.filter((r) => r !== current);
        const comparison = !baseline && !pair && current && others.length === 1 ? others[0] : undefined;
        const ev = comparison?.evidence;
        const paired =
          ev &&
          current &&
          ev.arm !== 'current' &&
          ev.revision === study.revision_num &&
          comparison.runId === `${current.runId}-${ev.arm}` &&
          ['safe', 'better', 'worse', 'no_breakage', 'inconclusive'].includes(comparison.verdict) &&
          ((current.verdict === 'incomplete' && current.observedSetup?.noPriorBaseline && !current.evidence) ||
            (['safe', 'better', 'worse', 'no_breakage', 'inconclusive', 'measured', 'no_baseline'].includes(
              current.verdict
            ) &&
              current.evidence?.arm === 'current' &&
              current.evidence.suiteDigest === ev.suiteDigest &&
              current.evidence.revision === ev.revision)) &&
          current.observedSetup &&
          comparison.observedSetup &&
          group.length === 2 &&
          ev.baselineRate !== null &&
          ev.passRate !== null &&
          ev.delta !== null
            ? ev
            : undefined;
        const hasGenie = group.some((r) => r.observedSetup?.mcpServers?.some(genie));
        const ordered = current ? [current, ...others] : others;
        const content = (
          <>
            {paired && (
              <p className="text-sm" data-testid="observed-paired-rates">
                {paired.delta === 0
                  ? 'Same measured pass rate'
                  : 'Measured change ' +
                    (paired.delta! > 0 ? '+' : '') +
                    (paired.delta! * 100).toFixed(1) +
                    ' percentage points'}
                {' · '}
                {percent(paired.baselineRate!)} vs {percent(paired.passRate!)}
                {comparison?.verdict === 'inconclusive' ? ' · Inconclusive' : ''}
              </p>
            )}
            <div className="grid gap-3 lg:grid-cols-2">
              {ordered.map((r) => {
                const title =
                  r === current ? 'Current' : r.evidence?.arm ? escapeInvisibleChars(r.evidence.arm) : 'Candidate';
                const score = paired ? (r === current ? paired.baselineRate : paired.passRate) : null;
                return (
                  <section
                    key={r.runId}
                    className="min-w-0 space-y-3 rounded-lg border border-border p-4 [overflow-wrap:anywhere]"
                  >
                    <div className="flex justify-between gap-3">
                      <div>
                        <p className="text-xs text-muted-foreground">{title}</p>
                        <h4 className="font-semibold">{label(r)}</h4>
                      </div>
                      {score !== null && (
                        <div className="text-right">
                          <p className="text-xs text-muted-foreground">Pass rate</p>
                          <p className="text-lg font-semibold tabular-nums">{percent(score)}</p>
                        </div>
                      )}
                    </div>
                    <Details run={r} />
                  </section>
                );
              })}
            </div>
            {hasGenie && (
              <p className="text-xs text-muted-foreground">
                A Genie One call does not confirm a completed answer or identify which industry agent or data provider
                responded.
              </p>
            )}
            {paired && current?.verdict === 'incomplete' && (
              <p className="text-xs text-muted-foreground">
                The rates come from the matched comparison. The current run has an incomplete standalone verdict because
                it has no prior baseline.
              </p>
            )}
          </>
        );
        return index === 0 ? (
          <section className="space-y-3" key={id}>
            <h3 className="font-semibold">What ran</h3>
            {content}
          </section>
        ) : (
          <details key={id} className="space-y-3">
            <summary className="cursor-pointer">Another measurement · {escapeInvisibleChars(id)}</summary>
            {content}
          </details>
        );
      })}
    </div>
  );
}
