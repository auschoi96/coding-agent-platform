// Value Study Studio assistant MCP tools (Phase 1, P1-2):
// - get_study_template           (read-only, closed template library allowlist)
// - read_workspace_file_obo      (read-only, OBO workspace.workspace:read, <= 64 KiB UTF-8, blocks .env/secrets/traversal)
// - inspect_volume_artifact_obo  (read-only, OBO files.files, bounded ZIP central-directory reader for .whl, zero execution)
// - read_uploaded_session_summary (read-only, OBO SQL benchmark_examples, redacted & fenced)
// - get_study_state              (read-only, OBO SQL study_specs_v1 / study_specs_locked_v1 + study_calibration_v1)
// - propose_study_step           (proposal-only JSON validated via G1/G2/G3/G6; zero DB writes; never approves/applies)

import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { PendingDraftProposal } from '../../shared/assistant-types';
import {
  canonicalJsonStringify,
  findProductivityClaimViolations,
  MAX_STUDY_DENYLIST_BYTES,
  parseDenylistText,
  scanTextForSensitiveTerms,
  STUDY_CALIBRATION_TABLE,
  STUDY_CONFIG_VOLUME_SUBPATH,
  STUDY_SPECS_EXPLICIT_COLUMNS,
  STUDY_SPECS_LOCKED_VIEW,
  STUDY_SPECS_TABLE,
  validateStudyCardInput,
} from '../../shared/study-types';
import { classifyDatabricksError, PLAIN_CATALOG_RE, type ApiCall, type SqlRunner } from '../install-record';
import { errorMessage } from '../kit';
import { validateMetricTemplates } from '../metric-template';
import {
  validateAndPrepareByoStudyConfigStage,
  validateArmsPlan,
  validateClaimsMatrix,
  validateEnvironmentSpec,
  validatePurposeBrief,
  validateStudyId,
} from '../studies';
import {
  classifyVolumeReadFailure,
  readVolumeStreamBounded,
  VolumeReadError,
  type RawVolumeRequester,
} from '../volume-stream';
import { inspectWheelZipBounded, MAX_ZIP_ARCHIVE_BYTES } from './bounded-zip';
import type { SignDraftProposalInput } from './draft-confirm';
import { getStudyTemplateAsset, STUDY_TEMPLATE_IDS } from './study-templates';

const MAX_WORKSPACE_FILE_BYTES = 64 * 1024;
const MAX_TEXT_VOLUME_ARTIFACT_BYTES = 64 * 1024;
const BLOCKED_SECRET_FILENAME_RE =
  /(?:^|\/)(?:\.env(?:\.[^/]+)?|\.databrickscfg|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|credentials(?:\.json)?|secrets?\.(?:ya?ml|json|toml)|.*\.pem|.*\.key|.*\.p12|.*\.pfx)$/i;
const ALLOWED_TEXT_EXT_RE = /\.(?:md|markdown|json|ya?ml|txt|toml)$/i;

type TextToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

export interface StudyToolDeps {
  catalog: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  readVolumeFileBytesObo?: (volumePath: string, maxBytes?: number) => Promise<Uint8Array>;
  requestRawVolume?: RawVolumeRequester;
  readDenylistObo?: () => Promise<string[]>;
  proposeDraft?: (
    input: Omit<SignDraftProposalInput, 'userId' | 'sessionId'>
  ) => Promise<PendingDraftProposal> | PendingDraftProposal;
  wrap: (source: string, raw: unknown) => string;
}

function ok(wrap: StudyToolDeps['wrap'], source: string, data: unknown): TextToolResult {
  return { content: [{ type: 'text', text: wrap(source, data) }] };
}

function err(wrap: StudyToolDeps['wrap'], source: string, e: unknown): TextToolResult {
  return {
    content: [{ type: 'text', text: wrap(source, { error: errorMessage(e) }) }],
    isError: true,
  };
}

function assertValidCatalog(catalog: string): void {
  if (!PLAIN_CATALOG_RE.test(catalog)) {
    throw new Error(`Invalid catalog name: ${catalog || '(empty)'}`);
  }
}

