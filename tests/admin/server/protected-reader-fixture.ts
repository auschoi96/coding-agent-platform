import type { StudyClaimsMatrix } from '@app/shared/study-types';

export function protectedMatrix(suite: string, claimId: string): StudyClaimsMatrix {
  return {
    suite_name: suite,
    measurement_mode: 'pilot',
    sealed_suite_digest: 'c'.repeat(64),
    rows: Array.from({ length: 7 }, (_, i) => ({
      claim_id: claimId,
      claims_covered: [claimId],
      task_slug: 'orders-' + i,
      origin: 'uploaded',
      work_type: 'reports',
      prompt_goal: 'Count orders for day ' + i,
      gating_reward_rule: 'answer_correct == 1',
      required_metrics: ['answer_correct'],
      report_only_metrics: [],
      protected_answer: {
        question_id: 'day-' + i,
        answer_type: 'integer',
        decimals: 0,
        source_digest: 'a'.repeat(64),
      },
    })),
  };
}
