import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReactNode } from 'react';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '@/lib/test-dom';
import { CAP_BUILD_ENDPOINT, CAP_BUILD_HEADER, STALE_CLIENT_BANNER_MESSAGE } from '../../../shared/build-guard';

const capturedButtons: Array<{
  onClick?: () => unknown;
  text: string;
  testId?: string;
}> = [];

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    return extractText((node as { props?: { children?: ReactNode } }).props?.children);
  }
  return '';
}

vi.mock('@databricks/appkit-ui/react', () => ({
  Button: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => {
    capturedButtons.push({
      onClick: typeof rest.onClick === 'function' ? (rest.onClick as () => unknown) : undefined,
      text: extractText(children),
      testId: typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined,
    });
    return (
      <button
        type="button"
        data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}
        onClick={typeof rest.onClick === 'function' ? (rest.onClick as () => void) : undefined}
      >
        {children}
      </button>
    );
  },
}));

import { StaleBuildBanner } from '@/components/StaleBuildBanner';
import { getBuildGuardState, initBuildGuard, isSameOriginApiUrl, resetBuildGuardForTests } from './build-guard';

afterEach(() => {
  resetBuildGuardForTests();
  capturedButtons.length = 0;
  vi.restoreAllMocks();
});

describe('client stale-client build guard & StaleBuildBanner', () => {
  it('matches only same-origin /api/* URLs and rejects cross-origin, protocol-relative, and non-API URLs', () => {
    const origin = 'https://cap-admin.cloud.databricks.com';
    expect(isSameOriginApiUrl('/api/cc/context', origin)).toBe(true);
    expect(isSameOriginApiUrl('/api/analytics/query/overview', origin)).toBe(true);
    expect(isSameOriginApiUrl('https://cap-admin.cloud.databricks.com/api/cc/draft/quick-preview', origin)).toBe(true);
    expect(isSameOriginApiUrl(new URL('/api/cc/build', origin), origin)).toBe(true);

    expect(isSameOriginApiUrl('https://other.example.com/api/cc/context', origin)).toBe(false);
    expect(isSameOriginApiUrl('//other.example.com/api/cc/context', origin)).toBe(false);
    expect(isSameOriginApiUrl('/assets/index-abc.js', origin)).toBe(false);
    expect(isSameOriginApiUrl('/changes', origin)).toBe(false);
  });

  it('records initial build ID, injects X-CAP-Build on same-origin /api/* requests while preserving CSRF headers, and skips cross-origin/non-API requests', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const baseFetch: typeof fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const headersObj: Record<string, string> = {};
      const hdrs = input instanceof Request ? input.headers : new Headers(init?.headers);
      hdrs.forEach((v, k) => {
        headersObj[k.toLowerCase()] = v;
      });
      calls.push({ url, headers: headersObj });

      if (url === CAP_BUILD_ENDPOINT) {
        return Promise.resolve(
          new Response(JSON.stringify({ buildId: 'build-v1' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', [CAP_BUILD_HEADER]: 'build-v1' },
          })
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', [CAP_BUILD_HEADER]: 'build-v1' },
        })
      );
    };

    const target = { fetch: baseFetch };
    const handle = initBuildGuard({
      origin: 'https://cap-admin.cloud.databricks.com',
      baseFetch,
      target,
    });
    await handle.ready;

    expect(getBuildGuardState()).toEqual({
      loadedBuildId: 'build-v1',
      serverBuildId: 'build-v1',
      stale: false,
    });

    // Same-origin GET /api/cc/context gets X-CAP-Build
    await target.fetch('/api/cc/context');
    expect(calls[1]?.headers['x-cap-build']).toBe('build-v1');

    // Same-origin POST preserves existing CSRF headers and does not mutate caller init
    const callerHeaders = { 'Content-Type': 'application/json', 'X-CAP-Request': '1' };
    await target.fetch('/api/cc/benchmarks/stage-task', {
      method: 'POST',
      headers: callerHeaders,
      body: JSON.stringify({ ok: true }),
    });
    expect(calls[2]?.headers['x-cap-build']).toBe('build-v1');
    expect(calls[2]?.headers['x-cap-request']).toBe('1');
    expect(calls[2]?.headers['content-type']).toBe('application/json');
    expect(CAP_BUILD_HEADER in callerHeaders).toBe(false);

    // Same-origin Request object also receives X-CAP-Build
    const reqObj = new Request('https://cap-admin.cloud.databricks.com/api/cc/draft/quick-preview', {
      method: 'POST',
      headers: { 'X-CC-Action': 'draft-quick-preview' },
    });
    await target.fetch(reqObj);
    expect(calls[3]?.headers['x-cap-build']).toBe('build-v1');
    expect(calls[3]?.headers['x-cc-action']).toBe('draft-quick-preview');

    // Cross-origin and non-API requests must NOT receive X-CAP-Build
    await target.fetch('https://external.example.com/api/cc/context');
    expect(calls[4]?.headers['x-cap-build']).toBeUndefined();

    await target.fetch('/assets/app.js');
    expect(calls[5]?.headers['x-cap-build']).toBeUndefined();
  });

  it('shows non-dismissable StaleBuildBanner with Reload button when response X-CAP-Build differs', async () => {
    let serverBuild = 'build-v1';
    const baseFetch: typeof fetch = (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === CAP_BUILD_ENDPOINT) {
        return Promise.resolve(
          new Response(JSON.stringify({ buildId: serverBuild }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', [CAP_BUILD_HEADER]: serverBuild },
          })
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', [CAP_BUILD_HEADER]: serverBuild },
        })
      );
    };

    const target = { fetch: baseFetch };
    const handle = initBuildGuard({
      origin: 'https://cap-admin.cloud.databricks.com',
      baseFetch,
      target,
    });
    await handle.ready;

    const onReload = vi.fn();
    const dom = installTestDom();
    const mounted = mountReact(<StaleBuildBanner onReload={onReload} />, dom.container);

    try {
      // Matching build -> banner is hidden
      await act(async () => {
        await target.fetch('/api/cc/context');
      });
      expect(dom.container.textContent).toBe('');
      expect(capturedButtons).toHaveLength(0);

      // Server redeploys with a new build ID -> next /api/ response triggers non-dismissable banner
      serverBuild = 'build-v2';
      await act(async () => {
        await target.fetch('/api/cc/context');
      });

      expect(getBuildGuardState().stale).toBe(true);
      expect(dom.container.textContent).toContain(STALE_CLIENT_BANNER_MESSAGE);
      expect(dom.container.textContent).toContain('cap-admin was updated. Reload to continue.');

      // Non-dismissable: only the Reload button is present (no close/dismiss button)
      expect(capturedButtons).toHaveLength(1);
      const reloadBtn = capturedButtons[0];
      expect(reloadBtn?.testId).toBe('stale-build-reload-btn');
      expect(reloadBtn?.text.trim()).toBe('Reload');
      expect(typeof reloadBtn?.onClick).toBe('function');

      act(() => {
        reloadBtn?.onClick?.();
      });
      expect(onReload).toHaveBeenCalledTimes(1);
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('waits for pending GET /api/cc/build probe before issuing a write so current tabs never get 409 or flag stale (S3 / G10)', async () => {
    let resolveProbe: ((res: Response) => void) | null = null;
    const probePromise = new Promise<Response>((resolve) => {
      resolveProbe = resolve;
    });
    const dispatchedWrites: Array<{ url: string; buildHeader: string | null }> = [];

    const baseFetch: typeof fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === CAP_BUILD_ENDPOINT) {
        return probePromise;
      }
      const hdrs = input instanceof Request ? input.headers : new Headers(init?.headers);
      const sentBuild = hdrs.get(CAP_BUILD_HEADER);
      dispatchedWrites.push({ url, buildHeader: sentBuild });

      if (sentBuild !== 'build-v1') {
        return Promise.resolve(
          new Response(JSON.stringify({ error: 'cap-admin was updated; reload this page', nextAction: 'Reload' }), {
            status: 409,
            headers: { 'Content-Type': 'application/json', [CAP_BUILD_HEADER]: 'build-v1' },
          })
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', [CAP_BUILD_HEADER]: 'build-v1' },
        })
      );
    };

    const target = { fetch: baseFetch };
    const handle = initBuildGuard({
      origin: 'https://cap-admin.cloud.databricks.com',
      baseFetch,
      target,
    });

    // Issue a POST immediately while GET /api/cc/build is still pending.
    const writePromise = target.fetch('/api/cc/draft/quick-preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    });

    // Yield microtasks: the write must wait for the build probe rather than firing header-less.
    await Promise.resolve();
    await Promise.resolve();
    expect(dispatchedWrites).toHaveLength(0);

    // Resolve the startup probe and verify the write carries build-v1, gets 200, and tab stays non-stale.
    resolveProbe!(
      new Response(JSON.stringify({ buildId: 'build-v1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', [CAP_BUILD_HEADER]: 'build-v1' },
      })
    );

    const writeRes = await writePromise;
    await handle.ready;

    expect(dispatchedWrites).toEqual([{ url: '/api/cc/draft/quick-preview', buildHeader: 'build-v1' }]);
    expect(writeRes.status).toBe(200);
    expect(getBuildGuardState()).toEqual({
      loadedBuildId: 'build-v1',
      serverBuildId: 'build-v1',
      stale: false,
    });
  });

  it('pins client/src/main.tsx and client/src/App.tsx startup wiring', () => {
    const libDir = path.dirname(fileURLToPath(import.meta.url));
    const mainSrc = fs.readFileSync(path.resolve(libDir, '../main.tsx'), 'utf8');
    const appSrc = fs.readFileSync(path.resolve(libDir, '../App.tsx'), 'utf8');
    expect(mainSrc).toMatch(/initBuildGuard\(\)/);
    expect(appSrc).toMatch(/<StaleBuildBanner\s*\/>/);
  });
});
