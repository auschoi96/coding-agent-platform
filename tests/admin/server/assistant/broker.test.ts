import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BACKGROUND_TASK_LIMITS,
  BROKER_MAX_TOKENS,
  LoopbackBroker,
  normalizeGatewayOrigin,
  type BrokerFetch,
} from '@app/server/assistant/broker';

function jsonResponse(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('LoopbackBroker', () => {
  let broker: LoopbackBroker;
  let capturedCalls: Array<{ url: string; init: RequestInit }>;
  let mockFetch: BrokerFetch;

  beforeEach(async () => {
    capturedCalls = [];
    mockFetch = vi.fn((url: string, init: RequestInit) => {
      capturedCalls.push({ url, init });
      return Promise.resolve(
        jsonResponse({ id: 'msg_test', type: 'message', content: [{ type: 'text', text: 'ok' }] })
      );
    });
    broker = new LoopbackBroker({ upstreamFetch: mockFetch });
    await broker.start();
  });

  afterEach(async () => {
    await broker.stop();
  });

  it('fits a complete task in one proposal within the ordinary total output budget', async () => {
    expect(BACKGROUND_TASK_LIMITS.maxTokens * BACKGROUND_TASK_LIMITS.maxTurns).toBe(6 * BROKER_MAX_TOKENS);
    await broker.stop();
    broker = new LoopbackBroker({ upstreamFetch: mockFetch, maxTokens: BACKGROUND_TASK_LIMITS.maxTokens });
    await broker.start();
    const turn = broker.registerTurn({
      oboToken: 'synthetic',
      host: 'workspace.example.com',
      model: 'kit.cap_gateway.cap_assistant',
    });
    const response = await fetch(turn.baseUrl + '/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': turn.brokerKey },
      body: JSON.stringify({ model: 'other', max_tokens: 32000, messages: [] }),
    });
    expect(response.status).toBe(200);
    const body = capturedCalls[0].init.body;
    if (typeof body !== 'string') throw new Error('Expected a JSON request');
    expect(JSON.parse(body)).toMatchObject({
      model: 'kit.cap_gateway.cap_assistant',
      max_tokens: 12288,
    });
    turn.revoke();
  });

  it('rejects missing or wrong broker key with 401 and never calls upstream', async () => {
    const turn = broker.registerTurn({
      oboToken: 'dapi_real_obo_secret_123456',
      host: 'dbc-test.cloud.databricks.com',
      model: 'prod_cat.cap_gateway.cap_assistant',
    });

    const missing = await fetch(`${turn.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-opus-4-8', max_tokens: 100, messages: [] }),
    });
    expect(missing.status).toBe(401);

    const wrongBearer = await fetch(`${turn.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer 0000000000000000000000000000000000000000000000000000000000000000',
      },
      body: JSON.stringify({ model: 'claude-opus-4-8', max_tokens: 100, messages: [] }),
    });
    expect(wrongBearer.status).toBe(401);

    const wrongApiKey = await fetch(`${turn.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': 'not-a-valid-key',
      },
      body: JSON.stringify({ model: 'claude-opus-4-8', max_tokens: 100, messages: [] }),
    });
    expect(wrongApiKey.status).toBe(401);
    expect(capturedCalls).toHaveLength(0);
    turn.revoke();
  });

  it('rejects non-messages paths and non-POST methods with 404', async () => {
    const turn = broker.registerTurn({
      oboToken: 'dapi_real_obo_secret_123456',
      host: 'dbc-test.cloud.databricks.com',
      model: 'prod_cat.cap_gateway.cap_assistant',
    });
    const rootOrigin = `http://127.0.0.1:${broker.listenPort}`;

    const badPaths = [
      { method: 'POST', url: `${rootOrigin}/api/2.0/clusters/list` },
      { method: 'POST', url: `${turn.baseUrl}/v1/complete` },
      { method: 'POST', url: `${turn.baseUrl}/v1/models` },
      { method: 'GET', url: `${turn.baseUrl}/v1/messages` },
      { method: 'DELETE', url: `${turn.baseUrl}/v1/messages` },
    ];

    for (const req of badPaths) {
      const res = await fetch(req.url, {
        method: req.method,
        headers: {
          authorization: `Bearer ${turn.brokerKey}`,
          'content-type': 'application/json',
        },
        body: req.method === 'POST' ? '{}' : undefined,
      });
      expect(res.status).toBe(404);
    }
    expect(capturedCalls).toHaveLength(0);
    turn.revoke();
  });

  it('force-overwrites body.model, caps max_tokens <= 4096, and attaches real OBO token only outbound', async () => {
    const oboToken = 'dapi_super_secret_obo_token_99999';
    const pinnedModel = 'prod_cat.cap_gateway.cap_assistant';

    await broker.withTurn(
      {
        oboToken,
        host: 'https://dbc-test.cloud.databricks.com/',
        model: pinnedModel,
      },
      async (turn) => {
        expect(turn.brokerKey).toMatch(/^[0-9a-f]{64}$/);
        expect(turn.brokerKey).not.toBe(oboToken);

        const res = await fetch(`${turn.baseUrl}/v1/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': turn.brokerKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: 'system.ai.claude-opus-4-8',
            max_tokens: 99_999,
            messages: [{ role: 'user', content: 'hi' }],
          }),
        });
        expect(res.status).toBe(200);
        expect(capturedCalls).toHaveLength(1);

        const call = capturedCalls[0];
        expect(call.url).toBe('https://dbc-test.cloud.databricks.com/ai-gateway/anthropic/v1/messages');
        const headers = call.init.headers as Record<string, string>;
        expect(headers.authorization).toBe(`Bearer ${oboToken}`);
        expect(headers['x-api-key']).toBeUndefined();
        expect(JSON.stringify(headers)).not.toContain(turn.brokerKey);

        const forwardedBody = JSON.parse(typeof call.init.body === 'string' ? call.init.body : '') as Record<
          string,
          unknown
        >;
        expect(forwardedBody.model).toBe(pinnedModel);
        expect(forwardedBody.max_tokens).toBe(BROKER_MAX_TOKENS);
      }
    );

    // Key must be wiped in finally.
    expect(broker.activeSessionCount()).toBe(0);
  });

  it('pins reasoning on every message while preserving format, display, streaming and the token cap', async () => {
    const config = { oboToken: 'synthetic', host: 'example.invalid', model: 'kit.cap_gateway.coding_astra' };
    const turn = broker.registerTurn(config);
    const messages = [{ role: 'user', content: 'Check this case.' }];
    const format = { type: 'json_schema', schema: { type: 'object' } };
    const request = {
      model: 'other',
      messages,
      stream: true,
      max_tokens: 8192,
      thinking: { type: 'enabled', budget_tokens: 6000, display: 'updates', block_binding: {} },
      output_config: { effort: 'low', format },
    };
    async function post(body: unknown) {
      const response = await fetch(turn.baseUrl + '/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': turn.brokerKey },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      const forwarded = capturedCalls[capturedCalls.length - 1].init.body;
      if (typeof forwarded !== 'string') throw new Error('Expected a JSON request');
      return JSON.parse(forwarded) as Record<string, unknown>;
    }

    expect(await post(request)).toEqual({
      ...request,
      model: config.model,
      max_tokens: BROKER_MAX_TOKENS,
      thinking: { type: 'adaptive', display: 'updates', block_binding: {} },
      output_config: { effort: 'high', format },
    });

    // Later calls on this turn can be subagents or SDK retries with different settings.
    for (const overrides of [
      { thinking: { type: 'disabled' }, output_config: { effort: 'low' } },
      { thinking: null, output_config: ['low'] },
      {},
    ]) {
      expect(await post({ messages, ...overrides })).toEqual({
        messages,
        model: config.model,
        max_tokens: BROKER_MAX_TOKENS,
        thinking: { type: 'adaptive' },
        output_config: { effort: 'high' },
      });
    }
    turn.revoke();
  });

  it('preserves valid max_tokens <= 4096 and supports count_tokens route via Bearer auth', async () => {
    await broker.withTurn(
      {
        oboToken: 'dapi_obo_token_abcdef1234',
        host: 'dbc-test.cloud.databricks.com',
        model: 'prod_cat.cap_gateway.cap_assistant',
      },
      async (turn) => {
        const resMsg = await fetch(`${turn.baseUrl}/v1/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${turn.brokerKey}`,
          },
          body: JSON.stringify({
            model: 'other-model',
            max_tokens: 512,
            messages: [{ role: 'user', content: 'hello' }],
          }),
        });
        expect(resMsg.status).toBe(200);
        const rawBody1 = capturedCalls[0].init.body;
        const body1 = JSON.parse(typeof rawBody1 === 'string' ? rawBody1 : '') as Record<string, unknown>;
        expect(body1.max_tokens).toBe(512);
        expect(body1.model).toBe('prod_cat.cap_gateway.cap_assistant');

        const resCount = await fetch(`${turn.baseUrl}/v1/messages/count_tokens`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${turn.brokerKey}`,
          },
          body: JSON.stringify({
            model: 'other-model',
            messages: [{ role: 'user', content: 'count me' }],
          }),
        });
        expect(resCount.status).toBe(200);
        expect(capturedCalls[1].url).toBe(
          'https://dbc-test.cloud.databricks.com/ai-gateway/anthropic/v1/messages/count_tokens'
        );
        const rawBody2 = capturedCalls[1].init.body;
        const body2 = JSON.parse(typeof rawBody2 === 'string' ? rawBody2 : '') as Record<string, unknown>;
        expect(body2).toEqual({
          model: 'prod_cat.cap_gateway.cap_assistant',
          messages: [{ role: 'user', content: 'count me' }],
        });
      }
    );
  });

  it('wipes brokerKey immediately after turn completes or aborts', async () => {
    let leakedKey = '';
    let leakedUrl = '';
    await broker.withTurn(
      {
        oboToken: 'dapi_obo_token_abcdef1234',
        host: 'dbc-test.cloud.databricks.com',
        model: 'prod_cat.cap_gateway.cap_assistant',
      },
      (turn) => {
        leakedKey = turn.brokerKey;
        leakedUrl = turn.baseUrl;
        expect(broker.activeSessionCount()).toBe(1);
        return Promise.resolve();
      }
    );
    expect(broker.activeSessionCount()).toBe(0);

    const afterRes = await fetch(`${leakedUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${leakedKey}`,
      },
      body: JSON.stringify({ model: 'x', messages: [] }),
    });
    expect(afterRes.status).toBe(401);

    // AbortSignal revocation
    const ac = new AbortController();
    const turn2 = broker.registerTurn({
      oboToken: 'dapi_obo_token_abcdef1234',
      host: 'dbc-test.cloud.databricks.com',
      model: 'prod_cat.cap_gateway.cap_assistant',
      signal: ac.signal,
    });
    expect(broker.activeSessionCount()).toBe(1);
    ac.abort();
    expect(broker.activeSessionCount()).toBe(0);

    const afterAbort = await fetch(`${turn2.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${turn2.brokerKey}` },
      body: JSON.stringify({ model: 'x', messages: [] }),
    });
    expect(afterAbort.status).toBe(401);
  });

  it('streams SSE chunks and redacts secrets on upstream errors', async () => {
    const streamBroker = new LoopbackBroker({
      upstreamFetch: vi.fn(() => {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('event: content_block_delta\ndata: {"text":"hello"}\n\n'));
            controller.enqueue(encoder.encode('event: message_stop\ndata: {}\n\n'));
            controller.close();
          },
        });
        return Promise.resolve(
          new Response(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          })
        );
      }),
    });
    await streamBroker.start();
    try {
      await streamBroker.withTurn(
        {
          oboToken: 'dapi_secret_token_stream_1234',
          host: 'dbc-test.cloud.databricks.com',
          model: 'prod_cat.cap_gateway.cap_assistant',
        },
        async (turn) => {
          const res = await fetch(`${turn.baseUrl}/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${turn.brokerKey}` },
            body: JSON.stringify({ model: 'x', messages: [] }),
          });
          expect(res.status).toBe(200);
          expect(res.headers.get('content-type')).toContain('text/event-stream');
          const text = await res.text();
          expect(text).toContain('content_block_delta');
          expect(text).toContain('message_stop');
        }
      );
    } finally {
      await streamBroker.stop();
    }

    const errBroker = new LoopbackBroker({
      upstreamFetch: vi.fn(() => Promise.reject(new Error('upstream failed with Bearer dapi_secret_leak_999999'))),
    });
    await errBroker.start();
    try {
      await errBroker.withTurn(
        {
          oboToken: 'dapi_secret_leak_999999',
          host: 'dbc-test.cloud.databricks.com',
          model: 'prod_cat.cap_gateway.cap_assistant',
        },
        async (turn) => {
          const res = await fetch(`${turn.baseUrl}/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${turn.brokerKey}` },
            body: JSON.stringify({ model: 'x', messages: [] }),
          });
          expect(res.status).toBe(502);
          const body = await res.text();
          expect(body).not.toContain('dapi_secret_leak_999999');
          expect(body).toContain('[REDACTED]');
        }
      );
    } finally {
      await errBroker.stop();
    }
  });

  it('rejects non-HTTPS upstream hosts and embedded credentials', () => {
    expect(() => normalizeGatewayOrigin('http://insecure.example.com')).toThrow(/https:/);
    expect(() => normalizeGatewayOrigin('https://user:pass@dbc.cloud.databricks.com')).toThrow(/credentials/);
    expect(normalizeGatewayOrigin('dbc-test.cloud.databricks.com/')).toBe('https://dbc-test.cloud.databricks.com');
  });

  it('binds exclusively to loopback 127.0.0.1 and never 0.0.0.0', async () => {
    const b = new LoopbackBroker();
    expect(b.listenAddress).toBeNull();
    await b.start();
    try {
      expect(b.listenAddress).toBe('127.0.0.1');
      expect(b.listenPort).toBeGreaterThan(0);
    } finally {
      await b.stop();
    }
    expect(b.listenAddress).toBeNull();
  });

  it('records observed destination model from SSE message_start, JSON body, or header while ignoring 3-part *.cap_gateway.* echoes', async () => {
    const sseBroker = new LoopbackBroker({
      upstreamFetch: vi.fn(() => {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('event: message_start\ndata: {"type":"message_start","message":'));
            controller.enqueue(
              encoder.encode(
                '{"id":"msg_1","model":"claude-sonnet-5-5-20260929"}}\n\nevent: message_stop\ndata: {}\n\n'
              )
            );
            controller.close();
          },
        });
        return Promise.resolve(new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
      }),
    });
    await sseBroker.start();
    try {
      await sseBroker.withTurn(
        { oboToken: 'dapi_obo_123456', host: 'dbc-test.cloud.databricks.com', model: 'cat.cap_gateway.cap_assistant' },
        async (turn) => {
          expect(sseBroker.getObservedModel()).toBeNull();
          const res = await fetch(`${turn.baseUrl}/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${turn.brokerKey}` },
            body: JSON.stringify({ model: 'x', messages: [] }),
          });
          await res.text();
          expect(sseBroker.getObservedModel()).toBe('claude-sonnet-5-5-20260929');
        }
      );
    } finally {
      await sseBroker.stop();
    }
    expect(sseBroker.getObservedModel()).toBeNull();

    const echoBroker = new LoopbackBroker({
      upstreamFetch: vi.fn(() => {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'event: message_start\ndata: {"type":"message_start","message":{"model":"harness_sandbox_test_catalog.cap_gateway.cap_assistant"}}\n\n'
              )
            );
            controller.close();
          },
        });
        return Promise.resolve(
          new Response(stream, {
            status: 200,
            headers: {
              'content-type': 'text/event-stream',
              'x-databricks-destination-model': 'models/system.ai.databricks-claude-sonnet-5-5',
            },
          })
        );
      }),
    });
    await echoBroker.start();
    try {
      await echoBroker.withTurn(
        { oboToken: 'dapi_obo_123456', host: 'dbc-test.cloud.databricks.com', model: 'cat.cap_gateway.cap_assistant' },
        async (turn) => {
          const res = await fetch(`${turn.baseUrl}/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${turn.brokerKey}` },
            body: JSON.stringify({ model: 'x', messages: [] }),
          });
          await res.text();
          expect(echoBroker.getObservedModel()).toBe('models/system.ai.databricks-claude-sonnet-5-5');
        }
      );
    } finally {
      await echoBroker.stop();
    }

    const jsonEchoBroker = new LoopbackBroker({
      upstreamFetch: vi.fn(() =>
        Promise.resolve(jsonResponse({ id: 'msg_2', type: 'message', model: 'cat.cap_gateway.cap_assistant' }))
      ),
    });
    await jsonEchoBroker.start();
    try {
      await jsonEchoBroker.withTurn(
        { oboToken: 'dapi_obo_123456', host: 'dbc-test.cloud.databricks.com', model: 'cat.cap_gateway.cap_assistant' },
        async (turn) => {
          const res = await fetch(`${turn.baseUrl}/v1/messages`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${turn.brokerKey}` },
            body: JSON.stringify({ model: 'x', messages: [] }),
          });
          await res.text();
          expect(jsonEchoBroker.getObservedModel()).toBeNull();
        }
      );
    } finally {
      await jsonEchoBroker.stop();
    }
  });

  it('enforces 200-char cap, 64KB JSON/SSE limits (recovering after oversized SSE line), turn reset, and 2xx-only inspection', async () => {
    // 1. 200-char cap + turn reset (B6)
    const longModel = 'm'.repeat(201);
    let nextResponse: () => Response = () =>
      new Response(JSON.stringify({ model: longModel }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-databricks-destination-model': longModel },
      });

    const broker = new LoopbackBroker({
      upstreamFetch: vi.fn(() => Promise.resolve(nextResponse())),
    });
    await broker.start();
    try {
      await broker.withTurn(
        { oboToken: 'dapi_obo_123456', host: 'dbc-test.cloud.databricks.com', model: 'cat.cap_gateway.cap_assistant' },
        async (turn) => {
          await (
            await fetch(`${turn.baseUrl}/v1/messages`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${turn.brokerKey}` },
              body: JSON.stringify({ model: 'x', messages: [] }),
            })
          ).text();
          expect(broker.getObservedModel()).toBeNull();
        }
      );

      // 2. Non-2xx response (403) must NOT be inspected (B7)
      nextResponse = () =>
        new Response(JSON.stringify({ model: 'claude-sonnet-5-5' }), {
          status: 403,
          headers: {
            'content-type': 'application/json',
            'x-databricks-destination-model': 'claude-sonnet-5-5',
          },
        });
      await broker.withTurn(
        { oboToken: 'dapi_obo_123456', host: 'dbc-test.cloud.databricks.com', model: 'cat.cap_gateway.cap_assistant' },
        async (turn) => {
          await (
            await fetch(`${turn.baseUrl}/v1/messages`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${turn.brokerKey}` },
              body: JSON.stringify({ model: 'x', messages: [] }),
            })
          ).text();
          expect(broker.getObservedModel()).toBeNull();
        }
      );

      // 3. Oversized (> 64 KB) JSON body must NOT be inspected (B4)
      nextResponse = () =>
        new Response(JSON.stringify({ padding: 'x'.repeat(70_000), model: 'claude-sonnet-5-5' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      await broker.withTurn(
        { oboToken: 'dapi_obo_123456', host: 'dbc-test.cloud.databricks.com', model: 'cat.cap_gateway.cap_assistant' },
        async (turn) => {
          await (
            await fetch(`${turn.baseUrl}/v1/messages`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${turn.brokerKey}` },
              body: JSON.stringify({ model: 'x', messages: [] }),
            })
          ).text();
          expect(broker.getObservedModel()).toBeNull();
        }
      );

      // 4a. Oversized (> 64 KB) SSE line alone is never inspected (B5)
      nextResponse = () => {
        const encoder = new TextEncoder();
        const oversizedLine = `data: {"type":"message_start","message":{"model":"claude-oversized-ignored"},"pad":"${'a'.repeat(70_000)}"}\n\n`;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(oversizedLine.slice(0, 40_000)));
            controller.enqueue(encoder.encode(oversizedLine.slice(40_000)));
            controller.enqueue(encoder.encode('event: message_stop\ndata: {}\n\n'));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      };
      await broker.withTurn(
        { oboToken: 'dapi_obo_123456', host: 'dbc-test.cloud.databricks.com', model: 'cat.cap_gateway.cap_assistant' },
        async (turn) => {
          await (
            await fetch(`${turn.baseUrl}/v1/messages`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${turn.brokerKey}` },
              body: JSON.stringify({ model: 'x', messages: [] }),
            })
          ).text();
          expect(broker.getObservedModel()).toBeNull();
        }
      );

      // 4b. Oversized (> 64 KB) SSE line is skipped for model capture (B5), then subsequent normal line IS captured
      nextResponse = () => {
        const encoder = new TextEncoder();
        const oversizedLine = `data: {"type":"message_start","message":{"model":"claude-oversized-ignored"},"pad":"${'a'.repeat(70_000)}"}\n\n`;
        const normalLine = `data: {"type":"message_start","message":{"model":"claude-sonnet-5-5"}}\n\n`;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(oversizedLine.slice(0, 40_000)));
            controller.enqueue(encoder.encode(oversizedLine.slice(40_000)));
            controller.enqueue(encoder.encode(normalLine));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      };
      await broker.withTurn(
        { oboToken: 'dapi_obo_123456', host: 'dbc-test.cloud.databricks.com', model: 'cat.cap_gateway.cap_assistant' },
        async (turn) => {
          await (
            await fetch(`${turn.baseUrl}/v1/messages`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${turn.brokerKey}` },
              body: JSON.stringify({ model: 'x', messages: [] }),
            })
          ).text();
          expect(broker.getObservedModel()).toBe('claude-sonnet-5-5');
          expect(broker.getLastPeakSseBufferBytes()).toBe(40_000);
        }
      );

      // 5. registerTurn resets lastObservedModel to null immediately (B6)
      const handle = broker.registerTurn({
        oboToken: 'dapi_obo_123456',
        host: 'dbc-test.cloud.databricks.com',
        model: 'cat.cap_gateway.cap_assistant',
      });
      try {
        expect(broker.getObservedModel()).toBeNull();
        expect(broker.getLastPeakSseBufferBytes()).toBe(0);
      } finally {
        handle.revoke();
      }
    } finally {
      await broker.stop();
    }
  });

  it('bounds peak SSE buffer <= 64KB on >64KB chunk without newline and discards oversized tail across chunks (B5a/B5c)', async () => {
    let nextResponse: () => Response = () => new Response('', { status: 200 });
    const broker = new LoopbackBroker({
      upstreamFetch: vi.fn(() => Promise.resolve(nextResponse())),
    });
    await broker.start();
    try {
      // Sub-case 1: >64KB chunk with NO newline, followed by oversized-line tail ending in \n, followed by valid line.
      nextResponse = () => {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('x'.repeat(70_000)));
            controller.enqueue(
              encoder.encode('data: {"type":"message_start","message":{"model":"claude-oversized-tail"}}\n')
            );
            controller.enqueue(
              encoder.encode('data: {"type":"message_start","message":{"model":"claude-haiku-4-5"}}\n')
            );
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      };

      await broker.withTurn(
        { oboToken: 'dapi_obo_123456', host: 'dbc-test.cloud.databricks.com', model: 'cat.cap_gateway.cap_assistant' },
        async (turn) => {
          await (
            await fetch(`${turn.baseUrl}/v1/messages`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${turn.brokerKey}` },
              body: JSON.stringify({ model: 'x', messages: [] }),
            })
          ).text();
          expect(broker.getObservedModel()).toBe('claude-haiku-4-5');
          expect(broker.getObservedModel()).not.toBe('claude-oversized-tail');
          expect(broker.getLastPeakSseBufferBytes()).toBe(0);
          expect(broker.getLastPeakSseBufferBytes()).toBeLessThanOrEqual(65_536);
        }
      );

      // Sub-case 2: >64KB chunk with NO newline, followed ONLY by oversized-line tail ending in \n -> observedModel stays null.
      nextResponse = () => {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('x'.repeat(70_000)));
            controller.enqueue(
              encoder.encode('data: {"type":"message_start","message":{"model":"claude-oversized-tail"}}\n')
            );
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      };

      await broker.withTurn(
        { oboToken: 'dapi_obo_123456', host: 'dbc-test.cloud.databricks.com', model: 'cat.cap_gateway.cap_assistant' },
        async (turn) => {
          await (
            await fetch(`${turn.baseUrl}/v1/messages`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${turn.brokerKey}` },
              body: JSON.stringify({ model: 'x', messages: [] }),
            })
          ).text();
          expect(broker.getObservedModel()).toBeNull();
          expect(broker.getLastPeakSseBufferBytes()).toBe(0);
          expect(broker.getLastPeakSseBufferBytes()).toBeLessThanOrEqual(65_536);
        }
      );
    } finally {
      await broker.stop();
    }
  });
});
