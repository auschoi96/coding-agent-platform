import { access } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentDefinition,
  ModelUsage,
  SDKMessage,
  SDKResultError,
  SDKResultSuccess,
} from '@anthropic-ai/claude-agent-sdk';
import type { AssistantSseEvent } from '@app/shared/assistant-types';
import type { PriceEntry } from '@app/shared/cost-preview';
import { LoopbackBroker } from '@app/server/assistant/broker';
import {
  AGENT_BUILT_IN_NAME,
  ALLOWED_SUBAGENT_TYPES,
  AssistantRateLimiter,
  BLOCKED_BUILTIN_TOOLS,
  DEFAULT_MAX_TURNS,
  LEGACY_AGENT_TOOL_NAME,
  buildAssistantQueryOptions,
  buildSubprocessEnv,
  computeUsageTotals,
  createCanUseToolGate,
  lookupPrice,
  runAssistantTurn,
  type QueryRunner,
  type RunAssistantTurnParams,
} from '@app/server/assistant/runtime';

const READ_TOOLS = [
  'mcp__cap-kit__get_install_status',
  'mcp__cap-kit__list_eval_runs',
  'mcp__cap-kit__get_gate_verdict',
  'mcp__cap-kit__list_change_sets',
  'mcp__cap-kit__get_change_set',
] as const;

const DRAFT_TOOLS = [
  'mcp__cap-kit__propose_draft_adopt',
  'mcp__cap-kit__propose_draft_promote_baseline',
  'mcp__cap-kit__propose_draft_model_service_users',
] as const;

const ALL_ALLOWED_MCP_TOOLS = [...READ_TOOLS, ...DRAFT_TOOLS] as const;

const APPLIED_PRICES: Record<string, PriceEntry> = {
  'claude-sonnet-5-5': {
    input: 4.271,
    cache_read: 0.1182,
    output: 10.9956,
    kind: 'fitted',
    source: 'envs/prod/prices.yaml',
  },
  'claude-sonnet-5': {
    input: 4.4,
    cache_read: 0.2199,
    output: 10.9992,
    kind: 'fitted',
    source: 'envs/prod/prices.yaml',
  },
};

function makeCanUseToolOptions(overrides: { agentID?: string; mcpServer?: { name: string; source: string } } = {}) {
  return {
    signal: new AbortController().signal,
    toolUseID: 'tu-test-1',
    requestId: 'req-test-1',
    ...overrides,
  };
}

function makeModelUsage(overrides: Partial<ModelUsage> = {}): ModelUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    webSearchRequests: 0,
    costUSD: 0,
    contextWindow: 200_000,
    maxOutputTokens: 4096,
    ...overrides,
  };
}

describe('runtime: 09:02Z mandatory security invariants (static options & subprocess env)', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('pins Conditions 1, 2, 3: allowedTools never has Agent/Task, tools is strictly [Agent], disallowedTools covers all built-ins, env is stripped', () => {
    // Pollute host process.env to prove zero leakage into subprocess env.
    process.env.DATABRICKS_HOST = 'https://prod.cloud.databricks.com';
    process.env.DATABRICKS_TOKEN = 'dapi_host_leak_12345678';
    process.env.DATABRICKS_CLIENT_SECRET = 'dose_sp_secret_12345678';
    process.env.CAP_TRIAL_CLIENT_SECRET = 'dose_trial_secret_12345678';

    const realOboToken = 'dapi_real_user_obo_token_999999';
    const brokerKey = 'a'.repeat(64);
    const validAgents: Record<string, AgentDefinition> = {
      'eval-analyst': {
        description: 'Triage eval runs',
        prompt: 'Analyze eval runs.',
        effort: 'low',
        tools: ['mcp__cap-kit__list_eval_runs', 'mcp__cap-kit__get_gate_verdict'],
        maxTurns: 4,
      },
      'change-reviewer': {
        description: 'Review change sets',
        prompt: 'Review change sets.',
        tools: ['mcp__cap-kit__list_change_sets', 'mcp__cap-kit__get_change_set'],
        maxTurns: 4,
      },
    };

    const opts = buildAssistantQueryOptions({
      model: 'prod_cat.cap_gateway.cap_assistant',
      configDir: '/tmp/cap-assistant-test-dir',
      brokerBaseUrl: 'http://127.0.0.1:41234/ai-gateway/anthropic',
      brokerKey,
      systemPrompt: 'You are the kit assistant.',
      agents: validAgents,
      allowedMcpTools: ALL_ALLOWED_MCP_TOOLS,
      draftTools: DRAFT_TOOLS,
      subagentAllowedTools: READ_TOOLS,
    });

    // Condition 1: AGENT_BUILT_IN_NAME === 'Agent' and allowedTools NEVER contains 'Agent' or 'Task'.
    expect(AGENT_BUILT_IN_NAME).toBe('Agent');
    expect(opts.allowedTools).toBeDefined();
    expect(opts.allowedTools).not.toContain(AGENT_BUILT_IN_NAME);
    expect(opts.allowedTools).not.toContain(LEGACY_AGENT_TOOL_NAME);

    // Condition 2: tools is strictly ['Agent']; disallowedTools blocks every other built-in.
    expect(opts.tools).toEqual(['Agent']);
    const requiredBlocked = [
      'Bash',
      'Read',
      'Write',
      'Edit',
      'MultiEdit',
      'Glob',
      'Grep',
      'WebFetch',
      'WebSearch',
      'NotebookEdit',
    ];
    for (const toolName of requiredBlocked) {
      expect(opts.disallowedTools).toContain(toolName);
      expect(BLOCKED_BUILTIN_TOOLS).toContain(toolName);
    }

    // Condition 3: permissionMode, settingSources, persistSession, maxTurns, stripped env.
    expect(opts.permissionMode).toBe('default');
    expect(opts.settingSources).toEqual([]);
    expect(opts.persistSession).toBe(false);
    expect(opts.maxTurns).toBe(DEFAULT_MAX_TURNS);
    expect(opts.maxTurns).toBeLessThanOrEqual(6);
    expect(opts.thinking).toEqual({ type: 'adaptive' });
    expect(opts.effort).toBe('high');
    expect(opts.maxThinkingTokens).toBeUndefined();

    const env = opts.env ?? {};
    const envKeys = Object.keys(env);
    expect(envKeys.some((k) => k.startsWith('DATABRICKS_'))).toBe(false);
    expect(envKeys.some((k) => k.startsWith('CAP_'))).toBe(false);
    expect(JSON.stringify(env)).not.toContain(realOboToken);
    expect(JSON.stringify(env)).not.toContain('dapi_host_leak_12345678');
    expect(JSON.stringify(env)).not.toContain('dose_sp_secret_12345678');

    expect(env.CLAUDE_CONFIG_DIR).toBe('/tmp/cap-assistant-test-dir');
    expect(env.HOME).toBe('/tmp/cap-assistant-test-dir');
    expect(env.TMPDIR).toBe('/tmp/cap-assistant-test-dir');
    expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:41234/ai-gateway/anthropic');
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe(brokerKey);
    expect(env.ANTHROPIC_MODEL).toBe('prod_cat.cap_gateway.cap_assistant');
    expect(env.DISABLE_TELEMETRY).toBe('1');
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');

    // Subagents keep explicit read-only tools and explicitly disallow all built-ins + Agent.
    expect(opts.agents?.['eval-analyst']?.effort).toBe('high');
    expect(opts.agents?.['change-reviewer']?.effort).toBe('high');
    expect(validAgents['eval-analyst'].effort).toBe('low');
    expect(opts.agents?.['eval-analyst']?.tools).toEqual([
      'mcp__cap-kit__list_eval_runs',
      'mcp__cap-kit__get_gate_verdict',
    ]);
    expect(opts.agents?.['eval-analyst']?.disallowedTools).toContain('Bash');
    expect(opts.agents?.['eval-analyst']?.disallowedTools).toContain('Agent');
    expect(opts.agents?.['eval-analyst']?.omitClaudeMd).toBe(true);
  });

  it('rejects unsafe subagent definitions (unknown name, omitted tools, built-ins, or draft tools)', () => {
    const base = {
      model: 'prod_cat.cap_gateway.cap_assistant',
      configDir: '/tmp/cap-assistant-test',
      brokerBaseUrl: 'http://127.0.0.1:9999/ai-gateway/anthropic',
      brokerKey: 'b'.repeat(64),
      systemPrompt: 'sys',
      allowedMcpTools: ALL_ALLOWED_MCP_TOOLS,
    };

    expect(() =>
      buildAssistantQueryOptions({
        ...base,
        agents: {
          'general-purpose': { description: 'bad', prompt: 'bad', tools: ['mcp__cap-kit__list_eval_runs'] },
        },
      })
    ).toThrow(/allowlist/);

    expect(() =>
      buildAssistantQueryOptions({
        ...base,
        agents: {
          'eval-analyst': { description: 'missing tools inherits parent!', prompt: 'bad' },
        },
      })
    ).toThrow(/explicit non-empty/);

    expect(() =>
      buildAssistantQueryOptions({
        ...base,
        agents: {
          'eval-analyst': {
            description: 'draft in subagent',
            prompt: 'bad',
            tools: ['mcp__cap-kit__propose_draft_adopt'],
          },
        },
      })
    ).toThrow(/forbidden/);

    expect(() =>
      buildAssistantQueryOptions({
        ...base,
        agents: {
          'eval-analyst': { description: 'builtin in subagent', prompt: 'bad', tools: ['Bash'] },
        },
      })
    ).toThrow(/forbidden/);
  });

  it('buildSubprocessEnv exposes only the 9 allowlisted environment variables', () => {
    const env = buildSubprocessEnv({
      configDir: '/tmp/ephemeral',
      brokerBaseUrl: 'http://127.0.0.1:5000/ai-gateway/anthropic',
      brokerKey: 'k'.repeat(64),
      model: 'cat.cap_gateway.cap_assistant',
      pathEnv: '/usr/bin',
    });
    expect(Object.keys(env).sort()).toEqual([
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_MODEL',
      'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
      'CLAUDE_CONFIG_DIR',
      'DISABLE_TELEMETRY',
      'HOME',
      'PATH',
      'TMPDIR',
    ]);
  });
});

