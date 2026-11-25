import { describe, expect, it } from 'vitest';
import {
  ago,
  ciEventLabel,
  conclusionTone,
  expiryTone,
  firstReason,
  missableDrop,
  planCounts,
  ratio,
  runTiming,
  shortModel,
  verdictTone,
} from './format';

describe('format', () => {
  it('labels pull-request rows as plans and main rows as deploys', () => {
    expect(ciEventLabel('pull_request')).toBe('PR plan: would change');
    expect(ciEventLabel('push')).toBe('deployed (merge to main)');
    expect(ciEventLabel('workflow_dispatch', 'refs/heads/main')).toBe('deployed (manual run)');
    expect(ciEventLabel('workflow_dispatch', 'refs/heads/fix-x')).toBe('deployed (manual run of fix-x)');
  });

  it('formats plan counts, including rows without a plan', () => {
    expect(planCounts('0', '3', '0')).toBe('0 add · 3 change · 0 delete');
    expect(planCounts(null, null, null)).toBe('no plan');
  });

  it('maps verdicts, conclusions and expiry to tones', () => {
    expect(verdictTone('regression')).toBe('bad');
    expect(verdictTone('incomplete')).toBe('bad');
    expect(verdictTone('improvement')).toBe('good');
    expect(verdictTone('no_detectable_change')).toBe('warn');
    expect(verdictTone('no_baseline')).toBe('neutral');
    expect(verdictTone(null)).toBe('neutral');
    expect(conclusionTone('success')).toBe('good');
    expect(conclusionTone('failure')).toBe('bad');
    expect(expiryTone('19')).toBe('warn');
    expect(expiryTone(-1)).toBe('bad');
    expect(expiryTone(40)).toBe('good');
  });

  it('takes the first gate reason, from a list or a plain string', () => {
    expect(firstReason(['incomplete: 0 of 50 planned trials are valid', 'pass@1 down'])).toBe(
      'incomplete: 0 of 50 planned trials are valid'
    );
    expect(firstReason([])).toBeNull();
    expect(firstReason(null)).toBeNull();
    expect(firstReason('one reason')).toBe('one reason');
  });

  it('says how small a drop an amber verdict could miss, and nothing otherwise', () => {
    expect(missableDrop('no_detectable_change', 0.168)).toBe('could miss drops under 17 pts');
    expect(missableDrop('no_detectable_change', null)).toBeNull();
    expect(missableDrop('regression', 0.168)).toBeNull();
  });

  it('shortens kit service names only', () => {
    expect(shortModel('c.cap_gateway.coding_opus')).toBe('coding_opus');
    expect(shortModel('system.ai.databricks-gpt-5-5')).toBe('system.ai.databricks-gpt-5-5');
  });

  it('handles string numbers and empty totals', () => {
    expect(ratio('538', '570')).toBe('94.4%');
    expect(ratio('1', '0')).toBe('—');
    expect(ago('2026-11-11T07:00:00Z', Date.parse('2026-11-11T09:00:00Z'))).toBe('2 h ago');
  });

  it('times a Job run by its first attempt when it was repaired, not across the wait for the repair', () => {
    const base = { started_at: '2026-11-25T07:00:07Z', first_ended_at: '2026-11-25T08:08:40Z' };
    // dev's night-2 nightly: its review task failed at 08:08, and a repair at 16:4x succeeded.
    expect(
      runTiming({
        ...base,
        last_seen_at: '2026-11-25T16:46:24Z',
        result_state: 'SUCCEEDED',
        results: '2',
        first_result_state: 'ERROR',
      })
    ).toEqual({ duration: '1.1 h', state: 'SUCCEEDED', note: 'repaired; first ERROR' });
    expect(
      runTiming({
        ...base,
        last_seen_at: '2026-11-25T16:00:00Z',
        result_state: null,
        results: 1,
        first_result_state: 'ERROR',
      })
    ).toEqual({ duration: '1.1 h', state: 'repairing', note: 'repair running; first ERROR' });
    expect(
      runTiming({
        ...base,
        last_seen_at: '2026-11-25T08:08:40Z',
        result_state: 'SUCCEEDED',
        results: 1,
        first_result_state: 'SUCCEEDED',
      })
    ).toEqual({ duration: '1.1 h', state: 'SUCCEEDED', note: null });
    expect(
      runTiming(
        {
          started_at: '2026-11-25T07:00:00Z',
          last_seen_at: '2026-11-25T07:20:00Z',
          result_state: null,
          results: 0,
          first_result_state: null,
          first_ended_at: null,
        },
        '2026-11-25T07:30:00Z'
      )
    ).toEqual({ duration: '30 min so far', state: 'running', note: null });
  });
});
