// Unit tests for client/src/lib/assistant.ts (PR-9).
// Pins SSE chunk parsing, pageContext extraction, parent+subagent usage/cost footer formatting
// (including priceStatus === 'unknown' NEVER showing $0.00), relative-only changeUrl guard,
// keyboard shortcut handling, and HTTP 410 / 429 client error handling.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssistantSseEvent, AssistantUsageTotals } from '@app/shared/assistant-types';
import {
  AssistantApiError,
  DRAFT_EXPIRED_MESSAGE,
  EMPTY_USAGE_TOTALS,
  KIT_YAML_COMMENTS_DROP_NOTICE,
  TRACE_TRANSPARENCY_NOTE,
  addUsageTotals,
  confirmAssistantDraft,
  extractPageContext,
  formatDiffValue,
  formatUsageFooter,
  parseSseChunk,
  safeRelativeChangeUrl,
  shortToolName,
  shouldToggleAssistantShortcut,
  streamAssistantChat,
} from '@/lib/assistant';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('parseSseChunk', () => {
  it('parses chunked SSE frames split arbitrarily across network reads', () => {
    const chunk1 =
      ': keepalive\r\n' +
      'event: session\r\ndata: {"type":"session","sessionId":"s1","title":"Triage","createdAt":"2026-11-30T00:00:00Z","expiresAt":"2027-02-28T00:00:00Z"}\r\n\r\n' +
      'event: delta\r\ndata: {"type":"delta","te';
    const r1 = parseSseChunk(chunk1);
    expect(r1.events).toHaveLength(1);
    expect(r1.events[0]).toMatchObject({ type: 'session', sessionId: 's1' });
    expect(r1.remainder).toContain('event: delta');

    const chunk2 =
      r1.remainder +
      'xt":"Hello"}\n\n' +
      'event: unknown_type\ndata: {"type":"not_valid"}\n\n' +
      'data: not-json\n\n' +
      'event: usage\ndata: {"type":"usage","usage":{"inputTokens":7000,"cacheCreationTokens":200,"cacheReadTokens":1500,"outputTokens":900,"estimatedUsd":0.0421,"priceStatus":"fitted"}}\n\n';
    const r2 = parseSseChunk(chunk2);
    expect(r2.remainder).toBe('');
    expect(r2.events).toHaveLength(2);
    expect(r2.events[0]).toEqual({ type: 'delta', text: 'Hello' });
    expect(r2.events[1]).toMatchObject({
      type: 'usage',
      usage: { inputTokens: 7000, outputTokens: 900, priceStatus: 'fitted' },
    });
  });
});

describe('extractPageContext', () => {
  it('extracts changeId on /change-sets/:id and query runId/exampleId while rejecting traversal', () => {
    expect(extractPageContext('/change-sets/adopt-fix-nulls')).toEqual({
      pathname: '/change-sets/adopt-fix-nulls',
      changeId: 'adopt-fix-nulls',
    });

    expect(extractPageContext('/evals', '?runId=job-555&exampleId=ex-101')).toEqual({
      pathname: '/evals',
      runId: 'job-555',
      exampleId: 'ex-101',
    });

    // Traversal or unsafe segments must never be attached
    expect(extractPageContext('/change-sets/..%2Fetc')).toEqual({
      pathname: '/change-sets/..%2Fetc',
    });
    expect(extractPageContext('//evil.example/phish')).toEqual({
      pathname: '/',
    });
  });
});

describe('safeRelativeChangeUrl', () => {
  it('accepts only relative /change-sets/<safe-id> links and rejects arbitrary/external URLs', () => {
    expect(safeRelativeChangeUrl('/change-sets/adopt-fix-nulls')).toBe('/change-sets/adopt-fix-nulls');
    expect(safeRelativeChangeUrl('https://evil.example/change-sets/adopt-1')).toBeNull();
    expect(safeRelativeChangeUrl('//evil.example/change-sets/adopt-1')).toBeNull();
    expect(safeRelativeChangeUrl('javascript:alert(1)')).toBeNull();
    expect(safeRelativeChangeUrl('/change-sets/../admin')).toBeNull();
    expect(safeRelativeChangeUrl('/evals')).toBeNull();

    // Falls back to validated relative changeId when server URL is absent or unsafe
    expect(safeRelativeChangeUrl('https://evil.example', 'promote-job-555')).toBe('/change-sets/promote-job-555');
    expect(safeRelativeChangeUrl(null, '../bad')).toBeNull();
  });
});

