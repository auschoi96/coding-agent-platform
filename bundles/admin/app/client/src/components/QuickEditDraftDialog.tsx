import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from '@databricks/appkit-ui/react';
import { AlertTriangle, ArrowLeft, CheckCircle2, FilePlus2, ShieldAlert } from 'lucide-react';
import { DraftRunWatch } from '@/components/DraftRunWatch';
import { Failed, Loading } from '@/components/ui';
import { formatDiffValue, KIT_YAML_COMMENTS_DROP_NOTICE } from '@/lib/assistant';
import { buildQuickConfirmPayload, buildQuickPreviewPayload, type QuickEditKind } from '@/lib/quick-edit-payloads';
import type { PendingDraftProposal } from '../../../shared/assistant-types';
import { formatFallbackCompatibilityAckLabel, segmentVisibleUnicode } from '../../../shared/parts-types';

export type { QuickEditKind };

export function VisibleUnicodeText({ text }: { text: string }) {
  const segments = segmentVisibleUnicode(text);
  return (
    <>
      {segments.map((seg) =>
        seg.isInvisible ? (
          <span
            key={`inv-${seg.offset}`}
            data-invisible-unicode={seg.codePointHex}
            className="mx-0.5 inline-block rounded border border-destructive/60 bg-destructive/15 px-1 py-0 font-mono text-[10px] font-semibold text-destructive no-underline"
          >
            {seg.text}
          </span>
        ) : (
          <span key={`plain-${seg.offset}`}>{seg.text}</span>
        )
      )}
    </>
  );
}

export interface QuickEditInitialState {
  kind: QuickEditKind;
  service?: string;
  agent?: string;
  modelServices?: string[];
  defaultModels?: Record<string, string>;
}

interface QuickEditContext {
  catalog: string;
  killableServices: string[];
  killedModelServices: string[];
  grantedHarnessServices: string[];
  modelServiceUsers: string[];
  harnessAgents: Array<{
    agent: string;
    modelServices: string[];
    defaultModels: Record<string, string>;
  }>;
  kitYamlHasComments: boolean;
  installedDigest: string;
  baseRelease: string;
}

interface QuickConfirmResponse {
  runId: number;
  jobId: number;
  url: string | null;
  changeId: string;
  changeUrl: string;
}

function defaultChangeId(kind: QuickEditKind): string {
  const slug =
    kind === 'kill_model_service'
      ? 'kill-svc'
      : kind === 'restore_model_service'
        ? 'restore-svc'
        : kind === 'set_model_service_users'
          ? 'model-users'
          : 'harness-models';
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  return `chg-${slug}-${stamp}`;
}

function dialogTitleForKind(kind: QuickEditKind): string {
  switch (kind) {
    case 'kill_model_service':
      return 'Kill model service';
    case 'restore_model_service':
      return 'Restore model service';
    case 'set_model_service_users':
      return 'Edit model service access';
    case 'set_harness_models':
      return 'Edit harness models';
    case 'add_model_service':
      return 'Add model service';
    case 'rollback_part':
      return 'Roll back part to earlier version';
  }
}

function extractApiError(raw: unknown, fallback: string): { error: string; nextAction: string | null } {
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    const error = typeof rec.error === 'string' && rec.error.trim() ? rec.error.trim() : fallback;
    const nextAction = typeof rec.nextAction === 'string' && rec.nextAction.trim() ? rec.nextAction.trim() : null;
    return { error, nextAction };
  }
  return { error: fallback, nextAction: null };
}

export const QUICK_EDIT_ACCESS_WARNING =
  'This edit changes model access grants and will appear as an access change on the approval card.';

