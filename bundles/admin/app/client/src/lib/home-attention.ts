import type { AttentionItemData } from '@/components/kit/helpers';
import { count, escapeInvisibleChars, money, pct, shortModel } from '@/lib/format';

/**
 * Austin's default Needs-attention thresholds (`docs/plan.md`, 2026-12-04 14:51Z):
 * - 429s >= 1% of a service's 7-day requests
 * - eval spend >= 80% of the daily cap
 * - any change shipped without a measurement
 * - any flagged session in 7 days (credential touches, loops, or failure clusters)
 * - any routing / workspace drift
 * - any approval waiting
 * Plus silent harnesses not reporting session IDs (carried forward from Step 3).
 */
export const HOME_RATE_LIMIT_THRESHOLD = 0.01;
export const HOME_SPEND_CAP_THRESHOLD = 0.8;

export interface HomeAttentionServiceRow {
  service_name: string;
  requests: number | null;
  throttled: number | null;
}

export interface HomeAttentionChangeRow {
  change_id?: string | null;
  recorded_at: string;
  isCausallyLinked: boolean;
}

export interface HomeAttentionSessionRow {
  requester_type: string;
  touched_credentials: number | null;
  looped: number | null;
}

export interface HomeAttentionDriftRow {
  stage: string;
  conclusion: string | null;
  plan_add: number | null;
  plan_change: number | null;
  plan_delete: number | null;
}

export interface HomeAttentionPendingChange {
  id: string;
  status: string;
}

export interface HomeAttentionSilentHarness {
  harness: string;
  requests: number;
}

export interface HomeAttentionSpendCap {
  dailyUsdCap: number | null;
  dailySpentUsd: number;
}

export interface HomeAttentionFailureCluster {
  rule: string;
  session_count: number | null;
}

export interface HomeAttentionReviewSummary {
  queue: string;
  isReviewer: boolean;
  pendingForViewer: number;
  unassignedPending: number;
  estimateMinutes: number | null;
}

export type AttentionCheckStatus = 'ok' | 'loading' | 'failed' | 'not_permitted';

export interface HomeAttentionCheck {
  id: string;
  label: string;
  status: AttentionCheckStatus;
}

export interface HomeAttentionCheckSummary {
  anyLoading: boolean;
  uncheckedLabels: string[];
  failedLabels: string[];
  notPermittedLabels: string[];
  allOk: boolean;
}

const NOT_PERMITTED_RE =
  /(?:^|\b)(?:401|403|PERMISSION_DENIED|FORBIDDEN|UNAUTHORIZED)(?:\b|$)|not permitted|not authorized|permission denied|access denied|not allowed/i;

export function classifyCheckError(
  error: string | null | undefined,
  errorCode?: string | null
): 'failed' | 'not_permitted' {
  const hay = `${errorCode ?? ''} ${error ?? ''}`;
  return NOT_PERMITTED_RE.test(hay) ? 'not_permitted' : 'failed';
}

export function summarizeAttentionChecks(checks: ReadonlyArray<HomeAttentionCheck>): HomeAttentionCheckSummary {
  let anyLoading = false;
  const uncheckedLabels: string[] = [];
  const failedLabels: string[] = [];
  const notPermittedLabels: string[] = [];
  for (const check of checks) {
    if (check.status === 'loading') {
      anyLoading = true;
    } else if (check.status === 'failed') {
      failedLabels.push(check.label);
      uncheckedLabels.push(check.label);
    } else if (check.status === 'not_permitted') {
      notPermittedLabels.push(check.label);
      uncheckedLabels.push(`${check.label} (not permitted)`);
    }
  }
  return {
    anyLoading,
    uncheckedLabels,
    failedLabels,
    notPermittedLabels,
    allOk: !anyLoading && uncheckedLabels.length === 0,
  };
}

export interface HomeAttentionInputs {
  services: ReadonlyArray<HomeAttentionServiceRow>;
  changes: ReadonlyArray<HomeAttentionChangeRow>;
  sessions: ReadonlyArray<HomeAttentionSessionRow>;
  failureClusters: ReadonlyArray<HomeAttentionFailureCluster>;
  driftRows: ReadonlyArray<HomeAttentionDriftRow>;
  pendingChanges: ReadonlyArray<HomeAttentionPendingChange>;
  spendCap: HomeAttentionSpendCap | null;
  silentHarnesses: ReadonlyArray<HomeAttentionSilentHarness>;
  reviewSummary?: HomeAttentionReviewSummary | null;
}

