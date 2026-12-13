// Governed environment image pin overlay validation & draft preparation (Studio Phase 2, P2-2).
//
// Security & governance invariants:
// - Mirrors `ops/cap_kit_ops/changes.py::check_image_pin` strictly:
//   - Overlay path: `evals/harbor/envs/<env>/images/<slug>.yaml` (plain YAML only).
//   - `base_image` MUST be digest-pinned with `@sha256:<64 hex chars>`.
//   - `uc_volume_wheels` entries MUST live under `/Volumes/<catalog>/<schema>/<volume>/.../*.whl`
//     with no traversal and a 64-hex `sha256`.
//   - `apt_packages` MUST come from the closed safe runtime allowlist.
//   - `allowed_cli_executables` MUST refuse every G3-banned shell, interpreter, or exec-wrapper.
//   - `artifact_registry_tag` MUST be an immutable `<registry>/<repo>:<tag>` (never `:latest`, `:main`, etc.).
// - HARD BOUNDARY: image build and push are strictly the adopter's CI / Colima step
//   (`evals/harbor/sandbox-image/build_custom_image.py`) — NEVER a Databricks Job, and NEVER from `cap-admin`.

import type { InputEditDiffLine } from '../shared/assistant-types';
import { isBannedG3Executable } from '../shared/study-types';
import { MAX_EDITS_BYTES, SHA256_RE, findForbiddenConfigUnicode } from './input-edits';
import { readInstallRecord, type ApiCall, type SqlRunner } from './install-record';

export const IMAGE_PIN_ADOPTER_CI_CAVEAT =
  'Image build & push are performed strictly by the adopter CI / Colima script ' +
  '(evals/harbor/sandbox-image/build_custom_image.py) after human approval and apply — ' +
  'never by a Databricks Job and never from cap-admin.';

export const IMAGE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const IMAGE_DIGEST_RE = /^[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/;
export const IMAGE_TAG_RE = /^[a-z0-9][a-z0-9._/-]*:([a-z0-9][a-z0-9._-]{0,127})$/;
export const IMAGE_CLI_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const WHEEL_SEG_RE = /^[A-Za-z0-9._@+-]+$/;
export const CHANGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const MUTABLE_IMAGE_TAGS: ReadonlySet<string> = new Set([
  'latest',
  'main',
  'master',
  'dev',
  'staging',
  'prod',
  'edge',
  'nightly',
  'canary',
]);

export const ALLOWED_APT_PACKAGES: ReadonlySet<string> = new Set([
  'build-essential',
  'bzip2',
  'ca-certificates',
  'cmake',
  'curl',
  'diffutils',
  'file',
  'g++',
  'gcc',
  'git',
  'graphviz',
  'gzip',
  'jq',
  'less',
  'libffi-dev',
  'libpq-dev',
  'libsqlite3-dev',
  'libssl-dev',
  'locales',
  'make',
  'openjdk-17-jre-headless',
  'patch',
  'pkg-config',
  'python3',
  'python3-dev',
  'python3-pip',
  'python3-venv',
  'ripgrep',
  'sqlite3',
  'tar',
  'tree',
  'tzdata',
  'unzip',
  'xz-utils',
  'zip',
]);

const EXTRA_BANNED_IMAGE_CLIS: ReadonlySet<string> = new Set([
  'chroot',
  'curl',
  'docker',
  'eval',
  'exec',
  'kubectl',
  'nc',
  'ncat',
  'node',
  'nsenter',
  'podman',
  'python3',
  'scp',
  'socat',
  'ssh',
  'su',
  'sudo',
  'wget',
]);

export interface ImageWheelPin {
  path: string;
  sha256: string;
}

export type DraftEnvironmentImagePayload =
  | {
      mode: 'set_image';
      slug: string;
      base_image: string;
      uc_volume_wheels: ImageWheelPin[];
      apt_packages: string[];
      allowed_cli_executables: string[];
      artifact_registry_tag: string;
      description?: string;
    }
  | {
      mode: 'remove_image';
      slug: string;
    };

export interface ValidatedDraftEnvironmentImageInput {
  changeId: string;
  editsJson: string;
  note: string;
  expectedInstalledDigest: string;
  expectedBaseRelease: string;
}

export interface PreparedDraftEnvironmentImage {
  changeId: string;
  payload: DraftEnvironmentImagePayload;
  editsJson: string;
  note: string;
  installedDigest: string;
  baseRelease: string;
  summary: string;
  touchesAccess: false;
  diffLines: InputEditDiffLine[];
  caveats: string[];
  kitYamlHasComments: false;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function checkNoInvisibleUnicode(val: unknown, where: string): string | null {
  if (typeof val === 'string') {
    const bad = findForbiddenConfigUnicode(val);
    if (bad) return `${where} contains forbidden Unicode character ${bad}.`;
    return null;
  }
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i += 1) {
      const err = checkNoInvisibleUnicode(val[i], `${where}[${i}]`);
      if (err) return err;
    }
    return null;
  }
  if (isPlainObject(val)) {
    for (const [k, v] of Object.entries(val)) {
      const kErr = checkNoInvisibleUnicode(k, `${where} key`);
      if (kErr) return kErr;
      const vErr = checkNoInvisibleUnicode(v, `${where}.${k}`);
      if (vErr) return vErr;
    }
  }
  return null;
}

