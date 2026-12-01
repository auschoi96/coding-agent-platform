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

export interface PendingDraftProposal {
  proposalToken: string;
  action: AssistantDraftAction;
  displayAction?: string;
  changeId: string;
  summary: string;
  touchesAccess: boolean;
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
