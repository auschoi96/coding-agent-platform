// Shapes the app's own routes (/api/cc/*) return; server/kit.ts builds them and the pages read them.

export interface KitEnv {
  catalog: string;
  kitFolder: string;
  target: string;
  probeAppId: string;
  evalAppId?: string;
  workspaceId?: string;
  reviewersGroup?: string;
  workspaceUrl: string;
}

export interface AgentView {
  agent: string;
  source: string;
  models: string[];
  location: string | null;
  defaults: Record<string, string>;
}

export interface ConfigView {
  updateTime: string | null;
  updatedUserId: string | null;
  specVersion: string | null;
  defaultAgent: string | null;
  agents: AgentView[];
  mcpServers: string[];
  skills: string[];
  otherFields: string[];
}

export interface BundleView {
  bundle: string;
  deployed: boolean;
  error: string | null;
  seq: number | null;
  timestamp: string | null;
  cliVersion: string | null;
  commit: string | null;
  branch: string | null;
  originUrl: string | null;
  // "<type>.<key>" → ID, e.g. "dashboards.t0", "jobs.cap_harbor_regression", "experiments.cap_evals".
  ids: Record<string, string>;
}

export interface ServiceView {
  name: string;
  owner: string | null;
  comment: string | null;
  destinations: string[];
  fallbacks: string[];
  rateLimits: { key: string; principal: string | null; requests: string | null; period: string | null }[];
  apiTypes: string[];
  capabilities: string[];
  // Who can call the service besides its owner: EXECUTE or ALL_PRIVILEGES, granted on it or inherited from its schema or catalog.
  callers: { principal: string; privilege: string; inheritedFrom: string | null }[];
  error: string | null;
}

export interface ServicesResponse {
  services: ServiceView[];
  // application ID → display name, for the kit's own service principals.
  principals: Record<string, string>;
}

export interface ContextView extends KitEnv {
  user: string | null;
  studioConversation?: boolean;
}

export type ViewerReadinessCheckStatus = 'granted' | 'missing' | 'unverified';

export type ViewerReadinessCheckId =
  | 'app_permission'
  | 'warehouse_permission'
  | 'kit_folder_permission'
  | 'obs_readers';

export interface ViewerReadinessCheck {
  id: ViewerReadinessCheckId;
  label: string;
  status: ViewerReadinessCheckStatus;
  detail: string;
  exactRemediation: string | null;
}

export interface ViewerReadinessResponse {
  principal: string;
  ready: boolean | 'partial';
  checks: ViewerReadinessCheck[];
  homeFolderWarning: boolean;
  homeFolderWarningMessage: string | null;
}
