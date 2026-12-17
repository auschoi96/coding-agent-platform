import { escapeInvisibleChars } from '@/lib/format';
import {
  comparisonEvidence,
  formatReadoutRunCost,
  isGenieService,
  ontologyUsage,
  projectReadoutRun,
  readoutPercent as percent,
} from '@/lib/use-study-readout';
import {
  isSafeObservedName,
  type StudyObservedSetup,
  type StudyReadoutRun,
  type StudyRunEvidence,
  type StudySpecRevision,
} from '../../../../shared/study-types';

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

function MatchedExamples({
  paired,
  current,
  candidate,
}: {
  paired: StudyRunEvidence;
  current: StudyReadoutRun;
  candidate: StudyReadoutRun;
}) {
  const tasks = paired.tasks;
  const currentVersions = new Map(current.evidence?.tasks.map((task) => [task.name, task.checksum]));
  const safeTasks = tasks.filter(
    ({ name, checksum }) => name.split('/').every(isSafeObservedName) && /^[a-f0-9]{64}$/.test(checksum)
  );
  const examples = safeTasks.flatMap(({ name, checksum, pairedOutcome: result }) => {
    if (!result) return [];
    const { currentPassed, currentTrials, passed, trials } = result;
    if (
      ![currentPassed, currentTrials, passed, trials].every(Number.isSafeInteger) ||
      currentTrials < 1 ||
      trials < 1 ||
      currentPassed < 0 ||
      passed < 0 ||
      currentPassed > currentTrials ||
      passed > trials
    )
      return [];
    if (current.evidence && currentVersions.get(name) !== checksum) return [];
    return [{ name, checksum, currentPassed, currentTrials, passed, trials }];
  });
  const sum = (get: (row: (typeof examples)[number]) => number) => examples.reduce((total, row) => total + get(row), 0);
  const verified =
    examples.length > 0 &&
    examples.length === tasks.length &&
    new Set(examples.map((row) => row.name)).size === examples.length &&
    sum((row) => row.currentTrials) === current.observedSetup?.trials &&
    sum((row) => row.trials) === candidate.observedSetup?.trials &&
    Math.abs(sum((row) => row.currentPassed / row.currentTrials) / examples.length - paired.baselineRate!) < 1e-12 &&
    Math.abs(sum((row) => row.passed / row.trials) / examples.length - paired.passRate!) < 1e-12;
  if (!verified) {
    const shared = safeTasks.filter((task) => currentVersions.get(task.name) === task.checksum);
    if (!shared.length)
      return <p className="text-xs text-muted-foreground">Verified per-task outcomes are unavailable.</p>;
    return (
      <details className="space-y-2 text-sm">
        <summary className="cursor-pointer">Shared task versions · {shared.length}</summary>
        <p>These records show coverage only. Verified per-task outcomes and deliverables are unavailable.</p>
        <ul className="space-y-1 [overflow-wrap:anywhere]">
          {shared.slice(0, 3).map((task) => (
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
        Across all shared tasks, current passed {sum((r) => r.currentPassed)}/{current.observedSetup?.trials} trials and{' '}
        {escapeInvisibleChars(paired.arm)} passed {sum((r) => r.passed)}/{candidate.observedSetup?.trials}. The overall
        pass rate weights each task equally.
      </p>
      <ul className="space-y-2 [overflow-wrap:anywhere]">
        {examples.slice(0, 3).map((row) => (
          <li key={row.name}>
            <strong>{escapeInvisibleChars(row.name)}</strong> · {row.checksum.slice(0, 12)}
            <p>
              Current passed {row.currentPassed}/{row.currentTrials} · {escapeInvisibleChars(paired.arm)} passed{' '}
              {row.passed}/{row.trials}
            </p>
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted-foreground">
        Counts show graded attempts on the same task version. Final deliverables and completed tool responses are
        unavailable here.
      </p>
    </details>
  );
}

export function RunSetups({
  study,
  runs: rawRuns,
  guided = false,
}: {
  study: StudySpecRevision;
  runs: StudyReadoutRun[];
  guided?: boolean;
}) {
  const runs = rawRuns.map(projectReadoutRun);
  if (!runs.some((r) => r.observedSetup)) return guided ? <p>Recorded setup details are unavailable.</p> : null;
  const groups = new Map<string, StudyReadoutRun[]>();
  for (const run of runs) {
    const key = run.comparison;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(run);
  }
  return (
    <div className="space-y-4" data-testid="observed-setups">
      {[...groups].map(([id, group], index) => {
        const { current, others, comparison, paired } = comparisonEvidence(study, id, group);
        const currentTitle = comparison?.observedSetup?.ontologyReadOnly ? 'Current · control' : 'Current';
        const hasGenie = group.some(
          (r) => !r.observedSetup?.ontologyReadOnly && r.observedSetup?.mcpServers?.some(isGenieService)
        );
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
                  r === current ? currentTitle : r.evidence?.arm ? escapeInvisibleChars(r.evidence.arm) : 'Candidate';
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
                    {r.observedSetup?.ontologyReadOnly && (
                      <p className="text-sm">
                        {ontologyUsage(r.observedSetup)} These records do not confirm a Genie answer.
                      </p>
                    )}
                    {guided && r.observedSetup ? (
                      <>
                        <p className="text-sm">
                          {r.observedSetup.trials} recorded trials ·{' '}
                          {r.observedSetup.destinationModels.length
                            ? r.observedSetup.destinationModels.map(escapeInvisibleChars).join(', ')
                            : 'Model unverified'}
                        </p>
                        {!r.observedSetup.ontologyReadOnly && r.observedSetup.mcpUsage && (
                          <p className="text-sm">
                            Tools called in {r.observedSetup.mcpUsage.usedTrials} of{' '}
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
              <p className="text-xs text-muted-foreground">
                These settings do not verify package presence, absence or use, or explain score differences.
              </p>
            )}
            {hasGenie && (
              <p className="text-xs text-muted-foreground">
                A Genie One call does not confirm a completed answer or identify which industry agent or data provider
                responded.
              </p>
            )}
            {paired && current && comparison && (
              <MatchedExamples paired={paired} current={current} candidate={comparison} />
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
