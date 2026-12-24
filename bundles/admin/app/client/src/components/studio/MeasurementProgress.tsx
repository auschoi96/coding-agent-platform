import { useContext } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { Activity, AlertTriangle, RefreshCw } from 'lucide-react';
import { KitContext } from '@/lib/kit';
import {
  measurementSetupNames,
  type MeasurementRound,
  type MeasurementStatus,
  type StudioLaunchRecord,
} from '../../../../shared/studio-launch-history';
import type { StudySpecRevision } from '../../../../shared/study-types';
import { STUDIO_MCP_TOOLS } from '../../../../shared/studio-arm-pins';
import { RunElapsed, StudyRunLink, TrialAccess } from './StudioLaunchResult';

const phases = {
  queued: 'Waiting for a worker',
  preflight: 'Checking the environment',
  running: 'Running trials',
  scoring: 'Checking scores and integrity',
  finishing: 'Waiting for final Job status',
};

export function MeasurementSubmitted({ refresh }: { refresh?: () => void }) {
  return (
    <section className="space-y-3 rounded-xl border bg-card p-4 text-sm shadow-sm" data-testid="measurement-submitted">
      <h2 className="text-base font-semibold">Measurement submitted</h2>
      <progress className="block h-1.5 w-full accent-primary" aria-label="Checking for the workspace run" />
      <p role="status">Waiting for the workspace to confirm the run. You can leave and return to this study.</p>
      {refresh && (
        <Button type="button" size="sm" variant="outline" onClick={refresh}>
          Refresh status
        </Button>
      )}
    </section>
  );
}

export function MeasurementStopped({
  runId,
  stopped,
  paired,
  refresh,
}: {
  runId: string;
  stopped: NonNullable<StudioLaunchRecord['stopped']>;
  paired?: boolean;
  refresh: () => void;
}) {
  const workspaceUrl = useContext(KitContext)?.workspaceUrl;
  const message = {
    cancelled: 'was cancelled',
    timeout: 'timed out',
    skipped: 'was skipped',
    failed: 'failed',
    lookup_unverified: 'stopped after the first round',
  };
  return (
    <section
      data-testid="measurement-stopped"
      className="space-y-3 rounded-xl border border-warning-line bg-warning-subtle p-4 text-sm"
    >
      <p role="status" className="font-semibold">
        Measurement {message[stopped.reason]}
      </p>
      {stopped.reason === 'lookup_unverified' &&
        (paired ? (
          <p>
            Studio couldn’t verify that each setup completed a fresh Ontology search or page lookup on at least one
            scored task in the first round. Scoring stopped and no comparison was published. Check both readers’ access
            and the task instructions. First-round charges may apply.
          </p>
        ) : paired === false ? (
          <p>
            Harbor couldn’t confirm an Ontology search or asset response on a lookup case. No comparison was published.
            Check tool access, the task instructions and any rule supplied in the starter files. First-round charges may
            apply.
          </p>
        ) : (
          <p>
            Studio couldn’t verify the required Ontology search or page lookup in the first round. Scoring stopped and
            no comparison was published. First-round charges may apply.
          </p>
        ))}
      <p>
        Your study is saved. Check run {runId} before approving another measurement. Refreshing only checks the status.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" size="sm" variant="outline" onClick={refresh}>
          Refresh status
        </Button>
        <StudyRunLink workspaceUrl={workspaceUrl} jobId={stopped.jobId} runId={runId} testId="stopped-job" />
      </div>
    </section>
  );
}

function Stage({ phase }: { phase: MeasurementStatus['phase'] }) {
  const current = { queued: 0, preflight: 0, running: 1, scoring: 2, finishing: 3 }[phase];
  return (
    <ol aria-label="Measurement stages" className="grid grid-cols-4 gap-1.5 text-xs">
      {[phase === 'queued' ? 'Queued' : 'Setup', 'Trials', 'Scoring', 'Finish'].map((label, i) => {
        return (
          <li
            key={label}
            aria-current={i === current ? 'step' : undefined}
            className={i === current ? 'font-semibold text-link' : 'text-muted-foreground'}
          >
            <span
              aria-hidden="true"
              className={`mb-1.5 block h-1 rounded-full ${i === current ? 'bg-link' : i < current ? 'bg-foreground' : 'bg-foreground/15'}`}
            />
            {label}
          </li>
        );
      })}
    </ol>
  );
}

