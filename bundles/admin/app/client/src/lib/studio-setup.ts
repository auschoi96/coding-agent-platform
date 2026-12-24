import { createContext } from 'react';
import type { ConfigView } from '../../../shared/cc-types';
import { BENCHMARK_SAFE_ID_RE } from '../../../shared/benchmark-types';
import type { StudyArmsPlan, StudySpecRevision } from '../../../shared/study-types';

export function setupSuiteUrl(study: StudySpecRevision, target?: string) {
  const root = '/api/cc/benchmarks/suites';
  const path = study.claims_matrix?.suite_name;
  const name = path
    ?.split('/')
    .pop()
    ?.replace(/\.yaml$/, '');
  if (!target || !name || !BENCHMARK_SAFE_ID_RE.test(name) || path !== 'envs/' + target + '/suites/' + name + '.yaml')
    return root;
  return root + '?studySuite=' + encodeURIComponent(name);
}

// Only the configuration panel for the open revision can claim the conversation.
// The review panel and lock button consume the same, unsaved proposal.
export const ChatSetup = createContext<{
  scope: string;
  register: (scope: string | null) => void;
  plan?: StudyArmsPlan;
  working: boolean;
  otherEdit: boolean;
  dismiss: () => void;
  editCriteria?: () => void;
} | null>(null);

// The broker checks the resolved Job arguments. Catch a plain rename or a
// tool already published to both setups earlier, before locking the study.
export function unchangedSetup(plan: StudyArmsPlan, config?: Pick<ConfigView, 'skills' | 'mcpServers'> | null) {
  const base = plan.job_key === 'cap_harbor_codex' ? 'codex' : 'claude-code';
  const model = (name?: string | null) => name?.trim().replace(/^(anthropic|openai)\//, '');
  function sameTools(changes: string | undefined, published?: string[]) {
    const names =
      changes
        ?.split(',')
        .map((s) => s.trim())
        .filter(Boolean) ?? [];
    return (
      !names.length ||
      (plan.shipped_components !== 'none' &&
        Array.isArray(published) &&
        names.length === published.length &&
        new Set(names).size === names.length &&
        names.every((n) => published.includes(n)))
    );
  }
  return plan.arms.find(
    (a) =>
      (!a.agent || a.agent === base) &&
      a.kind !== 'command' &&
      (!model(a.model) || model(a.model) === model(plan.current_model)) &&
      !a.runtime_image &&
      sameTools(a.skills, config?.skills) &&
      sameTools(a.mcp_servers, config?.mcpServers) &&
      ![a.variant, a.subagents_dir, a.instructions_file, a.claude_dropins_dir, a.command_argv_json].some((v) =>
        v?.trim()
      )
  )?.name;
}