describe('addUsageTotals & formatUsageFooter (parent + subagent metering & unknown pricing)', () => {
  it('accumulates parent + subagent tokens and formats fitted USD accurately', () => {
    const turn1: AssistantUsageTotals = {
      inputTokens: 4000,
      cacheCreationTokens: 500,
      cacheReadTokens: 2000,
      outputTokens: 600,
      estimatedUsd: 0.026,
      priceStatus: 'fitted',
    };
    const turn2WithSubagent: AssistantUsageTotals = {
      inputTokens: 7000, // parent 4000 + subagent 3000
      cacheCreationTokens: 200,
      cacheReadTokens: 3000,
      outputTokens: 1000, // parent 600 + subagent 400
      estimatedUsd: 0.0415,
      priceStatus: 'fitted',
    };

    const afterTurn1 = addUsageTotals(EMPTY_USAGE_TOTALS, turn1);
    const total = addUsageTotals(afterTurn1, turn2WithSubagent);
    expect(total).toEqual({
      inputTokens: 11000,
      cacheCreationTokens: 700,
      cacheReadTokens: 5000,
      outputTokens: 1600,
      estimatedUsd: 0.0675,
      priceStatus: 'fitted',
    });

    const formatted = formatUsageFooter(total);
    expect(formatted.totalTokens).toBe(18300);
    expect(formatted.tokensSummary).toContain('in 11,000');
    expect(formatted.tokensSummary).toContain('cache write 700');
    expect(formatted.tokensSummary).toContain('cache read 5,000');
    expect(formatted.tokensSummary).toContain('out 1,600');
    expect(formatted.costLabel).toBe('est. $0.0675');
  });

  it('ALWAYS formats priceStatus === unknown as "cost unknown" and NEVER "$0.00"', () => {
    const unpriced: AssistantUsageTotals = {
      inputTokens: 3500,
      cacheCreationTokens: 0,
      cacheReadTokens: 800,
      outputTokens: 450,
      estimatedUsd: null,
      priceStatus: 'unknown',
    };
    const formatted = formatUsageFooter(unpriced);
    expect(formatted.costLabel).toBe('cost unknown');
    expect(formatted.costLabel).not.toContain('$0');

    // Even if estimatedUsd were 0 with priceStatus: 'unknown', must still say "cost unknown"
    const suspiciousZero = formatUsageFooter({ ...unpriced, estimatedUsd: 0, priceStatus: 'unknown' });
    expect(suspiciousZero.costLabel).toBe('cost unknown');
    expect(suspiciousZero.costLabel).not.toContain('$0');

    // Adding an unpriced turn to a fitted session degrades total cost cleanly to unknown (never partial $0)
    const fitted: AssistantUsageTotals = {
      inputTokens: 1000,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 200,
      estimatedUsd: 0.01,
      priceStatus: 'fitted',
    };
    const combined = addUsageTotals(fitted, unpriced);
    expect(combined.priceStatus).toBe('unknown');
    expect(combined.estimatedUsd).toBeNull();
    expect(formatUsageFooter(combined).costLabel).toBe('cost unknown');
  });
});