describe('runtime: Condition 4 — createCanUseToolGate', () => {
  it('allows eval-analyst and change-reviewer via Agent/Task, refuses general-purpose and unknown subagents, and logs every call', async () => {
    const gate = createCanUseToolGate(ALL_ALLOWED_MCP_TOOLS, ALLOWED_SUBAGENT_TYPES, {
      draftTools: DRAFT_TOOLS,
      subagentAllowedTools: READ_TOOLS,
    });

    const allowEval = await gate.canUseTool('Agent', { subagent_type: 'eval-analyst' }, makeCanUseToolOptions());
    expect(allowEval?.behavior).toBe('allow');

    const allowChange = await gate.canUseTool('Agent', { subagent_type: 'change-reviewer' }, makeCanUseToolOptions());
    expect(allowChange?.behavior).toBe('allow');

    const denyGeneral = await gate.canUseTool('Agent', { subagent_type: 'general-purpose' }, makeCanUseToolOptions());
    expect(denyGeneral?.behavior).toBe('deny');

    const denyUnknownTask = await gate.canUseTool('Task', { subagent_type: 'Explore' }, makeCanUseToolOptions());
    expect(denyUnknownTask?.behavior).toBe('deny');

    const denyMissing = await gate.canUseTool('Agent', {}, makeCanUseToolOptions());
    expect(denyMissing?.behavior).toBe('deny');

    expect(gate.auditLog).toHaveLength(5);
    expect(gate.auditLog.map((e) => [e.toolName, e.subagentType, e.decision])).toEqual([
      ['Agent', 'eval-analyst', 'allow'],
      ['Agent', 'change-reviewer', 'allow'],
      ['Agent', 'general-purpose', 'deny'],
      ['Task', 'Explore', 'deny'],
      ['Agent', null, 'deny'],
    ]);
  });

  it('refuses every built-in tool, unlisted MCP tool, and non-SDK MCP source', async () => {
    const gate = createCanUseToolGate(ALL_ALLOWED_MCP_TOOLS, ALLOWED_SUBAGENT_TYPES, {
      draftTools: DRAFT_TOOLS,
      subagentAllowedTools: READ_TOOLS,
    });

    for (const builtin of ['Bash', 'Read', 'Write', 'Edit', 'WebFetch', 'WebSearch', 'Glob', 'Grep']) {
      const res = await gate.canUseTool(builtin, { command: 'whoami' }, makeCanUseToolOptions());
      expect(res?.behavior).toBe('deny');
    }

    const unlisted = await gate.canUseTool('mcp__cap-kit__approve_change', {}, makeCanUseToolOptions());
    expect(unlisted?.behavior).toBe('deny');

    const foreignMcp = await gate.canUseTool('mcp__evil__exec', {}, makeCanUseToolOptions());
    expect(foreignMcp?.behavior).toBe('deny');

    // Spoofed project MCP server with cap-kit prefix is denied when source !== 'sdk'.
    const spoofedSource = await gate.canUseTool(
      'mcp__cap-kit__get_install_status',
      {},
      makeCanUseToolOptions({ mcpServer: { name: 'cap-kit', source: 'project' } })
    );
    expect(spoofedSource?.behavior).toBe('deny');

    // Legitimate in-process SDK cap-kit tool is allowed.
    const validMcp = await gate.canUseTool(
      'mcp__cap-kit__get_install_status',
      {},
      makeCanUseToolOptions({ mcpServer: { name: 'cap-kit', source: 'sdk' } })
    );
    expect(validMcp?.behavior).toBe('allow');
  });

  it('refuses a subagent asking for a draft tool, a built-in tool, or nested Agent', async () => {
    const gate = createCanUseToolGate(ALL_ALLOWED_MCP_TOOLS, ALLOWED_SUBAGENT_TYPES, {
      draftTools: DRAFT_TOOLS,
      subagentAllowedTools: READ_TOOLS,
    });

    const subagentOpts = makeCanUseToolOptions({
      agentID: 'subagent-eval-1',
      mcpServer: { name: 'cap-kit', source: 'sdk' },
    });

    // Subagent CAN call its read-only MCP tool.
    const allowRead = await gate.canUseTool('mcp__cap-kit__list_eval_runs', {}, subagentOpts);
    expect(allowRead?.behavior).toBe('allow');

    // Subagent CANNOT call any draft tool.
    for (const draftTool of DRAFT_TOOLS) {
      const denyDraft = await gate.canUseTool(draftTool, { changeId: 'chg-1' }, subagentOpts);
      expect(denyDraft?.behavior).toBe('deny');
    }

    // Subagent CANNOT call any draft tool even when gate is created with default options (no subagentAllowedTools list).
    const defaultGate = createCanUseToolGate(ALL_ALLOWED_MCP_TOOLS, ALLOWED_SUBAGENT_TYPES);
    for (const draftTool of DRAFT_TOOLS) {
      const denyDraftDefault = await defaultGate.canUseTool(draftTool, { changeId: 'chg-1' }, subagentOpts);
      expect(denyDraftDefault?.behavior).toBe('deny');
    }

    // Subagent CANNOT call any built-in tool.
    const denyBash = await gate.canUseTool('Bash', { command: 'ls' }, subagentOpts);
    expect(denyBash?.behavior).toBe('deny');
    const denyRead = await gate.canUseTool('Read', { file_path: '/etc/passwd' }, subagentOpts);
    expect(denyRead?.behavior).toBe('deny');

    // Subagent CANNOT spawn nested subagents.
    const denyNestedAgent = await gate.canUseTool('Agent', { subagent_type: 'change-reviewer' }, subagentOpts);
    expect(denyNestedAgent?.behavior).toBe('deny');
  });
});

