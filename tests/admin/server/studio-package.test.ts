import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { computeClientBuildId } from '@app/server/build-guard';
import studio from '@app/studio-only/package.json';

// test_build_wheel.py checks the archive against this layout. Exercise the working
// sources here, where the pinned app dependencies and build tools are installed.
it('compiles the API and loads its build guard with no client, React or static index', () => {
  const root = process.cwd();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-api-'));
  const env = {
    HOME: cwd,
    TMPDIR: cwd,
    PATH: process.env.PATH,
    DISABLE_APPKIT_INTERNAL_TELEMETRY: 'true',
    OTEL_SDK_DISABLED: 'true',
    DO_NOT_TRACK: '1',
  };
  try {
    for (const name of [
      'server',
      'shared',
      'config',
      'tsconfig.server.json',
      'tsconfig.shared.json',
      'tsdown.server.config.ts',
    ]) {
      fs.cpSync(path.join(root, name), path.join(cwd, name), {
        recursive: true,
        filter: (file) => path.basename(file) !== 'appkit-types' && !path.basename(file).startsWith('.'),
      });
    }
    for (const name of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json']) {
      fs.copyFileSync(path.join(root, 'studio-only', name), path.join(cwd, name));
    }

    // Link only this package's direct dependencies. Linking all of node_modules
    // would let an accidental import from the full app pass.
    for (const name of Object.keys({ ...studio.dependencies, ...studio.devDependencies })) {
      const link = path.join(cwd, 'node_modules', name);
      fs.mkdirSync(path.dirname(link), { recursive: true });
      fs.symlinkSync(path.join(root, 'node_modules', name), link, 'dir');
    }
    for (const step of studio.scripts.build.split(' && ')) {
      const [bin, ...args] = step.split(' ');
      expect(['tsc', 'tsdown']).toContain(bin);
      execFileSync(path.join(root, 'node_modules/.bin', bin), args, { cwd, env });
    }
    expect(fs.existsSync(path.join(cwd, 'client'))).toBe(false);
    expect(fs.existsSync(path.join(cwd, 'node_modules/react'))).toBe(false);
    expect(fs.existsSync(path.join(cwd, 'dist/server.js'))).toBe(true);

    // Boot the packaged HTTP layer with a synthetic delegated SQL result.
    // This runs the production routing and static directory selection offline.
    const loaded = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { server } from '@databricks/appkit';
         import { once } from 'node:events';
         import assert from 'node:assert/strict';
         import { computeClientBuildId, registerBuildGuard } from './dist/build-guard.js';
         import { registerTerminal } from './dist/terminal.js';
         if (server().plugin.findStaticPath()) throw new Error('Unexpected AppKit static root');
         const buildId = computeClientBuildId();
         const spec = server({ host: '127.0.0.1', port: 0 });
         const plugin = new spec.plugin(spec.config);
         plugin.extend((app) => {
           registerBuildGuard(app, buildId);
           registerTerminal(app, async (_req,fn)=>fn(),
             {warehouse:'test',workspaceId:'12',buildId,conversation:true},
             async sql=>{assert.equal(sql, 'SELECT current_user()'); return [['employee@example.invalid']];});
         });
         await plugin.start();
         const http = plugin.getServer();
         try {
           if (!http.listening) await once(http, 'listening');
           const origin = 'http://127.0.0.1:' + http.address().port;
           assert.equal((await fetch(origin+'/')).status,404);
           const url = origin + '/api/cc/cli/version';
           assert.equal((await fetch(url)).status,401);
           const result = await fetch(url, {headers:{'x-forwarded-email':'employee@example.invalid'}});
           assert.equal(result.status,200);
           const handshake = await result.json();
           assert.equal(handshake.version,1);
           assert.equal(handshake.buildId,buildId);
         } finally {
           http.close();
           http.closeAllConnections();
         }
         console.log(buildId);`,
      ],
      { cwd, env: { ...env, NODE_ENV: 'production' }, encoding: 'utf8' }
    );
    expect(loaded.trim().split('\n')).toContain(computeClientBuildId(cwd));
    expect(computeClientBuildId(cwd)).toMatch(/^[0-9a-f]{64}$/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}, 60_000);
