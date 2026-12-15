import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => ({
  useAnalyticsQuery: vi.fn(),
}));

import { KitContext, useCatalogAndEnvParams } from '@/lib/kit';
import type { ContextView } from '@/lib/types';

function Probe() {
  const params = useCatalogAndEnvParams();
  return <pre>{JSON.stringify(params)}</pre>;
}

function makeKit(target: string): ContextView {
  return {
    workspaceUrl: 'https://example.databricks.com',
    catalog: 'prod_cat',
    kitFolder: '/Shared/cap',
    target,
    probeAppId: 'probe-1',
    user: 'alice@example.com',
  };
}

describe('useCatalogAndEnvParams', () => {
  it('passes kit.target as env when present and falls back to dev when empty', () => {
    const prodHtml = renderToStaticMarkup(
      <KitContext.Provider value={makeKit('prod')}>
        <Probe />
      </KitContext.Provider>
    );
    expect(prodHtml).toContain(
      '&quot;catalog&quot;:{&quot;__sql_type&quot;:&quot;STRING&quot;,&quot;value&quot;:&quot;prod_cat&quot;}'
    );
    expect(prodHtml).toContain(
      '&quot;env&quot;:{&quot;__sql_type&quot;:&quot;STRING&quot;,&quot;value&quot;:&quot;prod&quot;}'
    );

    const fallbackHtml = renderToStaticMarkup(
      <KitContext.Provider value={makeKit('')}>
        <Probe />
      </KitContext.Provider>
    );
    expect(fallbackHtml).toContain(
      '&quot;env&quot;:{&quot;__sql_type&quot;:&quot;STRING&quot;,&quot;value&quot;:&quot;dev&quot;}'
    );
  });
});
