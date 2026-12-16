import { Alert, AlertDescription, AlertTitle, Button } from '@databricks/appkit-ui/react';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import type { ConfirmActionResponse } from '../../../../shared/action-types';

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
  prefix: 'step9' | 'trust-check';
  title: string;
  dismiss: () => void;
  dismissLabel?: string;
}

export function StudioLaunchResult({
  result,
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
            <Button type="button" variant="ghost" size="sm" onClick={dismiss} data-testid={`${prefix}-dismiss-btn`}>
              {dismissLabel}
            </Button>
          </>
        )}
      </AlertTitle>
      <AlertDescription className="space-y-2 text-xs">
        {incomplete && (
          <p>
            This group is incomplete and cannot be approved. Check the runs in Evaluations before launching again. A
            second launch could duplicate paid work.
          </p>
        )}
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
                  {child.role} (<code>{child.suite}</code>) — {child.error}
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
                    : `Cancellation failed (${child.error ?? 'unknown error'})`}
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="font-mono">
          {result.run_id && <>run_id: {result.run_id} &middot; </>}action_id: {result.action_id} &middot; job:{' '}
          {result.job_key}
        </div>
        {jobUrl && (
          <a href={jobUrl} target="_blank" rel="noopener noreferrer" className="underline">
            Open Databricks Job run
          </a>
        )}
        {result.audit_warning && <div className="text-destructive">{result.audit_warning}</div>}
      </AlertDescription>
    </Alert>
  );
}
