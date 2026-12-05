/**
 * Server-side blindness scrubber for `/review` (spec §5, b01b9c39 S1, Contract v3 §2).
 *
 * Uses the server's ONE secret redactor (`../redact.ts`, parity with `integrity.redact`)
 * plus `faithfulness.scrub` term-matching, self-identifying signature stripping,
 * source-verified harness config path hiding (covering every `ug` harness + Genie Code CLI),
 * model-name scrubbing in code/strings (with task-request exception), and `question_prompt` linting.
 */

import {
  DEFAULT_QUESTION_PROMPT,
  HIDDEN_CONFIG_FILE_LABEL,
  MAX_QUESTION_PROMPT_LENGTH,
} from '../../shared/review-types';
import { redactSecrets } from '../redact';

export const SETUP_DETAIL_REMOVED = '[setup detail removed]';
export const AGENT_SIGNATURE_REMOVED = '[agent signature removed]';
export const SECRET_REDACTED = '[redacted]';

const MIN_TERM_CHARS = 4;

/**
 * Source-verified harness configuration directories (trailing `/`) across every `ug` harness
 * plus Genie Code CLI (verified in `cleanup-to-owner.md` 09:00Z §4).
 */
export const HARNESS_CONFIG_DIRS: readonly string[] = [
  '.claude/',
  '.claude-plugin/',
  '.codex/',
  '.agents/',
  '.copilot/',
  '.github/instructions/',
  '.github/agents/',
  '.github/hooks/',
  '.github/skills/',
  '.github/prompts/',
  '.cursor/',
  '.cursor-plugin/',
  '.gemini/',
  '.opencode/',
  '.kilocode/',
  '.kilo/',
  '.pi/',
  '.genie/',
] as const;

/**
 * Source-verified harness configuration filenames / relative paths (matched case-insensitively
 * on basename or full normalized relative path).
 */
export const HARNESS_CONFIG_FILES: readonly string[] = [
  'claude.md',
  'claude.local.md',
  '.mcp.json',
  '.claude.json',
  'agents.md',
  'agents.override.md',
  '.github/copilot-instructions.md',
  '.github/lsp.json',
  '.vscode/mcp.json',
  '.cursorrules',
  '.cursorignore',
  'gemini.md',
  '.geminiignore',
  'opencode.json',
  'opencode.jsonc',
  'kilo.json',
  'kilo.jsonc',
  '.kilorules',
] as const;

/**
 * Explicit multi-word harness product names and kit-owned model service IDs scrubbed from
 * requests, paths, and code. Deliberately excludes generic code prefixes (`cand_`, `curr_`,
 * `run_`, `trial_`), bare `codex`, and `databricks-*` packages so normal application code
 * (`current_user()`, `run_tests`, `run_id`, `trial_period_days`, `candidate_list`,
 * `current_version`, `databricks-sdk==...`, `codex = ...`) survives untouched (M1).
 * Exact measurement run/trial/candidate/harness/model IDs come from `ctx.terms`.
 */
const GENERIC_SETUP_IDENTIFIER_RE =
  /(?<![A-Za-z0-9_])(?:coding_(?:default|fast|opus|codex|unpriced)|claude\s+code|claude-code|cursor\s+agent|copilot\s+cli|gemini\s+cli|genie\s+code(?:\s+cli)?|codex\s+cli|opencode|kilocode)(?![A-Za-z0-9_])/gi;

/**
 * Real model-family names as whole tokens (not bare words or generic package prefixes like `databricks-sdk`).
 * Covers all model families & `bundles/core/resources/model_services*.yml` destinations (incl. `gpt-4o`,
 * `gpt-4o-mini`, `gpt-6-sol`, `gpt-6-1-sol`, `claude-*-5-5`, `gemini-*`, `databricks-*`, `system.ai.*`).
 * Kept ONLY if the exact model token appears in the raw request text before scrubbing (§5).
 */
const GENERIC_MODEL_NAME_RE =
  /(?<![A-Za-z0-9_])(?:(?:models\/)?system\.ai\.(?:databricks-)?(?:claude|gpt|gemini|llama|meta|dbrx|mixtral|qwen|deepseek)(?:[A-Za-z0-9._-]*[A-Za-z0-9])?|databricks-(?:claude|gpt|gemini|llama|meta-llama|dbrx|mixtral|qwen|deepseek)(?:[A-Za-z0-9._-]*[A-Za-z0-9])?|claude-(?:opus|sonnet|haiku)(?:-(?:[A-Za-z0-9._-]*[A-Za-z0-9]))?|claude-\d+(?:\.\d+)?(?:-(?:[A-Za-z0-9._-]*[A-Za-z0-9]))*|gpt-\d+(?:\.\d+)?(?:o)?(?:-[A-Za-z0-9]+)*|o[134](?:-(?:mini|preview|pro|high))+|gemini-\d+(?:\.\d+)?(?:-(?:[A-Za-z0-9._-]*[A-Za-z0-9]))*)(?![A-Za-z0-9_])/gi;

