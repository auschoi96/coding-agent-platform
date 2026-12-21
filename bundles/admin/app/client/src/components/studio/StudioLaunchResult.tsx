import { useEffect, useState } from 'react';
import { Alert, AlertDescription, AlertTitle, Button } from '@databricks/appkit-ui/react';
import { AlertTriangle, CheckCircle2, ExternalLink, RefreshCw } from 'lucide-react';
import type { ConfirmActionResponse } from '../../../../shared/action-types';
import type { StudioLaunchRecord } from '../../../../shared/studio-launch-history';
import { studioText } from '@/lib/studio-language';
import { formatElapsedDuration } from '@/lib/measure-run-watch';

export function TrialAccess({ check, domain }: { check?: StudioLaunchRecord['access']; domain?: string }) {
  if (!check || (check.scope === 'domain') !== Boolean(domain)) return null;
  const target = domain ? ' and the published domain “' + domain + '”' : '';
  const message = {
    started: 'Checking the three Unity Ontology tools' + target + ' as the trial identity…',
    verified:
      'The trial identity could list the three required tools' +
      target +
      '. ' +
      (domain ? 'Source assets have separate permissions.' : 'Domain and source access remain unverified.'),
    tools_unavailable:
      'The trial identity could not list all three Unity Ontology tools. Check service access and the tool selection.',
    domain_not_visible:
      'The trial identity could not see “' +
      domain +
      '”. Check the exact name, publication and domain access with the curator.',
    ambiguous_domain:
      'Multiple visible domains match “' + domain + '”. Confirm the intended published domain with the curator.',
    unavailable: 'Studio could not verify access as the trial identity. Check the sandbox and service status.',
  }[check.state];
  const warning = check.state !== 'started' && check.state !== 'verified';
  return (
    <p
      role="status"
      data-testid="trial-access"
      className={`rounded-md border p-3 text-sm [overflow-wrap:anywhere] ${warning ? 'border-warning-line bg-warning-subtle' : 'border-info-line bg-info-subtle'}`}
    >
      {message}
    </p>
  );
}

const calibrationPhases = {
  queued: 'Queued',
  preflight: 'Checking the setup',
  running: 'Running trials',
  scoring: 'Scoring and checking results',
  finishing: 'Waiting for final Job status',
};

function studyRunUrl(workspaceUrl: string | undefined, jobId: string, runId: string) {
  if (!workspaceUrl || !/^[1-9]\d{0,17}$/.test(jobId) || !/^[1-9]\d{0,17}$/.test(runId)) return null;
  try {
    const url = new URL(workspaceUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
      return null;
    return `${url.origin}/jobs/${jobId}/runs/${runId}`;
  } catch {
    return null;
  }
}

export function RunElapsed({ start }: { start: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);
  return <span className="tabular-nums">{formatElapsedDuration(now - start)} elapsed · includes queue time</span>;
}

export function StudyRunLink({
  workspaceUrl,
  jobId,
  runId,
  testId,
}: {
  workspaceUrl?: string;
  jobId: string;
  runId: string;
  testId: string;
}) {
  const url = studyRunUrl(workspaceUrl, jobId, runId);
  if (!url) return null;
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      data-testid={testId}
      className="inline-flex items-center gap-1 text-sm underline underline-offset-4"
    >
      Open Job run <ExternalLink className="size-3.5" aria-hidden="true" />
    </a>
  );
}

