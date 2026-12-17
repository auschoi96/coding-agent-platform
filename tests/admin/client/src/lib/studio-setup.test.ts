import { expect, it } from 'vitest';
import { unchangedSetup } from '@/lib/studio-setup';
import type { StudyArmsPlan } from '@app/shared/study-types';
const current: StudyArmsPlan = {
  job_key: 'cap_harbor_regression',
  current_model: 'anthropic/demo.models.primary',
  attempts: 5,
  arms: [],
};
const config = { skills: [], mcpServers: ['system.ai.genie_one_mcp'] };
it('allows measuring the published agent on its own, and catches a renamed copy', () => {
  expect(unchangedSetup({ ...current, baseline_only: true }, config)).toBeUndefined();
  expect(
    unchangedSetup(
      { ...current, arms: [{ name: 'renamed', agent: 'claude-code', model: 'demo.models.primary' }] },
      config
    )
  ).toBe('renamed');
});
it('distinguishes a tool already on both setups from an isolated tool and unknown evidence', () => {
  const plan = { ...current, arms: [{ name: 'genie', mcp_servers: config.mcpServers[0] }] };
  expect(unchangedSetup(plan, config)).toBe('genie');
  expect(unchangedSetup({ ...plan, shipped_components: 'none' }, config)).toBeUndefined();
  expect(unchangedSetup(plan, null)).toBeUndefined();
  expect(
    unchangedSetup({ ...current, arms: [{ name: 'new-model', model: 'anthropic/demo.models.new' }] }, config)
  ).toBeUndefined();
});
