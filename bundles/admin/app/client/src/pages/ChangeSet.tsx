import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { Badge, Button } from '@databricks/appkit-ui/react';
import { ArrowLeft } from 'lucide-react';
import {
  ExternalLink,
  Failed,
  Loading,
  PageHeader,
  Panel,
  StatusBadge,
  Stepper,
  type StepperStep,
} from '@/components/ui';
import { useJson } from '@/lib/kit';
import { ago, utc } from '@/lib/format';
import type { ApprovalView, ChangeDetail, PlanView, RunResult, StageCard } from '@/lib/types';
import { STATUS, short, text } from '@/lib/changes';
import { cn } from '@/lib/utils';

const STAGE: Record<string, string> = {
  core: 'Core bundle',
  admin: 'Command center bundle',
  terraform: 'Terraform',
  telemetry: 'Telemetry bundle',
  evals: 'Evals bundle',
};
const ACTIVE = ['QUEUED', 'PENDING', 'RUNNING', 'BLOCKED', 'TERMINATING', 'WAITING'];

function counted(card: StageCard): string {
  const parts = Object.entries(card.counts).map(
    ([action, n]) => `${n} ${action.replace(':state_only', ' (state only)')}`
  );
  return parts.length ? parts.join(', ') : 'no changes';
}

function lifecycleSteps(
  change: ChangeDetail['change'],
  plan: PlanView | null,
  latest: ApprovalView[],
  record: ChangeDetail['record']
): StepperStep[] {
  const st = change.status;
  const planSub = plan?.run
    ? `Plan run ${plan.run}${plan.endedAt ? ` · ${ago(new Date(plan.endedAt).toISOString())}` : ''}`
    : st === 'running'
      ? 'Run in progress'
      : st === 'upgrade'
        ? 'Plan in the notebook'
        : 'Not planned yet';
  const latestApproval = latest[0];
  const approvalSub = latestApproval
    ? `${latestApproval.approver ?? 'Approved'}${latestApproval.approvedAt ? ` · ${ago(latestApproval.approvedAt)}` : ''}`
    : st === 'approval_expired'
      ? 'Approval expired'
      : st === 'approved_older'
        ? 'Older plan approved'
        : 'Waiting for approval';
  const applySub =
    st === 'applied'
      ? record?.appliedChange === change.id && record.appliedAt
        ? `Applied ${ago(record.appliedAt)}`
        : 'Applied'
      : st === 'approved' && plan?.envelopeSha
        ? `Ready · envelope ${short(plan.envelopeSha)}`
        : 'After approval';

  if (st === 'applied') {
    return [
      { id: 'draft', label: 'Draft', sub: 'Drafted', state: 'done' },
      { id: 'plan', label: 'Planned', sub: planSub, state: 'done' },
      { id: 'approve', label: 'Approved', sub: approvalSub, state: 'done' },
      { id: 'apply', label: 'Applied', sub: applySub, state: 'done' },
    ];
  }
  if (st === 'approved') {
    return [
      { id: 'draft', label: 'Draft', sub: 'Drafted', state: 'done' },
      { id: 'plan', label: 'Planned', sub: planSub, state: 'done' },
      { id: 'approve', label: 'Approved', sub: approvalSub, state: 'done' },
      { id: 'apply', label: 'Apply', sub: applySub, state: 'active' },
    ];
  }
  if (st === 'planned') {
    return [
      { id: 'draft', label: 'Draft', sub: 'Drafted', state: 'done' },
      { id: 'plan', label: 'Planned', sub: planSub, state: 'done' },
      { id: 'approve', label: 'Approve', sub: 'Approve envelope', state: 'active' },
      { id: 'apply', label: 'Apply', sub: applySub, state: 'pending' },
    ];
  }
  if (st === 'plan_expired' || st === 'not_approvable') {
    return [
      { id: 'draft', label: 'Draft', sub: 'Drafted', state: 'done' },
      { id: 'plan', label: 'Plan', sub: STATUS[st].label, state: st === 'not_approvable' ? 'error' : 'warn' },
      { id: 'approve', label: 'Approve', sub: 'Blocked until re-planned', state: 'pending' },
      { id: 'apply', label: 'Apply', sub: 'After approval', state: 'pending' },
    ];
  }
  if (st === 'approval_expired' || st === 'approved_older') {
    return [
      { id: 'draft', label: 'Draft', sub: 'Drafted', state: 'done' },
      { id: 'plan', label: 'Planned', sub: planSub, state: 'done' },
      { id: 'approve', label: 'Approve', sub: STATUS[st].label, state: 'warn' },
      { id: 'apply', label: 'Apply', sub: 'After approval', state: 'pending' },
    ];
  }
  if (st === 'stale' || st === 'unreadable') {
    return [
      { id: 'draft', label: 'Draft', sub: STATUS[st].label, state: 'error' },
      { id: 'plan', label: 'Plan', sub: 'Unavailable', state: 'pending' },
      { id: 'approve', label: 'Approve', sub: 'Unavailable', state: 'pending' },
      { id: 'apply', label: 'Apply', sub: 'Unavailable', state: 'pending' },
    ];
  }
  // drafted, running, upgrade
  return [
    { id: 'draft', label: 'Draft', sub: 'Drafted', state: 'done' },
    { id: 'plan', label: 'Plan', sub: planSub, state: st === 'upgrade' ? 'warn' : 'active' },
    { id: 'approve', label: 'Approve', sub: 'After plan', state: 'pending' },
    { id: 'apply', label: 'Apply', sub: 'After approval', state: 'pending' },
  ];
}

