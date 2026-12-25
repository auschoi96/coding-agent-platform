import { it, expect } from 'vitest';
import { makeCalibratedStudy, makeReceipt, SUITE_DIGEST } from '../shared/study-launch-fixture';
import { launchPreview } from '@app/server/terminal-launch';

it('terminal previews share web checks, preserve the setup and cannot confirm anything', () => {
  const study = makeCalibratedStudy();
  const before = JSON.stringify(study);
  const planned = launchPreview(study, [makeReceipt()], 'demo_cat', 'measurement', undefined);
  expect(planned.request).toMatchObject({
    action_name: 'launch_eval_run',
    studio_once: true,
    params: {
      study_run_kind: 'measurement',
      study_suite_digest: SUITE_DIGEST,
      attempts: study.arms_plan?.attempts,
      n_concurrent: study.arms_plan?.n_concurrent,
      arms: [{ name: 'candidate-skill' }],
    },
  });
  expect(planned).not.toHaveProperty('confirm_token');
  expect(launchPreview(study, [], 'demo_cat', 'calibration', '4')).toMatchObject({
    control: { files: [{ relPath: 'instructions/CLAUDE.md' }] },
    request: {
      studio_once: true,
      params: {
        n_concurrent: 4,
        arms: [
          { name: 'aa-null' },
          { name: 'known-bad', instructions_file: expect.stringMatching(/^\/Volumes\/demo_cat\//) as string },
        ],
      },
    },
  });
  expect(launchPreview(study, [], 'demo_cat', 'known_answer', undefined).request).toMatchObject({
    action_name: 'launch_known_answer',
    studio_once: true,
  });
  expect(() => launchPreview(study, [], 'demo_cat', 'measurement', undefined)).toThrow();
  expect(() => launchPreview(study, [makeReceipt()], 'demo_cat', 'measurement', '2')).toThrow();
  expect(() => launchPreview({ ...study, status: 'archived' }, [], 'demo_cat', 'calibration', undefined)).toThrow();
  expect(JSON.stringify(study)).toBe(before);
});
