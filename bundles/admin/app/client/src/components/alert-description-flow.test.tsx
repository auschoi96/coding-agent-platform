import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = resolve(HERE, '../../..');
const INDEX_CSS = readFileSync(resolve(HERE, '../index.css'), 'utf8');
const APPKIT_ALERT_JS = readFileSync(
  resolve(APP_ROOT, 'node_modules/@databricks/appkit-ui/dist/react/ui/alert.js'),
  'utf8'
);

describe('D1: AlertDescription inline flow fix', () => {
  it('overrides @databricks/appkit-ui AlertDescription grid layout to display: block so inline <code>/<strong> stay inline', () => {
    // Confirm the upstream @databricks/appkit-ui AlertDescription still uses data-slot="alert-description" with grid
    expect(APPKIT_ALERT_JS).toContain('"data-slot": "alert-description"');
    expect(APPKIT_ALERT_JS).toMatch(/alert-description[\s\S]*grid justify-items-start/);

    // index.css must override [data-slot="alert-description"] to display: block so inline
    // <code>/<strong>/text nodes (BYOB UTF-8 box, Value observed banner, etc.) stay inline
    // instead of splitting into stacked grid rows.
    expect(INDEX_CSS).toMatch(/\[data-slot=['"]alert-description['"]\][^{]*\{[^}]*display:\s*block\s*;/s);
    expect(INDEX_CSS).toMatch(/\[data-slot=['"]alert-description['"]\]\s*>\s*:where\(p,\s*div,\s*ul,\s*ol\)/);
  });
});
