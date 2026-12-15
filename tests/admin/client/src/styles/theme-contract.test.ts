import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const CLIENT_SRC = path.resolve(process.cwd(), 'client/src');

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

describe('Command Center theme & shell contracts (Release T Step 2)', () => {
  it('loads command-center-theme.css after @databricks/appkit-ui/styles.css with zero raw hex in index.css', () => {
    const indexCss = fs.readFileSync(path.join(CLIENT_SRC, 'index.css'), 'utf8');
    const appkitPos = indexCss.indexOf("@import '@databricks/appkit-ui/styles.css'");
    const themePos = indexCss.indexOf("@import './styles/command-center-theme.css'");
    expect(appkitPos).toBeGreaterThanOrEqual(0);
    expect(themePos).toBeGreaterThan(appkitPos);
    expect(indexCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it('pins A1 (:root.dark), A2 (AppKit chart ramps), A3 (@theme inline), A4 (h1-h6), DM Sans Variable + DM Mono, and zero CDN URLs', () => {
    const themeCss = fs.readFileSync(path.join(CLIENT_SRC, 'styles/command-center-theme.css'), 'utf8');
    // A1: :root.dark beats AppKit 0.84's @media (prefers-color-scheme: dark) :root:not(.light)
    expect(themeCss).toContain(':root.dark {');
    expect(themeCss).not.toMatch(/^\.dark\s*\{/m);

    // A2: AppKit chart tokens mapped to kit ramps (no AppKit Rose)
    expect(themeCss).toContain('--chart-cat-1:');
    expect(themeCss).toContain('--chart-seq-1:');
    expect(themeCss).toContain('--chart-div-1:');
    expect(themeCss).toContain('--chart-axis-label:');

    // A3: @theme inline exposes semantic additions
    expect(themeCss).toContain('@theme inline {');
    expect(themeCss).toContain('--color-brand: var(--brand);');
    expect(themeCss).toContain('--color-link: var(--link);');

    // A4: explicit h1-h6 heading sizes
    expect(themeCss).toMatch(/h1\s*\{\s*font-size:\s*1\.75rem;/);
    expect(themeCss).toMatch(/h2\s*\{\s*font-size:\s*1\.375rem;/);
    expect(themeCss).toMatch(/h3\s*\{\s*font-size:\s*1rem;/);

    // Font family names match Fontsource packages; no external CDN links
    expect(themeCss).toContain("'DM Sans Variable'");
    expect(themeCss).toContain("'DM Mono'");
    expect(themeCss).not.toMatch(/https?:\/\//i);
  });

  it('B8 & self-hosted fonts: main.tsx defaults ThemeProvider to light and imports exact Fontsource subsets', () => {
    const mainTsx = fs.readFileSync(path.join(CLIENT_SRC, 'main.tsx'), 'utf8');
    expect(mainTsx).toContain("import '@fontsource-variable/dm-sans';");
    expect(mainTsx).toContain("import '@fontsource/dm-mono/latin-400.css';");
    expect(mainTsx).toContain("import '@fontsource/dm-mono/latin-500.css';");
    expect(mainTsx).toContain('defaultTheme="light"');
    expect(mainTsx).not.toContain('defaultTheme="system"');
  });

  it('has zero raw hex colors and zero Tailwind palette color classes in all shell files and introduces zero new palette classes across client/src', () => {
    const shellFiles = [
      'App.tsx',
      'main.tsx',
      'components/AccountMenu.tsx',
      'components/CommandPalette.tsx',
      'components/HubTabs.tsx',
      'lib/navigation.ts',
    ];
    const hexColorRe = /#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{8}\b|['"`]#[0-9a-fA-F]{3,4}['"`]/;
    const paletteRe =
      /\b(?:text|bg|border|ring|fill|stroke|from|to|via)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-\d{2,3}\b/;

    for (const rel of shellFiles) {
      const src = fs.readFileSync(path.join(CLIENT_SRC, rel), 'utf8');
      expect(hexColorRe.exec(src), `${rel} must not contain raw hex colors`).toBeNull();
      expect(paletteRe.exec(src), `${rel} must not contain Tailwind palette classes`).toBeNull();
    }

    // Also guard the whole client/src tree against any NEW raw hex or Tailwind palette classes
    // (the 3 pre-existing page-internal files are deferred to their own kit steps).
    const deferredPaletteFiles = new Set([
      'components/ActionConfirmCard.tsx',
      'components/MeasureCandidateModal.tsx',
      'components/QuickEditDraftDialog.tsx',
    ]);
    const files = walkFiles(CLIENT_SRC).filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\.(ts|tsx)$/.test(f));
    const violations: string[] = [];
    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      const rel = path.relative(CLIENT_SRC, file);
      const hexHit = hexColorRe.exec(src);
      if (hexHit) violations.push(`${rel}: raw hex ${hexHit[0]}`);
      const palHit = paletteRe.exec(src);
      if (palHit && !deferredPaletteFiles.has(rel)) {
        violations.push(`${rel}: Tailwind palette class ${palHit[0]}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('enforces minimum 12px text (no sub-12px text classes) across all shell and kit Step 3 files, and no all-caps banner titles', () => {
    const guardedFiles = [
      'App.tsx',
      'components/AccountMenu.tsx',
      'components/CommandPalette.tsx',
      'components/HubTabs.tsx',
      'components/kit/AttentionList.tsx',
      'components/kit/EvidenceChip.tsx',
      'components/kit/KitBanner.tsx',
      'components/kit/KitStat.tsx',
      'components/kit/SidePanel.tsx',
      'components/kit/TableConventions.tsx',
      'components/ChangeEffectSection.tsx',
      'pages/ChangeSet.tsx',
      'pages/ChangeSets.tsx',
    ];
    const sub12Re = /\btext-\[(?:[0-9]|10|11)(?:\.\d+)?px\]/;
    for (const rel of guardedFiles) {
      const src = fs.readFileSync(path.join(CLIENT_SRC, rel), 'utf8');
      expect(sub12Re.exec(src), `${rel} contains sub-12px text class`).toBeNull();
    }
    // Step 3: no all-caps banner titles in KitBanner or ChangeSet plan banners
    const bannerSrc = fs.readFileSync(path.join(CLIENT_SRC, 'components/kit/KitBanner.tsx'), 'utf8');
    expect(bannerSrc).not.toContain('uppercase');
    const changeSetSrc = fs.readFileSync(path.join(CLIENT_SRC, 'pages/ChangeSet.tsx'), 'utf8');
    expect(changeSetSrc).not.toMatch(/plan-banner-[^>]*uppercase/);
  });

  it('T3 & Nit 3: good StatusBadge uses Navy text on success-subtle with semantic Check icon, and --chart-seq-1..8 ramps are monotonic', () => {
    const uiSrc = fs.readFileSync(path.join(CLIENT_SRC, 'components/ui.tsx'), 'utf8');
    const toneBlock = uiSrc.slice(uiSrc.indexOf('const toneClass'), uiSrc.indexOf('export function StatusBadge'));
    const badgeBlock = uiSrc.slice(uiSrc.indexOf('const toneClass'), uiSrc.indexOf('export function PageHeader'));
    expect(toneBlock).toContain("good: 'bg-success-subtle text-foreground border-success-line'");
    expect(toneBlock).not.toContain('text-success');
    expect(badgeBlock).toContain('status-badge-icon-good');
    expect(badgeBlock).toContain('status-badge-clock');

    const themeCss = fs.readFileSync(path.join(CLIENT_SRC, 'styles/command-center-theme.css'), 'utf8');
    const lightBlock = themeCss.slice(themeCss.indexOf(':root {'), themeCss.indexOf(':root.dark {'));
    const darkBlock = themeCss.slice(themeCss.indexOf(':root.dark {'), themeCss.indexOf('@theme inline {'));
    for (const [label, block] of [
      ['light', lightBlock],
      ['dark', darkBlock],
    ] as const) {
      const pcts: number[] = [];
      for (let i = 1; i <= 7; i++) {
        const m = new RegExp(`--chart-seq-${i}:[^;]*?(\\d+)%`).exec(block);
        expect(m, `${label} --chart-seq-${i} must have percentage stop`).not.toBeNull();
        pcts.push(Number(m![1]));
      }
      for (let i = 1; i < pcts.length; i++) {
        expect(pcts[i], `${label} --chart-seq-${i + 1} > --chart-seq-${i}`).toBeGreaterThan(pcts[i - 1]);
      }
    }
  });
});
