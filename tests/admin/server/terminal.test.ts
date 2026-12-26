import type { Application, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { registerTerminal } from '@app/server/terminal';

async function probe(forwarded: string, actual: string | Error, conversation = true, workspaceId = '543') {
  let status = 200;
  let data: unknown;
  let handler!: (req: Request, res: Response) => Promise<unknown>;
  let delegated = false;
  const sql = vi.fn((statement: string) => {
    expect(delegated).toBe(true);
    expect(statement).toBe('SELECT current_user()');
    if (actual instanceof Error) return Promise.reject(actual);
    return Promise.resolve([[actual]]);
  });
  const app = {
    get: (path: string, fn: typeof handler) => {
      expect(path).toBe('/api/cc/cli/version');
      handler = fn;
    },
  } as Application;
  registerTerminal(
    app,
    async (_req, call) => {
      delegated = true;
      try {
        return await call();
      } finally {
        delegated = false;
      }
    },
    { workspaceId, buildId: 'new-build', warehouse: 'warehouse', conversation },
    sql
  );
  const setHeader = vi.fn();
  const response = Object.assign({} as Response, {
    setHeader,
    status(code: number) {
      status = code;
      return this;
    },
    json(body: unknown) {
      data = body;
    },
  });
  await handler(
    {
      header: (key: string) => (key === 'x-forwarded-email' ? forwarded : ''),
    } as Request,
    response
  );
  expect(setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
  return { status, data, sql };
}

describe('terminal protocol', () => {
  it('uses the delegated human and reports the deployed build without granting write access', async () => {
    const { status, data } = await probe('USER@EXAMPLE.ORG', 'user@example.org', false);
    expect(status).toBe(200);
    expect(data).toEqual({
      version: 1,
      user: 'user@example.org',
      workspaceId: '543',
      buildId: 'new-build',
      features: [
        'studies',
        'results',
        'operations',
        'launch',
        'reader_registration',
        'study_pilot',
        'protected_questions',
      ],
    });
  });

  it('never substitutes an app identity or exposes authentication errors', async () => {
    const absent = await probe('', 'other');
    expect(absent.status).toBe(401);
    expect(absent.sql).not.toHaveBeenCalled();
    expect((await probe('person', 'other')).status).toBe(403);
    const id = 'ceabcdde-1101-2222-3333-444455556666';
    expect((await probe(id, id)).status).toBe(403);
    expect((await probe('person', 'person', true, '')).status).toBe(503);
    const failure = await probe('person', new Error('never expose SQL details'));
    expect(failure.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(failure.data)).not.toContain('SQL details');
  });
});
