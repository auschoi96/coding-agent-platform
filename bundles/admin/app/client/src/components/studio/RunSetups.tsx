import { Link, useInRouterContext } from 'react-router';
import { escapeInvisibleChars } from '@/lib/format';
import {
  READER_EVIDENCE_NOTE,
  SDK_EVIDENCE_NOTE,
  formatReadoutRunCost,
  isGenieService,
  ontologyUsage,
  startupFailureNote,
  type setupComparisons,
  readoutPercent as percent,
} from '@/lib/use-study-readout';
import type { StudyObservedSetup, StudyReadoutRun, StudyRunEvidence } from '../../../../shared/study-types';

const displayService = (name: string) => (isGenieService(name) ? 'Genie One' : escapeInvisibleChars(name));
const list = (names: string[] | null) =>
  names === null ? 'Unknown' : names.length ? names.map(escapeInvisibleChars).join(', ') : 'None';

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
  if (s.sdkPackage) return `${agent(s)} with ${s.sdkPackage} configured`;
  if (s.absentSdkPackage) return `${agent(s)} control · absence check for ${s.absentSdkPackage}`;
  if (s.ontologyReadOnly) return `${agent(s)} with Unity Ontology read-only access configured`;
  if (s.mcpServers?.length === 0 && s.skills?.length === 0) return agent(s) + ' without MCP tools or skills';
  if (s.mcpServers?.length === 1 && !s.skills?.length) return agent(s) + ' with ' + displayService(s.mcpServers[0]);
  return agent(s);
}

