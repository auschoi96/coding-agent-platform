import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { ApiCall, AsUser, SqlRunner } from '@app/server/install-record';
import {
  ViewerReadinessError,
  checkViewerReadiness,
  homeFolderWarningText,
  isHomeFolderPath,
  isSharedFolderPath,
  registerViewerReadiness,
  validatePrincipal,
} from '@app/server/viewer-readiness';

const SAMPLE_KIT_YAML = [
  'catalog: "test_cat"',
  'workspace_host: "https://workspace.example.invalid"',
  'workspace_id: "7474655965767547"',
  'account_id: "0d26daa6-5e44-4c97-a497-ef015f91254a"',
  'warehouse_id: "wh-123"',
  'kit_folder: "/Workspace/Users/admin@example.com/cap-kit"',
  'ci_client_id: "ci-1"',
  'probe_client_id: "probe-1"',
  'eval_client_id: "eval-1"',
  'trial_client_id: "trial-1"',
  'bundles:',
  '  admin:',
  '    admin_user: "admin@example.com"',
  'terraform:',
  '  admin_app_name: "cap-admin"',
  '  eval_job_deployers: ["users/alice@example.com"]',
  '  obs_readers: ["alice@example.com", "groups/cap-viewers"]',
  '  eval_readers: ["alice@example.com"]',
  '  model_service_users: ["alice@example.com"]',
  '  trace_table: "test_cat.default.otel_spans"',
  '',
].join('\n');

function makeMocks(
  overrides: {
    principalInApp?: boolean;
    principalInWarehouse?: boolean;
    principalInFolder?: boolean;
    kitYaml?: string;
    appPermStatus?: number;
    warehousePermStatus?: number;
    folderPermStatus?: number;
    folderStatusErr?: number;
    oboInstallStatus?: number;
  } = {}
) {
  const apiCalls: Array<{ method: string; path: string; query?: Record<string, string> }> = [];
  const spCalls: Array<{ method: string; path: string; query?: Record<string, string> }> = [];

  const principalInApp = overrides.principalInApp ?? true;
  const principalInWarehouse = overrides.principalInWarehouse ?? true;
  const principalInFolder = overrides.principalInFolder ?? true;
  const kitYaml = overrides.kitYaml ?? SAMPLE_KIT_YAML;

  const makePermError = (status: number, msg: string) => {
    const err = new Error(msg) as Error & { statusCode?: number };
    err.statusCode = status;
    return err;
  };

  const apiCall: ApiCall = vi.fn<ApiCall>((method, path, query) => {
    if (method !== 'GET') {
      throw new Error(`FORBIDDEN NON-GET METHOD: ${method}`);
    }
    apiCalls.push({ method, path, query });

    if (path === '/api/2.0/workspace/export') {
      if (overrides.oboInstallStatus) {
        return Promise.reject(makePermError(overrides.oboInstallStatus, 'PERMISSION_DENIED: invalid OBO session'));
      }
      const payload = {
        release: 'a'.repeat(64),
        status: 'finished',
        inputs_digest: 'b'.repeat(64),
        applied_change: 'chg-001',
        applied_at: '2026-11-30T00:00:00Z',
      };
      return Promise.resolve({ content: Buffer.from(JSON.stringify(payload), 'utf8').toString('base64') });
    }

    if (path === '/api/2.0/permissions/apps/cap-admin') {
      if (overrides.appPermStatus) {
        return Promise.reject(makePermError(overrides.appPermStatus, 'PERMISSION_DENIED: missing scope'));
      }
      return Promise.resolve({
        access_control_list: principalInApp
          ? [{ user_name: 'alice@example.com', all_permissions: [{ permission_level: 'CAN_USE' }] }]
          : [{ user_name: 'other@example.com', all_permissions: [{ permission_level: 'CAN_USE' }] }],
      });
    }

    if (path === '/api/2.0/permissions/sql/warehouses/wh-123') {
      if (overrides.warehousePermStatus) {
        return Promise.reject(makePermError(overrides.warehousePermStatus, 'PERMISSION_DENIED: missing scope'));
      }
      return Promise.resolve({
        access_control_list: principalInWarehouse
          ? [{ user_name: 'alice@example.com', all_permissions: [{ permission_level: 'CAN_USE' }] }]
          : [],
      });
    }

    if (path === '/api/2.0/workspace/get-status') {
      if (overrides.folderStatusErr) {
        return Promise.reject(makePermError(overrides.folderStatusErr, 'PERMISSION_DENIED: workspace get-status'));
      }
      return Promise.resolve({ object_id: 987654, object_type: 'DIRECTORY' });
    }

    if (path === '/api/2.0/permissions/directories/987654') {
      if (overrides.folderPermStatus) {
        return Promise.reject(makePermError(overrides.folderPermStatus, 'PERMISSION_DENIED: missing scope'));
      }
      return Promise.resolve({
        access_control_list: principalInFolder
          ? [{ user_name: 'alice@example.com', all_permissions: [{ permission_level: 'CAN_READ' }] }]
          : [],
      });
    }

    return Promise.resolve({});
  });

  const spApiCall: ApiCall = vi.fn<ApiCall>((method, path, query) => {
    if (method !== 'GET') {
      throw new Error(`FORBIDDEN NON-GET SP METHOD: ${method}`);
    }
    spCalls.push({ method, path, query });
    return Promise.reject(makePermError(403, 'PERMISSION_DENIED: SP also lacks scope'));
  });

  const runSql: SqlRunner = vi.fn<SqlRunner>((statement) => {
    if (statement.includes('/config/prod/kit.yaml')) {
      return Promise.resolve([[kitYaml]]);
    }
    if (statement.includes('/config/prod/kill-switch.json')) {
      return Promise.resolve([['{"killed_model_services":[]}']]);
    }
    return Promise.resolve([]);
  });

  return { apiCall, spApiCall, runSql, apiCalls, spCalls };
}

