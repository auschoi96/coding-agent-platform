import { compileStudyDesign } from '@app/server/assistant/study-design';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Application, Request, Response } from 'express';
import { expect, vi } from 'vitest';
import {
  registerStudioOperations,
  type StudioOperationsDeps,
  type StudioOperationContext,
} from '@app/server/studio-operations';
import { computeValueCardDigest } from '@app/server/studies';
import type { StudioOperationResponse } from '@app/shared/studio-operations';

export const user = 'owner@example.invalid';
export const env = {
  catalog: 'test_cat',
  workspaceUrl: 'https://example.invalid',
  target: 'prod',
  workspaceId: '123',
  kitFolder: '',
  probeAppId: '',
  warehouse: 'sql',
};
export const id = 'example-study';
export const secret = 'untrusted upstream message';
export const prepare = { revision: 4, command: { kind: 'prepare' } };
export const ref = (taskSlug: string) => ({
  taskSlug,
  taskChecksum: 'a'.repeat(64),
  stagingId: 'stg-' + (taskSlug === 'one' ? 'a' : 'b').repeat(24),
});
export const proofId = 'proof-' + '1'.repeat(20) + '-' + '2'.repeat(32);
const path = '/api/cc/studies/:id/';
type Handler = (req: Request, res: Response) => Promise<void>;
type Options = {
  id?: string;
  op?: string;
  taskSlug?: string;
  after?: string;
  csrf?: string;
  disconnected?: boolean;
  background?: boolean;
};
export function latch() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

export async function finish({ emit, command }: StudioOperationContext) {
  if (command.kind === 'prepare') {
    for (const taskSlug of command.taskSlugs ?? []) {
      await emit({ phase: 'preparing', taskSlug });
      await emit({ phase: 'ready', ...ref(taskSlug) });
    }
    return { status: 'ready' } as const;
  }
  for (const task of command.tasks) {
    await emit({ phase: 'proving', taskSlug: task.taskSlug });
    await emit({ phase: 'submitted', ...task, run: task.taskSlug === 'one' ? 101 : 102, proofId });
  }
  return { status: 'submitted' } as const;
}

export function fixture() {
  const context = new AsyncLocalStorage<boolean>();
  const state = {
    now: Date.parse('2026-12-16T12:00:00Z'),
    user,
    allowed: true,
    revision: 4,
    ambiguous: false,
    slugs: ['one', 'two'],
    goal: 'Calculate the account total.',
    lose: 0,
    badDigest: false,
  };
  const files = new Map<string, Buffer>();
  const directories = new Set<string>();
  const calls: string[] = [];
  const access = () => {
    if (!context.getStore()) throw new Error('missing OBO');
  };
  const execute = vi.fn<StudioOperationsDeps['execute']>(finish);
  const inspect = vi.fn<NonNullable<StudioOperationsDeps['review']>>(({ study, reference }) =>
    Promise.resolve({
      studyId: study.study_id,
      expectedRevision: study.revision_num,
      taskSlug: reference.taskSlug,
      files: [{ path: 'instruction.md', content: 'Review only' }],
    })
  );
  const findStudioProof = vi.fn<NonNullable<StudioOperationsDeps['findStudioProof']>>().mockResolvedValue(null);
  const deps: StudioOperationsDeps = {
    findStudioProof,
    now: () => state.now,
    execute: (arg) => {
      if (context.getStore()) throw new Error('execute must control its own OBO context');
      calls.push(arg.operationId);
      return execute(arg);
    },
    review: inspect,
    oboRunSql: (statement) => {
      access();
      if (statement === 'SELECT current_user()') return Promise.resolve([[state.user]]);
      if (statement.includes('is_account_group_member')) return Promise.resolve([[String(state.allowed)]]);
      const {
        value_card: card,
        metrics,
        claims_matrix,
        environment,
      } = compileStudyDesign(
        {
          mode: 'current',
          harness: 'codex',
          evidence: secret,
          checks: [
            {
              name: 'passes',
              description: 'The total includes refunds.',
              required: true,
              verify: 'Sum the signed amounts.',
              fail: 'A refund increases the total.',
            },
          ],
          tasks: state.slugs.map((slug) => ({
            slug,
            work: 'report',
            goal: state.goal,
            checks: ['passes'],
          })),
        },
        { example_ids: [], subject_ref: 'Summarize the synthetic transactions.' }
      );
      const row = [
        id,
        String(state.revision),
        'card_locked',
        '5',
        user,
        '',
        '{}',
        '',
        JSON.stringify(card),
        state.badDigest ? '' : computeValueCardDigest(card),
        '',
        '',
        JSON.stringify(metrics),
        JSON.stringify(claims_matrix),
        JSON.stringify(environment),
        '',
        '',
        '',
        '',
        '',
      ];
      return Promise.resolve(state.ambiguous ? [row, row] : [row]);
    },
    taskVolumeReader: {
      listDir: (root) => {
        access();
        return Promise.resolve(
          [...files.keys()]
            .filter((k) => k.startsWith(root + '/'))
            .map((path) => ({ name: path.slice(root.length + 1), isDirectory: false, path }))
            .reverse()
        );
      },
      getFile: (path) => {
        access();
        return Promise.resolve(files.get(path) ?? null);
      },
    },
    createDirectory: (root) => {
      access();
      directories.add(root);
      return Promise.resolve();
    },
    putVolumeFile: (path, bytes, opts) => {
      access();
      if (!directories.has(path.slice(0, path.lastIndexOf('/')))) throw new Error('missing parent');
      if (opts?.overwrite !== false || files.has(path)) throw new Error('not atomic');
      files.set(path, bytes);
      if (state.lose === files.size) throw new Error(secret);
      return Promise.resolve();
    },
  };
  function register(workspaceId = env.workspaceId) {
    const routes = new Map<string, Handler>();
    const app: Partial<Application> = {};
    for (const method of ['post', 'get'])
      Object.defineProperty(app, method, { value: (url: string, handler: Handler) => routes.set(url, handler) });
    registerStudioOperations(
      app as Application,
      async (_req, fn) => context.run(true, fn),
      { ...env, workspaceId },
      deps
    );
    return async function dispatch<T = StudioOperationResponse>(url: string, body?: unknown, options: Options = {}) {
      const req: Partial<Request> = {
        body,
        params: { id: options.id ?? id, op: options.op ?? '', taskSlug: options.taskSlug ?? '' },
        query: { after: options.after },
        header: ((name: string) =>
          name.toLowerCase() === 'prefer' && options.background
            ? 'respond-async'
            : name.toLowerCase() === 'x-cap-request'
              ? (options.csrf ?? '1')
              : undefined) as Request['header'],
        is: ((type: string) => (type === 'application/json' ? type : false)) as Request['is'],
      };
      let code = 200;
      let result!: T;
      const res: Partial<Response> = { destroyed: options.disconnected ?? false };
      res.status = (n) => {
        code = n;
        return res as Response;
      };
      res.json = (value: T) => {
        result = value;
        return res as Response;
      };
      res.setHeader = (_name, value) => {
        expect(value).toContain('no-store');
        return res as Response;
      };
      await routes.get(path + url)!(req as Request, res as Response);
      return { code, body: result };
    };
  }
  return {
    register,
    state,
    files,
    calls,
    execute,
    inspect,
    directories,
    findStudioProof,
    dispatch: register(),
    context,
    access,
  };
}