export function validateDraftEnvironmentImagePayload(
  raw: unknown
): { ok: true; value: DraftEnvironmentImagePayload } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Environment image payload must be a JSON object.' };
  }
  const invErr = checkNoInvisibleUnicode(raw, 'draft_environment_image');
  if (invErr) return { ok: false, error: invErr };

  const mode = raw.mode;
  if (mode !== 'set_image' && mode !== 'remove_image') {
    return { ok: false, error: "draft_environment_image mode must be 'set_image' or 'remove_image'." };
  }

  const slug = typeof raw.slug === 'string' ? raw.slug.trim() : '';
  if (!IMAGE_SLUG_RE.test(slug)) {
    return { ok: false, error: 'slug must match ^[a-z0-9][a-z0-9_-]{0,63}$.' };
  }

  if (mode === 'remove_image') {
    const allowedRm = new Set(['mode', 'slug']);
    const extra = Object.keys(raw).filter((k) => !allowedRm.has(k));
    if (extra.length > 0) {
      return { ok: false, error: `Unexpected key(s) for remove_image: ${extra.join(', ')}.` };
    }
    return { ok: true, value: { mode: 'remove_image', slug } };
  }

  const allowedSet = new Set([
    'mode',
    'slug',
    'base_image',
    'uc_volume_wheels',
    'apt_packages',
    'allowed_cli_executables',
    'artifact_registry_tag',
    'description',
  ]);
  const extra = Object.keys(raw).filter((k) => !allowedSet.has(k));
  if (extra.length > 0) {
    return { ok: false, error: `Unknown key(s) in environment image pin: ${extra.join(', ')}.` };
  }

  const baseImage = typeof raw.base_image === 'string' ? raw.base_image.trim() : '';
  if (!IMAGE_DIGEST_RE.test(baseImage)) {
    return { ok: false, error: 'base_image must be digest-pinned with @sha256:<64 hex chars>.' };
  }

  const rawWheels: unknown = raw.uc_volume_wheels ?? [];
  if (!Array.isArray(rawWheels) || rawWheels.length > 32) {
    return { ok: false, error: 'uc_volume_wheels must be an array of at most 32 entries.' };
  }
  const wheelList: unknown[] = rawWheels;
  const wheels: ImageWheelPin[] = [];
  const seenWheelPaths = new Set<string>();
  for (let i = 0; i < wheelList.length; i += 1) {
    const entry = wheelList[i];
    if (!isPlainObject(entry)) {
      return { ok: false, error: `uc_volume_wheels[${i}] must be an object with path and sha256.` };
    }
    const extraW = Object.keys(entry).filter((k) => k !== 'path' && k !== 'sha256');
    if (extraW.length > 0) {
      return { ok: false, error: `uc_volume_wheels[${i}] has unknown key(s): ${extraW.join(', ')}.` };
    }
    const wPath = typeof entry.path === 'string' ? entry.path.trim() : '';
    const wSha = typeof entry.sha256 === 'string' ? entry.sha256.trim() : '';
    if (!wPath.startsWith('/Volumes/') || !wPath.endsWith('.whl')) {
      return {
        ok: false,
        error: `uc_volume_wheels[${i}].path must be a /Volumes/<catalog>/<schema>/<volume>/.../*.whl path.`,
      };
    }
    if (wPath.length > 256 || wPath.includes('\\') || wPath.split('/').includes('..')) {
      return { ok: false, error: `uc_volume_wheels[${i}].path contains traversal or exceeds 256 chars.` };
    }
    const segs = wPath.split('/').slice(1);
    if (segs.length < 5 || segs.some((s) => !WHEEL_SEG_RE.test(s) || s === '.' || s === '..' || s.startsWith('-'))) {
      return { ok: false, error: `uc_volume_wheels[${i}].path has invalid path segments.` };
    }
    if (seenWheelPaths.has(wPath)) {
      return { ok: false, error: `uc_volume_wheels[${i}].path is duplicated: ${wPath}.` };
    }
    seenWheelPaths.add(wPath);
    if (!SHA256_RE.test(wSha)) {
      return { ok: false, error: `uc_volume_wheels[${i}].sha256 must be 64 lowercase hex chars.` };
    }
    wheels.push({ path: wPath, sha256: wSha });
  }

  const rawApt: unknown = raw.apt_packages ?? [];
  if (!Array.isArray(rawApt) || rawApt.length > 32) {
    return { ok: false, error: 'apt_packages must be an array of at most 32 allowlisted package names.' };
  }
  const aptList: unknown[] = rawApt;
  const aptPackages: string[] = [];
  for (let i = 0; i < aptList.length; i += 1) {
    const item = aptList[i];
    const pkg = typeof item === 'string' ? item.trim() : '';
    if (!ALLOWED_APT_PACKAGES.has(pkg)) {
      return {
        ok: false,
        error: `apt_packages[${i}] (${JSON.stringify(item)}) is not in the allowlisted apt_packages set.`,
      };
    }
    aptPackages.push(pkg);
  }

  const rawClis: unknown = raw.allowed_cli_executables ?? [];
  if (!Array.isArray(rawClis) || rawClis.length > 32) {
    return { ok: false, error: 'allowed_cli_executables must be an array of at most 32 executable names.' };
  }
  const cliList: unknown[] = rawClis;
  const clis: string[] = [];
  for (let i = 0; i < cliList.length; i += 1) {
    const item = cliList[i];
    const exe = typeof item === 'string' ? item.trim() : '';
    if (!IMAGE_CLI_RE.test(exe)) {
      return {
        ok: false,
        error: `allowed_cli_executables[${i}] (${JSON.stringify(item)}) must be a plain lowercase executable name.`,
      };
    }
    if (isBannedG3Executable(exe) || EXTRA_BANNED_IMAGE_CLIS.has(exe)) {
      return {
        ok: false,
        error: `allowed_cli_executables[${i}] (${JSON.stringify(exe)}) is banned (shell, interpreter, or exec-wrapper).`,
      };
    }
    clis.push(exe);
  }

  const tag = typeof raw.artifact_registry_tag === 'string' ? raw.artifact_registry_tag.trim() : '';
  const mTag = IMAGE_TAG_RE.exec(tag);
  if (!mTag) {
    return { ok: false, error: 'artifact_registry_tag must be an immutable <registry>/<repo>:<tag> reference.' };
  }
  if (MUTABLE_IMAGE_TAGS.has(mTag[1])) {
    return {
      ok: false,
      error: `artifact_registry_tag tag ${JSON.stringify(mTag[1])} must be immutable (never latest/main/dev/prod).`,
    };
  }

  let description: string | undefined;
  if (raw.description !== undefined && raw.description !== null) {
    if (typeof raw.description !== 'string' || raw.description.length > 512) {
      return { ok: false, error: 'description must be a string of at most 512 chars.' };
    }
    description = raw.description;
  }

  return {
    ok: true,
    value: {
      mode: 'set_image',
      slug,
      base_image: baseImage,
      uc_volume_wheels: wheels,
      apt_packages: aptPackages,
      allowed_cli_executables: clis,
      artifact_registry_tag: tag,
      ...(description !== undefined ? { description } : {}),
    },
  };
}

