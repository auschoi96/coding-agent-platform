// Tests for client/src/lib/changes.ts RunWatch resilience helpers (PR-I2b).
import { describe, expect, it } from 'vitest';
import {
  STATUS,
  extractEvalRunIdFromNote,
  isDuplicateStatusDetail,
  isTransientHttpStatus,
  runIssues,
  shouldKeepRunVisible,
} from './changes';
import type { RunResult } from './types';

describe('RunWatch helpers', () => {
  it('classifies 502/503/504 as transient restart statuses and 4xx/500 as non-transient', () => {
    expect(isTransientHttpStatus(502)).toBe(true);
    expect(isTransientHttpStatus(503)).toBe(true);
    expect(isTransientHttpStatus(504)).toBe(true);
    expect(isTransientHttpStatus(400)).toBe(false);
    expect(isTransientHttpStatus(403)).toBe(false);
    expect(isTransientHttpStatus(404)).toBe(false);
    expect(isTransientHttpStatus(500)).toBe(false);
  });

  it('extracts step === "refused" (even without ok: false) and ok === false with actionable nextAction', () => {
    const issues = runIssues([
      { step: 'start', t: 0.1 },
      { step: 'refused', t: 0.2, reason: 'approval expired after 24 h' },
      { step: 'admin_code', ok: false, reason: 'bundle run cap_admin failed' },
      { step: 'done', ok: true },
    ]);
    expect(issues).toHaveLength(2);
    expect(issues[0]).toMatchObject({
      step: 'refused',
      kind: 'refused',
      reason: 'approval expired after 24 h',
    });
    expect(issues[0].nextAction).toMatch(/Run Plan again/i);
    expect(issues[1]).toMatchObject({
      step: 'admin_code',
      kind: 'failed',
      reason: 'bundle run cap_admin failed',
    });
    expect(issues[1].nextAction).toMatch(/Apply again/i);
  });

  it('gives workspace-drift nextAction (without suggesting redraft) when apply goes beyond the approved envelope', () => {
    const issues = runIssues([
      {
        step: 'refused',
        reason: 'the plan goes beyond the approved envelope (terraform: update preview); plan the change again',
      },
    ]);
    expect(issues).toHaveLength(1);
    expect(issues[0].kind).toBe('refused');
    expect(issues[0].nextAction).toMatch(/workspace changed since this plan ran/i);
    expect(issues[0].nextAction).toMatch(/Run Plan again, approve the new envelope, and retry Apply/i);
    expect(issues[0].nextAction).not.toMatch(/redraft/i);
  });

  it('keeps RunWatch visible on failure or refused step, and auto-clears only on clean SUCCESS', () => {
    const base: RunResult = {
      run: 101,
      mode: 'apply',
      change: 'chg',
      state: 'TERMINATED',
      result: 'SUCCESS',
      url: null,
      steps: [{ step: 'done', ok: true }],
    };
    expect(shouldKeepRunVisible(base)).toBe(false);
    expect(shouldKeepRunVisible({ ...base, result: 'FAILED' })).toBe(true);
    expect(shouldKeepRunVisible({ ...base, steps: [{ step: 'refused', reason: 'rebase needed' }] })).toBe(true);
    expect(shouldKeepRunVisible({ ...base, steps: [{ step: 'admin_code', ok: false, reason: 'timeout' }] })).toBe(true);
  });

  it('extractEvalRunIdFromNote extracts both plain and arm-suffixed candidate run IDs without truncating at the hyphen', () => {
    expect(extractEvalRunIdFromNote('Measured via job-80884747357907-cand-skill-v1 (Better).')).toBe(
      'job-80884747357907-cand-skill-v1'
    );
    expect(extractEvalRunIdFromNote('Baseline run job-1048432619638479 passed.')).toBe('job-1048432619638479');
    expect(extractEvalRunIdFromNote('See (job-999-arm-a2)!')).toBe('job-999-arm-a2');
    // Must not partially match an id followed by extra identifier characters
    expect(extractEvalRunIdFromNote('Ref job-12345_extra or job-12345:suffix')).toBeNull();
    expect(extractEvalRunIdFromNote(null)).toBeNull();
    expect(extractEvalRunIdFromNote('')).toBeNull();
  });

  it('S1: uses plain-word status labels matching the board and detects duplicate detail strings', () => {
    expect(STATUS.planned.label).toBe('Ready for approval');
    expect(STATUS.approved.label).toBe('Approved, ready to apply');
    expect(STATUS.stale.label).toBe('Out of date, redraft');
    for (const entry of Object.values(STATUS)) {
      expect(entry.label).not.toContain(':');
    }

    expect(isDuplicateStatusDetail('approved', 'approved: apply it')).toBe(true);
    expect(isDuplicateStatusDetail('approved', 'Approved, ready to apply')).toBe(true);
    expect(isDuplicateStatusDetail('planned', 'planned: approve it')).toBe(true);
    expect(isDuplicateStatusDetail('stale', 'stale: redraft')).toBe(true);
    expect(isDuplicateStatusDetail('drafted', 'Drafted')).toBe(true);
    expect(isDuplicateStatusDetail('applied', 'applied: the install record names it')).toBe(true);
    expect(isDuplicateStatusDetail('approved', 'approved by alice@example.com; apply by 2026-12-06T00:00:00Z')).toBe(
      false
    );
  });
});