function RoundNotice({ rounds }: { rounds: MeasurementRound[] }) {
  const retry = rounds.findIndex((r) => r.state === 'retrying');
  const retries = rounds.filter((r) => 'excluded' in r);
  const excluded = retries.reduce((sum, r) => sum + r.excluded, 0);
  const remaining = retries.reduce((sum, r) => sum + (r.remaining ?? 0), 0);
  const partial = retries.some((r) => r.remaining === undefined);
  const errors = rounds.some((r) => r.state === 'error' || ('initialError' in r && r.initialError));
  const sandbox = retries.length > 0 && retries.every((r) => r.reason === 'sandbox');
  if (!errors && !excluded) return null;
  return (
    <div
      className="mt-2 flex items-start gap-2 rounded-md border border-warning-line bg-warning-subtle p-2.5 text-xs"
      role="status"
    >
      <AlertTriangle className="size-4 shrink-0 text-warning" aria-hidden="true" />
      <span>
        <strong className="mb-0.5 block">
          {errors
            ? 'Runner error'
            : retry >= 0
              ? `Retrying excluded attempts in round ${retry + 1}`
              : remaining
                ? 'Some attempts still excluded'
                : sandbox && retries.length > 1
                  ? 'Repeated sandbox setup failures'
                  : 'Automatic retry reported'}
        </strong>{' '}
        {excluded > 0 && (
          <>
            {excluded} {excluded === 1 ? 'attempt was' : 'attempts were'} excluded
            {retries.length > 1 && ` across ${retries.length} rounds`}
            {sandbox ? ' during sandbox setup' : ''}.{' '}
            {remaining
              ? `${partial ? 'At least ' : ''}${remaining} still excluded after retry. Check this setup before starting another run.`
              : 'Studio hasn’t verified how many attempts counted.'}
          </>
        )}
        {errors && !excluded && 'Check the run details before interpreting scores.'}
      </span>
    </div>
  );
}

function SetupRow({
  setup,
  details,
  study,
}: {
  setup: MeasurementStatus['setups'][number];
  details: MeasurementStatus;
  study: StudySpecRevision;
}) {
  const { name, activity, rounds = [] } = setup;
  const { phase, attempts } = details;
  const plan = study.arms_plan;
  const arm = plan?.arms.find((a) => a.name === name);
  const harness = arm?.agent ?? (plan?.job_key === 'cap_harbor_codex' ? 'codex' : 'claude-code');
  const label = harness === 'claude-code' ? 'Claude Code' : harness === 'codex' ? 'Codex' : harness;
  const reported = rounds.filter((r) => r.state === 'reported' || r.state === 'retried').length;
  return (
    <li className="space-y-2 py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <div className="min-w-0">
          <strong>{name === 'current' ? 'Current' : name}</strong>
          <span className="text-muted-foreground">
            {' · '}
            {label}
            {name === 'current' &&
              plan?.shipped_components === 'none' &&
              !plan.arms[0]?.reader_pair &&
              ' without published skills or MCP servers'}
            {(plan?.arms[0]?.reader_pair || arm?.mcp_tools === STUDIO_MCP_TOOLS) && ' configured for Unity Ontology'}
          </span>
        </div>
        {phase === 'running' && (
          <span className="text-xs font-medium tabular-nums">
            {rounds.length
              ? `${reported} of ${attempts} ${attempts === 1 ? 'round' : 'rounds'} reported`
              : 'Awaiting round reports'}
          </span>
        )}
      </div>
      {phase === 'running' && (
        <div
          role="progressbar"
          aria-label={name + ' rounds reported'}
          aria-valuemin={0}
          aria-valuemax={attempts}
          aria-valuenow={rounds.length ? reported : undefined}
          aria-valuetext={rounds.length ? undefined : 'Awaiting round reports'}
          className="flex gap-1.5"
        >
          {Array.from({ length: attempts }, (_, i) => {
            const state = rounds[i]?.state;
            return (
              <span
                key={i}
                className={`h-2 flex-1 rounded-sm ${state === 'error' ? 'bg-destructive' : state === 'retrying' ? 'border border-dashed border-warning' : state === 'retried' ? 'bg-warning' : state ? 'bg-primary' : 'border bg-muted/50'}`}
              />
            );
          })}
        </div>
      )}
      <RoundNotice rounds={rounds} />
      {activity && (
        <p className="text-xs text-muted-foreground tabular-nums">
          {activity.requests.toLocaleString()} model {activity.requests === 1 ? 'request' : 'requests'} across{' '}
          {activity.trialIds} trial {activity.trialIds === 1 ? 'ID' : 'IDs'}
          {activity.errors > 0 && ` · ${activity.errors} request ${activity.errors === 1 ? 'error' : 'errors'}`}
          {' · '}Latest{' '}
          <time className="whitespace-nowrap" dateTime={new Date(activity.lastRequestMs).toISOString()}>
            {new Date(activity.lastRequestMs).toLocaleTimeString()}
          </time>
        </p>
      )}
    </li>
  );
}

