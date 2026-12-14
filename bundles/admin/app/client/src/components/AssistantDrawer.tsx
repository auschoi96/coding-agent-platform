import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Checkbox,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Separator,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  Spinner,
  Textarea,
} from '@databricks/appkit-ui/react';
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  FilePlus2,
  History,
  MessageSquarePlus,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  Wrench,
  XCircle,
} from 'lucide-react';
import { DraftRunWatch } from '@/components/DraftRunWatch';
import { SkillProposalDetails } from '@/components/SkillProposalDetails';
import { AssistantMarkdown } from '@/components/AssistantMarkdown';
import { StudyStepProposalCard } from '@/components/StudyStepProposalCard';
import { useStudyProposalHandoff } from '@/lib/study-proposal-handoff';
import {
  CAP_RECHECK_SETUP_EVENT,
  CAP_SETUP_STATE_CHANGED_EVENT,
  isSetupCompletedOrDismissed,
} from '@/components/GettingStartedCard';
import { AUTH_FAILURE_EVENT, KitContext } from '@/lib/kit';
import {
  ASSISTANT_EMPTY_STATE_LEAD,
  FIRST_TIMER_STARTER_PROMPTS,
  OPERATIONAL_STARTER_PROMPTS,
} from '../../../shared/tour-content';
import { EVAL_BASELINE_LISTED_NOTICE, formatFallbackCompatibilityAckLabel } from '../../../shared/parts-types';
import {
  AssistantApiError,
  DRAFT_EXPIRED_MESSAGE,
  EMPTY_USAGE_TOTALS,
  KIT_YAML_COMMENTS_DROP_NOTICE,
  MAX_CHAT_MESSAGE_BYTES,
  OFFER_SYSTEM_AI_ACK_LABEL,
  PRICES_UNKNOWN_NOTE,
  TRACE_TRANSPARENCY_NOTE,
  addUsageTotals,
  confirmAssistantDraft,
  deleteAssistantSession,
  escapeInvisibleChars,
  extractPageContext,
  formatDiffValue,
  formatUsageFooter,
  getAssistantSession,
  listAssistantSessions,
  safeRelativeChangeUrl,
  shortToolName,
  splitInvisibleChars,
  streamAssistantChat,
  type ConfirmDraftResponse,
} from '@/lib/assistant';
import {
  beginOptimisticDelete,
  beginOptimisticUpsert,
  reconcileSessions,
  rollbackOptimisticDelete,
  rollbackOptimisticUpsert,
  type OptimisticUpsertSnapshot,
} from '@/lib/assistant-optimistic';
import type {
  AssistantMessage,
  AssistantSessionSummary,
  AssistantToolEvent,
  AssistantUsageTotals,
  PendingDraftProposal,
} from '../../../shared/assistant-types';
import type { StudyStepProposal } from '../../../shared/study-types';

interface SubagentActivityItem {
  id: string;
  subagentType: string;
  status: 'started' | 'completed' | 'denied';
  description?: string;
}

interface DraftCardState {
  status: 'idle' | 'confirming' | 'confirmed' | 'expired' | 'error';
  result?: ConfirmDraftResponse;
  error?: string;
  nextAction?: string | null;
}

function EscapedText({ text }: { text: string }) {
  const segments = splitInvisibleChars(text);
  return (
    <>
      {segments.map((seg) =>
        seg.invisible ? (
          <span key={`${seg.offset}-inv`} className="rounded bg-destructive/15 px-0.5 font-semibold text-destructive">
            {seg.text}
          </span>
        ) : (
          <span key={`${seg.offset}-txt`}>{seg.text}</span>
        )
      )}
    </>
  );
}

function formatParamValue(val: unknown): string {
  if (typeof val === 'string') return escapeInvisibleChars(val);
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  if (Array.isArray(val)) return escapeInvisibleChars(val.map((v) => String(v)).join(', '));
  try {
    return escapeInvisibleChars(JSON.stringify(val));
  } catch {
    return escapeInvisibleChars(String(val));
  }
}

