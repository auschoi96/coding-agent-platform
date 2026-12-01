import type { Request } from 'express';
import { runSqlStatement } from './install-record';

export const WARMUP_SQL = 'SELECT 1';
export const WARMUP_WAIT_TIMEOUT = '5s';

export type WarmupAsUser = <T>(req: Request, fn: () => Promise<T>) => Promise<T>;
export type WarmupSqlRunner = (warehouse: string, statement: string) => Promise<unknown>;

export async function runWarmupSql(
  warehouse: string,
  statement: string,
  apiCall?: Parameters<typeof runSqlStatement>[3]
): Promise<unknown> {
  return runSqlStatement(warehouse, statement, {}, apiCall, { waitTimeout: WARMUP_WAIT_TIMEOUT, poll: false });
}

export interface WarmupResponse {
  status(code: number): WarmupResponse;
  json(payload: unknown): unknown;
}

export interface WarmupRouter {
  get(path: string, handler: (req: Request, res: WarmupResponse) => Promise<void> | void): unknown;
}

// Lightweight read-only warehouse warm-up: runs `SELECT 1` strictly as the signed-in user (OBO),
// never queries any table, never returns user data, and never surfaces errors as HTTP 500.
export function registerWarmup(
  app: WarmupRouter,
  asUser: WarmupAsUser,
  env: { warehouse: string },
  runSql: WarmupSqlRunner = (warehouse, statement) => runWarmupSql(warehouse, statement)
): void {
  app.get('/api/cc/warmup', async (req, res) => {
    try {
      const ok = await asUser(req, async () => {
        if (!env.warehouse) return false;
        await runSql(env.warehouse, WARMUP_SQL);
        return true;
      });
      res.status(200).json({ ok });
    } catch {
      res.status(200).json({ ok: false });
    }
  });
}