function assertSafeWorkspacePath(rawPath: string): string {
  const cleaned = rawPath.trim();
  if (!cleaned.startsWith('/') || cleaned.startsWith('//') || cleaned.includes('\0') || cleaned.includes('\\')) {
    throw new Error('Workspace path must be an absolute path starting with /.');
  }
  const parts = cleaned.split('/');
  for (const part of parts) {
    if (part === '..') throw new Error("Workspace path cannot contain '..' traversal.");
  }
  if (BLOCKED_SECRET_FILENAME_RE.test(cleaned)) {
    throw new Error(`Refused secret-bearing filename: ${cleaned}`);
  }
  return cleaned;
}

function assertSafeVolumePath(rawPath: string, catalog: string): string {
  const cleaned = rawPath.trim();
  const prefix = `/Volumes/${catalog}/`;
  if (!cleaned.startsWith(prefix) || cleaned.includes('\0') || cleaned.includes('\\')) {
    throw new Error(`Volume path must live under ${prefix}`);
  }
  const parts = cleaned.split('/');
  for (const part of parts) {
    if (part === '..') throw new Error("Volume path cannot contain '..' traversal.");
  }
  if (BLOCKED_SECRET_FILENAME_RE.test(cleaned)) {
    throw new Error(`Refused secret-bearing filename: ${cleaned}`);
  }
  return cleaned;
}

async function readVolumeBytesBoundedObo(
  deps: StudyToolDeps,
  volumePath: string,
  maxBytes: number
): Promise<Uint8Array> {
  if (deps.readVolumeFileBytesObo) {
    const bytes = await deps.readVolumeFileBytesObo(volumePath, maxBytes);
    if (bytes.byteLength > maxBytes) {
      throw new VolumeReadError(
        'oversize',
        413,
        `Volume file ${volumePath} exceeds maximum allowed size of ${maxBytes} bytes.`,
        `Keep ${volumePath} at or under ${maxBytes} bytes.`
      );
    }
    return bytes;
  }
  return readVolumeStreamBounded(volumePath, maxBytes, { requestRaw: deps.requestRawVolume });
}

async function readDenylistForStudyTools(deps: StudyToolDeps): Promise<string[]> {
  if (deps.readDenylistObo) return deps.readDenylistObo();
  const volPath = `/Volumes/${deps.catalog}/${STUDY_CONFIG_VOLUME_SUBPATH}`;
  try {
    const bytes = await readVolumeBytesBoundedObo(deps, volPath, MAX_STUDY_DENYLIST_BYTES);
    return parseDenylistText(Buffer.from(bytes).toString('utf8'));
  } catch (e) {
    const classified = e instanceof VolumeReadError ? e : classifyVolumeReadFailure(e, volPath);
    if (classified.kind === 'missing_file') {
      return [];
    }
    throw new Error(`${classified.message} ${classified.nextAction}`);
  }
}

