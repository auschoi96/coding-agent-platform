// Shared TypeScript interfaces for the M17 Phase 2 In-App Kit Assistant (PR-7b runtime, PR-8 tools, PR-9 UI).

export interface AssistantPageContext {
  pathname: string;
  changeId?: string | null;
  exampleId?: string | null;
  runId?: string | null;
}

export type AssistantDraftAction =
  | 'adopt'
  | 'promote_baseline'
  | 'edit_inputs'
  | 'set_harness_models'
  | 'draft_skill_version';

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
  'Default Storage catalogs (gap 41): Unity Catalog skill upload fails with HTTP 501 on Default Storage catalogs; customer-managed catalog storage is required.',
  'Reader grants & MDM machines (gap 62): Terraform grants `USE_SCHEMA` and `READ_VOLUME` on `cap_skills_stable` and `cap_skills_beta` only to `model_service_users` and `cap-probe`, and skills do not reach MDM-managed machines (non-MDM machines install them on the next `ug configure`).',
] as const;

export interface PendingDraftProposal {
  proposalToken: string;
  action: AssistantDraftAction;
  displayAction?: string;
  changeId: string;
  summary: string;
  touchesAccess: boolean;
  params: Record<string, unknown>;
  diffLines?: InputEditDiffLine[];
  overlayFiles?: SkillOverlayFilePreview[];
  previousVersionDiff?: PreviousSkillVersionDiff | null;
  publishNotice?: string;
  publishCommands?: string[];
  caveats?: string[];
  kitYamlHasComments?: boolean;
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

export interface AssistantMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: string;
  toolEvents?: AssistantToolEvent[];
  pendingDrafts?: PendingDraftProposal[];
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
  | { type: 'usage'; usage: AssistantUsageTotals }
  | { type: 'done'; sessionId: string; message: AssistantMessage; usage: AssistantUsageTotals }
  | { type: 'error'; error: string; status?: number; nextAction?: string };
