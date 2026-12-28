import { READER_ARM, STUDIO_MCP_SERVER, STUDIO_MCP_TOOLS } from './studio-arm-pins';
import { STUDY_ID_RE, type StudyArmsPlan, type StudySpecRevision } from './study-types';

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
  protectedGrading?: true;
  /** Owner attested synthetic data and equivalent visibility of known names only. */
  allowSyntheticNames?: true;
  /** Signed scope of a protected comparison. The sandbox still needs live verification. */
  restrictedSandbox?: true;
  /** Both trials use the same controlled query tool. Requires restrictedSandbox. */
  controlledQuery?: true;
  broadMetastoreOwner?: true;
  visibility?: 'hidden' | 'names_only';
  preflight?: {
    run: string;
    state: 'preparing' | 'checking' | 'running' | 'cleaning' | 'released' | 'blocked' | 'attention';
    issue?: ReaderReview['issue'];
    seconds: number;
    side?: 'current' | 'modeled-data';
    visibility?: ReaderReview['visibility'];
  };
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
  /** Installed kit configuration only. Group existence and effective access require separate checks. */
  modelPolicy?: 'enabled' | 'not_enabled' | 'unverified';
  issue?:
    | 'reader'
    | 'membership'
    | 'execution'
    | 'credential'
    | 'identity'
    | 'warehouse'
    | 'model'
    | 'tools'
    | 'isolation'
    | 'metastore'
    | 'sandbox_scope'
    | 'metadata'
    | 'definition'
    | 'sql_definition'
    | 'sql_columns'
    | 'mcp_definition'
    | 'grader'
    | 'access'
    | 'approval'
    | 'cleanup'
    | 'timeout'
    | 'handoff';
}

export const RESTRICTED_SANDBOX_NOTICE =
  'Each trial Sandbox gets restricted SQL and AI Gateway access only. Studio checks the registered data boundaries and denies direct catalog API access. For Codex, the managed command proxy allows only this workspace host, including its private address. The reader accounts can have wider permissions outside the Sandbox.';

export const CONTROLLED_QUERY_NOTICE =
  'Controlled query v1 replaces query.py in both trial environments. Agent commands have no direct SQL or network access. The same read-only tool queries each reader’s approved objects. Agents can search Ontology but can’t open asset details. Questions and independent grading stay unchanged.';

export function readerModelPolicyNotice(policy: ReaderReview['modelPolicy']) {
  if (policy === 'enabled')
    return 'The kit’s reader model opt-in is enabled. Verify that the empty model group is assigned to this workspace and can use the evaluation warehouse.';
  if (policy === 'not_enabled')
    return 'This model is disabled or not configured for readers. Ask an admin to review the kit’s reader opt-in and kill switch.';
  return 'Studio couldn’t verify the reader model opt-in. Ask an admin to check the installed kit settings.';
}

export function readerRequestCommand(studyId?: string) {
  const id = studyId && STUDY_ID_RE.test(studyId) ? studyId : 'STUDY_ID';
  return 'harnessops --profile PROFILE eval access ' + id + ' --prepare-readers';
}

export const READER_PERMISSIONS = [
  'CAN_USE on the SQL warehouse through the approved model group',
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
