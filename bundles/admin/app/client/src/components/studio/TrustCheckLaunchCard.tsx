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
import { studioText } from '@/lib/studio-language';
import { escapeInvisibleChars } from '@/lib/format';
import type { StudyArmsPlan, StudySpecRevision } from '../../../../shared/study-types';
import { CONTROLLED_QUERY_NOTICE, RESTRICTED_SANDBOX_NOTICE } from '../../../../shared/studio-readers';
import { DataComparisonReview, READER_CALIBRATION_NOTICE } from './Step7ComponentsReview';
import {
  ControlledQueryNotice,
  ReaderVerification,
  SyntheticNamesNotice,
  type ReaderVerificationResult,
} from './ReaderAccess';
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
  study?: StudySpecRevision;
  busy?: boolean;
}

export function TrustCheckLaunchCard(props: TrustCheckLaunchCardProps) {
  const {
    study,
    launch: { state },
  } = props;
  if (
    study?.claims_matrix?.measurement_mode === 'pilot' &&
    study.arms_plan?.arms[0]?.reader_pair &&
    (state.kind === 'reviewing' || state.kind === 'confirming')
  ) {
    return (
      <ReaderVerification study={study} checking>
        {(reader) => <LaunchCard {...props} reader={reader} />}
      </ReaderVerification>
    );
  }
  return <LaunchCard {...props} />;
}

