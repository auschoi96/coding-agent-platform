import type { Application } from 'express';
import { ActionRefused, resolveCurrentUserObo } from './actions/broker';
import { runSqlStatement, type AsUser, type SqlRunner } from './install-record';

/** All clients share Studio routes. The handshake confers no authority to mutate
 * anything. Each request must still pass the route's own authorization checks.
 */
export function registerTerminal(
  app: Application,
  asUser: AsUser,
  config: { workspaceId?: string; warehouse: string; buildId: string; conversation: boolean },
  sql: SqlRunner = (statement) => runSqlStatement(config.warehouse, statement)
) {
  app.get('/api/cc/cli/version', async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const forwarded = (req.header('x-forwarded-email') || req.header('x-forwarded-preferred-username'))?.trim();
    if (!forwarded) return res.status(401).json({ error: 'Sign in to this application with a user profile.' });
    if (!config.warehouse || !config.workspaceId || !/^[1-9][0-9]*$/.test(config.workspaceId)) {
      return res.status(503).json({ error: 'Configure a workspace and SQL warehouse for Studio.' });
    }
    try {
      const user = await asUser(req, () => resolveCurrentUserObo(sql));
      if (forwarded.toLowerCase() !== user.toLowerCase()) {
        return res.status(403).json({ error: 'App identity and delegated SQL user differ. Sign in again.' });
      }
      return res.json({
        version: 1,
        buildId: config.buildId,
        workspaceId: config.workspaceId,
        user,
        features: [
          'studies',
          'results',
          'operations',
          'launch',
          'reader_registration',
          'study_pilot',
          'protected_questions',
          ...(config.conversation ? ['studio'] : []),
        ],
      });
    } catch (err) {
      return res.status(err instanceof ActionRefused ? err.status : 503).json({
        error: 'Could not verify the signed-in user. Check app consent and warehouse access.',
      });
    }
  });
}