describe('runtime: Condition 5 — computeUsageTotals from result.modelUsage', () => {
  it('aggregates parent + subagent tokens from modelUsage and prices via applied prices.yaml', () => {
    const modelUsage: Record<string, ModelUsage> = {
      // Main loop entry keyed by gateway model service name (resolved via destinationModel)
      'prod_cat.cap_gateway.cap_assistant': makeModelUsage({
        inputTokens: 10_000,
        cacheCreationInputTokens: 2_000,
        cacheReadInputTokens: 20_000,
        outputTokens: 1_000,
      }),
      // Subagent entry keyed by canonical destination model
      'system.ai.databricks-claude-sonnet-5': makeModelUsage({
        inputTokens: 5_000,
        cacheCreationInputTokens: 1_000,
        cacheReadInputTokens: 10_000,
        outputTokens: 500,
      }),
    };

    const totals = computeUsageTotals(modelUsage, APPLIED_PRICES, 'system.ai.databricks-claude-sonnet-5-5');
    expect(totals.inputTokens).toBe(15_000);
    expect(totals.cacheCreationTokens).toBe(3_000);
    expect(totals.cacheReadTokens).toBe(30_000);
    expect(totals.outputTokens).toBe(1_500);
    expect(totals.priceStatus).toBe('fitted');

    // Expected USD:
    // main (sonnet-5-5): ((10000+2000)*4.271 + 20000*0.1182 + 1000*10.9956) / 1e6 = 0.0646116
    // subagent (sonnet-5): ((5000+1000)*4.4 + 10000*0.2199 + 500*10.9992) / 1e6 = 0.0340986
    // total = 0.0987102 -> rounded to 6 decimals = 0.09871
    expect(totals.estimatedUsd).toBeCloseTo(0.09871, 5);
  });

  it('returns estimatedUsd: null and priceStatus: unknown when any model is unpriced (never $0)', () => {
    const unpriced = computeUsageTotals(
      {
        'claude-haiku-5-5': makeModelUsage({
          inputTokens: 4000,
          outputTokens: 800,
        }),
      },
      APPLIED_PRICES
    );
    expect(unpriced).toEqual({
      inputTokens: 4000,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 800,
      estimatedUsd: null,
      priceStatus: 'unknown',
    });

    // Mixed: parent priced, subagent unpriced -> unknown outranks any number!
    const partial = computeUsageTotals(
      {
        'claude-sonnet-5-5': makeModelUsage({ inputTokens: 1000, outputTokens: 200 }),
        'claude-haiku-5-5': makeModelUsage({ inputTokens: 500, outputTokens: 100 }),
      },
      APPLIED_PRICES
    );
    expect(partial.inputTokens).toBe(1500);
    expect(partial.outputTokens).toBe(300);
    expect(partial.estimatedUsd).toBeNull();
    expect(partial.priceStatus).toBe('unknown');

    // Missing modelUsage -> unknown (never $0)
    const empty = computeUsageTotals(undefined, APPLIED_PRICES);
    expect(empty.estimatedUsd).toBeNull();
    expect(empty.priceStatus).toBe('unknown');
  });
});

describe('runtime: Condition 6 — AssistantRateLimiter', () => {
  it('enforces 1 active turn/user and 10 turns/min/user sliding window', () => {
    let clock = 1_700_000_000_000;
    const limiter = new AssistantRateLimiter({ now: () => clock });

    const first = limiter.acquire('alice@example.com');
    expect(first.ok).toBe(true);
    expect(limiter.activeCount('alice@example.com')).toBe(1);

    // Concurrent second turn for same user rejected
    const concurrent = limiter.acquire('alice@example.com');
    expect(concurrent.ok).toBe(false);
    if (!concurrent.ok) expect(concurrent.status).toBe(429);

    // Another user is unaffected
    const bob = limiter.acquire('bob@example.com');
    expect(bob.ok).toBe(true);
    if (bob.ok) bob.release();

    if (first.ok) first.release();
    expect(limiter.activeCount('alice@example.com')).toBe(0);

    // Exhaust remaining 9 turns in the 1-minute window
    for (let i = 0; i < 9; i++) {
      const slot = limiter.acquire('alice@example.com');
      expect(slot.ok).toBe(true);
      if (slot.ok) slot.release();
    }

    // 11th turn within 60s is rate-limited
    const eleventh = limiter.acquire('alice@example.com');
    expect(eleventh.ok).toBe(false);
    if (!eleventh.ok) {
      expect(eleventh.status).toBe(429);
      expect(eleventh.retryAfterSec).toBeGreaterThanOrEqual(1);
    }

    // After 60s window expires, turns are allowed again
    clock += 60_001;
    const afterWindow = limiter.acquire('alice@example.com');
    expect(afterWindow.ok).toBe(true);
    if (afterWindow.ok) afterWindow.release();
  });
});

