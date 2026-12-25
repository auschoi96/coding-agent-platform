// Ephemeral server-memory HMAC-SHA256 signer and one-time verifier for click-to-confirm assistant draft proposals.
//
// Security invariants:
// - Ephemeral 256-bit key lives strictly in server memory (never persisted). An app restart rotates the key and
//   cleanly fails verification with HTTP 410 "Draft confirmation expired — ask the assistant to propose it again".
// - Every proposal is bound to { userId, sessionId, action, changeId, params, expiresAt: now + 10min, nonce }.
// - One-time-use replay protection: confirming a valid token consumes its nonce so any replay is refused.
// - Constant-time HMAC verification via crypto.timingSafeEqual.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  ASSISTANT_DRAFT_ACTIONS,
  SKILL_UC_PUBLISH_NOTICE,
  type AssistantDraftAction,
  type InputEditDiffLine,
  type InputEditOpName,
  type PendingDraftProposal,
  type PreviousSkillVersionDiff,
  type SkillOverlayFilePreview,
} from '../../shared/assistant-types';
import { BENCHMARK_SAFE_ID_RE, MAX_BATCH_IMPORT_TASKS } from '../../shared/benchmark-types';
import {
  MAX_EDITS_BYTES,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_TOTAL_BYTES,
  SHA256_RE,
  STAGING_ID_RE,
  parseJsonStrict,
  sha256Hex,
} from '../input-edits';

export const DRAFT_PROPOSAL_TTL_MS = 10 * 60 * 1000;
export const DRAFT_EXPIRED_ERROR = 'Draft confirmation expired — ask the assistant to propose it again';
export const DRAFT_REPLAY_ERROR = 'Draft confirmation was already used — ask the assistant to propose it again';
export const DRAFT_USER_MISMATCH_ERROR = 'Draft confirmation belongs to a different signed-in user';
export const DRAFT_RISK_ACK_REQUIRED_ERROR =
  'Explicit risk acknowledgement (acknowledgedRisks: true) is required to confirm this draft';
export const DRAFT_FALLBACK_ACK_REQUIRED_ERROR =
  'Explicit fallback compatibility acknowledgement (acknowledgedFallbackCompatibility: true) is required when fallback_model is set';

export const VALID_ACTIONS: ReadonlySet<string> = new Set<AssistantDraftAction>(ASSISTANT_DRAFT_ACTIONS);
const VALID_EDIT_OPS: ReadonlySet<string> = new Set<InputEditOpName>(['add', 'set', 'delete', 'add_unique', 'remove']);

// The worker's 64 KiB parser limit is larger than the Jobs argument budget.
// Measure the object we send, including the escaping of the nested JSON string.
export const BENCHMARK_JOB_BYTES = 10_000;
export function benchmarkJobParameters(
  changeId: string,
  editsJson: string,
  note: string,
  by: string,
  baseRelease: string,
  installedDigest: string
) {
  const params = {
    action: 'draft_benchmark_task',
    change_id: changeId,
    base_release: baseRelease,
    installed_digest: installedDigest,
    edits_json: editsJson,
    note,
    by,
  };
  return Buffer.byteLength(JSON.stringify(params), 'utf8') <= BENCHMARK_JOB_BYTES ? params : null;
}

// Only a proven compact import batch can exceed the ordinary edit limit.
// Validate the actual bytes on both sides of the signature. A display label
// or a caller-supplied count alone cannot select this exception.
const taskId = z.string().regex(BENCHMARK_SAFE_ID_RE);
const compactBatch = z.strictObject({
  mode: z.literal('import_task'),
  staging_user_hash: z.string().regex(/^[a-f0-9]{16,64}$/),
  tasks: z
    .array(
      z.strictObject({
        staging_id: z.string().regex(STAGING_ID_RE),
        task_repo: taskId,
        task_slug: taskId,
        proof_id: taskId,
        manifest_digest: z.string().regex(SHA256_RE),
        overwrite_task: z.literal(false),
        suite_name: taskId,
        work_type: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/),
      })
    )
    .min(1)
    .max(MAX_BATCH_IMPORT_TASKS),
});

export function isCompactBenchmarkBatch(value: unknown, params?: Record<string, unknown>): boolean {
  const batch = compactBatch.safeParse(value);
  if (!batch.success) return false;
  const { tasks } = batch.data;
  const count = tasks.length;
  if (
    params &&
    (params.mode !== 'import_task' ||
      params.batchTaskCount !== count ||
      params.taskRepo !== tasks[0].task_repo ||
      params.taskSlug !== tasks[0].task_slug ||
      params.suiteName !== tasks[0].suite_name)
  )
    return false;
  return (
    tasks.every((t) => t.task_repo === tasks[0].task_repo && t.suite_name === tasks[0].suite_name) &&
    new Set(tasks.map((t) => t.task_slug)).size === count &&
    new Set(tasks.map((t) => t.staging_id)).size === count &&
    new Set(tasks.map((t) => t.proof_id)).size === count
  );
}

