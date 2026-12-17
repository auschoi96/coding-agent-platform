import { useRef, useState } from 'react';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
  Checkbox,
  Label,
} from '@databricks/appkit-ui/react';
import { AlertTriangle, CheckCircle2, Play, ShieldAlert } from 'lucide-react';
import {
  APP_ACTIONS_AUDIT_NOTICE,
  SPEND_COUNTING_NOTE,
  formatUnknownCostWarning,
  hasInvisibleUnicode,
  segmentInvisibleUnicode,
  type ConfirmActionResponse,
  type PrepareActionResponse,
} from '../../../shared/action-types';
import { AppActionError, confirmAppAction } from '@/lib/actions';

export function VisibleUnicodeText({ text }: { text: string }) {
  const segments = segmentInvisibleUnicode(text);
  const keyed: Array<{ key: string; text: string; isInvisible: boolean }> = [];
  let offset = 0;
  for (const seg of segments) {
    keyed.push({
      key: `${offset}:${seg.isInvisible ? 'inv' : 'txt'}`,
      text: seg.text,
      isInvisible: seg.isInvisible,
    });
    offset += seg.text.length;
  }
  return (
    <span>
      {keyed.map((seg) =>
        seg.isInvisible ? (
          <span
            key={seg.key}
            data-invisible-unicode="true"
            className="mx-0.5 inline-block rounded bg-red-600/15 px-1 font-mono text-xs font-semibold text-red-600"
          >
            {seg.text}
          </span>
        ) : (
          <span key={seg.key}>{seg.text}</span>
        )
      )}
    </span>
  );
}

export interface ActionConfirmCardProps {
  prepared: PrepareActionResponse;
  guidedSuite?: boolean;
  onConfirmed?: (result: ConfirmActionResponse) => void;
  onRefused?: (err: { error: string; nextAction: string | null }) => void;
  onCancel?: () => void;
}