export function validateDraftEnvironmentImageInput(input: {
  changeId?: unknown;
  editsJson?: unknown;
  note?: unknown;
  expectedInstalledDigest?: unknown;
  expectedBaseRelease?: unknown;
}): { ok: true; value: ValidatedDraftEnvironmentImageInput } | { ok: false; error: string; nextAction: string } {
  const changeId = typeof input.changeId === 'string' ? input.changeId.trim() : '';
  if (!CHANGE_ID_RE.test(changeId)) {
    return {
      ok: false,
      error: 'changeId must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$',
      nextAction: 'Provide a plain changeId (letters, digits, dot, underscore, hyphen).',
    };
  }
  const editsJson = typeof input.editsJson === 'string' ? input.editsJson : '';
  if (!editsJson.trim()) {
    return {
      ok: false,
      error: 'editsJson is required for draft_environment_image',
      nextAction: 'Re-propose the environment image pin draft.',
    };
  }
  if (Buffer.byteLength(editsJson, 'utf8') > MAX_EDITS_BYTES) {
    return {
      ok: false,
      error: `editsJson exceeds ${MAX_EDITS_BYTES} byte cap for draft_environment_image`,
      nextAction: 'Keep the environment image pin payload within 8 KB.',
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(editsJson);
  } catch {
    return {
      ok: false,
      error: 'editsJson is not valid JSON for draft_environment_image',
      nextAction: 'Re-propose the environment image pin draft.',
    };
  }
  const checked = validateDraftEnvironmentImagePayload(parsed);
  if (!checked.ok) {
    return {
      ok: false,
      error: checked.error,
      nextAction: 'Fix the environment image pin fields and retry.',
    };
  }
  const expectedInstalledDigest =
    typeof input.expectedInstalledDigest === 'string' ? input.expectedInstalledDigest.trim() : '';
  const expectedBaseRelease = typeof input.expectedBaseRelease === 'string' ? input.expectedBaseRelease.trim() : '';
  if (!SHA256_RE.test(expectedInstalledDigest) || !SHA256_RE.test(expectedBaseRelease)) {
    return {
      ok: false,
      error: 'Installed digest and base release must be 64-char SHA-256 digests.',
      nextAction: 'Refresh the page and re-propose the draft.',
    };
  }
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 500) : '';
  return {
    ok: true,
    value: {
      changeId,
      editsJson: JSON.stringify(checked.value),
      note,
      expectedInstalledDigest,
      expectedBaseRelease,
    },
  };
}

