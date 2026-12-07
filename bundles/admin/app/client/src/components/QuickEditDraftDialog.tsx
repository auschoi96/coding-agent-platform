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
import { SkillProposalDetails } from '@/components/SkillProposalDetails';
import { Failed, Loading } from '@/components/ui';
import { escapeInvisibleChars, formatDiffValue, KIT_YAML_COMMENTS_DROP_NOTICE } from '@/lib/assistant';
import { formatHarnessDisplayName } from '@/lib/format';
import { buildQuickConfirmPayload, buildQuickPreviewPayload, type QuickEditKind } from '@/lib/quick-edit-payloads';
import {
  HARNESS_SETTING_UNTESTED_WARNING,
  HARNESS_TRACING_METASTORE_WARNING,
  MCP_ADD_WARNINGS,
  MCP_KILL_MDM_CAVEAT,
  OFFER_SYSTEM_AI_ACK_LABEL,
  OFFER_SYSTEM_AI_WARNINGS,
  type PendingDraftProposal,
} from '../../../shared/assistant-types';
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
  mcpFqn?: string;
  settingKey?: string;
  tracingEnabled?: boolean | null;
  /** True when tracingEnabled was read cleanly (so null means "Off (not set)"); false/undefined means unknown read. */
  tracingKnown?: boolean;
  smartRoutingEnabled?: boolean | null;
  httpHeaderKeys?: string[];
  lockAgent?: boolean;
  systemAiModel?: string;
  enabledSkills?: string[];
}

interface McpServiceOption {
  name: string;
  dashedName: string;
  connectionType: string | null;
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
    settingsKeys?: string[];
    tracingEnabled?: boolean | null;
  }>;
  defaultAgent?: string | null;
  mcpServers?: string[];
  skills?: string[];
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
          : kind === 'set_harnesses'
            ? 'harnesses'
            : kind === 'set_harness_settings'
              ? 'harness-setting'
              : kind === 'add_mcp_server'
                ? 'add-mcp'
                : kind === 'remove_mcp_server'
                  ? 'kill-mcp'
                  : kind === 'offer_system_ai_model'
                    ? 'offer-sysai'
                    : kind === 'set_enabled_skills'
                      ? 'enabled-skills'
                      : kind === 'add_model_service'
                        ? 'add-model'
                        : 'harness-models';
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  return `chg-${slug}-${stamp}`;
}

