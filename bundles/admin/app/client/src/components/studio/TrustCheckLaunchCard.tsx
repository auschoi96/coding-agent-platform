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
import { AlertTriangle, CheckCircle2, Play, ShieldCheck, X } from 'lucide-react';
import type { TrustCheckLaunchKind, UseTrustCheckLaunchResult } from '@/lib/use-trust-check-launch';

function launchKindTitle(kind: TrustCheckLaunchKind): string {
  return kind === 'known_answer' ? 'Layer A — Known-Answer Check ($0.00)' : 'Layer B — Single-Window Gate Calibration';
}

function formatBrokerCost(costUsd: number | null): string {
  if (costUsd === null || !Number.isFinite(costUsd)) return 'unknown';
  return `$${costUsd.toFixed(2)}`;
}

function safeHttpsUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export interface TrustCheckLaunchCardProps {
  launch: UseTrustCheckLaunchResult;
}

export function TrustCheckLaunchCard({ launch }: TrustCheckLaunchCardProps) {
  const { state, setAckUnknownCost, confirmPending, dismiss } = launch;

  if (state.kind === 'idle') return null;

  if (state.kind === 'preparing') {
    return (
      <Card data-testid="trust-check-preparing">
        <CardHeader className="pb-2">
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="text-sm">{launchKindTitle(state.launchKind)}</CardTitle>
            <Button type="button" variant="ghost" size="sm" onClick={dismiss} data-testid="trust-check-cancel-btn">
              <X className="mr-1 size-3.5" aria-hidden="true" />
              Cancel
            </Button>
          </div>
          <CardDescription>
            Preparing signed study-bound broker confirmation card (no Databricks Job has started yet)…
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
            {launchKindTitle(state.launchKind)} — {isPlanDrift ? 'Study plan drift detected' : 'Launch refused'}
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
    const safeUrl = safeHttpsUrl(state.result.result_ref);
    return (
      <Alert data-testid="trust-check-confirmed">
        <CheckCircle2 className="size-4 text-primary" aria-hidden="true" />
        <AlertTitle className="flex items-center justify-between gap-2">
          <span>{launchKindTitle(state.launchKind)} launched</span>
          <Button type="button" variant="ghost" size="sm" onClick={dismiss} data-testid="trust-check-dismiss-btn">
            Dismiss
          </Button>
        </AlertTitle>
        <AlertDescription className="space-y-1 text-xs">
          <div className="font-mono">
            run_id: {state.result.run_id} &middot; action_id: {state.result.action_id} &middot; job:{' '}
            {state.result.job_key}
          </div>
          {safeUrl && (
            <div>
              <a href={safeUrl} target="_blank" rel="noopener noreferrer" className="underline">
                Open Databricks Job run
              </a>
            </div>
          )}
          {state.result.audit_warning && <div className="text-destructive">{state.result.audit_warning}</div>}
        </AlertDescription>
      </Alert>
    );
  }

  const { prepared, ackUnknownCost } = state;
  const { card } = prepared;
  const isConfirming = state.kind === 'confirming';
  const confirmDisabled = isConfirming || (card.requires_unknown_cost_ack && !ackUnknownCost);

  return (
    <Card data-testid="trust-check-confirm-card">
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-0.5">
            <CardTitle className="flex items-center gap-2 text-sm">
              <ShieldCheck className="size-4" aria-hidden="true" />
              <span>Confirm {launchKindTitle(state.launchKind)}</span>
            </CardTitle>
            <CardDescription className="text-xs">
              Review the study-bound broker parameters below. No Databricks Job starts until you click Confirm &amp;
              Launch.
            </CardDescription>
          </div>
          <Badge variant="outline" className="font-mono text-xs">
            {card.action_name}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-3 text-xs">
        <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div>
            <dt className="text-muted-foreground">Target Resource</dt>
            <dd className="font-mono">{card.target_resource}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Locked Suite</dt>
            <dd className="font-mono">{card.suite}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Estimated Cost</dt>
            <dd className="font-mono" data-testid="trust-check-estimated-cost">
              {formatBrokerCost(card.estimated_cost_usd)}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">24h Spend / Cap</dt>
            <dd className="font-mono">
              ${card.daily_spent_usd.toFixed(2)} / ${card.daily_cap_usd.toFixed(2)} (max $
              {card.max_launch_usd.toFixed(2)}
              /launch)
            </dd>
          </div>
          {card.arms.length > 0 && (
            <div className="sm:col-span-2">
              <dt className="text-muted-foreground">Calibration Arms (zero study candidate arms)</dt>
              <dd className="font-mono">
                {card.arms.map((a) => a.name).join(', ')} &middot; attempts: {card.attempts} &middot; concurrency:{' '}
                {card.n_concurrent}
              </dd>
            </div>
          )}
          {card.study_binding && (
            <div className="sm:col-span-2" data-testid="trust-check-study-binding">
              <dt className="text-muted-foreground">Study Provenance Binding</dt>
              <dd className="font-mono">
                study: {card.study_binding.study_id} rev {card.study_binding.study_revision} &middot; kind:{' '}
                {card.study_binding.study_run_kind} &middot; value_card:{' '}
                {card.study_binding.value_card_digest.slice(0, 12)} &middot; study_lock:{' '}
                {card.study_binding.study_lock_digest.slice(0, 12)}
              </dd>
            </div>
          )}
        </dl>

        <p className="text-muted-foreground">{card.cost_basis_note}</p>
        <p className="text-muted-foreground">{card.audit_notice}</p>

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
