import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { Badge, Button } from '@databricks/appkit-ui/react';
import { ArrowLeft, ChevronDown, Sparkles } from 'lucide-react';
import { CAP_OPEN_ASSISTANT_EVENT } from '@/components/GettingStartedCard';
import { MeasurementGroupCard } from '@/components/MeasurementGroupCard';
import {
  ExternalLink,
  Failed,
  Loading,
  PageHeader,
  Panel,
  PlainInlineCode,
  StatusBadge,
  Stepper,
} from '@/components/ui';
import { useAssistantAvailability } from '@/lib/assistant-availability';
import { useJson } from '@/lib/kit';
import { ago, utc } from '@/lib/format';
import type { ChangeDetail, ChangeFileOp, ChangeSetFilesResponse, RunResult, StageCard } from '@/lib/types';
import {
  STATUS,
  extractEvalRunIdFromNote,
  isTransientHttpStatus,
  runIssues,
  short,
  shouldKeepRunVisible,
} from '@/lib/changes';
import { changeSetNextStep, changeSetSteps } from '@/lib/steps';
import { cn } from '@/lib/utils';
import { summarizePlanCard } from '../../../shared/plain-card';
import type { MeasurementGroupSummary } from '../../../shared/measurement-group';
import { detectInvisibleUnicode, formatInvisibleCodePoint, isInvisibleDisplayChar } from '../../../shared/change-types';
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';
export { detectInvisibleUnicode };

const STAGE: Record<string, string> = {
  core: 'Core bundle',
  admin: 'Command center bundle',
  terraform: 'Terraform',
  telemetry: 'Telemetry bundle',
  evals: 'Evals bundle',
};
const ACTIVE = ['QUEUED', 'PENDING', 'RUNNING', 'BLOCKED', 'TERMINATING', 'WAITING'];
const MAX_TRANSIENT_RETRIES = 24; // ~2 minutes at 5s intervals while bundle run cap_admin restarts the app

function counted(card: StageCard): string {
  const parts = Object.entries(card.counts).map(
    ([action, n]) => `${n} ${action.replace(':state_only', ' (state only)')}`
  );
  return parts.length ? parts.join(', ') : 'no changes';
}

function actionCounts(actions: Record<string, number>): string {
  const parts = Object.entries(actions).map(([action, n]) => `${n} ${action.replace(':state_only', ' (state only)')}`);
  return parts.length ? parts.join(', ') : 'no changes';
}

class ActionError extends Error {
  readonly nextAction: string | null;
  constructor(message: string, nextAction: string | null = null) {
    super(message);
    this.nextAction = nextAction;
  }
}

function extractErrorFields(body: unknown, fallback: string): { error: string; nextAction: string | null } {
  if (body && typeof body === 'object') {
    const rec = body as Record<string, unknown>;
    const err = typeof rec.error === 'string' && rec.error ? rec.error : fallback;
    const next = typeof rec.nextAction === 'string' && rec.nextAction ? rec.nextAction : null;
    return { error: err, nextAction: next };
  }
  return { error: fallback, nextAction: null };
}

// The eval run an approval linked, as the server read it (the latest gate row of that run_id).
type LinkedVerdict = {
  run_id: string;
  verdict: string | null;
  variant: string | null;
  gated_at: string | null;
  measurementGroup?: MeasurementGroupSummary | null;
};
type ActionOut = { run?: number; verdict?: LinkedVerdict | null };

