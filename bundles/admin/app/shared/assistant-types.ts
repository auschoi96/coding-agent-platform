// Shared TypeScript interfaces for the M17 Phase 2 In-App Kit Assistant (PR-7b runtime, PR-8 tools, PR-9 UI).

export interface AssistantPageContext {
  pathname: string;
  studio?: 'new' | { studyId: string; revision: number; step: number };
  changeId?: string | null;
  exampleId?: string | null;
  runId?: string | null;
}

export const ASSISTANT_DRAFT_ACTIONS = [
  'adopt',
  'promote_baseline',
  'edit_inputs',
  'set_harness_models',
  'edit_coding_agent_config',
  'offer_system_ai_model',
  'edit_prices',
  'edit_eval_suite',
  'draft_skill_version',
  'draft_benchmark_task',
  'draft_environment_image',
  'stage_byo_study_config',
  'add_model_service',
  'rollback_part',
] as const;

import type { StudyIntakeProposal, StudyStepProposal } from './study-types';

export type AssistantDraftAction = (typeof ASSISTANT_DRAFT_ACTIONS)[number];

export const PRICES_UNKNOWN_NOTE = 'Unpriced models remain unknown (never $0).';

export const GATE_WEAKENING_PREFIX = 'This weakens the gate:';

export type InputEditOpName = 'add' | 'set' | 'delete' | 'add_unique' | 'remove';

export interface InputEditDiffLine {
  file: string;
  path: string;
  op: InputEditOpName;
  oldValue: unknown;
  newValue: unknown;
  accessImpact: boolean;
}

export interface SkillOverlayFilePreview {
  path: string;
  bytes: number;
  sha256: string;
  content: string;
}

export interface PreviousSkillVersionDiff {
  baseVersion: number;
  unifiedDiff: string;
}

export const KIT_YAML_COMMENTS_DROP_NOTICE = "kit.yaml's comments will be dropped by this edit";
export const HARNESS_SETTING_UNTESTED_WARNING = 'The kit has not tested this setting.';
export const HARNESS_TRACING_METASTORE_WARNING =
  "Tracing requires a metastore admin's workspace tracing configuration.";
export const SMART_DEFAULTS_ACCOUNT_ADMIN_WARNING = 'Creating the budget itself requires a Databricks Account Admin.';
export const MCP_ADD_MDM_CAVEAT =
  'MDM machines will not get this server until the package is rebuilt from policies/codex/<env>/requirements.toml.';
export const MCP_KILL_MDM_CAVEAT =
  'MDM machines keep allowing this server until the package is rebuilt from policies/codex/<env>/requirements.toml.';

export const MCP_ADD_WARNINGS: readonly string[] = [
  "Tools from this MCP server load into every developer's sessions (context window & tool-surface impact).",
  'Some system.ai servers are third-party connectors each developer signs in to individually.',
  'A system.ai server is open to every account user unless system.ai is locked down.',
  MCP_ADD_MDM_CAVEAT,
];

export const OFFER_SYSTEM_AI_WARNINGS: readonly string[] = [
  "The kill switch can't stop it.",
  'It has no kit rate limit.',
  'Every account user with system.ai access can call it anyway.',
  "The kit hasn't tested a direct entry in a client list.",
];

export const OFFER_SYSTEM_AI_ACK_LABEL = 'I understand these 4 risks and want to offer this system.ai model directly';

export const SKILL_UC_PUBLISH_NOTICE =
  "Drafting stages the skill in the change set. Once approved and applied, publish from the applied inputs' digest shown on the Change sets page after apply (if your installed kit includes automatic skill publishing in cap-deploy apply, this happens automatically during apply; otherwise run the fallback commands below).";

