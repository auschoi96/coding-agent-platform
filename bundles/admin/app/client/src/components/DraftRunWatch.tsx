import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { Alert, AlertDescription, AlertTitle, Button } from '@databricks/appkit-ui/react';
import { ArrowRight, CheckCircle2 } from 'lucide-react';
import { ExternalLink, Failed, RunningNote, StatusBadge } from '@/components/ui';
import { isTransientHttpStatus } from '@/lib/changes';
import type { Tone } from '@/lib/format';
import type { DraftRunStatusResponse } from '../../../shared/draft-types';

const ACTIVE_STATES = ['QUEUED', 'PENDING', 'RUNNING', 'BLOCKED', 'TERMINATING', 'WAITING'];
const POLL_INTERVAL_MS = 3500;
const MAX_TRANSIENT_RETRIES = 8;

function extractError(raw: unknown, fallback: string): { message: string; nextAction: string | null } {
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    const message = typeof rec.error === 'string' && rec.error ? rec.error : fallback;
    const nextAction = typeof rec.nextAction === 'string' && rec.nextAction ? rec.nextAction : null;
    return { message, nextAction };
  }
  return { message: fallback, nextAction: null };
}

function draftTone(seen: DraftRunStatusResponse): Tone | 'info' {
  if (ACTIVE_STATES.includes(seen.state)) return 'info';
  if (seen.result === 'SUCCESS' && !seen.refusedReason && seen.changeUrl) return 'good';
  if (seen.refusedReason || seen.result) return 'bad';
  return 'neutral';
}

function draftedFilesFromSteps(steps: Array<Record<string, unknown>>): string[] {
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (s.step === 'draft' && s.ok === true && Array.isArray(s.files)) {
      return s.files.filter((f): f is string => typeof f === 'string');
    }
  }
  return [];
}