export function CalibrationStatus({
  runId,
  details,
  workspaceUrl,
  refresh,
  stopped,
}: {
  runId: string;
  details: NonNullable<StudioLaunchRecord['calibration']>;
  workspaceUrl?: string;
  refresh: () => void;
  stopped: boolean;
}) {
  const { activity, roundsDone } = details;
  return (
    <section
      aria-label="Calibration status"
      className="min-w-0 space-y-3 rounded-lg border bg-card p-3 text-sm [overflow-wrap:anywhere] sm:p-4"
      data-testid="calibration-status"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">Consistency check</h3>
        <span
          role="status"
          className="inline-flex items-center gap-2 rounded-full bg-primary/10 px-2.5 py-1 text-xs font-medium"
        >
          <span className="size-1.5 rounded-full bg-primary" aria-hidden="true" />
          {calibrationPhases[details.phase]}
        </span>
      </div>
      <p>These trials check how much scores vary before you run the study comparison.</p>
      <div className="space-y-1.5 rounded-md bg-muted/50 px-3 py-2.5 tabular-nums">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <strong>{details.cases * details.attempts * details.setups} planned trials</strong>
          <RunElapsed start={details.startedAtMs} />
        </div>
        <CalibrationScale {...details} />
        {(roundsDone !== undefined || activity) && (
          <div className="space-y-1 border-t pt-2">
            {roundsDone !== undefined && (
              <div className="space-y-2 pb-1">
                <p className="font-medium">
                  {roundsDone} of {details.attempts} full {details.attempts === 1 ? 'round' : 'rounds'} reported
                </p>
                <div
                  className="flex gap-1"
                  role="progressbar"
                  aria-label="Rounds reported"
                  aria-valuemin={0}
                  aria-valuemax={details.attempts}
                  aria-valuenow={roundsDone}
                >
                  {Array.from({ length: details.attempts }, (_, index) => (
                    <span
                      key={index}
                      className={`h-1.5 flex-1 rounded-full ${index < roundsDone ? 'bg-primary' : 'bg-foreground/15'}`}
                    />
                  ))}
                </div>
              </div>
            )}
            {activity && (
              <div data-testid="calibration-model-activity">
                <p>
                  {activity.requests.toLocaleString()} model {activity.requests === 1 ? 'request' : 'requests'} across{' '}
                  {activity.trialIds} distinct trial {activity.trialIds === 1 ? 'ID' : 'IDs'}
                </p>
                <p className="text-xs text-muted-foreground">
                  Last reported request{' '}
                  <time dateTime={new Date(activity.lastRequestMs).toISOString()}>
                    {new Date(activity.lastRequestMs).toLocaleTimeString()}
                  </time>
                  {' · '}
                  {activity.errors} request {activity.errors === 1 ? 'error' : 'errors'}
                </p>
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              {roundsDone !== undefined && 'Each round covers one attempt per case across all setups. '}
              {activity
                ? 'A trial can make several requests. These counts can lag and don’t show how many trials finished.'
                : 'Round reports can lag. The saved result determines whether you can measure.'}
            </p>
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" size="sm" variant="outline" data-testid="calibration-refresh" onClick={refresh}>
          <RefreshCw className="size-3.5" aria-hidden="true" /> Refresh status
        </Button>
        <StudyRunLink workspaceUrl={workspaceUrl} jobId={details.jobId} runId={runId} testId="calibration-job" />
      </div>
      <p className="text-xs text-muted-foreground">
        You can leave this page and return to the study.{' '}
        {stopped && 'Review won’t open automatically on this visit. The job keeps running.'}
      </p>
    </section>
  );
}

export function CalibrationScale({
  cases,
  attempts,
  setups,
  concurrency,
}: Pick<NonNullable<StudioLaunchRecord['calibration']>, 'cases' | 'attempts' | 'setups' | 'concurrency'>) {
  return (
    <p className="text-muted-foreground">
      {cases ? `${cases} ${cases === 1 ? 'case' : 'cases'}` : 'Case count unavailable'} × {attempts}{' '}
      {attempts === 1 ? 'attempt' : 'attempts'} × {setups} setups · {concurrency}{' '}
      {concurrency === 1 ? 'worker' : 'workers'} per setup
    </p>
  );
}

export function ActivityNotice({
  message,
  refresh,
  progress,
}: {
  message: string;
  refresh: () => void;
  progress?: StudioLaunchRecord['progress'];
}) {
  return (
    <div className="space-y-2 text-sm" data-testid="study-activity">
      <p role="status" className="flex flex-wrap items-baseline justify-between gap-x-3">
        {message}
        {progress && (
          <span className="font-medium tabular-nums">
            {progress.completed} of {progress.total} checks finished
          </span>
        )}
      </p>
      {progress && (
        <>
          <progress
            data-testid="known-answer-progress"
            className="block h-2 w-full overflow-hidden rounded-full accent-primary"
            aria-label="Known answer checks finished"
            value={progress.completed}
            max={progress.total}
          />
          <p className="text-muted-foreground">
            {progress.completed === progress.total
              ? 'Finishing the report.'
              : 'Each case has several checks. No model calls are needed.'}{' '}
            You can leave this page and return to the study.
          </p>
        </>
      )}
      {message !== 'Checking recent activity…' && (
        <Button type="button" size="sm" variant="outline" onClick={refresh}>
          Check again
        </Button>
      )}
    </div>
  );
}

function safeHttpsUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

interface StudioLaunchResultProps {
  result: ConfirmActionResponse;
  guided?: boolean;
  prefix: 'step9' | 'trust-check';
  title: string;
  dismiss: () => void;
  dismissLabel?: string;
}

export function StudioLaunchResult({
  result,
  guided = false,
  prefix,
  title,
  dismiss,
  dismissLabel = 'Dismiss',
}: StudioLaunchResultProps) {
  const started = result.child_runs ?? [];
  const failed = result.failed_children ?? [];
  const cancellations = result.cancel_results ?? [];
  const incomplete = result.partial_launch || failed.length > 0;
  const jobUrl = safeHttpsUrl(result.result_ref);
  return (
    <Alert
      variant={incomplete ? 'destructive' : 'default'}
      data-testid={incomplete ? `${prefix}-partial-launch` : `${prefix}-confirmed`}
      className="[overflow-wrap:anywhere]"
    >
      {incomplete ? (
        <AlertTriangle className="size-4" aria-hidden="true" />
      ) : (
        <CheckCircle2 className="size-4 text-primary" aria-hidden="true" />
      )}
      <AlertTitle className="flex flex-wrap items-center justify-between gap-2">
        {incomplete ? (
          <span>
            {title} — {result.partial_launch || started.length > 0 ? 'Partial launch' : 'Child launch failed'}
          </span>
        ) : (
          <>
            <span>
              {title} {started.length ? `started (${started.length} child runs)` : 'launched'}
            </span>
            {(!guided || prefix === 'trust-check') && (
              <Button type="button" variant="ghost" size="sm" onClick={dismiss} data-testid={`${prefix}-dismiss-btn`}>
                {dismissLabel}
              </Button>
            )}
          </>
        )}
      </AlertTitle>
      <AlertDescription className="space-y-2 text-xs">
        {incomplete && (
          <p>
            This group is incomplete and cannot be approved. Review the recorded activity before launching again. A
            second launch could duplicate paid work.
          </p>
        )}
        {guided && result.audit_warning && (
          <p role="alert">The workspace couldn’t verify the activity record. Check its status before running again.</p>
        )}
        {guided && !incomplete && <p role="status">You can leave this page while the work continues.</p>}
        <details open={!guided} className="space-y-2">
          <summary className={guided ? 'cursor-pointer' : 'hidden'}>Activity details</summary>
          {result.measurement_group && (
            <div>
              Group <code>{result.measurement_group}</code>
              {result.measurement_group_roles && (
                <>
                  {' '}
                  · Roles <code>{result.measurement_group_roles}</code>
                </>
              )}
            </div>
          )}
          {started.length > 0 && (
            <div>
              <strong>Started ({started.length})</strong>
              <ul className="list-disc pl-4">
                {started.map((child) => {
                  const url = safeHttpsUrl(child.result_ref);
                  return (
                    <li key={`${child.role}:${child.run_id}`}>
                      {child.role} (<code>{child.suite}</code>) ·{' '}
                      {url ? (
                        <a href={url} target="_blank" rel="noopener noreferrer" className="underline">
                          run {child.run_id}
                        </a>
                      ) : (
                        <span>run {child.run_id}</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {failed.length > 0 && (
            <div>
              <strong>Failed to start ({failed.length})</strong>
              <ul className="list-disc pl-4">
                {failed.map((child) => (
                  <li key={`${child.role}:${child.suite}`}>
                    {child.role} (<code>{child.suite}</code>) — {guided ? studioText(child.error) : child.error}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {cancellations.length > 0 && (
            <div>
              <strong>Cleanup cancellations</strong>
              <ul className="list-disc pl-4">
                {cancellations.map((child) => (
                  <li key={`${child.role}:${child.run_id}`}>
                    {child.role} run {child.run_id} —{' '}
                    {child.cancelled
                      ? 'Cancellation requested'
                      : `Cancellation failed (${guided && child.error ? studioText(child.error) : (child.error ?? 'unknown error')})`}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {guided ? (
            <p>Run {result.run_id ?? 'pending'}</p>
          ) : (
            <div className="font-mono">
              {result.run_id && <>run_id: {result.run_id} &middot; </>}action_id: {result.action_id} &middot; job:{' '}
              {result.job_key}
            </div>
          )}
          {jobUrl && (
            <a href={jobUrl} target="_blank" rel="noopener noreferrer" className="underline">
              {guided ? 'View run details' : 'Open Databricks Job run'}
            </a>
          )}
          {result.audit_warning && (
            <div className="text-destructive">{guided ? studioText(result.audit_warning) : result.audit_warning}</div>
          )}
        </details>
      </AlertDescription>
    </Alert>
  );
}