function fitsDraftEdits(action: AssistantDraftAction, editsJson: string, params: Record<string, unknown>) {
  const bytes = Buffer.byteLength(editsJson, 'utf8');
  if (action !== 'draft_benchmark_task') return bytes <= MAX_EDITS_BYTES;
  if (bytes > BENCHMARK_JOB_BYTES) return false;
  try {
    const parsed = parseJsonStrict(editsJson, 'editsJson');
    if (!isPlainObject(parsed) || (parsed.mode !== 'import_task' && parsed.mode !== 'remove_task')) return false;
    if (bytes > MAX_EDITS_BYTES) return isCompactBenchmarkBatch(parsed, params);
    if ('tasks' in parsed || 'batchTaskCount' in params) {
      return (
        parsed.mode === 'import_task' &&
        Array.isArray(parsed.tasks) &&
        parsed.tasks.length > 0 &&
        parsed.tasks.length <= MAX_BATCH_IMPORT_TASKS &&
        parsed.tasks.length === params.batchTaskCount
      );
    }
    return true;
  } catch {
    return false;
  }
}

function isInputEditAction(action: AssistantDraftAction): boolean {
  return (
    action === 'edit_inputs' ||
    action === 'set_harness_models' ||
    action === 'edit_coding_agent_config' ||
    action === 'offer_system_ai_model' ||
    action === 'edit_prices' ||
    action === 'edit_eval_suite' ||
    action === 'draft_skill_version' ||
    action === 'draft_benchmark_task' ||
    action === 'draft_environment_image' ||
    action === 'add_model_service' ||
    action === 'rollback_part'
  );
}

function requiresInstalledDigest(action: AssistantDraftAction): boolean {
  return (
    action === 'edit_inputs' ||
    action === 'set_harness_models' ||
    action === 'edit_coding_agent_config' ||
    action === 'offer_system_ai_model' ||
    action === 'draft_skill_version' ||
    action === 'draft_benchmark_task' ||
    action === 'draft_environment_image' ||
    action === 'add_model_service' ||
    action === 'rollback_part'
  );
}

export interface SignDraftProposalInput {
  userId: string;
  sessionId: string;
  action: AssistantDraftAction;
  displayAction?: string;
  changeId: string;
  summary: string;
  touchesAccess: boolean;
  isSafetyControl?: boolean;
  requiresRiskAcknowledgement?: boolean;
  warnings?: string[];
  params: Record<string, unknown>;
  editsJson?: string;
  installedDigest?: string;
  baseRelease?: string;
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
}

export interface VerifiedDraftProposal {
  userId: string;
  sessionId: string;
  action: AssistantDraftAction;
  displayAction?: string;
  changeId: string;
  summary: string;
  touchesAccess: boolean;
  isSafetyControl?: boolean;
  requiresRiskAcknowledgement?: boolean;
  warnings?: string[];
  params: Record<string, unknown>;
  editsJson?: string;
  installedDigest?: string;
  baseRelease?: string;
  diffLines?: InputEditDiffLine[];
  overlayFiles?: SkillOverlayFilePreview[];
  caveats?: string[];
  kitYamlHasComments?: boolean;
  gateWeakeningWarnings?: string[];
  hasInvisibleUnicode?: boolean;
  requiresFallbackCompatibilityAck?: boolean;
  expiresAt: string;
}

export interface ConfirmDraftOptions {
  acknowledgedRisks?: unknown;
  acknowledgedFallbackCompatibility?: unknown;
}

export type VerifyDraftProposalResult =
  | { ok: true; proposal: VerifiedDraftProposal }
  | { ok: false; status: 400 | 403 | 409 | 410; error: string };

export type BeginDraftConfirmResult =
  | {
      ok: true;
      proposal: VerifiedDraftProposal;
      commit: () => void;
      release: () => void;
    }
  | { ok: false; status: 400 | 403 | 409 | 410; error: string };