export function buildHomeAttentionItems(inputs: HomeAttentionInputs): AttentionItemData[] {
  const items: AttentionItemData[] = [];

  // 1. Live routing / workspace drift (any non-zero plan diff or failed drift check).
  const driftPlanned = inputs.driftRows.reduce(
    (acc, r) => acc + Math.max(0, r.plan_add ?? 0) + Math.max(0, r.plan_change ?? 0) + Math.max(0, r.plan_delete ?? 0),
    0
  );
  const failedDrift = inputs.driftRows.filter((r) => r.conclusion && r.conclusion.toLowerCase() !== 'success');
  if (driftPlanned > 0 || failedDrift.length > 0) {
    items.push({
      id: 'workspace-drift',
      severity: 'risk',
      rank: 10,
      sentence: 'Live workspace differs from the repo',
      detail:
        driftPlanned > 0
          ? `Latest drift check found ${count(driftPlanned)} planned resource ${driftPlanned === 1 ? 'change' : 'changes'}.`
          : `Latest drift check ended with ${escapeInvisibleChars(failedDrift[0].conclusion ?? 'errors')}.`,
      linkLabel: 'Review drift',
      to: '/changes?view=deployments',
    });
  }

  // 2. Eval spend >= 80% of the daily cap.
  if (
    inputs.spendCap &&
    inputs.spendCap.dailyUsdCap !== null &&
    Number.isFinite(inputs.spendCap.dailyUsdCap) &&
    inputs.spendCap.dailyUsdCap > 0 &&
    Number.isFinite(inputs.spendCap.dailySpentUsd)
  ) {
    const ratio = inputs.spendCap.dailySpentUsd / inputs.spendCap.dailyUsdCap;
    if (ratio >= HOME_SPEND_CAP_THRESHOLD) {
      items.push({
        id: 'eval-daily-spend-cap',
        severity: ratio >= 1 ? 'risk' : 'caution',
        rank: 20,
        sentence: `Eval spend is at ${pct(ratio)} of the daily cap`,
        detail: `${money(inputs.spendCap.dailySpentUsd)} of ${money(inputs.spendCap.dailyUsdCap)} spent in the last 24 hours.`,
        linkLabel: 'Open evals',
        to: '/evals?view=evals',
      });
    }
  }

  // 3. Any approval waiting (planned change sets awaiting human approval).
  const awaitingApproval = inputs.pendingChanges.filter((c) => c.status === 'planned');
  if (awaitingApproval.length > 0) {
    const target =
      awaitingApproval.length === 1 ? `/changes/${encodeURIComponent(awaitingApproval[0].id)}` : '/changes';
    items.push({
      id: 'approvals-waiting',
      severity: 'caution',
      rank: 30,
      sentence: `${count(awaitingApproval.length)} ${awaitingApproval.length === 1 ? 'change is' : 'changes are'} waiting for approval`,
      detail: 'A human approver must review the plan before applying.',
      linkLabel: awaitingApproval.length === 1 ? 'Review plan' : 'Review changes',
      to: target,
    });
  }

  // 4. Rate-limited services (429s >= 1% of a service's 7-day requests), ranked by throttled count desc.
  const rateLimited = inputs.services
    .filter((s) => {
      const reqs = s.requests ?? 0;
      const throttled = s.throttled ?? 0;
      return reqs > 0 && throttled > 0 && throttled / reqs >= HOME_RATE_LIMIT_THRESHOLD;
    })
    .sort((a, b) => (b.throttled ?? 0) - (a.throttled ?? 0));

  for (let i = 0; i < rateLimited.length; i++) {
    const s = rateLimited[i];
    const name = escapeInvisibleChars(shortModel(s.service_name));
    items.push({
      id: `rate-limit-${s.service_name}`,
      severity: 'caution',
      rank: 40 + i,
      sentence: `${name} is hitting rate limits`,
      detail: `${count(s.throttled)} of ${count(s.requests)} requests were refused (429) in the last 7 days.`,
      linkLabel: 'See usage',
      to: '/usage#adoption-breakdown',
    });
  }

  // 5. Any change shipped without a measurement.
  const unmeasuredChanges = inputs.changes.filter((c) => !c.isCausallyLinked);
  if (unmeasuredChanges.length > 0) {
    const latestWithId = unmeasuredChanges.find((c) => Boolean(c.change_id));
    items.push({
      id: 'unmeasured-changes',
      severity: 'caution',
      rank: 60,
      sentence: `${count(unmeasuredChanges.length)} ${unmeasuredChanges.length === 1 ? 'change' : 'changes'} shipped without a measurement`,
      detail: 'No value measurement is linked yet, so their effect on engineering work is unknown.',
      linkLabel:
        unmeasuredChanges.length === 1 && latestWithId?.change_id ? 'Measure the latest change' : 'Review changes',
      to:
        unmeasuredChanges.length === 1 && latestWithId?.change_id
          ? `/changes/${encodeURIComponent(latestWithId.change_id)}`
          : '/changes?view=change-sets#change-then-effect',
    });
  }

  // 6. Any flagged session in 7 days (credential touches, loops, or reviewed failure clusters).
  const userSessions = inputs.sessions.filter((s) => s.requester_type === 'USER');
  const credentialSessions = userSessions.reduce((acc, s) => acc + Math.max(0, s.touched_credentials ?? 0), 0);
  const loopedSessions = userSessions.reduce((acc, s) => acc + Math.max(0, s.looped ?? 0), 0);

  if (credentialSessions > 0) {
    items.push({
      id: 'flagged-sessions-credentials',
      severity: 'caution',
      rank: 70,
      sentence: `Agents touched credentials in ${count(credentialSessions)} ${credentialSessions === 1 ? 'session' : 'sessions'}`,
      detail: 'Flagged in developer sessions over the last 7 days.',
      linkLabel: 'Review sessions',
      to: '/usage?view=fleet',
    });
  }

  if (loopedSessions > 0) {
    items.push({
      id: 'flagged-sessions-loops',
      severity: 'caution',
      rank: 72,
      sentence: `Agents looped in ${count(loopedSessions)} ${loopedSessions === 1 ? 'session' : 'sessions'}`,
      detail: 'Flagged in developer sessions over the last 7 days.',
      linkLabel: 'Review sessions',
      to: '/usage?view=fleet',
    });
  }

  if (credentialSessions === 0 && loopedSessions === 0 && inputs.failureClusters.length > 0) {
    const totalFlagged = inputs.failureClusters.reduce((acc, c) => acc + Math.max(0, c.session_count ?? 0), 0);
    if (totalFlagged > 0) {
      items.push({
        id: 'flagged-session-clusters',
        severity: 'caution',
        rank: 74,
        sentence: `${count(totalFlagged)} ${totalFlagged === 1 ? 'session' : 'sessions'} flagged in review`,
        detail: `${count(inputs.failureClusters.length)} failure ${inputs.failureClusters.length === 1 ? 'cluster' : 'clusters'} ready to turn into a benchmark.`,
        linkLabel: 'Review clusters',
        to: '/evals?view=benchmarks&tab=suites#where-agents-struggle',
      });
    }
  }

  // 7. Silent harnesses (not reporting session IDs), ranked by request count descending.
  const rankedSilent = [...inputs.silentHarnesses].sort((a, b) => b.requests - a.requests);
  for (let i = 0; i < rankedSilent.length; i++) {
    const h = rankedSilent[i];
    items.push({
      id: `silent-harness-${h.harness}`,
      severity: 'caution',
      rank: 80 + i,
      sentence: `Sessions not reported by ${escapeInvisibleChars(h.harness)} (${count(h.requests)} requests carry no session id). Requests and active developers still count.`,
      linkLabel: 'See fleet sessions',
      to: '/usage?view=fleet',
    });
  }

  // 8. Blind human reviews waiting (review-flow-spec §1): reviewer deep link OR unassigned-queue admin prompt.
  const rev = inputs.reviewSummary;
  if (rev) {
    if (rev.isReviewer && rev.pendingForViewer > 0) {
      const n = Math.min(5, rev.pendingForViewer);
      const timePrefix =
        typeof rev.estimateMinutes === 'number' && Number.isFinite(rev.estimateMinutes) && rev.estimateMinutes > 0
          ? `About ${count(rev.estimateMinutes)} minutes. `
          : '';
      items.push({
        id: 'reviews-waiting-for-you',
        severity: 'caution',
        rank: 45,
        sentence: `${count(n)} ${n === 1 ? 'review is' : 'reviews are'} waiting for you`,
        detail: `${timePrefix}Your answers check whether the graders agree with people.`,
        linkLabel: 'Start reviewing',
        to: `/review?queue=${encodeURIComponent(rev.queue)}`,
      });
    } else if (!rev.isReviewer && rev.unassignedPending > 0) {
      items.push({
        id: 'reviews-unassigned',
        severity: 'caution',
        rank: 46,
        sentence: `${count(rev.unassignedPending)} ${rev.unassignedPending === 1 ? 'review is' : 'reviews are'} waiting and no reviewer is assigned`,
        detail: 'Assign reviewers so human agreement checks can run.',
        linkLabel: 'Assign reviewers',
        to: '/catalog?tab=harnesses',
      });
    }
  }

  return items;
}
