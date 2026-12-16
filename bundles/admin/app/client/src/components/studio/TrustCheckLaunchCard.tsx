// Inline two-step broker confirmation card for Step 8 Trust Check launches (Layer A & Layer B).

import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox,
  Label,
} from '@databricks/appkit-ui/react';
import { AlertTriangle, Play, ShieldCheck, X } from 'lucide-react';
import { StudioLaunchResult } from './StudioLaunchResult';
import { REPEATABILITY_NOTICE } from '@/lib/trust-check-actions';
import type { TrustCheckLaunchKind, UseTrustCheckLaunchResult } from '@/lib/use-trust-check-launch';
import type { ActionConfirmCardData } from '../../../../shared/action-types';

function launchKindTitle(kind: TrustCheckLaunchKind): string {
  return kind === 'known_answer' ? 'Layer A — Known-Answer Check ($0.00)' : 'Layer B — Single-Window Gate Calibration';
}

function formatBrokerCost(costUsd: number | null): string {
  if (costUsd === null || !Number.isFinite(costUsd)) return 'unknown';
  return `$${costUsd.toFixed(2)}`;
}

export interface TrustCheckLaunchCardProps {
  launch: UseTrustCheckLaunchResult;
  guided?: boolean;
  busy?: boolean;
}

export function TrustCheckLaunchCard({ launch, guided = false, busy = false }: TrustCheckLaunchCardProps) {
  const { state, setAckUnknownCost, confirmPending, dismiss } = launch;

  if (state.kind === 'idle') return null;
  if (state.kind === 'submitted') return <p role="status">Check submitted. Waiting for the workspace run ID…</p>;

  const title = guided
    ? state.launchKind === 'calibration'
      ? 'Calibration'
      : 'Grader check'
    : launchKindTitle(state.launchKind);

  if (state.kind === 'preparing') {
    return (
      <Card data-testid="trust-check-preparing">
        <CardHeader className="pb-2">
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="text-sm">{title}</CardTitle>
            <Button type="button" variant="ghost" size="sm" onClick={dismiss} data-testid="trust-check-cancel-btn">
              <X className="mr-1 size-3.5" aria-hidden="true" />
              Cancel
            </Button>
          </div>
          <CardDescription>
            {guided
              ? 'Preparing your cost estimate and launch details…'
              : 'Preparing signed study-bound broker confirmation card (no Databricks Job has started yet)…'}
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  if (state.kind === 'error') {
    const isPlanDrift = state.code === 'STUDY_PLAN_DRIFT';
    return (
      <Alert variant="destructive" data-testid="trust-check-launch-error">
        <AlertTriangle className="size-4" aria-hidden="true" />
        <AlertTitle className="flex items-center justify-between gap-2">
          <span>
            {title} — {isPlanDrift ? 'Study plan drift detected' : 'Launch refused'}
          </span>
          <Button type="button" variant="ghost" size="sm" onClick={dismiss} data-testid="trust-check-dismiss-btn">
            Dismiss
          </Button>
        </AlertTitle>
        <AlertDescription className="space-y-1 text-xs">
          <div>{state.error}</div>
          {state.nextAction && <div className="text-muted-foreground">{state.nextAction}</div>}
        </AlertDescription>
      </Alert>
    );
  }

  if (state.kind === 'confirmed') {
    return (
      <StudioLaunchResult
        result={state.result}
        prefix="trust-check"
        title={title}
        dismiss={dismiss}
        dismissLabel={guided && state.launchKind === 'calibration' ? 'Stop following this run' : 'Dismiss'}
      />
    );
  }

  const { prepared, ackUnknownCost } = state;
  const { card } = prepared;
  const controlFile = card.arms.find((arm) => arm.name === 'known-bad')?.instructions_file;
  const isConfirming = state.kind === 'confirming';
  const confirmDisabled = busy || isConfirming || (card.requires_unknown_cost_ack && !ackUnknownCost);

  return (
    <Card data-testid="trust-check-confirm-card">
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-0.5">
            <CardTitle className="flex items-center gap-2 text-sm">
              <ShieldCheck className="size-4" aria-hidden="true" />
              <span>Confirm {title}</span>
            </CardTitle>
            <CardDescription className="text-xs">
              {guided
                ? state.launchKind === 'calibration'
                  ? 'Run calibration only. This won’t launch the measurement.'
                  : 'Test the grader against known answers. This won’t start calibration.'
                : 'Review the study-bound broker parameters below. No Databricks Job starts until you click Confirm & Launch.'}
            </CardDescription>
          </div>
          {!guided && (
            <Badge variant="outline" className="font-mono text-xs">
              {card.action_name}
            </Badge>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-3 text-xs">
        {state.launchKind === 'calibration' && (
          <div className="[overflow-wrap:anywhere]" data-testid="calibration-review-notice">
            <p>The current setup and its identical copy (aa-null) run without study candidates.</p>
            {controlFile ? (
              <p>
                Only known-bad gets the planning-only instructions in <code>{controlFile}</code>. Check whether it
                skipped implementation before drawing conclusions about sensitivity.
              </p>
            ) : (
              <p>{REPEATABILITY_NOTICE}</p>
            )}
          </div>
        )}
        <StudyLaunchPlan card={card} guided={guided} />

        {card.requires_unknown_cost_ack && (
          <div className="flex items-start gap-2 rounded-md border border-border bg-muted/40 p-2.5">
            <Checkbox
              id="trust-check-ack-unknown-cost"
              data-testid="trust-check-ack-unknown-cost"
              checked={ackUnknownCost}
              disabled={isConfirming}
              onCheckedChange={(checked) => setAckUnknownCost(checked === true)}
            />
            <Label htmlFor="trust-check-ack-unknown-cost" className="cursor-pointer text-xs leading-snug">
              {card.unknown_cost_warning ??
                'Estimated cost is unknown. I acknowledge this launch counts against the per-launch maximum cap.'}
            </Label>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={dismiss}
            disabled={isConfirming}
            data-testid="trust-check-cancel-btn"
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => void confirmPending()}
            disabled={confirmDisabled}
            data-testid="trust-check-confirm-btn"
          >
            <Play className="mr-1.5 size-3.5" aria-hidden="true" />
            {isConfirming ? 'Launching…' : 'Confirm & Launch'}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

// Keep the signed plan and cost disclosures consistent across both explicit confirmations.
export function StudyLaunchPlan({
  card,
  guided,
  measurement = false,
}: {
  card: ActionConfirmCardData;
  guided: boolean;
  measurement?: boolean;
}) {
  const costs = (
    <>
      <div>
        <dt className="text-muted-foreground">Estimated Cost</dt>
        <dd className="font-mono" data-testid={measurement ? 'step9-estimated-cost' : 'trust-check-estimated-cost'}>
          {formatBrokerCost(card.estimated_cost_usd)}
        </dd>
      </div>
      <div>
        <dt className="text-muted-foreground">24h Spend / Cap</dt>
        <dd className="font-mono">
          ${card.daily_spent_usd.toFixed(2)} / ${card.daily_cap_usd.toFixed(2)} (max ${card.max_launch_usd.toFixed(2)}
          /launch)
        </dd>
      </div>
    </>
  );
  const plan = (
    <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      <div>
        <dt className="text-muted-foreground">Target Resource</dt>
        <dd className="font-mono">{card.target_resource}</dd>
      </div>
      <div>
        <dt className="text-muted-foreground">Locked Suite</dt>
        <dd className="font-mono">{card.suite}</dd>
      </div>
      {!guided && costs}
      {!measurement && card.arms.length > 0 && (
        <div className="sm:col-span-2">
          <dt className="text-muted-foreground">Calibration Arms (zero study candidate arms)</dt>
          <dd className="font-mono">
            {card.arms.map((a) => a.name).join(', ')} &middot; attempts: {card.attempts} &middot; concurrency:{' '}
            {card.n_concurrent}
          </dd>
        </div>
      )}
      {card.study_binding && (
        <div className="sm:col-span-2" data-testid={measurement ? 'step9-study-binding' : 'trust-check-study-binding'}>
          <dt className="text-muted-foreground">Study Provenance Binding</dt>
          <dd className="font-mono">
            study: {card.study_binding.study_id} rev {card.study_binding.study_revision} &middot; kind:{' '}
            {card.study_binding.study_run_kind} &middot; value_card: {card.study_binding.value_card_digest.slice(0, 12)}{' '}
            &middot; study_lock: {card.study_binding.study_lock_digest.slice(0, 12)}
          </dd>
        </div>
      )}
    </dl>
  );
  return (
    <>
      {guided ? (
        <>
          <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">{costs}</dl>
          <p>{card.spend_counting_note}</p>
          {card.trial_only_model_notes?.map((note) => (
            <p key={note}>{note}</p>
          ))}
          {card.has_invisible_unicode && (
            <p className="text-destructive">
              The plan contains invisible characters. Review the parameters before launching.
            </p>
          )}
          <details className="space-y-2 [overflow-wrap:anywhere]">
            <summary className="cursor-pointer">Launch details and study lock</summary>
            {plan}
            <p className="font-mono">
              {card.action_name} · {card.params_summary}
            </p>
          </details>
        </>
      ) : (
        <>
          {plan}
          <p>{card.spend_counting_note}</p>
        </>
      )}
      <p className="text-muted-foreground">{card.cost_basis_note}</p>
      <p className="text-muted-foreground">{card.audit_notice}</p>
    </>
  );
}
