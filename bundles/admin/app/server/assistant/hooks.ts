// Deterministic prompt-injection isolation and secret redaction hooks for the In-App Kit Assistant.
// Every untrusted tool result and replayed session turn passes through wrapUntrustedData(), which:
// 1. Redacts secret patterns (Databricks tokens, Bearer headers, token=/secret= assignments) with linear regexes.
// 2. Escapes closing/opening <untrusted_data> tags so untrusted content can never break out of its XML fence.
// 3. Truncates inner content cleanly to <= maxBytes UTF-8 bytes without splitting multi-byte code points.

import type { HookCallbackMatcher, HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';
import type { AssistantToolEvent } from '../../shared/assistant-types';
import { redactSecrets as sharedRedactSecrets } from '../redact';

export const DEFAULT_UNTRUSTED_MAX_BYTES = 16_384;

// Matches any opening or closing <untrusted_data ...> tag or unclosed </untrusted_data fragment.
const UNTRUSTED_CLOSE_TAG_RE = /<\/\s*untrusted_data\b[^>]*>/gi;
const UNTRUSTED_CLOSE_FRAGMENT_RE = /<\/\s*untrusted_data\b/gi;
const UNTRUSTED_OPEN_TAG_RE = /<\s*untrusted_data\b[^>]*>/gi;

const SAFE_SOURCE_RE = /[^A-Za-z0-9._:/-]/g;

export function redactSecrets(input: string): string {
  return sharedRedactSecrets(input, '[REDACTED]');
}

export function escapeUntrustedTags(input: string): string {
  return input
    .replace(UNTRUSTED_CLOSE_TAG_RE, '&lt;/untrusted_data&gt;')
    .replace(UNTRUSTED_CLOSE_FRAGMENT_RE, '&lt;/untrusted_data')
    .replace(UNTRUSTED_OPEN_TAG_RE, '&lt;untrusted_data&gt;');
}

export function sanitizeSourceLabel(source: string): string {
  const cleaned = source.replace(SAFE_SOURCE_RE, '_').slice(0, 128);
  return cleaned.length > 0 ? cleaned : 'unknown';
}

// Truncate a string to at most maxBytes UTF-8 bytes without cutting a multi-byte character in half.
export function truncateUtf8(input: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) {
    return { text: '', truncated: input.length > 0 };
  }
  const buf = Buffer.from(input, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { text: input, truncated: false };
  }
  let end = maxBytes;
  // Back up over UTF-8 continuation bytes (10xxxxxx) and any incomplete leading byte.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  // Verify the last character starting at `end` isn't a multi-byte sequence cut short.
  if (end > 0) {
    let lead = end - 1;
    while (lead > 0 && (buf[lead] & 0xc0) === 0x80) {
      lead -= 1;
    }
    const firstByte = buf[lead];
    const expectedLen =
      (firstByte & 0x80) === 0
        ? 1
        : (firstByte & 0xe0) === 0xc0
          ? 2
          : (firstByte & 0xf0) === 0xe0
            ? 3
            : (firstByte & 0xf8) === 0xf0
              ? 4
              : 1;
    if (lead + expectedLen > end) {
      end = lead;
    }
  }
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

export interface WrappedUntrustedData {
  text: string;
  truncated: boolean;
}

export function wrapUntrustedData(
  source: string,
  content: string,
  maxBytes: number = DEFAULT_UNTRUSTED_MAX_BYTES
): WrappedUntrustedData {
  const safeSource = sanitizeSourceLabel(source);
  const sanitized = escapeUntrustedTags(redactSecrets(content));
  const cap = Math.max(0, Math.floor(maxBytes));
  const { text: body, truncated } = truncateUtf8(sanitized, cap);
  const suffix = truncated ? '\n...[truncated]' : '';
  return {
    text: `<untrusted_data source="${safeSource}">\n${body}${suffix}\n</untrusted_data>`,
    truncated,
  };
}

function serializeToolResponse(response: unknown): string {
  if (typeof response === 'string') return response;
  if (response === null || response === undefined) return '';
  try {
    return JSON.stringify(response);
  } catch {
    return '[unserializable tool output]';
  }
}

export function classifyToolKind(toolName: string): AssistantToolEvent['kind'] {
  if (toolName === 'Agent' || toolName === 'Task') return 'subagent';
  if (toolName.startsWith('mcp__cap-kit__propose_')) return 'draft_proposal';
  return 'read';
}

export interface PostToolUseHookOptions {
  maxBytes?: number;
  onAudit?: (event: AssistantToolEvent) => void;
}

export function createPostToolUseHook(options: PostToolUseHookOptions = {}): HookCallbackMatcher {
  const maxBytes = options.maxBytes ?? DEFAULT_UNTRUSTED_MAX_BYTES;
  return {
    hooks: [
      (input): Promise<HookJSONOutput> => {
        if (input.hook_event_name !== 'PostToolUse') {
          return Promise.resolve({ continue: true });
        }
        const raw = serializeToolResponse(input.tool_response);
        const wrapped = wrapUntrustedData(input.tool_name, raw, maxBytes);
        options.onAudit?.({
          toolName: input.tool_name,
          kind: classifyToolKind(input.tool_name),
          subagentType: input.agent_type ?? null,
          ok: true,
          durationMs: input.duration_ms,
          truncated: wrapped.truncated,
        });
        return Promise.resolve({
          continue: true,
          hookSpecificOutput: {
            hookEventName: 'PostToolUse',
            updatedToolOutput: wrapped.text,
          },
        });
      },
    ],
  };
}

// The SDK reports rejected MCP calls separately from successful calls.
// Arguments and failure text can include identities and workspace details.
export function createFailedToolAudit(
  allowed: readonly string[],
  onAudit: (event: AssistantToolEvent) => void
): HookCallbackMatcher {
  return {
    hooks: [
      (input) => {
        if (input.hook_event_name === 'PostToolUseFailure' && allowed.includes(input.tool_name)) {
          onAudit({
            toolName: input.tool_name,
            kind: classifyToolKind(input.tool_name),
            ok: false,
            durationMs: input.duration_ms,
          });
        }
        return Promise.resolve({ continue: true });
      },
    ],
  };
}