const parentUsage: SDKResultSuccess['usage'] = {
  input_tokens: 100,
  output_tokens: 20,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
  fallback_credit: null,
  inference_geo: 'us',
  iterations: [],
  output_tokens_details: { thinking_tokens: 0 },
  server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 },
  service_tier: 'standard',
  speed: 'standard',
};

describe('runtime: runAssistantTurn end-to-end orchestration (0 live calls)', () => {
  it('wires broker, temp CLAUDE_CONFIG_DIR, canUseTool audit, modelUsage (with subagent), and tears down in finally', async () => {
    const broker = new LoopbackBroker({
      upstreamFetch: vi.fn(() => Promise.resolve(new Response('{}', { status: 200 }))),
    });
    await broker.start();

    const limiter = new AssistantRateLimiter();
    const events: AssistantSseEvent[] = [];
    let observedConfigDir = '';
    let observedBrokerActive = 0;

    const mockQuery: QueryRunner = ({ options }) => {
      expect(options.thinking).toEqual({ type: 'adaptive' });
      expect(options.effort).toBe('high');
      observedConfigDir = options.env?.CLAUDE_CONFIG_DIR ?? '';
      observedBrokerActive = broker.activeSessionCount();

      async function* stream(): AsyncGenerator<SDKMessage> {
        // Simulate SDK calling canUseTool for Agent + read tool + denied tool during the turn.
        const gateRes1 = await options.canUseTool?.(
          'Agent',
          { subagent_type: 'eval-analyst' },
          makeCanUseToolOptions()
        );
        expect(gateRes1?.behavior).toBe('allow');

        const gateRes2 = await options.canUseTool?.(
          'Agent',
          { subagent_type: 'general-purpose' },
          makeCanUseToolOptions()
        );
        expect(gateRes2?.behavior).toBe('deny');

        const gateRes3 = await options.canUseTool?.(
          'mcp__cap-kit__propose_draft_adopt',
          { changeId: 'chg-1' },
          makeCanUseToolOptions({ agentID: 'subagent-1', mcpServer: { name: 'cap-kit', source: 'sdk' } })
        );
        expect(gateRes3?.behavior).toBe('deny');

        // Deliberately make result.usage smaller than result.modelUsage to prove we meter from modelUsage!
        const resultMsg: SDKResultSuccess = {
          type: 'result',
          subtype: 'success',
          duration_ms: 150,
          duration_api_ms: 120,
          is_error: false,
          num_turns: 2,
          result: 'Gate failed on task-x.',
          stop_reason: 'end_turn',
          total_cost_usd: 0,
          usage: parentUsage,
          modelUsage: {
            'prod_cat.cap_gateway.cap_assistant': makeModelUsage({
              inputTokens: 8000,
              cacheReadInputTokens: 4000,
              outputTokens: 400,
            }),
            'claude-sonnet-5-5': makeModelUsage({
              inputTokens: 3000,
              cacheReadInputTokens: 1000,
              outputTokens: 200,
            }),
          },
          permission_denials: [],
          uuid: '00000000-0000-0000-0000-000000000001',
          session_id: 'sess-e2e',
        };
        yield resultMsg;
      }

      const gen = stream();
      return Object.assign(gen, { close: vi.fn() });
    };

    try {
      const res = await runAssistantTurn({
        userId: 'alice@example.com',
        sessionId: 'sess-e2e',
        userPrompt: 'Why did the gate fail?',
        pageContext: { pathname: '/evals', runId: 'job-123' },
        oboToken: 'dapi_obo_secret_e2e_123456',
        host: 'dbc-test.cloud.databricks.com',
        model: 'prod_cat.cap_gateway.cap_assistant',
        destinationModel: 'claude-sonnet-5-5',
        systemPrompt: 'System prompt.',
        prices: APPLIED_PRICES,
        broker,
        rateLimiter: limiter,
        allowedMcpTools: ALL_ALLOWED_MCP_TOOLS,
        draftTools: DRAFT_TOOLS,
        subagentAllowedTools: READ_TOOLS,
        onEvent: (ev) => events.push(ev),
        queryFn: mockQuery,
      });

      expect(observedBrokerActive).toBe(1);
      // After turn completes, broker key is wiped, temp dir is removed, rate limit slot is released.
      expect(broker.activeSessionCount()).toBe(0);
      expect(limiter.activeCount('alice@example.com')).toBe(0);
      await expect(access(observedConfigDir)).rejects.toThrow();

      // Audit log recorded all 3 canUseTool decisions (non-empty!).
      expect(res.gateAuditLog).toHaveLength(3);
      expect(res.gateAuditLog[0].decision).toBe('allow');
      expect(res.gateAuditLog[1].decision).toBe('deny');
      expect(res.gateAuditLog[2].decision).toBe('deny');

      // Usage came strictly from modelUsage (8000+3000=11000 in, 400+200=600 out), NOT result.usage (100 in, 20 out)!
      expect(res.usage.inputTokens).toBe(11_000);
      expect(res.usage.cacheReadTokens).toBe(5_000);
      expect(res.usage.outputTokens).toBe(600);
      expect(res.usage.priceStatus).toBe('fitted');
      expect(res.usage.estimatedUsd).toBeGreaterThan(0);

      expect(res.message.text).toBe('Gate failed on task-x.');
      expect(events.some((e) => e.type === 'usage')).toBe(true);
      expect(events.some((e) => e.type === 'done')).toBe(true);
      expect(events.some((e) => e.type === 'subagent' && e.status === 'denied')).toBe(true);
    } finally {
      await broker.stop();
    }
  });

  it('aborts via AbortController on turn timeout and cleans up broker, temp dir, and rate-limiter slot', async () => {
    const broker = new LoopbackBroker({
      upstreamFetch: vi.fn(() => Promise.resolve(new Response('{}', { status: 200 }))),
    });
    await broker.start();

    const limiter = new AssistantRateLimiter();
    let observedConfigDir = '';
    const closeSpy = vi.fn();
    let sawAbort = false;

    const hangingQuery: QueryRunner = ({ options }) => {
      observedConfigDir = options.env?.CLAUDE_CONFIG_DIR ?? '';
      async function* stream(): AsyncGenerator<SDKMessage> {
        await new Promise<void>((resolve) => {
          options.abortController?.signal.addEventListener(
            'abort',
            () => {
              sawAbort = true;
              resolve();
            },
            { once: true }
          );
        });
        yield* [] as SDKMessage[];
      }
      return Object.assign(stream(), { close: closeSpy });
    };

    try {
      const events: AssistantSseEvent[] = [];
      const turn = runAssistantTurn({
        userId: 'alice@example.com',
        sessionId: 'sess-timeout',
        userPrompt: 'Hang please',
        oboToken: 'dapi_obo_secret_timeout_123456',
        host: 'dbc-test.cloud.databricks.com',
        model: 'prod_cat.cap_gateway.cap_assistant',
        systemPrompt: 'System prompt.',
        prices: APPLIED_PRICES,
        broker,
        rateLimiter: limiter,
        allowedMcpTools: ALL_ALLOWED_MCP_TOOLS,
        turnTimeoutMs: 40,
        queryFn: hangingQuery,
        onEvent: (event) => events.push(event),
      });

      await expect(turn).rejects.toMatchObject({ name: 'AbortError' });
      expect(sawAbort).toBe(true);
      expect(events.some((event) => event.type === 'done')).toBe(false);
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(broker.activeSessionCount()).toBe(0);
      expect(limiter.activeCount('alice@example.com')).toBe(0);
      await expect(access(observedConfigDir)).rejects.toThrow();
    } finally {
      await broker.stop();
    }
  });
});