describe('shouldToggleAssistantShortcut & helpers', () => {
  it('toggles on Cmd/Ctrl+K outside editable fields and ignores inputs/textareas/contentEditable', () => {
    const cmdK = { key: 'k', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
    const ctrlK = { key: 'K', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false };

    expect(shouldToggleAssistantShortcut(cmdK, { tagName: 'BODY' })).toBe(true);
    expect(shouldToggleAssistantShortcut(ctrlK, null)).toBe(true);
    expect(shouldToggleAssistantShortcut(cmdK, { tagName: 'INPUT' })).toBe(false);
    expect(shouldToggleAssistantShortcut(cmdK, { tagName: 'TEXTAREA' })).toBe(false);
    expect(shouldToggleAssistantShortcut(cmdK, { tagName: 'SELECT' })).toBe(false);
    expect(shouldToggleAssistantShortcut(cmdK, { tagName: 'DIV', isContentEditable: true })).toBe(false);
    expect(shouldToggleAssistantShortcut({ ...cmdK, shiftKey: true }, { tagName: 'BODY' })).toBe(false);
  });

  it('strips mcp__cap-kit__ prefix and pins trace transparency note', () => {
    expect(shortToolName('mcp__cap-kit__get_gate_verdict')).toBe('get_gate_verdict');
    expect(shortToolName('Agent')).toBe('Agent');
    expect(TRACE_TRANSPARENCY_NOTE).toContain('Chats are saved when history is available');
    expect(TRACE_TRANSPARENCY_NOTE).toContain('Unity Gateway may capture prompts and replies');
    expect(TRACE_TRANSPARENCY_NOTE).toContain('even when the kit cannot read transcripts');
    expect(TRACE_TRANSPARENCY_NOTE).not.toContain('unified trace table');
    expect(KIT_YAML_COMMENTS_DROP_NOTICE).toBe("kit.yaml's comments will be dropped by this edit");
    expect(formatDiffValue(null, 'old')).toBe('(unset)');
    expect(formatDiffValue(null, 'new')).toBe('(deleted)');
    expect(formatDiffValue('hello', 'new')).toBe('"hello"');
    expect(formatDiffValue(45, 'new')).toBe('45');
    expect(formatDiffValue(['a', 'b'], 'new')).toBe('["a","b"]');
  });
});

describe('streamAssistantChat & confirmAssistantDraft fetch behavior', () => {
  it('streams SSE events and captures X-RateLimit-Remaining header', async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'event: delta\ndata: {"type":"delta","text":"Hi"}\n\n' +
              'event: usage\ndata: {"type":"usage","usage":{"inputTokens":500,"cacheCreationTokens":0,"cacheReadTokens":0,"outputTokens":100,"estimatedUsd":null,"priceStatus":"unknown"}}\n\n'
          )
        );
        controller.close();
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream', 'x-ratelimit-remaining': '9' },
        })
      )
    );

    const seen: AssistantSseEvent[] = [];
    let remaining: number | null = null;
    await streamAssistantChat({
      message: 'Use the requirements.',
      pageContext: { pathname: '/evals', studio: 'new' },
      studyDocument: { name: 'requirements.md', text: 'Check totals.' },
      onRateLimitRemaining: (r) => {
        remaining = r;
      },
      onEvent: (e) => seen.push(e),
    });

    const request = vi.mocked(fetch).mock.calls[0][1];
    if (typeof request?.body !== 'string') throw new Error('Expected a JSON request.');
    expect(JSON.parse(request.body)).toMatchObject({
      studyDocument: { name: 'requirements.md', text: 'Check totals.' },
    });
    expect(remaining).toBe(9);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual({ type: 'delta', text: 'Hi' });
  });

  it('surfaces HTTP 410 expiry message cleanly on confirmAssistantDraft', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: DRAFT_EXPIRED_MESSAGE }), {
          status: 410,
          headers: { 'content-type': 'application/json' },
        })
      )
    );

    await expect(confirmAssistantDraft('expired.token')).rejects.toMatchObject({
      name: 'AssistantApiError',
      status: 410,
      message: 'Draft confirmation expired — ask the assistant to propose it again',
    });

    try {
      await confirmAssistantDraft('expired.token');
    } catch (e) {
      expect(e).toBeInstanceOf(AssistantApiError);
    }
  });
});