export function QuickEditDraftDialog({
  open,
  onOpenChange,
  initial,
  initialProposal = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial: QuickEditInitialState | null;
  initialProposal?: PendingDraftProposal | null;
}) {
  const [kind, setKind] = useState<QuickEditKind>('kill_model_service');
  const [changeId, setChangeId] = useState('');
  const [note, setNote] = useState('');
  const [service, setService] = useState('');
  const [addPrincipalsText, setAddPrincipalsText] = useState('');
  const [removePrincipals, setRemovePrincipals] = useState<string[]>([]);
  const [manualRemoveText, setManualRemoveText] = useState('');
  const [agent, setAgent] = useState('');
  const [modelServicesText, setModelServicesText] = useState('');
  const [defaultModelsText, setDefaultModelsText] = useState('');

  const [context, setContext] = useState<QuickEditContext | null>(null);
  const [contextLoading, setContextLoading] = useState(false);

  const [previewLoading, setPreviewLoading] = useState(false);
  const [confirmLoading, setConfirmLoading] = useState(false);
  const [error, setError] = useState<{ message: string; nextAction: string | null } | null>(null);
  const [proposal, setProposal] = useState<PendingDraftProposal | null>(initialProposal);
  const [ackFallbackCompatibility, setAckFallbackCompatibility] = useState(false);
  const [confirmed, setConfirmed] = useState<QuickConfirmResponse | null>(null);

  useEffect(() => {
    setAckFallbackCompatibility(false);
  }, [proposal?.proposalToken]);

  useEffect(() => {
    if (!open) return;
    if (initialProposal) {
      if (initial) setKind(initial.kind);
      setProposal(initialProposal);
      setConfirmed(null);
      setError(null);
      return;
    }
    if (!initial) return;
    setKind(initial.kind);
    setChangeId(defaultChangeId(initial.kind));
    setNote('');
    setService(initial.service ?? '');
    setAddPrincipalsText('');
    setRemovePrincipals([]);
    setManualRemoveText('');
    setAgent(initial.agent ?? '');
    setModelServicesText((initial.modelServices ?? []).join('\n'));
    setDefaultModelsText(
      initial.defaultModels
        ? Object.entries(initial.defaultModels)
            .map(([k, v]) => `${k}=${v}`)
            .join('\n')
        : ''
    );
    setProposal(null);
    setConfirmed(null);
    setError(null);

    let cancelled = false;
    setContextLoading(true);
    fetch('/api/cc/draft/quick-context')
      .then(async (r) => {
        if (!r.ok) return null;
        return (await r.json()) as QuickEditContext;
      })
      .then((ctx) => {
        if (cancelled || !ctx) return;
        setContext(ctx);
        if ((initial.kind === 'kill_model_service' || initial.kind === 'restore_model_service') && !initial.service) {
          const killedSet = new Set(ctx.killedModelServices);
          const candidate =
            initial.kind === 'restore_model_service'
              ? ctx.killedModelServices[0]
              : (ctx.killableServices.find((s) => !killedSet.has(s)) ?? ctx.killableServices[0]);
          if (candidate) setService(candidate);
        }
        if (initial.kind === 'set_harness_models') {
          const targetAgent = initial.agent ?? ctx.harnessAgents[0]?.agent ?? '';
          if (targetAgent) {
            setAgent(targetAgent);
            const matched = ctx.harnessAgents.find((a) => a.agent === targetAgent);
            if (matched && (!initial.modelServices || initial.modelServices.length === 0)) {
              setModelServicesText(matched.modelServices.join('\n'));
              setDefaultModelsText(
                Object.entries(matched.defaultModels)
                  .map(([k, v]) => `${k}=${v}`)
                  .join('\n')
              );
            }
          }
        }
      })
      .catch(() => {
        // Non-fatal: manual inputs still work.
      })
      .finally(() => {
        if (!cancelled) setContextLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, initial, initialProposal]);

  const serviceOptions = useMemo(() => {
    if (!context) return service ? [service] : [];
    if (kind === 'restore_model_service') return context.killedModelServices;
    const killedSet = new Set(context.killedModelServices);
    return context.killableServices.filter((s) => !killedSet.has(s));
  }, [context, kind, service]);

  const handlePreview = async () => {
    setError(null);
    setPreviewLoading(true);
    try {
      const payload = buildQuickPreviewPayload({
        kind,
        changeId,
        note,
        service,
        addPrincipalsText,
        removePrincipals,
        manualRemoveText,
        agent,
        modelServicesText,
        defaultModelsText,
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
      if (!res.ok) {
        const parsed = extractApiError(raw, `HTTP ${res.status}`);
        setError({ message: parsed.error, nextAction: parsed.nextAction });
        return;
      }
      setProposal(raw as PendingDraftProposal);
    } catch (e) {
      setError({ message: e instanceof Error ? e.message : String(e), nextAction: null });
    } finally {
      setPreviewLoading(false);
    }
  };

  const fallbackModelForAck =
    proposal?.action === 'add_model_service' && typeof proposal.params.fallbackModel === 'string'
      ? proposal.params.fallbackModel.trim()
      : '';
  const primaryModelForAck =
    proposal?.action === 'add_model_service' && typeof proposal.params.primaryModel === 'string'
      ? proposal.params.primaryModel.trim()
      : '';
  const requiresFallbackAck = Boolean(proposal?.requiresFallbackCompatibilityAck) || fallbackModelForAck.length > 0;
  const fallbackAckLabel = formatFallbackCompatibilityAckLabel(fallbackModelForAck, primaryModelForAck);

  const handleConfirm = async () => {
    if (!proposal) return;
    if (requiresFallbackAck && ackFallbackCompatibility !== true) {
      setError({ message: fallbackAckLabel, nextAction: null });
      return;
    }
    setError(null);
    setConfirmLoading(true);
    try {
      const res = await fetch('/api/cc/draft/quick-confirm', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CC-Action': 'draft-quick-confirm',
        },
        body: JSON.stringify(
          buildQuickConfirmPayload(
            proposal.proposalToken,
            requiresFallbackAck ? { acknowledgedFallbackCompatibility: ackFallbackCompatibility === true } : undefined
          )
        ),
      });
      const raw: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const parsed = extractApiError(raw, `HTTP ${res.status}`);
        setError({ message: parsed.error, nextAction: parsed.nextAction });
        return;
      }
      setConfirmed(raw as QuickConfirmResponse);
    } catch (e) {
      setError({ message: e instanceof Error ? e.message : String(e), nextAction: null });
    } finally {
      setConfirmLoading(false);
    }
  };

  const toggleRemovePrincipal = (p: string) => {
    setRemovePrincipals((prev) => (prev.includes(p) ? prev.filter((x) => x !== p) : [...prev, p]));
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FilePlus2 className="size-4 text-primary" />
            <span>{dialogTitleForKind(kind)}</span>
          </DialogTitle>
          <DialogDescription>
            Drafts a validated change set via <code>cap-draft-change</code>. You still review, approve, and apply it on
            Change sets.
          </DialogDescription>
        </DialogHeader>

        {confirmed ? (
          <div className="space-y-3">
            <DraftRunWatch run={confirmed.runId} initialUrl={confirmed.url} initialChangeId={confirmed.changeId} />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                Close
              </Button>
            </DialogFooter>
          </div>
        ) : proposal ? (
          <div className="space-y-3 text-xs">
            {proposal.touchesAccess && (
              <Alert variant="destructive" className="py-2">
                <ShieldAlert className="size-4" />
                <AlertTitle className="text-xs font-semibold">Access-impacting change</AlertTitle>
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
                  Hidden or private-use code points in this snapshot are rendered visibly in red as{' '}
                  <code>&lt;U+XXXX&gt;</code> tags below. Inspect every tag before confirming.
                </AlertDescription>
              </Alert>
            )}

            {proposal.warnings && proposal.warnings.length > 0 && (
              <Alert className="border-warning/50 bg-warning/10 py-2">
                <AlertTriangle className="size-4 text-warning-foreground" />
                <AlertTitle className="text-xs font-semibold">Checks before applying</AlertTitle>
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
                  <span>Server-computed diff from installed inputs</span>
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
                        <th className="px-2 py-1 font-medium">Old → New</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/40">
                      {proposal.diffLines.map((line) => (
                        <tr
                          key={`${line.file}:${line.path}:${line.op}:${formatDiffValue(line.oldValue, 'old')}:${formatDiffValue(line.newValue, 'new')}`}
                          className={line.accessImpact ? 'bg-destructive/5' : undefined}
                        >
                          <td className="px-2 py-1.5 align-top font-mono text-[10.5px] text-muted-foreground whitespace-nowrap">
                            {line.file}
                          </td>
                          <td className="px-2 py-1.5 align-top font-mono text-[10.5px] text-foreground break-all">
                            <div className="flex flex-wrap items-center gap-1">
                              <span>{line.path}</span>
                              {line.accessImpact && (
                                <Badge variant="destructive" className="text-[9px] px-1 py-0 leading-tight">
                                  access
                                </Badge>
                              )}
                            </div>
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

            {requiresFallbackAck && (
              <label className="flex items-start gap-2 rounded-md border border-warning/60 bg-warning/10 p-2.5 text-[11px] font-medium text-foreground cursor-pointer">
                <input
                  type="checkbox"
                  aria-label="Confirm fallback compatibility acknowledgement"
                  data-testid="confirm-fallback-compatibility-ack"
                  checked={ackFallbackCompatibility === true}
                  onChange={(e) => setAckFallbackCompatibility(e.target.checked === true)}
                />
                <span>{fallbackAckLabel}</span>
              </label>
            )}

            {error && <Failed error={error.message} nextAction={error.nextAction} />}

            <DialogFooter className="gap-2 sm:justify-between">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={confirmLoading}
                onClick={() => {
                  setProposal(null);
                  setAckFallbackCompatibility(false);
                  setError(null);
                }}
              >
                <ArrowLeft className="size-3.5 mr-1" />
                Back
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={confirmLoading || (requiresFallbackAck && ackFallbackCompatibility !== true)}
                onClick={() => void handleConfirm()}
              >
                <CheckCircle2 className="size-3.5 mr-1.5" />
                {confirmLoading ? 'Starting cap-draft-change…' : 'Confirm & Draft'}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="space-y-3.5 text-sm">
            {contextLoading && <Loading rows={1} />}

            {(kind === 'kill_model_service' || kind === 'restore_model_service') && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="quick-kill-action">Action</Label>
                  <Select
                    value={kind}
                    onValueChange={(val) => {
                      const next = val as QuickEditKind;
                      setKind(next);
                      setChangeId(defaultChangeId(next));
                      setError(null);
                    }}
                  >
                    <SelectTrigger id="quick-kill-action">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="kill_model_service">Kill model service</SelectItem>
                      <SelectItem value="restore_model_service">Restore model service</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="quick-service-name">Model service (short name)</Label>
                  {serviceOptions.length > 0 ? (
                    <Select value={service} onValueChange={setService}>
                      <SelectTrigger id="quick-service-name">
                        <SelectValue placeholder="Select a service" />
                      </SelectTrigger>
                      <SelectContent>
                        {serviceOptions.map((s) => (
                          <SelectItem key={s} value={s}>
                            {s}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <Input
                      id="quick-service-name"
                      value={service}
                      onChange={(e) => setService(e.target.value)}
                      placeholder="e.g. coding_fast or cap_assistant"
                      className="font-mono text-xs"
                    />
                  )}
                </div>
              </div>
            )}

            {kind === 'set_model_service_users' && (
              <div className="space-y-3">
                {context && context.modelServiceUsers.length > 0 && (
                  <div className="space-y-1.5">
                    <Label>Current principals (check any to remove)</Label>
                    <div className="max-h-32 overflow-y-auto rounded-md border border-border/70 bg-muted/20 p-2 space-y-1.5">
                      {context.modelServiceUsers.map((p) => (
                        <label key={p} className="flex items-center gap-2 text-xs font-mono cursor-pointer">
                          <Checkbox
                            checked={removePrincipals.includes(p)}
                            onCheckedChange={() => toggleRemovePrincipal(p)}
                          />
                          <span>{p}</span>
                          {removePrincipals.includes(p) && (
                            <Badge variant="destructive" className="text-[9px] px-1 py-0">
                              remove
                            </Badge>
                          )}
                        </label>
                      ))}
                    </div>
                  </div>
                )}
                <div className="space-y-1.5">
                  <Label htmlFor="quick-add-principals">Add principals (emails or group names, one per line)</Label>
                  <Textarea
                    id="quick-add-principals"
                    value={addPrincipalsText}
                    onChange={(e) => setAddPrincipalsText(e.target.value)}
                    placeholder="alice@company.com&#10;platform-devs"
                    rows={3}
                    className="font-mono text-xs"
                  />
                  <p className="text-[11px] text-muted-foreground">
                    Every added principal is verified against workspace SCIM Users and Groups before previewing.
                  </p>
                </div>
                {(!context || context.modelServiceUsers.length === 0) && (
                  <div className="space-y-1.5">
                    <Label htmlFor="quick-remove-principals">Remove principals (optional, one per line)</Label>
                    <Textarea
                      id="quick-remove-principals"
                      value={manualRemoveText}
                      onChange={(e) => setManualRemoveText(e.target.value)}
                      placeholder="old-group"
                      rows={2}
                      className="font-mono text-xs"
                    />
                  </div>
                )}
              </div>
            )}

            {kind === 'set_harness_models' && (
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <Label htmlFor="quick-harness-agent">Harness</Label>
                  <Input
                    id="quick-harness-agent"
                    value={agent}
                    onChange={(e) => setAgent(e.target.value)}
                    placeholder="CODING_AGENT_CLAUDE_CODE"
                    className="font-mono text-xs"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="quick-harness-models">
                    Model services (FQDNs, one per line; <code>cap_assistant</code> is forbidden)
                  </Label>
                  <Textarea
                    id="quick-harness-models"
                    value={modelServicesText}
                    onChange={(e) => setModelServicesText(e.target.value)}
                    placeholder="catalog.cap_gateway.coding_default&#10;catalog.cap_gateway.coding_fast"
                    rows={3}
                    className="font-mono text-xs"
                  />
                  {context && context.grantedHarnessServices.length > 0 && (
                    <p className="text-[11px] text-muted-foreground">
                      Granted services: <code className="font-mono">{context.grantedHarnessServices.join(', ')}</code>
                    </p>
                  )}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="quick-default-models">Default models (optional, key=fqdn per line)</Label>
                  <Textarea
                    id="quick-default-models"
                    value={defaultModelsText}
                    onChange={(e) => setDefaultModelsText(e.target.value)}
                    placeholder="default_model=catalog.cap_gateway.coding_default"
                    rows={2}
                    className="font-mono text-xs"
                  />
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="quick-change-id">Change ID</Label>
                <Input
                  id="quick-change-id"
                  value={changeId}
                  onChange={(e) => setChangeId(e.target.value)}
                  className="font-mono text-xs"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="quick-note">Note (optional)</Label>
                <Input
                  id="quick-note"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Reason for change"
                  className="text-xs"
                />
              </div>
            </div>

            {error && <Failed error={error.message} nextAction={error.nextAction} />}

            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="button" size="sm" disabled={previewLoading} onClick={() => void handlePreview()}>
                {previewLoading ? 'Computing diff…' : 'Preview diff'}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
