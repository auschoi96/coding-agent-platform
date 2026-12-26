import {
  canonicalJsonStringify,
  validateStudyCardInput,
  type StudySpecRevision,
  type StudyValueCard,
} from '../../../shared/study-types';
import { FORBIDDEN_UNICODE_RE, MAX_METRIC_DESCRIPTION_CHARS } from '../../../shared/metric-spec-contract';
import { plannedMetrics } from '../../../shared/studio-metrics';
import {
  validateStep2Client,
  validateStep3ValueCardClient,
  validateStep4MetricsClient,
  validateStep5ClaimsMatrixClient,
} from './studies';

// Keep the original experiment and the order linking each criterion to a named check.
// The customer can clarify the business decision or target in review. Keep the
// denominator fixed when the edit is limited to the saved criteria.
function criteriaStructure(card: StudyValueCard) {
  return canonicalJsonStringify({
    ...card,
    business_outcome: card.business_outcome?.primary_cases,
    non_productivity_caveat: '',
    claims: card.claims.map((claim) => ({ ...claim, claim_text: '', ground_truth_ref: '', falsifier_rule: '' })),
  });
}

type Revision =
  | {
      patch: { value_card: StudyValueCard } & Partial<Pick<StudySpecRevision, 'purpose_brief' | 'metrics'>>;
      problem?: never;
    }
  | { problem: string; patch?: never };

export function criteriaRevision(study: StudySpecRevision, proposed: StudyValueCard): Revision {
  const { value_card: before, metrics, claims_matrix: matrix, purpose_brief: brief } = study;
  if (!before || study.status !== 'draft' || study.value_card_digest || study.study_lock_digest)
    return { problem: 'Only an unlocked draft can accept changes to the saved design.' };
  const linked = Boolean(metrics?.length || matrix?.rows.length);
  for (const claim of proposed.claims) {
    if (!claim.claim_text.trim() || !claim.falsifier_rule.trim() || !claim.ground_truth_ref.trim())
      return { problem: `Complete the pass condition, failure case and independent check for ${claim.claim_id}.` };
    if (linked && Array.from(claim.claim_text.trim()).length > MAX_METRIC_DESCRIPTION_CHARS)
      return {
        problem: `Shorten the pass condition for ${claim.claim_id} to ${MAX_METRIC_DESCRIPTION_CHARS} characters or fewer. Put extra detail in the independent check.`,
      };
    if (linked && FORBIDDEN_UNICODE_RE.test(claim.claim_text.trim()))
      return { problem: `Use a single line of plain text for the pass condition for ${claim.claim_id}.` };
  }
  const normalized = validateStudyCardInput({
    ...(before.business_outcome && { business_outcome: before.business_outcome }),
    ...proposed,
  });
  if (!normalized.ok || !validateStep3ValueCardClient(proposed).ok)
    return { problem: 'Check the wording for sensitive details, unsupported claims and invalid values before saving.' };
  const card = normalized.value;
  if (!linked) return { patch: { value_card: card } };
  if (before.planned_attempts !== card.planned_attempts)
    return { problem: 'The attempt count changed. Keep the saved attempt count to update just the wording.' };
  if (criteriaStructure(before) !== criteriaStructure(card))
    return {
      problem:
        'This changes the criteria or scoring structure of the saved design. Keep the same criteria, order, targets and evidence sources.',
    };
  if (before.non_productivity_caveat && !card.non_productivity_caveat)
    return { problem: 'The proposal removes the limits of the saved design. Restore them before saving.' };
  const mismatch = {
    problem:
      'The checks and cases in the saved design do not match the criteria one to one. Review their links in Manual setup before changing the wording.',
  };
  if (
    study.subject.subject_kind !== 'workflow' ||
    !study.subject.redaction_checked ||
    study.subject.byo_runtime ||
    !brief ||
    !metrics?.length ||
    !matrix?.rows.length ||
    metrics.length !== before.claims.length ||
    metrics.length !== brief.pillars.length
  )
    return mismatch;
  const claimsByMetric = new Map<string, string>();
  for (const [i, metric] of metrics.entries()) {
    const pillar = brief.pillars[i];
    if (
      metric.source !== 'tests' ||
      metric.description !== before.claims[i].claim_text ||
      metric.name !== pillar.title ||
      metric.description !== pillar.description
    )
      return mismatch;
    claimsByMetric.set(metric.name, before.claims[i].claim_id);
  }
  for (const row of matrix.rows) {
    const required = row.required_metrics;
    if (row.origin !== 'uploaded' || row.proof_status || row.lookup)
      return {
        problem:
          'The saved design includes verified, lookup or imported cases. Review those cases in Manual setup before changing the criteria.',
      };
    if (!required || !plannedMetrics(row, metrics)) return mismatch;
    const names = [...required, ...row.report_only_metrics];
    if (
      row.claims_covered.length !== names.length ||
      row.claim_id !== claimsByMetric.get(required[0]) ||
      names.some((name) => !row.claims_covered.includes(claimsByMetric.get(name) ?? ''))
    )
      return mismatch;
  }
  const updated = {
    value_card: card,
    metrics: metrics.map((metric, i) => ({ ...metric, description: card.claims[i].claim_text })),
    purpose_brief: {
      ...brief,
      pillars: brief.pillars.map((pillar, i) => ({ ...pillar, description: card.claims[i].claim_text })),
    },
  };
  if (
    validateStep2Client(updated.purpose_brief).ok &&
    validateStep4MetricsClient(updated.metrics).ok &&
    validateStep5ClaimsMatrixClient(matrix, card, updated.metrics).ok
  )
    return { patch: updated };
  return {
    problem: 'Review the saved design in Manual setup. The updated checks could not be validated against its cases.',
  };
}
