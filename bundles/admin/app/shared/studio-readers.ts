import { READER_ARM, STUDIO_MCP_SERVER, STUDIO_MCP_TOOLS } from './studio-arm-pins';
import type { StudyArmsPlan, StudySpecRevision } from './study-types';

// This is the entire client projection. Workspace identity IDs, credential
// names, probe queries, and protected objects stay out of the browser and chat.
export type ReaderSide = {
  label: string;
  mode: 'existing' | 'temporary';
  catalog: string;
  objects: number;
};

export type ReaderGrant = 'warehouse' | 'catalog' | 'schema' | 'model';

export interface ReaderReview {
  studyId: string;
  revision: number;
  state:
    | 'missing'
    | 'unavailable'
    | 'expired'
    | 'changed'
    | 'available'
    | 'approved'
    | 'preparing'
    | 'checking'
    | 'running'
    | 'cleaning'
    | 'released'
    | 'attention'
    | 'blocked';
  pair?: string;
  readers?: [ReaderSide, ReaderSide];
  plan?: StudyArmsPlan;
  suite?: string;
  warehouse?: string;
  expiresAt?: number;
  minutes?: number;
  seconds?: number;
  needed?: [ReaderGrant[], ReaderGrant[]];
  handoff?: string;
  registration?: { workspace: string; warehouse: string; model: string; suite: string };
  issue?:
    | 'reader'
    | 'warehouse'
    | 'model'
    | 'tools'
    | 'isolation'
    | 'access'
    | 'approval'
    | 'cleanup'
    | 'timeout'
    | 'handoff';
}

export const READER_PERMISSIONS = [
  'CAN_USE on the SQL warehouse',
  'USE CATALOG on the kit catalog',
  'USE SCHEMA on cap_gateway',
  'EXECUTE on the selected model service through the approved model group',
] as const;

export type ReaderStudy = Pick<
  StudySpecRevision,
  | 'study_id'
  | 'revision_num'
  | 'study_lock_digest'
  | 'purpose_brief'
  | 'claims_matrix'
  | 'arms_plan'
  | 'value_card'
  | 'owner_user'
>;

export function readerPlan(study: ReaderStudy, pair: string, model: string): StudyArmsPlan {
  const codex = study.purpose_brief?.execution?.harness === 'codex';
  return {
    job_key: codex ? 'cap_harbor_codex' : 'cap_harbor_regression',
    current_model: model,
    ...(codex && { reasoning_effort: 'high' as const }),
    // Earlier manual cards could omit attempts. Show the standard count in
    // the review and require the same explicit seal and cost confirmation.
    attempts: study.value_card?.planned_attempts ?? 5,
    n_concurrent: 2,
    shipped_components: 'none',
    arms: [{ name: READER_ARM, mcp_servers: STUDIO_MCP_SERVER, mcp_tools: STUDIO_MCP_TOOLS, reader_pair: pair }],
  };
}
