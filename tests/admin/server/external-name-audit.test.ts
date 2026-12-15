import { describe, expect, it } from 'vitest';
import type { ApiCall } from '@app/server/install-record';
import { auditExternalNamesObo, extractKitYamlExternalNameDiff } from '@app/server/external-name-audit';

describe('H13 bounded OBO external-name audit (server/external-name-audit.ts)', () => {
  it('extracts only newly added warehouses, UC tables/schemas, and non-builtin principals', () => {
    const oldKit = {
      warehouse_id: 'wh-old',
      terraform: {
        trace_table: 'cat.cap_traces.old_tbl',
        skills_schema: 'cat.cap_skills',
        developer_groups: ['account users', 'existing-devs'],
      },
    };
    const newKit = {
      warehouse_id: 'wh-new',
      terraform: {
        trace_table: 'cat.cap_traces.new_tbl',
        skills_schema: 'cat.new_skills',
        developer_groups: ['account users', 'existing-devs', 'new-devs'],
        session_reviewers: ['reviewer@example.invalid'],
      },
    };
    const diff = extractKitYamlExternalNameDiff(oldKit, newKit);
    expect(diff).toEqual({
      warehouses: ['wh-new'],
      ucTables: ['cat.cap_traces.new_tbl'],
      ucSchemas: ['cat.new_skills'],
      principals: ['new-devs', 'reviewer@example.invalid'],
    });
  });

  it('flags missing warehouse, UC securables, and workspace principals (zero external-network probes)', async () => {
    const calls: Array<{ path: string; query?: Record<string, string> }> = [];
    const apiCall: ApiCall = (_method, path, query) => {
      calls.push({ path, query });
      if (path.startsWith('/api/2.0/preview/scim/v2/')) {
        return Promise.resolve({ Resources: [] });
      }
      return Promise.reject(new Error(`404 RESOURCE_DOES_NOT_EXIST: ${path}`));
    };

    const res = await auditExternalNamesObo(apiCall, {
      warehouses: ['wh-bad'],
      ucTables: ['cat.sch.missing_tbl'],
      ucSchemas: ['cat.missing_sch'],
      principals: ['ghost@example.invalid', 'missing-group', '11111111-2222-3333-4444-555555555555'],
    });

    expect(calls.every((c) => c.path.startsWith('/api/2.'))).toBe(true);
    expect(calls.find((c) => c.path === '/api/2.0/preview/scim/v2/Users')?.query).toEqual({
      filter: 'userName eq "ghost@example.invalid"',
    });
    expect(res.errors).toHaveLength(6);
    expect(res.errors.join('\n')).toContain('wh-bad');
    expect(res.errors.join('\n')).toContain('cat.sch.missing_tbl');
    expect(res.errors.join('\n')).toContain('cat.missing_sch');
    expect(res.errors.join('\n')).toContain('ghost@example.invalid');
    expect(res.errors.join('\n')).toContain('missing-group');
    expect(res.errors.join('\n')).toContain('11111111-2222-3333-4444-555555555555');
  });

  it('degrades cleanly to warnings when SCIM returns 403 permission denied', async () => {
    const apiCall: ApiCall = (_method, path) => {
      if (path.startsWith('/api/2.0/preview/scim/v2/')) {
        return Promise.reject(new Error('403 PERMISSION_DENIED'));
      }
      return Promise.resolve({ ok: true });
    };
    const res = await auditExternalNamesObo(apiCall, {
      warehouses: ['wh-ok'],
      principals: ['alice@example.invalid'],
    });
    expect(res.errors).toEqual([]);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toContain('permission_denied');
  });
});
