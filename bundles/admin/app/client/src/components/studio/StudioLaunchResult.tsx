import { Alert, AlertDescription, AlertTitle, Button } from '@databricks/appkit-ui/react';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import type { ConfirmActionResponse } from '../../../../shared/action-types';
import type { StudioLaunchRecord } from '../../../../shared/studio-launch-history';
import { studioText } from '@/lib/studio-language';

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
