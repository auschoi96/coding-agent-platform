// Express routes for the closed App Actions Broker (Release L).
//
// Endpoints:
// - GET  /api/cc/actions/status              (OBO-authenticated status + 24h spend + guardrails)
// - POST /api/cc/actions/prepare             (CSRF X-CAP-Request: 1, OBO-authenticated, returns HMAC confirm token + card)
// - POST /api/cc/actions/confirm             (CSRF X-CAP-Request: 1, OBO-authenticated, audit-before-launch, SP jobs/run-now)
// - POST /api/cc/actions/rejudge             (CSRF X-CAP-Request: 1, OBO-authenticated, SP jobs/runs/repair on gate task only)
// - GET  /api/cc/actions/rejudge/:runId/status (OBO-authenticated status poll for a gate repair)
// - GET  /api/cc/actions/gate-results/fresh  (OBO-authenticated uncached gate_results read via analytics.exports().query)

import type { Application, Request, Response } from 'express';
import {
  classifyDatabricksError,
  databricksRequest,
  nextActionForPermission,
  runSqlStatement,
  type ApiCall,
  type AsUser,
  type SqlRunner,
} from '../install-record';
import { appActionsEnv, errorMessage, type AppActionsEnv, type KitEnv } from '../kit';
import { WatchTokenStore } from '../watch-token';
import { makeDefaultTaskVolumePutter } from '../tasks-staging';
import { readVolumeStreamBounded } from '../volume-stream';
import { readerSource } from '../studio-readers';
import { assertStudioSuiteReady } from '../studio-suites';
import { ActionRefused, createActionBroker, type SubagentsDirEntry, type StudyEvidence } from './broker';
import { readStudioLaunchHistory } from '../studio-launch-history';
import { verifyInstalledLookups } from '../assistant/studio-discovery';
import { ActionConfirmStore } from './confirm';
import { createGateResultsFreshHandler, RateLimitRefused, type UncachedGateResultsQuery } from './gate-results-fresh';
import { createRejudgeHandler } from './rejudge';

export const ACTIONS_CSRF_HEADER = 'x-cap-request';

export interface ActionRoutesDeps {
  studyEvidence?: StudyEvidence;
  readReaderFile?: import('../studio-readers').ReadReaderFile;
  readerModelEnabled?: import('../studio-readers').ReaderSource['enabled'];
  assertSuiteReady?: typeof assertStudioSuiteReady;
  putStudioClaim?: ReturnType<typeof makeDefaultTaskVolumePutter>;
  confirmStore?: ActionConfirmStore;
  watchTokens?: WatchTokenStore;
  spApiCall?: ApiCall;
  oboApiCall?: ApiCall;
  oboRunSql?: SqlRunner;
  actionsEnv?: () => AppActionsEnv;
  now?: () => number;
  repoRoot?: string | null;
  readSuiteBytes?: (repoRelPath: string) => Promise<Uint8Array | string | null> | Uint8Array | string | null;
  listSubagentsDir?: (dirPath: string) => Promise<SubagentsDirEntry[]>;
  uncachedGateResultsQuery?: UncachedGateResultsQuery;
  readGateResultsSql?: () => string;
  freshRateLimitMax?: number;
  freshRateLimitWindowMs?: number;
}

export function checkCsrfAndJson(req: Request): void {
  const header = req.header(ACTIONS_CSRF_HEADER);
  const isJson = Boolean(req.is('application/json'));
  if (header !== '1' || !isJson) {
    throw new ActionRefused(
      'Missing or invalid CSRF header (requires Content-Type: application/json and X-CAP-Request: 1)',
      400,
      'Retry this action directly from the Command Center UI.'
    );
  }
}