export async function prepareDraftEnvironmentImageDraft(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  changeId: unknown;
  payload: unknown;
  note?: unknown;
}): Promise<PreparedDraftEnvironmentImage> {
  const changeId = typeof opts.changeId === 'string' ? opts.changeId.trim() : '';
  if (!CHANGE_ID_RE.test(changeId)) {
    throw new Error('changeId must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$.');
  }
  const checked = validateDraftEnvironmentImagePayload(opts.payload);
  if (!checked.ok) throw new Error(checked.error);

  const recRes = await readInstallRecord(opts.apiCall, opts.kitFolder, opts.catalog);
  if (!recRes.ok) {
    throw new Error(recRes.error);
  }
  const baseRelease = recRes.record?.release ?? '';
  const installedDigest = recRes.record?.inputsDigest ?? '';
  if (!SHA256_RE.test(baseRelease) || !SHA256_RE.test(installedDigest)) {
    throw new Error('Installed release record is missing release or inputs_digest; cannot draft image pin.');
  }

  const editsJson = JSON.stringify(checked.value);
  if (Buffer.byteLength(editsJson, 'utf8') > MAX_EDITS_BYTES) {
    throw new Error(`Environment image pin payload exceeds ${MAX_EDITS_BYTES} byte limit.`);
  }
  const note = typeof opts.note === 'string' ? opts.note.trim().slice(0, 500) : '';
  const overlayFile = `evals/harbor/envs/${opts.target}/images/${checked.value.slug}.yaml`;

  const diffLines: InputEditDiffLine[] =
    checked.value.mode === 'remove_image'
      ? [
          {
            file: overlayFile,
            path: checked.value.slug,
            op: 'delete',
            oldValue: 'pinned',
            newValue: null,
            accessImpact: false,
          },
        ]
      : [
          {
            file: overlayFile,
            path: 'base_image',
            op: 'set',
            oldValue: null,
            newValue: checked.value.base_image,
            accessImpact: false,
          },
          {
            file: overlayFile,
            path: 'artifact_registry_tag',
            op: 'set',
            oldValue: null,
            newValue: checked.value.artifact_registry_tag,
            accessImpact: false,
          },
          {
            file: overlayFile,
            path: 'uc_volume_wheels',
            op: 'set',
            oldValue: null,
            newValue: checked.value.uc_volume_wheels.map((w) => `${w.path} (${w.sha256.slice(0, 12)})`),
            accessImpact: false,
          },
          {
            file: overlayFile,
            path: 'apt_packages',
            op: 'set',
            oldValue: null,
            newValue: checked.value.apt_packages,
            accessImpact: false,
          },
          {
            file: overlayFile,
            path: 'allowed_cli_executables',
            op: 'set',
            oldValue: null,
            newValue: checked.value.allowed_cli_executables,
            accessImpact: false,
          },
        ];

  const summary =
    checked.value.mode === 'remove_image'
      ? `Remove governed environment image pin ${overlayFile}`
      : `Pin governed environment image ${overlayFile} -> ${checked.value.artifact_registry_tag}`;

  return {
    changeId,
    payload: checked.value,
    editsJson,
    note,
    installedDigest,
    baseRelease,
    summary,
    touchesAccess: false,
    diffLines,
    caveats: [IMAGE_PIN_ADOPTER_CI_CAVEAT],
    kitYamlHasComments: false,
  };
}