function ToolActivityCollapsible({
  toolEvents,
  subagents,
}: {
  toolEvents: AssistantToolEvent[];
  subagents?: SubagentActivityItem[];
}) {
  const [open, setOpen] = useState(false);
  const subagentList = subagents ?? [];
  if (toolEvents.length === 0 && subagentList.length === 0) return null;

  const summaryParts: string[] = [];
  if (toolEvents.length > 0) {
    summaryParts.push(`${toolEvents.length} tool call${toolEvents.length === 1 ? '' : 's'}`);
  }
  if (subagentList.length > 0) {
    summaryParts.push(`${subagentList.length} subagent event${subagentList.length === 1 ? '' : 's'}`);
  }

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="rounded-md border border-border/70 bg-muted/30">
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-[11px] font-medium text-muted-foreground hover:text-foreground transition-colors"
        >
          <span className="inline-flex items-center gap-1.5">
            {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
            <Wrench className="size-3" />
            <span>{summaryParts.join(' · ')}</span>
          </span>
          <span className="text-[10px] uppercase tracking-wider">{open ? 'Hide' : 'Inspect'}</span>
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t border-border/60 px-2.5 py-2 space-y-1.5">
        {subagentList.map((sa) => (
          <div
            key={sa.id}
            className="flex flex-wrap items-center justify-between gap-1.5 rounded border border-border/50 bg-background/70 px-2 py-1 text-[11px]"
          >
            <div className="flex items-center gap-1.5 min-w-0">
              <Bot className="size-3 text-primary shrink-0" />
              <Badge variant="secondary" className="text-[10px] px-1.5 py-0 font-mono">
                {sa.subagentType}
              </Badge>
              {sa.description && <span className="text-muted-foreground truncate">{sa.description}</span>}
            </div>
            <Badge variant={sa.status === 'denied' ? 'destructive' : 'outline'} className="text-[10px] px-1.5 py-0">
              {sa.status}
            </Badge>
          </div>
        ))}
        {(() => {
          const counts = new Map<string, number>();
          return toolEvents.map((ev) => {
            const base = `${ev.toolName}-${ev.kind}-${ev.durationMs ?? 'na'}`;
            const seq = (counts.get(base) ?? 0) + 1;
            counts.set(base, seq);
            return { ev, rowKey: `${base}-${seq}` };
          });
        })().map(({ ev, rowKey }) => (
          <div
            key={rowKey}
            className="flex flex-wrap items-center justify-between gap-1.5 rounded border border-border/50 bg-background/70 px-2 py-1 text-[11px]"
          >
            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
              {ev.ok ? (
                <CheckCircle2 className="size-3 text-success shrink-0" />
              ) : (
                <XCircle className="size-3 text-destructive shrink-0" />
              )}
              <code className="font-mono text-[11px] text-foreground">{shortToolName(ev.toolName)}</code>
              <Badge variant="outline" className="text-[10px] px-1.5 py-0">
                {ev.kind}
              </Badge>
              {ev.subagentType && (
                <Badge variant="secondary" className="text-[10px] px-1.5 py-0 font-mono">
                  {ev.subagentType}
                </Badge>
              )}
              {ev.truncated && (
                <Badge variant="outline" className="text-[10px] px-1.5 py-0 border-warning/40 text-warning-foreground">
                  truncated
                </Badge>
              )}
            </div>
            {typeof ev.durationMs === 'number' && (
              <span className="inline-flex items-center gap-0.5 font-mono text-[10px] text-muted-foreground">
                <Clock className="size-2.5" />
                {ev.durationMs}ms
              </span>
            )}
          </div>
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}

export function DraftProposalCard({
  proposal,
  state,
  onConfirm,
  onRequestRepropose,
  onNavigate,
}: {
  proposal: PendingDraftProposal;
  state: DraftCardState;
  onConfirm: (
    proposal: PendingDraftProposal,
    options?: { acknowledgedRisks?: boolean; acknowledgedFallbackCompatibility?: boolean }
  ) => void;
  onRequestRepropose: (proposal: PendingDraftProposal) => void;
  onNavigate: () => void;
}) {
  const [ackedProposalToken, setAckedProposalToken] = useState<string | null>(null);
  const ackFallbackCompatibility = ackedProposalToken === proposal.proposalToken;

  const fallbackModelForAck =
    proposal.action === 'add_model_service' && typeof proposal.params.fallbackModel === 'string'
      ? proposal.params.fallbackModel.trim()
      : '';
  const primaryModelForAck =
    proposal.action === 'add_model_service' && typeof proposal.params.primaryModel === 'string'
      ? proposal.params.primaryModel.trim()
      : '';
  const requiresFallbackAck = Boolean(proposal.requiresFallbackCompatibilityAck) || fallbackModelForAck.length > 0;
  const fallbackAckLabel = formatFallbackCompatibilityAckLabel(fallbackModelForAck, primaryModelForAck);

  const isStaging = proposal.action === 'stage_byo_study_config';
  const safeChangeLink = state.result
    ? safeRelativeChangeUrl(state.result.changeUrl, state.result.changeId)
    : safeRelativeChangeUrl(null, proposal.changeId);
  const diffLines = proposal.diffLines ?? [];
  const hasDiffLines = diffLines.length > 0;
  const gateWeakeningWarnings = proposal.gateWeakeningWarnings ?? [];
  const hasRedWarning = proposal.touchesAccess || gateWeakeningWarnings.length > 0;
  const paramEntries = Object.entries(proposal.params).filter(([, v]) => v !== '' && v !== null && v !== undefined);

  const needsRiskAck = Boolean(proposal.requiresRiskAcknowledgement || proposal.action === 'offer_system_ai_model');
  const [ackedToken, setAckedToken] = useState<string | null>(null);
  const riskAcknowledged = ackedToken === proposal.proposalToken;

  const isSafety = Boolean(proposal.isSafetyControl || needsRiskAck);
  const confirmDisabled =
    state.status === 'confirming' || state.status === 'expired' || (needsRiskAck && !riskAcknowledged);
  const safeSummary = escapeInvisibleChars(proposal.summary);

  return (
    <div
      data-safety-control={isSafety ? 'true' : undefined}
      className={
        isSafety
          ? 'rounded-lg border-2 border-destructive bg-destructive/10 p-3 space-y-2.5 text-xs'
          : hasRedWarning
            ? 'rounded-lg border-2 border-destructive/50 bg-destructive/5 p-3 space-y-2.5 text-xs'
            : 'rounded-lg border border-primary/35 bg-primary/5 p-3 space-y-2.5 text-xs'
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <FilePlus2 className={isSafety ? 'size-3.5 text-destructive shrink-0' : 'size-3.5 text-primary shrink-0'} />
          <span className="font-semibold text-foreground">
            {isStaging ? 'Proposed Study Configuration' : 'Proposed Draft Change Set'}
          </span>
          <Badge variant={isSafety ? 'destructive' : 'secondary'} className="font-mono text-[10px]">
            {escapeInvisibleChars(proposal.displayAction ?? proposal.action)}
          </Badge>
        </div>
        <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
          {escapeInvisibleChars(proposal.changeId)}
        </code>
      </div>

      {isSafety && (
        <Alert variant="destructive" className="py-2">
          <ShieldAlert className="size-3.5" />
          <AlertTitle className="text-xs font-semibold">High-priority safety control</AlertTitle>
          <AlertDescription className="text-[11px]">{safeSummary}</AlertDescription>
        </Alert>
      )}

      {proposal.touchesAccess && (
        <Alert variant="destructive" className="py-2">
          <ShieldAlert className="size-3.5" />
          <AlertTitle className="text-xs font-semibold">Access-impacting change</AlertTitle>
          <AlertDescription className="text-[11px]">
            This proposal modifies workspace access settings. Review the red access banner on the plain-language
            approval card before approving.
          </AlertDescription>
        </Alert>
      )}

      {proposal.warnings && proposal.warnings.length > 0 && (
        <Alert
          variant={isSafety ? 'destructive' : undefined}
          className={isSafety ? 'py-2' : 'border-warning/50 bg-warning/10 py-2'}
        >
          <AlertTriangle className={isSafety ? 'size-3.5' : 'size-3.5 text-warning-foreground'} />
          <AlertTitle className="text-xs font-semibold">Important warnings</AlertTitle>
          <AlertDescription className="text-[11px]">
            <ul className="list-disc pl-4 space-y-1">
              {proposal.warnings.map((w) => (
                <li key={w}>{escapeInvisibleChars(w)}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}

      {gateWeakeningWarnings.length > 0 && (
        <Alert variant="destructive" className="border-destructive/50 bg-destructive/10 py-2 text-destructive">
          <ShieldAlert className="size-3.5 text-destructive" />
          <AlertTitle className="text-xs font-semibold text-destructive">
            Weakens eval quality gate ({gateWeakeningWarnings.length})
          </AlertTitle>
          <AlertDescription className="text-[11px]">
            <ul className="list-disc pl-4 space-y-0.5 font-mono text-destructive break-words">
              {gateWeakeningWarnings.map((warning) => (
                <li key={warning}>
                  <EscapedText text={warning} />
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}

      {proposal.kitYamlHasComments && (
        <Alert className="border-warning/50 bg-warning/10 py-2">
          <AlertTriangle className="size-3.5 text-warning-foreground" />
          <AlertTitle className="text-xs font-semibold">YAML comments notice</AlertTitle>
          <AlertDescription className="text-[11px]">{KIT_YAML_COMMENTS_DROP_NOTICE}</AlertDescription>
        </Alert>
      )}

      <p className="text-foreground leading-relaxed">
        <EscapedText text={proposal.summary} />
      </p>

      {proposal.action === 'edit_prices' && (
        <p className="rounded border border-border/60 bg-muted/40 px-2.5 py-1.5 text-[11px] font-medium text-foreground">
          {PRICES_UNKNOWN_NOTE}
        </p>
      )}

      {proposal.action === 'add_model_service' && (
        <p
          data-testid="add-model-service-eval-listed-note"
          className="rounded border border-border/60 bg-muted/40 px-2.5 py-1.5 text-[11px] text-foreground"
        >
          {EVAL_BASELINE_LISTED_NOTICE}
        </p>
      )}

      {hasDiffLines && (
        <div className="rounded border border-border/70 bg-background/90 overflow-hidden">
          <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/40 px-2.5 py-1.5 text-[10.5px] font-medium text-muted-foreground">
            <span>Server-computed diff from installed inputs</span>
            <span className="font-mono">
              {diffLines.length} change{diffLines.length === 1 ? '' : 's'}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-[11px]">
              <thead>
                <tr className="border-b border-border/50 bg-muted/20 text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                  <th className="px-2 py-1 font-medium">File</th>
                  <th className="px-2 py-1 font-medium">Path</th>
                  <th className="px-2 py-1 font-medium">Old → New</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/40">
                {diffLines.map((line) => (
                  <tr
                    key={`${line.file}:${line.path}:${line.op}:${formatDiffValue(line.oldValue, 'old')}:${formatDiffValue(line.newValue, 'new')}`}
                    className={line.accessImpact ? 'bg-destructive/5' : undefined}
                  >
                    <td className="px-2 py-1.5 align-top font-mono text-[10.5px] text-muted-foreground whitespace-nowrap">
                      <EscapedText text={line.file} />
                    </td>
                    <td className="px-2 py-1.5 align-top font-mono text-[10.5px] text-foreground break-all">
                      <div className="flex flex-wrap items-center gap-1">
                        <span>
                          <EscapedText text={line.path} />
                        </span>
                        {line.accessImpact && (
                          <Badge variant="destructive" className="text-[9px] px-1 py-0 leading-tight">
                            access
                          </Badge>
                        )}
                      </div>
                    </td>
                    <td className="px-2 py-1.5 align-top font-mono text-[10.5px] break-all">
                      <span className="inline-block rounded bg-destructive/10 px-1 py-0.5 text-destructive line-through decoration-destructive/60 whitespace-pre-wrap">
                        <EscapedText text={formatDiffValue(line.oldValue, 'old')} />
                      </span>
                      <span className="mx-1 text-muted-foreground" aria-label="to">
                        →
                      </span>
                      <span className="inline-block rounded bg-success/15 px-1 py-0.5 text-foreground font-medium whitespace-pre-wrap">
                        <EscapedText text={formatDiffValue(line.newValue, 'new')} />
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {!hasDiffLines && paramEntries.length > 0 && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded border border-border/60 bg-background/80 px-2.5 py-2 text-[11px]">
          {paramEntries.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="font-mono text-muted-foreground">{escapeInvisibleChars(k)}</dt>
              <dd className="font-mono text-foreground break-all">{formatParamValue(v)}</dd>
            </div>
          ))}
        </dl>
      )}

      {needsRiskAck && state.status !== 'confirmed' && (
        <label className="flex items-start gap-2 rounded-md border border-destructive/50 bg-background/90 px-2.5 py-2 text-[11px] font-medium text-foreground cursor-pointer">
          <Checkbox
            checked={riskAcknowledged}
            onCheckedChange={(checked) => setAckedToken(checked === true ? proposal.proposalToken : null)}
            aria-label={OFFER_SYSTEM_AI_ACK_LABEL}
          />
          <span>{OFFER_SYSTEM_AI_ACK_LABEL}</span>
        </label>
      )}
      <SkillProposalDetails proposal={proposal} />

      {state.status === 'expired' && (
        <Alert className="border-warning/40 bg-warning/10 py-2">
          <AlertTriangle className="size-3.5 text-warning-foreground" />
          <AlertTitle className="text-xs font-semibold">Confirmation expired</AlertTitle>
          <AlertDescription className="space-y-2 text-[11px]">
            <p>{state.error ?? DRAFT_EXPIRED_MESSAGE}</p>
            <Button type="button" size="sm" variant="outline" onClick={() => onRequestRepropose(proposal)}>
              Ask assistant to propose again
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {state.status === 'error' && state.error && (
        <Alert variant="destructive" className="py-2">
          <AlertTitle className="text-xs font-semibold">Could not start draft</AlertTitle>
          <AlertDescription className="text-[11px] space-y-1">
            <p>{state.error}</p>
            {state.nextAction && <p className="text-muted-foreground">Next step: {state.nextAction}</p>}
          </AlertDescription>
        </Alert>
      )}

      {proposal.warnings && proposal.warnings.length > 0 && (
        <Alert className="border-warning/50 bg-warning/10 py-2">
          <AlertTriangle className="size-3.5 text-warning-foreground" />
          <AlertTitle className="text-xs font-semibold">Checks before applying</AlertTitle>
          <AlertDescription className="space-y-1 text-[11px]">
            {proposal.warnings.map((w) => (
              <div key={w}>{w}</div>
            ))}
          </AlertDescription>
        </Alert>
      )}

      {requiresFallbackAck && (
        <label className="flex items-start gap-2 rounded-md border border-warning/60 bg-warning/10 p-2 text-[11px] font-medium text-foreground cursor-pointer">
          <input
            type="checkbox"
            aria-label="Assistant fallback compatibility acknowledgement"
            checked={ackFallbackCompatibility === true}
            onChange={(e) => setAckedProposalToken(e.target.checked === true ? proposal.proposalToken : null)}
          />
          <span>{fallbackAckLabel}</span>
        </label>
      )}

      {state.status === 'confirmed' && state.result ? (
        <div className="space-y-2">
          {isStaging ? (
            <>
              {state.result.staged ? (
                <div className="space-y-1 text-xs" role="status">
                  <p>
                    Staged {state.result.staged.files.length}{' '}
                    {state.result.staged.files.length === 1 ? 'file' : 'files'} for study {state.result.staged.study_id}
                    .
                  </p>
                  <code className="block break-all">{state.result.staged.root_volume_path}</code>
                </div>
              ) : (
                <p role="status">Staging receipt unavailable. Check the study configuration in Studio.</p>
              )}
              <Button asChild size="sm" variant="outline" className="w-full" onClick={onNavigate}>
                <Link to="/evals?view=studio">
                  Open Studio
                  <ArrowRight className="size-3.5 ml-1.5" />
                </Link>
              </Button>
            </>
          ) : state.result.runId > 0 ? (
            <DraftRunWatch
              run={state.result.runId}
              initialUrl={state.result.url}
              initialChangeId={state.result.changeId}
              onNavigateAway={onNavigate}
            />
          ) : null}
          {!isStaging && safeChangeLink && (
            <Button asChild size="sm" variant="outline" className="w-full" onClick={onNavigate}>
              <Link to={safeChangeLink}>
                Open approval card ({safeChangeLink})
                <ArrowRight className="size-3.5 ml-1.5" />
              </Link>
            </Button>
          )}
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2 pt-0.5">
          <span className="text-[10.5px] text-muted-foreground">
            {isStaging
              ? 'Writes study configuration files. No measurement will start.'
              : 'Drafts only — requires separate human Approve & Apply.'}
          </span>
          <Button
            type="button"
            size="sm"
            variant={isSafety ? 'destructive' : 'default'}
            disabled={confirmDisabled || (requiresFallbackAck && ackFallbackCompatibility !== true)}
            onClick={() => {
              if (needsRiskAck && riskAcknowledged !== true) return;
              if (requiresFallbackAck && ackFallbackCompatibility !== true) return;
              const opts: { acknowledgedRisks?: boolean; acknowledgedFallbackCompatibility?: boolean } = {};
              if (needsRiskAck) opts.acknowledgedRisks = true;
              if (requiresFallbackAck) opts.acknowledgedFallbackCompatibility = true;
              onConfirm(proposal, Object.keys(opts).length > 0 ? opts : undefined);
            }}
          >
            {state.status === 'confirming' ? (
              <>
                <Spinner className="size-3.5 mr-1.5" />
                {isStaging ? 'Staging…' : 'Drafting…'}
              </>
            ) : isStaging ? (
              'Confirm & Stage'
            ) : (
              'Confirm & Draft'
            )}
          </Button>
        </div>
      )}
    </div>
  );
}

export function AssistantDrawer({
  open,
  onOpenChange,
  nonModal = false,
  prefillPrompt = null,
  onPrefillConsumed,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  nonModal?: boolean;
  prefillPrompt?: string | null;
  onPrefillConsumed?: () => void;
}) {
  const kit = useContext(KitContext);
  const studyHandoff = useStudyProposalHandoff();
  const { pathname, search } = useLocation();
  const pageContext = useMemo(() => extractPageContext(pathname, search), [pathname, search]);
  const [setupRevision, setSetupRevision] = useState(0);

  useEffect(() => {
    if (open && prefillPrompt) {
      setInput(prefillPrompt);
      onPrefillConsumed?.();
    }
  }, [open, prefillPrompt, onPrefillConsumed]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const bump = () => setSetupRevision((n) => n + 1);
    window.addEventListener(CAP_SETUP_STATE_CHANGED_EVENT, bump);
    window.addEventListener(CAP_RECHECK_SETUP_EVENT, bump);
    return () => {
      window.removeEventListener(CAP_SETUP_STATE_CHANGED_EVENT, bump);
      window.removeEventListener(CAP_RECHECK_SETUP_EVENT, bump);
    };
  }, []);

  const starterPrompts = useMemo(() => {
    void setupRevision;
    void open;
    const setupDone = kit ? isSetupCompletedOrDismissed(kit.catalog, kit.user) : false;
    return setupDone
      ? [...OPERATIONAL_STARTER_PROMPTS]
      : [...FIRST_TIMER_STARTER_PROMPTS, ...OPERATIONAL_STARTER_PROMPTS];
  }, [kit, open, setupRevision]);

  const [sessions, setSessions] = useState<AssistantSessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsSetupNote, setSessionsSetupNote] = useState<string | null>(null);

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionTitle, setSessionTitle] = useState<string>('New chat');
  const [messages, setMessages] = useState<AssistantMessage[]>([]);
  const [sessionUsage, setSessionUsage] = useState<AssistantUsageTotals>(EMPTY_USAGE_TOTALS);
  const [rateLimitRemaining, setRateLimitRemaining] = useState<number | null>(null);

  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [streamingText, setStreamingText] = useState('');
  const [streamingTools, setStreamingTools] = useState<AssistantToolEvent[]>([]);
  const [streamingSubagents, setStreamingSubagents] = useState<SubagentActivityItem[]>([]);
  const [streamingDrafts, setStreamingDrafts] = useState<PendingDraftProposal[]>([]);
  const [streamingStudyProposals, setStreamingStudyProposals] = useState<StudyStepProposal[]>([]);
  const [studyProposalStates, setStudyProposalStates] = useState<Record<string, 'pending' | 'rejected' | 'handed_off'>>(
    {}
  );
  const [streamError, setStreamError] = useState<{ message: string; nextAction?: string | null } | null>(null);
  const [sessionActionError, setSessionActionError] = useState<{
    message: string;
    nextAction?: string | null;
  } | null>(null);
  const [interruptedToolNotice, setInterruptedToolNotice] = useState<string | null>(null);
  const [draftStates, setDraftStates] = useState<Record<string, DraftCardState>>({});

  const abortRef = useRef<AbortController | null>(null);
  const scrollAnchorRef = useRef<HTMLDivElement | null>(null);
  const resetEpochRef = useRef<number>(0);
  const hasActiveToolRef = useRef<boolean>(false);
  const pendingDeletesRef = useRef<Set<string>>(new Set());
  const sessionsRef = useRef<AssistantSessionSummary[]>(sessions);
  const sessionIdRef = useRef<string | null>(sessionId);
  const sessionTitleRef = useRef<string>(sessionTitle);
  const sessionUsageRef = useRef<AssistantUsageTotals>(sessionUsage);
  const streamingRef = useRef<boolean>(streaming);

  sessionsRef.current = sessions;
  sessionIdRef.current = sessionId;
  sessionTitleRef.current = sessionTitle;
  sessionUsageRef.current = sessionUsage;
  streamingRef.current = streaming;

  const refreshSessions = useCallback(async () => {
    const epoch = resetEpochRef.current;
    setSessionsLoading(true);
    try {
      const data = await listAssistantSessions();
      if (resetEpochRef.current !== epoch) return;
      setSessions(reconcileSessions(data.sessions ?? [], pendingDeletesRef.current));
      setSessionsSetupNote(data.tableMissing ? (data.setupNote ?? null) : null);
    } catch {
      // Non-fatal: drawer still works even if session history query fails.
    } finally {
      if (resetEpochRef.current === epoch) {
        setSessionsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (open) {
      void refreshSessions();
    }
  }, [open, refreshSessions]);

  useEffect(() => {
    scrollAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, streamingText, streamingTools.length, streamingDrafts.length, streamingStudyProposals.length]);

  const resetForUserSwitch = useCallback(() => {
    const hadActiveTool = streamingRef.current && hasActiveToolRef.current;
    resetEpochRef.current += 1;
    hasActiveToolRef.current = false;
    abortRef.current?.abort();
    abortRef.current = null;
    pendingDeletesRef.current.clear();
    setStreaming(false);
    setSessions([]);
    setSessionsSetupNote(null);
    setSessionId(null);
    setSessionTitle('New chat');
    setMessages([]);
    setSessionUsage(EMPTY_USAGE_TOTALS);
    setRateLimitRemaining(null);
    setInput('');
    setStreamingText('');
    setStreamingTools([]);
    setStreamingSubagents([]);
    setStreamingDrafts([]);
    setStreamingStudyProposals([]);
    setStudyProposalStates({});
    setStreamError(null);
    setSessionActionError(null);
    setDraftStates({});
    setInterruptedToolNotice(
      hadActiveTool
        ? 'A previous assistant request with an active tool call was interrupted when your session changed. Check workspace state before retrying.'
        : null
    );
  }, []);

  const currentUser = kit?.user ?? null;
  const prevUserRef = useRef<string | null>(currentUser);

  useEffect(() => {
    if (prevUserRef.current !== currentUser) {
      prevUserRef.current = currentUser;
      resetForUserSwitch();
      if (open && currentUser) {
        void refreshSessions();
      }
    }
  }, [currentUser, open, refreshSessions, resetForUserSwitch]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onAuthFailure = () => {
      resetForUserSwitch();
    };
    window.addEventListener(AUTH_FAILURE_EVENT, onAuthFailure);
    return () => window.removeEventListener(AUTH_FAILURE_EVENT, onAuthFailure);
  }, [resetForUserSwitch]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const startNewChat = useCallback(() => {
    abortRef.current?.abort();
    setStreaming(false);
    setSessionId(null);
    setSessionTitle('New chat');
    setMessages([]);
    setSessionUsage(EMPTY_USAGE_TOTALS);
    setStreamingText('');
    setStreamingTools([]);
    setStreamingSubagents([]);
    setStreamingDrafts([]);
    setStreamingStudyProposals([]);
    setStudyProposalStates({});
    setStreamError(null);
    setDraftStates({});
  }, []);

  const loadSession = useCallback(async (id: string) => {
    const epoch = resetEpochRef.current;
    abortRef.current?.abort();
    hasActiveToolRef.current = false;
    setStreaming(false);
    setStreamError(null);
    setInterruptedToolNotice(null);
    try {
      const detail = await getAssistantSession(id);
      if (resetEpochRef.current !== epoch) return;
      setSessionId(detail.sessionId);
      setSessionTitle(detail.title);
      setMessages(detail.messages);
      setSessionUsage(detail.usage);
      setStreamingText('');
      setStreamingTools([]);
      setStreamingSubagents([]);
      setStreamingDrafts([]);
      setStreamingStudyProposals([]);
      setStudyProposalStates({});
      setDraftStates({});
    } catch (e) {
      if (resetEpochRef.current !== epoch) return;
      setStreamError({
        message: e instanceof Error ? e.message : String(e),
        nextAction: e instanceof AssistantApiError ? e.nextAction : null,
      });
    }
  }, []);

  const handleDeleteSession = useCallback(
    async (targetSessionId: string) => {
      const prevSessionId = sessionIdRef.current;
      const prevSessionTitle = sessionTitleRef.current;
      const prevMessages = messages;
      const prevSessionUsage = sessionUsageRef.current;
      const prevDraftStates = draftStates;

      const {
        sessions: nextSessionsSnapshot,
        clearSelection,
        snapshot,
      } = beginOptimisticDelete(sessionsRef.current, targetSessionId, prevSessionId);
      sessionsRef.current = nextSessionsSnapshot;

      pendingDeletesRef.current.add(targetSessionId);
      setSessionActionError(null);
      setSessions((prev) => beginOptimisticDelete(prev, targetSessionId, prevSessionId).sessions);
      if (clearSelection) {
        startNewChat();
      }

      try {
        await deleteAssistantSession(targetSessionId);
      } catch (e) {
        if (e instanceof AssistantApiError && e.status === 404) {
          // Session is already gone on the server; keep optimistic deleted state.
          return;
        }
        setSessions((prev) => rollbackOptimisticDelete(prev, snapshot));
        if (snapshot.wasActive && sessionIdRef.current === null && !streamingRef.current) {
          setSessionId(prevSessionId);
          setSessionTitle(prevSessionTitle);
          setMessages(prevMessages);
          setSessionUsage(prevSessionUsage);
          setDraftStates(prevDraftStates);
        }
        setSessionActionError({
          message: e instanceof Error ? e.message : String(e),
          nextAction: e instanceof AssistantApiError ? e.nextAction : null,
        });
      } finally {
        pendingDeletesRef.current.delete(targetSessionId);
      }
    },
    [draftStates, messages, startNewChat]
  );

  const handleDeleteCurrentSession = useCallback(async () => {
    if (!sessionId) return;
    await handleDeleteSession(sessionId);
  }, [handleDeleteSession, sessionId]);

  const sendMessage = useCallback(
    async (rawText: string) => {
      const trimmed = rawText.trim();
      if (!trimmed || streaming) return;
      if (new TextEncoder().encode(trimmed).byteLength > MAX_CHAT_MESSAGE_BYTES) {
        setStreamError({
          message: `Message exceeds maximum length of ${MAX_CHAT_MESSAGE_BYTES} bytes.`,
        });
        return;
      }

      const userMsg: AssistantMessage = {
        id: `user-${Date.now()}`,
        role: 'user',
        text: trimmed,
        createdAt: new Date().toISOString(),
      };

      const turnEpoch = resetEpochRef.current;
      hasActiveToolRef.current = false;
      setInput('');
      setStreamError(null);
      setSessionActionError(null);
      setInterruptedToolNotice(null);
      setMessages((prev) => [...prev, userMsg]);
      setStreaming(true);
      setStreamingText('');
      setStreamingTools([]);
      setStreamingSubagents([]);
      setStreamingDrafts([]);
      setStreamingStudyProposals([]);

      const ctrl = new AbortController();
      abortRef.current = ctrl;

      const prevSessionId = sessionId;
      const prevSessionTitle = sessionTitleRef.current;
      let receivedDone = false;
      let upsertSnapshot: OptimisticUpsertSnapshot | null = null;
      let accText = '';
      const accTools: AssistantToolEvent[] = [];
      const accDrafts: PendingDraftProposal[] = [];
      const accStudyProposals: StudyStepProposal[] = [];

      const rollbackTurnSession = () => {
        if (receivedDone || resetEpochRef.current !== turnEpoch) return;
        const snap = upsertSnapshot;
        upsertSnapshot = null;
        if (snap) {
          setSessions((prev) => rollbackOptimisticUpsert(prev, snap));
        }
        if (!prevSessionId) {
          setSessionId(null);
          setSessionTitle(prevSessionTitle);
        }
      };

      try {
        await streamAssistantChat({
          sessionId,
          message: trimmed,
          pageContext,
          signal: ctrl.signal,
          onRateLimitRemaining: (rem) => {
            if (resetEpochRef.current !== turnEpoch) return;
            setRateLimitRemaining(rem);
          },
          onEvent: (evt) => {
            if (resetEpochRef.current !== turnEpoch) return;
            if (evt.type === 'session') {
              setSessionId(evt.sessionId);
              setSessionTitle(evt.title);
              const entry: AssistantSessionSummary = {
                sessionId: evt.sessionId,
                title: evt.title,
                createdAt: evt.createdAt,
                updatedAt: new Date().toISOString(),
                expiresAt: evt.expiresAt,
                usage: sessionUsageRef.current,
              };
              if (!upsertSnapshot) {
                const res = beginOptimisticUpsert(sessionsRef.current, entry);
                upsertSnapshot = res.snapshot;
                sessionsRef.current = res.sessions;
              }
              setSessions((prev) => beginOptimisticUpsert(prev, entry).sessions);
            } else if (evt.type === 'delta') {
              accText += evt.text;
              setStreamingText(accText);
            } else if (evt.type === 'tool') {
              hasActiveToolRef.current = true;
              accTools.push(evt.event);
              setStreamingTools([...accTools]);
            } else if (evt.type === 'subagent') {
              if (evt.status === 'started') hasActiveToolRef.current = true;
              setStreamingSubagents((prev) => [
                ...prev,
                {
                  id: `sa-${Date.now()}-${prev.length}`,
                  subagentType: evt.subagentType,
                  status: evt.status,
                  description: evt.description,
                },
              ]);
            } else if (evt.type === 'draft_proposal') {
              accDrafts.push(evt.proposal);
              setStreamingDrafts([...accDrafts]);
            } else if (evt.type === 'study_step_proposal') {
              accStudyProposals.push(evt.proposal);
              setStreamingStudyProposals([...accStudyProposals]);
            } else if (evt.type === 'usage') {
              setSessionUsage((prev) => addUsageTotals(prev, evt.usage));
            } else if (evt.type === 'done') {
              receivedDone = true;
              hasActiveToolRef.current = false;
              setSessionId(evt.sessionId);
              const doneMessage: AssistantMessage =
                accStudyProposals.length > 0 && !evt.message.studyProposals?.length
                  ? { ...evt.message, studyProposals: [...accStudyProposals] }
                  : evt.message;
              setMessages((prev) => [...prev, doneMessage]);
              setStreamingText('');
              setStreamingTools([]);
              setStreamingSubagents([]);
              setStreamingDrafts([]);
              setStreamingStudyProposals([]);
              const existing = sessionsRef.current.find((s) => s.sessionId === evt.sessionId);
              const entry: AssistantSessionSummary = {
                sessionId: evt.sessionId,
                title: existing?.title ?? sessionTitleRef.current,
                createdAt: existing?.createdAt ?? evt.message.createdAt,
                updatedAt: evt.message.createdAt,
                expiresAt: existing?.expiresAt ?? new Date(Date.now() + 7 * 86400_000).toISOString(),
                usage: addUsageTotals(sessionUsageRef.current, evt.usage),
              };
              if (!upsertSnapshot) {
                const res = beginOptimisticUpsert(sessionsRef.current, entry);
                upsertSnapshot = res.snapshot;
                sessionsRef.current = res.sessions;
              }
              setSessions((prev) => beginOptimisticUpsert(prev, entry).sessions);
              void refreshSessions();
            } else if (evt.type === 'error') {
              hasActiveToolRef.current = false;
              rollbackTurnSession();
              setStreamError({ message: evt.error, nextAction: evt.nextAction ?? null });
            }
          },
        });
      } catch (e) {
        if (resetEpochRef.current !== turnEpoch) return;
        if (e instanceof DOMException && e.name === 'AbortError') {
          if (hasActiveToolRef.current) {
            setInterruptedToolNotice(
              'Response stopped while a tool call was running. Any server-side tool call already started may still finish — check workspace state before retrying.'
            );
          }
        } else {
          rollbackTurnSession();
          setStreamError({
            message: e instanceof Error ? e.message : String(e),
            nextAction: e instanceof AssistantApiError ? e.nextAction : null,
          });
        }
      } finally {
        if (resetEpochRef.current === turnEpoch) {
          hasActiveToolRef.current = false;
          if (
            !receivedDone &&
            (accText || accTools.length > 0 || accDrafts.length > 0 || accStudyProposals.length > 0)
          ) {
            setMessages((prev) => [
              ...prev,
              {
                id: `assistant-partial-${Date.now()}`,
                role: 'assistant',
                text: accText || '(Response stopped before completion)',
                createdAt: new Date().toISOString(),
                toolEvents: accTools.length > 0 ? accTools : undefined,
                pendingDrafts: accDrafts.length > 0 ? accDrafts : undefined,
                studyProposals: accStudyProposals.length > 0 ? accStudyProposals : undefined,
              },
            ]);
            setStreamingText('');
            setStreamingTools([]);
            setStreamingSubagents([]);
            setStreamingDrafts([]);
            setStreamingStudyProposals([]);
          }
          setStreaming(false);
          abortRef.current = null;
        }
      }
    },
    [pageContext, refreshSessions, sessionId, streaming]
  );

  const handleConfirmDraft = useCallback(
    async (
      proposal: PendingDraftProposal,
      options?: { acknowledgedRisks?: boolean; acknowledgedFallbackCompatibility?: boolean }
    ) => {
      const key = proposal.proposalToken;
      setDraftStates((prev) => ({ ...prev, [key]: { status: 'confirming' } }));
      try {
        const result = await confirmAssistantDraft(proposal.proposalToken, options);
        setDraftStates((prev) => ({
          ...prev,
          [key]: { status: 'confirmed', result },
        }));
      } catch (e) {
        if (e instanceof AssistantApiError && e.status === 410) {
          setDraftStates((prev) => ({
            ...prev,
            [key]: { status: 'expired', error: e.message || DRAFT_EXPIRED_MESSAGE },
          }));
        } else {
          setDraftStates((prev) => ({
            ...prev,
            [key]: {
              status: 'error',
              error: e instanceof Error ? e.message : String(e),
              nextAction: e instanceof AssistantApiError ? e.nextAction : null,
            },
          }));
        }
      }
    },
    []
  );

  const studyProposalKey = (proposal: StudyStepProposal, scope: string, idx: number) =>
    `${scope}:${proposal.studyId}:${proposal.expectedRevision}:${proposal.step}:${idx}`;

  const handleRejectStudyProposal = useCallback((key: string) => {
    setStudyProposalStates((prev) => ({ ...prev, [key]: 'rejected' }));
  }, []);

  const handleReviewStudyProposal = useCallback(
    (key: string, proposal: StudyStepProposal) => {
      setStudyProposalStates((prev) => ({ ...prev, [key]: 'handed_off' }));
      studyHandoff?.reviewProposalInStudio(proposal);
      onOpenChange(false);
    },
    [onOpenChange, studyHandoff]
  );

  const handleRequestRepropose = useCallback(
    (proposal: PendingDraftProposal) => {
      void sendMessage(
        `The previous draft confirmation expired. Please re-propose the ${proposal.action} draft for change ID '${proposal.changeId}' with the same validated parameters.`
      );
    },
    [sendMessage]
  );

  const usageFooter = useMemo(() => formatUsageFooter(sessionUsage), [sessionUsage]);
  const contextLabel = pageContext.changeId
    ? `Change ${pageContext.changeId}`
    : pageContext.runId
      ? `Run ${pageContext.runId}`
      : pageContext.pathname;

  return (
    <Sheet open={open} onOpenChange={onOpenChange} modal={!nonModal}>
      <SheetContent side="right" className="w-full sm:max-w-[540px] p-0 flex flex-col gap-0">
        <SheetHeader className="border-b border-border px-4 py-3 space-y-2">
          <div className="flex items-center justify-between gap-2 pr-6">
            <div className="flex items-center gap-2 min-w-0">
              <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-md bg-primary/12 text-primary">
                <Sparkles className="size-4" />
              </span>
              <div className="min-w-0">
                <SheetTitle className="text-sm font-semibold truncate">Kit Assistant</SheetTitle>
                <SheetDescription className="text-[11px] truncate">
                  Viewing <code className="font-mono text-foreground">{contextLabel}</code>
                </SheetDescription>
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button type="button" variant="outline" size="sm" className="h-7 px-2 text-xs gap-1">
                    <History className="size-3.5" />
                    <span className="max-w-28 truncate">{sessionTitle}</span>
                    <ChevronDown className="size-3 opacity-60" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-64">
                  <DropdownMenuItem onSelect={startNewChat}>
                    <MessageSquarePlus className="size-3.5 mr-2" />
                    New chat
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel className="text-[11px] font-medium text-muted-foreground">
                    Recent sessions {sessionsLoading ? '(loading…)' : ''}
                  </DropdownMenuLabel>
                  {sessions.length === 0 ? (
                    <div className="px-2 py-2 text-xs text-muted-foreground">No saved conversations yet</div>
                  ) : (
                    sessions.slice(0, 15).map((s) => (
                      <DropdownMenuItem
                        key={s.sessionId}
                        onSelect={() => void loadSession(s.sessionId)}
                        className="flex flex-col items-start gap-0.5"
                      >
                        <span className="text-xs font-medium truncate w-full">{s.title}</span>
                        <span className="text-[10px] text-muted-foreground font-mono">
                          {s.updatedAt.slice(0, 16).replace('T', ' ')}
                        </span>
                      </DropdownMenuItem>
                    ))
                  )}
                </DropdownMenuContent>
              </DropdownMenu>

              {sessionId && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-7 text-muted-foreground hover:text-destructive"
                  title="Delete conversation"
                  aria-label="Delete conversation"
                  onClick={() => void handleDeleteCurrentSession()}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              )}
            </div>
          </div>

          {sessionsSetupNote && (
            <div className="rounded border border-border/70 bg-muted/40 px-2.5 py-1.5 text-[11px] text-muted-foreground">
              {sessionsSetupNote}
            </div>
          )}

          {interruptedToolNotice && (
            <div data-testid="assistant-tool-interrupted-banner">
              <Alert role="status" className="py-2">
                <AlertTitle className="text-xs font-semibold flex items-center justify-between gap-2">
                  <span>Tool call interrupted</span>
                  <button
                    type="button"
                    className="text-[10px] font-normal underline opacity-80 hover:opacity-100"
                    onClick={() => setInterruptedToolNotice(null)}
                  >
                    Dismiss
                  </button>
                </AlertTitle>
                <AlertDescription className="text-[11px]">{interruptedToolNotice}</AlertDescription>
              </Alert>
            </div>
          )}

          {sessionActionError && (
            <Alert variant="destructive" role="alert" className="py-2">
              <AlertTitle className="text-xs font-semibold flex items-center justify-between gap-2">
                <span>Could not update conversation</span>
                <button
                  type="button"
                  className="text-[10px] font-normal underline opacity-80 hover:opacity-100"
                  onClick={() => setSessionActionError(null)}
                >
                  Dismiss
                </button>
              </AlertTitle>
              <AlertDescription className="text-[11px] space-y-1">
                <p className="break-words">{sessionActionError.message}</p>
                {sessionActionError.nextAction && (
                  <p className="text-muted-foreground">Next step: {sessionActionError.nextAction}</p>
                )}
              </AlertDescription>
            </Alert>
          )}
        </SheetHeader>

        <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4">
          {messages.length === 0 && !streaming && (
            <div className="space-y-3 pt-4">
              <div className="text-xs text-muted-foreground leading-relaxed">{ASSISTANT_EMPTY_STATE_LEAD}</div>
              <div className="space-y-1.5">
                {starterPrompts.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className="w-full rounded-lg border border-border bg-card px-3 py-2 text-left text-xs text-foreground hover:border-primary/40 hover:bg-muted/40 transition-colors"
                    onClick={() => void sendMessage(prompt)}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          )}

          {messages.map((msg) => (
            <div
              key={msg.id}
              className={msg.role === 'user' ? 'flex justify-end' : 'flex flex-col items-stretch space-y-2'}
            >
              {msg.role === 'user' ? (
                <div className="max-w-[85%] rounded-lg bg-primary px-3 py-2 text-xs text-primary-foreground whitespace-pre-wrap break-words">
                  {msg.text}
                </div>
              ) : (
                <div className="space-y-2">
                  {msg.toolEvents && msg.toolEvents.length > 0 && (
                    <ToolActivityCollapsible toolEvents={msg.toolEvents} />
                  )}
                  {msg.text && (
                    <div className="rounded-lg border border-border bg-card px-3 py-2.5 text-xs text-foreground">
                      <AssistantMarkdown text={msg.text} />
                    </div>
                  )}
                  {msg.pendingDrafts?.map((proposal) => (
                    <DraftProposalCard
                      key={proposal.proposalToken}
                      proposal={proposal}
                      state={draftStates[proposal.proposalToken] ?? { status: 'idle' }}
                      onConfirm={(p, opts) => void handleConfirmDraft(p, opts)}
                      onRequestRepropose={handleRequestRepropose}
                      onNavigate={() => onOpenChange(false)}
                    />
                  ))}
                  {msg.studyProposals?.map((proposal, idx) => {
                    const key = studyProposalKey(proposal, msg.id, idx);
                    return (
                      <StudyStepProposalCard
                        key={key}
                        proposal={proposal}
                        status={studyProposalStates[key] ?? 'pending'}
                        onReject={() => handleRejectStudyProposal(key)}
                        onReviewInStudio={(p) => handleReviewStudyProposal(key, p)}
                      />
                    );
                  })}
                </div>
              )}
            </div>
          ))}

          {streaming && (
            <div className="space-y-2">
              {(streamingTools.length > 0 || streamingSubagents.length > 0) && (
                <ToolActivityCollapsible toolEvents={streamingTools} subagents={streamingSubagents} />
              )}
              <div className="rounded-lg border border-primary/30 bg-card px-3 py-2.5 text-xs text-foreground">
                {streamingText ? (
                  <AssistantMarkdown text={streamingText} />
                ) : (
                  <span className="inline-flex items-center gap-2 text-muted-foreground">
                    <Spinner className="size-3.5" />
                    Inspecting workspace via OBO tools…
                  </span>
                )}
              </div>
              {streamingDrafts.map((proposal) => (
                <DraftProposalCard
                  key={proposal.proposalToken}
                  proposal={proposal}
                  state={draftStates[proposal.proposalToken] ?? { status: 'idle' }}
                  onConfirm={(p, opts) => void handleConfirmDraft(p, opts)}
                  onRequestRepropose={handleRequestRepropose}
                  onNavigate={() => onOpenChange(false)}
                />
              ))}
              {streamingStudyProposals.map((proposal, idx) => {
                const key = studyProposalKey(proposal, 'streaming', idx);
                return (
                  <StudyStepProposalCard
                    key={key}
                    proposal={proposal}
                    status={studyProposalStates[key] ?? 'pending'}
                    onReject={() => handleRejectStudyProposal(key)}
                    onReviewInStudio={(p) => handleReviewStudyProposal(key, p)}
                  />
                );
              })}
            </div>
          )}

          {streamError && (
            <Alert variant="destructive">
              <AlertTitle className="text-xs font-semibold">Assistant error</AlertTitle>
              <AlertDescription className="text-xs space-y-1">
                <p className="break-words">{streamError.message}</p>
                {streamError.nextAction && <p className="text-[11px]">Next step: {streamError.nextAction}</p>}
              </AlertDescription>
            </Alert>
          )}

          <div ref={scrollAnchorRef} />
        </div>

        <div className="border-t border-border bg-card/80 px-4 py-3 space-y-2.5">
          <form
            className="flex items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void sendMessage(input);
            }}
          >
            <Textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void sendMessage(input);
                }
              }}
              placeholder="Ask about evals, change sets, models, or propose a draft…"
              className="min-h-[60px] max-h-36 resize-none text-xs"
              disabled={streaming}
              aria-label="Message Kit Assistant"
            />
            {streaming ? (
              <Button
                type="button"
                variant="destructive"
                size="icon"
                className="size-9 shrink-0"
                title="Stop response"
                aria-label="Stop response"
                onClick={() => abortRef.current?.abort()}
              >
                <Square className="size-3.5" />
              </Button>
            ) : (
              <Button
                type="submit"
                size="icon"
                className="size-9 shrink-0"
                disabled={!input.trim()}
                title="Send message"
                aria-label="Send message"
              >
                <Send className="size-3.5" />
              </Button>
            )}
          </form>

          <Separator />

          <div className="space-y-1 text-[10.5px] text-muted-foreground">
            <div className="flex flex-wrap items-center justify-between gap-2 font-mono">
              <span title="Includes parent and read-only subagent tokens from modelUsage">
                Tokens (parent + subagents): {usageFooter.tokensSummary}
              </span>
              <span className="font-semibold text-foreground">{usageFooter.costLabel}</span>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{TRACE_TRANSPARENCY_NOTE}</span>
              {rateLimitRemaining !== null && (
                <span className="font-mono shrink-0">{rateLimitRemaining} turns left / min</span>
              )}
            </div>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