interface SignedPayload {
  v: 1;
  nonce: string;
  userId: string;
  sessionId: string;
  action: AssistantDraftAction;
  displayAction?: string;
  changeId: string;
  summary: string;
  touchesAccess: boolean;
  isSafetyControl?: boolean;
  requiresRiskAcknowledgement?: boolean;
  warnings?: string[];
  params: Record<string, unknown>;
  editsJson?: string;
  installedDigest?: string;
  baseRelease?: string;
  diffLines?: InputEditDiffLine[];
  overlayFiles?: SkillOverlayFilePreview[];
  caveats?: string[];
  kitYamlHasComments?: boolean;
  gateWeakeningWarnings?: string[];
  hasInvisibleUnicode?: boolean;
  requiresFallbackCompatibilityAck?: boolean;
  expiresAt: string;
}

function hasFallbackModelInAddService(editsJson: string | undefined, params: Record<string, unknown>): boolean {
  const fromParams = params.fallbackModel ?? params.fallback_model;
  if (typeof fromParams === 'string' && fromParams.trim().length > 0) {
    return true;
  }
  if (typeof editsJson === 'string' && editsJson.trim()) {
    try {
      const parsed: unknown = JSON.parse(editsJson);
      if (isPlainObject(parsed)) {
        const fb = parsed.fallback_model ?? parsed.fallbackModel;
        if (typeof fb === 'string' && fb.trim().length > 0) return true;
      }
    } catch {
      // Handled by JSON validation elsewhere.
    }
  }
  return false;
}

export interface DraftConfirmStoreOptions {
  secret?: Buffer;
  ttlMs?: number;
  now?: () => number;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseDiffLines(raw: unknown): InputEditDiffLine[] | null {
  if (!Array.isArray(raw)) return null;
  const out: InputEditDiffLine[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) return null;
    if (typeof item.file !== 'string' || !item.file.trim()) return null;
    if (typeof item.path !== 'string' || !item.path.trim()) return null;
    if (typeof item.op !== 'string' || !VALID_EDIT_OPS.has(item.op)) return null;
    if (typeof item.accessImpact !== 'boolean') return null;
    if (!Object.prototype.hasOwnProperty.call(item, 'oldValue')) return null;
    if (!Object.prototype.hasOwnProperty.call(item, 'newValue')) return null;
    out.push({
      file: item.file,
      path: item.path,
      op: item.op as InputEditOpName,
      oldValue: item.oldValue,
      newValue: item.newValue,
      accessImpact: item.accessImpact,
    });
  }
  return out;
}

function parseOverlayFiles(raw: unknown): SkillOverlayFilePreview[] | null {
  if (!Array.isArray(raw)) return null;
  let totalBytes = 0;
  const out: SkillOverlayFilePreview[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) return null;
    if (typeof item.path !== 'string' || !item.path.trim()) return null;
    if (typeof item.content !== 'string') return null;
    if (typeof item.sha256 !== 'string' || !SHA256_RE.test(item.sha256)) return null;
    if (typeof item.bytes !== 'number' || !Number.isInteger(item.bytes) || item.bytes <= 0) return null;
    const actualBuf = Buffer.from(item.content, 'utf8');
    const actualBytes = actualBuf.byteLength;
    if (actualBytes !== item.bytes || actualBytes > MAX_SKILL_FILE_BYTES) return null;
    if (sha256Hex(actualBuf) !== item.sha256) return null;
    totalBytes += actualBytes;
    if (totalBytes > MAX_SKILL_TOTAL_BYTES) return null;
    out.push({ path: item.path, bytes: item.bytes, sha256: item.sha256, content: item.content });
  }
  return out;
}

function parseCaveats(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) return null;
    out.push(item);
  }
  return out;
}

