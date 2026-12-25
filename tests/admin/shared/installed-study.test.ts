import { expect, it } from 'vitest';
import { ENV_NAME_RE } from '@app/server/input-edits';
import { reusedSuite } from '@app/shared/installed-study';

it.each(['prod', 'x'.repeat(32), 'x'.repeat(33), 'Prod', '1test', 'a_b', '../prod'])(
  'only infers canonical workspace targets for unstamped copies (%s)',
  (target) => {
    const suite_name = 'envs/' + target + '/suites/original.yaml';
    const study = { study_id: 'copy', claims_matrix: { suite_name, rows: [] } };
    expect(reusedSuite(study)).toBe(ENV_NAME_RE.test(target) ? suite_name : undefined);
    expect(reusedSuite({ ...study, study_id: 'original' })).toBeUndefined();
    expect(study.claims_matrix).not.toHaveProperty('reused_suite');
  }
);

it('preserves the source stamp after a verified copy switches to its own path', () => {
  const source = 'envs/prod/suites/original.yaml';
  const matrix = { suite_name: 'envs/prod/suites/copy.yaml', reused_suite: source, rows: [] };
  expect(reusedSuite({ study_id: 'copy', claims_matrix: matrix })).toBe(source);
});
