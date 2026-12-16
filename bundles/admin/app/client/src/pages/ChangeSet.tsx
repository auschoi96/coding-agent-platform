import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { Badge, Button } from '@databricks/appkit-ui/react';
import { AlertCircle, AlertTriangle, ArrowLeft, Check, ChevronDown, Circle, Sparkles } from 'lucide-react';
import { CAP_OPEN_ASSISTANT_EVENT } from '@/components/GettingStartedCard';
import { KitBanner } from '@/components/kit/KitBanner';
import { MeasurementGroupCard } from '@/components/MeasurementGroupCard';
import { ReviewProvenancePill } from '@/components/Wp38AuditPanels';
import {
  ExternalLink,
  Failed,
  Loading,
  Panel,
  PlainInlineCode,
  RunningNote,
  SourceInfoPopover,
  StatusBadge,
  Stepper,
} from '@/components/ui';
import { WATCH_TOKEN_HEADER, WATCH_TOKEN_REJECTED_CODE } from '@/lib/actions';
import { useAssistantAvailability } from '@/lib/assistant-availability';
import { useJson } from '@/lib/kit';
import { ago, utc } from '@/lib/format';
import {
  createVisibilityAwareScheduler,
  nextShortRunPollDelayMs,
  SHORT_RUN_INITIAL_POLL_MS,
} from '@/lib/poll-visibility';
import type { ChangeDetail, ChangeFileOp, ChangeSetFilesResponse, RunResult, StageCard } from '@/lib/types';
import {
  STATUS,
  extractEvalRunIdFromNote,
  isDuplicateStatusDetail,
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
  readonly status: number | null;
  readonly code: string | null;
  constructor(
    message: string,
    nextAction: string | null = null,
    status: number | null = null,
    code: string | null = null
  ) {
    super(message);
    this.nextAction = nextAction;
    this.status = status;
    this.code = code;
  }
}

function extractErrorFields(
  body: unknown,
  fallback: string
): { error: string; nextAction: string | null; code: string | null } {
  if (body && typeof body === 'object') {
    const rec = body as Record<string, unknown>;
    const err = typeof rec.error === 'string' && rec.error ? rec.error : fallback;
    const next = typeof rec.nextAction === 'string' && rec.nextAction ? rec.nextAction : null;
    const code = typeof rec.code === 'string' && rec.code ? rec.code : null;
    return { error: err, nextAction: next, code };
  }
  return { error: fallback, nextAction: null, code: null };
}

// The eval run an approval linked, as the server read it (the latest gate row of that run_id).
type LinkedVerdict = {
  run_id: string;
  verdict: string | null;
  variant: string | null;
  gated_at: string | null;
  card_incomplete_kinds?: string | null;
  card_review_provenance?: string | null;
  measurementGroup?: MeasurementGroupSummary | null;
};
type ActionOut = {
  run?: number;
  verdict?: LinkedVerdict | null;
  approved?: string;
  plan_run?: number;
  sha256?: string;
};