function createRouteHarness(deps: Parameters<typeof registerViewerReadiness>[3] = {}) {
  let handler: ((req: Request, res: Response) => Promise<void>) | null = null;
  const app = {
    get(routePath: string, fn: (req: Request, res: Response) => Promise<void>) {
      if (routePath === '/api/cc/viewer-readiness') handler = fn;
    },
  } as never;
  const asUser: AsUser = (_req, fn) => fn();
  registerViewerReadiness(
    app,
    asUser,
    {
      catalog: 'test_cat',
      kitFolder: '/Workspace/Users/admin@example.com/cap-kit',
      target: 'prod',
      probeAppId: 'probe-1',
      workspaceUrl: 'https://workspace.example.invalid',
      warehouse: 'wh-123',
    },
    deps
  );
  return async (principalQuery?: string): Promise<{ status: number; body: Record<string, unknown> }> => {
    if (!handler) throw new Error('Route not registered');
    let statusCode = 200;
    let jsonBody: Record<string, unknown> = {};
    const req = { query: principalQuery !== undefined ? { principal: principalQuery } : {} } as never;
    const res = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(payload: Record<string, unknown>) {
        jsonBody = payload;
        return this;
      },
    } as never;
    await handler(req, res);
    return { status: statusCode, body: jsonBody };
  };
}

