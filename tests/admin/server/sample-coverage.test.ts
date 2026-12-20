import { describe, expect, it } from 'vitest';
import { sampleCoverage } from '@app/server/sample-coverage';
import { registerTaskStagingRoutes } from '@app/server/tasks-staging';
import type { Application, Request, Response } from 'express';
import type { BenchmarkSuitesResponse } from '@app/shared/benchmark-types';
const manifest =
  'suite_role: value\nsample_manifest:\n  seed: "draw1"\n  adopted_session_ids:\n    - chosen\n    - missing\n';
describe('Installed value manifest membership', () => {
  it('queries and returns aggregate coverage only when the caller explicitly asks', async () => {
    const routes = new Map<string, (req: Request, res: Response) => Promise<void>>();
    const app = {} as Application;
    Object.defineProperty(app, 'get', {
      value: (path: string, fn: (req: Request, res: Response) => Promise<void>) => routes.set(path, fn),
    });
    Object.defineProperty(app, 'post', { value: () => {} });
    let counts = 0;
    registerTaskStagingRoutes(
      app,
      async (_req, fn) => fn(),
      {
        warehouse: 'wh',
        catalog: 'test_cat',
        target: 'prod',
        kitFolder: '/Workspace/kit',
        workspaceUrl: 'https://example.com',
        probeAppId: 'probe',
      },
      {
        oboApiCall: () =>
          Promise.resolve({
            content: Buffer.from(
              JSON.stringify({ release: '1'.repeat(64), inputs_digest: '2'.repeat(64), status: 'installed' })
            ).toString('base64'),
          }),
        oboRunSql: (sql, p) => {
          if (sql.includes('/INPUTS'))
            return Promise.resolve([[`100644 ${'b'.repeat(64)} evals/harbor/envs/prod/suites/example.yaml`]]);
          if (sql.includes('/example.yaml')) return Promise.resolve([['tasks:\n  - path: tasks/custom/example\n']]);
          if (sql.includes('example.profile.yaml')) return Promise.resolve([[manifest]]);
          if (p?.adopted) {
            counts++;
            return Promise.resolve([['3', '1']]);
          }
          return Promise.resolve([]);
        },
      }
    );
    async function load(query: Record<string, string>) {
      let response: BenchmarkSuitesResponse | undefined;
      const res: Partial<Response> = {};
      res.json = (data: BenchmarkSuitesResponse) => {
        response = data;
        return res as Response;
      };
      await routes.get('/api/cc/benchmarks/suites')!({ query } as Request, res as Response);
      return response?.suites.find((s) => s.suiteName === 'example');
    }
    const normal = await load({});
    expect(normal?.tasks).toEqual(['tasks/custom/example']);
    expect(normal?.profile?.suite_role).toBe('value');
    expect(normal).not.toHaveProperty('sampleCoverage');
    expect(counts).toBe(0);
    expect((await load({ sampleCoverage: '1' }))?.sampleCoverage).toEqual({
      sampled: 3,
      matched: 1,
      unmatched: 2,
      adopted: 2,
    });
    expect(counts).toBe(1);
  });
  it('counts the intersection without narrowing the ordinary sample or returning IDs', async () => {
    const result = await sampleCoverage(manifest, 'test_cat', (statement, p) => {
      expect(statement).toContain("array_contains(r.reasons,'sampled')");
      expect(statement).toContain('count_if(array_contains');
      expect(statement).not.toContain('chosen');
      expect(p?.reviews).toBe('test_cat.cap_evals.session_review');
      const ids = JSON.parse(p!.adopted) as string[];
      const sample = ['other', 'chosen', 'unmatched'];
      return Promise.resolve([[String(sample.length), String(sample.filter((id) => ids.includes(id)).length)]]);
    });
    expect(result).toEqual({ sampled: 3, matched: 1, unmatched: 2, adopted: 2 });
  });
  it('refuses substituted draws, duplicate IDs, unreadable tables and impossible counts', async () => {
    for (const text of [
      manifest.replace('adopted_session_ids', 'drawn_session_ids'),
      manifest.replace('missing', 'chosen'),
      manifest.replace('value', 'diagnostic'),
    ]) {
      expect(await sampleCoverage(text, 'cat', () => Promise.resolve([['3', '1']]))).toBeNull();
    }
    expect(await sampleCoverage(manifest, 'cat', () => Promise.reject(new Error('unavailable')))).toBeNull();
    expect(await sampleCoverage(manifest, 'cat', () => Promise.resolve([['1', '2']]))).toBeNull();
  });
});
