import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@databricks/appkit-ui/react';
import { AlertTriangle, ArrowLeft, CheckCircle2, History, ShieldAlert } from 'lucide-react';
import { DraftRunWatch } from '@/components/DraftRunWatch';
import type { FocusableElement } from '@/components/kit';
import { QUICK_EDIT_ACCESS_WARNING, VisibleUnicodeText } from '@/components/QuickEditDraftDialog';
import { Failed, Loading, Nothing } from '@/components/ui';
import { formatDiffValue, KIT_YAML_COMMENTS_DROP_NOTICE } from '@/lib/assistant';
import { utc } from '@/lib/format';
import { buildQuickConfirmPayload, buildRollbackPartQuickPreviewPayload } from '@/lib/quick-edit-payloads';
import type { PendingDraftProposal } from '../../../shared/assistant-types';
import {
  MODEL_SERVICE_ROLLBACK_ROUTING_NOTE,
  type PartsHistoryResponse,
  type RollbackPartKind,
} from '../../../shared/parts-types';

export interface RollbackTarget {
  partKind: RollbackPartKind;
  partName?: string;
  label: string;
}

interface QuickConfirmResponse {
  runId: number;
  jobId: number;
  url: string | null;
  changeId: string;
  changeUrl: string;
}

function makeRollbackChangeId(target: RollbackTarget): string {
  const slug = `${target.partKind}${target.partName ? `-${target.partName}` : ''}`
    .replace(/[^a-z0-9_-]+/gi, '-')
    .slice(0, 32);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}`;
  return `chg-rb-${slug}-${stamp}`.slice(0, 64);
}

export function RollbackPartDialog(props: Parameters<typeof RollbackReview>[0]) {
  const key = JSON.stringify([props.snapshotDigest, props.target?.partKind, props.target?.partName]);
  return <RollbackReview key={key} {...props} />;
}

function RollbackReview({
  open,
  onOpenChange,
  target,
  snapshotDigest,
  returnFocusTo,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: RollbackTarget | null;
  snapshotDigest?: string;
  returnFocusTo?: FocusableElement | null;
}) {
  const wasOpenRef = useRef(false);
  const lastReturnFocusRef = useRef<FocusableElement | null>(null);
  if (open && returnFocusTo) {
    lastReturnFocusRef.current = returnFocusTo;
  }

  useEffect(() => {
    if (wasOpenRef.current && !open) {
      const targetEl = returnFocusTo ?? lastReturnFocusRef.current;
      if (targetEl && typeof targetEl.focus === 'function') {
        targetEl.focus();
      }
      lastReturnFocusRef.current = null;
    }
    wasOpenRef.current = open;
  }, [open, returnFocusTo]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyData, setHistoryData] = useState<PartsHistoryResponse | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const [selectedDigest, setSelectedDigest] = useState('');
  const [changeId, setChangeId] = useState('');
  const [note, setNote] = useState('');

  const [previewBusy, setPreviewBusy] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [proposal, setProposal] = useState<PendingDraftProposal | null>(null);
  const [confirmed, setConfirmed] = useState<QuickConfirmResponse | null>(null);
  const [actionError, setActionError] = useState<{ message: string; nextAction: string | null } | null>(null);

  useEffect(() => {
    if (!open || !target) return;
    setProposal(null);
    setConfirmed(null);
    setActionError(null);
    setHistoryError(null);
    setHistoryData(null);
    setSelectedDigest('');
    setChangeId(makeRollbackChangeId(target));
    setNote('');

    let cancelled = false;
    setHistoryLoading(true);
    const qs = new URLSearchParams({
      partKind: target.partKind,
      ...(target.partName ? { partName: target.partName } : {}),
    });
    fetch(`/api/cc/parts/history?${qs.toString()}`)
      .then(async (r) => {
        const body: unknown = await r.json().catch(() => null);
        if (!r.ok || !body || typeof body !== 'object') {
          const rec = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
          throw new Error(typeof rec?.error === 'string' ? rec.error : `HTTP ${r.status}`);
        }
        return body as PartsHistoryResponse;
      })
      .then((data) => {
        if (cancelled) return;
        if (snapshotDigest) {
          const match = data.entries.find(
            (e) => e.treeInputs === snapshotDigest && e.snapshotReadable && !e.isCurrent && e.differsFromCurrent
          );
          if (!match)
            throw new Error(
              'This setting is already active or the snapshot is no longer available. Refresh the suite.'
            );
          setHistoryData({ ...data, entries: [match] });
          setSelectedDigest(snapshotDigest);
          return;
        }
        setHistoryData(data);
        const firstEligible = data.entries.find((e) => !e.isCurrent && e.snapshotReadable && e.differsFromCurrent);
        const fallbackCandidate = data.entries.find((e) => !e.isCurrent && e.snapshotReadable);
        if (firstEligible) setSelectedDigest(firstEligible.treeInputs);
        else if (fallbackCandidate) setSelectedDigest(fallbackCandidate.treeInputs);
      })
      .catch((e) => {
        if (!cancelled) setHistoryError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setHistoryLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, target, snapshotDigest]);

  const handlePreview = async () => {
    if (!target || !selectedDigest) return;
    setActionError(null);
    setPreviewBusy(true);
    try {
      const payload = buildRollbackPartQuickPreviewPayload({
        changeId: changeId.trim() || makeRollbackChangeId(target),
        targetDigest: selectedDigest,
        partKind: target.partKind,
        partName: target.partName,
        note,
      });
      const res = await fetch('/api/cc/draft/quick-preview', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CC-Action': 'draft-quick-preview',
        },
        body: JSON.stringify(payload),
      });
      const raw: unknown = await res.json().catch(() => null);
      if (!res.ok || !raw || typeof raw !== 'object') {
        const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
        setActionError({
          message: typeof rec?.error === 'string' ? rec.error : `HTTP ${res.status}`,
          nextAction: typeof rec?.nextAction === 'string' ? rec.nextAction : null,
        });
        return;
      }
      setProposal(raw as PendingDraftProposal);
    } catch (e) {
      setActionError({ message: e instanceof Error ? e.message : String(e), nextAction: null });
    } finally {
      setPreviewBusy(false);
    }
  };

  const handleConfirm = async () => {
    if (!proposal) return;
    setActionError(null);
    setConfirmBusy(true);
    try {
      const res = await fetch('/api/cc/draft/quick-confirm', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CC-Action': 'draft-quick-confirm',
        },
        body: JSON.stringify(buildQuickConfirmPayload(proposal.proposalToken)),
      });
      const raw: unknown = await res.json().catch(() => null);
      if (!res.ok || !raw || typeof raw !== 'object') {
        const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
        setActionError({
          message: typeof rec?.error === 'string' ? rec.error : `HTTP ${res.status}`,
          nextAction: typeof rec?.nextAction === 'string' ? rec.nextAction : null,
        });
        return;
      }
      setConfirmed(raw as QuickConfirmResponse);
    } catch (e) {
      setActionError({ message: e instanceof Error ? e.message : String(e), nextAction: null });
    } finally {
      setConfirmBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-2xl max-h-[85vh] overflow-y-auto"
        onCloseAutoFocus={(event) => {
          const targetEl = returnFocusTo ?? lastReturnFocusRef.current;
          if (targetEl && typeof targetEl.focus === 'function') {
            event.preventDefault();
            targetEl.focus();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <History className="size-4 text-primary" />
            <span>Roll back to earlier version{target ? `: ${target.label}` : ''}</span>
          </DialogTitle>
          <DialogDescription>
            Restores only this part from an approved historical snapshot in <code>cap_obs.change_approvals_v1</code> and
            immutable <code>cap_ops/inputs/&lt;env&gt;/&lt;digest&gt;/</code> into a new change set for human review.
          </DialogDescription>
        </DialogHeader>

        {confirmed ? (
          <div className="space-y-3">
            <DraftRunWatch
              run={confirmed.runId}
              initialUrl={confirmed.url}
              initialChangeId={confirmed.changeId}
              onNavigateAway={() => onOpenChange(false)}
            />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                Close
              </Button>
            </DialogFooter>
          </div>
        ) : proposal ? (
          <div className="space-y-3 text-xs" data-testid="rollback-confirm-card">
            {proposal.touchesAccess && (
              <Alert variant="destructive" className="py-2">
                <ShieldAlert className="size-4" />
                <AlertTitle className="text-xs font-semibold">Access-impacting rollback</AlertTitle>
                <AlertDescription className="text-[11px]">{QUICK_EDIT_ACCESS_WARNING}</AlertDescription>
              </Alert>
            )}

            {proposal.kitYamlHasComments && (
              <Alert className="border-warning/50 bg-warning/10 py-2">
                <AlertTriangle className="size-4 text-warning-foreground" />
                <AlertTitle className="text-xs font-semibold">YAML comments notice</AlertTitle>
                <AlertDescription className="text-[11px]">{KIT_YAML_COMMENTS_DROP_NOTICE}</AlertDescription>
              </Alert>
            )}

            {proposal.hasInvisibleUnicode && (
              <Alert variant="destructive" className="py-2">
                <AlertTriangle className="size-4" />
                <AlertTitle className="text-xs font-semibold">Invisible or private-use Unicode detected</AlertTitle>
                <AlertDescription className="text-[11px]">
                  Default-ignorable, bidi/format, tag, or private-use code points in the historical snapshot are escaped
                  in red as <code>&lt;U+XXXX&gt;</code> below.
                </AlertDescription>
              </Alert>
            )}

            {target?.partKind === 'model_service' &&
              !(proposal.warnings ?? []).includes(MODEL_SERVICE_ROLLBACK_ROUTING_NOTE) && (
                <Alert className="border-warning/50 bg-warning/10 py-2">
                  <AlertTriangle className="size-4 text-warning-foreground" />
                  <AlertTitle className="text-xs font-semibold">Routing note</AlertTitle>
                  <AlertDescription className="text-[11px]">{MODEL_SERVICE_ROLLBACK_ROUTING_NOTE}</AlertDescription>
                </Alert>
              )}

            {proposal.warnings && proposal.warnings.length > 0 && (
              <Alert className="border-warning/50 bg-warning/10 py-2">
                <AlertTriangle className="size-4 text-warning-foreground" />
                <AlertTitle className="text-xs font-semibold">Rollback warnings</AlertTitle>
                <AlertDescription className="space-y-1 text-[11px]">
                  {proposal.warnings.map((w) => (
                    <div key={w}>{w}</div>
                  ))}
                </AlertDescription>
              </Alert>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/25 px-3 py-2">
              <span className="text-foreground font-medium">
                <VisibleUnicodeText text={proposal.summary} />
              </span>
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">{proposal.changeId}</code>
            </div>

            {proposal.diffLines && proposal.diffLines.length > 0 && (
              <div className="rounded border border-border/70 bg-background overflow-hidden">
                <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/40 px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground">
                  <span>Per-part diff against currently applied inputs</span>
                  <span className="font-mono">
                    {proposal.diffLines.length} change{proposal.diffLines.length === 1 ? '' : 's'}
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-[11px]">
                    <thead>
                      <tr className="border-b border-border/50 bg-muted/20 text-left text-[10px] uppercase tracking-wider text-muted-foreground">
                        <th className="px-2 py-1 font-medium">File</th>
                        <th className="px-2 py-1 font-medium">Path</th>
                        <th className="px-2 py-1 font-medium">Current → Restored</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/40">
                      {proposal.diffLines.map((line) => (
                        <tr
                          key={`${line.file}:${line.path}:${line.op}`}
                          className={line.accessImpact ? 'bg-destructive/5' : undefined}
                        >
                          <td className="px-2 py-1.5 align-top font-mono text-[10.5px] text-muted-foreground whitespace-nowrap">
                            {line.file}
                          </td>
                          <td className="px-2 py-1.5 align-top font-mono text-[10.5px] text-foreground break-all">
                            <VisibleUnicodeText text={line.path} />
                          </td>
                          <td className="px-2 py-1.5 align-top font-mono text-[10.5px] break-all">
                            <span className="inline-block rounded bg-destructive/10 px-1 py-0.5 text-destructive line-through decoration-destructive/60">
                              <VisibleUnicodeText text={formatDiffValue(line.oldValue, 'old')} />
                            </span>
                            <span className="mx-1 text-muted-foreground">→</span>
                            <span className="inline-block rounded bg-success/15 px-1 py-0.5 text-foreground font-medium">
                              <VisibleUnicodeText text={formatDiffValue(line.newValue, 'new')} />
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {actionError && <Failed error={actionError.message} nextAction={actionError.nextAction} />}

            <DialogFooter className="gap-2 sm:justify-between">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={confirmBusy}
                onClick={() => {
                  setProposal(null);
                  setActionError(null);
                }}
              >
                <ArrowLeft className="size-3.5 mr-1" />
                Back
              </Button>
              <Button type="button" size="sm" disabled={confirmBusy} onClick={() => void handleConfirm()}>
                <CheckCircle2 className="size-3.5 mr-1.5" />
                {confirmBusy ? 'Starting cap-draft-change…' : 'Confirm & Draft Rollback'}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="space-y-3.5 text-xs">
            {target?.partKind === 'model_service' && (
              <Alert className="border-warning/50 bg-warning/10 py-2">
                <AlertTriangle className="size-4 text-warning-foreground" />
                <AlertTitle className="text-xs font-semibold">Routing note</AlertTitle>
                <AlertDescription className="text-[11px]">{MODEL_SERVICE_ROLLBACK_ROUTING_NOTE}</AlertDescription>
              </Alert>
            )}
            {historyLoading ? (
              <Loading rows={2} />
            ) : historyError ? (
              <Failed error={historyError} />
            ) : historyData?.upgradeNote ? (
              <Alert>
                <AlertTitle className="text-xs font-semibold">{historyData.upgradeNote}</AlertTitle>
                <AlertDescription className="text-xs">
                  Approved version history becomes available once the upgrade finishes deploying{' '}
                  <code>change_approvals_v1</code>.
                </AlertDescription>
              </Alert>
            ) : !historyData || historyData.entries.length === 0 ? (
              <Nothing title="No approved historical snapshots recorded yet. Version history populates as change sets are approved and applied." />
            ) : (
              <div className="space-y-3">
                <div className="space-y-1.5 max-h-60 overflow-y-auto rounded-md border border-border/70 bg-muted/20 p-2">
                  {historyData.entries.map((entry) => {
                    const disabled = entry.isCurrent || !entry.snapshotReadable;
                    return (
                      <label
                        key={`${entry.changeId}-${entry.treeInputs}`}
                        className={`flex items-start gap-2.5 rounded-md border p-2.5 transition-colors ${
                          selectedDigest === entry.treeInputs
                            ? 'border-primary bg-primary/5'
                            : 'border-border/60 bg-background'
                        } ${disabled ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'}`}
                      >
                        <input
                          type="radio"
                          name="rollback-digest"
                          className="mt-0.5"
                          value={entry.treeInputs}
                          disabled={disabled}
                          checked={selectedDigest === entry.treeInputs}
                          onChange={() => setSelectedDigest(entry.treeInputs)}
                        />
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <code className="font-mono font-semibold text-foreground">{entry.changeId}</code>
                            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10.5px]">
                              {entry.treeInputs.slice(0, 12)}
                            </code>
                            {entry.isCurrent && <Badge variant="secondary">Currently applied</Badge>}
                            {!entry.snapshotReadable && <Badge variant="destructive">Snapshot missing</Badge>}
                            {entry.differsFromCurrent && <Badge variant="outline">Differs from current</Badge>}
                            {entry.hasInvisibleUnicode && <Badge variant="destructive">Contains hidden Unicode</Badge>}
                          </div>
                          <div className="font-mono text-[11px] text-foreground break-all">
                            <VisibleUnicodeText text={entry.partSummary} />
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground">
                            <span>{entry.approvedBy ? `Approved by ${entry.approvedBy}` : 'Approved'}</span>
                            {entry.approvedAt ? <span>{utc(entry.approvedAt)}</span> : null}
                            {entry.note ? (
                              <span>
                                <VisibleUnicodeText text={entry.note} />
                              </span>
                            ) : null}
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="space-y-1">
                    <span className="font-medium text-foreground">Change ID</span>
                    <input
                      type="text"
                      aria-label="Rollback Change ID"
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                      value={changeId}
                      onChange={(e) => setChangeId(e.target.value)}
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="font-medium text-foreground">Audit note (optional)</span>
                    <input
                      type="text"
                      aria-label="Rollback note"
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                      placeholder="Why rolling back this part"
                    />
                  </label>
                </div>
              </div>
            )}

            {actionError && <Failed error={actionError.message} nextAction={actionError.nextAction} />}

            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                Close
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={previewBusy || !selectedDigest}
                onClick={() => void handlePreview()}
              >
                {previewBusy ? 'Validating rollback…' : 'Preview rollback diff'}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