export function DraftRunWatch({
  run,
  initialUrl,
  initialChangeId,
  onDone,
  onNavigateAway,
}: {
  run: number;
  initialUrl?: string | null;
  initialChangeId?: string | null;
  onDone?: (status: DraftRunStatusResponse) => void;
  onNavigateAway?: () => void;
}) {
  const [seen, setSeen] = useState<DraftRunStatusResponse | null>(null);
  const [retrying, setRetrying] = useState<{ run: number; count: number }>({ run, count: 0 });
  const [error, setError] = useState<{ run: number; message: string; nextAction: string | null } | null>(null);
  const onDoneRef = useRef(onDone);
  useEffect(() => {
    onDoneRef.current = onDone;
  }, [onDone]);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let transientCount = 0;
    const ctrl = new AbortController();

    const schedule = (fn: () => void, ms: number) => {
      if (!live || ctrl.signal.aborted) return;
      timer = setTimeout(fn, ms);
    };

    const tick = async () => {
      try {
        const r = await fetch(`/api/cc/draft/runs/${run}`, { signal: ctrl.signal });
        const raw: unknown = await r.json().catch(() => null);
        if (!live || ctrl.signal.aborted) return;
        if (!r.ok) {
          if (isTransientHttpStatus(r.status) && transientCount < MAX_TRANSIENT_RETRIES) {
            transientCount += 1;
            setRetrying({ run, count: transientCount });
            schedule(() => void tick(), POLL_INTERVAL_MS);
            return;
          }
          const parsed = extractError(raw, `HTTP ${r.status}`);
          setRetrying({ run, count: 0 });
          setError({
            run,
            message: parsed.message,
            nextAction:
              parsed.nextAction ??
              (isTransientHttpStatus(r.status)
                ? 'Reload the page or open the Databricks Job run directly to check status.'
                : null),
          });
          return;
        }
        transientCount = 0;
        setRetrying({ run, count: 0 });
        setError(null);
        const body = raw as DraftRunStatusResponse;
        setSeen(body);
        if (ACTIVE_STATES.includes(body.state)) {
          schedule(() => void tick(), POLL_INTERVAL_MS);
        } else {
          onDoneRef.current?.(body);
        }
      } catch (e) {
        if (!live || ctrl.signal.aborted || (e instanceof DOMException && e.name === 'AbortError')) return;
        if (transientCount < MAX_TRANSIENT_RETRIES) {
          transientCount += 1;
          setRetrying({ run, count: transientCount });
          schedule(() => void tick(), POLL_INTERVAL_MS);
          return;
        }
        setRetrying({ run, count: 0 });
        setError({
          run,
          message: e instanceof Error ? e.message : String(e),
          nextAction: 'Verify network connectivity and reload the page to inspect the draft run.',
        });
      }
    };

    void tick();
    return () => {
      live = false;
      ctrl.abort();
      if (timer !== null) clearTimeout(timer);
    };
  }, [run]);

  const activeSeen = seen && seen.run === run ? seen : null;
  const activeError = error && error.run === run ? error : null;
  const activeRetrying = retrying.run === run ? retrying.count : 0;
  const isDraftActive =
    !activeError &&
    !activeSeen?.refusedReason &&
    (!activeSeen || ACTIVE_STATES.includes(activeSeen.state) || activeRetrying > 0);
  const runUrl = activeSeen?.url ?? initialUrl ?? null;
  const resolvedChangeId = activeSeen?.changeId ?? initialChangeId ?? null;
  const draftedFiles = activeSeen ? draftedFilesFromSteps(activeSeen.steps) : [];

  return (
    <div className="space-y-2.5 rounded-lg border border-border bg-muted/25 p-3.5 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {activeSeen ? (
            <StatusBadge tone={draftTone(activeSeen)} busy={isDraftActive}>
              {activeSeen.state}
              {activeSeen.result ? ` · ${activeSeen.result}` : ''}
            </StatusBadge>
          ) : (
            <StatusBadge tone={activeRetrying > 0 ? 'warn' : 'info'} busy={isDraftActive}>
              {activeRetrying > 0 ? 'Retrying' : 'Starting'}
            </StatusBadge>
          )}
          <span className="text-xs text-muted-foreground">
            Run <ExternalLink href={runUrl}>{run}</ExternalLink> (<code>cap-draft-change</code>)
            {resolvedChangeId ? (
              <>
                {' '}
                · Change <code className="text-foreground">{resolvedChangeId}</code>
              </>
            ) : null}
          </span>
        </div>
      </div>

      {activeRetrying > 0 && (
        <div className="text-xs text-warning-foreground">
          Transient error contacting Databricks — retrying ({activeRetrying}/{MAX_TRANSIENT_RETRIES})…
        </div>
      )}

      {isDraftActive && (
        <RunningNote heading="Drafting your change set..." data-testid="draft-run-running-note">
          This is running in the background and can take a minute or two. You can close this window and check the{' '}
          <Link
            to="/changes?view=change-sets"
            onClick={onNavigateAway}
            className="font-medium text-link underline underline-offset-2 hover:opacity-80"
          >
            Change sets page
          </Link>{' '}
          in a few minutes.
        </RunningNote>
      )}

      {activeError && <Failed error={activeError.message} nextAction={activeError.nextAction} />}

      {activeSeen?.refusedReason && <Failed error={activeSeen.refusedReason} nextAction={activeSeen.nextAction} />}

      {activeSeen && activeSeen.result === 'SUCCESS' && !activeSeen.refusedReason && activeSeen.changeUrl && (
        <Alert>
          <CheckCircle2 className="size-4 text-success" />
          <AlertTitle className="text-sm font-semibold">Change set drafted in Unity Catalog</AlertTitle>
          <AlertDescription className="space-y-2.5 text-xs">
            <p>
              <code>cap-draft-change</code> wrote the validated change set{' '}
              <code>{activeSeen.changeId ?? resolvedChangeId}</code>. Open it below to review the Plan card, Approve as
              your human identity, and Apply.
            </p>
            {draftedFiles.length > 0 && (
              <div className="font-mono text-[11px] text-muted-foreground break-all">
                Files: {draftedFiles.join(', ')}
              </div>
            )}
            <div className="pt-0.5">
              <Button asChild size="sm">
                <Link to={activeSeen.changeUrl}>
                  Open Change Set ({activeSeen.changeUrl})
                  <ArrowRight className="size-3.5 ml-1.5" />
                </Link>
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}