// A POST to one of the change set's actions: its action in a header, so a cross-site form can't send it.
async function post(id: string, action: 'plan' | 'approve' | 'apply', body: object): Promise<{ run?: number }> {
  const r = await fetch(`/api/cc/change-sets/${encodeURIComponent(id)}/${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CC-Action': action },
    body: JSON.stringify(body),
  });
  const out: unknown = await r.json().catch(() => null);
  if (!r.ok) throw new Error(out && typeof out === 'object' && 'error' in out ? String(out.error) : `HTTP ${r.status}`);
  return (out ?? {}) as { run?: number };
}

function RunWatch({ id, run, onEnd }: { id: string; run: number; onEnd: () => void }) {
  const [seen, setSeen] = useState<RunResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const tick = async () => {
      try {
        const r = await fetch(`/api/cc/change-sets/${encodeURIComponent(id)}/runs/${run}`);
        const body = (await r.json()) as RunResult & { error?: string };
        if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
        if (!live) return;
        setSeen(body);
        if (ACTIVE.includes(body.state)) setTimeout(() => void tick(), 5000);
        else onEnd();
      } catch (e) {
        if (live) setError(e instanceof Error ? e.message : String(e));
      }
    };
    void tick();
    return () => {
      live = false;
    };
  }, [id, run, onEnd]);
  if (error) return <Failed error={error} />;
  if (!seen) return <Loading rows={1} />;
  const failed = seen.steps.filter((s) => s.ok === false);
  return (
    <div className="space-y-1 text-sm">
      <div>
        Run <ExternalLink href={seen.url}>{run}</ExternalLink> ({seen.mode}): {seen.state}
        {seen.result ? `, ${seen.result}` : ''}
      </div>
      {failed.map((s) => (
        <div key={text(s.step)} className="text-destructive break-words">
          {text(s.step)}: {text(s.reason) || text(s.failed) || 'failed'}
        </div>
      ))}
    </div>
  );
}

export function ChangeSetPage() {
  const id = useParams().id ?? '';
  const [n, setN] = useState(0);
  const { data, loading, error } = useJson<ChangeDetail>(`/api/cc/change-sets/${encodeURIComponent(id)}?n=${n}`);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [run, setRun] = useState<number | null>(null);
  const reload = () => setN((x) => x + 1);

  if (error) return <Failed error={error} hint={<Link to="/change-sets">All change sets</Link>} />;
  if (loading || !data) return <Loading rows={6} />;
  const { change, plan, can, record, approvals } = data;
  const act = async (action: 'plan' | 'approve' | 'apply', body: object) => {
    setBusy(true);
    setProblem(null);
    try {
      const out = await post(id, action, body);
      if (out.run) setRun(out.run);
      else reload();
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const latest = approvals.filter((a) => plan && a.envelopeSha === plan.envelopeSha);
  const onlyApprover = plan?.approvers?.length === 1;
  const steps = lifecycleSteps(change, plan, latest, record);

  return (
    <div className="space-y-5">
      <PageHeader
        title={<span className="font-mono">{change.id}</span>}
        badge={
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={STATUS[change.status].tone}>{STATUS[change.status].label}</StatusBadge>
            {change.upgrade && (
              <Badge variant="outline" className="font-mono text-xs">
                upgrade to release {short(change.tree.release)}
              </Badge>
            )}
          </div>
        }
        description={change.detail}
        actions={
          <Button variant="outline" size="sm" asChild>
            <Link to="/change-sets" className="gap-1.5">
              <ArrowLeft className="size-3.5" />
              All change sets
            </Link>
          </Button>
        }
      />

      <Stepper steps={steps} />

      {problem && <Failed error={problem} />}
      {run !== null && (
        <Panel title="The run you started" source="cap-deploy's run, read as the command center">
          <RunWatch
            id={id}
            run={run}
            onEnd={() => {
              setRun(null);
              reload();
            }}
          />
        </Panel>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        <div className="lg:col-span-7 space-y-4">
          <Panel
            title="What it changes"
            description={change.note || undefined}
            source="the plan run's change step: cap-deploy's diff of the applied inputs and the change set (keys, never values)"
            action={
              <Badge variant="secondary" className="font-mono text-[11px]">
                {short(change.base.inputs)} → {short(change.tree.inputs)}
              </Badge>
            }
          >
            <div className="space-y-2 text-sm">
              <div className="font-mono text-xs text-muted-foreground">
                inputs {short(change.base.inputs)} → {short(change.tree.inputs)}, release {short(change.tree.release)}
              </div>
              {plan?.flags.length ? (
                <ul className="list-disc pl-5 space-y-1">
                  {plan.flags.map((f) => (
                    <li key={f} className="break-words">
                      {f}
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="text-muted-foreground">Plan it to see what it changes.</div>
              )}
            </div>
          </Panel>

          <Panel
            title="The plan, in plain words"
            description="Everything apply may do, stage by stage. Apply stops before a stage writes anything outside it"
            source={
              plan ? (
                <>
                  plan run <ExternalLink href={plan.url}>{plan.run}</ExternalLink>
                  {plan.endedAt ? `, ended ${ago(new Date(plan.endedAt).toISOString())}` : ''}: cap-deploy&apos;s card
                  of its envelope
                </>
              ) : (
                'no plan run yet'
              )
            }
          >
            {plan?.stages ? (
              <div className="space-y-2.5 text-sm">
                <div className="space-y-2">
                  {Object.entries(plan.stages).map(([stage, card]) => {
                    const summary = counted(card);
                    const hasChanges = summary !== 'no changes';
                    return (
                      <div
                        key={stage}
                        className={cn(
                          'rounded-md border px-3 py-2 space-y-1',
                          hasChanges ? 'border-border bg-card' : 'border-border/60 bg-muted/30'
                        )}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium">{STAGE[stage] ?? stage}</span>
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
                      </div>
                    );
                  })}
                </div>

                <div className="rounded-md border border-border/70 bg-muted/35 px-3 py-2 space-y-1">
                  <div className="text-xs text-muted-foreground">Envelope (what you approve):</div>
                  <div className="font-mono text-xs font-medium break-all">{plan.envelopeSha}</div>
                  {plan.approveBy && (
                    <div className="text-xs text-muted-foreground pt-0.5">
                      Approve by {utc(new Date(plan.approveBy).toISOString())}.
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="text-sm text-muted-foreground">{plan?.problem ?? 'Not planned yet.'}</div>
            )}
          </Panel>
        </div>

        <div className="lg:col-span-5 space-y-4">
          <Panel
            title="Approve and apply"
            source="the approvals table and its Delta history, read as you; the install record"
          >
            <div className="space-y-3 text-sm">
              {latest.map((a) => (
                <div key={`${a.envelopeSha}-${a.approvedAt}`} className="space-y-2">
                  <div>
                    Approved by {a.approver ?? 'an approver'}
                    {a.byYou ? ' (you)' : ''} {a.approvedAt ? ago(a.approvedAt) : ''}
                    {a.expiresAt ? `; it counts until ${utc(a.expiresAt)}` : ''}.
                  </div>
                  {a.byYou && onlyApprover && (
                    <div className="rounded-md border border-warning/35 bg-warning/15 px-3 py-2 text-xs text-warning-foreground">
                      You&apos;re the approvers group&apos;s only member, so no second person reviewed this plan (one
                      person may draft and approve).
                    </div>
                  )}
                </div>
              ))}
              <div className="flex flex-wrap gap-2">
                <Button
                  variant={can.apply === null && plan ? 'outline' : can.plan === null ? 'default' : 'outline'}
                  disabled={busy || can.plan !== null}
                  title={can.plan ?? undefined}
                  onClick={() => void act('plan', {})}
                >
                  Plan
                </Button>
                <Button
                  variant={can.approve === null && plan?.envelopeSha ? 'default' : 'outline'}
                  disabled={busy || can.approve !== null || !plan?.envelopeSha}
                  title={can.approve ?? undefined}
                  onClick={() => plan && void act('approve', { plan_run: String(plan.run), sha256: plan.envelopeSha })}
                >
                  Approve envelope {plan?.envelopeSha ? short(plan.envelopeSha) : ''}
                </Button>
                <Button
                  variant={can.apply === null && plan ? 'default' : 'outline'}
                  disabled={busy || can.apply !== null || !plan}
                  title={can.apply ?? undefined}
                  onClick={() => plan && void act('apply', { plan_run: String(plan.run) })}
                >
                  Apply
                </Button>
              </div>
              {[can.plan, can.approve, can.apply]
                .filter((why, i, all): why is string => !!why && all.indexOf(why) === i)
                .map((why) => (
                  <div key={why} className="text-xs text-muted-foreground break-words">
                    {why}
                  </div>
                ))}
            </div>
          </Panel>

          {record && (
            <Panel
              title="The install, as its record says"
              source="cap-deploy's install record in the kit folder, read as you"
            >
              <div className="space-y-1.5 text-sm">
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
              </div>
            </Panel>
          )}
        </div>
      </div>
    </div>
  );
}