// A POST to one of the change set's actions: its action in a header, so a cross-site form can't send it.
async function post(id: string, action: 'plan' | 'approve' | 'apply', body: object): Promise<ActionOut> {
  const r = await fetch(`/api/cc/change-sets/${encodeURIComponent(id)}/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CC-Action': action },
    body: JSON.stringify(body),
  });
  const out: unknown = await r.json().catch(() => null);
  if (!r.ok) {
    const parsed = extractErrorFields(out, `HTTP ${r.status}`);
    throw new ActionError(parsed.error, parsed.nextAction);
  }
  return (out ?? {}) as ActionOut;
}

function RunWatch({ id, run, onEnd }: { id: string; run: number; onEnd: (result: RunResult) => void }) {
  const [seen, setSeen] = useState<RunResult | null>(null);
  const [retrying, setRetrying] = useState<number>(0);
  const [error, setError] = useState<{ message: string; nextAction: string | null } | null>(null);
  const onEndRef = useRef(onEnd);
  onEndRef.current = onEnd;

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let transientCount = 0;

    const schedule = (fn: () => void, ms: number) => {
      if (!live) return;
      timer = setTimeout(fn, ms);
    };

    const tick = async () => {
      try {
        const r = await fetch(`/api/cc/change-sets/${encodeURIComponent(id)}/runs/${run}`);
        const raw: unknown = await r.json().catch(() => null);
        if (!r.ok) {
          if (isTransientHttpStatus(r.status) && transientCount < MAX_TRANSIENT_RETRIES) {
            transientCount += 1;
            if (live) setRetrying(transientCount);
            schedule(() => void tick(), 5000);
            return;
          }
          const parsed = extractErrorFields(raw, `HTTP ${r.status}`);
          throw new ActionError(
            parsed.error,
            parsed.nextAction ??
              (isTransientHttpStatus(r.status)
                ? 'The command center did not finish restarting in time. Reload the page to check the latest run state.'
                : null)
          );
        }
        if (!live) return;
        transientCount = 0;
        setRetrying(0);
        const body = raw as RunResult;
        setSeen(body);
        if (ACTIVE.includes(body.state)) {
          schedule(() => void tick(), 5000);
        } else {
          onEndRef.current(body);
        }
      } catch (e) {
        if (!live) return;
        if (!(e instanceof ActionError) && transientCount < MAX_TRANSIENT_RETRIES) {
          transientCount += 1;
          setRetrying(transientCount);
          schedule(() => void tick(), 5000);
          return;
        }
        setRetrying(0);
        setError({
          message: e instanceof Error ? e.message : String(e),
          nextAction:
            e instanceof ActionError
              ? e.nextAction
              : 'If the app was restarting during an upgrade apply, reload the page in a few seconds.',
        });
      }
    };
    void tick();
    return () => {
      live = false;
      if (timer !== null) clearTimeout(timer);
    };
  }, [id, run]);

  if (error) return <Failed error={error.message} nextAction={error.nextAction} />;
  if (!seen && retrying > 0) {
    return (
      <div className="space-y-1 text-sm">
        <div className="font-medium text-warning-foreground">
          App restarting, retrying… (attempt {retrying}/{MAX_TRANSIENT_RETRIES})
        </div>
        <div className="text-xs text-muted-foreground">
          During an upgrade apply, deploying the command center briefly restarts this app. Polling will resume
          automatically.
        </div>
      </div>
    );
  }
  if (!seen) return <Loading rows={1} />;
  const issues = runIssues(seen.steps);
  return (
    <div className="space-y-2 text-sm">
      <div>
        Run <ExternalLink href={seen.url}>{run}</ExternalLink> ({seen.mode}): {seen.state}
        {seen.result ? `, ${seen.result}` : ''}
      </div>
      {retrying > 0 && (
        <div className="rounded-md border border-warning/35 bg-warning/15 px-3 py-2 text-xs text-warning-foreground">
          App restarting, retrying… (attempt {retrying}/{MAX_TRANSIENT_RETRIES}). Polling will resume once the command
          center is back online.
        </div>
      )}
      {issues.map((issue) => (
        <div
          key={`${issue.step}-${issue.kind}-${issue.reason}`}
          className="rounded-md border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs space-y-1"
        >
          <div className="font-semibold text-destructive break-words">
            {issue.kind === 'refused' ? 'Refused' : `Failed (${issue.step})`}: {issue.reason}
          </div>
          <div className="text-foreground break-words">
            <span className="font-medium">Next step:</span> {issue.nextAction}
          </div>
        </div>
      ))}
      {issues.length === 0 && !ACTIVE.includes(seen.state) && seen.result !== 'SUCCESS' && (
        <div className="rounded-md border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs space-y-1">
          <div className="font-semibold text-destructive">
            Run ended {seen.result ?? seen.state} without a structured step error.
          </div>
          <div className="text-foreground">
            <span className="font-medium">Next step:</span> Open the Databricks Job run link above for full task logs,
            then retry.
          </div>
        </div>
      )}
    </div>
  );
}

const FILE_OP_TONE: Record<ChangeFileOp, 'good' | 'neutral' | 'bad'> = {
  add: 'good',
  modify: 'neutral',
  delete: 'bad',
};

export const MAX_FILE_DISPLAY_LINES = 500;

export function renderWithVisibleUnicode(raw: string): ReactNode {
  const nodes: ReactNode[] = [];
  let plain = '';
  let idx = 0;
  let hasSpecial = false;
  for (const ch of raw) {
    if (isInvisibleDisplayChar(ch)) {
      hasSpecial = true;
      if (plain) {
        nodes.push(plain);
        plain = '';
      }
      const code = formatInvisibleCodePoint(ch);
      nodes.push(
        <span
          key={`u-${idx}`}
          data-invisible-unicode={code}
          className="mx-0.5 inline-block rounded border border-destructive/60 bg-destructive/15 px-1 font-mono font-semibold text-destructive"
        >
          {`<${code}>`}
        </span>
      );
    } else {
      plain += ch;
    }
    idx += 1;
  }
  if (!hasSpecial) return raw;
  if (plain) nodes.push(plain);
  return nodes;
}

export function ChangeSetPage() {
  const id = useParams().id ?? '';
  const [n, setN] = useState(0);
  const [copiedDigest, setCopiedDigest] = useState(false);
  const { data, loading, error, nextAction } = useJson<ChangeDetail>(
    `/api/cc/change-sets/${encodeURIComponent(id)}?n=${n}`
  );
  const filesState = useJson<ChangeSetFilesResponse>(
    n === 0
      ? `/api/cc/changes/${encodeURIComponent(id)}/files`
      : `/api/cc/changes/${encodeURIComponent(id)}/files?n=${n}`
  );
  const assistant = useAssistantAvailability();
  const assistantAvailable = assistant.available;
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ error: string; nextAction: string | null } | null>(null);
  const [run, setRun] = useState<number | null>(null);
  const [runEndedWithIssue, setRunEndedWithIssue] = useState(false);
  const [verdictId, setVerdictId] = useState('');
  const [verdictTouched, setVerdictTouched] = useState(false);
  const [linked, setLinked] = useState<LinkedVerdict | null>(null);
  const reload = useCallback(() => setN((x) => x + 1), []);

  const suggestedVerdictId = useMemo(() => extractEvalRunIdFromNote(data?.change?.note), [data?.change?.note]);

  useEffect(() => {
    setVerdictId('');
    setVerdictTouched(false);
  }, [id]);

  useEffect(() => {
    if (!verdictTouched && suggestedVerdictId && !verdictId) {
      setVerdictId(suggestedVerdictId);
    }
  }, [verdictTouched, suggestedVerdictId, verdictId]);

  const planSummary = useMemo(
    () =>
      data?.plan?.stages
        ? summarizePlanCard({
            cardStages: data.plan.stages,
            envelopeStages: data.plan.envelopeStages,
            flags: data.plan.flags,
            remoteDrift: data.plan.remoteDrift,
          })
        : null,
    [data?.plan?.stages, data?.plan?.envelopeStages, data?.plan?.flags, data?.plan?.remoteDrift]
  );

  if (error) {
    return <Failed error={error} nextAction={nextAction} hint={<Link to="/change-sets">All change sets</Link>} />;
  }
  if (loading || !data) return <Loading rows={6} />;
  const { change, plan, can, record, approvals } = data;
  const act = async (action: 'plan' | 'approve' | 'apply', body: object) => {
    setBusy(true);
    setProblem(null);
    try {
      const out = await post(id, action, body);
      if (action === 'approve') setLinked(out.verdict ?? null);
      if (out.run) {
        setRunEndedWithIssue(false);
        setRun(out.run);
      } else {
        reload();
      }
    } catch (e) {
      setProblem({
        error: e instanceof Error ? e.message : String(e),
        nextAction: e instanceof ActionError ? e.nextAction : null,
      });
    } finally {
      setBusy(false);
    }
  };
  const latest = approvals.filter((a) => plan && a.envelopeSha === plan.envelopeSha);
  const onlyApprover = plan?.approvers?.length === 1;
  const stepInput = { change, plan, approvals, active: data.active, record };
  const steps = changeSetSteps(stepInput);
  const nextStep = changeSetNextStep(stepInput);
  const userMayAskAssistant = !plan?.approvers || (data.user !== null && plan.approvers.includes(data.user));
  const canAskAssistant = assistantAvailable && userMayAskAssistant;
  const explainChangePrompt = `Explain this change set and what I'm approving: ${change.id}`;
  const filesHaveAlert = Boolean(
    filesState.error ||
      filesState.data?.files.some(
        (f) =>
          f.integrityMismatch ||
          (!f.verified && f.op !== 'delete') ||
          (f.invisibleChars && f.invisibleChars.length > 0) ||
          Boolean(f.content && detectInvisibleUnicode(f.content).length > 0) ||
          f.binary ||
          f.truncated ||
          Boolean(f.refusedReason)
      )
  );
  const installHasAlert = Boolean(record && 'adminCodeAt' in record && record.adminCodeAt === null);

  return (
    <div className="space-y-5">
      <PageHeader
        title={<span className="font-mono">{change.id}</span>}
        badge={
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={STATUS[change.status].tone}>{STATUS[change.status].label}</StatusBadge>
            {change.upgrade && (
              <Badge variant="outline" className="font-mono text-xs">
                upgrade to release {short(change.tree.release)}
              </Badge>
            )}
          </div>
        }
        description={change.detail}
        actions={
          <Button variant="outline" size="sm" asChild>
            <Link to="/change-sets" className="gap-1.5">
              <ArrowLeft className="size-3.5" />
              All change sets
            </Link>
          </Button>
        }
      />

      <Stepper steps={steps} />

      <div
        data-testid="change-set-next-step"
        data-next-step-key={nextStep.key}
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/35 px-4 py-2.5 text-sm text-foreground"
      >
        <div className="min-w-0">
          <span className="font-semibold">{PAGE_PLAIN_COPY.changeSets.nextStepLabel}:</span>{' '}
          <span className="text-muted-foreground">
            <PlainInlineCode text={nextStep.text} />
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {(nextStep.key === 'applied' || nextStep.key === 'applying') && (
            <Link
              to="/changes"
              className="shrink-0 text-xs font-medium text-primary underline underline-offset-4 hover:text-primary/80"
            >
              Changes log
            </Link>
          )}
          {canAskAssistant ? (
            <button
              type="button"
              data-testid="ask-assistant-explain-change-set"
              onClick={() =>
                window.dispatchEvent(
                  new CustomEvent(CAP_OPEN_ASSISTANT_EVENT, { detail: { prompt: explainChangePrompt } })
                )
              }
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted/50"
            >
              <Sparkles className="size-3.5 text-primary" aria-hidden="true" />
              <span>Ask the assistant to explain this</span>
            </button>
          ) : assistant.loading && userMayAskAssistant ? (
            <span
              aria-hidden="true"
              data-testid="ask-assistant-explain-placeholder"
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-transparent px-2.5 py-1 text-xs font-medium invisible pointer-events-none select-none"
            >
              <Sparkles className="size-3.5" aria-hidden="true" />
              <span>Ask the assistant to explain this</span>
            </span>
          ) : null}
        </div>
      </div>

      {problem && <Failed error={problem.error} nextAction={problem.nextAction} />}
      {run !== null && (
        <Panel
          title="The run you started"
          source="cap-deploy's run, read as the command center"
          action={
            runEndedWithIssue ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setRun(null);
                  setRunEndedWithIssue(false);
                }}
              >
                Dismiss
              </Button>
            ) : undefined
          }
        >
          <RunWatch
            id={id}
            run={run}
            onEnd={(result) => {
              reload();
              if (shouldKeepRunVisible(result)) {
                setRunEndedWithIssue(true);
              } else {
                setRun(null);
                setRunEndedWithIssue(false);
              }
            }}
          />
        </Panel>
      )}

      <div className="space-y-4">
        <div data-testid="change-set-plan-panel">
          <Panel
            title="The plan, in plain words"
            description="Everything apply may do, summarized first by access and destructive risk, then by resource group. Apply stops before any stage writes outside this envelope."
            source={
              plan ? (
                <>
                  plan run <ExternalLink href={plan.url}>{plan.run}</ExternalLink>
                  {plan.endedAt ? `, ended ${ago(new Date(plan.endedAt).toISOString())}` : ''}: cap-deploy&apos;s card
                  and envelope
                </>
              ) : (
                'no plan run yet'
              )
            }
          >
            {plan?.stages && planSummary ? (
              <div className="space-y-3 text-sm">
                {/* RED BANNERS FIRST, UNHEDGED */}
                {planSummary.accessChanges.length > 0 && (
                  <div className="rounded-md border border-destructive/50 bg-destructive/10 px-3.5 py-2.5 space-y-1.5">
                    <div className="text-xs font-semibold uppercase tracking-wide text-destructive">
                      Changes who can do what ({planSummary.accessChanges.length})
                    </div>
                    <ul className="list-disc pl-5 space-y-0.5 text-xs text-destructive break-words font-mono">
                      {planSummary.accessChanges.map((item) => (
                        <li key={`${item.stage}-${item.raw}`}>
                          <span className="font-sans font-medium">{STAGE[item.stage] ?? item.stage}:</span> {item.raw}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {planSummary.destructiveChanges.length > 0 && (
                  <div className="rounded-md border border-destructive/50 bg-destructive/10 px-3.5 py-2.5 space-y-1.5">
                    <div className="text-xs font-semibold uppercase tracking-wide text-destructive">
                      Deletes or replaces ({planSummary.destructiveChanges.length})
                    </div>
                    <ul className="list-disc pl-5 space-y-0.5 text-xs text-destructive break-words font-mono">
                      {planSummary.destructiveChanges.map((item) => (
                        <li key={`${item.stage}-${item.raw}`}>
                          <span className="font-sans font-medium">{STAGE[item.stage] ?? item.stage}:</span> {item.raw}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {planSummary.gateWeakeningWarnings.length > 0 && (
                  <div className="rounded-md border border-destructive/50 bg-destructive/10 px-3.5 py-2.5 space-y-1.5">
                    <div className="text-xs font-semibold uppercase tracking-wide text-destructive">
                      Weakens eval quality gate ({planSummary.gateWeakeningWarnings.length})
                    </div>
                    <ul className="list-disc pl-5 space-y-0.5 text-xs text-destructive break-words font-mono">
                      {planSummary.gateWeakeningWarnings.map((warning) => (
                        <li key={warning}>{warning}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {planSummary.remoteDriftWarnings.length > 0 && (
                  <div className="rounded-md border border-destructive/50 bg-destructive/10 px-3.5 py-2.5 space-y-1.5">
                    <div className="text-xs font-semibold uppercase tracking-wide text-destructive">
                      This undoes a change made outside the kit ({planSummary.remoteDriftWarnings.length})
                    </div>
                    <ul className="list-disc pl-5 space-y-0.5 text-xs text-destructive break-words font-mono">
                      {planSummary.remoteDriftWarnings.map((warning) => (
                        <li key={warning}>{warning}</li>
                      ))}
                    </ul>
                    <div className="text-xs text-foreground">
                      Applying this plan overwrites live workspace edits back to the kit&apos;s configuration. If an
                      earlier approved apply stopped at a bundle stage (&quot;beyond the approved envelope&quot;), a
                      remote edit after that plan is why a fresh plan and approval are required.
                    </div>
                  </div>
                )}

                {/* UNCLASSIFIED CATCH-ALL WARNING (BLOCKS BOTH REASSURANCE LINES) */}
                {planSummary.unclassifiedNote && (
                  <div className="rounded-md border border-warning/40 bg-warning/15 px-3.5 py-2 text-xs text-warning-foreground">
                    {planSummary.unclassifiedNote}
                  </div>
                )}

                {/* ACCURATELY HEDGED ALL-CLEAR LINES */}
                {(planSummary.noAccessChangesLine || planSummary.noDeveloperChangesLine) && (
                  <div
                    className="rounded-md border border-success/30 bg-success/10 px-3.5 py-2 space-y-1 text-xs"
                    title={planSummary.reassuranceSource}
                  >
                    {planSummary.noAccessChangesLine && (
                      <div className="font-medium text-success">{planSummary.noAccessChangesLine}</div>
                    )}
                    {planSummary.noDeveloperChangesLine && (
                      <div className="font-medium text-success">{planSummary.noDeveloperChangesLine}</div>
                    )}
                    <div className="text-[11px] text-muted-foreground">{planSummary.reassuranceSource}</div>
                  </div>
                )}

                {planSummary.developerFacingFlags.length > 0 && (
                  <div className="rounded-md border border-warning/35 bg-warning/10 px-3.5 py-2 space-y-1 text-xs">
                    <div className="font-medium text-warning-foreground">Developer-facing inputs changed</div>
                    <ul className="list-disc pl-5 space-y-0.5 text-muted-foreground">
                      {planSummary.developerFacingFlags.map((f) => (
                        <li key={f} className="break-words">
                          {f}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* PLAIN-LANGUAGE RESOURCE BUCKETS */}
                {planSummary.buckets.length > 0 ? (
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium text-muted-foreground">
                      Summary ({planSummary.totalChanges} {planSummary.totalChanges === 1 ? 'change' : 'changes'})
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {planSummary.buckets.map((bucket) => (
                        <div
                          key={bucket.id}
                          className="rounded-md border border-border/70 bg-muted/25 px-3 py-2 flex items-center justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-foreground truncate">{bucket.label}</div>
                            {Object.keys(bucket.actions).length > 0 && (
                              <div className="text-[11px] font-mono text-muted-foreground">
                                {actionCounts(bucket.actions)}
                              </div>
                            )}
                          </div>
                          <Badge variant="secondary" className="font-mono text-xs shrink-0">
                            {bucket.count}
                          </Badge>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="text-xs text-muted-foreground">No resource changes in this envelope.</div>
                )}

                <div className="rounded-md border border-border/70 bg-muted/35 px-3 py-2 space-y-1">
                  <div className="text-xs text-muted-foreground">Envelope (what you approve):</div>
                  <div className="font-mono text-xs font-medium break-all">{plan.envelopeSha}</div>
                  {plan.approveBy && (
                    <div className="text-xs text-muted-foreground pt-0.5">
                      Approve by {utc(new Date(plan.approveBy).toISOString())}.
                    </div>
                  )}
                </div>

                {/* FULL RAW ENVELOPE & PER-STAGE BREAKDOWN FOR AUDITORS */}
                <details
                  open={planSummary.expandRawByDefault}
                  className="rounded-md border border-border/70 bg-card/50"
                >
                  <summary className="flex cursor-pointer items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-muted-foreground hover:text-foreground">
                    <span>Raw envelope &amp; per-stage breakdown</span>
                    <ChevronDown className="size-3.5" />
                  </summary>
                  <div className="border-t border-border/60 p-3 space-y-2">
                    {Object.entries(plan.stages).map(([stage, card]) => {
                      const summary = counted(card);
                      const hasChanges = summary !== 'no changes';
                      const rawEntries = plan.envelopeStages?.[stage] ?? [];
                      return (
                        <div
                          key={stage}
                          className={cn(
                            'rounded-md border px-3 py-2 space-y-1',
                            hasChanges ? 'border-border bg-card' : 'border-border/60 bg-muted/30'
                          )}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-medium text-xs">{STAGE[stage] ?? stage}</span>
                            <span
                              className={cn(
                                'text-xs font-mono',
                                hasChanges ? 'text-foreground font-medium' : 'text-muted-foreground'
                              )}
                            >
                              {summary}
                            </span>
                          </div>
                          {card.deletes_and_replaces.length > 0 && (
                            <div className="text-xs text-destructive break-words">
                              Deletes and replaces: {card.deletes_and_replaces.join(', ')}
                            </div>
                          )}
                          {card.access.length > 0 && (
                            <div className="text-xs break-words">Changes who can do what: {card.access.join(', ')}</div>
                          )}
                          {rawEntries.length > 0 && (
                            <ul className="mt-1 space-y-0.5 font-mono text-[11px] text-muted-foreground break-all">
                              {rawEntries.map((entry) => (
                                <li key={entry}>{entry}</li>
                              ))}
                            </ul>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </details>
              </div>
            ) : plan?.problem ? (
              <Failed error={plan.problem} nextAction={plan.problemNextAction} />
            ) : (
              <div className="text-sm text-muted-foreground">Not planned yet.</div>
            )}
          </Panel>
        </div>

        <div data-testid="change-set-approve-panel">
          <Panel
            title="Approve and apply"
            source="the approvals table and its Delta history, read as you; the install record"
          >
            <div className="space-y-3 text-sm">
              {latest.map((a) => (
                <div key={`${a.envelopeSha}-${a.approvedAt}`} className="space-y-2">
                  <div>
                    Approved by {a.approver ?? 'an approver'}
                    {a.byYou ? ' (you)' : ''} {a.approvedAt ? ago(a.approvedAt) : ''}
                    {a.expiresAt ? `; it counts until ${utc(a.expiresAt)}` : ''}.
                  </div>
                  {a.byYou && onlyApprover && (
                    <div className="rounded-md border border-warning/35 bg-warning/15 px-3 py-2 text-xs text-warning-foreground">
                      You&apos;re the approvers group&apos;s only member, so no second person reviewed this plan (one
                      person may draft and approve).
                    </div>
                  )}
                </div>
              ))}
              {linked && (
                <div className="text-xs text-muted-foreground break-words">
                  Linked eval run <span className="font-mono">{linked.run_id}</span>: verdict{' '}
                  {linked.verdict ?? 'none recorded'}, variant {linked.variant ?? 'as shipped'}
                  {linked.gated_at ? `, gated ${linked.gated_at}` : ''}.
                </div>
              )}
              {(linked?.measurementGroup ?? data.linkedMeasurementGroup) && (
                <MeasurementGroupCard summary={(linked?.measurementGroup ?? data.linkedMeasurementGroup)!} compact />
              )}
              <label className="block space-y-1">
                <span className="text-xs font-medium">Eval run this approval relied on (optional)</span>
                <input
                  type="text"
                  className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm font-mono"
                  value={verdictId}
                  onChange={(e) => {
                    setVerdictTouched(true);
                    setVerdictId(e.target.value);
                  }}
                  placeholder="job-123456"
                  disabled={busy}
                />
                {suggestedVerdictId && verdictId.trim() === suggestedVerdictId && (
                  <span className="block text-[11px] text-primary">
                    Pre-filled from this change set&apos;s note (<code>{suggestedVerdictId}</code>). Clear it to approve
                    without linking an eval run.
                  </span>
                )}
                <span className="block text-[11px] text-muted-foreground">
                  The gate run&apos;s run_id, as the Evals page shows it. It&apos;s checked to exist and saved with your
                  approval; leave it empty to approve without one.
                </span>
              </label>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant={can.apply === null && plan ? 'outline' : can.plan === null ? 'default' : 'outline'}
                  disabled={busy || can.plan !== null}
                  title={can.plan ?? undefined}
                  onClick={() => void act('plan', {})}
                >
                  Plan
                </Button>
                <Button
                  variant={can.approve === null && plan?.envelopeSha ? 'default' : 'outline'}
                  disabled={busy || can.approve !== null || !plan?.envelopeSha}
                  title={can.approve ?? undefined}
                  onClick={() =>
                    plan &&
                    void act('approve', {
                      plan_run: String(plan.run),
                      sha256: plan.envelopeSha,
                      ...(verdictId.trim() ? { verdict_id: verdictId.trim() } : {}),
                    })
                  }
                >
                  Approve envelope {plan?.envelopeSha ? short(plan.envelopeSha) : ''}
                </Button>
                <Button
                  variant={can.apply === null && plan ? 'outline' : 'outline'}
                  disabled={busy || can.apply !== null || !plan}
                  title={can.apply ?? undefined}
                  onClick={() => plan && void act('apply', { plan_run: String(plan.run) })}
                >
                  Apply
                </Button>
              </div>
              {[can.plan, can.approve, can.apply]
                .filter((why, i, all): why is string => !!why && all.indexOf(why) === i)
                .map((why) => (
                  <div key={why} className="text-xs text-muted-foreground break-words">
                    {why}
                  </div>
                ))}
            </div>
          </Panel>
        </div>

        <details
          data-testid="change-set-what-changes-details"
          className="rounded-xl border border-border bg-card shadow-xs"
        >
          <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-3.5 text-sm font-medium text-foreground hover:bg-muted/30 [&::-webkit-details-marker]:hidden">
            <div className="min-w-0">
              <span>What it changes</span>
              {change.note && (
                <span className="ml-2 text-xs font-normal text-muted-foreground truncate">{change.note}</span>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <Badge variant="secondary" className="font-mono text-[11px]">
                {short(change.base.inputs)} → {short(change.tree.inputs)}
              </Badge>
              <ChevronDown className="size-4 text-muted-foreground" />
            </div>
          </summary>
          <div className="border-t border-border/70 px-5 py-4 space-y-2 text-sm">
            <div className="font-mono text-xs text-muted-foreground">
              inputs {short(change.base.inputs)} → {short(change.tree.inputs)}, release {short(change.tree.release)}
            </div>
            <div className="flex flex-wrap items-center gap-2 rounded border bg-muted/30 px-2.5 py-1.5 text-xs">
              <span className="text-muted-foreground">
                {change.status === 'applied' ? 'Applied inputs digest:' : 'Target inputs digest:'}
              </span>
              <code data-testid="full-inputs-digest" className="font-mono break-all select-all">
                {change.tree.inputs}
              </code>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6 px-2 text-[11px]"
                onClick={() => {
                  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
                    void navigator.clipboard.writeText(change.tree.inputs).then(() => {
                      setCopiedDigest(true);
                      setTimeout(() => setCopiedDigest(false), 1500);
                    });
                  }
                }}
              >
                {copiedDigest ? 'Copied' : 'Copy full digest'}
              </Button>
            </div>
            {plan?.flags.length ? (
              <ul className="list-disc pl-5 space-y-1">
                {plan.flags.map((f) => (
                  <li key={f} className="break-words">
                    {f}
                  </li>
                ))}
              </ul>
            ) : (
              <div className="text-muted-foreground">Plan it to see what it changes.</div>
            )}
            <div className="pt-1 text-[11px] text-muted-foreground">
              Source: the plan run&apos;s change step: cap-deploy&apos;s diff of the applied inputs and the change set
              (changed settings named; secret values redacted; full file text below)
            </div>
          </div>
        </details>

        <details
          open={filesHaveAlert || undefined}
          data-testid="change-set-files-details"
          className="rounded-xl border border-border bg-card shadow-xs"
        >
          <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-3.5 text-sm font-medium text-foreground hover:bg-muted/30 [&::-webkit-details-marker]:hidden">
            <div className="min-w-0">
              <span>Files in this change set</span>
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                SHA-256 verified verbatim input files
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {filesHaveAlert && <StatusBadge tone="bad">Attention required</StatusBadge>}
              {filesState.data && (
                <Badge variant="secondary" className="font-mono text-[11px]">
                  {filesState.data.files.length} {filesState.data.files.length === 1 ? 'file' : 'files'}
                </Badge>
              )}
              <ChevronDown className="size-4 text-muted-foreground" />
            </div>
          </summary>
          <div className="border-t border-border/70 px-5 py-4 space-y-3">
            <p className="text-xs text-muted-foreground">
              Every file listed in change.json, read as you and verified against its SHA-256 before display (secret
              values such as http_headers, tokens, and API keys are redacted; access lists such as secret_recorders are
              shown verbatim).
            </p>
            {filesState.error ? (
              <Failed error={filesState.error} nextAction={filesState.nextAction} />
            ) : filesState.loading || !filesState.data ? (
              <Loading rows={2} />
            ) : filesState.data.files.length === 0 ? (
              <div className="text-sm text-muted-foreground">
                No input files in this change set (release upgrade only).
              </div>
            ) : (
              <div className="space-y-3 text-sm">
                {filesState.data.truncatedFileList && (
                  <div className="rounded-md border border-warning/40 bg-warning/15 px-3 py-2 text-xs text-warning-foreground">
                    This change set lists more than 50 files; only the first 50 files are loaded below.
                  </div>
                )}
                {filesState.data.files.map((file) => {
                  const hasMismatch = file.integrityMismatch || (!file.verified && file.op !== 'delete');
                  const invisibleCodes =
                    file.invisibleChars && file.invisibleChars.length > 0
                      ? file.invisibleChars
                      : file.content
                        ? detectInvisibleUnicode(file.content)
                        : [];
                  return (
                    <div key={file.path} className="rounded-md border border-border/80 bg-card/60 p-3 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                          <StatusBadge tone={FILE_OP_TONE[file.op]}>{file.op}</StatusBadge>
                          <span className="font-mono text-xs font-medium break-all text-foreground">{file.path}</span>
                          {file.mode === '100755' && (
                            <Badge variant="outline" className="font-mono text-[11px]">
                              executable 100755
                            </Badge>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          <span className="font-mono text-xs text-muted-foreground">
                            {file.op === 'delete'
                              ? 'deleted'
                              : file.sizeBytes !== null
                                ? `${file.sizeBytes} bytes`
                                : 'size unavailable'}
                          </span>
                          {invisibleCodes.length > 0 && (
                            <StatusBadge tone="bad">invisible Unicode ({invisibleCodes.join(', ')})</StatusBadge>
                          )}
                          {file.op !== 'delete' &&
                            (hasMismatch ? (
                              <StatusBadge tone="bad">
                                SHA-256 mismatch{file.sha256 ? ` (${short(file.sha256)})` : ''}
                              </StatusBadge>
                            ) : file.verified && file.sha256 ? (
                              <StatusBadge tone="good">sha256 {short(file.sha256)} verified</StatusBadge>
                            ) : (
                              <StatusBadge tone="warn">unverified</StatusBadge>
                            ))}
                        </div>
                      </div>

                      {hasMismatch && (
                        <div className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-xs text-destructive font-medium break-words">
                          Integrity mismatch — refusing to display tampered file.{' '}
                          {file.refusedReason ?? 'File SHA-256 does not match change.json.'}
                        </div>
                      )}

                      {!hasMismatch && invisibleCodes.length > 0 && (
                        <div className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-xs text-destructive font-medium break-words">
                          Invisible, format, tag, or private-use Unicode detected ({invisibleCodes.join(', ')}) — shown
                          inline below as &lt;U+XXXX&gt; so hidden text cannot conceal instructions.
                        </div>
                      )}

                      {!hasMismatch && file.binary && (
                        <div className="rounded-md border border-warning/40 bg-warning/15 px-3 py-2 text-xs text-warning-foreground break-words">
                          Binary file refused: {file.refusedReason ?? 'Binary content cannot be displayed as text.'}
                        </div>
                      )}

                      {!hasMismatch && !file.binary && file.truncated && (
                        <div className="rounded-md border border-warning/40 bg-warning/15 px-3 py-2 text-xs text-warning-foreground break-words">
                          Size limit reached: {file.refusedReason ?? 'File exceeds verbatim display size cap.'}
                        </div>
                      )}

                      {!hasMismatch && !file.binary && !file.truncated && file.refusedReason && (
                        <div className="rounded-md border border-warning/40 bg-warning/15 px-3 py-2 text-xs text-warning-foreground break-words">
                          {file.refusedReason}
                        </div>
                      )}

                      {!hasMismatch &&
                        !file.binary &&
                        file.verified &&
                        file.content !== null &&
                        (() => {
                          const allLines = file.content.split('\n');
                          const omittedLines = Math.max(0, allLines.length - MAX_FILE_DISPLAY_LINES);
                          const visibleContent =
                            omittedLines > 0 ? allLines.slice(0, MAX_FILE_DISPLAY_LINES).join('\n') : file.content;
                          return (
                            <div className="space-y-1">
                              <pre className="max-h-96 overflow-auto rounded border border-border/60 bg-muted/40 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
                                {renderWithVisibleUnicode(visibleContent)}
                              </pre>
                              {omittedLines > 0 && (
                                <div className="text-xs font-mono text-muted-foreground">
                                  +{omittedLines} more lines (showing first {MAX_FILE_DISPLAY_LINES} of{' '}
                                  {allLines.length} lines)
                                </div>
                              )}
                            </div>
                          );
                        })()}
                    </div>
                  );
                })}
              </div>
            )}
            <div className="text-[11px] text-muted-foreground">
              Source: cap_ops/changes, read as you (OBO) and checked against change.json
            </div>
          </div>
        </details>

        {record && (
          <details
            open={installHasAlert || undefined}
            data-testid="change-set-install-record-details"
            className="rounded-xl border border-border bg-card shadow-xs"
          >
            <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-3.5 text-sm font-medium text-foreground hover:bg-muted/30 [&::-webkit-details-marker]:hidden">
              <div className="min-w-0">
                <span>The install, as its record says</span>
                <span className="ml-2 font-mono text-xs font-normal text-muted-foreground">
                  release {short(record.release)} · {record.status}
                </span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {installHasAlert && <StatusBadge tone="warn">Command center deploy owed</StatusBadge>}
                <ChevronDown className="size-4 text-muted-foreground" />
              </div>
            </summary>
            <div className="border-t border-border/70 px-5 py-4 space-y-1.5 text-sm">
              <div className="font-mono text-xs text-muted-foreground">
                release {short(record.release)}, inputs{' '}
                {record.inputsDigest ? short(record.inputsDigest) : 'as installed'}, {record.status}
              </div>
              <div>
                Last change applied: <span className="font-medium">{record.appliedChange ?? 'none'}</span>
                {record.appliedAt ? `, ${ago(record.appliedAt)}` : ''}
              </div>
              {'adminCodeAt' in record && (
                <div
                  className={
                    record.adminCodeAt === null ? 'text-warning-foreground text-xs' : 'text-xs text-muted-foreground'
                  }
                >
                  Command center code:{' '}
                  {record.adminCodeAt === null
                    ? 'owed: the last upgrade applied, and deploying this app from it failed. Apply that change again with the same plan run'
                    : `deployed ${ago(record.adminCodeAt ?? null)}`}
                </div>
              )}
              <div className="pt-1 text-[11px] text-muted-foreground">
                Source: cap-deploy&apos;s install record in the kit folder, read as you
              </div>
            </div>
          </details>
        )}
      </div>
    </div>
  );
}