describe('viewer-readiness (Ext 3 read-only checker)', () => {
  it('returns ready: true when all 4 checks are granted and kit_folder is a dedicated subfolder', async () => {
    const { apiCall, spApiCall, runSql, apiCalls } = makeMocks();
    const res = await checkViewerReadiness({
      principal: 'alice@example.com',
      catalog: 'test_cat',
      kitFolder: '/Workspace/Users/admin@example.com/cap-kit',
      target: 'prod',
      warehouse: 'wh-123',
      apiCall,
      spApiCall,
      runSql,
    });

    expect(res.principal).toBe('alice@example.com');
    expect(res.ready).toBe(true);
    expect(res.homeFolderWarning).toBe(false);
    expect(res.homeFolderWarningMessage).toBeNull();
    expect(res.checks.map((c) => [c.id, c.status])).toEqual([
      ['app_permission', 'granted'],
      ['warehouse_permission', 'granted'],
      ['kit_folder_permission', 'granted'],
      ['obs_readers', 'granted'],
    ]);
    expect(apiCalls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('returns ready: false with exact remediation for each missing grant individually', async () => {
    // Missing app permission
    {
      const { apiCall, runSql } = makeMocks({ principalInApp: false });
      const res = await checkViewerReadiness({
        principal: 'alice@example.com',
        catalog: 'test_cat',
        kitFolder: '/Workspace/Users/admin@example.com/cap-kit',
        target: 'prod',
        warehouse: 'wh-123',
        apiCall,
        runSql,
      });
      expect(res.ready).toBe(false);
      const app = res.checks.find((c) => c.id === 'app_permission');
      expect(app?.status).toBe('missing');
      expect(app?.exactRemediation).toContain('bundles/admin/resources/app.yml');
      expect(app?.exactRemediation).toContain('databricks apps get-permissions cap-admin');
    }

    // Missing warehouse permission
    {
      const { apiCall, runSql } = makeMocks({ principalInWarehouse: false });
      const res = await checkViewerReadiness({
        principal: 'alice@example.com',
        catalog: 'test_cat',
        kitFolder: '/Workspace/Users/admin@example.com/cap-kit',
        target: 'prod',
        warehouse: 'wh-123',
        apiCall,
        runSql,
      });
      expect(res.ready).toBe(false);
      const wh = res.checks.find((c) => c.id === 'warehouse_permission');
      expect(wh?.status).toBe('missing');
      expect(wh?.exactRemediation).toContain('bundles/core/resources/sql_warehouses.yml');
      expect(wh?.exactRemediation).toContain('overwritten at the next bundles/core deploy');
    }

    // Missing kit_folder permission
    {
      const { apiCall, runSql } = makeMocks({ principalInFolder: false });
      const res = await checkViewerReadiness({
        principal: 'alice@example.com',
        catalog: 'test_cat',
        kitFolder: '/Workspace/Users/admin@example.com/cap-kit',
        target: 'prod',
        warehouse: 'wh-123',
        apiCall,
        runSql,
      });
      expect(res.ready).toBe(false);
      const folder = res.checks.find((c) => c.id === 'kit_folder_permission');
      expect(folder?.status).toBe('missing');
      expect(folder?.exactRemediation).toContain('CAN_READ');
    }

    // Missing obs_readers
    {
      const kitNoAlice = SAMPLE_KIT_YAML.replace('"alice@example.com", ', '');
      const { apiCall, runSql } = makeMocks({ kitYaml: kitNoAlice });
      const res = await checkViewerReadiness({
        principal: 'alice@example.com',
        catalog: 'test_cat',
        kitFolder: '/Workspace/Users/admin@example.com/cap-kit',
        target: 'prod',
        warehouse: 'wh-123',
        apiCall,
        runSql,
      });
      expect(res.ready).toBe(false);
      const obs = res.checks.find((c) => c.id === 'obs_readers');
      expect(obs?.status).toBe('missing');
      expect(obs?.exactRemediation).toContain('terraform.obs_readers');
    }
  });

  it('flags homeFolderWarning: true for personal home folder and false for dedicated subfolder', async () => {
    expect(isHomeFolderPath('/Workspace/Users/admin@example.com')).toBe(true);
    expect(isHomeFolderPath('/Workspace/Users/admin@example.com/')).toBe(true);
    expect(isHomeFolderPath('/Workspace/Users/admin@example.com/cap-kit')).toBe(false);
    expect(isHomeFolderPath('/Workspace/Shared/cap-kit')).toBe(false);

    const { apiCall, runSql } = makeMocks();
    const homeRes = await checkViewerReadiness({
      principal: 'alice@example.com',
      catalog: 'test_cat',
      kitFolder: '/Workspace/Users/admin@example.com',
      target: 'prod',
      warehouse: 'wh-123',
      apiCall,
      runSql,
    });
    expect(homeRes.homeFolderWarning).toBe(true);
    expect(homeRes.homeFolderWarningMessage).toContain('personal home folder');
    expect(homeRes.homeFolderWarningMessage).toContain('dedicated');
    expect(homeRes.homeFolderWarningMessage).not.toContain('/Workspace/Shared');
    expect(homeFolderWarningText('/Workspace/Users/admin@example.com')).not.toContain('/Workspace/Shared');
  });

  it('flags /Workspace/Shared/... with its own unsafe kit_folder warning', async () => {
    expect(isSharedFolderPath('/Workspace/Shared')).toBe(true);
    expect(isSharedFolderPath('/Workspace/Shared/cap-kit')).toBe(true);
    expect(isSharedFolderPath('/Workspace/Users/admin@example.com/cap-kit')).toBe(false);

    const { apiCall, runSql } = makeMocks();
    const sharedRes = await checkViewerReadiness({
      principal: 'alice@example.com',
      catalog: 'test_cat',
      kitFolder: '/Workspace/Shared/cap-kit',
      target: 'prod',
      warehouse: 'wh-123',
      apiCall,
      runSql,
    });
    expect(sharedRes.homeFolderWarning).toBe(true);
    expect(sharedRes.homeFolderWarningMessage).toContain('everyone can manage files here; not a safe kit folder');
  });

  it('returns status: "unverified" (never 500) with exact CLI commands when permissions endpoints return 403', async () => {
    const { apiCall, spApiCall, runSql } = makeMocks({
      appPermStatus: 403,
      warehousePermStatus: 403,
      folderPermStatus: 403,
    });
    const res = await checkViewerReadiness({
      principal: 'alice@example.com',
      catalog: 'test_cat',
      kitFolder: '/Workspace/Users/admin@example.com/cap-kit',
      target: 'prod',
      warehouse: 'wh-123',
      apiCall,
      spApiCall,
      runSql,
    });

    expect(res.ready).toBe('partial');
    const app = res.checks.find((c) => c.id === 'app_permission');
    const wh = res.checks.find((c) => c.id === 'warehouse_permission');
    const folder = res.checks.find((c) => c.id === 'kit_folder_permission');
    expect(app?.status).toBe('unverified');
    expect(app?.exactRemediation).toContain('databricks apps get-permissions cap-admin');
    expect(wh?.status).toBe('unverified');
    expect(wh?.exactRemediation).toContain('databricks warehouses get-permissions wh-123');
    expect(folder?.status).toBe('unverified');
    expect(folder?.exactRemediation).toContain('databricks permissions get directories 987654');
  });

  it('uses SP fallback only after OBO fails with 403 on permissions endpoint, and never before OBO gate', async () => {
    // OBO session fails on readInstallRecord -> zero SP calls
    const failedObo = makeMocks({ oboInstallStatus: 403 });
    await expect(
      checkViewerReadiness({
        principal: 'alice@example.com',
        catalog: 'test_cat',
        kitFolder: '/Workspace/Users/admin@example.com/cap-kit',
        target: 'prod',
        warehouse: 'wh-123',
        apiCall: failedObo.apiCall,
        spApiCall: failedObo.spApiCall,
        runSql: failedObo.runSql,
      })
    ).rejects.toBeInstanceOf(ViewerReadinessError);
    expect(failedObo.spCalls).toHaveLength(0);

    // OBO session succeeds, OBO lacks app permissions scope -> SP fallback succeeds
    const { apiCall, runSql } = makeMocks({ appPermStatus: 403 });
    const spOk: ApiCall = vi.fn((method, path) => {
      if (method !== 'GET') throw new Error('non-GET');
      if (path === '/api/2.0/permissions/apps/cap-admin') {
        return Promise.resolve({
          access_control_list: [{ user_name: 'alice@example.com', all_permissions: [{ permission_level: 'CAN_USE' }] }],
        });
      }
      return Promise.resolve({});
    });
    const res = await checkViewerReadiness({
      principal: 'alice@example.com',
      catalog: 'test_cat',
      kitFolder: '/Workspace/Users/admin@example.com/cap-kit',
      target: 'prod',
      warehouse: 'wh-123',
      apiCall,
      spApiCall: spOk,
      runSql,
    });
    expect(res.ready).toBe(true);
    expect(spOk).toHaveBeenCalledTimes(1);
  });

  it('refuses non-GET methods in apiCall and validates principal strictly without echoing untrusted input', async () => {
    expect(validatePrincipal('')).toMatchObject({ ok: false });
    expect(validatePrincipal('a'.repeat(257))).toMatchObject({ ok: false });
    expect(validatePrincipal('bad\nuser')).toMatchObject({ ok: false });
    expect(validatePrincipal('bad"user')).toMatchObject({ ok: false });
    expect(validatePrincipal('bad\\user')).toMatchObject({ ok: false });
    expect(validatePrincipal('  cap-viewers  ')).toEqual({ ok: true, principal: 'cap-viewers' });

    const { apiCall, spApiCall, runSql } = makeMocks();
    const callRoute = createRouteHarness({ apiCall, spApiCall, runSql });

    const badRes = await callRoute('evil"quote');
    expect(badRes.status).toBe(400);
    expect(String(badRes.body.error)).not.toContain('evil"quote');

    const goodRes = await callRoute('alice@example.com');
    expect(goodRes.status).toBe(200);
    expect(goodRes.body.ready).toBe(true);
  });
});