function dialogTitleForKind(kind: QuickEditKind, service?: string, agent?: string): string {
  const svc = service?.trim();
  const ag = agent?.trim();
  switch (kind) {
    case 'kill_model_service':
      return svc ? `Turn off ${svc}` : 'Turn off model service';
    case 'restore_model_service':
      return svc ? `Turn on ${svc}` : 'Turn on model service';
    case 'set_model_service_users':
      return 'Edit model service access';
    case 'set_harness_models':
      return 'Edit harness models';
    case 'offer_system_ai_model':
      return 'Offer system.ai model directly';
    case 'set_harnesses':
      return 'Edit harnesses';
    case 'set_harness_settings':
      return ag ? `Edit ${formatHarnessDisplayName(ag)} settings` : 'Edit harness settings';
    case 'add_mcp_server':
      return 'Add MCP server';
    case 'remove_mcp_server':
      return 'Kill MCP server';
    case 'set_enabled_skills':
      return 'Edit enabled skills';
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

export function parseMcpServicesResponse(res: unknown): { services: McpServiceOption[]; warning: string | null } {
  if (!res || typeof res !== 'object') return { services: [], warning: null };
  const rec = res as { services?: unknown; truncated?: unknown; warning?: unknown };
  const services = Array.isArray(rec.services) ? (rec.services as McpServiceOption[]) : [];
  const warning =
    rec.truncated === true && typeof rec.warning === 'string' && rec.warning.trim() ? rec.warning.trim() : null;
  return { services, warning };
}

export const QUICK_EDIT_ACCESS_WARNING =
  'This edit changes model access grants and will appear as an access change on the approval card.';

export function QuickEditDraftDialog({
  open,
  onOpenChange,
  initial,
  initialProposal = null,
  initialMcpServices = [],
  initialMcpServicesWarning = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial: QuickEditInitialState | null;
  initialProposal?: PendingDraftProposal | null;
  initialMcpServices?: McpServiceOption[];
  initialMcpServicesWarning?: string | null;
}) {
  const [kind, setKind] = useState<QuickEditKind>(initial?.kind ?? 'kill_model_service');
  const [changeId, setChangeId] = useState('');
  const [note, setNote] = useState('');
  const [service, setService] = useState(initial?.service ?? '');
  const [addPrincipalsText, setAddPrincipalsText] = useState('');
  const [removePrincipals, setRemovePrincipals] = useState<string[]>([]);
  const [manualRemoveText, setManualRemoveText] = useState('');
  const [agent, setAgent] = useState(initial?.agent ?? '');
  const [modelServicesText, setModelServicesText] = useState((initial?.modelServices ?? []).join('\n'));
  const [defaultModelsText, setDefaultModelsText] = useState('');
  const [selectedHarnesses, setSelectedHarnesses] = useState<string[]>([
    'CODING_AGENT_CLAUDE_CODE',
    'CODING_AGENT_CODEX',
  ]);
  const [defaultAgent, setDefaultAgent] = useState('CODING_AGENT_CLAUDE_CODE');
  const [settingKey, setSettingKey] = useState(initial?.settingKey ?? 'http_headers');
  const [settingClear, setSettingClear] = useState(false);
  const [settingValueText, setSettingValueText] = useState('{}');
  const [tracingEnabled, setTracingEnabled] = useState<boolean | null>(
    typeof initial?.tracingEnabled === 'boolean' ? initial.tracingEnabled : null
  );
  const [mcpFqn, setMcpFqn] = useState(initial?.mcpFqn ?? '');
  const [mcpServicesMenu, setMcpServicesMenu] = useState<McpServiceOption[]>(initialMcpServices);
  const [mcpServicesWarning, setMcpServicesWarning] = useState<string | null>(initialMcpServicesWarning);
  const [systemAiModel, setSystemAiModel] = useState(initial?.systemAiModel ?? '');
  const [formRiskAck, setFormRiskAck] = useState(false);
  const [confirmRiskAck, setConfirmRiskAck] = useState(false);
  const [enabledSkillsText, setEnabledSkillsText] = useState((initial?.enabledSkills ?? []).join('\n'));
  const [serviceName, setServiceName] = useState('');
  const [primaryModel, setPrimaryModel] = useState('');
  const [fallbackModel, setFallbackModel] = useState('');
  const [acknowledgedFallbackCompatibility, setAcknowledgedFallbackCompatibility] = useState(false);
  const [modelComment, setModelComment] = useState('');
  const [modelLabel, setModelLabel] = useState('');
  const [pilotPrincipalsText, setPilotPrincipalsText] = useState('');
  const [addToExtraModelServices, setAddToExtraModelServices] = useState(true);
  const [addToClaudeModels, setAddToClaudeModels] = useState(false);
  const [addToCodexModels, setAddToCodexModels] = useState(false);

  const [context, setContext] = useState<QuickEditContext | null>(null);
  const [contextLoading, setContextLoading] = useState(false);

  const [previewLoading, setPreviewLoading] = useState(false);
  const [confirmLoading, setConfirmLoading] = useState(false);
  const [error, setError] = useState<{ message: string; nextAction: string | null } | null>(null);
  const [proposal, setProposal] = useState<PendingDraftProposal | null>(initialProposal);
  const [ackFallbackCompatibility, setAckFallbackCompatibility] = useState(false);
  const [confirmed, setConfirmed] = useState<QuickConfirmResponse | null>(null);

  useEffect(() => {
    setConfirmRiskAck(false);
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
    setServiceName('');
    setPrimaryModel('');
    setFallbackModel('');
    setAcknowledgedFallbackCompatibility(false);
    setModelComment('');
    setModelLabel('');
    setPilotPrincipalsText('');
    setAddToExtraModelServices(true);
    setAddToClaudeModels(false);
    setAddToCodexModels(false);
    setDefaultModelsText(
      initial.defaultModels
        ? Object.entries(initial.defaultModels)
            .map(([k, v]) => `${k}=${v}`)
            .join('\n')
        : ''
    );
    setSettingKey(initial.settingKey ?? (initial.agent ? 'tracing' : 'http_headers'));
    setSettingClear(false);
    setSettingValueText('{}');
    setTracingEnabled(typeof initial.tracingEnabled === 'boolean' ? initial.tracingEnabled : null);
    setMcpFqn(initial.mcpFqn ?? '');
    setMcpServicesMenu([]);
    setMcpServicesWarning(null);
    setSystemAiModel(initial.systemAiModel ?? '');
    setFormRiskAck(false);
    setConfirmRiskAck(false);
    setEnabledSkillsText((initial.enabledSkills ?? []).join('\n'));
    setProposal(initialProposal ?? null);
    setConfirmed(null);
    setError(null);

    let cancelled = false;
    setContextLoading(true);
    if (initial.kind === 'add_mcp_server') {
      fetch('/api/cc/mcp-services')
        .then(async (r) =>
          r.ok
            ? ((await r.json()) as { services?: McpServiceOption[]; truncated?: boolean; warning?: string | null })
            : null
        )
        .then((res) => {
          if (!cancelled && res) {
            const parsed = parseMcpServicesResponse(res);
            if (Array.isArray(res.services)) {
              setMcpServicesMenu(parsed.services);
              setMcpServicesWarning(parsed.warning);
            }
          }
        })
        .catch(() => {
          // Manual FQN entry still works if gateway list is unavailable.
        });
    }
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
        if (initial.kind === 'set_harnesses') {
          const enabled = ctx.harnessAgents.map((a) => a.agent);
          if (enabled.length > 0) setSelectedHarnesses(enabled);
          if (ctx.defaultAgent) setDefaultAgent(ctx.defaultAgent);
        }
        if (initial.kind === 'set_harness_settings' || initial.kind === 'offer_system_ai_model') {
          const targetAgent = initial.agent || ctx.harnessAgents[0]?.agent || 'CODING_AGENT_CLAUDE_CODE';
          if (!initial.agent) setAgent(targetAgent);
          if (initial.kind === 'set_harness_settings' && initial.tracingEnabled == null) {
            const matched = ctx.harnessAgents.find((a) => a.agent === targetAgent);
            setTracingEnabled(typeof matched?.tracingEnabled === 'boolean' ? matched.tracingEnabled : null);
          }
        }
        if (initial.kind === 'remove_mcp_server' && !initial.mcpFqn && ctx.mcpServers && ctx.mcpServers.length > 0) {
          setMcpFqn(ctx.mcpServers[0]);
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

  const tracingChoiceRequired =
    kind === 'set_harness_settings' && settingKey === 'tracing' && !settingClear && tracingEnabled === null;

  const handlePreview = async () => {
    if (tracingChoiceRequired) {
      setError({ message: 'Choose On or Off for tracing before previewing a diff.', nextAction: null });
      return;
    }
    setError(null);
    setPreviewLoading(true);
    try {
      const currentlyEnabled = context?.harnessAgents.map((a) => a.agent) ?? [];
      const enableAgents = selectedHarnesses.filter((a) => !currentlyEnabled.includes(a));
      const disableAgents = currentlyEnabled.filter((a) => !selectedHarnesses.includes(a));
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
        enableAgents,
        disableAgents,
        defaultAgent,
        settingKey,
        settingClear,
        settingValueText:
          kind === 'set_harness_settings' && settingKey === 'tracing' && !settingClear
            ? JSON.stringify({ enabled: tracingEnabled === true })
            : settingValueText,
        mcpFqn,
        systemAiModel,
        acknowledgedRisks: formRiskAck,
        enabledSkillsText,
        serviceName,
        primaryModel,
        fallbackModel,
        acknowledgedFallbackCompatibility,
        comment: modelComment,
        modelLabel,
        pilotPrincipalsText,
        addToExtraModelServices,
        addToClaudeModels,
        addToCodexModels,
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
      setConfirmRiskAck(false);
      setProposal(raw as PendingDraftProposal);
    } catch (e) {
      setError({ message: e instanceof Error ? e.message : String(e), nextAction: null });
    } finally {
      setPreviewLoading(false);
    }
  };

  const needsConfirmRiskAck = Boolean(
    proposal && (proposal.requiresRiskAcknowledgement || proposal.action === 'offer_system_ai_model')
  );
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
  const isSafetyProposal = Boolean(proposal && (proposal.isSafetyControl || needsConfirmRiskAck));
  const confirmButtonDisabled =
    confirmLoading ||
    (needsConfirmRiskAck && !confirmRiskAck) ||
    (requiresFallbackAck && ackFallbackCompatibility !== true);

  const handleConfirm = async () => {
    if (!proposal) return;
    if (needsConfirmRiskAck && confirmRiskAck !== true) return;
    if (requiresFallbackAck && ackFallbackCompatibility !== true) {
      setError({ message: fallbackAckLabel, nextAction: null });
      return;
    }
    setError(null);
    setConfirmLoading(true);
    try {
      const confirmOpts: { acknowledgedRisks?: boolean; acknowledgedFallbackCompatibility?: boolean } = {};
      if (needsConfirmRiskAck) confirmOpts.acknowledgedRisks = true;
      if (requiresFallbackAck) confirmOpts.acknowledgedFallbackCompatibility = ackFallbackCompatibility === true;
      const res = await fetch('/api/cc/draft/quick-confirm', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CC-Action': 'draft-quick-confirm',
        },
        body: JSON.stringify(
          buildQuickConfirmPayload(
            proposal.proposalToken,
            Object.keys(confirmOpts).length > 0 ? confirmOpts : undefined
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

  const errorTitle =
    kind === 'kill_model_service'
      ? 'Turn-off refused'
      : kind === 'restore_model_service'
        ? 'Restore refused'
        : undefined;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FilePlus2 className="size-4 text-primary" />
            <span>{dialogTitleForKind(kind, service, agent)}</span>
          </DialogTitle>
          <DialogDescription>
            Drafts a validated change set via <code>cap-draft-change</code>. You still review, approve, and apply it on
            Change sets.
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
          <div
            data-safety-control={isSafetyProposal ? 'true' : undefined}
            className={
              isSafetyProposal
                ? 'space-y-3 text-xs rounded-lg border-2 border-destructive bg-destructive/10 p-3'
                : 'space-y-3 text-xs'
            }
          >
            {isSafetyProposal && (
              <Alert variant="destructive" className="py-2">
                <ShieldAlert className="size-4" />
                <AlertTitle className="text-xs font-semibold">High-priority safety control</AlertTitle>
                <AlertDescription className="text-[11px]">{escapeInvisibleChars(proposal.summary)}</AlertDescription>
              </Alert>
            )}

            {proposal.touchesAccess && (
              <Alert variant="destructive" className="py-2">
                <ShieldAlert className="size-4" />
                <AlertTitle className="text-xs font-semibold">Access-impacting change</AlertTitle>
                <AlertDescription className="text-[11px]">{QUICK_EDIT_ACCESS_WARNING}</AlertDescription>
              </Alert>
            )}

            {proposal.warnings && proposal.warnings.length > 0 && (
              <Alert
                variant={isSafetyProposal ? 'destructive' : undefined}
                className={isSafetyProposal ? 'py-2' : 'border-warning/50 bg-warning/10 py-2'}
              >
                <AlertTriangle className={isSafetyProposal ? 'size-4' : 'size-4 text-warning-foreground'} />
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

            {proposal.gateWeakeningWarnings && proposal.gateWeakeningWarnings.length > 0 && (
              <Alert variant="destructive" className="border-destructive/50 bg-destructive/10 py-2 text-destructive">
                <ShieldAlert className="size-4 text-destructive" />
                <AlertTitle className="text-xs font-semibold text-destructive">
                  Weakens eval quality gate ({proposal.gateWeakeningWarnings.length})
                </AlertTitle>
                <AlertDescription className="text-[11px]">
                  <ul className="list-disc pl-4 space-y-0.5 font-mono text-destructive break-words">
                    {proposal.gateWeakeningWarnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                </AlertDescription>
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

            {proposal.warnings &&
              proposal.warnings.map((w) => {
                const isEveryDev = w.includes('Every developer gets this model.');
                return (
                  <Alert
                    key={w}
                    variant={isEveryDev ? 'destructive' : 'default'}
                    className={isEveryDev ? 'py-2' : 'border-warning/50 bg-warning/10 py-2'}
                  >
                    <AlertTriangle className={isEveryDev ? 'size-4' : 'size-4 text-warning-foreground'} />
                    <AlertTitle className="text-xs font-semibold">
                      {isEveryDev ? 'Org-wide access' : 'Notice'}
                    </AlertTitle>
                    <AlertDescription className="text-[11px]">{w}</AlertDescription>
                  </Alert>
                );
              })}

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/25 px-3 py-2">
              <span className="text-foreground font-medium">
                <VisibleUnicodeText text={proposal.summary} />
              </span>
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">
                {escapeInvisibleChars(proposal.changeId)}
              </code>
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
                            {escapeInvisibleChars(line.file)}
                          </td>
                          <td className="px-2 py-1.5 align-top font-mono text-[10.5px] text-foreground break-all">
                            <div className="flex flex-wrap items-center gap-1">
                              <span>{escapeInvisibleChars(line.path)}</span>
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

            {needsConfirmRiskAck && (
              <label className="flex items-start gap-2 rounded-md border border-destructive/50 bg-background/90 px-2.5 py-2 text-[11px] font-medium text-foreground cursor-pointer">
                <Checkbox
                  checked={confirmRiskAck}
                  onCheckedChange={(checked) => setConfirmRiskAck(checked === true)}
                  aria-label={OFFER_SYSTEM_AI_ACK_LABEL}
                />
                <span>{OFFER_SYSTEM_AI_ACK_LABEL}</span>
              </label>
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
            <SkillProposalDetails proposal={proposal} />

            {error && <Failed title={errorTitle} error={error.message} nextAction={error.nextAction} />}

            <DialogFooter className="gap-2 sm:justify-between">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={confirmLoading}
                onClick={() => {
                  setConfirmRiskAck(false);
                  setAckFallbackCompatibility(false);
                  setProposal(null);
                  setError(null);
                }}
              >
                <ArrowLeft className="size-3.5 mr-1" />
                Back
              </Button>
              <Button
                type="button"
                size="sm"
                variant={isSafetyProposal ? 'destructive' : 'default'}
                disabled={confirmButtonDisabled}
                onClick={() => {
                  if (needsConfirmRiskAck && confirmRiskAck !== true) return;
                  void handleConfirm();
                }}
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
              <div className="space-y-3">
                <p className="text-xs text-muted-foreground" data-testid="quick-kill-consequence">
                  {kind === 'kill_model_service'
                    ? 'Turning off this model service stops every coding-agent call to it once applied; restore it anytime from Catalog with Turn on.'
                    : 'Turning on this model service allows coding-agent calls to it again once applied.'}
                </p>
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
                        <SelectItem value="kill_model_service">Turn off model service</SelectItem>
                        <SelectItem value="restore_model_service">Turn on model service</SelectItem>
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

            {kind === 'set_harnesses' && (
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <Label>Enabled coding-agent harnesses</Label>
                  <div className="space-y-1.5 rounded-md border border-border/70 bg-muted/20 p-2.5">
                    {['CODING_AGENT_CLAUDE_CODE', 'CODING_AGENT_CODEX'].map((h) => {
                      const checked = selectedHarnesses.includes(h);
                      return (
                        <label key={h} className="flex items-center gap-2 text-xs cursor-pointer">
                          <Checkbox
                            checked={checked}
                            onCheckedChange={() => {
                              setSelectedHarnesses((prev) =>
                                prev.includes(h) ? prev.filter((x) => x !== h) : [...prev, h]
                              );
                            }}
                          />
                          <span className="font-medium text-foreground">{formatHarnessDisplayName(h)}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="quick-default-agent">Default agent</Label>
                  <Select value={defaultAgent} onValueChange={setDefaultAgent}>
                    <SelectTrigger id="quick-default-agent">
                      <SelectValue placeholder="Select default agent" />
                    </SelectTrigger>
                    <SelectContent>
                      {['CODING_AGENT_CLAUDE_CODE', 'CODING_AGENT_CODEX'].map((h) => (
                        <SelectItem key={h} value={h}>
                          {formatHarnessDisplayName(h)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            )}

            {kind === 'set_harness_settings' &&
              (() => {
                const matchedCtx = context?.harnessAgents.find((a) => a.agent === agent);
                const currentTracing: boolean | null =
                  matchedCtx && typeof matchedCtx.tracingEnabled === 'boolean'
                    ? matchedCtx.tracingEnabled
                    : initial?.agent === agent && typeof initial.tracingEnabled === 'boolean'
                      ? initial.tracingEnabled
                      : null;
                const currentTracingKnown =
                  currentTracing !== null ||
                  Boolean(matchedCtx) ||
                  (initial?.agent === agent && initial.tracingKnown === true);
                const currentSmartRouting = initial?.agent === agent ? (initial.smartRoutingEnabled ?? null) : null;
                const currentHeaderKeys = initial?.agent === agent ? (initial.httpHeaderKeys ?? []) : [];
                return (
                  <div className="space-y-3" data-testid="quick-harness-settings-form">
                    {agent && (
                      <div
                        data-testid="quick-harness-current-settings"
                        className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs space-y-1"
                      >
                        <div className="font-semibold text-foreground">
                          Current settings for {formatHarnessDisplayName(agent)}
                        </div>
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground">
                          <span>
                            Tracing:{' '}
                            <strong className="text-foreground" data-testid="quick-current-tracing-value">
                              {currentTracing === true
                                ? 'On'
                                : currentTracing === false
                                  ? 'Off'
                                  : currentTracingKnown
                                    ? 'Off (not set)'
                                    : 'Unknown'}
                            </strong>
                          </span>
                          <span>
                            Smart routing:{' '}
                            <strong className="text-foreground">
                              {currentSmartRouting === null ? 'Default' : currentSmartRouting ? 'On' : 'Off'}
                            </strong>
                          </span>
                          {currentHeaderKeys.length > 0 && (
                            <span>
                              Header keys:{' '}
                              <code className="font-mono text-foreground">{currentHeaderKeys.join(', ')}</code>
                            </span>
                          )}
                        </div>
                      </div>
                    )}
                    {settingKey === 'tracing' ? (
                      <Alert className="border-border bg-muted/40 py-2">
                        <AlertTitle className="text-xs font-semibold">Tracing</AlertTitle>
                        <AlertDescription className="text-xs">
                          Stores prompts, tool I/O, and replies in the workspace trace table: Claude Code via{' '}
                          <code>ug claude</code> (not bare <code>claude</code>), every Codex session (
                          <code>ug codex</code>, bare <code>codex</code>, and the Codex app); Copilot CLI isn&apos;t
                          traced on this kit&apos;s <code>ug</code> release. {HARNESS_TRACING_METASTORE_WARNING}
                        </AlertDescription>
                      </Alert>
                    ) : (
                      <Alert className="border-warning/50 bg-warning/10 py-2">
                        <AlertTriangle className="size-4 text-warning-foreground" />
                        <AlertTitle className="text-xs font-semibold">Experimental / Untested Setting</AlertTitle>
                        <AlertDescription className="text-xs space-y-1">
                          <p>{HARNESS_SETTING_UNTESTED_WARNING}</p>
                        </AlertDescription>
                      </Alert>
                    )}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="space-y-1.5">
                        <Label htmlFor="quick-setting-agent">Harness</Label>
                        {initial?.lockAgent && agent ? (
                          <div
                            id="quick-setting-agent"
                            data-testid="quick-setting-agent-locked"
                            className="flex h-9 items-center rounded-md border border-border bg-muted/35 px-3 text-xs font-medium text-foreground"
                          >
                            {formatHarnessDisplayName(agent)}
                          </div>
                        ) : (
                          <Select
                            value={agent}
                            onValueChange={(next) => {
                              setAgent(next);
                              const matched = context?.harnessAgents.find((a) => a.agent === next);
                              setTracingEnabled(
                                typeof matched?.tracingEnabled === 'boolean' ? matched.tracingEnabled : null
                              );
                            }}
                          >
                            <SelectTrigger id="quick-setting-agent">
                              <SelectValue placeholder="Select harness" />
                            </SelectTrigger>
                            <SelectContent>
                              {(context?.harnessAgents.length
                                ? context.harnessAgents.map((a) => a.agent)
                                : ['CODING_AGENT_CLAUDE_CODE', 'CODING_AGENT_CODEX']
                              ).map((h) => (
                                <SelectItem key={h} value={h}>
                                  {formatHarnessDisplayName(h)}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        )}
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="quick-setting-key">Setting</Label>
                        <Select value={settingKey} onValueChange={setSettingKey}>
                          <SelectTrigger id="quick-setting-key">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="tracing">Tracing</SelectItem>
                            <SelectItem value="smart_routing">Smart routing</SelectItem>
                            <SelectItem value="http_headers">HTTP headers</SelectItem>
                            <SelectItem value="agent_native_config">Agent native config</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                    <label className="flex items-center gap-2 text-xs cursor-pointer">
                      <Checkbox checked={settingClear} onCheckedChange={(c) => setSettingClear(Boolean(c))} />
                      <span>Clear this setting from the harness config</span>
                    </label>
                    {!settingClear &&
                      (settingKey === 'tracing' ? (
                        <div className="space-y-1.5" data-testid="quick-tracing-control">
                          <Label htmlFor="quick-tracing-enabled">Tracing</Label>
                          <Select
                            value={tracingEnabled === true ? 'true' : tracingEnabled === false ? 'false' : ''}
                            onValueChange={(v) => setTracingEnabled(v === 'true' ? true : v === 'false' ? false : null)}
                          >
                            <SelectTrigger id="quick-tracing-enabled">
                              <SelectValue placeholder="Choose On or Off" />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="true">On</SelectItem>
                              <SelectItem value="false">Off</SelectItem>
                            </SelectContent>
                          </Select>
                          {tracingEnabled === null && (
                            <p className="text-xs text-muted-foreground" data-testid="quick-tracing-choose-prompt">
                              {currentTracingKnown
                                ? 'Tracing is not set yet. Choose On or Off before previewing a diff.'
                                : 'Current tracing state is unknown. Choose On or Off before previewing a diff.'}
                            </p>
                          )}
                        </div>
                      ) : (
                        <div className="space-y-1.5">
                          <Label htmlFor="quick-setting-value">JSON object value</Label>
                          <Textarea
                            id="quick-setting-value"
                            value={settingValueText}
                            onChange={(e) => setSettingValueText(e.target.value)}
                            rows={4}
                            className="font-mono text-xs"
                            placeholder={
                              settingKey === 'agent_native_config'
                                ? agent === 'CODING_AGENT_CODEX'
                                  ? '{"codex": {"config": {"features": {"fast_mode": true}}}}'
                                  : '{"claude_code": {"managed_settings": {"cleanupPeriodDays": 14}}}'
                                : '{"X-Custom-Header": "value"}'
                            }
                          />
                        </div>
                      ))}
                  </div>
                );
              })()}

            {kind === 'add_mcp_server' && (
              <div className="space-y-3">
                <Alert className="border-warning/50 bg-warning/10 py-2">
                  <AlertTriangle className="size-4 text-warning-foreground" />
                  <AlertTitle className="text-xs font-semibold">Before adding an MCP server</AlertTitle>
                  <AlertDescription className="text-[11px]">
                    <ul className="list-disc pl-4 space-y-1">
                      {MCP_ADD_WARNINGS.map((w) => (
                        <li key={w}>{w}</li>
                      ))}
                    </ul>
                  </AlertDescription>
                </Alert>
                {mcpServicesMenu.length > 0 && (
                  <div className="space-y-1.5">
                    <Label htmlFor="quick-mcp-select">Registered MCP services (OBO gateway list)</Label>
                    <Select value={mcpFqn} onValueChange={setMcpFqn}>
                      <SelectTrigger id="quick-mcp-select">
                        <SelectValue placeholder="Choose a registered MCP server" />
                      </SelectTrigger>
                      <SelectContent>
                        {mcpServicesMenu.map((s) => (
                          <SelectItem key={s.name} value={s.name}>
                            {s.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
                {mcpServicesWarning && (
                  <p className="text-[11px] text-amber-700 dark:text-amber-400" role="status">
                    {mcpServicesWarning}
                  </p>
                )}
                <div className="space-y-1.5">
                  <Label htmlFor="quick-mcp-fqn">MCP server FQN (&lt;catalog&gt;.&lt;schema&gt;.&lt;name&gt;)</Label>
                  <Input
                    id="quick-mcp-fqn"
                    value={mcpFqn}
                    onChange={(e) => setMcpFqn(e.target.value)}
                    placeholder="system.ai.genie_one_mcp"
                    className="font-mono text-xs"
                  />
                  {mcpFqn.trim() && (
                    <p className="text-[11px] text-muted-foreground">
                      Codex <code>requirements.toml</code> section:{' '}
                      <code className="font-mono">[mcp_servers.{mcpFqn.trim().replace(/\./g, '-')}.identity]</code>
                    </p>
                  )}
                </div>
              </div>
            )}

            {kind === 'add_model_service' && (
              <div className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="quick-new-service-name">Service name</Label>
                    <Input
                      id="quick-new-service-name"
                      value={serviceName}
                      onChange={(e) => setServiceName(e.target.value)}
                      placeholder="coding_opus"
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="quick-new-model-label">Picker label (optional)</Label>
                    <Input
                      id="quick-new-model-label"
                      value={modelLabel}
                      onChange={(e) => setModelLabel(e.target.value)}
                      placeholder="Opus 5.5"
                      className="text-xs"
                    />
                  </div>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="quick-primary-model">Primary model (system.ai.*)</Label>
                  <Input
                    id="quick-primary-model"
                    value={primaryModel}
                    onChange={(e) => setPrimaryModel(e.target.value)}
                    placeholder="system.ai.claude-opus-5-5"
                    className="font-mono text-xs"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="quick-fallback-model">Fallback model (optional, system.ai.*)</Label>
                  <Input
                    id="quick-fallback-model"
                    value={fallbackModel}
                    onChange={(e) => setFallbackModel(e.target.value)}
                    placeholder="system.ai.claude-sonnet-5-5"
                    className="font-mono text-xs"
                  />
                </div>
                {fallbackModel.trim() !== '' && (
                  <label className="flex items-start gap-2 rounded border border-warning/50 bg-warning/10 p-2 text-[11px]">
                    <input
                      id="quick-ack-fallback"
                      type="checkbox"
                      checked={acknowledgedFallbackCompatibility}
                      onChange={(e) => setAcknowledgedFallbackCompatibility(e.target.checked)}
                      className="mt-0.5"
                    />
                    <span>
                      I acknowledge Rule #204: primary and fallback accept the same client parameters (including
                      adaptive thinking).
                    </span>
                  </label>
                )}
                <div className="space-y-1.5">
                  <Label htmlFor="quick-pilot-principals">
                    Pilot principals (optional, comma or newline separated)
                  </Label>
                  <Textarea
                    id="quick-pilot-principals"
                    rows={2}
                    value={pilotPrincipalsText}
                    onChange={(e) => {
                      const val = e.target.value;
                      setPilotPrincipalsText(val);
                      if (val.trim()) {
                        setAddToClaudeModels(false);
                        setAddToCodexModels(false);
                      }
                    }}
                    placeholder="alice@example.com"
                    className="font-mono text-xs"
                  />
                </div>
                {!pilotPrincipalsText.trim() && addToExtraModelServices && (
                  <Alert variant="destructive" className="py-2">
                    <AlertTriangle className="size-4" />
                    <AlertTitle className="text-xs font-semibold">Org-wide access</AlertTitle>
                    <AlertDescription className="text-[11px]">Every developer gets this model.</AlertDescription>
                  </Alert>
                )}
                <div className="space-y-1.5">
                  <Label htmlFor="quick-model-comment">Comment (optional)</Label>
                  <Input
                    id="quick-model-comment"
                    value={modelComment}
                    onChange={(e) => setModelComment(e.target.value)}
                    placeholder="Opt-in Opus 5.5 service"
                    className="text-xs"
                  />
                </div>
                <div className="flex flex-wrap gap-4 text-xs">
                  <label className="flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={addToExtraModelServices}
                      disabled={pilotPrincipalsText.trim() !== ''}
                      onChange={(e) => setAddToExtraModelServices(e.target.checked)}
                    />
                    <span>Add to extra_model_services</span>
                  </label>
                  <label className="flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={pilotPrincipalsText.trim() !== '' ? false : addToClaudeModels}
                      disabled={pilotPrincipalsText.trim() !== ''}
                      onChange={(e) => setAddToClaudeModels(e.target.checked)}
                    />
                    <span>Add to Claude Code</span>
                  </label>
                  <label className="flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={pilotPrincipalsText.trim() !== '' ? false : addToCodexModels}
                      disabled={pilotPrincipalsText.trim() !== ''}
                      onChange={(e) => setAddToCodexModels(e.target.checked)}
                    />
                    <span>Add to Codex</span>
                  </label>
                </div>
              </div>
            )}

            {kind === 'remove_mcp_server' && (
              <div className="space-y-3">
                <Alert variant="destructive" className="py-2">
                  <ShieldAlert className="size-4" />
                  <AlertTitle className="text-xs font-semibold">MCP kill (high-priority safety control)</AlertTitle>
                  <AlertDescription className="text-[11px]">
                    Removes this MCP server from every developer&apos;s coding agent config. {MCP_KILL_MDM_CAVEAT}
                  </AlertDescription>
                </Alert>
                {context?.mcpServers && context.mcpServers.length > 0 ? (
                  <div className="space-y-1.5">
                    <Label htmlFor="quick-mcp-kill-select">Installed MCP server to kill</Label>
                    <Select value={mcpFqn} onValueChange={setMcpFqn}>
                      <SelectTrigger id="quick-mcp-kill-select">
                        <SelectValue placeholder="Select MCP server" />
                      </SelectTrigger>
                      <SelectContent>
                        {context.mcpServers.map((s) => (
                          <SelectItem key={s} value={s}>
                            {s}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    <Label htmlFor="quick-mcp-kill-fqn">
                      MCP server FQN to kill (&lt;catalog&gt;.&lt;schema&gt;.&lt;name&gt;)
                    </Label>
                    <Input
                      id="quick-mcp-kill-fqn"
                      value={mcpFqn}
                      onChange={(e) => setMcpFqn(e.target.value)}
                      placeholder="system.ai.genie_one_mcp"
                      className="font-mono text-xs"
                    />
                  </div>
                )}
              </div>
            )}

            {kind === 'offer_system_ai_model' && (
              <div className="space-y-3 rounded-lg border-2 border-destructive bg-destructive/10 p-3">
                <Alert variant="destructive" className="py-2">
                  <ShieldAlert className="size-4" />
                  <AlertTitle className="text-xs font-semibold">
                    High-risk safety control: offer a system.ai model directly (default is no)
                  </AlertTitle>
                  <AlertDescription className="text-[11px]">
                    <ul className="list-disc pl-4 space-y-1">
                      {OFFER_SYSTEM_AI_WARNINGS.map((w) => (
                        <li key={w}>{escapeInvisibleChars(w)}</li>
                      ))}
                    </ul>
                  </AlertDescription>
                </Alert>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <Label htmlFor="quick-offer-sysai-agent">Harness</Label>
                    <Select value={agent} onValueChange={setAgent}>
                      <SelectTrigger id="quick-offer-sysai-agent">
                        <SelectValue placeholder="Select harness" />
                      </SelectTrigger>
                      <SelectContent>
                        {(context?.harnessAgents.length
                          ? context.harnessAgents.map((a) => a.agent)
                          : ['CODING_AGENT_CLAUDE_CODE', 'CODING_AGENT_CODEX']
                        ).map((h) => (
                          <SelectItem key={h} value={h}>
                            {formatHarnessDisplayName(h)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="quick-offer-sysai-model">Direct model (system.ai.&lt;model&gt;)</Label>
                    <Input
                      id="quick-offer-sysai-model"
                      value={systemAiModel}
                      onChange={(e) => setSystemAiModel(escapeInvisibleChars(e.target.value))}
                      placeholder="system.ai.claude-sonnet-5-5"
                      className="font-mono text-xs"
                    />
                  </div>
                </div>
                <label className="flex items-start gap-2 rounded-md border border-destructive/50 bg-background/90 px-2.5 py-2 text-xs font-medium cursor-pointer">
                  <Checkbox
                    checked={formRiskAck}
                    onCheckedChange={(checked) => setFormRiskAck(checked === true)}
                    aria-label={OFFER_SYSTEM_AI_ACK_LABEL}
                  />
                  <span>{OFFER_SYSTEM_AI_ACK_LABEL}</span>
                </label>
              </div>
            )}

            {kind === 'set_enabled_skills' && (
              <div className="space-y-1.5">
                <Label htmlFor="quick-enabled-skills">
                  Enabled Unity Catalog skills (one <code>&lt;catalog&gt;.&lt;schema&gt;.&lt;name&gt;-v&lt;N&gt;</code>{' '}
                  per line)
                </Label>
                <Textarea
                  id="quick-enabled-skills"
                  value={enabledSkillsText}
                  onChange={(e) => setEnabledSkillsText(e.target.value)}
                  placeholder="catalog.cap_skills_stable.release-notes-v2"
                  rows={4}
                  className="font-mono text-xs"
                />
                <p className="text-[11px] text-muted-foreground">
                  Schemas allowed: <code>cap_skills_stable</code> or <code>cap_skills_beta</code>. Publishing a skill to
                  Unity Catalog remains a separate terminal step.
                </p>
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

            {error && <Failed title={errorTitle} error={error.message} nextAction={error.nextAction} />}

            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                variant={kind === 'offer_system_ai_model' ? 'destructive' : 'default'}
                disabled={previewLoading || tracingChoiceRequired || (kind === 'offer_system_ai_model' && !formRiskAck)}
                onClick={() => void handlePreview()}
              >
                {previewLoading ? 'Computing diff…' : 'Preview diff'}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
