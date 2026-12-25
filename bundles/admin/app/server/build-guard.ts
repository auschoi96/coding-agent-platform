import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Application, NextFunction, Request, Response } from 'express';
import {
  CAP_BUILD_ENDPOINT,
  CAP_BUILD_HEADER,
  STALE_CLIENT_ERROR,
  STALE_CLIENT_NEXT_ACTION,
} from '../shared/build-guard';

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const CLIENT_INDEX_CANDIDATES = ['client/dist/index.html', 'dist/index.html', 'client/index.html'] as const;

function isStudioOnly(cwd: string): boolean {
  const manifest = path.join(cwd, 'package.json');
  if (!fs.existsSync(manifest)) return false;
  const pkg: unknown = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  return typeof pkg === 'object' && pkg !== null && 'harnessopsStudioOnly' in pkg && pkg.harnessopsStudioOnly === true;
}

function studioBuildId(cwd: string): string {
  // AppKit 0.84 auto-serves the first static directory with an index. Reject a mixed deployment before it can serve stale UI.
  for (const rel of ['client', 'dist/index.html', 'build/index.html', 'public/index.html', 'out/index.html']) {
    if (fs.existsSync(path.join(cwd, rel))) throw new Error(`Studio-only package contains unexpected ${rel}`);
  }

  // AppKit's unbundled tsdown preset emits route and verifier modules separately from server.js.
  // Include the locked dependencies and files read at runtime. Ignore absolute paths, timestamps and traversal order.
  const files = ['package.json', 'pnpm-lock.yaml'];
  for (const dir of ['dist', 'config/queries', 'server/assistant/skills']) {
    for (const entry of fs.readdirSync(path.join(cwd, dir), { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) {
        const relative = path.relative(cwd, path.join(entry.parentPath, entry.name));
        files.push(relative.split(path.sep).join('/'));
      }
    }
  }
  if (!files.includes('dist/server.js')) throw new Error('Studio-only package requires a built dist/server.js');
  const hash = crypto.createHash('sha256').update('studio-only\0');
  for (const file of files.sort()) {
    const content = fs.readFileSync(path.join(cwd, file));
    hash.update(file).update('\0').update(crypto.createHash('sha256').update(content).digest());
  }
  return hash.digest('hex');
}

/**
 * The full app hashes client HTML with Vite's asset hashes. Only the explicit
 * standalone package uses the server build for the same X-CAP-Build contract.
 */
export function computeClientBuildId(cwd: string = process.cwd()): string {
  if (isStudioOnly(cwd)) return studioBuildId(cwd);
  for (const rel of CLIENT_INDEX_CANDIDATES) {
    const full = path.resolve(cwd, rel);
    if (fs.existsSync(full)) {
      const bytes = fs.readFileSync(full);
      return crypto.createHash('sha256').update(bytes).digest('hex');
    }
  }
  if (process.env.NODE_ENV === 'production') throw new Error('Full app requires a client index.html');
  return `dev-${crypto.randomBytes(8).toString('hex')}`;
}

/**
 * True when an incoming request must carry a matching X-CAP-Build header.
 * Applies to /api/cc/* writes (POST, PUT, PATCH, DELETE) while keeping AppKit's
 * /api/analytics/query/* read POSTs and all GET/HEAD/OPTIONS requests exempt.
 */
export function isBuildGuardRequired(method: string, rawPath: string): boolean {
  const upperMethod = method.toUpperCase();
  if (!WRITE_METHODS.has(upperMethod)) return false;

  const cleanPath = (rawPath.split('?')[0] ?? rawPath).toLowerCase();
  if (cleanPath === '/api/analytics/query' || cleanPath.startsWith('/api/analytics/query/')) {
    return false;
  }
  return cleanPath === '/api/cc' || cleanPath.startsWith('/api/cc/');
}

interface ExpressLayerLike {
  name?: string;
  route?: { path?: unknown };
  regexp?: RegExp;
}

function readRouterStack(app: Application): ExpressLayerLike[] | null {
  const router: unknown = Reflect.get(app, '_router');
  if ((typeof router !== 'object' && typeof router !== 'function') || router === null) return null;
  const stack: unknown = Reflect.get(router, 'stack');
  return Array.isArray(stack) ? (stack as ExpressLayerLike[]) : null;
}

/**
 * AppKit mounts plugin routers (including /api/analytics) in extendRoutes() before
 * serverExtensions run. Move the newly-appended X-CAP-Build header middleware ahead
 * of any mounted /api routers so every /api/* response carries X-CAP-Build.
 */
function hoistLastLayerBeforeApiRouters(app: Application): void {
  const stack = readRouterStack(app);
  if (!stack || stack.length < 2) return;

  const firstApiIdx = stack.findIndex((layer, idx) => {
    if (idx === stack.length - 1) return false;
    if (layer.name === 'router') return true;
    const routePath = layer.route?.path;
    if (typeof routePath === 'string' && routePath.startsWith('/api')) return true;
    if (layer.regexp instanceof RegExp && (layer.regexp.test('/api/analytics/query') || layer.regexp.test('/api/cc'))) {
      return true;
    }
    return false;
  });

  if (firstApiIdx >= 0) {
    const [added] = stack.splice(stack.length - 1, 1);
    if (added) stack.splice(firstApiIdx, 0, added);
  }
}

/**
 * Register the stale-client build guard on the Express application:
 * 1. Set X-CAP-Build on every /api/* response (including /api/analytics/*).
 * 2. Expose GET /api/cc/build returning { buildId } (no-store).
 * 3. Refuse /api/cc/* POST, PUT, PATCH and DELETE requests with 409 when
 *    X-CAP-Build is missing or differs from the running server's build ID.
 */
export function registerBuildGuard(app: Application, buildId: string): void {
  const expectedBuildId = buildId.trim();
  if (!expectedBuildId) {
    throw new Error('registerBuildGuard requires a non-empty buildId');
  }

  const attachBuildHeader = (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader(CAP_BUILD_HEADER, expectedBuildId);
    next();
  };
  app.use('/api', attachBuildHeader);
  hoistLastLayerBeforeApiRouters(app);

  const enforceBuildOnWrites = (req: Request, res: Response, next: NextFunction) => {
    const fullPath = `${req.baseUrl}${req.path}`;
    if (!isBuildGuardRequired(req.method, fullPath)) {
      next();
      return;
    }
    const provided = req.header(CAP_BUILD_HEADER)?.trim();
    if (!provided || provided !== expectedBuildId) {
      res.status(409).json({
        error: STALE_CLIENT_ERROR,
        nextAction: STALE_CLIENT_NEXT_ACTION,
      });
      return;
    }
    next();
  };
  app.use('/api', enforceBuildOnWrites);

  app.get(CAP_BUILD_ENDPOINT, (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ buildId: expectedBuildId });
  });
}