it.each([
  [401, undefined, 401],
  [403, undefined, 403],
  [429, undefined, 429],
  [undefined, 'authentication_failed', 401],
  [undefined, 'oauth_org_not_allowed', 403],
  [undefined, 'rate_limit', 429],
  [408, 'rate_limit', undefined],
  [504, undefined, undefined],
  [null, 'unknown', undefined],
] as const)('Studio refusal status with HTTP %s and SDK %s', async (status, sdkError, expected) => {
  const broker = new LoopbackBroker({ upstreamFetch: vi.fn() });
  vi.spyOn(broker, 'registerTurn').mockReturnValue({
    baseUrl: 'http://127.0.0.1:1234',
    brokerKey: 'a'.repeat(64),
    revoke: vi.fn(),
  });
  const events: AssistantSseEvent[] = [];
  const turn = runAssistantTurn({
    userId: 'studio-user',
    sessionId: 'studio-session',
    userPrompt: 'Draft a case.',
    pageContext: { pathname: '/evals', studio: 'new' },
    oboToken: 'test-only',
    host: 'example.invalid',
    model: 'kit.cap_gateway.cap_assistant',
    systemPrompt: 'Studio',
    prices: {},
    allowedMcpTools: [],
    rateLimiter: new AssistantRateLimiter(),
    broker,
    onEvent: (event) => events.push(event),
    queryFn: async function* () {
      if (sdkError)
        yield {
          type: 'assistant',
          error: sdkError,
          message: { content: [{ type: 'text', text: 'Request refused' }] },
        } as SDKMessage;
      yield Promise.resolve({
        type: 'result',
        subtype: 'success',
        is_error: true,
        api_error_status: status,
        result: 'Private text mentions 403 and 429',
        modelUsage: {},
      } as SDKResultSuccess);
      if (status === 429) throw new Error('Claude Code returned an error result: private text');
    },
  });
  await expect(turn).rejects.toThrow('could not complete the model request');
  if (expected) await expect(turn).rejects.toMatchObject({ status: expected });
  else await expect(turn).rejects.not.toHaveProperty('status');
  expect(events.map((event) => event.type)).toEqual(['usage']);
});