export { ActionError, post as postChangeAction, RunWatch };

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
    throw new ActionError(parsed.error, parsed.nextAction, r.status, parsed.code);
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
    let transientCount = 0;
    let watchToken: string | null = null;
    const startedAtMs = Date.now();

    const tick = async () => {
      if (!live) return;
      try {
        const url = `/api/cc/change-sets/${encodeURIComponent(id)}/runs/${run}`;
        const sentToken = watchToken;
        let r = sentToken
          ? await fetch(url, { cache: 'no-store', headers: { [WATCH_TOKEN_HEADER]: sentToken } })
          : await fetch(url);
        let raw: unknown = await r.json().catch(() => null);
        if (!r.ok && sentToken && r.status === 403) {
          const parsedRejected = extractErrorFields(raw, `HTTP ${r.status}`);
          if (parsedRejected.code === WATCH_TOKEN_REJECTED_CODE) {
            // App restart / second instance / OAuth rotation: clear stale token and perform
            // AT MOST ONE live OBO re-mint without X-CAP-Watch-Token. If that also fails (403), stop immediately.
            watchToken = null;
            r = await fetch(url);
            raw = await r.json().catch(() => null);
          }
        }
        if (!r.ok) {
          if (isTransientHttpStatus(r.status) && transientCount < MAX_TRANSIENT_RETRIES) {
            transientCount += 1;
            if (live) setRetrying(transientCount);
            scheduler.schedule(SHORT_RUN_INITIAL_POLL_MS);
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
        if (typeof body.watch_token === 'string' && body.watch_token) {
          watchToken = body.watch_token;
        }
        setSeen(body);
        if (ACTIVE.includes(body.state)) {
          scheduler.schedule(nextShortRunPollDelayMs(body.state, Date.now() - startedAtMs));
        } else {
          scheduler.stop();
          onEndRef.current(body);
        }
      } catch (e) {
        if (!live) return;
        if (!(e instanceof ActionError) && transientCount < MAX_TRANSIENT_RETRIES) {
          transientCount += 1;
          setRetrying(transientCount);
          scheduler.schedule(SHORT_RUN_INITIAL_POLL_MS);
          return;
        }
        scheduler.stop();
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

    const scheduler = createVisibilityAwareScheduler(() => {
      void tick();
    });
    scheduler.runNow();
    return () => {
      live = false;
      watchToken = null;
      scheduler.stop();
    };
  }, [id, run]);

  if (error) return <Failed error={error.message} nextAction={error.nextAction} />;
  if (!seen && retrying > 0) {
    return (
      <div className="space-y-2 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge tone="warn" busy>
            Retrying
          </StatusBadge>
          <span className="font-medium text-warning-foreground">
            App restarting, retrying… (attempt {retrying}/{MAX_TRANSIENT_RETRIES})
          </span>
        </div>
        <RunningNote heading="Reconnecting to Databricks..." data-testid="changeset-run-running-note">
          During an upgrade apply, deploying the command center briefly restarts this app. Polling will resume
          automatically.
        </RunningNote>
      </div>
    );
  }
  if (!seen) {
    return (
      <div className="space-y-2 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge tone="info" busy>
            Starting
          </StatusBadge>
          <span className="text-xs text-muted-foreground">Run {run}</span>
        </div>
        <RunningNote heading="Starting change set run..." data-testid="changeset-run-running-note">
          This is running in the background. You can leave this page; the status updates here while open.
        </RunningNote>
      </div>
    );
  }
  const issues = runIssues(seen.steps);
  const isRunActive = ACTIVE.includes(seen.state) || retrying > 0;
  const runTone = isRunActive ? 'info' : seen.result === 'SUCCESS' && issues.length === 0 ? 'good' : 'bad';
  return (
    <div className="space-y-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge tone={runTone} busy={isRunActive}>
          {seen.state}
          {seen.result ? ` · ${seen.result}` : ''}
        </StatusBadge>
        <span>
          Run <ExternalLink href={seen.url}>{run}</ExternalLink> ({seen.mode}): {seen.state}
          {seen.result ? `, ${seen.result}` : ''}
        </span>
      </div>
      {isRunActive && (
        <RunningNote
          heading={seen.mode === 'apply' ? 'Applying change set...' : 'Planning change set...'}
          data-testid="changeset-run-running-note"
        >
          This is running in the background. You can leave this page; the status updates here while open.
        </RunningNote>
      )}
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
  const {
    data: liveData,
    loading,
    error,
    nextAction,
  } = useJson<ChangeDetail>(`/api/cc/change-sets/${encodeURIComponent(id)}?n=${n}`);
  const matchingLiveData = liveData?.change.id === id ? liveData : null;
  const [cachedDetail, setCachedDetail] = useState<{ id: string; detail: ChangeDetail } | null>(null);
  if (matchingLiveData && (cachedDetail?.id !== id || cachedDetail.detail !== matchingLiveData)) {
    setCachedDetail({ id, detail: matchingLiveData });
  }
  const data = matchingLiveData ?? (cachedDetail?.id === id ? cachedDetail.detail : null);
  const filesState = useJson<ChangeSetFilesResponse>(`/api/cc/changes/${encodeURIComponent(id)}/files`);
  const assistant = useAssistantAvailability();
  const assistantAvailable = assistant.available;
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ error: string; nextAction: string | null } | null>(null);
  const [approveRefusal, setApproveRefusal] = useState<{
    error: string;
    nextAction: string | null;
    code: string | null;
    verdictId: string;
    planRun: number | null;
    envelopeSha: string | null;
    nonce: number;
  } | null>(null);
  const [acknowledgeBehaviorHack, setAcknowledgeBehaviorHack] = useState(false);
  const [approveTransientError, setApproveTransientError] = useState<{
    error: string;
    nextAction: string | null;
    nonce: number;
  } | null>(null);
  const [run, setRun] = useState<number | null>(null);
  const [runEndedWithIssue, setRunEndedWithIssue] = useState(false);
  const [pendingSyncRun, setPendingSyncRun] = useState<{
    run: number;
    mode: string | null;
    attempts: number;
  } | null>(null);
  const [verdictId, setVerdictId] = useState('');
  const [verdictTouched, setVerdictTouched] = useState(false);
  const [linked, setLinked] = useState<LinkedVerdict | null>(null);
  const [rawOpenManual, setRawOpenManual] = useState(false);
  const rawEnvelopeRef = useRef<HTMLDetailsElement | null>(null);
  const approveRefusalRef = useRef<HTMLDivElement | null>(null);
  const approveTransientRef = useRef<HTMLDivElement | null>(null);
  const reload = useCallback(() => setN((x) => x + 1), []);
  const openRawEnvelope = useCallback(() => {
    setRawOpenManual(true);
    const el = rawEnvelopeRef.current;
    if (el) {
      el.open = true;
      el.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    }
  }, []);

  const suggestedVerdictId = useMemo(() => extractEvalRunIdFromNote(data?.change?.note), [data?.change?.note]);

  const activeApproveRefusal =
    approveRefusal &&
    approveRefusal.verdictId === verdictId.trim() &&
    approveRefusal.planRun === (data?.plan?.run ?? null) &&
    approveRefusal.envelopeSha === (data?.plan?.envelopeSha ?? null)
      ? approveRefusal
      : null;

  useEffect(() => {
    setRun(null);
    setRunEndedWithIssue(false);
    setPendingSyncRun(null);
    setVerdictId('');
    setVerdictTouched(false);
    setApproveRefusal(null);
    setAcknowledgeBehaviorHack(false);
    setApproveTransientError(null);
    setProblem(null);
  }, [id]);

  // After a plan/apply Job finishes, jobs/runs/list can briefly lag jobs/runs/get.
  // Retry reload() on a bounded schedule until the refreshed ChangeDetail reflects the finished run
  // so Approve (or the updated status) appears automatically without a manual page reload.
  useEffect(() => {
    if (!pendingSyncRun || loading || !matchingLiveData) return;
    const stillActive = matchingLiveData.active.some((r) => r.run === pendingSyncRun.run);
    const planCaughtUp = pendingSyncRun.mode !== 'plan' || matchingLiveData.plan?.run === pendingSyncRun.run;
    const applyCaughtUp =
      pendingSyncRun.mode !== 'apply' ||
      matchingLiveData.change.status === 'applied' ||
      matchingLiveData.change.status === 'failed' ||
      matchingLiveData.lastApply?.run === pendingSyncRun.run ||
      matchingLiveData.record?.appliedChange === id;
    if (!stillActive && planCaughtUp && applyCaughtUp) {
      setPendingSyncRun(null);
      return;
    }
    if (pendingSyncRun.attempts >= 6) {
      setPendingSyncRun(null);
      return;
    }
    const timer = setTimeout(() => {
      setPendingSyncRun((prev) => (prev ? { ...prev, attempts: prev.attempts + 1 } : null));
      reload();
    }, 1500);
    return () => clearTimeout(timer);
  }, [pendingSyncRun, matchingLiveData, loading, reload, id]);

  useEffect(() => {
    if (!verdictTouched && suggestedVerdictId && !verdictId) {
      setVerdictId(suggestedVerdictId);
    }
  }, [verdictTouched, suggestedVerdictId, verdictId]);

  useEffect(() => {
    if (!activeApproveRefusal) return;
    const el = approveRefusalRef.current;
    if (el) {
      el.focus();
      el.scrollIntoView?.({ behavior: 'auto', block: 'nearest' });
    }
  }, [activeApproveRefusal]);

  useEffect(() => {
    if (!approveTransientError) return;
    const el = approveTransientRef.current;
    if (el) {
      el.focus();
      el.scrollIntoView?.({ behavior: 'auto', block: 'nearest' });
    }
  }, [approveTransientError]);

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

  if (error && !data) {
    return <Failed error={error} nextAction={nextAction} hint={<Link to="/change-sets">All change sets</Link>} />;
  }
  if (!data) return <Loading rows={6} />;
  const { change, plan, can, record, approvals } = data;
  const act = async (action: 'plan' | 'approve' | 'apply', body: object) => {
    setBusy(true);
    setProblem(null);
    setApproveTransientError(null);
    if (action === 'approve' || action === 'plan') setApproveRefusal(null);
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
      const errorMsg = e instanceof Error ? e.message : String(e);
      const actionHint = e instanceof ActionError ? e.nextAction : null;
      if (action === 'approve') {
        const isServerRefusal = e instanceof ActionError && e.status !== null && e.status >= 400 && e.status < 500;
        if (isServerRefusal) {
          const code = e instanceof ActionError ? e.code : null;
          if (code !== 'BEHAVIOR_HACK_ACK_REQUIRED') {
            setAcknowledgeBehaviorHack(false);
          }
          setApproveRefusal((prev) => ({
            error: errorMsg,
            nextAction: actionHint,
            code,
            verdictId: verdictId.trim(),
            planRun: plan?.run ?? null,
            envelopeSha: plan?.envelopeSha ?? null,
            nonce: (prev?.nonce ?? 0) + 1,
          }));
        } else {
          setApproveTransientError((prev) => ({
            error: errorMsg,
            nextAction: actionHint,
            nonce: (prev?.nonce ?? 0) + 1,
          }));
        }
      } else {
        setProblem({
          error: errorMsg,
          nextAction: actionHint,
        });
      }
    } finally {
      setBusy(false);
    }
  };
  const submitApprove = () => {
    if (!plan) return;
    void act('approve', {
      plan_run: String(plan.run),
      sha256: plan.envelopeSha,
      ...(verdictId.trim() ? { verdict_id: verdictId.trim() } : {}),
      ...(acknowledgeBehaviorHack ? { acknowledgeBehaviorHack: true } : {}),
    });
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

  // Kit §9.5 & §11: strictly AT MOST ONE Navy button (`variant="default"`) on the entire change detail page.
  // When Approve is refused (409), keep Approve in the primary slot as disabled outline (not navy) until the
  // eval-run field or the plan changes — EXCEPT when code === 'BEHAVIOR_HACK_ACK_REQUIRED' and the human
  // explicitly checks the behaviour-hack acknowledgement checkbox.
  const isBehaviorHackAckRequired = activeApproveRefusal?.code === 'BEHAVIOR_HACK_ACK_REQUIRED';
  const approveBlockReason =
    can.approve ??
    (isBehaviorHackAckRequired
      ? acknowledgeBehaviorHack
        ? null
        : 'Check the behaviour hack acknowledgement box before approving.'
      : (activeApproveRefusal?.error ?? null));
  const showApproveInPrimarySlot =
    can.approve === null && Boolean(plan?.envelopeSha) && !(can.apply === null && Boolean(plan));
  const primaryAction: 'apply' | 'approve' | 'plan' | null =
    can.apply === null && Boolean(plan)
      ? 'apply'
      : showApproveInPrimarySlot && (!activeApproveRefusal || (isBehaviorHackAckRequired && acknowledgeBehaviorHack))
        ? 'approve'
        : !showApproveInPrimarySlot && can.plan === null
          ? 'plan'
          : null;

  const activeGroupSummary = linked?.measurementGroup ?? data.linkedMeasurementGroup ?? null;
  const linkedVerdict = linked?.verdict?.toLowerCase() ?? null;
  const evalCheckFailed = Boolean(
    activeApproveRefusal ||
      (activeGroupSummary
        ? activeGroupSummary.status === 'blocked' || activeGroupSummary.status === 'incomplete'
        : linkedVerdict === 'broken' || linkedVerdict === 'worse' || linkedVerdict === 'incomplete')
  );
  const evalCheckPassed =
    !activeApproveRefusal &&
    Boolean(
      activeGroupSummary
        ? activeGroupSummary.status === 'approve'
        : linkedVerdict === 'better' || linkedVerdict === 'safe' || linkedVerdict === 'no_breakage'
    );
  const plainTitle = change.note?.trim() || change.id;
  const titleIsIdentifier = !change.note?.trim();
  const planCheckState: 'pass' | 'fail' | 'pending' = plan?.stages ? 'pass' : plan?.problem ? 'fail' : 'pending';
  const blockers = [can.plan, can.approve, can.apply].filter(
    (why, i, all): why is string => Boolean(why) && all.indexOf(why) === i
  );
  const planSourceText = plan
    ? `plan run ${plan.run}${plan.endedAt ? `, ended ${ago(new Date(plan.endedAt).toISOString())}` : ''}: cap-deploy's card and envelope. Everything apply may do is summarized first by access and destructive risk, then by resource group. Apply stops before any stage writes outside this envelope.`
    : 'No plan run yet. Run Plan to generate the dry-run card and envelope.';

  const activeForChange = data.active.find((r) => r.change === id) ?? null;
  const watchedRun = run ?? (pendingSyncRun ? null : (activeForChange?.run ?? null));
  const isWatchedFromServer = run === null && watchedRun !== null;
  const planButtonLabel =
    change.status === 'failed' && data.lastApply?.refusedBeforeAnyStage === true ? 'Re-plan' : 'Plan';
  const approveButtonLabel = 'Approve plan';

  return (
    <div className="space-y-6">
      {error && (
        <div
          role="alert"
          data-testid="change-set-refresh-error"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-2.5 text-xs text-destructive"
        >
          <span className="min-w-0 break-words">
            Refresh failed: {error}
            {nextAction ? ` ${nextAction}` : ''}
          </span>
          <Button type="button" variant="outline" size="sm" onClick={reload}>
            Retry
          </Button>
        </div>
      )}
      {/* Header: back link, plain-word title, status badge, metadata, and horizontal stepper (board-changes-review.png) */}
      <header className="space-y-3" data-testid="change-set-header">
        <div>
          <Link
            to="/change-sets"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-link underline-offset-4 hover:underline"
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            <span>All change sets</span>
          </Link>
        </div>

        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1
                className={cn(
                  'text-[22px] font-semibold tracking-tight leading-snug text-foreground break-words',
                  titleIsIdentifier && 'font-mono'
                )}
              >
                {plainTitle}
              </h1>
              <StatusBadge tone={STATUS[change.status].tone} busy={change.status === 'running' && watchedRun !== null}>
                {STATUS[change.status].label}
              </StatusBadge>
              {change.upgrade && (
                <Badge variant="outline" className="font-mono text-xs">
                  upgrade to release {short(change.tree.release)}
                </Badge>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <span className="font-mono">{change.id}</span>
              {change.detail && !isDuplicateStatusDetail(change.status, change.detail) && <span>{change.detail}</span>}
              {plan?.endedAt && <span>planned {ago(new Date(plan.endedAt).toISOString())}</span>}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {canAskAssistant ? (
              <button
                type="button"
                data-testid="ask-assistant-explain-change-set"
                onClick={() =>
                  window.dispatchEvent(
                    new CustomEvent(CAP_OPEN_ASSISTANT_EVENT, { detail: { prompt: explainChangePrompt } })
                  )
                }
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted/50 cursor-pointer"
              >
                <Sparkles className="size-3.5 text-primary" aria-hidden="true" />
                <span>Ask the assistant to explain this</span>
              </button>
            ) : assistant.loading && userMayAskAssistant ? (
              <span
                aria-hidden="true"
                data-testid="ask-assistant-explain-placeholder"
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-transparent px-2.5 py-1.5 text-xs font-medium invisible pointer-events-none select-none"
              >
                <Sparkles className="size-3.5" aria-hidden="true" />
                <span>Ask the assistant to explain this</span>
              </span>
            ) : null}
          </div>
        </div>

        <Stepper steps={steps} />

        <div
          data-testid="change-set-next-step"
          data-next-step-key={nextStep.key}
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rule bg-muted/35 px-4 py-2.5 text-xs text-foreground"
        >
          <div className="min-w-0 leading-relaxed">
            <span className="font-semibold">{PAGE_PLAIN_COPY.changeSets.nextStepLabel}:</span>{' '}
            <span className="text-muted-foreground">
              <PlainInlineCode text={nextStep.text} />
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-3 shrink-0">
            {nextStep.key === 'applied' && (
              <Link
                to="/"
                data-testid="change-set-see-effect-home"
                className="shrink-0 text-xs font-medium text-link underline underline-offset-4 hover:opacity-80"
              >
                See effect on Home
              </Link>
            )}
            {(nextStep.key === 'applied' || nextStep.key === 'applying') && (
              <Link
                to="/changes"
                className="shrink-0 text-xs font-medium text-link underline underline-offset-4 hover:opacity-80"
              >
                Changes log
              </Link>
            )}
          </div>
        </div>
      </header>

      {problem && <Failed error={problem.error} nextAction={problem.nextAction} />}
      {pendingSyncRun !== null && watchedRun === null && (
        <RunningNote heading="Refreshing change set..." data-testid="change-set-syncing-note">
          Run {pendingSyncRun.run} finished. Loading updated plan and approval checks automatically...
        </RunningNote>
      )}
      {watchedRun !== null && (
        <Panel
          title={isWatchedFromServer ? 'Active run' : 'The run you started'}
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
            run={watchedRun}
            onEnd={(result) => {
              if (result.result === 'SUCCESS') {
                setPendingSyncRun({ run: result.run, mode: result.mode, attempts: 0 });
              }
              reload();
              if (shouldKeepRunVisible(result)) {
                setRun(result.run);
                setRunEndedWithIssue(true);
              } else {
                setRun(null);
                setRunEndedWithIssue(false);
              }
            }}
          />
        </Panel>
      )}

      {/* 2-column kit §9.5 layout: Left (8 cols) = Risk banners + What changes + Technical details; Right (4 cols) = Checks + single primary action */}
      <div className="grid gap-6 lg:grid-cols-12 items-start">
        {/* 1. Plan & Risk banners (Left column top) */}
        <div data-testid="change-set-plan-panel" className="lg:col-span-8 space-y-4 min-w-0">
          {plan?.stages && planSummary ? (
            <>
              {/* RED BANNERS FIRST, UNHEDGED (Kit §6 Banner, HANDOFF §7, always expanded) */}
              {planSummary.accessChanges.length > 0 && (
                <KitBanner
                  variant="risk"
                  title={`Changes who can do what (${planSummary.accessChanges.length})`}
                  testId="plan-banner-access"
                  action={
                    <Button type="button" variant="outline" size="sm" onClick={openRawEnvelope}>
                      Show resources
                    </Button>
                  }
                >
                  <ul className="list-disc pl-5 space-y-0.5 text-xs text-destructive break-words font-mono">
                    {planSummary.accessChanges.map((item) => (
                      <li key={`${item.stage}-${item.raw}`}>
                        <span className="font-sans font-medium">{STAGE[item.stage] ?? item.stage}:</span> {item.raw}
                      </li>
                    ))}
                  </ul>
                </KitBanner>
              )}

              {planSummary.destructiveChanges.length > 0 && (
                <KitBanner
                  variant="risk"
                  title={`Deletes or replaces (${planSummary.destructiveChanges.length})`}
                  testId="plan-banner-destructive"
                  action={
                    <Button type="button" variant="outline" size="sm" onClick={openRawEnvelope}>
                      Show resources
                    </Button>
                  }
                >
                  <ul className="list-disc pl-5 space-y-0.5 text-xs text-destructive break-words font-mono">
                    {planSummary.destructiveChanges.map((item) => (
                      <li key={`${item.stage}-${item.raw}`}>
                        <span className="font-sans font-medium">{STAGE[item.stage] ?? item.stage}:</span> {item.raw}
                      </li>
                    ))}
                  </ul>
                </KitBanner>
              )}

              {planSummary.gateWeakeningWarnings.length > 0 && (
                <KitBanner
                  variant="risk"
                  title={`Weakens eval quality gate (${planSummary.gateWeakeningWarnings.length})`}
                  testId="plan-banner-gate-weakening"
                >
                  <ul className="list-disc pl-5 space-y-0.5 text-xs text-destructive break-words font-mono">
                    {planSummary.gateWeakeningWarnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                </KitBanner>
              )}

              {planSummary.remoteDriftWarnings.length > 0 && (
                <KitBanner
                  variant="risk"
                  title={`This undoes a change made outside the kit (${planSummary.remoteDriftWarnings.length})`}
                  testId="plan-banner-remote-drift"
                >
                  <ul className="list-disc pl-5 space-y-0.5 text-xs text-destructive break-words font-mono">
                    {planSummary.remoteDriftWarnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                  <div className="mt-1.5 text-xs text-foreground">
                    Applying this plan overwrites live workspace edits back to the kit&apos;s configuration. If an
                    earlier approved apply stopped at a bundle stage (&quot;beyond the approved envelope&quot;), a
                    remote edit after that plan is why a fresh plan and approval are required.
                  </div>
                </KitBanner>
              )}

              {/* UNCLASSIFIED CATCH-ALL WARNING (BLOCKS BOTH REASSURANCE LINES) */}
              {planSummary.unclassifiedNote && <KitBanner variant="caution" title={planSummary.unclassifiedNote} />}

              {/* ACCURATELY HEDGED ALL-CLEAR LINES */}
              {(planSummary.noAccessChangesLine || planSummary.noDeveloperChangesLine) && (
                <KitBanner
                  variant="success"
                  title={planSummary.noAccessChangesLine ?? planSummary.noDeveloperChangesLine}
                  titleAttr={planSummary.reassuranceSource}
                >
                  {planSummary.noAccessChangesLine && planSummary.noDeveloperChangesLine && (
                    <div className="font-medium text-foreground">{planSummary.noDeveloperChangesLine}</div>
                  )}
                  <div className="text-xs text-muted-foreground">{planSummary.reassuranceSource}</div>
                </KitBanner>
              )}

              {planSummary.developerFacingFlags.length > 0 && (
                <KitBanner variant="caution" title="Developer-facing inputs changed">
                  <ul className="list-disc pl-5 space-y-0.5 text-muted-foreground">
                    {planSummary.developerFacingFlags.map((f) => (
                      <li key={f} className="break-words">
                        {f}
                      </li>
                    ))}
                  </ul>
                </KitBanner>
              )}

              {/* What changes card (kit §9.5) */}
              <section aria-label="What changes" className="rounded-xl border border-border bg-card p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h2 className="text-[15px] font-semibold leading-snug text-foreground">What changes</h2>
                    <SourceInfoPopover source={planSourceText} compact />
                  </div>
                  <ExternalLink href={plan.url}>Plan run {plan.run}</ExternalLink>
                </div>

                {plan.flags.length > 0 && (
                  <ul
                    data-testid="change-set-plain-flags"
                    className="divide-y divide-rule rounded-lg border border-rule bg-background/60"
                  >
                    {plan.flags.map((flag) => (
                      <li key={flag} className="px-3.5 py-2.5 text-xs text-foreground break-words leading-relaxed">
                        {flag}
                      </li>
                    ))}
                  </ul>
                )}

                {planSummary.buckets.length > 0 ? (
                  <div className="space-y-2">
                    <div className="text-xs font-medium text-muted-foreground">
                      Summary ({planSummary.totalChanges} {planSummary.totalChanges === 1 ? 'change' : 'changes'})
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      {planSummary.buckets.map((bucket) => (
                        <div
                          key={bucket.id}
                          className="rounded-lg border border-rule bg-background/80 px-3.5 py-2.5 flex items-center justify-between gap-2"
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-foreground break-words leading-snug">
                              {bucket.label}
                            </div>
                            {Object.keys(bucket.actions).length > 0 && (
                              <div className="text-xs font-mono text-muted-foreground">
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

                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-rule pt-3">
                  <div className="text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">
                      The dry run touches {planSummary.totalChanges}{' '}
                      {planSummary.totalChanges === 1 ? 'resource' : 'resources'}
                    </span>
                    {plan.approveBy ? ` · Approve by ${utc(new Date(plan.approveBy).toISOString())}` : ''}
                  </div>
                  <Button type="button" variant="outline" size="sm" onClick={openRawEnvelope}>
                    Show resources
                  </Button>
                </div>
              </section>

              {/* Raw envelope & per-stage breakdown: stays open by default whenever expandRawByDefault is true (HANDOFF §7) */}
              <details
                ref={rawEnvelopeRef}
                open={rawOpenManual || planSummary.expandRawByDefault || undefined}
                className="rounded-xl border border-border bg-card overflow-hidden"
              >
                <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-5 py-3 text-xs font-medium text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
                  <span>Raw envelope &amp; per-stage breakdown</span>
                  <ChevronDown className="size-4 shrink-0" aria-hidden="true" />
                </summary>
                <div className="border-t border-rule p-4 space-y-2.5">
                  <div className="rounded-md border border-rule bg-muted/30 px-3 py-2 space-y-1">
                    <div className="text-xs text-muted-foreground">Envelope (what you approve):</div>
                    <div className="font-mono text-xs font-medium break-all text-foreground">{plan.envelopeSha}</div>
                  </div>
                  {Object.entries(plan.stages).map(([stage, card]) => {
                    const summary = counted(card);
                    const hasChanges = summary !== 'no changes';
                    const rawEntries = plan.envelopeStages?.[stage] ?? [];
                    return (
                      <div
                        key={stage}
                        className={cn(
                          'rounded-md border px-3 py-2.5 space-y-1',
                          hasChanges ? 'border-border bg-card' : 'border-rule bg-muted/30'
                        )}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium text-xs text-foreground">{STAGE[stage] ?? stage}</span>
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
                          <ul className="mt-1 space-y-0.5 font-mono text-xs text-muted-foreground break-all">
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
            </>
          ) : plan?.problem ? (
            <Failed error={plan.problem} nextAction={plan.problemNextAction} />
          ) : (
            <section aria-label="What changes" className="rounded-xl border border-border bg-card p-5 space-y-2">
              <div className="flex items-center gap-2">
                <h2 className="text-[15px] font-semibold leading-snug text-foreground">What changes</h2>
                <SourceInfoPopover source={planSourceText} compact />
              </div>
              <p className="text-sm text-muted-foreground">
                This change set has no plan run yet. Run Plan to preview what it will touch.
              </p>
            </section>
          )}
        </div>

        {/* 2. Checks & Single Primary Action (Right column rail, lg:row-span-2 keeps DOM order plan < approve < details) */}
        <aside
          data-testid="change-set-approve-panel"
          aria-label="Checks and approval"
          className="lg:col-span-4 lg:row-span-2 lg:sticky lg:top-6 min-w-0"
        >
          <div className="rounded-xl border border-border bg-card p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-[15px] font-semibold leading-snug text-foreground">Checks</h2>
              <SourceInfoPopover
                source="the approvals table and its Delta history, read as you; the install record"
                compact
              />
            </div>

            <ul className="space-y-3 text-xs">
              {/* Plan check */}
              <li className="flex items-start gap-2.5">
                <span
                  className={cn(
                    'mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full',
                    planCheckState === 'pass'
                      ? 'bg-success-subtle text-success'
                      : planCheckState === 'fail'
                        ? 'bg-destructive-subtle text-destructive'
                        : 'bg-muted text-muted-foreground'
                  )}
                  aria-hidden="true"
                >
                  {planCheckState === 'pass' ? (
                    <Check className="size-3.5" strokeWidth={2.5} />
                  ) : planCheckState === 'fail' ? (
                    <AlertCircle className="size-3.5" />
                  ) : (
                    <Circle className="size-3" />
                  )}
                </span>
                <div className="min-w-0 space-y-0.5">
                  <div className="font-semibold text-foreground">Plan</div>
                  <div className="text-muted-foreground break-words">
                    {plan?.stages ? (
                      <>
                        Dry run finished {plan.endedAt ? ago(new Date(plan.endedAt).toISOString()) : 'recently'}.{' '}
                        <ExternalLink href={plan.url}>Run {plan.run}</ExternalLink>
                      </>
                    ) : plan?.problem ? (
                      plan.problem
                    ) : (
                      'Not planned yet.'
                    )}
                  </div>
                </div>
              </li>

              {/* Evaluation check */}
              <li className="flex items-start gap-2.5" data-testid="change-set-evaluation-check">
                <span
                  className={cn(
                    'mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full',
                    evalCheckFailed
                      ? 'bg-destructive-subtle text-destructive'
                      : evalCheckPassed
                        ? 'bg-success-subtle text-success'
                        : 'bg-muted text-muted-foreground'
                  )}
                  aria-hidden="true"
                >
                  {evalCheckFailed ? (
                    <AlertCircle className="size-3.5" />
                  ) : evalCheckPassed ? (
                    <Check className="size-3.5" strokeWidth={2.5} />
                  ) : (
                    <Circle className="size-3" />
                  )}
                </span>
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="font-semibold text-foreground">Evaluation</div>
                  {activeApproveRefusal && (
                    <div
                      id="approve-refusal-alert"
                      ref={approveRefusalRef}
                      tabIndex={-1}
                      role="alert"
                      data-testid="approve-refusal-alert"
                      className="rounded-lg border border-destructive/40 bg-destructive-subtle/60 p-3 space-y-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-ring"
                    >
                      <div className="font-semibold text-destructive">Approve refused</div>
                      <div className="text-foreground break-words leading-relaxed">{activeApproveRefusal.error}</div>
                      {activeApproveRefusal.nextAction && (
                        <div className="text-muted-foreground break-words leading-relaxed">
                          <span className="font-semibold text-foreground">Next step:</span>{' '}
                          {activeApproveRefusal.nextAction}
                        </div>
                      )}
                    </div>
                  )}
                  {linked && (
                    <div className="space-y-1.5 text-muted-foreground break-words">
                      <div>
                        Linked eval run <span className="font-mono">{linked.run_id}</span>: verdict{' '}
                        {linked.verdict ?? 'none recorded'}, variant {linked.variant ?? 'as shipped'}
                        {linked.gated_at ? `, gated ${linked.gated_at}` : ''}.
                      </div>
                      <ReviewProvenancePill provenance={linked.card_review_provenance} />
                    </div>
                  )}
                  {activeGroupSummary ? (
                    <MeasurementGroupCard summary={activeGroupSummary} compact />
                  ) : !linked && !activeApproveRefusal ? (
                    <div className="text-muted-foreground">
                      {latest.length > 0 && !latest.some((a) => Boolean(a.verdictId))
                        ? 'No verifier verdict recorded on this approval.'
                        : 'Optional — link an eval run below if measured.'}
                    </div>
                  ) : null}
                </div>
              </li>

              {/* Reviewer / approval check */}
              {(latest.length > 0 || onlyApprover) && (
                <li className="flex items-start gap-2.5">
                  <span
                    className={cn(
                      'mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full',
                      onlyApprover ? 'bg-warning-subtle text-warning-foreground' : 'bg-success-subtle text-success'
                    )}
                    aria-hidden="true"
                  >
                    {onlyApprover ? (
                      <AlertTriangle className="size-3.5" />
                    ) : (
                      <Check className="size-3.5" strokeWidth={2.5} />
                    )}
                  </span>
                  <div className="min-w-0 space-y-1">
                    <div className="font-semibold text-foreground">{onlyApprover ? 'Second reviewer' : 'Approval'}</div>
                    {latest.map((a) => (
                      <div key={`${a.envelopeSha}-${a.approvedAt}`} className="text-muted-foreground break-words">
                        Approved by {a.approver ?? 'an approver'}
                        {a.byYou ? ' (you)' : ''} {a.approvedAt ? ago(a.approvedAt) : ''}
                        {a.expiresAt ? `; it counts until ${utc(a.expiresAt)}` : ''}
                        {a.verdictId ? `; eval run ${a.verdictId}` : '; no verifier verdict recorded'}.
                      </div>
                    ))}
                    {onlyApprover && (
                      <div className="text-muted-foreground break-words">
                        You&apos;re the approvers group&apos;s only member, so no second person reviewed this plan (one
                        person may draft and approve).
                      </div>
                    )}
                  </div>
                </li>
              )}

              {change.status === 'failed' && data.lastApply && (
                <li className="flex items-start gap-2.5" data-testid="change-set-failed-apply-check">
                  <span
                    className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-destructive-subtle text-destructive"
                    aria-hidden="true"
                  >
                    <AlertCircle className="size-3.5" />
                  </span>
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-semibold text-destructive">
                      {data.lastApply.refusedBeforeAnyStage ? 'Apply refused before any stage ran' : 'Apply failed'}
                    </div>
                    <div className="text-muted-foreground break-words">
                      {data.lastApply.refusedBeforeAnyStage ? (
                        <>
                          <ExternalLink href={data.lastApply.url}>Run {data.lastApply.run}</ExternalLink> was refused
                          before any stage ran
                          {data.lastApply.refusalReason ? ` (${data.lastApply.refusalReason})` : ''} — nothing changed.
                          Run Re-plan to generate a fresh plan and apply again without redrafting.
                        </>
                      ) : (
                        <>
                          <ExternalLink href={data.lastApply.url}>Run {data.lastApply.run}</ExternalLink> ended{' '}
                          {data.lastApply.result ?? data.lastApply.state}. Apply is disabled until this change set is
                          redrafted with updated inputs.
                        </>
                      )}
                    </div>
                  </div>
                </li>
              )}
            </ul>

            <label className="block space-y-1 border-t border-rule pt-3">
              <span className="text-xs font-medium text-foreground">Eval run this approval relied on (optional)</span>
              <input
                type="text"
                className="w-full rounded-md border border-border bg-background px-3 py-2 text-xs font-mono text-foreground"
                value={verdictId}
                onChange={(e) => {
                  setVerdictTouched(true);
                  setVerdictId(e.target.value);
                  setApproveRefusal(null);
                  setAcknowledgeBehaviorHack(false);
                  setApproveTransientError(null);
                }}
                placeholder="job-123456"
                disabled={busy}
              />
              {suggestedVerdictId && verdictId.trim() === suggestedVerdictId && (
                <span className="block text-xs text-link">
                  Pre-filled from this change set&apos;s note (<code>{suggestedVerdictId}</code>). Clear it to approve
                  without linking an eval run.
                </span>
              )}
              <span className="block text-xs text-muted-foreground">
                The gate run&apos;s run_id, as the Evals page shows it. It&apos;s checked to exist and saved with your
                approval; leave it empty to approve without one.
              </span>
            </label>

            {approveTransientError && (
              <div
                id="approve-transient-alert"
                ref={approveTransientRef}
                tabIndex={-1}
                role="alert"
                data-testid="approve-transient-alert"
                className="rounded-lg border border-warning/50 bg-warning-subtle/60 p-3 space-y-2 text-xs focus:outline-none focus:ring-2 focus:ring-ring"
              >
                <div className="font-semibold text-foreground">Couldn&apos;t reach the server</div>
                <div className="text-muted-foreground break-words leading-relaxed">{approveTransientError.error}</div>
                {approveTransientError.nextAction && (
                  <div className="text-muted-foreground break-words leading-relaxed">
                    <span className="font-semibold text-foreground">Next step:</span> {approveTransientError.nextAction}
                  </div>
                )}
                <div>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy || can.approve !== null || !plan?.envelopeSha}
                    onClick={submitApprove}
                  >
                    Try again
                  </Button>
                </div>
              </div>
            )}

            {isBehaviorHackAckRequired && (
              <div
                data-testid="behavior-hack-ack-banner"
                className="rounded-lg border border-destructive/45 bg-destructive/10 p-3 space-y-2 text-xs"
              >
                <div className="font-semibold text-destructive">Confirmed behaviour hack acknowledgement required</div>
                <p className="text-foreground leading-relaxed">
                  Eval run <span className="font-mono">{verdictId.trim()}</span> had confirmed behaviour hack(s)
                  (counted as failures in the pass rate and left out of metric averages). Review the flagged trial(s) on
                  the Evals page, then check below to record your acknowledgement in the approval audit note.
                </p>
                <label className="flex items-start gap-2 cursor-pointer text-foreground font-medium">
                  <input
                    type="checkbox"
                    data-testid="behavior-hack-ack-checkbox"
                    className="mt-0.5"
                    checked={acknowledgeBehaviorHack}
                    disabled={busy}
                    onChange={(e) => setAcknowledgeBehaviorHack(e.target.checked)}
                  />
                  <span>
                    I acknowledge the confirmed behaviour hack(s) in eval run{' '}
                    <span className="font-mono">{verdictId.trim()}</span>
                  </span>
                </label>
              </div>
            )}

            {/* Single Primary CTA + Secondary outline controls (strictly <= 1 Navy button on the page) */}
            <div
              className="space-y-2 pt-1"
              data-testid="change-set-actions"
              data-primary-action={primaryAction ?? 'none'}
            >
              {showApproveInPrimarySlot ? (
                <>
                  <Button
                    className="w-full"
                    variant={
                      activeApproveRefusal && !(isBehaviorHackAckRequired && acknowledgeBehaviorHack)
                        ? 'outline'
                        : 'default'
                    }
                    disabled={busy || approveBlockReason !== null || !plan?.envelopeSha}
                    title={approveBlockReason ?? undefined}
                    aria-describedby={activeApproveRefusal ? 'approve-refusal-alert' : undefined}
                    onClick={submitApprove}
                  >
                    {approveButtonLabel}
                  </Button>
                  {plan?.envelopeSha && (
                    <div
                      data-testid="change-set-approve-envelope"
                      className="text-center font-mono text-xs text-muted-foreground break-all"
                    >
                      Envelope {short(plan.envelopeSha)}
                    </div>
                  )}
                  {activeApproveRefusal && (
                    <div
                      data-testid="approve-disabled-reason"
                      className="text-xs text-destructive break-words leading-relaxed"
                    >
                      Approve is disabled: see Evaluation.
                    </div>
                  )}
                  <div className="grid grid-cols-2 gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy || can.plan !== null}
                      title={can.plan ?? undefined}
                      onClick={() => void act('plan', {})}
                    >
                      Plan
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy || can.apply !== null || !plan}
                      title={can.apply ?? undefined}
                      onClick={() => plan && void act('apply', { plan_run: String(plan.run) })}
                    >
                      Apply
                    </Button>
                  </div>
                </>
              ) : primaryAction === 'apply' ? (
                <>
                  <Button
                    className="w-full"
                    variant="default"
                    disabled={busy || can.apply !== null || !plan}
                    title={can.apply ?? undefined}
                    onClick={() => plan && void act('apply', { plan_run: String(plan.run) })}
                  >
                    Apply
                  </Button>
                  <div className="grid grid-cols-2 gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy || can.plan !== null}
                      title={can.plan ?? undefined}
                      onClick={() => void act('plan', {})}
                    >
                      Plan
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy || approveBlockReason !== null || !plan?.envelopeSha}
                      title={approveBlockReason ?? undefined}
                      onClick={submitApprove}
                    >
                      {approveButtonLabel}
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  <Button
                    className="w-full"
                    variant={primaryAction === 'plan' ? 'default' : 'outline'}
                    disabled={busy || can.plan !== null}
                    title={can.plan ?? undefined}
                    onClick={() => void act('plan', {})}
                  >
                    {planButtonLabel}
                  </Button>
                  <div className="grid grid-cols-2 gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy || approveBlockReason !== null || !plan?.envelopeSha}
                      title={approveBlockReason ?? undefined}
                      onClick={submitApprove}
                    >
                      {approveButtonLabel}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy || can.apply !== null || !plan}
                      title={can.apply ?? undefined}
                      onClick={() => plan && void act('apply', { plan_run: String(plan.run) })}
                    >
                      Apply
                    </Button>
                  </div>
                </>
              )}
            </div>

            {!showApproveInPrimarySlot && plan?.envelopeSha && (
              <div
                data-testid="change-set-approve-envelope"
                className="font-mono text-xs text-muted-foreground break-all"
              >
                Envelope {short(plan.envelopeSha)}
              </div>
            )}

            {blockers.length > 0 && (
              <div className="space-y-1.5 border-t border-rule pt-3" data-testid="change-set-blockers">
                {blockers.map((why) => (
                  <div key={why} className="text-xs text-muted-foreground break-words">
                    {why}
                  </div>
                ))}
              </div>
            )}

            <div className="space-y-1 text-xs text-muted-foreground border-t border-rule pt-3">
              <div>
                Applying is a separate step.
                {plan?.approveBy ? ` You can approve until ${utc(new Date(plan.approveBy).toISOString())}.` : ''}
              </div>
            </div>
          </div>
        </aside>

        {/* 3. Technical details (Left column bottom: closed by default unless safety alerts open them) */}
        <div className="lg:col-span-8 space-y-3 min-w-0">
          <details
            data-testid="change-set-what-changes-details"
            className="rounded-xl border border-border bg-card overflow-hidden"
          >
            <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-3.5 text-sm font-medium text-foreground hover:bg-muted/30 [&::-webkit-details-marker]:hidden">
              <div className="min-w-0">
                <span>Technical details</span>
                <span className="ml-2 text-xs font-normal text-muted-foreground">What it changes &amp; digests</span>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <Badge variant="secondary" className="font-mono text-xs">
                  {short(change.base.inputs)} → {short(change.tree.inputs)}
                </Badge>
                <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />
              </div>
            </summary>
            <div className="border-t border-rule px-5 py-4 space-y-2.5 text-sm">
              <div className="font-mono text-xs text-muted-foreground">
                inputs {short(change.base.inputs)} → {short(change.tree.inputs)}, release {short(change.tree.release)}
              </div>
              <div className="flex flex-wrap items-center gap-2 rounded border border-rule bg-muted/30 px-2.5 py-1.5 text-xs">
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
                  className="h-7 px-2 text-xs"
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
                <ul className="list-disc pl-5 space-y-1 text-xs">
                  {plan.flags.map((f) => (
                    <li key={f} className="break-words">
                      {f}
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="text-xs text-muted-foreground">Plan it to see what it changes.</div>
              )}
              <div className="pt-1 text-xs text-muted-foreground">
                Source: the plan run&apos;s change step: cap-deploy&apos;s diff of the applied inputs and the change set
                (changed settings named; secret values redacted; full file text below)
              </div>
            </div>
          </details>

          <details
            open={filesHaveAlert || undefined}
            data-testid="change-set-files-details"
            className="rounded-xl border border-border bg-card overflow-hidden"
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
                  <Badge variant="secondary" className="font-mono text-xs">
                    {filesState.data.files.length} {filesState.data.files.length === 1 ? 'file' : 'files'}
                  </Badge>
                )}
                <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />
              </div>
            </summary>
            <div className="border-t border-rule px-5 py-4 space-y-3">
              <p className="text-xs text-muted-foreground">
                Every file listed in change.json, read as you and verified against its SHA-256 before display (secret
                values such as http_headers, tokens, and API keys are redacted; access lists such as secret_recorders
                are shown verbatim).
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
                    <div className="rounded-md border border-warning-line bg-warning-subtle px-3 py-2 text-xs text-warning-foreground">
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
                      <div key={file.path} className="rounded-md border border-border bg-card/60 p-3 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2 min-w-0">
                            <StatusBadge tone={FILE_OP_TONE[file.op]}>{file.op}</StatusBadge>
                            <span className="font-mono text-xs font-medium break-all text-foreground">{file.path}</span>
                            {file.mode === '100755' && (
                              <Badge variant="outline" className="font-mono text-xs">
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
                          <div className="rounded-md border border-destructive-line bg-destructive-subtle px-3 py-2 text-xs text-destructive font-medium break-words">
                            Integrity mismatch — refusing to display tampered file.{' '}
                            {file.refusedReason ?? 'File SHA-256 does not match change.json.'}
                          </div>
                        )}

                        {!hasMismatch && invisibleCodes.length > 0 && (
                          <div className="rounded-md border border-destructive-line bg-destructive-subtle px-3 py-2 text-xs text-destructive font-medium break-words">
                            Invisible, format, tag, or private-use Unicode detected ({invisibleCodes.join(', ')}) —
                            shown inline below as &lt;U+XXXX&gt; so hidden text cannot conceal instructions.
                          </div>
                        )}

                        {!hasMismatch && file.binary && (
                          <div className="rounded-md border border-warning-line bg-warning-subtle px-3 py-2 text-xs text-warning-foreground break-words">
                            Binary file refused: {file.refusedReason ?? 'Binary content cannot be displayed as text.'}
                          </div>
                        )}

                        {!hasMismatch && !file.binary && file.truncated && (
                          <div className="rounded-md border border-warning-line bg-warning-subtle px-3 py-2 text-xs text-warning-foreground break-words">
                            Size limit reached: {file.refusedReason ?? 'File exceeds verbatim display size cap.'}
                          </div>
                        )}

                        {!hasMismatch && !file.binary && !file.truncated && file.refusedReason && (
                          <div className="rounded-md border border-warning-line bg-warning-subtle px-3 py-2 text-xs text-warning-foreground break-words">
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
                                <pre className="max-h-96 overflow-auto rounded border border-rule bg-muted/40 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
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
              <div className="text-xs text-muted-foreground">
                Source: cap_ops/changes, read as you (OBO) and checked against change.json
              </div>
            </div>
          </details>

          {record && (
            <details
              open={installHasAlert || undefined}
              data-testid="change-set-install-record-details"
              className="rounded-xl border border-border bg-card overflow-hidden"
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
                  <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />
                </div>
              </summary>
              <div className="border-t border-rule px-5 py-4 space-y-1.5 text-sm">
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
                <div className="pt-1 text-xs text-muted-foreground">
                  Source: cap-deploy&apos;s install record in the kit folder, read as you
                </div>
              </div>
            </details>
          )}
        </div>
      </div>
    </div>
  );
}
