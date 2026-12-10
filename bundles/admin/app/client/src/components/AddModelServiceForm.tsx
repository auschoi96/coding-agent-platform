import { useCallback, useMemo, useRef, useState } from 'react';
import { Alert, AlertDescription, AlertTitle, Badge, Button } from '@databricks/appkit-ui/react';
import { AlertTriangle, CheckCircle2, Loader2, PlusCircle, ShieldCheck } from 'lucide-react';
import { Failed, Panel } from '@/components/ui';
import {
  DEFAULT_MODEL_RATE_LIMITS_NOTE,
  RULE_204_FALLBACK_WARNING,
  buildAddModelServiceQuickPreviewPayload,
  formatFallbackCompatibilityAckLabel,
  validateNewModelServiceInput,
} from '@/lib/quick-edit-payloads';
import type { PendingDraftProposal } from '../../../shared/assistant-types';
import {
  EVAL_BASELINE_LISTED_NOTICE,
  sortFoundationModelOptions,
  stripDatabricksModelPrefix,
  type FoundationModelOption,
  type FoundationModelsSource,
} from '../../../shared/parts-types';

function makeDefaultChangeId(serviceName: string): string {
  const clean =
    serviceName
      .trim()
      .replace(/[^a-z0-9_-]+/gi, '-')
      .slice(0, 32) || 'new-service';
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}`;
  return `chg-add-${clean}-${stamp}`.slice(0, 64);
}

interface ResolutionState {
  status: 'resolving' | 'resolved' | 'error';
  destinationModel?: string;
  error?: string;
}

interface SuggestedModelFix {
  field: 'primary' | 'fallback';
  service: string;
  destinationModel: string;
}

// Austin 2026-12-07: default unticked so new candidate models start eval-only (one-line switch).
export const DEFAULT_ADD_TO_CLAUDE_MODELS = false;

export interface AddModelServiceFormProps {
  existingServiceNames: readonly string[];
  foundationModels: readonly FoundationModelOption[];
  foundationModelsSource?: FoundationModelsSource;
  foundationModelsFallbackReason: string | null;
  onSignedProposal: (proposal: PendingDraftProposal) => void;
  /** When true, renders the form directly inside a parent Dialog without the outer explainer Panel. */
  embedded?: boolean;
  onCancel?: () => void;
}

export function AddModelServiceForm({
  existingServiceNames,
  foundationModels,
  foundationModelsSource,
  foundationModelsFallbackReason,
  onSignedProposal,
  embedded = false,
  onCancel,
}: AddModelServiceFormProps) {
  const normalizedModels = useMemo(() => {
    const cleaned: FoundationModelOption[] = foundationModels.map((m) => {
      const rawShort = m.shortName || m.fqn.replace(/^system\.ai\./, '');
      const cleanShort = stripDatabricksModelPrefix(rawShort);
      const cleanFqn = `system.ai.${cleanShort}`;
      return {
        ...m,
        shortName: cleanShort,
        fqn: cleanFqn,
      };
    });
    return sortFoundationModelOptions(cleaned);
  }, [foundationModels]);

  const modelOptionByFqn = useMemo(() => {
    const map = new Map<string, FoundationModelOption>();
    for (const m of normalizedModels) {
      map.set(m.fqn, m);
    }
    return map;
  }, [normalizedModels]);

  const [expanded, setExpanded] = useState(embedded);
  const [serviceName, setServiceName] = useState('');
  const [useTypedFqn, setUseTypedFqn] = useState(false);
  const [primaryModel, setPrimaryModel] = useState('');
  const [fallbackModel, setFallbackModel] = useState('');
  const [acknowledgedFallbackCompatibility, setAcknowledgedFallbackCompatibility] = useState(false);
  const [modelLabel, setModelLabel] = useState('');
  const [comment, setComment] = useState('');
  const [addToExtraModelServices, setAddToExtraModelServices] = useState(true);
  const [addToClaudeModels, setAddToClaudeModels] = useState(DEFAULT_ADD_TO_CLAUDE_MODELS);
  const [addToCodexModels, setAddToCodexModels] = useState(false);
  const [changeId, setChangeId] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{
    message: string;
    nextAction: string | null;
    suggestedModel?: SuggestedModelFix;
  } | null>(null);
  const [resolutionByService, setResolutionByService] = useState<Record<string, ResolutionState>>({});
  const inFlightSeqRef = useRef<Record<string, number>>({});

  const existingSet = useMemo(() => new Set(existingServiceNames), [existingServiceNames]);
  const showManualInputs = useTypedFqn || normalizedModels.length === 0;

  const resolveServiceDestination = useCallback(
    async (serviceFqn: string) => {
      const trimmed = serviceFqn.trim();
      if (!trimmed) return;
      const option = modelOptionByFqn.get(trimmed);
      if (option?.destinationModel && option.destinationModel.trim()) {
        setResolutionByService((prev) => ({
          ...prev,
          [trimmed]: { status: 'resolved', destinationModel: option.destinationModel!.trim() },
        }));
        return;
      }

      const seq = (inFlightSeqRef.current[trimmed] ?? 0) + 1;
      inFlightSeqRef.current[trimmed] = seq;
      setResolutionByService((prev) => ({
        ...prev,
        [trimmed]: { status: 'resolving' },
      }));

      try {
        const res = await fetch(`/api/cc/parts/resolve-model?service=${encodeURIComponent(trimmed)}`);
        const raw: unknown = await res.json().catch(() => null);
        if (inFlightSeqRef.current[trimmed] !== seq) return;
        const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
        if (
          res.ok &&
          rec?.resolved === true &&
          typeof rec.destinationModel === 'string' &&
          rec.destinationModel.trim().length > 0
        ) {
          setResolutionByService((prev) => ({
            ...prev,
            [trimmed]: { status: 'resolved', destinationModel: (rec.destinationModel as string).trim() },
          }));
        } else {
          const msg =
            typeof rec?.error === 'string' && rec.error.trim()
              ? rec.error.trim()
              : `Could not resolve a pay-per-token destination model for ${trimmed} (HTTP ${res.status}).`;
          setResolutionByService((prev) => ({
            ...prev,
            [trimmed]: { status: 'error', error: msg },
          }));
        }
      } catch (e) {
        if (inFlightSeqRef.current[trimmed] !== seq) return;
        setResolutionByService((prev) => ({
          ...prev,
          [trimmed]: {
            status: 'error',
            error: `Could not resolve destination for ${trimmed}: ${e instanceof Error ? e.message : String(e)}`,
          },
        }));
      }
    },
    [modelOptionByFqn]
  );

  const primaryResolution = useMemo<ResolutionState | null>(() => {
    const trimmed = primaryModel.trim();
    if (showManualInputs || !trimmed) return null;
    const option = modelOptionByFqn.get(trimmed);
    if (option?.destinationModel && option.destinationModel.trim()) {
      return { status: 'resolved', destinationModel: option.destinationModel.trim() };
    }
    return resolutionByService[trimmed] ?? null;
  }, [showManualInputs, primaryModel, modelOptionByFqn, resolutionByService]);

  const fallbackResolution = useMemo<ResolutionState | null>(() => {
    const trimmed = fallbackModel.trim();
    if (showManualInputs || !trimmed) return null;
    const option = modelOptionByFqn.get(trimmed);
    if (option?.destinationModel && option.destinationModel.trim()) {
      return { status: 'resolved', destinationModel: option.destinationModel.trim() };
    }
    return resolutionByService[trimmed] ?? null;
  }, [showManualInputs, fallbackModel, modelOptionByFqn, resolutionByService]);

  const hasFallback = fallbackModel.trim().length > 0;
  const effectivePrimaryModel = showManualInputs
    ? primaryModel.trim()
    : primaryResolution?.status === 'resolved'
      ? (primaryResolution.destinationModel ?? '')
      : primaryModel.trim();
  const effectiveFallbackModel = showManualInputs
    ? fallbackModel.trim()
    : hasFallback && fallbackResolution?.status === 'resolved'
      ? (fallbackResolution.destinationModel ?? '')
      : fallbackModel.trim();

  const validation = useMemo(
    () =>
      validateNewModelServiceInput(
        {
          serviceName,
          primaryModel: effectivePrimaryModel,
          fallbackModel: effectiveFallbackModel || undefined,
          comment: comment || undefined,
          modelLabel: modelLabel || undefined,
          addToExtraModelServices,
          addToClaudeModels,
          addToCodexModels,
        },
        existingSet
      ),
    [
      serviceName,
      effectivePrimaryModel,
      effectiveFallbackModel,
      comment,
      modelLabel,
      addToExtraModelServices,
      addToClaudeModels,
      addToCodexModels,
      existingSet,
    ]
  );

  const isResolvingModel =
    !showManualInputs &&
    (primaryResolution?.status === 'resolving' || (hasFallback && fallbackResolution?.status === 'resolving'));
  const hasResolutionError =
    !showManualInputs &&
    (primaryResolution?.status === 'error' || (hasFallback && fallbackResolution?.status === 'error'));
  const missingResolvedDestination =
    !showManualInputs &&
    (primaryResolution?.status !== 'resolved' || (hasFallback && fallbackResolution?.status !== 'resolved'));

  const resolvedChangeId = changeId.trim() || makeDefaultChangeId(serviceName);
  const fallbackAckLabel = formatFallbackCompatibilityAckLabel(fallbackModel, primaryModel);

  const handleSelectPrimary = (value: string) => {
    setPrimaryModel(value);
    setAcknowledgedFallbackCompatibility(false);
    setError(null);
    if (value.trim()) {
      void resolveServiceDestination(value);
    }
  };

  const handleSelectFallback = (value: string) => {
    setFallbackModel(value);
    setAcknowledgedFallbackCompatibility(false);
    setError(null);
    if (value.trim()) {
      void resolveServiceDestination(value);
    }
  };

  const handlePreview = async () => {
    setError(null);
    if (!showManualInputs && (isResolvingModel || hasResolutionError || missingResolvedDestination)) {
      const msg =
        primaryResolution?.error ??
        fallbackResolution?.error ??
        'Destination model must be resolved before previewing.';
      setError({ message: msg, nextAction: null });
      return;
    }
    if (!validation.ok) {
      setError({ message: validation.error, nextAction: null });
      return;
    }
    if (hasFallback && acknowledgedFallbackCompatibility !== true) {
      setError({ message: fallbackAckLabel, nextAction: null });
      return;
    }
    setBusy(true);
    try {
      const payload = buildAddModelServiceQuickPreviewPayload({
        changeId: resolvedChangeId,
        note,
        input: {
          serviceName,
          primaryModel: effectivePrimaryModel,
          fallbackModel: effectiveFallbackModel || undefined,
          ...(hasFallback ? { acknowledgedFallbackCompatibility: acknowledgedFallbackCompatibility === true } : {}),
          comment: comment || undefined,
          modelLabel: modelLabel || undefined,
          addToExtraModelServices,
          addToClaudeModels,
          addToCodexModels,
        },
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
        const rawSug =
          rec?.suggestedModel && typeof rec.suggestedModel === 'object'
            ? (rec.suggestedModel as Record<string, unknown>)
            : null;
        const suggestedModel: SuggestedModelFix | undefined =
          rawSug &&
          (rawSug.field === 'primary' || rawSug.field === 'fallback') &&
          typeof rawSug.service === 'string' &&
          typeof rawSug.destinationModel === 'string'
            ? {
                field: rawSug.field,
                service: rawSug.service,
                destinationModel: rawSug.destinationModel,
              }
            : undefined;
        setError({
          message: typeof rec?.error === 'string' ? rec.error : `HTTP ${res.status}`,
          nextAction: typeof rec?.nextAction === 'string' ? rec.nextAction : null,
          suggestedModel,
        });
        return;
      }
      onSignedProposal(raw as PendingDraftProposal);
    } catch (e) {
      setError({ message: e instanceof Error ? e.message : String(e), nextAction: null });
    } finally {
      setBusy(false);
    }
  };

  const applySuggestedModel = (fix: SuggestedModelFix) => {
    if (fix.field === 'primary') {
      setPrimaryModel(fix.destinationModel);
    } else {
      setFallbackModel(fix.destinationModel);
    }
    setAcknowledgedFallbackCompatibility(false);
    setError(null);
  };

  const fallbackAlertTitle =
    normalizedModels.length === 0
      ? 'Typed FQN mode active'
      : foundationModelsSource === 'registered_models'
        ? 'Using Unity Catalog registered-models fallback list'
        : 'System.ai model list fallback active';

  const formBody = (
    <div className="space-y-4 text-xs" data-testid="add-model-service-form">
      {foundationModelsFallbackReason && (
        <Alert data-testid="foundation-models-fallback-alert">
          <AlertTitle className="text-xs font-semibold">{fallbackAlertTitle}</AlertTitle>
          <AlertDescription className="text-xs">{foundationModelsFallbackReason}</AlertDescription>
        </Alert>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <label className="space-y-1">
          <span className="font-medium text-foreground">Service name (short snake_case)</span>
          <input
            type="text"
            aria-label="New model service name"
            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
            value={serviceName}
            onChange={(e) => setServiceName(e.target.value)}
            placeholder="coding_sonnet_next"
          />
          <span className="block text-[11px] text-muted-foreground">
            2–63 lowercase letters, digits, or underscores; cannot reuse base services or <code>cap_assistant</code>.
          </span>
        </label>

        <label className="space-y-1">
          <span className="font-medium text-foreground">Display label in kit.yaml (optional)</span>
          <input
            type="text"
            aria-label="Model display label"
            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
            value={modelLabel}
            onChange={(e) => setModelLabel(e.target.value)}
            placeholder="Claude Sonnet Next (candidate)"
          />
        </label>
      </div>

      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-foreground">Backing system.ai models</span>
        {normalizedModels.length > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-[11px]"
            onClick={() => {
              setUseTypedFqn((prev) => !prev);
              setError(null);
            }}
          >
            {showManualInputs ? 'Choose from live system.ai list' : 'Type a model FQN instead'}
          </Button>
        )}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <label className="space-y-1">
          <span className="font-medium text-foreground">Primary model</span>
          {showManualInputs ? (
            <input
              type="text"
              aria-label="Primary model FQN"
              className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
              value={primaryModel}
              onChange={(e) => {
                setPrimaryModel(e.target.value);
                setAcknowledgedFallbackCompatibility(false);
                setError(null);
              }}
              placeholder="system.ai.claude-sonnet-5-5"
            />
          ) : (
            <select
              aria-label="Primary model picker"
              className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
              value={primaryModel}
              onChange={(e) => handleSelectPrimary(e.target.value)}
            >
              <option value="">Select primary system.ai model…</option>
              {normalizedModels.map((m) => (
                <option key={m.fqn} value={m.fqn}>
                  {m.fqn}
                </option>
              ))}
            </select>
          )}
          {!showManualInputs && primaryResolution?.status === 'resolving' && (
            <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
              <Loader2 className="size-3 motion-safe:animate-spin" />
              Resolving backing destination for <code>{primaryModel}</code>…
            </span>
          )}
          {!showManualInputs && primaryResolution?.status === 'resolved' && (
            <span className="flex items-center gap-1 text-[11px] text-success">
              <CheckCircle2 className="size-3" />
              Destination verified
            </span>
          )}
          {!showManualInputs && primaryResolution?.status === 'error' && (
            <span className="block text-[11px] text-destructive" role="alert">
              {primaryResolution.error}
            </span>
          )}
        </label>

        <label className="space-y-1">
          <span className="font-medium text-foreground">Fallback model (optional)</span>
          {showManualInputs ? (
            <input
              type="text"
              aria-label="Fallback model FQN"
              className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
              value={fallbackModel}
              onChange={(e) => {
                setFallbackModel(e.target.value);
                setAcknowledgedFallbackCompatibility(false);
                setError(null);
              }}
              placeholder="system.ai.claude-sonnet-5 (optional)"
            />
          ) : (
            <select
              aria-label="Fallback model picker"
              className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
              value={fallbackModel}
              onChange={(e) => handleSelectFallback(e.target.value)}
            >
              <option value="">No fallback</option>
              {normalizedModels.map((m) => (
                <option key={m.fqn} value={m.fqn}>
                  {m.fqn}
                </option>
              ))}
            </select>
          )}
          {!showManualInputs && fallbackResolution?.status === 'resolving' && (
            <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
              <Loader2 className="size-3 motion-safe:animate-spin" />
              Resolving backing destination for <code>{fallbackModel}</code>…
            </span>
          )}
          {!showManualInputs && fallbackResolution?.status === 'resolved' && (
            <span className="flex items-center gap-1 text-[11px] text-success">
              <CheckCircle2 className="size-3" />
              Destination verified
            </span>
          )}
          {!showManualInputs && fallbackResolution?.status === 'error' && (
            <span className="block text-[11px] text-destructive" role="alert">
              {fallbackResolution.error}
            </span>
          )}
        </label>
      </div>

      <Alert className="border-warning/50 bg-warning/10 py-2">
        <AlertTriangle className="size-4 text-warning-foreground" />
        <AlertTitle className="text-xs font-semibold">Fallback parameter compatibility</AlertTitle>
        <AlertDescription className="space-y-2 text-[11px]">
          <div>{RULE_204_FALLBACK_WARNING}</div>
          {hasFallback && (
            <label className="flex items-start gap-2 pt-1 font-medium text-foreground cursor-pointer">
              <input
                type="checkbox"
                aria-label="Fallback compatibility acknowledgement"
                data-testid="fallback-compatibility-ack"
                checked={acknowledgedFallbackCompatibility === true}
                onChange={(e) => setAcknowledgedFallbackCompatibility(e.target.checked === true)}
              />
              <span>{fallbackAckLabel}</span>
            </label>
          )}
        </AlertDescription>
      </Alert>

      <div className="rounded-md border border-border/70 bg-muted/25 px-3 py-2 text-[11px] text-muted-foreground flex items-start gap-2">
        <ShieldCheck className="size-4 shrink-0 text-primary mt-0.5" />
        <span>{DEFAULT_MODEL_RATE_LIMITS_NOTE}</span>
      </div>

      <div className="space-y-2 rounded-md border border-border/70 bg-background p-3">
        <div className="font-medium text-foreground">Access &amp; harness model picker registration</div>
        <label className="flex items-center gap-2 cursor-pointer">
          <input
            type="checkbox"
            checked={addToExtraModelServices}
            onChange={(e) => setAddToExtraModelServices(e.target.checked)}
          />
          <span>
            Add to <code>terraform.extra_model_services</code> in <code>kit.yaml</code> (grants EXECUTE to{' '}
            <code>model_service_users</code>, probe, and trial identities)
          </span>
        </label>
        <label className="flex items-start gap-2 cursor-pointer">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={addToClaudeModels}
            onChange={(e) => setAddToClaudeModels(e.target.checked)}
          />
          <span className="space-y-0.5">
            <span className="block">
              Add to Claude Code <code>model_services</code> in <code>coding-agent-config.json</code>
            </span>
            <span className="block text-[11px] text-muted-foreground">
              Leave unticked to measure it in evals without adding it to developers&apos; model picker. Anyone in{' '}
              <code>model_service_users</code> can still call it by its full name.
            </span>
          </span>
        </label>
        <label className="flex items-center gap-2 cursor-pointer">
          <input type="checkbox" checked={addToCodexModels} onChange={(e) => setAddToCodexModels(e.target.checked)} />
          <span>
            Also add to Codex <code>model_services</code> in <code>coding-agent-config.json</code> (optional)
          </span>
        </label>
        {!addToClaudeModels && !addToCodexModels && (
          <div
            data-testid="eval-only-picker-note"
            className="rounded border border-border/70 bg-muted/30 px-2.5 py-1.5 text-[11px] text-muted-foreground space-y-1"
          >
            <div>
              <span className="font-medium text-foreground">eval-only: not in developers&apos; model picker</span> —
              select a harness checkbox above if you want to offer it to developers now.
            </div>
            <div>{EVAL_BASELINE_LISTED_NOTICE}</div>
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <label className="space-y-1">
          <span className="font-medium text-foreground">Change ID</span>
          <input
            type="text"
            aria-label="Add service Change ID"
            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
            value={changeId}
            onChange={(e) => setChangeId(e.target.value)}
            placeholder={resolvedChangeId}
          />
        </label>
        <label className="space-y-1">
          <span className="font-medium text-foreground">Service comment (optional)</span>
          <input
            type="text"
            aria-label="Service comment"
            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            placeholder="Candidate model service for evaluation"
          />
        </label>
        <label className="space-y-1">
          <span className="font-medium text-foreground">Audit note (optional)</span>
          <input
            type="text"
            aria-label="Add service audit note"
            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Why this model service is being added"
          />
        </label>
      </div>

      {!validation.ok && serviceName.trim() !== '' && (
        <div className="text-xs text-destructive" role="alert">
          {validation.error}
        </div>
      )}

      {error && (
        <div className="space-y-2">
          <Failed error={error.message} nextAction={error.nextAction} />
          {error.suggestedModel && (
            <div className="flex items-center justify-end">
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="apply-suggested-model-btn"
                onClick={() => applySuggestedModel(error.suggestedModel!)}
              >
                Use <code>{error.suggestedModel.destinationModel}</code>
              </Button>
            </div>
          )}
        </div>
      )}

      <div className="flex items-center justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            if (embedded && onCancel) onCancel();
            else setExpanded(false);
          }}
        >
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={
            busy ||
            !validation.ok ||
            isResolvingModel ||
            hasResolutionError ||
            missingResolvedDestination ||
            (hasFallback && acknowledgedFallbackCompatibility !== true)
          }
          onClick={() => void handlePreview()}
        >
          {busy ? 'Preparing signed preview…' : 'Preview & open confirm card'}
        </Button>
      </div>
    </div>
  );

  if (embedded) return formBody;

  return (
    <Panel
      title="Add model service"
      description="Create a new governed Unity Gateway model service on a pay-per-token system.ai foundation model ($0 assistant tokens — drafts directly via cap-draft-change)."
      source="Zero-token typed quick path → signed confirm card → cap-draft-change"
      icon={<PlusCircle />}
      iconTone="primary"
      action={
        <div className="flex items-center gap-2">
          <Badge variant="outline" className="text-xs">
            $0 assistant tokens
          </Badge>
          <Button
            type="button"
            size="sm"
            variant={expanded ? 'outline' : 'default'}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? 'Hide form' : 'Add model service'}
          </Button>
        </div>
      }
    >
      {!expanded ? (
        <div className="text-xs text-muted-foreground">
          Add a candidate service (such as <code>coding_sonnet_next</code>) backed by any pay-per-token{' '}
          <code>system.ai.*</code> model, preview the exact overlay and config diff, and measure it on your benchmark
          suite before making it default.
        </div>
      ) : (
        formBody
      )}
    </Panel>
  );
}