export function buildSkillPublishCommands(
  catalog: string,
  schema: string,
  skillName: string,
  version: number,
  env = '<env>',
  digest = '<applied_digest>'
): string[] {
  const volumeDir = `dbfs:/Volumes/${catalog}/cap_ops/inputs/${env}/${digest}/skills/${skillName}/v${version}/${skillName}`;
  return [
    `databricks ai-gateway create-skill schemas/${catalog}.${schema} ${skillName}-v${version} -o json | jq -r .name`,
    `databricks fs cp -r --overwrite ${volumeDir} dbfs:/Skills/${catalog}/${schema}/${skillName}-v${version}; echo "upload exit: $?"`,
    `databricks ai-gateway finalize-skill skills/${catalog}.${schema}.${skillName}-v${version} -o json | jq -c '{name, bundle_name, description}'`,
  ];
}

export const SKILL_ROLLOUT_CAVEATS = [
  SKILL_UC_PUBLISH_NOTICE,
  'Default Storage catalogs: Unity Catalog skill upload fails with HTTP 501 on Default Storage catalogs; customer-managed catalog storage is required.',
  'Reader grants & MDM machines: Terraform grants `USE_SCHEMA` and `READ_VOLUME` on `cap_skills_stable` and `cap_skills_beta` only to `model_service_users` and `cap-probe`, and skills do not reach MDM-managed machines (non-MDM machines install them on the next `ug configure`).',
] as const;

export interface PendingDraftProposal {
  proposalToken: string;
  action: AssistantDraftAction;
  displayAction?: string;
  changeId: string;
  summary: string;
  touchesAccess: boolean;
  isSafetyControl?: boolean;
  requiresRiskAcknowledgement?: boolean;
  warnings?: string[];
  params: Record<string, unknown>;
  diffLines?: InputEditDiffLine[];
  overlayFiles?: SkillOverlayFilePreview[];
  previousVersionDiff?: PreviousSkillVersionDiff | null;
  publishNotice?: string;
  publishCommands?: string[];
  caveats?: string[];
  kitYamlHasComments?: boolean;
  gateWeakeningWarnings?: string[];
  hasInvisibleUnicode?: boolean;
  requiresFallbackCompatibilityAck?: boolean;
  installedDigest?: string;
  baseRelease?: string;
  expiresAt: string;
}

export interface AssistantUsageTotals {
  inputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  estimatedUsd: number | null;
  priceStatus: 'fitted' | 'unknown';
}

export interface AssistantToolEvent {
  toolName: string;
  kind: 'read' | 'draft_proposal' | 'subagent';
  subagentType?: string | null;
  ok: boolean;
  durationMs?: number;
  truncated?: boolean;
}

export interface StudyTaskFilesProposal {
  studyId: string;
  expectedRevision: number;
  taskSlug: string;
  files: Array<{ path: string; content: string }>;
}

export interface AssistantMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: string;
  toolEvents?: AssistantToolEvent[];
  pendingDrafts?: PendingDraftProposal[];
  studyProposals?: StudyStepProposal[];
}

export interface AssistantSessionSummary {
  sessionId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  usage: AssistantUsageTotals;
}

export type AssistantSessionDetail = AssistantSessionSummary & {
  messages: AssistantMessage[];
};

export type AssistantSseEvent =
  | { type: 'session'; sessionId: string; title: string; createdAt: string; expiresAt: string }
  | { type: 'delta'; text: string }
  | { type: 'tool'; event: AssistantToolEvent }
  | { type: 'subagent'; subagentType: string; status: 'started' | 'completed' | 'denied'; description?: string }
  | { type: 'draft_proposal'; proposal: PendingDraftProposal }
  | { type: 'study_intake_proposal'; proposal: StudyIntakeProposal }
  | { type: 'study_step_proposal'; proposal: StudyStepProposal }
  | { type: 'study_task_proposal'; proposal: StudyTaskFilesProposal }
  | { type: 'usage'; usage: AssistantUsageTotals }
  | { type: 'done'; sessionId: string; message: AssistantMessage; usage: AssistantUsageTotals }
  | { type: 'error'; error: string; status?: number; nextAction?: string };
