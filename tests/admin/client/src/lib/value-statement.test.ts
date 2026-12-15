import { describe, expect, it } from 'vitest';
import {
  NO_AGREEMENT_THRESHOLD_EXCLUSION,
  NOT_MEASURED_YET,
  NOT_RECORDED,
  PASS_RATE_ONLY_EXCLUSION,
  SAMPLED_TASKS_INTERVAL_EXCLUSION,
  buildValueStatement,
  evaluateValueStatementD6,
  formatValueStatementMarkdown,
  parseFaithfulnessLabel,
  selectPrimaryValueStatementRow,
  selectValueStatementSelection,
  type ValueStatementGateRow,
} from '@/lib/value-statement';

const WP21_BOTH_ANSWERED =
  'setup=candidate;sampled=40;human=38;unsure=1;unanswered=1;automated=0;fp=1/20;fp_ci=0.001-0.249;fn=2/18;fn_ci=0.014-0.347 | setup=current;sampled=40;human=40;unsure=0;unanswered=0;automated=0;fp=0/20;fp_ci=0.000-0.168;fn=1/20;fn_ci=0.001-0.249';

function makeRow(overrides: Partial<ValueStatementGateRow> = {}): ValueStatementGateRow {
  return {
    suite: 'suites/customer-record-pii.yaml',
    suite_slug: 'customer-record-pii',
    suite_digest: 'abcdef1234567890abcdef1234567890',
    run_id: 'job-5001',
    harness: 'claude-code',
    model: 'test_cat.cap_gateway.coding_candidate',
    variant: 'candidate-b',
    verdict: 'improvement',
    pass_at_1: 0.843,
    baseline_pass_at_1: 0.786,
    delta: 0.057,
    ci_low: 0.012,
    ci_high: 0.101,
    mde: 0.045,
    est_list_cost_per_success: 1.25,
    gated_at: '2026-12-05T01:00:00Z',
    valid_trials: 160,
    tasks: 32,
    suite_role: 'value',
    launch_mode: 'measure_first',
    card_cross_time_caveat: null,
    sample_seed: 'seed-42',
    sample_draws: '1',
    planned_power: '0.84',
    pre_registered_claim: 'better',
    card_margin: '0.05',
    card_verdict: 'safe',
    card_better: 'true',
    card_costs_more: 'no rise in input tokens per trial',
    card_faithfulness: WP21_BOTH_ANSWERED,
    card_informative_tasks: '12 of 32',
    ...overrides,
  };
}

