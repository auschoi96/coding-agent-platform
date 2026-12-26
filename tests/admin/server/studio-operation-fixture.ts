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
import { digest, StudioJournal } from '@app/server/studio-journal';
import type {
  StudioExperienceResponse,
  StudioOperation,
  StudioOperationCommand,
  StudioOperationEventsResponse,
  StudioOperationProgress,
  StudioOperationResponse,
  StudioPreparationBatch,
} from '@app/shared/studio-operations';
import type { StudySpecRevision } from '@app/shared/study-types';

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
export const background = { checkpoint: true, background: true };
export function prepareBatch(
  study: StudySpecRevision,
  taskSlugs: string[],
  now: number,
  resume?: StudioOperation,
  changes?: Partial<StudioPreparationBatch>
) {
  const batch: StudioPreparationBatch = {
    criteriaDigest: study.value_card_digest!,
    maxDrafts: taskSlugs.length,
    maxRepairs: 0,
    expiresAt: new Date(now + 30 * 60_000).toISOString(),
    acceptUnknownCost: true,
    continueAfterDisconnect: true,
    ...(resume && { resumeVersion: resume.version }),
    ...changes,
  };
  return {
    revision: study.revision_num,
    checkpoint: 1 as const,
    command: { kind: 'prepare' as const, taskSlugs, batch },
    ...(resume && { resumeFrom: resume.operationId }),
  };
}
export function resumePreparation(operation: StudioOperation, taskSlugs = operation.remainingTaskSlugs) {
  if (!taskSlugs?.length) throw new Error('Expected an explicit preparation selection.');
  return { revision: operation.revision, command: { kind: 'prepare', taskSlugs }, resumeFrom: operation.operationId };
}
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
  stagingId?: string;
  after?: string;
  csrf?: string;
  disconnected?: boolean;
  background?: boolean;
  checkpoint?: boolean;
  forwardedUser?: string;
  delegated?: boolean;
};
export function latch() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

export async function finish({ emit, command, checkpoint }: StudioOperationContext) {
  if (command.kind === 'prepare') {
    for (const taskSlug of command.taskSlugs ?? []) {
      await emit({ phase: 'preparing', taskSlug });
      if (checkpoint) await emit({ phase: 'staging', ...ref(taskSlug) });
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

export function fixture(defaultCheckpoint = false) {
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
    byo: false,
    unresolvedRule: false,
    suite: 'envs/prod/suites/' + id + '.yaml',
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
    installedSuites: ({ studioInventory }) => {
      access();
      return Promise.resolve({
        studioInventory,
        activeEvalSuite: 'suites/calibrated.yaml',
        installInputsDigest: 'c'.repeat(64),
        installRelease: 'd'.repeat(64),
        suites: [],
        customTasks: [],
        problem: null,
        proofQueryError: null,
      });
    },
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
          attempts: 5,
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
      if (state.unresolvedRule) {
        delete claims_matrix.rows[0].required_metrics;
        claims_matrix.rows[0].gating_reward_rule = 'all required checks pass';
      }
      const row = [
        id,
        String(state.revision),
        'card_locked',
        '5',
        user,
        '',
        state.byo ? '{"subject_kind":"byo_agent_runtime"}' : '{}',
        '',
        JSON.stringify(card),
        state.badDigest ? '' : computeValueCardDigest(card),
        '',
        '',
        JSON.stringify(metrics),
        JSON.stringify({ ...claims_matrix, suite_name: state.suite || null }),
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
        const children = [...directories].filter(
          (p) => p.startsWith(root + '/') && !p.slice(root.length + 1).includes('/')
        );
        if (children.length)
          return Promise.resolve(
            children.map((p) => ({ name: p.slice(root.length + 1), path: p + '/', isDirectory: true }))
          );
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
      const headers: Record<string, string> = {
        'x-cap-request': options.csrf ?? '1',
        'x-forwarded-email': options.forwardedUser ?? user,
        ...(options.delegated !== false && { 'x-forwarded-access-token': 'synthetic-obo-header' }),
      };
      if (options.background) headers.prefer = 'respond-async';
      if (body !== undefined && (options.checkpoint ?? defaultCheckpoint)) headers['x-cap-checkpoint'] = '1';
      const req: Partial<Request> = {
        body,
        params: {
          id: options.id ?? id,
          op: options.op ?? '',
          taskSlug: options.taskSlug ?? '',
          stagingId: options.stagingId ?? '',
        },
        query: { after: options.after },
        header: ((name: string) => headers[name.toLowerCase()]) as Request['header'],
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
  const dispatch = register();
  async function runBatch(request: ReturnType<typeof prepareBatch>) {
    const accepted = await register()('operations', request, background);
    expect(accepted.code).toBe(202);
    const op = accepted.body.operation.operationId;
    return vi.waitFor(
      async () => {
        const page = await register()<StudioOperationEventsResponse>('operations/:op/events', undefined, { op });
        expect(page.code).toBe(200);
        expect(page.body.operation.status).not.toBe('running');
        return page.body.operation;
      },
      { interval: 10, timeout: 3000 }
    );
  }
  // Write pre-checkpoint history directly. New POSTs must always use the current protocol.
  async function seedOperation(
    progress: StudioOperationProgress[],
    outcome: 'ready' | 'failed' | 'reconcile' | 'expired',
    {
      resumeFrom,
      command = { kind: 'prepare', taskSlugs: [...state.slugs].sort() },
    }: { resumeFrom?: string; command?: StudioOperationCommand } = {}
  ) {
    // Read the same current study as subsequent requests, including a
    // case-specific metric catalog supplied by the test's SQL reader.
    const { study } = (await register()<StudioExperienceResponse>('experience')).body;
    const owner = digest([env.workspaceId, env.target, env.catalog, user]);
    const root = `/Volumes/${env.catalog}/cap_evals/upload_inbox/_studio_operations/${owner}/${digest(id)}/${study.revision_num}`;
    const journal = new StudioJournal(
      {
        ...deps.taskVolumeReader!,
        create: async (path, bytes) => {
          await deps.createDirectory!(root);
          await deps.putVolumeFile!(path, bytes, { overwrite: false });
        },
      },
      root,
      digest({ owner, study }),
      study,
      () => state.now
    );
    return context.run(true, async () => {
      await journal.load();
      expect(await journal.claim(command, resumeFrom, () => Promise.resolve())).toBe(true);
      const op = journal.key(command, resumeFrom);
      for (const change of progress) await journal.progress(op, change);
      if (outcome === 'expired') state.now += 16 * 60_000;
      else expect(await journal.append(op, { phase: outcome })).toBe(true);
      return journal.operation(op);
    });
  }
  return {
    register,
    runBatch,
    deps,
    seedOperation,
    state,
    files,
    calls,
    execute,
    inspect,
    directories,
    findStudioProof,
    dispatch,
    context,
    access,
  };
}