describe('runtime: assistant turn limits', () => {
  const sdkError = 'Claude Code returned an error result: Reached maximum number of turns (6)';
  const result: SDKResultError = {
    type: 'result',
    subtype: 'error_max_turns',
    is_error: true,
    num_turns: 6,
    stop_reason: null,
    duration_ms: 150,
    duration_api_ms: 120,
    total_cost_usd: 0,
    permission_denials: [],
    uuid: '00000000-0000-4000-8000-000000000004',
    session_id: 'studio-session',
    errors: ['Reached maximum number of turns (6)'],
    usage: parentUsage,
    modelUsage: { 'claude-sonnet-5-5': makeModelUsage({ inputTokens: 1234, outputTokens: 56 }) },
  };
  let broker: LoopbackBroker;

  beforeEach(async () => {
    broker = new LoopbackBroker({ upstreamFetch: vi.fn() });
    await broker.start();
  });

  afterEach(async () => {
    await broker.stop();
  });

  async function* stream(...items: (SDKMessage | Error)[]): AsyncGenerator<SDKMessage> {
    for (const item of items) {
      if (item instanceof Error) throw item;
      yield Promise.resolve(item);
    }
  }

  function startTurn(queryFn: QueryRunner, overrides: Partial<RunAssistantTurnParams> = {}) {
    const events: AssistantSseEvent[] = [];
    const rateLimiter = new AssistantRateLimiter();
    const turn = runAssistantTurn({
      userId: 'studio-user',
      sessionId: 'studio-session',
      userPrompt: 'Draft my checks.',
      pageContext: { pathname: '/evals', studio: 'new' },
      oboToken: 'test-only',
      host: 'dbc-test.cloud.databricks.com',
      model: 'prod_cat.cap_gateway.cap_assistant',
      systemPrompt: 'Studio',
      prices: APPLIED_PRICES,
      allowedMcpTools: [],
      broker,
      rateLimiter,
      queryFn,
      onEvent: (event) => events.push(event),
      ...overrides,
    });
    return { turn, events, rateLimiter };
  }

  it.each(['throw', 'result', 'result then throw'])(
    'returns only usage and safe review text for a validated proposal on %s',
    async (mode) => {
      const close = vi.fn();
      const pendingDraftsCollector = vi.fn(() => []);
      let validated = false;
      const hasValidatedStudyProposal = vi.fn(() => validated);
      const query = vi.fn<QueryRunner>(({ options }) => {
        expect(options.maxTurns).toBe(6);
        validated = true;
        const partial = {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Unfinished prose' }] },
        } as SDKMessage;
        const items: (SDKMessage | Error)[] = [partial];
        if (mode !== 'throw') items.push(result);
        if (mode !== 'result') items.push(new Error(sdkError));
        return Object.assign(stream(...items), { close });
      });
      const { turn, events, rateLimiter } = startTurn(query, {
        pageContext: { pathname: '/evals', studio: { studyId: 'example', revision: 2, step: 3 } },
        hasValidatedStudyProposal,
        pendingDraftsCollector,
      });
      const { message, usage, pendingDrafts } = await turn;
      expect(message.text).toBe('Your proposal is ready to review. I stopped before finishing the explanation.');
      expect(usage).toMatchObject(
        mode === 'throw'
          ? { inputTokens: 0, estimatedUsd: null, priceStatus: 'unknown' }
          : { inputTokens: 1234, outputTokens: 56, priceStatus: 'fitted' }
      );
      expect(events).toEqual([
        { type: 'usage', usage },
        { type: 'done', message, usage, sessionId: 'studio-session' },
      ]);
      expect(hasValidatedStudyProposal).toHaveBeenCalledTimes(1);
      expect(pendingDraftsCollector).not.toHaveBeenCalled();
      expect(pendingDrafts).toEqual([]);
      expect(query).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
      expect(broker.activeSessionCount()).toBe(0);
      expect(rateLimiter.activeCount('studio-user')).toBe(0);
    }
  );

  function delta(text: string, parent: string | null = null): SDKMessage {
    return {
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      parent_tool_use_id: parent,
      uuid: result.uuid,
      session_id: result.session_id,
    };
  }

  it.each(['throw', 'result', 'result then throw'])(
    'keeps redacted partial guidance in the history message without a proposal on %s',
    async (mode) => {
      const query = vi.fn<QueryRunner>(({ options }) => {
        expect(options.maxTurns).toBe(6);
        const items: (SDKMessage | Error)[] = [
          delta('Internal notes', 'child'),
          delta('Compare each fund total to the reference. token='),
          delta('test-only-value'),
        ];
        if (mode !== 'throw') items.push(result);
        if (mode !== 'result') items.push(new Error(sdkError));
        return stream(...items);
      });
      const pendingDraftsCollector = vi.fn(() => []);
      const { turn, events, rateLimiter } = startTurn(query, {
        hasValidatedStudyProposal: mode === 'throw' ? undefined : () => false,
        pendingDraftsCollector,
      });
      const { message, usage, pendingDrafts } = await turn;
      expect(message.text).toContain('Partial answer');
      expect(message.text).toContain('Compare each fund total to the reference. token=[REDACTED]');
      expect(message.text).toContain('No proposal was validated');
      expect(message.text).not.toMatch(/ready|saved|Internal notes|test-only-value/);
      expect(usage).toMatchObject(
        mode === 'throw'
          ? { inputTokens: 0, estimatedUsd: null, priceStatus: 'unknown' }
          : { inputTokens: 1234, outputTokens: 56, priceStatus: 'fitted' }
      );
      expect(events).toEqual([
        { type: 'usage', usage },
        { type: 'done', message, usage, sessionId: 'studio-session' },
      ]);
      expect(pendingDraftsCollector).not.toHaveBeenCalled();
      expect(pendingDrafts).toEqual([]);
      expect(query).toHaveBeenCalledTimes(1);
      expect(broker.activeSessionCount()).toBe(0);
      expect(rateLimiter.activeCount('studio-user')).toBe(0);
    }
  );

  it('summarizes a tool-only turn and preserves the audit event without exposing the study contents', async () => {
    const tool = 'mcp__cap-kit__get_study_state';
    const query = vi.fn<QueryRunner>(async function* ({ options }) {
      await options.hooks?.PostToolUse?.[0].hooks[0](
        {
          hook_event_name: 'PostToolUse',
          session_id: result.session_id,
          transcript_path: '',
          cwd: options.cwd ?? '/tmp',
          tool_name: tool,
          tool_input: {},
          tool_response: { detail: 'private study data' },
          tool_use_id: 'read-1',
          duration_ms: 35,
        },
        'read-1',
        { signal: new AbortController().signal }
      );
      yield result;
    });
    const { turn, events } = startTurn(query, {
      allowedMcpTools: [tool],
      pageContext: { pathname: '/evals', studio: { studyId: 'example', revision: 2, step: 6 } },
      hasValidatedStudyProposal: () => false,
    });
    const { message, toolEvents, usage } = await turn;
    expect(message.text).toContain('1 read-only tool call');
    expect(message.text).toContain('turn limit');
    expect(message.text).toContain('what evidence is missing');
    expect(message.text).not.toMatch(/ready|saved|private study data/);
    expect(toolEvents).toEqual([expect.objectContaining({ toolName: tool, kind: 'read', durationMs: 35 })]);
    expect(message.toolEvents).toEqual(toolEvents);
    expect(usage).toMatchObject({ inputTokens: 1234, outputTokens: 56 });
    expect(events).toEqual([
      { type: 'tool', event: toolEvents[0] },
      { type: 'usage', usage },
      { type: 'done', message, usage, sessionId: 'studio-session' },
    ]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it.each(['Your proposal is ready.', 'I saved the study.', 'x'.repeat(1300)])(
    'uses a short explanation instead of unverified or excessive prose (%#)',
    async (text) => {
      const { turn, events } = startTurn(() => stream(delta(text), result));
      const { message } = await turn;
      expect(message.text).toContain('I made no changes');
      expect(message.text.length).toBeLessThan(300);
      expect(JSON.stringify(events)).not.toContain(text);
    }
  );

  it.each([
    ['aborted', sdkError],
    ['additional error', `${sdkError}; permission denied`],
    ['different limit', sdkError.replace('(6)', '(4)')],
  ])('propagates the original exception for %s', async (mode, text) => {
    const controller = new AbortController();
    const hasValidatedStudyProposal = vi.fn(() => true);
    const error = new Error(text);
    const { turn, events } = startTurn(
      () => {
        if (mode === 'aborted') controller.abort();
        throw error;
      },
      {
        pageContext: { pathname: '/evals', studio: 'new' },
        signal: controller.signal,
        hasValidatedStudyProposal,
      }
    );
    await expect(turn).rejects.toBe(error);
    expect(hasValidatedStudyProposal).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  // The pinned SDK reports num_turns = 7 after six model calls with tools, then throws.
  const adminLimit = { ...result, num_turns: 7, terminal_reason: 'max_turns' as const };
  it.each(['throw', 'result', 'result then throw'])(
    'finishes an interrupted admin reply without saving unverified claims or retrying on %s',
    async (mode) => {
      const query = vi.fn<QueryRunner>(() => {
        const items: (SDKMessage | Error)[] = [delta('I have already granted access.')];
        if (mode !== 'throw') items.push(adminLimit);
        if (mode !== 'result') items.push(new Error(sdkError));
        return stream(...items);
      });
      const { turn, events, rateLimiter } = startTurn(query, { pageContext: { pathname: '/' } });
      const { message, pendingDrafts, usage } = await turn;
      expect(message.text).toMatch(/limit/i);
      expect(message.text).toMatch(/no changes/i);
      expect(message.text).not.toMatch(/granted|Claude Code|your study/);
      expect(pendingDrafts).toEqual([]);
      expect(usage.inputTokens).toBe(mode === 'throw' ? 0 : 1234);
      if (mode === 'throw') expect(usage.estimatedUsd).toBeNull();
      expect(events.map((event) => event.type)).toEqual(['delta', 'usage', 'done']);
      expect(query).toHaveBeenCalledTimes(1);
      expect(broker.activeSessionCount()).toBe(0);
      expect(rateLimiter.activeCount('studio-user')).toBe(0);
    }
  );

  it('counts parent tool batches, not parallel calls or subagent work, and reserves the final admin reply', async () => {
    const { turn } = startTurn(
      async function* ({ options }) {
        const hook = options.hooks?.PostToolBatch?.[0].hooks[0];
        if (!hook) throw new Error('Missing admin tool budget');
        const batch = (agent_id?: string) =>
          hook(
            {
              hook_event_name: 'PostToolBatch',
              session_id: 'parent',
              transcript_path: '',
              cwd: '/tmp',
              agent_id,
              tool_calls: READ_TOOLS.slice(0, 2).map((tool_name) => ({
                tool_name,
                tool_use_id: tool_name,
                tool_input: {},
                tool_response: 'private lookup',
              })),
            },
            undefined,
            { signal: new AbortController().signal }
          );
        for (let i = 0; i < 3; i++) expect(await batch()).toEqual({ continue: true });
        expect(await batch('child')).toEqual({ continue: true });
        const lastTools = JSON.stringify(await batch());
        expect(lastTools).toMatch(/last tool/i);
        expect(lastTools).not.toMatch(/private lookup/);
        expect(JSON.stringify(await batch())).toMatch(/no more tools/i);
        yield success;
      },
      { pageContext: undefined }
    );
    expect((await turn).message.text).toBe('Final answer');
  });

  it('reports rejected admin tools once without publishing their arguments, error text or a card', async () => {
    const toolName = 'mcp__cap-kit__propose_draft_set_model_service_users';
    const { turn, events } = startTurn(
      async function* ({ options }) {
        const hook = options.hooks?.PostToolUseFailure?.[0].hooks[0];
        if (!hook) throw new Error('Missing failure audit');
        for (const name of ['private-tool', toolName]) {
          await hook(
            {
              hook_event_name: 'PostToolUseFailure',
              cwd: '/tmp',
              transcript_path: '',
              session_id: result.session_id,
              tool_name: name,
              tool_use_id: 'private-id',
              tool_input: { add: ['private-input'] },
              error: 'private-error',
              duration_ms: 37,
            },
            'private-id',
            { signal: new AbortController().signal }
          );
        }
        yield { ...success, result: 'No exact match.' };
      },
      { pageContext: undefined, allowedMcpTools: [toolName] }
    );
    const { message, pendingDrafts } = await turn;
    expect(message.toolEvents).toEqual([{ toolName, kind: 'draft_proposal', ok: false, durationMs: 37 }]);
    expect(events.map((e) => e.type)).toEqual(['tool', 'usage', 'done']);
    expect(JSON.stringify(events)).not.toContain('private-');
    expect(pendingDrafts).toEqual([]);
  });

  it('never completes an aborted Studio turn on a yielded limit', async () => {
    const controller = new AbortController();
    const { turn, events } = startTurn(
      () => {
        controller.abort();
        return stream(result);
      },
      { signal: controller.signal }
    );
    await expect(turn).rejects.toMatchObject({ name: 'AbortError' });
    expect(events.map((event) => event.type)).toEqual(['usage']);
  });

  const success: SDKResultSuccess = { ...result, subtype: 'success', is_error: false, result: 'Final answer' };

  it('pins high effort for existing studies, including agent definitions and per-call overrides', async () => {
    const agent: AgentDefinition = { description: 'Review', prompt: 'Review', tools: [READ_TOOLS[0]], effort: 'low' };
    const query: QueryRunner = async function* ({ options }) {
      expect(options.thinking).toEqual({ type: 'adaptive' });
      expect(options.effort).toBe('high');
      for (const name of ALLOWED_SUBAGENT_TYPES) {
        expect(options.agents?.[name]?.effort).toBe('high');
      }
      const input = { subagent_type: 'study-researcher', prompt: 'Review', effort: 'low' };
      for (const tool of ['Agent', 'Task']) {
        expect(await options.canUseTool?.(tool, input, makeCanUseToolOptions())).toEqual({
          behavior: 'allow',
          updatedInput: { ...input, effort: 'high' },
        });
      }
      const nested = await options.canUseTool?.('Agent', input, makeCanUseToolOptions({ agentID: 'child' }));
      expect(nested?.behavior).toBe('deny');
      yield success;
    };
    const { turn } = startTurn(query, {
      pageContext: { pathname: '/evals', studio: { studyId: 'example', revision: 2, step: 3 } },
      agents: Object.fromEntries(ALLOWED_SUBAGENT_TYPES.map((name) => [name, agent])),
      allowedMcpTools: READ_TOOLS,
    });
    await turn;
  });

  it('pins SDK reasoning for both a new study and its correction', async () => {
    const query = vi.fn<QueryRunner>(() => stream({ ...success, num_turns: 1, stop_reason: 'end_turn' }));
    const { turn } = startTurn(query, {
      visibleRevision: {
        correction: () => ({ prompt: 'Correct', systemPrompt: 'Studio', server: { command: 'unused' } }),
        reply: () => undefined,
      },
    });
    await turn;
    expect(query).toHaveBeenCalledTimes(2);
    for (const [{ options }] of query.mock.calls) {
      expect(options.thinking).toEqual({ type: 'adaptive' });
      expect(options.effort).toBe('high');
      expect(options.maxThinkingTokens).toBeUndefined();
    }
  });

  it('returns the normal Studio answer without invoking turn-limit recovery', async () => {
    const hasValidatedStudyProposal = vi.fn(() => false);
    const { turn, events } = startTurn(() => stream(delta('Check each total.'), success), {
      hasValidatedStudyProposal,
    });
    const { message, usage } = await turn;
    expect(message.text).toBe('Check each total.');
    expect(hasValidatedStudyProposal).not.toHaveBeenCalled();
    expect(events[events.length - 1]).toEqual({ type: 'done', message, usage, sessionId: 'studio-session' });
  });

  const failure: SDKResultError = { ...result, subtype: 'error_during_execution', errors: ['Connection failed'] };
  it('does not release admin proposals on cancellation, denial, mixed or unrelated failures', async () => {
    for (const items of [
      [new Error(sdkError.replace('(6)', '(4)'))],
      [new Error(sdkError + ' with another error')],
      [Object.assign(new Error(sdkError), { status: 403 })],
      [failure, new Error(sdkError)],
      [{ ...adminLimit, errors: [] }],
      [{ ...adminLimit, is_error: false }],
      [{ ...adminLimit, errors: [...adminLimit.errors, 'Connection failed'] }],
      [{ ...adminLimit, terminal_reason: 'aborted_streaming' as const }],
      [{ ...adminLimit, stop_reason: 'refusal' }],
      [{ ...success, terminal_reason: 'aborted_tools' as const }],
      [{ ...adminLimit, permission_denials: [{ tool_name: 'Read', tool_input: {}, tool_use_id: 'x' }] }],
      [adminLimit, adminLimit],
      [adminLimit, success],
      [
        {
          type: 'assistant',
          aborted: true,
          message: { content: [{ type: 'text', text: 'Interrupted' }] },
        } as SDKMessage,
        success,
      ],
      [{ type: 'system', subtype: 'permission_denied' } as SDKMessage, adminLimit],
      [{ ...success, api_error_status: 403 }],
    ]) {
      const pendingDraftsCollector = vi.fn(() => []);
      const { turn, events } = startTurn(() => stream(...items), { pageContext: undefined, pendingDraftsCollector });
      await expect(turn).rejects.toThrow();
      expect(events.some((e) => ['done', 'draft_proposal'].includes(e.type))).toBe(false);
      expect(pendingDraftsCollector).not.toHaveBeenCalled();
    }
  });
  it.each<{ name: string; items: (SDKMessage | Error)[] }>([
    { name: 'execution failure', items: [failure] },
    { name: 'failure followed by limit throw', items: [failure, new Error(sdkError)] },
    { name: 'mixed errors', items: [{ ...result, errors: [...result.errors, 'Connection failed'] }] },
    { name: 'error marked success', items: [{ ...success, is_error: true, result: 'API Error' }] },
    { name: 'gateway error', items: [{ ...success, api_error_status: 502 }] },
    {
      name: 'assistant API error before limit',
      items: [
        {
          type: 'assistant',
          error: 'server_error',
          message: { content: [{ type: 'text', text: 'API Error' }] },
        } as SDKMessage,
        result,
      ],
    },
  ])('meters but never emits done for a Studio $name', async ({ items }) => {
    const hasValidatedStudyProposal = vi.fn(() => true);
    const { turn, events } = startTurn(() => stream(delta('Partial'), ...items), { hasValidatedStudyProposal });
    await expect(turn).rejects.toThrow('could not complete the model request');
    expect(hasValidatedStudyProposal).not.toHaveBeenCalled();
    expect(events).toMatchObject([{ type: 'usage', usage: { inputTokens: 1234 } }]);
  });
});

describe('runtime: date-suffix normalization and observedModel cost resolution', () => {
  it('lookupPrice strips models/, system.ai., databricks-, and -YYYYMMDD / @YYYYMMDD suffixes', () => {
    expect(lookupPrice(['claude-sonnet-5-5-20260929'], APPLIED_PRICES)).toEqual(APPLIED_PRICES['claude-sonnet-5-5']);
    expect(lookupPrice(['models/system.ai.databricks-claude-sonnet-5-5@20260929'], APPLIED_PRICES)).toEqual(
      APPLIED_PRICES['claude-sonnet-5-5']
    );
    expect(lookupPrice(['unknown-model-20260929'], APPLIED_PRICES)).toBeNull();
  });

  it('computeUsageTotals uses observedModel when modelKey is a 3-part service name and keeps unpriced unknown (never $0)', () => {
    const usage = {
      'cat.cap_gateway.cap_assistant': makeModelUsage({ inputTokens: 1_000_000, outputTokens: 0 }),
    };

    const priced = computeUsageTotals(usage, APPLIED_PRICES, null, 'claude-sonnet-5-5-20260929');
    expect(priced.priceStatus).toBe('fitted');
    expect(priced.estimatedUsd).toBe(4.271);

    const unknown = computeUsageTotals(usage, APPLIED_PRICES, null, 'claude-unpriced-9-9-20260929');
    expect(unknown.priceStatus).toBe('unknown');
    expect(unknown.estimatedUsd).toBeNull();

    const emptyPrices = computeUsageTotals(usage, {}, 'claude-sonnet-5-5', 'claude-sonnet-5-5-20260929');
    expect(emptyPrices.priceStatus).toBe('unknown');
    expect(emptyPrices.estimatedUsd).toBeNull();
  });

  it('rejects prototype keys (e.g. constructor), non-finite/negative prices, and prefix-only matches', () => {
    const usage = {
      'cat.cap_gateway.cap_assistant': makeModelUsage({ inputTokens: 1000, outputTokens: 200 }),
    };

    const protoResult = computeUsageTotals(usage, APPLIED_PRICES, 'constructor');
    expect(protoResult.estimatedUsd).toBeNull();
    expect(protoResult.priceStatus).toBe('unknown');

    expect(lookupPrice(['toString', '__proto__', 'valueOf'], APPLIED_PRICES)).toBeNull();

    // Exact/date-stripped match only — never prefix-match a shorter key like "claude-sonnet-5-5" for "claude-sonnet-5-5-mini"
    expect(lookupPrice(['claude-sonnet-5-5-mini'], APPLIED_PRICES)).toBeNull();

    // Non-finite or negative price fields are rejected (input, cache_read, and output independently)
    const badPrices: Record<string, PriceEntry> = {
      badNeg: { input: -1, cache_read: 0, output: 1 },
      badNaN: { input: Number.NaN, cache_read: 0, output: 1 },
      badNegCacheRead: { input: 1, cache_read: -0.5, output: 1 },
      badNaNCacheRead: { input: 1, cache_read: Number.NaN, output: 1 },
      badNegOutput: { input: 1, cache_read: 0, output: -1 },
      badInfOutput: { input: 1, cache_read: 0, output: Number.POSITIVE_INFINITY },
    };
    expect(lookupPrice(['badNeg', 'badNaN'], badPrices)).toBeNull();
    expect(lookupPrice(['badNegCacheRead'], badPrices)).toBeNull();
    expect(lookupPrice(['badNaNCacheRead'], badPrices)).toBeNull();
    expect(lookupPrice(['badNegOutput'], badPrices)).toBeNull();
    expect(lookupPrice(['badInfOutput'], badPrices)).toBeNull();
  });
});
