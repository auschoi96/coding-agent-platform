import type { Request } from 'express';
import { describe, expect, it, vi } from 'vitest';
import {
  WARMUP_SQL,
  WARMUP_WAIT_TIMEOUT,
  registerWarmup,
  runWarmupSql,
  type WarmupAsUser,
  type WarmupResponse,
  type WarmupRouter,
} from '@app/server/warmup';

type RouteHandler = (req: Request, res: WarmupResponse) => Promise<void> | void;

function createMockApp() {
  const routes = new Map<string, RouteHandler>();
  const app: WarmupRouter = {
    get: (path: string, handler: RouteHandler) => {
      routes.set(path, handler);
    },
  };

  async function invokeGet(path: string): Promise<{ status: number; body: unknown }> {
    const handler = routes.get(path);
    if (!handler) throw new Error(`Route not registered: ${path}`);
    let statusCode = 200;
    let body: unknown;
    const res: WarmupResponse = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(payload: unknown) {
        body = payload;
        return this;
      },
    };
    await handler({} as Request, res);
    return { status: statusCode, body };
  }

  return { app, invokeGet };
}

describe('GET /api/cc/warmup (II-3)', () => {
  it('runs SELECT 1 strictly inside asUser and returns { ok: true }', async () => {
    let insideAsUser = false;
    const asUserSpy = vi.fn();
    const asUser: WarmupAsUser = async (req, fn) => {
      asUserSpy(req);
      insideAsUser = true;
      try {
        return await fn();
      } finally {
        insideAsUser = false;
      }
    };
    const runSql = vi.fn((_warehouse: string, statement: string) => {
      expect(insideAsUser).toBe(true);
      expect(statement).toBe(WARMUP_SQL);
      return Promise.resolve([['1']]);
    });

    const { app, invokeGet } = createMockApp();
    registerWarmup(app, asUser, { warehouse: 'wh-123' }, runSql);

    const res = await invokeGet('/api/cc/warmup');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(asUserSpy).toHaveBeenCalledTimes(1);
    expect(runSql).toHaveBeenCalledTimes(1);
    expect(runSql).toHaveBeenCalledWith('wh-123', 'SELECT 1');
  });

  it('never throws 500 on warehouse error and returns { ok: false } without leaking details', async () => {
    const asUser: WarmupAsUser = (_req, fn) => fn();
    const runSql = vi.fn(() => Promise.reject(new Error('warehouse stopped: secret internal stack')));

    const { app, invokeGet } = createMockApp();
    registerWarmup(app, asUser, { warehouse: 'wh-123' }, runSql);

    const res = await invokeGet('/api/cc/warmup');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: false });
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });

  it('returns { ok: false } without calling runSql when warehouse is unconfigured', async () => {
    const asUserSpy = vi.fn();
    const asUser: WarmupAsUser = (req, fn) => {
      asUserSpy(req);
      return fn();
    };
    const runSql = vi.fn();

    const { app, invokeGet } = createMockApp();
    registerWarmup(app, asUser, { warehouse: '' }, runSql);

    const res = await invokeGet('/api/cc/warmup');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: false });
    expect(asUserSpy).toHaveBeenCalledTimes(1);
    expect(runSql).not.toHaveBeenCalled();
  });

  it('uses wait_timeout 5s (not 30s) when executing warm-up SQL', async () => {
    const apiCall = vi.fn().mockResolvedValue({
      statement_id: 'stmt-1',
      status: { state: 'SUCCEEDED' },
      result: { data_array: [['1']] },
    });

    await runWarmupSql('wh-123', WARMUP_SQL, apiCall);

    expect(WARMUP_WAIT_TIMEOUT).toBe('5s');
    expect(apiCall).toHaveBeenCalledTimes(1);
    expect(apiCall).toHaveBeenCalledWith('POST', '/api/2.0/sql/statements', undefined, {
      warehouse_id: 'wh-123',
      statement: 'SELECT 1',
      parameters: [],
      wait_timeout: '5s',
    });
  });

  it.each(['PENDING', 'RUNNING'] as const)(
    'returns immediately with zero follow-up GET poll requests when initial POST returns %s',
    async (state) => {
      const apiCall = vi.fn().mockResolvedValue({
        statement_id: 'stmt-pending-1',
        status: { state },
      });

      const result = await runWarmupSql('wh-123', WARMUP_SQL, apiCall);

      expect(result).toEqual([]);
      expect(apiCall).toHaveBeenCalledTimes(1);
      expect(apiCall).toHaveBeenCalledWith('POST', '/api/2.0/sql/statements', undefined, {
        warehouse_id: 'wh-123',
        statement: 'SELECT 1',
        parameters: [],
        wait_timeout: '5s',
      });
    }
  );
});
