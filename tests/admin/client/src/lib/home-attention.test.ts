import { describe, expect, it } from 'vitest';
import {
  buildHomeAttentionItems,
  classifyCheckError,
  HOME_RATE_LIMIT_THRESHOLD,
  HOME_SPEND_CAP_THRESHOLD,
  summarizeAttentionChecks,
  type HomeAttentionInputs,
} from '@/lib/home-attention';

const EMPTY_INPUTS: HomeAttentionInputs = {
  services: [],
  changes: [],
  sessions: [],
  failureClusters: [],
  driftRows: [],
  pendingChanges: [],
  spendCap: null,
  silentHarnesses: [],
};

describe('buildHomeAttentionItems (Austin default thresholds, docs/plan.md)', () => {
  it('returns an empty list when all signals are below threshold', () => {
    const items = buildHomeAttentionItems({
      ...EMPTY_INPUTS,
      services: [{ service_name: 'cat.cap_gateway.coding_default', requests: 1000, throttled: 9 }], // 0.9% < 1%
      changes: [{ change_id: 'chg-1', recorded_at: '2026-12-03T10:00:00Z', isCausallyLinked: true }],
      sessions: [{ requester_type: 'USER', touched_credentials: 0, looped: 0 }],
      driftRows: [{ stage: 'workspace', conclusion: 'success', plan_add: 0, plan_change: 0, plan_delete: 0 }],
      pendingChanges: [{ id: 'chg-2', status: 'applied' }],
      spendCap: { dailyUsdCap: 100, dailySpentUsd: 79.99 }, // < 80%
    });
    expect(items).toEqual([]);
  });

  it('triggers rate-limit attention strictly at >= 1% 429s and ranks by throttled count descending', () => {
    expect(HOME_RATE_LIMIT_THRESHOLD).toBe(0.01);
    const items = buildHomeAttentionItems({
      ...EMPTY_INPUTS,
      services: [
        { service_name: 'cat.cap_gateway.svc_below', requests: 1000, throttled: 9 }, // 0.9%
        { service_name: 'cat.cap_gateway.svc_low', requests: 1000, throttled: 10 }, // 1.0% exactly
        { service_name: 'cat.cap_gateway.svc_high', requests: 5000, throttled: 250 }, // 5.0%
      ],
    });
    expect(items).toHaveLength(2);
    expect(items[0].sentence).toContain('svc_high is hitting rate limits');
    expect(items[0].detail).toContain('250 of 5,000 requests were refused (429)');
    expect(items[1].sentence).toContain('svc_low is hitting rate limits');
    expect(items[1].detail).toContain('10 of 1,000 requests were refused (429)');
  });

  it('triggers eval spend cap at >= 80% (caution) and >= 100% (risk)', () => {
    expect(HOME_SPEND_CAP_THRESHOLD).toBe(0.8);
    const at80 = buildHomeAttentionItems({
      ...EMPTY_INPUTS,
      spendCap: { dailyUsdCap: 50, dailySpentUsd: 40 },
    });
    expect(at80).toHaveLength(1);
    expect(at80[0].severity).toBe('caution');
    expect(at80[0].sentence).toContain('80%');
    expect(at80[0].detail).toContain('$40');
    expect(at80[0].detail).toContain('$50');

    const at100 = buildHomeAttentionItems({
      ...EMPTY_INPUTS,
      spendCap: { dailyUsdCap: 50, dailySpentUsd: 52 },
    });
    expect(at100).toHaveLength(1);
    expect(at100[0].severity).toBe('risk');
  });

  it('triggers workspace drift, waiting approvals, unmeasured changes, flagged sessions, and silent harnesses in priority order', () => {
    const items = buildHomeAttentionItems({
      services: [{ service_name: 'cat.cap_gateway.coding_fast', requests: 200, throttled: 5 }],
      changes: [
        { change_id: 'chg-unmeasured', recorded_at: '2026-12-03T12:00:00Z', isCausallyLinked: false },
        { change_id: 'chg-measured', recorded_at: '2026-12-02T12:00:00Z', isCausallyLinked: true },
      ],
      sessions: [
        { requester_type: 'USER', touched_credentials: 2, looped: 1 },
        { requester_type: 'SERVICE_PRINCIPAL', touched_credentials: 99, looped: 99 },
      ],
      failureClusters: [],
      driftRows: [{ stage: 'workspace', conclusion: 'success', plan_add: 1, plan_change: 2, plan_delete: 0 }],
      pendingChanges: [{ id: 'chg-planned', status: 'planned' }],
      spendCap: { dailyUsdCap: 100, dailySpentUsd: 85 },
      silentHarnesses: [
        { harness: 'harness-b', requests: 40 },
        { harness: 'harness-a', requests: 200 },
      ],
    });

    // Verify all 8 distinct attention items are emitted and ranked cleanly (risk first, then ordered cautions).
    expect(items.map((i) => i.id)).toEqual([
      'workspace-drift',
      'eval-daily-spend-cap',
      'approvals-waiting',
      'rate-limit-cat.cap_gateway.coding_fast',
      'unmeasured-changes',
      'flagged-sessions-credentials',
      'flagged-sessions-loops',
      'silent-harness-harness-a',
      'silent-harness-harness-b',
    ]);
    // Service-principal session flags must NOT leak into human session counts.
    const credItem = items.find((i) => i.id === 'flagged-sessions-credentials')!;
    expect(credItem.sentence).toBe('Agents touched credentials in 2 sessions');
    const approvalItem = items.find((i) => i.id === 'approvals-waiting')!;
    expect(approvalItem.to).toBe('/changes/chg-planned');
    const unmeasuredItem = items.find((i) => i.id === 'unmeasured-changes')!;
    expect(unmeasuredItem.to).toBe('/changes/chg-unmeasured');
    const rateItem = items.find((i) => i.id === 'rate-limit-cat.cap_gateway.coding_fast')!;
    expect(rateItem.to).toBe('/usage#adoption-breakdown');
  });

  it('R2: links multiple/unidentified unmeasured changes and failure clusters directly at the moved panels', () => {
    const items = buildHomeAttentionItems({
      ...EMPTY_INPUTS,
      changes: [
        { change_id: null, recorded_at: '2026-12-03T12:00:00Z', isCausallyLinked: false },
        { change_id: 'chg-2', recorded_at: '2026-12-02T12:00:00Z', isCausallyLinked: false },
      ],
      failureClusters: [{ rule: 'tool_loop', session_count: 4 }],
    });
    const unmeasured = items.find((i) => i.id === 'unmeasured-changes')!;
    expect(unmeasured.to).toBe('/changes?view=change-sets#change-then-effect');
    const clusters = items.find((i) => i.id === 'flagged-session-clusters')!;
    expect(clusters.to).toBe('/evals?view=benchmarks&tab=suites#where-agents-struggle');
  });

  it('R1: classifies permission errors vs generic failures and summarizes per-check attention status', () => {
    expect(classifyCheckError('HTTP 403 Forbidden')).toBe('not_permitted');
    expect(classifyCheckError('PERMISSION_DENIED on cap_ops')).toBe('not_permitted');
    expect(classifyCheckError('Access denied for approvers group')).toBe('not_permitted');
    expect(classifyCheckError('SQL warehouse timeout')).toBe('failed');

    const okSummary = summarizeAttentionChecks([
      { id: 'spend_cap', label: 'spend cap', status: 'ok' },
      { id: 'approvals', label: 'approvals', status: 'ok' },
    ]);
    expect(okSummary).toEqual({
      anyLoading: false,
      uncheckedLabels: [],
      failedLabels: [],
      notPermittedLabels: [],
      allOk: true,
    });

    const loadingSummary = summarizeAttentionChecks([
      { id: 'spend_cap', label: 'spend cap', status: 'loading' },
      { id: 'approvals', label: 'approvals', status: 'ok' },
    ]);
    expect(loadingSummary.anyLoading).toBe(true);
    expect(loadingSummary.allOk).toBe(false);

    const mixedSummary = summarizeAttentionChecks([
      { id: 'spend_cap', label: 'spend cap', status: 'failed' },
      { id: 'approvals', label: 'approvals', status: 'not_permitted' },
    ]);
    expect(mixedSummary.anyLoading).toBe(false);
    expect(mixedSummary.allOk).toBe(false);
    expect(mixedSummary.uncheckedLabels).toEqual(['spend cap', 'approvals (not permitted)']);
  });

  it('review-flow-spec §1: surfaces Start reviewing to reviewers with pending items and Assign reviewers to non-reviewer admins when unassigned', () => {
    const reviewerItems = buildHomeAttentionItems({
      services: [],
      changes: [],
      sessions: [],
      failureClusters: [],
      driftRows: [],
      pendingChanges: [],
      spendCap: null,
      silentHarnesses: [],
      reviewSummary: {
        queue: 'faithfulness-review',
        isReviewer: true,
        pendingForViewer: 12,
        unassignedPending: 0,
        estimateMinutes: 15,
      },
    });
    expect(reviewerItems).toHaveLength(1);
    expect(reviewerItems[0].sentence).toBe('5 reviews are waiting for you');
    expect(reviewerItems[0].detail).toContain('About 15 minutes.');
    expect(reviewerItems[0].linkLabel).toBe('Start reviewing');
    expect(reviewerItems[0].to).toBe('/review?queue=faithfulness-review');

    const unassignedItems = buildHomeAttentionItems({
      services: [],
      changes: [],
      sessions: [],
      failureClusters: [],
      driftRows: [],
      pendingChanges: [],
      spendCap: null,
      silentHarnesses: [],
      reviewSummary: {
        queue: 'faithfulness-review',
        isReviewer: false,
        pendingForViewer: 0,
        unassignedPending: 23,
        estimateMinutes: null,
      },
    });
    expect(unassignedItems).toHaveLength(1);
    expect(unassignedItems[0].sentence).toBe('23 reviews are waiting and no reviewer is assigned');
    expect(unassignedItems[0].linkLabel).toBe('Assign reviewers');
    expect(unassignedItems[0].to).toBe('/catalog?tab=harnesses');

    // S5: when server provides no estimate (estimateMinutes: null), never invent "About 15 minutes."
    const noEstimateItems = buildHomeAttentionItems({
      services: [],
      changes: [],
      sessions: [],
      failureClusters: [],
      driftRows: [],
      pendingChanges: [],
      spendCap: null,
      silentHarnesses: [],
      reviewSummary: {
        queue: 'faithfulness-review',
        isReviewer: true,
        pendingForViewer: 3,
        unassignedPending: 0,
        estimateMinutes: null,
      },
    });
    expect(noEstimateItems).toHaveLength(1);
    expect(noEstimateItems[0].detail).toBe('Your answers check whether the graders agree with people.');
    expect(noEstimateItems[0].detail).not.toContain('About');
    expect(noEstimateItems[0].detail).not.toContain('15');

    // Non-member or pre-apply missing cap-reviewers group (isReviewer: false, pendingForViewer: 0, unassignedPending: 0)
    // -> Home shows nothing and no pending count.
    const nonReviewerItems = buildHomeAttentionItems({
      services: [],
      changes: [],
      sessions: [],
      failureClusters: [],
      driftRows: [],
      pendingChanges: [],
      spendCap: null,
      silentHarnesses: [],
      reviewSummary: {
        queue: 'faithfulness-review',
        isReviewer: false,
        pendingForViewer: 0,
        unassignedPending: 0,
        estimateMinutes: null,
      },
    });
    expect(nonReviewerItems).toHaveLength(0);
  });
});