export function ActionConfirmCard({
  prepared,
  guidedSuite = false,
  onConfirmed,
  onRefused,
  onCancel,
}: ActionConfirmCardProps) {
  const { card } = prepared;
  const pending = useRef(false);
  const [ackUnknownCost, setAckUnknownCost] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<{ message: string; nextAction: string | null } | null>(null);
  const [result, setResult] = useState<ConfirmActionResponse | null>(null);

  const hasInvisible =
    card.has_invisible_unicode ||
    (card.reason ? hasInvisibleUnicode(card.reason) : false) ||
    (card.target_part ? hasInvisibleUnicode(card.target_part) : false) ||
    hasInvisibleUnicode(card.params_summary);

  const confirmDisabled =
    submitting ||
    Boolean(result) ||
    (guidedSuite && Boolean(error)) ||
    (card.requires_unknown_cost_ack && !ackUnknownCost);

  const handleConfirm = async () => {
    if (pending.current || confirmDisabled) return;
    pending.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const res = await confirmAppAction({
        confirm_token: prepared.confirm_token,
        ...(card.requires_unknown_cost_ack ? { acknowledge_unknown_cost: ackUnknownCost } : {}),
      });
      setResult(res);
      onConfirmed?.(res);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const nextAction = e instanceof AppActionError ? e.nextAction : null;
      setError({ message, nextAction });
      onRefused?.({ error: message, nextAction });
    } finally {
      pending.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Card className="border-border/80">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-base">
            {guidedSuite ? 'Review the cost before starting' : `Confirm Eval Launch (${card.job_key})`}
          </CardTitle>
          <div className="flex items-center gap-2">
            {hasInvisible && (
              <Badge variant="destructive" data-testid="invisible-unicode-badge">
                Invisible Unicode detected
              </Badge>
            )}
            {!guidedSuite && <Badge variant="outline">{card.action_name}</Badge>}
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-3 text-sm">
        <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-md border bg-muted/30 p-3">
          {card.suites && card.suites.length > 0 ? (
            <>
              <div className="col-span-2" data-testid="confirm-card-group-suites">
                <span className="text-muted-foreground">Measurement group ({card.suites.length} suites):</span>{' '}
                <code className="text-xs">{card.suites.map((s) => `${s.role}:${s.suite}`).join(' · ')}</code>
              </div>
              <div>
                <span className="text-muted-foreground">Pre-registered claim:</span>{' '}
                <code className="text-xs">{card.pre_registered_claim ?? 'better'}</code>
              </div>
              <div>
                <span className="text-muted-foreground">Group roster:</span>{' '}
                <code className="text-xs">
                  {card.measurement_group_roles ?? card.suites.map((s) => s.role).join(',')}
                </code>
              </div>
            </>
          ) : (
            <div>
              <span className="text-muted-foreground">Suite:</span>{' '}
              <code className="break-all text-xs">
                {guidedSuite
                  ? card.suite
                      .split('/')
                      .pop()
                      ?.replace(/\.yaml$/, '')
                  : card.suite}
              </code>
            </div>
          )}
          <div>
            <span className="text-muted-foreground">{guidedSuite ? 'Coding agent' : 'Arms:'}</span>{' '}
            <code className="text-xs">
              {guidedSuite
                ? card.job_key === 'cap_harbor_codex'
                  ? 'Codex'
                  : 'Claude Code'
                : card.arms.length === 0
                  ? 'current'
                  : `current + ${card.arms.map((a) => a.name).join(', ')}`}
            </code>
          </div>
          {(card.subagents_dir || card.arms.some((a) => Boolean(a.subagents_dir))) && (
            <div className="col-span-2 break-all" data-testid="confirm-card-subagents">
              <span className="text-muted-foreground">Subagents directory:</span>{' '}
              <code className="text-xs">
                {[
                  ...(card.subagents_dir ? [`current=${card.subagents_dir}`] : []),
                  ...card.arms.filter((a) => Boolean(a.subagents_dir)).map((a) => `${a.name}=${a.subagents_dir}`),
                ].join(' · ')}
              </code>
            </div>
          )}
          {card.arms.some((a) => Boolean(a.instructions_file)) && (
            <div className="col-span-2 break-all" data-testid="confirm-card-instructions">
              <span className="text-muted-foreground">Lead instructions (CLAUDE.md):</span>{' '}
              <code className="text-xs">
                {card.arms
                  .filter((a) => Boolean(a.instructions_file))
                  .map((a) => `${a.name}=${a.instructions_file}`)
                  .join(' · ')}
              </code>
            </div>
          )}
          {card.arms.some((a) => Boolean(a.claude_dropins_dir)) && (
            <div className="col-span-2 break-all" data-testid="confirm-card-dropins">
              <span className="text-muted-foreground">Claude drop-ins (5[6-9]-*.json):</span>{' '}
              <code className="text-xs">
                {card.arms
                  .filter((a) => Boolean(a.claude_dropins_dir))
                  .map((a) => `${a.name}=${a.claude_dropins_dir}`)
                  .join(' · ')}
              </code>
            </div>
          )}
          {card.arms.some((a) => a.agent === 'command') && (
            <div className="col-span-2 break-all space-y-0.5" data-testid="confirm-card-byo-arms">
              <div className="text-muted-foreground">BYO command arm(s):</div>
              {card.arms
                .filter((a) => a.agent === 'command')
                .map((a) => {
                  const envKeys = (a.command_env_allowlist ?? []).map((kv) => kv.split('=')[0]).filter(Boolean);
                  const details = [
                    `argv=${a.command_argv_json ?? ''}`,
                    ...(a.command_config_dir ? [`config=${a.command_config_dir}`] : []),
                    ...(a.command_setup_requirements ? [`reqs=${a.command_setup_requirements}`] : []),
                    ...(a.command_pip_find_links ? [`wheelhouse=${a.command_pip_find_links}`] : []),
                    ...(envKeys.length > 0 ? [`env_keys=${envKeys.join(',')}`] : []),
                  ];
                  return (
                    <div key={a.name} className="font-mono text-xs">
                      <strong>{a.name}</strong> (<code>command</code>): {details.join(' · ')}
                    </div>
                  );
                })}
            </div>
          )}
          <div>
            <span className="text-muted-foreground">Attempts:</span> {card.attempts}
          </div>
          <div>
            <span className="text-muted-foreground">{guidedSuite ? 'Parallel trials' : 'Concurrency:'}</span>{' '}
            {card.n_concurrent}
          </div>
          <div>
            <span className="text-muted-foreground">Estimated cost:</span>{' '}
            {card.estimated_cost_usd === null ? (
              <span className="font-medium text-amber-600">unknown</span>
            ) : (
              <span>${card.estimated_cost_usd.toFixed(2)}</span>
            )}
          </div>
          <div>
            <span className="text-muted-foreground">24h spend:</span> ${card.daily_spent_usd.toFixed(2)} / $
            {card.daily_cap_usd.toFixed(2)}
          </div>
          <div className="col-span-2 text-xs text-muted-foreground">
            <span>{card.cost_basis_note}</span> · <span>{card.spend_counting_note || SPEND_COUNTING_NOTE}</span>
          </div>
          {card.target_part && (
            <div className="col-span-2">
              <span className="text-muted-foreground">Target part:</span> <VisibleUnicodeText text={card.target_part} />
            </div>
          )}
          {card.reason && (
            <div className="col-span-2">
              <span className="text-muted-foreground">Reason:</span> <VisibleUnicodeText text={card.reason} />
            </div>
          )}
          <div className="col-span-2 text-xs text-muted-foreground">
            {guidedSuite ? (
              <details>
                <summary className="cursor-pointer">Technical settings</summary>
                <code className="break-all">
                  {card.job_key} · {card.suite} · {card.params_sha256}
                </code>
              </details>
            ) : (
              <>
                Params SHA-256: <code title={card.params_sha256}>{card.params_sha256.slice(0, 16)}…</code> ·{' '}
              </>
            )}
            Signed in as <span>{card.clicked_by}</span>
          </div>
        </div>

        {card.trial_only_model_notes && card.trial_only_model_notes.length > 0 && (
          <Alert data-testid="trial-only-model-notice">
            <AlertTriangle className="h-4 w-4" />
            <AlertTitle>Trial-only candidate model</AlertTitle>
            <AlertDescription className="space-y-1">
              {card.trial_only_model_notes.map((note) => (
                <p key={note}>{note}</p>
              ))}
            </AlertDescription>
          </Alert>
        )}

        <Alert>
          <ShieldAlert className="h-4 w-4" />
          <AlertTitle>Audit log notice</AlertTitle>
          <AlertDescription>{card.audit_notice || APP_ACTIONS_AUDIT_NOTICE}</AlertDescription>
        </Alert>

        {card.requires_unknown_cost_ack && (
          <Alert variant="destructive">
            <AlertTriangle className="h-4 w-4" />
            <AlertTitle>Unknown cost</AlertTitle>
            <AlertDescription className="space-y-2">
              <p>{card.unknown_cost_warning ?? formatUnknownCostWarning(card.max_launch_usd, card.daily_cap_usd)}</p>
              <div className="flex items-center gap-2 pt-1">
                <Checkbox
                  id="ack-unknown-cost"
                  checked={ackUnknownCost}
                  onCheckedChange={(v) => setAckUnknownCost(v === true)}
                />
                <Label htmlFor="ack-unknown-cost" className="cursor-pointer text-xs font-medium">
                  I acknowledge the estimated cost is unknown and unpriced models are never treated as $0
                </Label>
              </div>
            </AlertDescription>
          </Alert>
        )}

        {error && (
          <Alert variant="destructive" data-testid="action-confirm-error">
            <AlertTriangle className="h-4 w-4" />
            <AlertTitle>
              {guidedSuite ? 'Check whether the evaluation started before trying again.' : 'Launch refused'}
            </AlertTitle>
            <AlertDescription className="space-y-1">
              <p className="break-words">{error.message}</p>
              {error.nextAction && (
                <p className="font-medium break-words">
                  {!guidedSuite && 'Next step: '}
                  <span className="font-normal">{error.nextAction}</span>
                </p>
              )}
            </AlertDescription>
          </Alert>
        )}

        {result && (
          <Alert variant={result.partial_launch ? 'destructive' : 'default'} data-testid="action-confirm-result">
            {result.partial_launch ? (
              <AlertTriangle className="h-4 w-4" />
            ) : (
              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
            )}
            <AlertTitle>
              {result.partial_launch
                ? `Partial measurement-group launch (${result.child_runs?.length ?? 0} started, ${result.failed_children?.length ?? 0} failed)`
                : result.child_runs && result.child_runs.length > 0
                  ? `Measurement group started (${result.child_runs.length} child runs)`
                  : guidedSuite
                    ? 'Your evaluation started.'
                    : `Eval run started (run ${result.run_id})`}
            </AlertTitle>
            <AlertDescription className="space-y-1">
              {result.child_runs && result.child_runs.length > 0 ? (
                <>
                  {result.measurement_group && (
                    <div className="text-xs">
                      Group <code>{result.measurement_group}</code> · roster{' '}
                      <code>{result.measurement_group_roles}</code>
                    </div>
                  )}
                  <ul className="list-disc pl-4 text-xs space-y-0.5">
                    {result.child_runs.map((c) => (
                      <li key={`${c.role}:${c.run_id}`}>
                        <strong>{c.role}</strong> (<code>{c.suite}</code>):{' '}
                        {c.result_ref ? (
                          <a href={c.result_ref} target="_blank" rel="noreferrer" className="underline">
                            run {c.run_id}
                          </a>
                        ) : (
                          <span>run {c.run_id}</span>
                        )}
                      </li>
                    ))}
                  </ul>
                  {result.partial_launch && result.failed_children && result.failed_children.length > 0 && (
                    <div className="text-xs space-y-0.5 pt-1">
                      <div>
                        <strong>Failed to start (no silent retry):</strong>{' '}
                        {result.failed_children.map((f) => `${f.role} (${f.suite}): ${f.error}`).join('; ')}
                      </div>
                      {result.cancel_results && result.cancel_results.length > 0 && (
                        <div>
                          <strong>Cleanup cancellations:</strong>{' '}
                          {result.cancel_results
                            .map((c) =>
                              c.cancelled
                                ? `${c.role} run ${c.run_id} cancelled`
                                : `${c.role} run ${c.run_id} CANCEL FAILED (${c.error ?? 'error'})`
                            )
                            .join('; ')}
                        </div>
                      )}
                      <div>Group incomplete: cannot approve. Check the Evaluations page for the incomplete status.</div>
                    </div>
                  )}
                </>
              ) : result.result_ref ? (
                <a href={result.result_ref} target="_blank" rel="noreferrer" className="underline">
                  {guidedSuite ? 'View progress' : `Open Databricks Job run ${result.run_id}`}
                </a>
              ) : (
                <span>
                  {guidedSuite ? `Run ${result.run_id}` : `Job ${result.job_id} run ${result.run_id} started.`}
                </span>
              )}
              {result.audit_warning && <p className="mt-1 text-xs text-amber-600">{result.audit_warning}</p>}
            </AlertDescription>
          </Alert>
        )}
      </CardContent>

      <CardFooter className="flex justify-end gap-2">
        {onCancel && !(guidedSuite && result) && (
          <Button variant="outline" onClick={onCancel} disabled={submitting}>
            Cancel
          </Button>
        )}
        <Button onClick={() => void handleConfirm()} disabled={confirmDisabled}>
          <Play className="mr-1.5 h-3.5 w-3.5" />
          {submitting ? 'Launching…' : guidedSuite ? (result ? 'Started' : 'Confirm and start') : 'Confirm & Launch'}
        </Button>
      </CardFooter>
    </Card>
  );
}