function matchesPlan(details: MeasurementStatus, study: StudySpecRevision) {
  const plan = study.arms_plan;
  if (!plan || details.attempts !== plan.attempts || details.concurrency !== (plan.n_concurrent ?? 2)) return false;
  const names = measurementSetupNames(plan);
  return (
    details.cases === study.claims_matrix?.rows.length &&
    names.length === details.setups.length &&
    names.every((name, i) => name === details.setups[i].name)
  );
}

export function MeasurementProgress({
  study,
  runId,
  details: observed,
  access,
  checkedAt,
  refresh,
}: {
  study: StudySpecRevision;
  runId: string;
  details?: MeasurementStatus;
  access?: StudioLaunchRecord['access'];
  checkedAt?: number;
  refresh: () => void;
}) {
  const workspaceUrl = useContext(KitContext)?.workspaceUrl;
  const details =
    observed && matchesPlan(observed, study)
      ? { ...observed, phase: access?.state === 'started' ? ('preflight' as const) : observed.phase }
      : undefined;
  const trials = details && details.cases * details.attempts * details.setups.length;
  const accessStopped = access && !['started', 'verified'].includes(access.state);
  return (
    <section
      aria-label="Measurement progress"
      data-testid="measurement-progress"
      className="min-w-0 space-y-4 rounded-xl border bg-card p-4 text-sm shadow-sm [overflow-wrap:anywhere] sm:p-5"
    >
      <header className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="inline-flex items-center gap-2 text-base font-semibold" aria-live="polite">
          <Activity className="size-4 text-link" aria-hidden="true" />
          {accessStopped ? 'Access check failed' : details ? phases[details.phase] : 'Measurement in progress'}
        </h2>
        {details && (
          <span className="text-xs text-muted-foreground">
            <RunElapsed start={details.startedAtMs} />
          </span>
        )}
      </header>
      {accessStopped ? (
        <>
          <TrialAccess check={access} domain={study.arms_plan?.ontology_domain} />
          <p>Waiting for the workspace to finish closing this run.</p>
        </>
      ) : details ? (
        <>
          <Stage phase={details.phase} />
          <TrialAccess check={access} domain={study.arms_plan?.ontology_domain} />
          <div className="space-y-3 rounded-lg border p-3 sm:p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b pb-3 tabular-nums">
              <strong>
                {trials} planned {trials === 1 ? 'trial' : 'trials'}
              </strong>
              <span className="text-xs text-muted-foreground">
                {details.cases} {details.cases === 1 ? 'case' : 'cases'} × {details.attempts}{' '}
                {details.attempts === 1 ? 'attempt' : 'attempts'} × {details.setups.length}{' '}
                {details.setups.length === 1 ? 'setup' : 'setups'}
              </span>
            </div>
            <ul aria-label="Planned setups" className="divide-y">
              {details.setups.map((setup) => (
                <SetupRow key={setup.name} setup={setup} details={details} study={study} />
              ))}
            </ul>
          </div>
          <p className="text-xs text-muted-foreground">
            {details.phase === 'running'
              ? 'Each round covers one attempt per case. Reports can lag. Model requests show activity, and scores come after verification.'
              : details.phase === 'queued' || details.phase === 'preflight'
                ? 'You’ll see round reports here when the runner sends them.'
                : 'Scores appear when the job succeeds and Studio verifies the matching results.'}
          </p>
        </>
      ) : (
        <p>Run {runId} is active. Detailed progress is unavailable. Studio will keep checking for results.</p>
      )}
      <footer className="space-y-2 border-t pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <Button type="button" size="sm" variant="outline" data-testid="measurement-refresh" onClick={refresh}>
              <RefreshCw className="size-3.5" aria-hidden="true" /> Refresh status
            </Button>
            {details && (
              <StudyRunLink workspaceUrl={workspaceUrl} jobId={details.jobId} runId={runId} testId="measurement-job" />
            )}
          </div>
          {checkedAt && (
            <span className="text-xs text-muted-foreground">
              Checked{' '}
              <time dateTime={new Date(checkedAt).toISOString()}>{new Date(checkedAt).toLocaleTimeString()}</time>
            </span>
          )}
        </div>
        <p className="text-xs text-muted-foreground">Updates automatically. You can leave and return to this study.</p>
      </footer>
    </section>
  );
}