export function createStudyAssistantTools(deps: StudyToolDeps) {
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const proposalOnly = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

  const getStudyTemplate = tool(
    'get_study_template',
    'Read a versioned, read-only Value Study Studio template asset by closed allowlist ID (from-session, from-pr, metric_template_v1, claims_matrix_v1, calibration_recipe_v1, worked_example_sdk_bundle, byo_agent_journey_v1).',
    {
      templateId: z.enum(STUDY_TEMPLATE_IDS),
    },
    (args) => {
      const asset = getStudyTemplateAsset(args.templateId);
      if (!asset)
        return Promise.resolve(
          err(deps.wrap, 'get_study_template', new Error(`Unknown templateId: ${args.templateId}`))
        );
      return Promise.resolve(ok(deps.wrap, 'get_study_template', asset));
    },
    { annotations: readOnly }
  );

  const readWorkspaceFileObo = tool(
    'read_workspace_file_obo',
    'Read a single UTF-8 text file (<= 64 KiB) or list entries in a Databricks Git Folder / Workspace path using the signed-in user OBO workspace.workspace:read scope. Blocks traversal, .env/secret files, and binary files.',
    {
      path: z.string().min(1).max(512),
      mode: z.enum(['file', 'list']).default('file'),
    },
    async (args) => {
      try {
        const safePath = assertSafeWorkspacePath(args.path);
        if (args.mode === 'list') {
          const res = await deps.apiCall('GET', '/api/2.0/workspace/list', { path: safePath });
          const objects =
            res && typeof res === 'object' && Array.isArray((res as { objects?: unknown }).objects)
              ? ((res as { objects: Array<Record<string, unknown>> }).objects ?? []).slice(0, 100).map((o) => ({
                  path: typeof o.path === 'string' ? o.path : '',
                  object_type: typeof o.object_type === 'string' ? o.object_type : '',
                  language: typeof o.language === 'string' ? o.language : null,
                }))
              : [];
          return ok(deps.wrap, `workspace:${safePath}`, { path: safePath, entries: objects });
        }

        const exported = await deps.apiCall('GET', '/api/2.0/workspace/export', {
          path: safePath,
          format: 'SOURCE',
        });
        const b64 =
          exported && typeof exported === 'object' && typeof (exported as { content?: unknown }).content === 'string'
            ? (exported as { content: string }).content
            : '';
        if (!b64) {
          throw new Error(`Workspace file ${safePath} returned empty or missing content.`);
        }
        const decoded = Buffer.from(b64, 'base64');
        if (decoded.byteLength > MAX_WORKSPACE_FILE_BYTES) {
          throw new Error(`Workspace file ${safePath} exceeds ${MAX_WORKSPACE_FILE_BYTES} byte cap.`);
        }
        if (decoded.includes(0)) {
          throw new Error(`Refused binary workspace file ${safePath}.`);
        }
        return ok(deps.wrap, `workspace:${safePath}`, {
          path: safePath,
          bytes: decoded.byteLength,
          content: decoded.toString('utf8'),
        });
      } catch (e) {
        return err(deps.wrap, 'read_workspace_file_obo', e);
      }
    },
    { annotations: readOnly }
  );

  const inspectVolumeArtifactObo = tool(
    'inspect_volume_artifact_obo',
    'Inspect a UC Volume directory or artifact (.whl via bounded ZIP central-directory reader extracting *.dist-info/{METADATA,RECORD,entry_points.txt} + README* only with SHA-256; or UTF-8 .md/.json/.yaml/.txt <= 64 KiB) strictly OBO with zero code execution.',
    {
      volumePath: z.string().min(1).max(512),
      mode: z.enum(['inspect', 'list']).default('inspect'),
    },
    async (args) => {
      try {
        assertValidCatalog(deps.catalog);
        const safePath = assertSafeVolumePath(args.volumePath, deps.catalog);
        if (args.mode === 'list') {
          const encoded = safePath
            .split('/')
            .map((seg) => encodeURIComponent(seg))
            .join('/');
          const raw = await deps.apiCall('GET', `/api/2.0/fs/directories${encoded}`);
          const contents =
            raw && typeof raw === 'object' && Array.isArray((raw as { contents?: unknown }).contents)
              ? ((raw as { contents: Array<Record<string, unknown>> }).contents ?? []).slice(0, 100).map((entry) => ({
                  path: typeof entry.path === 'string' ? entry.path : '',
                  name: typeof entry.name === 'string' ? entry.name : '',
                  is_directory: Boolean(entry.is_directory),
                  file_size: typeof entry.file_size === 'number' ? entry.file_size : null,
                }))
              : [];
          return ok(deps.wrap, `volume:${safePath}`, { volumePath: safePath, entries: contents });
        }

        const isZipArchive = safePath.toLowerCase().endsWith('.whl') || safePath.toLowerCase().endsWith('.zip');
        if (!isZipArchive && !ALLOWED_TEXT_EXT_RE.test(safePath)) {
          throw new Error(
            `Unsupported artifact extension for ${safePath}; allowed: .whl, .zip, .md, .json, .yaml, .yml, .txt, .toml.`
          );
        }

        const maxBytes = isZipArchive ? MAX_ZIP_ARCHIVE_BYTES : MAX_TEXT_VOLUME_ARTIFACT_BYTES;
        const bytes = await readVolumeBytesBoundedObo(deps, safePath, maxBytes);

        if (isZipArchive) {
          const parsed = inspectWheelZipBounded(bytes);
          if (!parsed.ok) {
            throw new Error(parsed.error);
          }
          return ok(deps.wrap, `volume:${safePath}`, {
            volumePath: safePath,
            artifactKind: 'wheel_zip',
            sha256: parsed.sha256,
            archiveBytes: parsed.archiveBytes,
            entryCount: parsed.entryCount,
            entriesPreview: parsed.entriesPreview,
            entriesTruncated: parsed.entriesTruncated,
            totalDecompressedBytes: parsed.totalDecompressedBytes,
            metadataFiles: parsed.metadataFiles,
          });
        }

        const buf = Buffer.from(bytes);
        if (buf.byteLength > MAX_TEXT_VOLUME_ARTIFACT_BYTES) {
          throw new Error(`Volume text artifact exceeds ${MAX_TEXT_VOLUME_ARTIFACT_BYTES} byte cap.`);
        }
        if (buf.includes(0)) {
          throw new Error(`Refused binary volume artifact ${safePath}.`);
        }
        return ok(deps.wrap, `volume:${safePath}`, {
          volumePath: safePath,
          artifactKind: 'text',
          bytes: buf.byteLength,
          content: buf.toString('utf8'),
        });
      } catch (e) {
        return err(deps.wrap, 'inspect_volume_artifact_obo', e);
      }
    },
    { annotations: readOnly }
  );

  const readUploadedSessionSummary = tool(
    'read_uploaded_session_summary',
    'Read credential-redacted metadata and summary for uploaded benchmark sessions from <catalog>.cap_evals.benchmark_examples strictly OBO.',
    {
      exampleIds: z.array(z.string().min(1).max(128)).max(25).optional(),
      limit: z.number().int().min(1).max(25).default(10),
    },
    async (args) => {
      try {
        assertValidCatalog(deps.catalog);
        const rows = await deps.runSql(
          `SELECT example_id, source_kind, harness, label, suite_goal, work_type, step_count, created_by, created_at, active
           FROM IDENTIFIER(:tbl)
           ORDER BY created_at DESC
           LIMIT 50`,
          { tbl: `${deps.catalog}.cap_evals.benchmark_examples` }
        );
        const wanted =
          args.exampleIds && args.exampleIds.length > 0 ? new Set(args.exampleIds.map((id) => id.trim())) : null;
        const filtered = rows
          .filter((r) => !wanted || wanted.has(String(r[0] ?? '').trim()))
          .slice(0, args.limit)
          .map((r) => ({
            example_id: r[0] ?? '',
            source_kind: r[1] ?? '',
            harness: r[2] ?? '',
            label: r[3] ?? '',
            suite_goal: r[4] || null,
            work_type: r[5] || null,
            step_count: Number(r[6] ?? 0) || 0,
            created_by: r[7] ?? '',
            created_at: r[8] ?? '',
            active: String(r[9] ?? '').toLowerCase() === 'true',
          }));
        return ok(deps.wrap, 'benchmark_examples', { count: filtered.length, sessions: filtered });
      } catch (e) {
        return err(deps.wrap, 'read_uploaded_session_summary', e);
      }
    },
    { annotations: readOnly }
  );

  const getStudyState = tool(
    'get_study_state',
    'Read the active Value Study Studio latest revision, digests (value_card_digest, study_lock_digest), and Step 8 calibration receipts strictly OBO (pending Phase 0 tables).',
    {
      studyId: z.string().min(1).max(64),
    },
    async (args) => {
      try {
        assertValidCatalog(deps.catalog);
        const studyId = validateStudyId(args.studyId);
        const cols = STUDY_SPECS_EXPLICIT_COLUMNS.join(', ');
        let rows: string[][];
        try {
          rows = await deps.runSql(
            `SELECT ${cols}
             FROM IDENTIFIER(:tbl)
             WHERE study_id = :study_id
             QUALIFY row_number() OVER (PARTITION BY study_id ORDER BY revision_num DESC) = 1`,
            { tbl: `${deps.catalog}.${STUDY_SPECS_TABLE}`, study_id: studyId }
          );
        } catch {
          rows = await deps.runSql(
            `SELECT ${cols}
             FROM IDENTIFIER(:tbl)
             WHERE study_id = :study_id
             QUALIFY row_number() OVER (PARTITION BY study_id ORDER BY revision_num DESC) = 1`,
            { tbl: `${deps.catalog}.${STUDY_SPECS_LOCKED_VIEW}`, study_id: studyId }
          );
        }
        if (rows.length === 0) {
          return ok(deps.wrap, `study:${studyId}`, { found: false, studyId });
        }
        const row = rows[0];
        const calRows = await deps
          .runSql(
            `SELECT calibration_id, value_card_digest, study_lock_digest, suite_digest,
                    known_answer_fp_upper_bound, aa_verdict, known_bad_verdict, overall_trust_status, recorded_at
             FROM IDENTIFIER(:tbl)
             WHERE study_id = :study_id
             ORDER BY recorded_at DESC
             LIMIT 10`,
            { tbl: `${deps.catalog}.${STUDY_CALIBRATION_TABLE}`, study_id: studyId }
          )
          .catch((e: unknown) => {
            if (
              classifyDatabricksError(e) === 'not_found' &&
              /TABLE_OR_VIEW_NOT_FOUND|study_calibration_v1/i.test(errorMessage(e))
            ) {
              return [] as string[][];
            }
            throw e;
          });
        return ok(deps.wrap, `study:${studyId}`, {
          found: true,
          study_id: row[0] ?? studyId,
          revision_num: Number(row[1] ?? 0) || 0,
          status: row[2] ?? 'draft',
          current_step: Number(row[3] ?? 1) || 1,
          value_card_digest: row[9] || null,
          study_lock_digest: row[16] || null,
          calibrations: calRows.map((c) => ({
            calibration_id: c[0] ?? '',
            value_card_digest: c[1] ?? '',
            study_lock_digest: c[2] ?? '',
            suite_digest: c[3] ?? '',
            known_answer_fp_upper_bound: c[4] ? Number(c[4]) : null,
            aa_verdict: c[5] || null,
            known_bad_verdict: c[6] || null,
            overall_trust_status: c[7] || 'fail',
            recorded_at: c[8] ?? '',
          })),
        });
      } catch (e) {
        return err(deps.wrap, 'get_study_state', e);
      }
    },
    { annotations: readOnly }
  );

  const proposeStudyStep = tool(
    'propose_study_step',
    'Propose structured JSON for Value Study Studio Steps 2 (Purpose Brief), 3 (Value Card), 4 (Metric Catalog), 5 (Claims Matrix), 6 (Environment & BYO Runtime Pin), or 7 (Arms). Runs server-side G1/G2/G3/G6 & BYO validators and returns validated JSON only on success. Performs ZERO database writes and NEVER approves, applies, or launches.',
    {
      studyId: z.string().min(1).max(64),
      step: z.union([z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(6), z.literal(7)]),
      payloadJson: z.string().min(2).max(65_536),
      allowedCliExecutables: z.array(z.string().min(1).max(64)).max(20).optional(),
    },
    async (args) => {
      try {
        assertValidCatalog(deps.catalog);
        const studyId = validateStudyId(args.studyId);
        let parsed: unknown;
        try {
          parsed = JSON.parse(args.payloadJson) as unknown;
        } catch {
          throw new Error('payloadJson must be valid JSON.');
        }

        let validatedPayload: unknown;
        if (args.step === 2) {
          validatedPayload = validatePurposeBrief(parsed);
        } else if (args.step === 3) {
          const check = validateStudyCardInput(parsed);
          if (!check.ok) throw new Error(`G1/G2 validation failed: ${check.errors.join(' ')}`);
          validatedPayload = check.value;
        } else if (args.step === 4) {
          const check = validateMetricTemplates(parsed, {
            subjectAllowedExecutables: args.allowedCliExecutables ?? [],
          });
          if (!check.ok) throw new Error(`G3/G4 validation failed: ${check.errors.join(' ')}`);
          validatedPayload = check.value;
        } else if (args.step === 5) {
          validatedPayload = validateClaimsMatrix(parsed);
        } else if (args.step === 6) {
          validatedPayload = validateEnvironmentSpec(parsed);
        } else {
          validatedPayload = validateArmsPlan(parsed);
        }

        const serialized = canonicalJsonStringify(validatedPayload);
        const g2Hits = findProductivityClaimViolations(serialized);
        if (g2Hits.length > 0) {
          throw new Error(`Blocked by G2 non-productivity guardrail: ${g2Hits[0].reason}`);
        }
        const denylist = await readDenylistForStudyTools(deps);
        const g6Hits = scanTextForSensitiveTerms(serialized, denylist);
        if (g6Hits.length > 0) {
          throw new Error(
            `Blocked by G6 sensitive-term / PII guardrail (${Array.from(new Set(g6Hits.map((h) => h.label))).join(', ')}).`
          );
        }

        return ok(deps.wrap, 'propose_study_step', {
          proposalKind: 'study_step_proposal',
          studyId,
          step: args.step,
          persisted: false,
          guardrailsChecked: ['G1', 'G2', 'G3', 'G4', 'G6'],
          payload: validatedPayload,
        });
      } catch (e) {
        return err(deps.wrap, 'propose_study_step', e);
      }
    },
    { annotations: proposalOnly }
  );

  const proposeStageByoStudyConfig = tool(
    'propose_stage_byo_study_config',
    'Propose staging customer BYO agent config, driver, hash-pinned requirements.lock, Claude drop-ins (dropins/5[6-9]-*.json excluding 56-trial-attribution.json), Claude subagents (subagents/*.md), or instructions/CLAUDE.md strictly OBO into P3-3 flat 1-slug cap_evals.study_config paths (<studyId>-<bundleSlug>). Runs full-file secret/denylist scan and lockfile validation BEFORE signing an HMAC click-to-confirm card with per-file SHA-256 previews. Performs ZERO writes until human approver confirms.',
    {
      studyId: z.string().min(1).max(64),
      bundleSlug: z.string().min(1).max(48),
      files: z
        .array(
          z.object({
            relPath: z.string().min(1).max(160),
            content: z.string().min(1).max(65_536),
          })
        )
        .min(1)
        .max(32),
      note: z.string().max(400).optional(),
    },
    async (args) => {
      try {
        assertValidCatalog(deps.catalog);
        if (!deps.proposeDraft) {
          throw new Error('Draft confirmation store is unavailable for propose_stage_byo_study_config.');
        }
        const denylist = await readDenylistForStudyTools(deps);
        const prepared = validateAndPrepareByoStudyConfigStage({
          catalog: deps.catalog,
          studyId: args.studyId,
          bundleSlug: args.bundleSlug,
          files: args.files,
          denylistTerms: denylist,
        });

        const proposal = await deps.proposeDraft({
          action: 'stage_byo_study_config',
          displayAction: 'stage_byo_study_config',
          changeId: `byo-${prepared.studyId}-${prepared.bundleSlug}`.slice(0, 64),
          summary: `Stage ${prepared.overlayFiles.length} governed BYO study_config file(s) to ${prepared.rootVolumePath}`,
          touchesAccess: false,
          params: {
            studyId: prepared.studyId,
            bundleSlug: prepared.bundleSlug,
            rootVolumePath: prepared.rootVolumePath,
            fileCount: prepared.overlayFiles.length,
            ...(args.note?.trim() ? { note: args.note.trim() } : {}),
          },
          overlayFiles: prepared.overlayFiles,
          caveats: [
            `Writes strictly OBO as the signed-in approver into ${prepared.rootVolumePath} (never committed to git; non-approvers receive HTTP 403 with zero SP fallback).`,
            'Requires human click-to-confirm; never approves, applies, launches Harbor runs, or pushes container images.',
          ],
        });

        return ok(deps.wrap, 'propose_stage_byo_study_config', {
          proposal,
          preview: prepared.resultPreview,
        });
      } catch (e) {
        return err(deps.wrap, 'propose_stage_byo_study_config', e);
      }
    },
    { annotations: proposalOnly }
  );

  return [
    getStudyTemplate,
    readWorkspaceFileObo,
    inspectVolumeArtifactObo,
    readUploadedSessionSummary,
    getStudyState,
    proposeStudyStep,
    proposeStageByoStudyConfig,
  ];
}
