import { analytics, createApp, getExecutionContext, server } from '@databricks/appkit';
import type { Request, Response } from 'express';
import {
  ANALYTICS_PLUGIN_CONFIG,
  KIT_BUNDLES,
  decodeExport,
  errorMessage,
  kitEnv,
  kitServiceNames,
  servicePrincipalNames,
  summarizeBundle,
  summarizeService,
  trimConfig,
  type BundleView,
} from './kit';
import type { ServicesResponse } from '../shared/cc-types';
import { registerChanges } from './changes';
import { registerWorkspaceStatus } from './install-record';
import { registerBenchmarks } from './benchmarks';
import { registerDraftRoutes } from './draft';
import { registerViewerReadiness } from './viewer-readiness';
import { registerWarmup } from './warmup';
import { DraftConfirmStore } from './assistant/draft-confirm';
import { registerAssistantRoutes } from './assistant/routes';
import { registerGettingStarted } from './getting-started';
import { registerActionRoutes } from './actions/routes';
import { registerPartsRoutes } from './parts';
import { extractBundleExperimentIds, registerIntegrityReviewQueueRoute } from './integrity-review-queue';
import { registerReviewRoutes } from './review';
import { createSpVolumeMetaFileReader } from './review/adapter';
import { computeClientBuildId, registerBuildGuard } from './build-guard';
import { registerPrStagingRoutes } from './pr-staging';
import { StagedSkillStore, registerSkillStagingRoutes } from './skills-staging';
import { registerStudyRoutes } from './studies';
import { registerStudioLaunchHistory } from './studio-launch-history';
import { registerStudioOperations } from './studio-operations';
import { studioPreparation } from './studio-preparation';
import { registerStudioSuites } from './studio-suites';
import { registerTerminal } from './terminal';
import { MAX_TASK_JSON_BODY, StagedTaskStore, registerTaskStagingRoutes } from './tasks-staging';

const env = kitEnv();
const clientBuildId = computeClientBuildId();

// Read-only: every route is a GET against a Databricks GET endpoint. The execution context's client is the signed-in admin's inside
// appkit.asUser(req).run(), and the app's service principal outside it. (The root export getWorkspaceClient is Lakebase's, AppKit 0.84.0.)
async function get(path: string, query?: Record<string, string>): Promise<unknown> {
  return getExecutionContext().client.apiClient.request({
    path,
    method: 'GET',
    headers: new Headers(),
    raw: false,
    query,
  });
}

async function bundleState(bundle: string): Promise<BundleView> {
  const dir = `${env.kitFolder}/.bundle/${bundle}/${env.target}/state`;
  const file = async (name: string) =>
    decodeExport(await get('/api/2.0/workspace/export', { path: `${dir}/${name}`, format: 'SOURCE' }));
  try {
    const [deployment, metadata] = await Promise.all([file('deployment.json'), file('metadata.json')]);
    const resources = await file('resources.json').catch(() => null);
    return summarizeBundle(bundle, deployment, metadata, resources);
  } catch (e) {
    const message = errorMessage(e);
    const missing = /does not exist|RESOURCE_DOES_NOT_EXIST|not found/i.test(message);
    return {
      bundle,
      deployed: false,
      error: missing ? null : message,
      seq: null,
      timestamp: null,
      cliVersion: null,
      commit: null,
      branch: null,
      originUrl: null,
      ids: {},
    };
  }
}

async function kitServices(): Promise<ServicesResponse> {
  const list = await get('/api/2.1/unity-catalog/model-services', { max_results: '1000' });
  const names = kitServiceNames(list, env.catalog);
  const services = await Promise.all(
    names.map(async (name) => {
      try {
        const [service, permissions] = await Promise.all([
          get(`/api/2.1/unity-catalog/model-services/${name}`),
          get(`/api/2.1/unity-catalog/effective-permissions/model_service/${name}`),
        ]);
        return summarizeService(name, service, permissions);
      } catch (e) {
        return { ...summarizeService(name, null, null), error: errorMessage(e) };
      }
    })
  );
  const scim = await get('/api/2.0/preview/scim/v2/ServicePrincipals', {
    filter: 'displayName sw "cap-"',
    attributes: 'displayName,applicationId',
    count: '100',
  }).catch(() => null);
  return { services, principals: servicePrincipalNames(scim) };
}

