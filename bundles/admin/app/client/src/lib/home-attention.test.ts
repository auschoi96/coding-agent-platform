import { describe, expect, it } from 'vitest';
import {
  buildHomeAttentionItems,
  HOME_RATE_LIMIT_THRESHOLD,
  HOME_SPEND_CAP_THRESHOLD,
  type HomeAttentionInputs,
} from './home-attention';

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
  });
});