export function registerActionRoutes(
  app: Application,
  asUser: AsUser,
  env: KitEnv & { warehouse: string },
  deps: ActionRoutesDeps = {}
): void {
  const spApiCall: ApiCall = deps.spApiCall ?? databricksRequest;
  const rawOboApiCall: ApiCall = deps.oboApiCall ?? databricksRequest;
  const rawSqlRunner: SqlRunner =
    deps.oboRunSql ??
    ((statement, params = {}) => runSqlStatement(env.warehouse, statement, params, databricksRequest));
  const confirmStore = deps.confirmStore ?? new ActionConfirmStore({ now: deps.now });
  const watchTokens = deps.watchTokens ?? new WatchTokenStore({ now: deps.now });
  const actionsEnvFn = deps.actionsEnv ?? (() => appActionsEnv());

  const broker = createActionBroker({
    env,
    actionsEnv: actionsEnvFn,
    confirmStore,
    spApiCall,
    now: deps.now,
    repoRoot: deps.repoRoot,
    readSuiteBytes: deps.readSuiteBytes,
    listSubagentsDir: deps.listSubagentsDir,
  });

  const rejudge = createRejudgeHandler({
    env,
    actionsEnv: actionsEnvFn,
    spApiCall,
    watchTokens,
  });

  const gateResultsFresh = createGateResultsFreshHandler({
    env,
    uncachedGateResultsQuery:
      deps.uncachedGateResultsQuery ??
      (() =>
        Promise.reject(
          new ActionRefused(
            'Uncached gate_results query runner is not configured.',
            503,
            'Restart cap-admin or check server analytics plugin wiring.'
          )
        )),
    readGateResultsSql: deps.readGateResultsSql,
    now: deps.now,
    rateLimitMax: deps.freshRateLimitMax,
    rateLimitWindowMs: deps.freshRateLimitWindowMs,
  });

  const oboSqlFor =
    (req: Request): SqlRunner =>
    (statement, params = {}) =>
      asUser(req, () => rawSqlRunner(statement, params));

  const oboApiFor =
    (req: Request): ApiCall =>
    (method, path, query, payload) =>
      asUser(req, () => rawOboApiCall(method, path, query, payload));

  const readersFor = (req: Request) =>
    readerSource(
      env,
      oboApiFor(req),
      (path, limit) => asUser(req, () => (deps.readReaderFile ?? readVolumeStreamBounded)(path, limit)),
      deps.readerModelEnabled,
      spApiCall
    );
  const checkSuiteFor = (req: Request) => (checks: Parameters<typeof assertStudioSuiteReady>[0], digest: string) =>
    (deps.assertSuiteReady ?? assertStudioSuiteReady)(checks, digest, (path, limit) =>
      asUser(req, () => readVolumeStreamBounded(path, limit))
    );

  const evidenceFor = (req: Request): StudyEvidence =>
    deps.studyEvidence ?? {
      installed: (matrix, ontology, metrics, executables) =>
        verifyInstalledLookups(
          {
            ...env,
            apiCall: oboApiFor(req),
            readVolumeFileBytesObo: (path, limit) => asUser(req, () => readVolumeStreamBounded(path, limit)),
          },
          matrix,
          ontology,
          metrics,
          executables,
          true
        ),
      history: (id) => readStudioLaunchHistory(req, asUser, env, id, { spApiCall, oboRunSql: rawSqlRunner }),
    };

  const send = async (res: Response, statusOnOk: number, fn: () => Promise<unknown>): Promise<void> => {
    try {
      const body = await fn();
      res.status(statusOnOk).json(body);
    } catch (e) {
      if (e instanceof RateLimitRefused) {
        res.setHeader('Retry-After', String(e.retryAfterSec));
        res.status(e.status).json({
          error: errorMessage(e),
          nextAction: e.nextAction,
          retry_after_sec: e.retryAfterSec,
        });
        return;
      }
      if (e instanceof ActionRefused) {
        res.status(e.status).json({
          error: errorMessage(e),
          nextAction: e.nextAction,
          ...(e.code ? { code: e.code } : {}),
        });
        return;
      }
      if (classifyDatabricksError(e) === 'permission_denied') {
        res.status(403).json({
          error: errorMessage(e),
          nextAction: nextActionForPermission(e, { catalog: env.catalog, kitFolder: env.kitFolder }),
        });
        return;
      }
      res.status(502).json({
        error: errorMessage(e),
        nextAction: 'Retry in a few seconds; if this persists, verify the SQL warehouse and cap-evals bundle.',
      });
    }
  };

  app.get('/api/cc/actions/status', (req, res) => send(res, 200, () => broker.getStatus(oboSqlFor(req))));

  app.get('/api/cc/actions/subagents-dirs', (req, res) =>
    send(res, 200, () => broker.listGovernedSubagentsDirs(oboSqlFor(req), oboApiFor(req)))
  );

  app.get('/api/cc/actions/byo-overlays', (req, res) =>
    send(res, 200, () => broker.listGovernedByoOverlays(oboSqlFor(req), oboApiFor(req)))
  );

  app.post('/api/cc/actions/prepare', (req, res) =>
    send(res, 200, async () => {
      checkCsrfAndJson(req);
      return broker.prepareLaunchEval(
        oboSqlFor(req),
        req.body,
        oboApiFor(req),
        checkSuiteFor(req),
        readersFor(req),
        evidenceFor(req)
      );
    })
  );

  app.post('/api/cc/actions/confirm', (req, res) =>
    send(res, 200, async () => {
      checkCsrfAndJson(req);
      return broker.confirmLaunchEval(
        oboSqlFor(req),
        req.body,
        oboApiFor(req),
        (path, bytes) =>
          asUser(req, () => {
            const put = deps.putStudioClaim ?? makeDefaultTaskVolumePutter(env.workspaceUrl, env.catalog);
            return put(path, bytes, { overwrite: false });
          }),
        checkSuiteFor(req),
        readersFor(req),
        evidenceFor(req)
      );
    })
  );

  app.post('/api/cc/actions/rejudge', (req, res) =>
    send(res, 200, async () => {
      checkCsrfAndJson(req);
      return rejudge.rejudgeRun(oboSqlFor(req), req.body);
    })
  );

  app.get('/api/cc/actions/rejudge/:runId/status', (req, res) => {
    if (typeof res.setHeader === 'function') res.setHeader('Cache-Control', 'no-store');
    return send(res, 200, () => {
      const rawRepairId = typeof req.query.repair_id === 'string' ? req.query.repair_id : null;
      return rejudge.getRejudgeStatus(oboSqlFor(req), String(req.params.runId ?? ''), rawRepairId, req);
    });
  });

  app.get('/api/cc/actions/gate-results/fresh', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return send(res, 200, () => gateResultsFresh.fetchFreshGateResults(req, oboSqlFor(req), req.query.run_id));
  });
}