function parseSignedPayload(raw: unknown): SignedPayload | null {
  if (!isPlainObject(raw)) return null;
  if (raw.v !== 1) return null;
  if (typeof raw.nonce !== 'string' || raw.nonce.length < 16) return null;
  if (typeof raw.userId !== 'string' || !raw.userId.trim()) return null;
  if (typeof raw.sessionId !== 'string' || !raw.sessionId.trim()) return null;
  if (typeof raw.action !== 'string' || !VALID_ACTIONS.has(raw.action)) return null;
  if (raw.displayAction !== undefined && (typeof raw.displayAction !== 'string' || !raw.displayAction.trim())) {
    return null;
  }
  if (typeof raw.changeId !== 'string' || !raw.changeId.trim()) return null;
  if (typeof raw.summary !== 'string') return null;
  if (typeof raw.touchesAccess !== 'boolean') return null;
  if (!isPlainObject(raw.params)) return null;
  if (typeof raw.expiresAt !== 'string' || Number.isNaN(Date.parse(raw.expiresAt))) return null;

  const action = raw.action as AssistantDraftAction;
  let editsJson: string | undefined;
  let installedDigest: string | undefined;
  let baseRelease: string | undefined;
  let diffLines: InputEditDiffLine[] | undefined;
  let overlayFiles: SkillOverlayFilePreview[] | undefined;
  let caveats: string[] | undefined;
  let kitYamlHasComments: boolean | undefined;
  let gateWeakeningWarnings: string[] | undefined;
  let hasInvisibleUnicode: boolean | undefined;
  let requiresFallbackCompatibilityAck: boolean | undefined;

  if (raw.editsJson !== undefined) {
    if (typeof raw.editsJson !== 'string' || !raw.editsJson.trim()) return null;
    if (!fitsDraftEdits(action, raw.editsJson, raw.params)) return null;
    editsJson = raw.editsJson;
  }
  if (raw.installedDigest !== undefined) {
    if (typeof raw.installedDigest !== 'string') return null;
    if (raw.installedDigest !== '' && !SHA256_RE.test(raw.installedDigest)) return null;
    installedDigest = raw.installedDigest;
  }
  if (raw.baseRelease !== undefined) {
    if (typeof raw.baseRelease !== 'string' || !SHA256_RE.test(raw.baseRelease)) return null;
    baseRelease = raw.baseRelease;
  }
  if (raw.diffLines !== undefined) {
    const parsedDiff = parseDiffLines(raw.diffLines);
    if (!parsedDiff) return null;
    diffLines = parsedDiff;
  }
  if (raw.overlayFiles !== undefined) {
    const parsedOverlay = parseOverlayFiles(raw.overlayFiles);
    if (!parsedOverlay) return null;
    overlayFiles = parsedOverlay;
  }
  if (raw.caveats !== undefined) {
    const parsedCaveats = parseCaveats(raw.caveats);
    if (!parsedCaveats) return null;
    caveats = parsedCaveats;
  }
  if (raw.kitYamlHasComments !== undefined) {
    if (typeof raw.kitYamlHasComments !== 'boolean') return null;
    kitYamlHasComments = raw.kitYamlHasComments;
  }
  let isSafetyControl: boolean | undefined;
  if (raw.isSafetyControl !== undefined) {
    if (typeof raw.isSafetyControl !== 'boolean') return null;
    isSafetyControl = raw.isSafetyControl;
  }
  let requiresRiskAcknowledgement: boolean | undefined;
  if (raw.requiresRiskAcknowledgement !== undefined) {
    if (typeof raw.requiresRiskAcknowledgement !== 'boolean') return null;
    requiresRiskAcknowledgement = raw.requiresRiskAcknowledgement;
  }
  let warnings: string[] | undefined;
  if (raw.warnings !== undefined) {
    if (!Array.isArray(raw.warnings) || !raw.warnings.every((w) => typeof w === 'string' && w.trim().length > 0)) {
      return null;
    }
    warnings = raw.warnings;
  }
  if (raw.gateWeakeningWarnings !== undefined) {
    if (
      !Array.isArray(raw.gateWeakeningWarnings) ||
      !raw.gateWeakeningWarnings.every((w) => typeof w === 'string' && w.trim().length > 0)
    ) {
      return null;
    }
    gateWeakeningWarnings = raw.gateWeakeningWarnings;
  }
  if (raw.hasInvisibleUnicode !== undefined) {
    if (typeof raw.hasInvisibleUnicode !== 'boolean') return null;
    hasInvisibleUnicode = raw.hasInvisibleUnicode;
  }
  if (raw.requiresFallbackCompatibilityAck !== undefined) {
    if (typeof raw.requiresFallbackCompatibilityAck !== 'boolean') return null;
    requiresFallbackCompatibilityAck = raw.requiresFallbackCompatibilityAck;
  }

  if (isInputEditAction(action)) {
    if (!editsJson || installedDigest === undefined || !baseRelease || !diffLines || diffLines.length === 0) {
      return null;
    }
    if (requiresInstalledDigest(action) && !installedDigest) {
      return null;
    }
    if (
      action === 'draft_benchmark_task' &&
      !benchmarkJobParameters(
        raw.changeId,
        editsJson,
        typeof raw.params.note === 'string' ? raw.params.note : '',
        raw.userId,
        baseRelease,
        installedDigest
      )
    )
      return null;
    if (kitYamlHasComments === undefined) {
      return null;
    }
    if (action === 'draft_skill_version' && raw.displayAction !== 'set_enabled_skills') {
      if (!overlayFiles || overlayFiles.length === 0) return null;
    }
  }
  if (action === 'offer_system_ai_model') {
    if (isSafetyControl !== true || requiresRiskAcknowledgement !== true) {
      return null;
    }
  }
  if (action === 'add_model_service' && hasFallbackModelInAddService(editsJson, raw.params)) {
    if (requiresFallbackCompatibilityAck !== true) {
      return null;
    }
  }
  if (action === 'stage_byo_study_config') {
    if (!overlayFiles || overlayFiles.length === 0) {
      return null;
    }
    if (typeof raw.params.studyId !== 'string' || !raw.params.studyId.trim()) {
      return null;
    }
    if (typeof raw.params.bundleSlug !== 'string' || !raw.params.bundleSlug.trim()) {
      return null;
    }
  }

  return {
    v: 1,
    nonce: raw.nonce,
    userId: raw.userId,
    sessionId: raw.sessionId,
    action,
    ...(raw.displayAction !== undefined ? { displayAction: raw.displayAction } : {}),
    changeId: raw.changeId,
    summary: raw.summary,
    touchesAccess: raw.touchesAccess,
    ...(isSafetyControl !== undefined ? { isSafetyControl } : {}),
    ...(requiresRiskAcknowledgement !== undefined ? { requiresRiskAcknowledgement } : {}),
    ...(warnings !== undefined ? { warnings } : {}),
    params: raw.params,
    ...(editsJson !== undefined ? { editsJson } : {}),
    ...(installedDigest !== undefined ? { installedDigest } : {}),
    ...(baseRelease !== undefined ? { baseRelease } : {}),
    ...(diffLines !== undefined ? { diffLines } : {}),
    ...(overlayFiles !== undefined ? { overlayFiles } : {}),
    ...(caveats !== undefined ? { caveats } : {}),
    ...(kitYamlHasComments !== undefined ? { kitYamlHasComments } : {}),
    ...(gateWeakeningWarnings !== undefined ? { gateWeakeningWarnings } : {}),
    ...(hasInvisibleUnicode !== undefined ? { hasInvisibleUnicode } : {}),
    ...(requiresFallbackCompatibilityAck !== undefined ? { requiresFallbackCompatibilityAck } : {}),
    expiresAt: raw.expiresAt,
  };
}