createApp({
  plugins: [server({ bodyLimit: MAX_TASK_JSON_BODY }), analytics(ANALYTICS_PLUGIN_CONFIG)],
  disableInternalTelemetry: true,
  onPluginsReady(appkit) {
    const asUser = <T>(req: Request, fn: () => Promise<T>) => appkit.asUser(req).run(() => fn());
    const send = async (res: Response, fn: () => Promise<unknown>) => {
      try {
        res.json(await fn());
      } catch (e) {
        res.status(502).json({ error: errorMessage(e) });
      }
    };

    appkit.server.extend((app) => {
      registerBuildGuard(app, clientBuildId);
      app.get('/api/cc/context', (req, res) => {
        res.json({
          ...env,
          user: req.header('x-forwarded-email') ?? null,
          studioConversation: process.env.CAP_STUDIO_CONVERSATION !== 'false',
        });
      });
      app.get('/api/cc/config', (req, res) =>
        send(res, () => asUser(req, async () => trimConfig(await get('/api/ai-gateway/v2/coding-agent-configs'))))
      );
      app.get('/api/cc/bundles', (req, res) =>
        send(res, () => asUser(req, () => Promise.all(KIT_BUNDLES.map(bundleState))))
      );
      registerIntegrityReviewQueueRoute(app, {
        asUser,
        get,
        resolveAllowedExperimentIds: async () => extractBundleExperimentIds(await bundleState('cap-evals')),
      });
      // As the app's service principal: an app's user token can't reach the Unity Catalog APIs (no such app scope). The SP's
      // read-only grants come from infra/terraform/workspace (admin_app_name); only admins can open the app (CAN_USE).
      app.get('/api/cc/model-services', (_req, res) => send(res, kitServices));
      const warehouse = process.env.DATABRICKS_WAREHOUSE_ID ?? '';
      registerTerminal(app, asUser, {
        workspaceId: env.workspaceId,
        warehouse,
        buildId: clientBuildId,
        conversation: process.env.CAP_STUDIO_CONVERSATION !== 'false',
      });
      const draftConfirmStore = new DraftConfirmStore();
      const stagedSkillStore = new StagedSkillStore();
      const stagedTaskStore = new StagedTaskStore();
      registerChanges(app, asUser, { ...env, warehouse }); // M7: plan, approve, apply
      registerWorkspaceStatus(app, asUser, { ...env, warehouse }, { spApiCall: (_m, path, query) => get(path, query) }); // Clean Room 4a: workspace-mode deploy visibility
      const proofServices = registerBenchmarks(app, asUser, { ...env, warehouse }, { stagedTaskStore });
      registerSkillStagingRoutes(app, asUser, { ...env, warehouse }, { stagedSkillStore }); // Family C: OBO skill overlay staging
      registerTaskStagingRoutes(app, asUser, { ...env, warehouse }, { stagedTaskStore }); // Governed bring-your-own-benchmark task staging + suites list
      registerDraftRoutes(
        app,
        asUser,
        { ...env, warehouse },
        { draftConfirmStore, stagedSkillStore, stagedTaskStore, spApiCall: (_m, path, query) => get(path, query) }
      ); // Option A + L1c: cap-draft-change
      registerViewerReadiness(app, asUser, { ...env, warehouse }, { spApiCall: (_m, path, query) => get(path, query) }); // Ext 3: read-only viewer readiness check
      const { draftStudioTask } = registerAssistantRoutes(
        app,
        asUser,
        { ...env, warehouse },
        {
          draftConfirmStore,
          stagedSkillStore,
          spGet: get,
          verificationContext: (req, id, revision) => operations.verificationContext(req, id, revision),
        }
      );
      const operations = registerStudioOperations(
        app,
        asUser,
        { ...env, warehouse },
        studioPreparation(asUser, env, { draftStudioTask, ...proofServices })
      );
      registerStudioLaunchHistory(app, asUser, { ...env, warehouse });
      registerStudioSuites(app, asUser, { ...env, warehouse });
      registerGettingStarted(app, asUser, { ...env, warehouse }); // M2: First-Time Experience checklist
      registerWarmup(app, asUser, { warehouse }); // II-3: lightweight SELECT 1 warehouse warm-up on app open
      registerActionRoutes(
        app,
        asUser,
        { ...env, warehouse },
        {
          // Uncached OBO `analytics.exports().query` used strictly by `gate-results-fresh.ts` for Re-judge freshness
          // (keeps global 300 s cache TTL in ANALYTICS_PLUGIN_CONFIG for all other 44 queries).
          uncachedGateResultsQuery: (req, statement, params) =>
            appkit.asUser(req).analytics.query(statement, params, { format: 'JSON_ARRAY', disposition: 'INLINE' }),
        }
      ); // Release L + next7: Closed App Actions Broker & Re-judge freshness
      registerPartsRoutes(app, asUser, { ...env, warehouse }, { spApiCall: (_m, path, query) => get(path, query) }); // Item 9: Parts & access
      const spReadMetaFile = createSpVolumeMetaFileReader({ workspaceUrl: env.workspaceUrl, orgId: env.workspaceId });
      registerReviewRoutes(app, asUser, { ...env, warehouse }, { spReadMetaFile }); // Release Y + S1-1: Blind human review flow (/review, OBO SQL + SP Files API item-meta only)
      registerPrStagingRoutes(app, asUser, { ...env, warehouse }); // Value Study Studio (Phase 2, P2-1: OBO PR bundle staging & Git Folder extractor)
      registerStudyRoutes(
        app,
        asUser,
        { ...env, warehouse },
        {
          registryApiCall: (_method, path, query) => get(path, query),
        }
      );
    });
  },
}).catch(console.error);