const AGENT_SIGNATURE_LINE_RE =
  /co-authored-by\s*:|generated\s+(?:with|by)\s+(?:claude|codex|copilot|cursor|gemini|opencode|kilocode|genie|anthropic|openai|ai\b|llm\b|coding\s+agent)|(?:^\s*[+-]?\s*(?:\/\/|#|\/\*|\*|<!--).*?(?:\b(?:claude\s+code|claude-code|codex\s+cli|copilot\s+cli|cursor\s+agent|gemini\s+cli|genie\s+code|opencode|kilocode)\b|(?<![A-Za-z0-9_])(?:claude-(?:opus|sonnet|haiku)(?:-(?:[A-Za-z0-9._-]*[A-Za-z0-9]))?|gpt-\d+(?:\.\d+)?(?:o)?(?:-[A-Za-z0-9]+)*|gemini-\d+(?:\.\d+)?(?:-(?:[A-Za-z0-9._-]*[A-Za-z0-9]))*)))/i;

const PROSE_FILE_EXT_RE = /\.(?:md|markdown|mdx|txt|rst|adoc)$/i;

/**
 * 4c 11:10Z + 11:32Z: in ADDED lines (`+...`) of prose files (`.md`, `.markdown`, `.mdx`, `.txt`, `.rst`, `.adoc`),
 * scrub authorship signatures only when the line pairs an authorship verb (`written|generated|created|authored by/with`)
 * with a harness name, leaving ordinary prose mentions (e.g. tasks about Claude) untouched.
 */
const PROSE_AUTHORSHIP_LINE_RE =
  /\b(?:written|generated|created|authored)\s+(?:by|with)\s+(?:the\s+)?(?:claude(?:\s+code)?|claude-code|codex(?:\s+cli)?|copilot(?:\s+cli)?|cursor(?:\s+agent)?|gemini(?:\s+cli)?|opencode|kilocode|kilo(?:\s+code)?|genie(?:\s+code)?(?:\s+cli)?)\b/i;

const QUESTION_PROMPT_FORBIDDEN_WORD_RE =
  /\b(?:setup|setups|arm|arms|candidate|current|model|models|harness|harnesses|grader|graders|graded|test|tests|verdict|verdicts|cutoff|strict|counts\s+as|correct|correctly|fixed|pass|passed|fail|failed|judge|judged)\b/i;

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeRelPath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim();
}

/**
 * Checks whether a normalized relative path matches an EXACT source-verified harness
 * configuration directory segment or filename (never prefix-matching normal source paths
 * like `app/db/cursor.py`, `src/kilometers.py`, or `services/claude_summarizer.py`, M1).
 */
export function isHarnessConfigPath(rawPath: string): boolean {
  const norm = normalizeRelPath(rawPath);
  if (!norm) return false;
  const lower = norm.toLowerCase();
  const base = lower.split('/').pop() ?? lower;

  for (const dir of HARNESS_CONFIG_DIRS) {
    if (lower.startsWith(dir) || lower.includes(`/${dir}`)) {
      return true;
    }
  }
  for (const file of HARNESS_CONFIG_FILES) {
    if (file.includes('/')) {
      if (lower === file || lower.endsWith(`/${file}`)) return true;
    } else if (base === file) {
      return true;
    }
  }
  return false;
}

/**
 * Spec §5 exception: if the raw task request explicitly names this harness config file
 * (e.g. "add an AGENTS.md" or "update .github/copilot-instructions.md"), the file IS the task
 * and should be shown instead of hidden.
 */
export function requestExplicitlyMentionsPath(rawRequest: string, rawPath: string): boolean {
  if (!rawRequest || !rawPath) return false;
  const norm = normalizeRelPath(rawPath);
  if (!norm) return false;
  const lowerReq = rawRequest.toLowerCase();
  const lowerPath = norm.toLowerCase();
  if (lowerReq.includes(lowerPath)) return true;

  const base = lowerPath.split('/').pop() ?? '';
  if (base.length >= 4) {
    const baseRe = new RegExp(`(?<![\\w./-])${escapeRegex(base)}(?![\\w-])`, 'i');
    if (baseRe.test(rawRequest)) return true;
  }
  const firstDir = lowerPath.includes('/') ? `${lowerPath.split('/')[0]}/` : '';
  if (firstDir && HARNESS_CONFIG_DIRS.includes(firstDir) && lowerReq.includes(firstDir)) {
    return true;
  }
  return false;
}

/**
 * Extracts model tokens mentioned in the raw request before scrubbing so task-requested
 * model names in code (e.g. `MODEL = "claude-opus-4"`) can stay when the task asked for them (§5).
 */
export function extractRequestMentionedModelTokens(rawRequest: string): Set<string> {
  const out = new Set<string>();
  if (!rawRequest) return out;
  const matches = rawRequest.match(GENERIC_MODEL_NAME_RE);
  if (matches) {
    for (const m of matches) {
      out.add(m.toLowerCase());
    }
  }
  return out;
}

export interface ScrubContext {
  /** Measurement's own distinguishing terms: harness names, model/service names of both setups, candidate/run/trial/comparison IDs. */
  terms?: ReadonlyArray<string>;
  /** Original request text BEFORE scrubbing (used strictly for §5 model-name and config-file task exceptions). */
  rawRequest?: string;
}

export interface ScrubTextResult {
  text: string;
  scrubbedCount: number;
}

function buildTermRegexes(terms: ReadonlyArray<string> | undefined): RegExp[] {
  if (!terms || terms.length === 0) return [];
  const unique = Array.from(
    new Set(
      terms
        .filter((t): t is string => typeof t === 'string')
        .map((t) => t.trim())
        .filter((t) => t.length >= MIN_TERM_CHARS)
    )
  ).sort((a, b) => b.length - a.length);

  // Contract v4 S1 boundary: `(?<![A-Za-z0-9_])<term>(?![A-Za-z0-9_])` matching Python `faithfulness.scrub`
  // so hyphen-joined (`sample_harness_x-repo`) and dot-joined (`foo.coding_opus`) occurrences are scrubbed.
  return unique.map((term) => new RegExp(`(?<![A-Za-z0-9_])${escapeRegex(term)}(?![A-Za-z0-9_])`, 'gi'));
}

/**
 * Scrubs a single text span (request, repo, path, or code line) using the server's one secret
 * redactor (`redactSecrets`) plus measurement terms, generic setup IDs, and model names.
 */
export function scrubBlindText(
  input: string,
  ctx: ScrubContext = {},
  options: { allowRequestMentionedModels?: boolean } = {}
): ScrubTextResult {
  if (!input) return { text: '', scrubbedCount: 0 };
  let text = input;
  let scrubbedCount = 0;

  const allowedModels = options.allowRequestMentionedModels
    ? extractRequestMentionedModelTokens(ctx.rawRequest ?? '')
    : new Set<string>();

  // 1. Real model-family whole tokens FIRST (4c M1': prevents shorter terms like `claude`
  //    from turning `claude-opus-4-1` into `[setup detail removed]-opus-4-1`).
  //    Task-requested model tokens are temporarily shielded so shorter exact terms in Step 3
  //    cannot partially mangle them either.
  const preservedModels: string[] = [];
  text = text.replace(GENERIC_MODEL_NAME_RE, (match) => {
    if (options.allowRequestMentionedModels && allowedModels.has(match.toLowerCase())) {
      const idx = preservedModels.length;
      preservedModels.push(match);
      return `\u0000CAP_ALLOWED_MODEL_${idx}\u0000`;
    }
    scrubbedCount += 1;
    return SETUP_DETAIL_REMOVED;
  });

  // 2. Measurement's own distinguishing terms (`faithfulness.scrub` parity, longest-first)
  //    BEFORE generic `coding_*` fallbacks so full paths like `anthropic/prod_cat.cap_gateway.coding_default`
  //    are replaced as a single unit instead of leaving `anthropic/prod_cat.cap_gateway.` behind.
  for (const re of buildTermRegexes(ctx.terms)) {
    text = text.replace(re, (match) => {
      if (options.allowRequestMentionedModels && allowedModels.has(match.toLowerCase())) {
        return match;
      }
      scrubbedCount += 1;
      return SETUP_DETAIL_REMOVED;
    });
  }

  // 3. Explicit multi-word harness product names & kit-owned model service IDs (fallback when not in `ctx.terms`).
  text = text.replace(GENERIC_SETUP_IDENTIFIER_RE, () => {
    scrubbedCount += 1;
    return SETUP_DETAIL_REMOVED;
  });

  for (let i = 0; i < preservedModels.length; i++) {
    text = text.split(`\u0000CAP_ALLOWED_MODEL_${i}\u0000`).join(preservedModels[i]);
  }

  // 4. Canonical secret redaction (ONE server redactor, integrity.redact parity).
  const afterSecrets = redactSecrets(text, SECRET_REDACTED);
  if (afterSecrets !== text) {
    scrubbedCount += 1;
    text = afterSecrets;
  }

  return { text, scrubbedCount };
}

/**
 * Scrubs a unified diff patch line-by-line:
 * - Self-identifying agent signature lines (`Co-authored-by:`, `Generated with ...`, harness/model comments) -> `[agent signature removed]`.
 * - In ADDED lines of `.md`/`.txt` files, authorship prose lines (`written/generated/created/authored by <harness>`) -> `[agent signature removed]`.
 * - Model-family tokens, multi-word harness names, measurement terms (respecting §5 task-request exception), and secrets.
 */
export function scrubBlindPatch(
  rawPatch: string,
  ctx: ScrubContext = {},
  options: { filePath?: string } = {}
): { patch: string; scrubbedLines: number } {
  if (!rawPatch) return { patch: '', scrubbedLines: 0 };
  const isProseFile = Boolean(options.filePath && PROSE_FILE_EXT_RE.test(options.filePath.trim()));
  let scrubbedLines = 0;
  const lines = rawPatch.replace(/\r\n/g, '\n').split('\n');
  const out = lines.map((line) => {
    const isAddedProseAuthorship =
      isProseFile && line.startsWith('+') && !line.startsWith('+++') && PROSE_AUTHORSHIP_LINE_RE.test(line);
    if (AGENT_SIGNATURE_LINE_RE.test(line) || isAddedProseAuthorship) {
      scrubbedLines += 1;
      const prefix = line.startsWith('+') || line.startsWith('-') || line.startsWith(' ') ? line[0] : '';
      return `${prefix}${AGENT_SIGNATURE_REMOVED}`;
    }
    const res = scrubBlindText(line, ctx, { allowRequestMentionedModels: true });
    if (res.scrubbedCount > 0) {
      scrubbedLines += 1;
    }
    return res.text;
  });
  return { patch: out.join('\n'), scrubbedLines };
}

/**
 * Scrubs a file path for a diff entry. Returns `{ hidden: true, path: 'agent configuration file (hidden)' }`
 * when the path is a harness configuration file NOT explicitly named by the raw request (§5).
 */
export function scrubBlindFilePath(
  rawPath: string,
  ctx: ScrubContext = {}
): { path: string; hidden: boolean; scrubbed: boolean } {
  const norm = normalizeRelPath(rawPath);
  if (isHarnessConfigPath(norm) && !requestExplicitlyMentionsPath(ctx.rawRequest ?? '', norm)) {
    return { path: HIDDEN_CONFIG_FILE_LABEL, hidden: true, scrubbed: true };
  }
  const res = scrubBlindText(norm, ctx, { allowRequestMentionedModels: false });
  return { path: res.text, hidden: false, scrubbed: res.scrubbedCount > 0 };
}

/**
 * Scrubs and lints a suite-supplied `question_prompt` (§5 / Contract v3 §2).
 * Falls back to `DEFAULT_QUESTION_PROMPT` ("Would you accept this change?") if empty,
 * over 120 chars, or containing any forbidden setup/model/harness/grader/test/verdict/cutoff/"correct"/"fixed" word.
 */
export function lintQuestionPrompt(
  rawPrompt: string | null | undefined,
  ctx: ScrubContext = {}
): {
  text: string;
  valid: boolean;
  reason?: string;
} {
  if (typeof rawPrompt !== 'string' || !rawPrompt.trim()) {
    return { text: DEFAULT_QUESTION_PROMPT, valid: true };
  }
  const scrubbed = scrubBlindText(rawPrompt.replace(/\s+/g, ' ').trim(), ctx, {
    allowRequestMentionedModels: false,
  });
  if (scrubbed.scrubbedCount > 0) {
    return { text: DEFAULT_QUESTION_PROMPT, valid: false, reason: 'contained_setup_identifier' };
  }
  if (scrubbed.text.length > MAX_QUESTION_PROMPT_LENGTH) {
    return { text: DEFAULT_QUESTION_PROMPT, valid: false, reason: 'exceeds_120_chars' };
  }
  if (QUESTION_PROMPT_FORBIDDEN_WORD_RE.test(scrubbed.text)) {
    return { text: DEFAULT_QUESTION_PROMPT, valid: false, reason: 'forbidden_hint_word' };
  }
  return { text: scrubbed.text, valid: true };
}