export function StudyRunLink({ runId, children }: { runId: string; children: React.ReactNode }) {
  const to = '/evals?run=' + encodeURIComponent(runId);
  return useInRouterContext() ? (
    <Link className="text-link underline" to={to}>
      {children}
    </Link>
  ) : (
    <a className="text-link underline" href={to}>
      {children}
    </a>
  );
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
        {s.runtimeImageDigest && (
          <>
            <dt>Image digest</dt>
            <dd className="font-mono text-xs">{s.runtimeImageDigest}</dd>
          </>
        )}
        <dt>Skills</dt>
        <dd>{list(s.skills)}</dd>
        <dt>MCP servers</dt>
        <dd>
          {s.ontologyReadOnly
            ? 'Unity Ontology via Genie One MCP · Search, list domains and look up asset details'
            : s.mcpServers?.length
              ? s.mcpServers.map(displayService).join(', ')
              : list(s.mcpServers)}
        </dd>
        <dt>MCP use across all servers</dt>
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
          <StudyRunLink runId={run.runId}>{escapeInvisibleChars(run.runId)}</StudyRunLink>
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

type Comparison = ReturnType<typeof setupComparisons>[number];

export function McpNotice({ mcp, inHeadline = false }: { mcp: Comparison['mcp']; inHeadline?: boolean }) {
  if (!mcp || mcp.status === 'called') return null;
  return (
    <div
      role="status"
      aria-label="Candidate MCP use"
      className="space-y-1 rounded-md border border-warning-line bg-warning-subtle p-3 text-sm text-warning-foreground [overflow-wrap:anywhere]"
    >
      <p className="font-semibold">{inHeadline ? 'What to check before retesting' : mcp.summary}</p>
      <p>{mcp.guidance}</p>
    </div>
  );
}

function MatchedExamples({
  matched,
  paired,
}: {
  matched: NonNullable<Comparison['matched']>;
  paired: StudyRunEvidence;
}) {
  const { examples, shared } = matched;
  if (!examples) {
    if (!shared.length)
      return <p className="text-xs text-muted-foreground">Verified per-task outcomes are unavailable.</p>;
    return (
      <details className="space-y-2 text-sm">
        <summary className="cursor-pointer">Shared task versions · {shared.length}</summary>
        <p>These records show coverage only. Verified per-task outcomes and deliverables are unavailable.</p>
        <ul className="max-h-72 space-y-1 overflow-y-auto [overflow-wrap:anywhere]">
          {shared.map((task) => (
            <li key={task.name + task.checksum}>
              {escapeInvisibleChars(task.name)} · {task.checksum.slice(0, 12)}
            </li>
          ))}
        </ul>
      </details>
    );
  }
  return (
    <details className="space-y-2 text-sm">
      <summary className="cursor-pointer">
        Matched examples · {examples.length} shared {examples.length === 1 ? 'task' : 'tasks'}
      </summary>
      <p>
        Across all shared tasks, current passed {matched.currentPassed}/{matched.currentTrials} trials and{' '}
        {escapeInvisibleChars(paired.arm)} passed {matched.passed}/{matched.trials}. The overall pass rate weights each
        task equally.
      </p>
      <div className="max-h-80 overflow-auto rounded-lg border">
        <table className="w-full text-left text-sm tabular-nums">
          <caption className="sr-only">Graded attempts by task version and setup</caption>
          <thead className="sticky top-0 bg-muted text-xs">
            <tr>
              <th scope="col" className="p-2 font-medium">
                Task
              </th>
              <th scope="col" className="p-2 text-right font-medium">
                Current
              </th>
              <th scope="col" className="p-2 text-right font-medium">
                {escapeInvisibleChars(paired.arm)}
              </th>
            </tr>
          </thead>
          <tbody>
            {examples.map((row) => (
              <tr key={row.name} className="border-t">
                <th scope="row" className="p-2 font-medium [overflow-wrap:anywhere]">
                  {escapeInvisibleChars(row.name)}
                  <span className="block font-mono text-xs font-normal text-muted-foreground">
                    {row.checksum.slice(0, 12)}
                  </span>
                </th>
                <td className="p-2 text-right">
                  {row.currentPassed}/{row.currentTrials}
                </td>
                <td className="p-2 text-right">
                  {row.passed}/{row.trials}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-muted-foreground">
        Counts show graded attempts on the same task version. Final deliverables and completed tool responses are
        unavailable here.
      </p>
    </details>
  );
}

export function RunSetups({
  comparisons,
  guided = false,
  focusRun,
}: {
  comparisons: Comparison[];
  guided?: boolean;
  focusRun?: string;
}) {
  if (!comparisons.some(({ group }) => group.some((r) => r.observedSetup)))
    return guided ? <p>Recorded setup details are unavailable.</p> : null;
  return (
    <div className="space-y-4" data-testid="observed-setups">
      {comparisons.map(({ id, group, current, others, comparison, paired, matched, tieNote, mcp, readers }, index) => {
        const active = focusRun ? id === focusRun : index === 0;
        const currentTitle =
          readers === 'paired'
            ? 'Current data'
            : comparison?.observedSetup?.ontologyReadOnly
              ? 'Current · control'
              : 'Current';
        const hasGenie = group.some(
          (r) => !r.observedSetup?.ontologyReadOnly && r.observedSetup?.mcpServers?.some(isGenieService)
        );
        const ordered = current ? [current, ...others] : others;
        const content = (
          <>
            {!active && <McpNotice mcp={mcp} />}
            {readers === 'paired' && <p className="text-sm">{READER_EVIDENCE_NOTE}</p>}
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
            {tieNote && <p className="text-sm">{tieNote}</p>}
            <div className="grid gap-3 lg:grid-cols-2">
              {ordered.map((r) => {
                const title =
                  r === current
                    ? currentTitle
                    : readers === 'paired'
                      ? 'Modeled data'
                      : r.evidence?.arm
                        ? escapeInvisibleChars(r.evidence.arm)
                        : 'Candidate';
                const score = paired ? (r === current ? paired.baselineRate : paired.passRate) : null;
                return (
                  <section
                    key={r.runId}
                    className="min-w-0 space-y-3 rounded-lg border border-border p-4 [overflow-wrap:anywhere]"
                  >
                    <div className="flex flex-col gap-2 sm:flex-row sm:justify-between sm:gap-3">
                      <div className="min-w-0">
                        <p className="text-xs text-muted-foreground">{title}</p>
                        <h4 className="font-semibold">{label(r)}</h4>
                      </div>
                      {score !== null && (
                        <div className="flex shrink-0 items-baseline gap-2 whitespace-nowrap sm:block sm:text-right">
                          <p className="text-xs text-muted-foreground">Pass rate</p>
                          <p className="text-lg font-semibold tabular-nums">{percent(score)}</p>
                        </div>
                      )}
                    </div>
                    {r.observedSetup?.startupFailure && (
                      <p role="status" className="rounded-md border border-warning-line bg-warning-subtle p-3 text-sm">
                        {startupFailureNote(r.observedSetup)}
                      </p>
                    )}
                    {r === comparison && mcp?.status === 'called' && (
                      <p className="text-sm">
                        {mcp.summary} {mcp.guidance}
                      </p>
                    )}
                    {r.observedSetup?.ontologyReadOnly && !r.observedSetup.startupFailure && (
                      <p className="text-sm">
                        {ontologyUsage(r.observedSetup)}{' '}
                        {!mcp && readers !== 'paired' && 'These records do not confirm a Genie answer.'}
                      </p>
                    )}
                    {guided && r.observedSetup ? (
                      <>
                        {!r.observedSetup.startupFailure && (
                          <p className="text-sm">
                            {r.observedSetup.trials} recorded trials ·{' '}
                            {r.observedSetup.destinationModels.length
                              ? r.observedSetup.destinationModels.map(escapeInvisibleChars).join(', ')
                              : 'Model unverified'}
                          </p>
                        )}
                        {!r.observedSetup.ontologyReadOnly && r.observedSetup.mcpUsage && (
                          <p className="text-sm">
                            Across all servers, MCP calls recorded in {r.observedSetup.mcpUsage.usedTrials} of{' '}
                            {r.observedSetup.mcpUsage.knownTrials} trials with tool records.
                          </p>
                        )}
                        <details className="space-y-2 text-sm">
                          <summary className="cursor-pointer">Model, tools and cost</summary>
                          <Details run={r} />
                        </details>
                      </>
                    ) : (
                      <Details run={r} />
                    )}
                  </section>
                );
              })}
            </div>
            {group.some((r) => r.observedSetup?.sdkPackage || r.observedSetup?.absentSdkPackage) && (
              <p className="text-xs text-muted-foreground">{SDK_EVIDENCE_NOTE}</p>
            )}
            {hasGenie && (
              <p className="text-xs text-muted-foreground">
                A Genie One call does not confirm a completed answer or identify which industry agent or data provider
                responded.
              </p>
            )}
            {paired && matched && <MatchedExamples matched={matched} paired={paired} />}
            {paired && current?.verdict === 'incomplete' && (
              <p className="text-xs text-muted-foreground">
                The rates come from the matched comparison. The current run has an incomplete standalone verdict because
                it has no prior baseline.
              </p>
            )}
          </>
        );
        return active ? (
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
