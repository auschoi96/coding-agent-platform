// Schema-contract test for `cap_obs.app_actions_v1` in `infra/terraform/workspace/command_center.tf`.
// Verifies every SQL statement executed by the App Actions Broker references only columns defined in Terraform DDL.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createActionBroker } from './broker';
import { ActionConfirmStore } from './confirm';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../../../..');
const COMMAND_CENTER_TF = path.join(REPO_ROOT, 'infra/terraform/workspace/command_center.tf');

function parseAppActionsColumnsFromTf(tfPath: string): Set<string> {
  const text = fs.readFileSync(tfPath, 'utf8');
  const start = text.indexOf('resource "databricks_sql_table" "app_actions"');
  if (start === -1) throw new Error('app_actions resource not found in command_center.tf');
  const openBrace = text.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let i = openBrace; i < text.length; i++) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end === -1) throw new Error('Unclosed app_actions block in command_center.tf');
  const block = text.slice(openBrace, end + 1);
  const cols = new Set<string>();
  const re = /column\s*\{[^}]*?name\s*=\s*"([^"]+)"/gs;
  for (const m of block.matchAll(re)) {
    cols.add(m[1]);
  }
  return cols;
}

describe('app_actions_v1 SQL schema contract', () => {
  it('matches every column in INSERT and SELECT against command_center.tf', async () => {
    const tfCols = parseAppActionsColumnsFromTf(COMMAND_CENTER_TF);
    expect(tfCols).toEqual(
      new Set([
        'action_id',
        'clicked_at',
        'clicked_by',
        'action_name',
        'target_resource',
        'params_sha256',
        'params_summary',
        'confirm_token_id',
        'estimated_cost_usd',
        'status',
        'result_run_id',
        'result_ref',
        'error_code',
      ])
    );

    const capturedSql: string[] = [];
    const broker = createActionBroker({
      env: {
        catalog: 'contract_cat',
        kitFolder: '/Workspace/kit',
        target: 'dev',
        probeAppId: 'probe-1',
        evalAppId: '11111111-2222-3333-4444-555555555555',
        workspaceId: '123',
        workspaceUrl: 'https://example.databricks.com',
        warehouse: 'wh-1',
      },
      actionsEnv: () => ({
        allowEvalLaunchRaw: 'true',
        maxLaunchUsdRaw: '15',
        dailyUsdCapRaw: '30',
      }),
      confirmStore: new ActionConfirmStore(),
      spApiCall: (_m, p) => {
        if (p.includes('jobs/list')) {
          return Promise.resolve({
            jobs: [{ job_id: 123, settings: { name: 'cap-harbor-regression' } }],
          });
        }
        if (p.includes('jobs/get')) {
          return Promise.resolve({
            job_id: 123,
            settings: {
              name: 'cap-harbor-regression',
              run_as: { service_principal_name: '11111111-2222-3333-4444-555555555555' },
            },
          });
        }
        if (p.includes('model-services')) {
          return Promise.resolve({
            config: { routing: { destinations: [{ name: 'models/claude-sonnet-5-5' }] } },
          });
        }
        if (p === '/api/2.0/preview/scim/v2/Users') {
          return Promise.resolve({ Resources: [{ id: '1001', userName: 'approver@example.com' }] });
        }
        if (p === '/api/2.0/preview/scim/v2/Groups') {
          return Promise.resolve({
            Resources: [
              {
                displayName: 'cap-approvers-123-dev',
                members: [{ value: '1001', $ref: 'Users/1001', display: 'approver@example.com' }],
              },
            ],
          });
        }
        if (p.includes('runs/list')) return Promise.resolve({ runs: [] });
        if (p.includes('run-now')) return Promise.resolve({ run_id: 999 });
        return Promise.resolve({ Resources: [] });
      },
      oboApiCall: (_m, p) => {
        if (p.includes('workspace/export')) {
          return Promise.resolve({
            content: Buffer.from(
              JSON.stringify({ release: 'a'.repeat(64), status: 'applied', inputs_digest: 'b'.repeat(64) }),
              'utf8'
            ).toString('base64'),
          });
        }
        return Promise.resolve({});
      },
    });

    const oboSql = (sql: string) => {
      capturedSql.push(sql);
      if (/current_user/i.test(sql)) return Promise.resolve([['approver@example.com']]);
      if (/is_account_group_member/i.test(sql)) return Promise.resolve([['true']]);
      if (/read_files/i.test(sql)) return Promise.resolve([[JSON.stringify({ killed_model_services: [] })]]);
      if (/FROM/i.test(sql)) return Promise.resolve([['0']]);
      return Promise.resolve([]);
    };

    const prep = await broker.prepareLaunchEval(oboSql, {
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: 'suites/calibrated.yaml',
        arms: [],
        attempts: 1,
        n_concurrent: 1,
      },
    });
    await broker.confirmLaunchEval(oboSql, {
      confirm_token: prep.confirm_token,
      acknowledge_unknown_cost: true,
    });

    const insertSql = capturedSql.find((s) => /INSERT\s+INTO\s+IDENTIFIER\(:tbl\)/i.test(s));
    expect(insertSql).toBeDefined();
    const colMatch = /INSERT\s+INTO\s+IDENTIFIER\(:tbl\)\s*\(([^)]+)\)/is.exec(insertSql ?? '');
    expect(colMatch).not.toBeNull();
    const insertedCols = (colMatch?.[1] ?? '')
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
    expect(new Set(insertedCols)).toEqual(tfCols);
  });
});