describe('value-statement (WP5.2 & D6)', () => {
  it('D6 disables export when no measured value suite exists (today prod) or when sample seed is missing, with Milestone A row-1 label', () => {
    const empty = evaluateValueStatementD6(null);
    expect(empty.eligible).toBe(false);
    expect(empty.disabledReason).toBe('No measured value suite with a recorded sample yet.');
    expect(empty.rows.row1Defined.label).toBe('1. Tasks drawn from your own sessions (recorded sample)');
    expect(empty.rows.row1Defined.ok).toBe(false);
    expect(empty.rows.row2Faithful.ok).toBe(false);
    expect(empty.rows.row3MeasuredMove.ok).toBe(false);
    expect(empty.rows.row4Rollout.status).toBe('pending');
    expect(empty.rows.row4Rollout.detail).toBe('Not run yet');

    const starter = evaluateValueStatementD6(makeRow({ suite: 'suites/starter.yaml', suite_slug: 'starter' }));
    expect(starter.eligible).toBe(false);
    expect(starter.disabledReason).toBe('No measured value suite with a recorded sample yet.');

    const noSeed = evaluateValueStatementD6(makeRow({ sample_seed: null }));
    expect(noSeed.eligible).toBe(false);
    expect(noSeed.disabledReason).toBe('No recorded sample seed yet.');
    expect(noSeed.rows.row1Defined.ok).toBe(false);
  });

  it('D6 disables export when card.faithfulness (row 2) is missing or verdict (row 3) does not satisfy the claim', () => {
    const noFaithfulness = evaluateValueStatementD6(makeRow({ card_faithfulness: null }));
    expect(noFaithfulness.eligible).toBe(false);
    expect(noFaithfulness.rows.row1Defined.ok).toBe(true);
    expect(noFaithfulness.rows.row2Faithful.ok).toBe(false);
    expect(noFaithfulness.rows.row2Faithful.detail).toBe(NOT_MEASURED_YET);
    expect(noFaithfulness.rows.row3MeasuredMove.ok).toBe(true);
    expect(noFaithfulness.disabledReason).toBe('Needs grader agreement.');

    const inconclusive = evaluateValueStatementD6(
      makeRow({ verdict: 'no_detectable_change', card_verdict: 'inconclusive', card_better: 'false' })
    );
    expect(inconclusive.eligible).toBe(false);
    expect(inconclusive.rows.row3MeasuredMove.ok).toBe(false);
    expect(inconclusive.disabledReason).toContain('Inconclusive');

    const safeOnBetterClaim = evaluateValueStatementD6(
      makeRow({
        verdict: 'no_detectable_change',
        card_verdict: 'safe',
        card_better: 'false',
        pre_registered_claim: 'better',
      })
    );
    expect(safeOnBetterClaim.eligible).toBe(false);

    const safeOnSafeClaim = evaluateValueStatementD6(
      makeRow({
        verdict: 'no_detectable_change',
        card_verdict: 'safe',
        card_better: 'false',
        pre_registered_claim: 'safe',
        card_informative_tasks: '5 of 32',
      })
    );
    expect(safeOnSafeClaim.eligible).toBe(true);
    expect(safeOnSafeClaim.disabledReason).toBeNull();
    expect(safeOnSafeClaim.rows.row3MeasuredMove.detail).toContain('5 of 32 informative tasks');

    // F4.3 hard gate: Safe with < 5 informative tasks (or unrecorded) NEVER supports a value claim.
    const safeTooFewInformative = evaluateValueStatementD6(
      makeRow({
        verdict: 'no_detectable_change',
        card_verdict: 'safe',
        card_better: 'false',
        pre_registered_claim: 'safe',
        card_informative_tasks: '4 of 32',
      })
    );
    expect(safeTooFewInformative.eligible).toBe(false);
    expect(safeTooFewInformative.rows.row3MeasuredMove.ok).toBe(false);
    expect(safeTooFewInformative.disabledReason).toContain('4 of 32 informative tasks');
    expect(safeTooFewInformative.disabledReason).toContain(
      'fewer than 5 informative tasks never supports a value claim'
    );

    const safeMissingInformative = evaluateValueStatementD6(
      makeRow({
        verdict: 'no_detectable_change',
        card_verdict: 'safe',
        card_better: 'false',
        pre_registered_claim: 'safe',
        card_informative_tasks: null,
      })
    );
    expect(safeMissingInformative.eligible).toBe(false);
    expect(safeMissingInformative.rows.row3MeasuredMove.ok).toBe(false);
    expect(safeMissingInformative.disabledReason).toContain('no informative-task count recorded');
  });

  it('D6 enables export when rows 1-3 all have evidence, with row 4 either pending ("Not run yet") or confirmed', () => {
    const pending = evaluateValueStatementD6(makeRow());
    expect(pending.eligible).toBe(true);
    expect(pending.disabledReason).toBeNull();
    expect(pending.rows.row4Rollout.status).toBe('pending');
    expect(pending.rows.row4Rollout.detail).toBe('Not run yet');

    const confirmed = evaluateValueStatementD6(
      makeRow({ rollout_status: 'confirmed', rollout_summary: '2-week split: +4.8 pts on done rate' })
    );
    expect(confirmed.eligible).toBe(true);
    expect(confirmed.rows.row4Rollout.status).toBe('confirmed');
    expect(confirmed.rows.row4Rollout.detail).toBe('2-week split: +4.8 pts on done rate');
  });

  it('H1/H2/H3: prints "not recorded" for unrecorded judge & owner, "Not run yet" for rollout, "Planned detection chance", and always includes pass-rate exclusion', () => {
    const minimal = buildValueStatement(
      makeRow({
        card_faithfulness: null,
        planned_power: null,
        est_list_cost_per_success: null,
        measure_owner: null,
        sample_frame: null,
        sampled_sessions: null,
        eligible_sessions: null,
        judge_used: null,
        judge_version: null,
        judge_error: null,
        rollout_status: null,
        launch_mode: 'on_change',
        card_cross_time_caveat: 'true',
        sample_draws: '2',
        card_costs_more: 'costs more: +18% input tokens per trial',
      })
    );

    expect(minimal.measure.name).toBe('Pass rate (pass@1)');
    expect(minimal.measure.owner).toBe(NOT_RECORDED);
    expect(minimal.measure.definitionFromSuiteFallback).toBe(true);
    expect(minimal.measure.definitionSource).toBe(
      'Tests generated from your sessions (suites/customer-record-pii.yaml, digest abcdef123456)'
    );
    const minimalMd = formatValueStatementMarkdown(minimal);
    expect(minimalMd).toContain(
      '- Tests generated from your sessions (suites/customer-record-pii.yaml, digest abcdef123456)'
    );
    expect(minimalMd).not.toContain('Definition source:');
    expect(minimal.sample.frame).toBe(NOT_RECORDED);
    expect(minimal.sample.seed).toBe('seed-42 (2 draws)');
    expect(minimal.sample.shareCovered).toBe(NOT_MEASURED_YET);
    expect(minimal.verdict.plannedDetectionChance).toBe(NOT_MEASURED_YET);
    expect(minimal.verdict.costPerSolvedTask).toBe(NOT_MEASURED_YET);
    expect(minimal.graderReviewerAgreement).toBe(NOT_MEASURED_YET);
    // H2: absent judge fields print "not recorded" (never "Not used" unless judge_used === false).
    expect(minimal.judge.summary).toBe(NOT_RECORDED);
    expect(minimal.rollout.statusLabel).toBe('Pending');
    expect(minimal.rollout.detail).toBe('Not run yet');
    // H3 + 4c should #1: pass-rate exclusion present when owner and definition are unsourced.
    expect(minimal.notCovered).toContain(PASS_RATE_ONLY_EXCLUSION);
    expect(minimal.notCovered.some((x) => x.includes('Cross-time comparison against stored baseline'))).toBe(true);
    expect(minimal.notCovered.some((x) => x.includes('2 sample draws recorded'))).toBe(true);
    expect(minimal.notCovered.some((x) => x.includes('unknown, not $0'))).toBe(true);
    expect(minimal.notCovered.some((x) => x.includes('+18% input tokens per trial'))).toBe(true);
    expect(minimal.signOff.ownerLine).toBe('Owner: not recorded');

    // Explicit judge_used === false prints "Not used (deterministic verifiers only)".
    const explicitNoJudge = buildValueStatement(makeRow({ judge_used: false }));
    expect(explicitNoJudge.judge.summary).toBe('Not used (deterministic verifiers only)');
  });

  it('builds a full fixture statement with judge version/error, share covered, faithfulness, confirmed rollout, and clean 8-section Markdown export', () => {
    const doc = buildValueStatement(
      makeRow({
        measure_name: 'PII standard compliance',
        measure_owner: 'Data Protection',
        measure_definition_source: 'envs/prod/metrics/pii-standard.yaml',
        sample_frame: 'Offline-testable customer-record sessions (2026-11-15 to 2026-11-29 UTC)',
        sampled_sessions: 40,
        eligible_sessions: 200,
        judge_used: true,
        judge_version: 'judge-v1@sha256:99887766',
        judge_error: 'false pass 2.5%, false fail 5.0% (n=120 audit)',
        rollout_status: 'confirmed',
        rollout_summary: '2-week 50/50 split confirmed positive done-rate delta',
      })
    );

    expect(doc.d6.eligible).toBe(true);
    expect(doc.measure).toEqual({
      name: 'PII standard compliance',
      owner: 'Data Protection',
      definitionSource: 'envs/prod/metrics/pii-standard.yaml',
      definitionFromSuiteFallback: false,
    });
    expect(doc.sample.shareCovered).toBe('40 of 200 eligible sessions (20.0%)');
    expect(doc.verdict.deltaAndInterval).toBe('+5.7 points [+1.2, +10.1]');
    expect(doc.verdict.plannedDetectionChance).toBe('84%');
    expect(doc.graderReviewerAgreementSetups).toHaveLength(2);
    expect(doc.graderReviewerAgreement).toContain(
      'candidate: Grader vs reviewer: false passes 1/20 (95% CI 0.001–0.249), false fails 2/18 (95% CI 0.014–0.347), from 38 human answers'
    );
    expect(doc.graderReviewerAgreement).toContain(
      'current: Grader vs reviewer: false passes 0/20 (95% CI 0.000–0.168), false fails 1/20 (95% CI 0.001–0.249), from 40 human answers'
    );
    expect(doc.judge.summary).toBe(
      'Version: judge-v1@sha256:99887766; audited error: false pass 2.5%, false fail 5.0% (n=120 audit)'
    );
    expect(doc.rollout.statusLabel).toBe('Confirmed');

    const md = formatValueStatementMarkdown(doc);
    expect(md).toContain('# Value statement');
    expect(md).toContain('PII standard compliance');
    expect(md).toContain('Data Protection');
    expect(md).toContain('Definition source:** envs/prod/metrics/pii-standard.yaml');
    expect(md).toContain('40 of 200 eligible sessions (20.0%)');
    expect(md).toContain('- **Informative tasks:** 12 of 32');
    expect(md).toContain('- **Change and 95% interval (sampled tasks):** +5.7 points [+1.2, +10.1]');
    expect(md).toContain(
      '- **Interval scope:** The printed 95% interval estimates the pass-rate difference on the sampled tasks in this suite, not all unsampled work.'
    );
    expect(md).toContain(SAMPLED_TASKS_INTERVAL_EXCLUSION);
    expect(md).toContain('Planned detection chance:** 84%');
    expect(md).not.toContain('Achieved detection chance');
    expect(md).toContain(
      '- **candidate:** Grader vs reviewer: false passes 1/20 (95% CI 0.001–0.249), false fails 2/18 (95% CI 0.014–0.347), from 38 human answers'
    );
    expect(md).toContain(
      '- **current:** Grader vs reviewer: false passes 0/20 (95% CI 0.000–0.168), false fails 1/20 (95% CI 0.001–0.249), from 40 human answers'
    );
    expect(md).toContain('judge-v1@sha256:99887766');
    expect(md).toContain('## 7. What this claim does not cover');
    // 4c should #1: when both real owner and real definition are recorded, do not print the contradictory unsourced exclusion.
    expect(md).not.toContain(PASS_RATE_ONLY_EXCLUSION);
    expect(md).not.toContain('no measure owner or definition is recorded');
    expect(md).toContain('## 8. Sign-off');
  });

  it('selectPrimaryValueStatementRow never cherry-picks an older seeded run for a suite whose latest run has no seed', () => {
    const picked = selectPrimaryValueStatementRow([
      makeRow({ run_id: 'job-old', gated_at: '2026-12-01T00:00:00Z', sample_seed: 'seed-1' }),
      makeRow({ run_id: 'job-new', gated_at: '2026-12-05T00:00:00Z', sample_seed: null }),
    ]);
    expect(picked?.run_id).toBe('job-new');
    expect(evaluateValueStatementD6(picked).eligible).toBe(false);
  });

  it('M17 fixup: reports "N other value suites not shown" when multiple seeded value suites exist', () => {
    const sel = selectValueStatementSelection([
      makeRow({ suite: 'suites/alpha.yaml', suite_slug: 'alpha', run_id: 'job-a', gated_at: '2026-12-05T02:00:00Z' }),
      makeRow({ suite: 'suites/beta.yaml', suite_slug: 'beta', run_id: 'job-b', gated_at: '2026-12-05T01:00:00Z' }),
      makeRow({ suite: 'suites/gamma.yaml', suite_slug: 'gamma', run_id: 'job-c', gated_at: '2026-12-04T23:00:00Z' }),
      makeRow({
        suite: 'suites/unseeded.yaml',
        suite_slug: 'unseeded',
        run_id: 'job-u',
        gated_at: '2026-12-05T03:00:00Z',
        sample_seed: null,
      }),
    ]);
    expect(sel.primaryRow?.suite_slug).toBe('alpha');
    expect(sel.otherSeededSuitesCount).toBe(2);

    const doc = buildValueStatement(sel.primaryRow!, { otherSeededSuitesCount: sel.otherSeededSuitesCount });
    expect(doc.suiteLabel).toBe('alpha.yaml');
    expect(doc.otherSuitesNote).toBe('2 other value suites not shown');
    expect(formatValueStatementMarkdown(doc)).toContain('2 other value suites not shown');

    const singleOther = buildValueStatement(sel.primaryRow!, { otherSeededSuitesCount: 1 });
    expect(singleOther.otherSuitesNote).toBe('1 other value suite not shown');

    const noneOther = buildValueStatement(sel.primaryRow!);
    expect(noneOther.otherSuitesNote).toBeNull();
  });

  it('WP2.1 card.faithfulness parser (real producer shapes from faithfulness.label_of): accepts 0/0 as valid-and-unmeasured, handles no-failing-attempts fn=0/0, and sets row 2 label + no-threshold exclusion', () => {
    // 1) Exact pending producer output from test_faithfulness.py:267 -> valid=true, met=false, keeps per-setup "0 human answers"
    const pendingProducer =
      'setup=current;sampled=1;human=0;unsure=0;unanswered=1;automated=0;fp=0/0;fp_ci=na;fn=0/0;fn_ci=na';
    const parsedPending = parseFaithfulnessLabel(pendingProducer);
    expect(parsedPending.valid).toBe(true);
    expect(parsedPending.met).toBe(false);
    expect(parsedPending.setups).toHaveLength(1);
    const d6Pending = evaluateValueStatementD6(makeRow({ card_faithfulness: pendingProducer }));
    expect(d6Pending.eligible).toBe(false);
    expect(d6Pending.rows.row2Faithful.ok).toBe(false);
    expect(d6Pending.rows.row2Faithful.label).toBe('2. Grader agreement measured');
    expect(d6Pending.rows.row2Faithful.detail).toContain('0 human answers');
    expect(d6Pending.disabledReason).toBe('Needs grader agreement.');
    const pendingDoc = buildValueStatement(makeRow({ card_faithfulness: pendingProducer }));
    expect(pendingDoc.graderReviewerAgreementSetups).toHaveLength(1);
    expect(pendingDoc.graderReviewerAgreementSetups[0].line).toContain('0 human answers');

    // 2) Single setup answered while second setup is pending (0/0) -> valid=true, met=false
    const oneOfTwo =
      'setup=candidate;sampled=40;human=38;unsure=1;unanswered=1;automated=0;fp=1/20;fp_ci=0.001-0.249;fn=2/18;fn_ci=0.014-0.347' +
      ' | setup=current;sampled=40;human=0;unsure=0;unanswered=40;automated=0;fp=0/0;fp_ci=na;fn=0/0;fn_ci=na';
    const parsedOne = parseFaithfulnessLabel(oneOfTwo);
    expect(parsedOne.valid).toBe(true);
    expect(parsedOne.met).toBe(false);
    const d6One = evaluateValueStatementD6(makeRow({ card_faithfulness: oneOfTwo }));
    expect(d6One.eligible).toBe(false);
    expect(d6One.rows.row2Faithful.ok).toBe(false);
    expect(d6One.rows.row2Faithful.detail).toContain('false passes 1/20');
    expect(d6One.rows.row2Faithful.detail).toContain('0 human answers');

    // 3) Unanswered failing attempt (test_faithfulness.py:252: sampled=2, human=1, unanswered=1, fp=0/1, fn=0/0) -> NOT met
    const unansweredFailCell =
      'setup=candidate;sampled=2;human=1;unsure=0;unanswered=1;automated=0;fp=0/1;fp_ci=0.000-0.975;fn=0/0;fn_ci=na';
    const parsedUnansweredFail = parseFaithfulnessLabel(unansweredFailCell);
    expect(parsedUnansweredFail.valid).toBe(true);
    expect(parsedUnansweredFail.met).toBe(false);
    expect(evaluateValueStatementD6(makeRow({ card_faithfulness: unansweredFailCell })).eligible).toBe(false);

    // 4) Exact 2-setup producer output from test_faithfulness.py:261-264 where setup 2 had zero failing attempts (sampled=1, fp=1/1, fn=0/0) -> MET
    const noFailingAttemptsProducer =
      'setup=current;sampled=3;human=3;unsure=0;unanswered=0;automated=0;fp=0/2;fp_ci=0.000-0.842;fn=0/1;fn_ci=0.000-0.975' +
      ' | setup=skill:a_b_c;sampled=1;human=1;unsure=0;unanswered=0;automated=0;fp=1/1;fp_ci=0.025-1.000;fn=0/0;fn_ci=na';
    const parsedNoFail = parseFaithfulnessLabel(noFailingAttemptsProducer);
    expect(parsedNoFail.valid).toBe(true);
    expect(parsedNoFail.met).toBe(true);
    expect(parsedNoFail.setups[1].fnNoFailingAttempts).toBe(true);
    const noFailDoc = buildValueStatement(makeRow({ card_faithfulness: noFailingAttemptsProducer }));
    expect(noFailDoc.d6.eligible).toBe(true);
    expect(noFailDoc.graderReviewerAgreement).toContain(
      'skill:a_b_c: Grader vs reviewer: false passes 1/1 (95% CI 0.025–1.000), false fails: no failing attempts to check, from 1 human answer'
    );
    expect(noFailDoc.notCovered).toContain(NO_AGREEMENT_THRESHOLD_EXCLUSION);
    expect(formatValueStatementMarkdown(noFailDoc)).toContain(NO_AGREEMENT_THRESHOLD_EXCLUSION);

    // 5) Both setups answered with fp and fn measured -> MET (no numeric bar applied)
    const parsedBoth = parseFaithfulnessLabel(WP21_BOTH_ANSWERED);
    expect(parsedBoth.valid).toBe(true);
    expect(parsedBoth.met).toBe(true);
    const d6Both = evaluateValueStatementD6(makeRow({ card_faithfulness: WP21_BOTH_ANSWERED }));
    expect(d6Both.eligible).toBe(true);
    expect(d6Both.rows.row2Faithful.ok).toBe(true);
    expect(d6Both.rows.row2Faithful.label).toBe('2. Grader agreement measured');
    expect(d6Both.rows.row2Faithful.detail).toContain(
      'Grader vs reviewer: false passes 1/20 (95% CI 0.001–0.249), false fails 2/18 (95% CI 0.014–0.347), from 38 human answers'
    );

    // 6) Non-producer syntax (fp=na or arbitrary prose) fails closed -> valid=false, met=false
    expect(
      parseFaithfulnessLabel(
        'setup=current;sampled=1;human=0;unsure=0;unanswered=1;automated=0;fp=na;fp_ci=na;fn=na;fn_ci=na'
      ).valid
    ).toBe(false);
    expect(parseFaithfulnessLabel('37/40 agreed (92.5%)').met).toBe(false);
    expect(evaluateValueStatementD6(makeRow({ card_faithfulness: '37/40 agreed (92.5%)' })).eligible).toBe(false);

    // 7) S4: cutoff=mismatch fails closed, hides fp/fn figures, and explains why
    const cutoffMismatch =
      'setup=candidate;sampled=40;human=34;unsure=3;unanswered=3;automated=0;fp=2/20;fp_ci=0.01-0.32;fn=1/14;fn_ci=0.00-0.34;cutoff=mismatch;levels=18/9/5/2';
    const parsedMismatch = parseFaithfulnessLabel(cutoffMismatch);
    expect(parsedMismatch.valid).toBe(true);
    expect(parsedMismatch.met).toBe(false);
    const d6Mismatch = evaluateValueStatementD6(makeRow({ card_faithfulness: cutoffMismatch }));
    expect(d6Mismatch.eligible).toBe(false);
    expect(d6Mismatch.rows.row2Faithful.ok).toBe(false);
    expect(d6Mismatch.rows.row2Faithful.detail).toContain('hidden because the measurement cutoff does not match');
    expect(d6Mismatch.rows.row2Faithful.detail).not.toContain('2/20');
    expect(d6Mismatch.rows.row2Faithful.detail).not.toContain('1/14');
    expect(d6Mismatch.rows.row2Faithful.detail).not.toContain('0.01');
    expect(d6Mismatch.rows.row2Faithful.detail).not.toContain('false passes');
    expect(d6Mismatch.rows.row2Faithful.detail).not.toContain('false fails');

    // 8) M17 11:38Z / Design-E8 v3.8: whole-label `faithfulness=unavailable:<reason>`
    const unavailableLabel = 'faithfulness=unavailable:hmac_secret_missing';
    const parsedUnavailable = parseFaithfulnessLabel(unavailableLabel);
    expect(parsedUnavailable).toEqual({
      valid: true,
      met: false,
      setups: [],
      unavailableReason: 'hmac_secret_missing',
    });
    const d6Unavailable = evaluateValueStatementD6(makeRow({ card_faithfulness: unavailableLabel }));
    expect(d6Unavailable.eligible).toBe(false);
    expect(d6Unavailable.rows.row2Faithful.ok).toBe(false);
    expect(d6Unavailable.rows.row2Faithful.detail).toBe("Grader agreement unavailable (the review key isn't set up).");
    expect(d6Unavailable.disabledReason).toBe("Grader agreement unavailable (the review key isn't set up).");
    expect(d6Unavailable.rows.row2Faithful.detail.toLowerCase()).not.toContain('not measured yet');

    const unavailableDoc = buildValueStatement(makeRow({ card_faithfulness: unavailableLabel }));
    expect(unavailableDoc.graderReviewerAgreement).toBe("Grader agreement unavailable (the review key isn't set up).");
    const unavailExclusion = unavailableDoc.notCovered.find((entry) =>
      entry.startsWith('Independent human grader-reviewer agreement')
    );
    expect(unavailExclusion).toBe(
      "Independent human grader-reviewer agreement (unavailable: the review key isn't set up)."
    );
    expect(unavailExclusion).not.toContain(').)');
    expect(formatValueStatementMarkdown(unavailableDoc)).toContain(
      "Grader agreement unavailable (the review key isn't set up)."
    );

    // Generic fallback reason formatting (underscores -> spaces)
    const parsedGenericUnavail = parseFaithfulnessLabel('faithfulness=unavailable:meta_table_unreadable');
    expect(parsedGenericUnavail).toEqual({
      valid: true,
      met: false,
      setups: [],
      unavailableReason: 'meta_table_unreadable',
    });
    const d6GenericUnavail = evaluateValueStatementD6(
      makeRow({ card_faithfulness: 'faithfulness=unavailable:meta_table_unreadable' })
    );
    expect(d6GenericUnavail.rows.row2Faithful.ok).toBe(false);
    expect(d6GenericUnavail.rows.row2Faithful.detail).toBe('Grader agreement unavailable (meta table unreadable).');
  });

  it('prints unweighted pass rate cleanly on post-switch rows and explicitly labels weighted_legacy rows (Job 12)', () => {
    const unweightedDoc = buildValueStatement(
      makeRow({ pass_at_1: 0.68, baseline_pass_at_1: 0.64, delta: 0.04, pass_at_1_basis: 'unweighted' })
    );
    expect(unweightedDoc.verdict.passRateComparison).toBe('68% vs 64% baseline');
    expect(unweightedDoc.verdict.passRateComparison).not.toContain('older gate');

    const legacyDoc = buildValueStatement(
      makeRow({ pass_at_1: 0.75, baseline_pass_at_1: 0.7333, delta: 0.02, pass_at_1_basis: 'weighted_legacy' })
    );
    expect(legacyDoc.verdict.passRateComparison).toContain('work-type weighted (older gate)');
    expect(legacyDoc.verdict.passRateComparison).toContain('delta and interval use unweighted per-task mean');
    expect(formatValueStatementMarkdown(legacyDoc)).toContain('work-type weighted (older gate)');
  });
});