export class DraftConfirmStore {
  private readonly secret: Buffer;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly consumedNonces = new Map<string, number>();
  private readonly inFlightNonces = new Set<string>();

  constructor(options: DraftConfirmStoreOptions = {}) {
    this.secret = options.secret ? Buffer.from(options.secret) : randomBytes(32);
    this.ttlMs = options.ttlMs ?? DRAFT_PROPOSAL_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  signDraftProposal(input: SignDraftProposalInput): PendingDraftProposal {
    if (!input.userId.trim()) throw new Error('userId is required to sign a draft proposal');
    if (!input.sessionId.trim()) throw new Error('sessionId is required to sign a draft proposal');
    if (!VALID_ACTIONS.has(input.action)) throw new Error(`Unsupported draft action: ${String(input.action)}`);
    if (!input.changeId.trim()) throw new Error('changeId is required to sign a draft proposal');

    if (isInputEditAction(input.action)) {
      if (typeof input.editsJson !== 'string' || !input.editsJson.trim()) {
        throw new Error(`editsJson is required to sign a ${input.action} proposal`);
      }
      if (!fitsDraftEdits(input.action, input.editsJson, input.params)) {
        if (input.action === 'draft_benchmark_task') throw new Error('Invalid or oversized benchmark task editsJson');
        throw new Error(`editsJson exceeds maximum size of ${MAX_EDITS_BYTES} bytes`);
      }
      if (typeof input.baseRelease !== 'string' || !SHA256_RE.test(input.baseRelease)) {
        throw new Error(`baseRelease SHA-256 is required to sign a ${input.action} proposal`);
      }
      if (typeof input.installedDigest !== 'string') {
        throw new Error(`installedDigest is required to sign a ${input.action} proposal`);
      }
      if (requiresInstalledDigest(input.action) && !SHA256_RE.test(input.installedDigest)) {
        throw new Error(`installedDigest SHA-256 is required to sign a ${input.action} proposal`);
      }
      if (input.installedDigest !== '' && !SHA256_RE.test(input.installedDigest)) {
        throw new Error(`installedDigest must be a 64-char SHA-256 or empty string for ${input.action}`);
      }
      if (
        input.action === 'draft_benchmark_task' &&
        !benchmarkJobParameters(
          input.changeId,
          input.editsJson,
          typeof input.params.note === 'string' ? input.params.note : '',
          input.userId,
          input.baseRelease,
          input.installedDigest
        )
      )
        throw new Error(`Benchmark Job parameters exceed ${BENCHMARK_JOB_BYTES} bytes`);
      if (!Array.isArray(input.diffLines) || input.diffLines.length === 0) {
        throw new Error(`non-empty diffLines are required to sign a ${input.action} proposal`);
      }
      if (typeof input.kitYamlHasComments !== 'boolean') {
        throw new Error(`kitYamlHasComments boolean is required to sign a ${input.action} proposal`);
      }
      if (input.action === 'draft_skill_version' && input.displayAction !== 'set_enabled_skills') {
        if (!Array.isArray(input.overlayFiles) || input.overlayFiles.length === 0) {
          throw new Error('non-empty verbatim overlayFiles are required to sign a draft_skill_version proposal');
        }
        const checkedOverlay = parseOverlayFiles(input.overlayFiles);
        if (!checkedOverlay) {
          throw new Error(
            `invalid overlayFiles or size exceeds ${MAX_SKILL_FILE_BYTES} bytes/file or ${MAX_SKILL_TOTAL_BYTES} bytes total`
          );
        }
        if (input.publishNotice !== SKILL_UC_PUBLISH_NOTICE) {
          throw new Error('publishNotice is required to sign a draft_skill_version proposal');
        }
        if (!Array.isArray(input.publishCommands) || input.publishCommands.length !== 3) {
          throw new Error('three UC publishCommands are required to sign a draft_skill_version proposal');
        }
      }
    }

    if (input.action === 'offer_system_ai_model') {
      if (input.isSafetyControl === false) {
        throw new Error('offer_system_ai_model proposals must set isSafetyControl: true');
      }
      if (input.requiresRiskAcknowledgement === false) {
        throw new Error('offer_system_ai_model proposals must set requiresRiskAcknowledgement: true');
      }
    }
    const isSafetyControl = input.action === 'offer_system_ai_model' ? true : input.isSafetyControl;
    const requiresRiskAcknowledgement =
      input.action === 'offer_system_ai_model' ? true : input.requiresRiskAcknowledgement;

    const hasFallback =
      input.action === 'add_model_service' && hasFallbackModelInAddService(input.editsJson, input.params);
    if (hasFallback && input.requiresFallbackCompatibilityAck === false) {
      throw new Error(
        'add_model_service proposals with fallback_model must set requiresFallbackCompatibilityAck: true'
      );
    }
    const requiresFallbackCompatibilityAck = hasFallback ? true : input.requiresFallbackCompatibilityAck;

    if (input.action === 'stage_byo_study_config') {
      if (!Array.isArray(input.overlayFiles) || input.overlayFiles.length === 0) {
        throw new Error(
          'non-empty verbatim overlayFiles with SHA-256 digests are required to sign a stage_byo_study_config proposal'
        );
      }
      const checkedOverlay = parseOverlayFiles(input.overlayFiles);
      if (!checkedOverlay) {
        throw new Error(
          `invalid overlayFiles or size exceeds ${MAX_SKILL_FILE_BYTES} bytes/file or ${MAX_SKILL_TOTAL_BYTES} bytes total`
        );
      }
      if (typeof input.params.studyId !== 'string' || !input.params.studyId.trim()) {
        throw new Error('params.studyId is required to sign a stage_byo_study_config proposal');
      }
      if (typeof input.params.bundleSlug !== 'string' || !input.params.bundleSlug.trim()) {
        throw new Error('params.bundleSlug is required to sign a stage_byo_study_config proposal');
      }
    }

    const expiresAt = new Date(this.now() + this.ttlMs).toISOString();
    const warnings = input.warnings?.filter((w) => typeof w === 'string' && w.trim().length > 0);
    const payload: SignedPayload = {
      v: 1,
      nonce: randomBytes(16).toString('hex'),
      userId: input.userId,
      sessionId: input.sessionId,
      action: input.action,
      ...(input.displayAction ? { displayAction: input.displayAction } : {}),
      changeId: input.changeId,
      summary: input.summary,
      touchesAccess: input.touchesAccess,
      ...(isSafetyControl !== undefined ? { isSafetyControl } : {}),
      ...(requiresRiskAcknowledgement !== undefined ? { requiresRiskAcknowledgement } : {}),
      ...(warnings && warnings.length > 0 ? { warnings } : {}),
      params: input.params,
      ...(input.editsJson !== undefined ? { editsJson: input.editsJson } : {}),
      ...(input.installedDigest !== undefined ? { installedDigest: input.installedDigest } : {}),
      ...(input.baseRelease !== undefined ? { baseRelease: input.baseRelease } : {}),
      ...(input.diffLines !== undefined ? { diffLines: input.diffLines } : {}),
      ...(input.overlayFiles !== undefined ? { overlayFiles: input.overlayFiles } : {}),
      ...(input.caveats !== undefined ? { caveats: input.caveats } : {}),
      ...(input.kitYamlHasComments !== undefined ? { kitYamlHasComments: input.kitYamlHasComments } : {}),
      ...(input.gateWeakeningWarnings && input.gateWeakeningWarnings.length > 0
        ? { gateWeakeningWarnings: input.gateWeakeningWarnings }
        : {}),
      ...(input.hasInvisibleUnicode !== undefined ? { hasInvisibleUnicode: input.hasInvisibleUnicode } : {}),
      ...(requiresFallbackCompatibilityAck !== undefined ? { requiresFallbackCompatibilityAck } : {}),
      expiresAt,
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sigB64 = createHmac('sha256', this.secret).update(payloadB64).digest().toString('base64url');
    return {
      proposalToken: `${payloadB64}.${sigB64}`,
      action: input.action,
      ...(input.displayAction ? { displayAction: input.displayAction } : {}),
      changeId: input.changeId,
      summary: input.summary,
      touchesAccess: input.touchesAccess,
      ...(isSafetyControl !== undefined ? { isSafetyControl } : {}),
      ...(requiresRiskAcknowledgement !== undefined ? { requiresRiskAcknowledgement } : {}),
      ...(warnings && warnings.length > 0 ? { warnings } : {}),
      params: input.params,
      ...(input.diffLines !== undefined ? { diffLines: input.diffLines } : {}),
      ...(input.overlayFiles !== undefined ? { overlayFiles: input.overlayFiles } : {}),
      ...(input.previousVersionDiff !== undefined ? { previousVersionDiff: input.previousVersionDiff } : {}),
      ...(input.publishNotice !== undefined ? { publishNotice: input.publishNotice } : {}),
      ...(input.publishCommands !== undefined ? { publishCommands: input.publishCommands } : {}),
      ...(input.caveats !== undefined ? { caveats: input.caveats } : {}),
      ...(input.kitYamlHasComments !== undefined ? { kitYamlHasComments: input.kitYamlHasComments } : {}),
      ...(input.gateWeakeningWarnings && input.gateWeakeningWarnings.length > 0
        ? { gateWeakeningWarnings: input.gateWeakeningWarnings }
        : {}),
      ...(input.hasInvisibleUnicode !== undefined ? { hasInvisibleUnicode: input.hasInvisibleUnicode } : {}),
      ...(requiresFallbackCompatibilityAck !== undefined ? { requiresFallbackCompatibilityAck } : {}),
      ...(input.installedDigest !== undefined ? { installedDigest: input.installedDigest } : {}),
      ...(input.baseRelease !== undefined ? { baseRelease: input.baseRelease } : {}),
      expiresAt,
    };
  }

  beginDraftConfirm(
    proposalToken: string,
    expectedUserId: string,
    expectedSessionId?: string,
    options?: ConfirmDraftOptions
  ): BeginDraftConfirmResult {
    this.pruneConsumedNonces();
    if (typeof proposalToken !== 'string' || !proposalToken.includes('.')) {
      return { ok: false, status: 400, error: 'Invalid draft confirmation token' };
    }
    const parts = proposalToken.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return { ok: false, status: 400, error: 'Invalid draft confirmation token' };
    }
    const [payloadB64, sigB64] = parts;

    const expectedSig = createHmac('sha256', this.secret).update(payloadB64).digest();
    const actualSig = Buffer.from(sigB64, 'base64url');
    if (actualSig.byteLength !== expectedSig.byteLength || !timingSafeEqual(actualSig, expectedSig)) {
      return { ok: false, status: 410, error: DRAFT_EXPIRED_ERROR };
    }

    let decoded: unknown;
    try {
      decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    } catch {
      return { ok: false, status: 400, error: 'Invalid draft confirmation payload' };
    }

    const payload = parseSignedPayload(decoded);
    if (!payload) {
      return { ok: false, status: 400, error: 'Invalid draft confirmation payload' };
    }

    const expiresMs = Date.parse(payload.expiresAt);
    if (this.now() > expiresMs) {
      return { ok: false, status: 410, error: DRAFT_EXPIRED_ERROR };
    }

    if (payload.userId !== expectedUserId) {
      return { ok: false, status: 403, error: DRAFT_USER_MISMATCH_ERROR };
    }
    if (expectedSessionId !== undefined && payload.sessionId !== expectedSessionId) {
      return { ok: false, status: 403, error: 'Draft confirmation belongs to a different session' };
    }

    if (payload.requiresRiskAcknowledgement === true || payload.action === 'offer_system_ai_model') {
      if (options?.acknowledgedRisks !== true) {
        return { ok: false, status: 400, error: DRAFT_RISK_ACK_REQUIRED_ERROR };
      }
    }
    if (payload.requiresFallbackCompatibilityAck === true && options?.acknowledgedFallbackCompatibility !== true) {
      return { ok: false, status: 400, error: DRAFT_FALLBACK_ACK_REQUIRED_ERROR };
    }

    if (this.consumedNonces.has(payload.nonce)) {
      return { ok: false, status: 409, error: DRAFT_REPLAY_ERROR };
    }
    if (this.inFlightNonces.has(payload.nonce)) {
      return { ok: false, status: 409, error: DRAFT_REPLAY_ERROR };
    }

    // Reserve nonce while launch is in flight so concurrent confirms cannot double-launch.
    this.inFlightNonces.add(payload.nonce);
    let settled = false;

    const commit = () => {
      if (settled) return;
      settled = true;
      this.inFlightNonces.delete(payload.nonce);
      this.consumedNonces.set(payload.nonce, expiresMs);
    };

    const release = () => {
      if (settled) return;
      settled = true;
      this.inFlightNonces.delete(payload.nonce);
    };

    return {
      ok: true,
      proposal: {
        userId: payload.userId,
        sessionId: payload.sessionId,
        action: payload.action,
        ...(payload.displayAction !== undefined ? { displayAction: payload.displayAction } : {}),
        changeId: payload.changeId,
        summary: payload.summary,
        touchesAccess: payload.touchesAccess,
        ...(payload.isSafetyControl !== undefined ? { isSafetyControl: payload.isSafetyControl } : {}),
        ...(payload.requiresRiskAcknowledgement !== undefined
          ? { requiresRiskAcknowledgement: payload.requiresRiskAcknowledgement }
          : {}),
        ...(payload.warnings !== undefined ? { warnings: payload.warnings } : {}),
        params: payload.params,
        ...(payload.editsJson !== undefined ? { editsJson: payload.editsJson } : {}),
        ...(payload.installedDigest !== undefined ? { installedDigest: payload.installedDigest } : {}),
        ...(payload.baseRelease !== undefined ? { baseRelease: payload.baseRelease } : {}),
        ...(payload.diffLines !== undefined ? { diffLines: payload.diffLines } : {}),
        ...(payload.overlayFiles !== undefined ? { overlayFiles: payload.overlayFiles } : {}),
        ...(payload.caveats !== undefined ? { caveats: payload.caveats } : {}),
        ...(payload.kitYamlHasComments !== undefined ? { kitYamlHasComments: payload.kitYamlHasComments } : {}),
        ...(payload.gateWeakeningWarnings !== undefined
          ? { gateWeakeningWarnings: payload.gateWeakeningWarnings }
          : {}),
        ...(payload.hasInvisibleUnicode !== undefined ? { hasInvisibleUnicode: payload.hasInvisibleUnicode } : {}),
        ...(payload.requiresFallbackCompatibilityAck !== undefined
          ? { requiresFallbackCompatibilityAck: payload.requiresFallbackCompatibilityAck }
          : {}),
        expiresAt: payload.expiresAt,
      },
      commit,
      release,
    };
  }

  verifyDraftProposal(
    proposalToken: string,
    expectedUserId: string,
    expectedSessionId?: string,
    options?: ConfirmDraftOptions
  ): VerifyDraftProposalResult {
    const started = this.beginDraftConfirm(proposalToken, expectedUserId, expectedSessionId, options);
    if (!started.ok) {
      return started;
    }
    started.commit();
    return { ok: true, proposal: started.proposal };
  }

  private pruneConsumedNonces(): void {
    const t = this.now();
    for (const [nonce, expiresMs] of this.consumedNonces.entries()) {
      if (t > expiresMs) {
        this.consumedNonces.delete(nonce);
      }
    }
  }
}

const defaultStore = new DraftConfirmStore();

export function signDraftProposal(input: SignDraftProposalInput): PendingDraftProposal {
  return defaultStore.signDraftProposal(input);
}

export function verifyDraftProposal(
  proposalToken: string,
  expectedUserId: string,
  expectedSessionId?: string,
  options?: ConfirmDraftOptions
): VerifyDraftProposalResult {
  return defaultStore.verifyDraftProposal(proposalToken, expectedUserId, expectedSessionId, options);
}
