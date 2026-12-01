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
  | 'edit_coding_agent_config'
  | 'offer_system_ai_model'
  | 'edit_prices'
  | 'edit_eval_suite';

export const PRICES_UNKNOWN_NOTE = 'Unpriced models remain unknown (never $0).';

export const GATE_WEAKENING_PREFIX = 'This weakens the gate:';

export type InputEditOpName = 'set' | 'delete' | 'add_unique' | 'remove';

export interface InputEditDiffLine {
  file: string;
  path: string;
  op: InputEditOpName;
  oldValue: unknown;
  newValue: unknown;
  accessImpact: boolean;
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
  kitYamlHasComments?: boolean;
  gateWeakeningWarnings?: string[];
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