function LaunchCard({
  launch,
  study,
  guided = false,
  busy = false,
  reader,
}: TrustCheckLaunchCardProps & { reader?: ReaderVerificationResult }) {
  const { state, setAckUnknownCost, confirmPending, dismiss } = launch;
  const pair = study?.claims_matrix?.measurement_mode === 'pilot' && study.arms_plan?.arms[0]?.reader_pair;

  if (state.kind === 'idle') return null;
  if (state.kind === 'submitted')
    return (
      <p role="status">
        {guided ? 'Checking whether the request started…' : 'Check submitted. Waiting for the workspace run ID…'}
      </p>
    );

  const title = guided
    ? state.launchKind === 'calibration'
      ? 'Repeatability check'
      : 'Known answers check'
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
            {title} — {guided ? 'Unable to start' : isPlanDrift ? 'Study plan drift detected' : 'Launch refused'}
          </span>
          <Button type="button" variant="ghost" size="sm" onClick={dismiss} data-testid="trust-check-dismiss-btn">
            Dismiss
          </Button>
        </AlertTitle>
        <AlertDescription className="space-y-1 text-xs">
          <div>
            {pair
              ? 'Refresh reader access and check recent activity. Verify approval and cleanup before confirming another check.'
              : guided
                ? studioText(state.error)
                : state.error}
          </div>
          {!pair && state.nextAction && (
            <div className="text-muted-foreground">{guided ? studioText(state.nextAction) : state.nextAction}</div>
          )}
        </AlertDescription>
      </Alert>
    );
  }

  if (state.kind === 'confirmed') {
    return (
      <StudioLaunchResult
        guided={guided}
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
  if (reader?.loading) return <p role="status">Checking the approved reader policy…</p>;
  if (
    reader
      ? !reader.matchesSummary(card) ||
        state.launchKind !== 'known_answer' ||
        card.action_name !== 'launch_known_answer'
      : /(?:^|\s)(?:synthetic_names|restricted[_-]?sandbox|controlled[_-]?query)(?:=|\s|$)/i.test(
          card.params_summary ?? ''
        ) ||
        card.trial_only_model_notes?.some(
          (note) => note.includes(RESTRICTED_SANDBOX_NOTICE) || note.includes(CONTROLLED_QUERY_NOTICE)
        )
  ) {
    return (
      <Alert variant="destructive" data-testid="trust-check-launch-error">
        <AlertTitle>{reader?.reason ?? 'The check does not match the approved reader policy.'}</AlertTitle>
        {!reader?.reason && (
          <AlertDescription>Review temporary access and prepare the known-answer check again.</AlertDescription>
        )}
        <Button type="button" variant="outline" size="sm" onClick={dismiss}>
          Dismiss
        </Button>
      </Alert>
    );
  }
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
                  ? 'This checks consistency. You’ll review measurement separately.'
                  : 'Test the scoring rules with known answers. This uses no paid model calls.'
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
        {!guided && state.launchKind === 'calibration' && (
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
        <StudyLaunchPlan study={study} card={card} guided={guided} />
        {reader?.allowSyntheticNames && <SyntheticNamesNotice />}
        {state.launchKind === 'calibration' && (
          <p data-testid="calibration-worker-review">
            {card.n_concurrent} {card.n_concurrent === 1 ? 'worker' : 'workers'} per setup for this check · up to{' '}
            {card.n_concurrent * (card.arms.length + 1)} Sandboxes at once.
            {card.n_concurrent > 2 && ' Higher parallel use can hit model rate limits.'}
          </p>
        )}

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
              {guided ? (
                <UnknownCost card={card} />
              ) : (
                (card.unknown_cost_warning ??
                'Estimated cost is unknown. I acknowledge this launch counts against the per-launch maximum cap.')
              )}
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
            {isConfirming ? 'Launching…' : guided ? 'Confirm and run check' : 'Confirm & Launch'}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

export function ReaderMeasurementPlan({ plan, protectedStudy }: { plan: StudyArmsPlan; protectedStudy: boolean }) {
  if (!protectedStudy) return <DataComparisonReview plan={plan} />;
  return (
    <div className="space-y-1 text-sm" data-testid="data-comparison-review">
      <p>
        Current data vs. modeled data ·{' '}
        {plan.job_key === 'cap_harbor_codex' ? 'Codex · Astra · High reasoning' : 'Claude Code · Native model'}
      </p>
      <p>
        Both readers use the same model and read-only Ontology tools. Studio repeats the live access and isolation
        checks before model calls. Only the grader can read the protected reference during the trials. Studio removes
        added access after scoring.
      </p>
    </div>
  );
}

// Keep the signed plan and cost disclosures consistent across both explicit confirmations.
export function StudyLaunchPlan({
  card,
  guided,
  measurement = false,
  study,
}: {
  card: ActionConfirmCardData;
  guided: boolean;
  measurement?: boolean;
  study?: StudySpecRevision;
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
  const dataPlan = study?.arms_plan?.arms[0]?.reader_pair ? study.arms_plan : null;
  const protectedStudy = !!dataPlan && study?.claims_matrix?.measurement_mode === 'pilot';
  const notice = protectedStudy && card.trial_only_model_notes?.at(-1);
  const restrictedNotice =
    notice === CONTROLLED_QUERY_NOTICE ? (
      <ControlledQueryNotice />
    ) : notice === RESTRICTED_SANDBOX_NOTICE ? (
      <p className="rounded-md border border-border p-3 text-sm">{RESTRICTED_SANDBOX_NOTICE}</p>
    ) : null;
  const dataMeasurement = measurement && dataPlan;
  const configurations = card.arms.length + 1;
  const tasks =
    (guided || dataMeasurement) && card.cost_basis_note.match(/(\d+) (?:own-work )?tasks × (\d+) attempts × (\d+) arm/);
  const exact =
    tasks && Number(tasks[2]) === card.attempts && Number(tasks[3]) === configurations ? Number(tasks[1]) : 0;
  const cases = exact || new Set(study?.claims_matrix?.rows.map((row) => row.task_slug)).size;
  const scope = (
    <p>
      {exact ? '' : 'Planned scope · '}
      {cases ? cases + (dataMeasurement && cases === 1 ? ' case' : ' cases') : 'Case count unknown'} × {card.attempts}{' '}
      {dataMeasurement && card.attempts === 1 ? 'attempt' : 'attempts'} × {configurations} setups
      {cases ? ' = ' + cases * card.attempts * configurations + ' trials' : ''}
      {dataMeasurement && ` · ${card.n_concurrent} ${card.n_concurrent === 1 ? 'worker' : 'workers'} per setup`}
    </p>
  );
  const access = card.study_binding?.ontology_access;
  const pilotSetup =
    card.action_name === 'launch_known_answer' &&
    card.study_binding?.measurement_mode === 'pilot' &&
    !protectedStudy &&
    !access
      ? study?.arms_plan?.arms
      : undefined;
  const guidedLookup = measurement && access && study?.claims_matrix?.rows.some((r) => r.lookup);
  const ontologyCheck = access && (
    <p className="rounded-md border border-info-line bg-info-subtle p-2 text-sm" data-testid="trial-access-review">
      Before starting, I’ll use a temporary sandbox to check the three Unity Ontology tools as the trial identity
      {access === 'tools'
        ? ' only. No domain was selected.'
        : ' and verify that it can see the domain “' +
          (study?.arms_plan?.ontology_domain ?? 'selected in the study') +
          '”.'}{' '}
      If the check fails, the run stops before model calls. Compute charges may apply. Source data access is separate.
      {guidedLookup && (
        <span className="mt-2 block">
          Guided Ontology comparison. Both setups receive the same directions to search and inspect the published
          definition where available. The first scored round must show a search or asset response on a lookup case
          before more rounds run. Calls earn no points. The first round can incur charges even if the comparison stops.
        </span>
      )}
      {measurement && !guidedLookup && (
        <span className="mt-2 block">
          This study has no declared lookup cases. Review whether local files already supply the definitions. Access
          alone cannot establish tool use.
        </span>
      )}
    </p>
  );
  // Calibration uses the study's profile but its signed card contains only controls.
  const check = dataMeasurement ? (
    <div className="space-y-2 text-sm">
      {!guided && scope}
      <ReaderMeasurementPlan plan={dataMeasurement} protectedStudy={protectedStudy} />
      <p>
        In the first round, Studio must verify that each setup completed a fresh Ontology search or page lookup on at
        least one scored task. Tool or domain discovery alone is insufficient. A search with no hits counts only as
        evidence that the search completed.
      </p>
      <p>If either setup lacks this evidence, scoring stops. First-round charges may apply.</p>
    </div>
  ) : protectedStudy && card.action_name === 'launch_known_answer' ? (
    <p className="text-sm" data-testid="reader-check-review">
      This known-answer check temporarily activates both live readers and the protected grader. Studio checks identity,
      data isolation and grader access, then removes added access before testing synthetic controls. No model calls.
      Compute charges may apply. Paid measurement requires separate confirmation.
    </p>
  ) : dataPlan && card.action_name === 'launch_eval_run' ? (
    <p className="text-sm">{READER_CALIBRATION_NOTICE}</p>
  ) : pilotSetup?.some((a) => a.runtime_image) ? (
    <p>
      The runner checks the pinned image and package and confirms the control lacks the package. Two temporary Sandboxes
      use compute. No model calls.
    </p>
  ) : pilotSetup?.some((a) => a.mcp_servers) ? (
    <p>
      The runner uses a temporary Sandbox to discover tools on the selected MCP services. It invokes no tools or models.
      Compute charges may apply.
    </p>
  ) : (
    ontologyCheck
  );
  if (guided) {
    const checking = card.action_name === 'launch_known_answer';
    const current = study?.arms_plan?.current_model?.split('.').at(-1);
    const agent = card.job_key === 'cap_harbor_codex' ? 'Codex' : 'Claude Code';
    const control = card.arms.some((a) => a.name === 'known-bad' && a.instructions_file);
    return (
      <section className="space-y-2 text-sm [overflow-wrap:anywhere]">
        <div data-testid={measurement ? 'step9-study-binding' : 'trust-check-study-binding'}>
          <strong>
            {escapeInvisibleChars(
              card.suite
                .split('/')
                .at(-1)
                ?.replace(/\.yaml$/, '') || 'Your benchmark'
            )}
          </strong>
          {checking ? (
            <p>{cases ? cases + ' planned cases' : 'Case count unavailable'} · no model calls</p>
          ) : (
            <>
              {scope}
              {!dataMeasurement && (
                <p>
                  Current · {agent}
                  {current && ' · ' + escapeInvisibleChars(current)}
                  {study?.arms_plan?.reasoning_effort === 'high' && ' · High reasoning on all setups'}
                </p>
              )}
              {measurement &&
                !dataPlan &&
                card.arms.map((a) => (
                  <p key={a.name}>
                    {escapeInvisibleChars(a.name)} ·{' '}
                    {a.agent === 'command'
                      ? 'Custom workflow'
                      : a.agent === 'codex'
                        ? 'Codex'
                        : a.agent === 'claude-code'
                          ? 'Claude Code'
                          : agent}
                    {a.model && ' · ' + escapeInvisibleChars(a.model.split('.').at(-1))}
                    {a.mcp_servers &&
                      ' · ' + (a.mcp_servers === 'system.ai.genie_one_mcp' ? 'Genie One' : 'Selected tools')}
                    {a.skills && ' · Selected skills'}
                  </p>
                ))}
              {!measurement && (
                <p data-testid="calibration-review-notice">
                  {control
                    ? 'Includes an identical copy and a weaker copy instructed to plan only. Verify that it skipped implementation before interpreting the result.'
                    : 'Repeatability only. The ability to detect weaker work remains unverified.'}
                </p>
              )}
              {!dataMeasurement && study?.arms_plan?.shipped_components === 'none' && (
                <p>Published skills and tools are excluded. Only explicitly selected additions apply.</p>
              )}
            </>
          )}
        </div>
        <dl className="grid gap-2 sm:grid-cols-2">{costs}</dl>
        {check}
        {card.has_invisible_unicode && (
          <p role="alert">This plan contains hidden characters. Review the original setup before continuing.</p>
        )}
        {card.trial_only_model_notes
          ?.filter(
            (note) =>
              note !== RESTRICTED_SANDBOX_NOTICE &&
              note !== CONTROLLED_QUERY_NOTICE &&
              (!protectedStudy || !checking || !card.cost_basis_note.includes(note))
          )
          .map((note) => (
            <p key={note}>{studioText(note)}</p>
          ))}
        {restrictedNotice}
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">Cost and approval details</summary>
          <p>
            {checking
              ? 'No model spend. Computing resources may still have a cost.'
              : card.estimated_cost_usd === null
                ? 'The price or trial estimate is unavailable.'
                : 'Estimated from configured prices and expected model usage. Actual cost can vary.'}
          </p>
          <p>
            Each started request counts toward daily spending, even if it fails. Your approval is recorded under your
            name and visible to authorized reviewers.
          </p>
        </details>
      </section>
    );
  }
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
      {plan}
      {check}
      <p>{card.spend_counting_note}</p>
      <p className="text-muted-foreground">
        {restrictedNotice && notice ? card.cost_basis_note.replaceAll(notice, '') : card.cost_basis_note}
      </p>
      <p className="text-muted-foreground">{card.audit_notice}</p>
      {restrictedNotice}
    </>
  );
}

export function UnknownCost({ card }: { card: ActionConfirmCardData }) {
  return (
    <>
      I accept that the cost is unknown. This counts as {formatBrokerCost(card.max_launch_usd)} toward the daily limit
      even if it fails after starting. Actual charges could be higher.
    </>
  );
}
