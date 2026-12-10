import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { REDIRECTING_PATHS } from '../client/src/lib/navigation';
import {
  ASSISTANT_EMPTY_STATE_LEAD,
  FIRST_TIMER_STARTER_PROMPTS,
  GETTING_STARTED_ITEMS_META,
  GETTING_STARTED_UI_COPY,
  GLOSSARY_TERMS,
  HELP_MENU_UI_COPY,
  OPERATIONAL_STARTER_PROMPTS,
  PAGE_PLAIN_COPY,
  TOUR_STOPS,
  TOUR_UI_COPY,
  WELCOME_CARDS,
  buildTourGuidePromptSection,
  formatChecklistProgress,
  formatCompletedToggle,
  formatTourStepIndicator,
} from './tour-content';

export function stripInlineCodeSpans(input: string): string {
  return input.replace(/`[^`]*`/g, ' ');
}

const INTERNAL_PRODUCT_NAME = ['Is', 'aac'].join('');

const BANNED_PROSE_RULES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: 'ticket number (#123)', pattern: /#\d+/ },
  { name: 'milestone label (M1..M99)', pattern: /\bM\d+\b/ },
  { name: 'PR milestone label (PR-*)', pattern: /\bPR-\w+/ },
  { name: 'Release letter label (Release A..Z)', pattern: /\bRelease [A-Z]\b/ },
  { name: 'gap register reference (gap 29)', pattern: /\bgap\s+\d+\b/i },
  { name: 'internal product name', pattern: new RegExp(`\\b${INTERNAL_PRODUCT_NAME}\\b`, 'i') },
  { name: 'internal CLI/SP name cap-*', pattern: /\bcap-(?:deploy|ci|eval|evals|trial|probe|[a-z0-9_-]+)\b/i },
  { name: 'internal schema name cap_*', pattern: /\bcap_(?:obs|evals|ops|gateway|traces|assistant)\b/i },
  { name: 'internal table prefix harbor_*', pattern: /\bharbor_[a-z0-9_]*/i },
  { name: 'unexplained acronym OBO', pattern: /\bOBO\b/ },
  { name: 'unexplained acronym SCIM', pattern: /\bSCIM\b/ },
  { name: 'internal tool name Terraform', pattern: /\bTerraform\b/i },
  { name: 'internal acronym DABs', pattern: /\bDABs?\b/ },
  { name: 'internal library acronym SWR', pattern: /\bSWR\b/ },
  { name: 'quickstart section pointer', pattern: /quickstart section/i },
];

export function findBannedProseViolations(rawText: string): string[] {
  const prose = stripInlineCodeSpans(rawText);
  const hits: string[] = [];
  for (const rule of BANNED_PROSE_RULES) {
    const match = rule.pattern.exec(prose);
    if (match) {
      hits.push(`${rule.name}: "${match[0]}"`);
    }
  }
  return hits;
}

function collectStringLeaves(node: unknown, prefix: string, out: Array<{ path: string; value: string }>): void {
  if (typeof node === 'string') {
    out.push({ path: prefix, value: node });
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((item, idx) => collectStringLeaves(item, `${prefix}[${idx}]`, out));
    return;
  }
  if (typeof node === 'object' && node !== null) {
    for (const [k, v] of Object.entries(node)) {
      collectStringLeaves(v, prefix ? `${prefix}.${k}` : k, out);
    }
  }
}

describe('shared/tour-content — canonical structure & tour stop invariants', () => {
  it('defines the 4 welcome value cards aligned with start-here.md, each with a "so that" benefit clause', () => {
    expect(WELCOME_CARDS.map((c) => c.title)).toEqual(['Control', 'Cost you can see', 'Safety', 'Evidence']);
    for (const card of WELCOME_CARDS) {
      expect(card.description.trim().length).toBeGreaterThan(20);
      expect(card.description).toMatch(/\bso that\b/);
      expect(card.iconKey.trim().length).toBeGreaterThan(0);
    }
  });

  it('defines all 9 tour stops with non-empty fields, "empty on a new install" framing, and unique data-tour targets', () => {
    expect(TOUR_STOPS.map((s) => s.id)).toEqual([
      'value',
      'overview',
      'fleet',
      'models',
      'evals',
      'benchmarks',
      'changes',
      'deployments',
      'assistant',
    ]);
    expect(TOUR_STOPS.find((s) => s.id === 'overview')?.route).toBe('/usage');

    // Every tour stop must target a canonical non-redirecting route so GuidedTour never loops.
    for (const stop of TOUR_STOPS) {
      if (stop.route) {
        const pathname = stop.route.split('?')[0].split('#')[0];
        expect(
          REDIRECTING_PATHS.has(pathname),
          `TOUR_STOPS["${stop.id}"].route "${stop.route}" targets redirecting path "${pathname}"`
        ).toBe(false);
      }
    }

    const targets = new Set<string>();
    for (const stop of TOUR_STOPS) {
      expect(stop.title.trim().length, `${stop.id}: title`).toBeGreaterThan(0);
      expect(stop.whatItShows.trim().length, `${stop.id}: whatItShows`).toBeGreaterThan(0);
      expect(stop.whyItMatters.trim().length, `${stop.id}: whyItMatters`).toBeGreaterThan(0);
      expect(stop.oneThingToDo.trim().length, `${stop.id}: oneThingToDo`).toBeGreaterThan(0);
      expect(stop.emptyMeans.trim().length, `${stop.id}: emptyMeans`).toBeGreaterThan(0);
      expect(stop.emptyMeans, `${stop.id}: emptyMeans pattern`).toMatch(
        /^This is empty on a new install because .+; it fills in after you .+\.$/
      );
      expect(stop.targetSelector).toBe(`[data-tour="${stop.id}"]`);
      expect(targets.has(stop.targetSelector), `duplicate targetSelector ${stop.targetSelector}`).toBe(false);
      targets.add(stop.targetSelector);

      if (stop.id === 'assistant') {
        expect(stop.opensDrawer).toBe(true);
        expect(stop.route).toBeNull();
      } else {
        expect(stop.opensDrawer).toBe(false);
        expect(stop.route).toMatch(/^\//);
      }
    }
    expect(targets.size).toBe(9);
  });

  it('defines all 7 Getting Started checklist items and starter prompts', () => {
    expect(FIRST_TIMER_STARTER_PROMPTS).toEqual(['Give me a tour', 'What can I do here?', 'What should I do first?']);

    expect(GETTING_STARTED_ITEMS_META.map((i) => i.id)).toEqual([
      'install_healthy',
      'model_access_set',
      'first_benchmark_added',
      'baseline_accepted',
      'developer_connected',
      'assistant_tried',
      'secret_expiry_recorded',
    ]);

    for (const item of GETTING_STARTED_ITEMS_META) {
      expect(item.title.trim().length).toBeGreaterThan(0);
      expect(item.whyItMatters.trim().length).toBeGreaterThan(0);
      expect(item.actionLabel.trim().length).toBeGreaterThan(0);
      expect(item.actionPath.startsWith('/')).toBe(true);
      expect(['route', 'assistant']).toContain(item.actionKind);
    }
  });

  it('renders buildTourGuidePromptSection from the shared constants and states the UI tour & approval boundaries', () => {
    const section = buildTourGuidePromptSection();
    expect(section).toContain('never starts a tour by itself');
    expect(section).toContain('never approves or applies changes');
    for (const card of WELCOME_CARDS) {
      expect(section).toContain(card.title);
    }
    for (const stop of TOUR_STOPS) {
      expect(section).toContain(stop.title);
      expect(section).toContain(stop.whatItShows);
    }
  });
});

describe('shared/tour-content — plain-language prose lint (zero internal jargon outside code spans)', () => {
  it('scans every user-facing string across WELCOME_CARDS, TOUR_STOPS, PAGE_PLAIN_COPY, GLOSSARY_TERMS, GETTING_STARTED_ITEMS_META, FIRST_TIMER_STARTER_PROMPTS, and buildTourGuidePromptSection', () => {
    const entries: Array<{ path: string; value: string }> = [];

    WELCOME_CARDS.forEach((c, idx) => {
      entries.push({ path: `WELCOME_CARDS[${idx}].title`, value: c.title });
      entries.push({ path: `WELCOME_CARDS[${idx}].description`, value: c.description });
    });

    TOUR_STOPS.forEach((s, idx) => {
      entries.push({ path: `TOUR_STOPS[${idx}].title`, value: s.title });
      entries.push({ path: `TOUR_STOPS[${idx}].whatItShows`, value: s.whatItShows });
      entries.push({ path: `TOUR_STOPS[${idx}].whyItMatters`, value: s.whyItMatters });
      entries.push({ path: `TOUR_STOPS[${idx}].oneThingToDo`, value: s.oneThingToDo });
      entries.push({ path: `TOUR_STOPS[${idx}].emptyMeans`, value: s.emptyMeans });
    });

    collectStringLeaves(PAGE_PLAIN_COPY, 'PAGE_PLAIN_COPY', entries);
    collectStringLeaves(GLOSSARY_TERMS, 'GLOSSARY_TERMS', entries);

    GETTING_STARTED_ITEMS_META.forEach((item, idx) => {
      entries.push({ path: `GETTING_STARTED_ITEMS_META[${idx}].title`, value: item.title });
      entries.push({ path: `GETTING_STARTED_ITEMS_META[${idx}].whyItMatters`, value: item.whyItMatters });
      entries.push({ path: `GETTING_STARTED_ITEMS_META[${idx}].actionLabel`, value: item.actionLabel });
    });

    FIRST_TIMER_STARTER_PROMPTS.forEach((prompt, idx) => {
      entries.push({ path: `FIRST_TIMER_STARTER_PROMPTS[${idx}]`, value: prompt });
    });

    OPERATIONAL_STARTER_PROMPTS.forEach((prompt, idx) => {
      entries.push({ path: `OPERATIONAL_STARTER_PROMPTS[${idx}]`, value: prompt });
    });

    entries.push({ path: 'ASSISTANT_EMPTY_STATE_LEAD', value: ASSISTANT_EMPTY_STATE_LEAD });
    collectStringLeaves(TOUR_UI_COPY, 'TOUR_UI_COPY', entries);
    collectStringLeaves(GETTING_STARTED_UI_COPY, 'GETTING_STARTED_UI_COPY', entries);
    collectStringLeaves(HELP_MENU_UI_COPY, 'HELP_MENU_UI_COPY', entries);
    entries.push({ path: 'formatChecklistProgress(3, 7)', value: formatChecklistProgress(3, 7) });
    entries.push({ path: 'formatCompletedToggle(3)', value: formatCompletedToggle(3) });
    entries.push({ path: 'formatTourStepIndicator(1, 8)', value: formatTourStepIndicator(1, 8) });

    entries.push({ path: 'buildTourGuidePromptSection()', value: buildTourGuidePromptSection() });

    expect(entries.length).toBeGreaterThan(100);

    const failures: string[] = [];
    for (const entry of entries) {
      const violations = findBannedProseViolations(entry.value);
      for (const v of violations) {
        failures.push(`${entry.path} -> ${v}`);
      }
    }

    expect(failures).toEqual([]);
  });

  it('catches every banned internal jargon token in prose while allowing backtick code spans', () => {
    expect(findBannedProseViolations('Fix tracked in #203')).not.toEqual([]);
    expect(findBannedProseViolations('Added in M17 and PR-J1 during Release K')).toHaveLength(3);
    expect(findBannedProseViolations(`Matches ${INTERNAL_PRODUCT_NAME} parity`)).toEqual([
      `internal product name: "${INTERNAL_PRODUCT_NAME}"`,
    ]);
    expect(
      findBannedProseViolations(`Matches ${INTERNAL_PRODUCT_NAME} parity via cap-deploy and cap-probe`)
    ).not.toEqual([]);
    expect(findBannedProseViolations('Reads cap_obs, cap_evals, cap_ops, cap_gateway, and harbor_trials')).not.toEqual(
      []
    );
    expect(findBannedProseViolations('Uses OBO, SCIM, Terraform, DABs, and SWR caching')).toHaveLength(5);
    expect(findBannedProseViolations('No secret recorded yet (see quickstart section 9).')).not.toEqual([]);
    expect(findBannedProseViolations('Not in audit log (gap 29).')).not.toEqual([]);

    // Inline code spans (`cap-admin`, `ug`) are permitted when referring to literal app/command names.
    expect(findBannedProseViolations('Open the app named `cap-admin` or run `ug configure`.')).toEqual([]);
  });

  it('has non-empty title, subtitle, and empty-state copy for every page in PAGE_PLAIN_COPY (C2)', () => {
    const pageLeaves: Array<{ path: string; value: string }> = [];
    collectStringLeaves(PAGE_PLAIN_COPY, 'PAGE_PLAIN_COPY', pageLeaves);
    expect(pageLeaves.length).toBeGreaterThan(20);

    for (const [pageKey, rawCopy] of Object.entries(PAGE_PLAIN_COPY)) {
      const pageCopy = rawCopy as { title: string; subtitle: string; emptyState: string };
      expect(pageCopy.title.trim().length, `PAGE_PLAIN_COPY.${pageKey}.title`).toBeGreaterThan(0);
      expect(pageCopy.subtitle.trim().length, `PAGE_PLAIN_COPY.${pageKey}.subtitle`).toBeGreaterThan(0);
      expect(pageCopy.emptyState.trim().length, `PAGE_PLAIN_COPY.${pageKey}.emptyState`).toBeGreaterThan(0);
    }

    for (const leaf of pageLeaves) {
      expect(leaf.value.trim().length, `${leaf.path} must be non-empty`).toBeGreaterThan(0);
    }
  });

  it('verifies every docs/*.md file and section heading referenced in shared/tour-content.ts exists in the repo', () => {
    const repoRoot = path.resolve(__dirname, '../../../..');
    const tourContentPath = path.resolve(__dirname, './tour-content.ts');
    const source = fs.readFileSync(tourContentPath, 'utf8');

    // Match every `docs/<file>.md` reference, optionally followed by `section "<heading>"`
    const docRefPattern = /`?(docs\/[a-zA-Z0-9_/-]+\.md)`?(?:\s+section\s+"([^"]+)")?/g;
    const matches = Array.from(source.matchAll(docRefPattern));
    expect(matches.length).toBeGreaterThan(0);

    for (const match of matches) {
      const relDocPath = match[1];
      const sectionHeading = match[2];
      const absDocPath = path.resolve(repoRoot, relDocPath);
      expect(fs.existsSync(absDocPath), `Referenced doc file does not exist: ${relDocPath}`).toBe(true);

      if (sectionHeading) {
        const docContent = fs.readFileSync(absDocPath, 'utf8');
        const escaped = sectionHeading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const headingRegex = new RegExp(`^#{1,6}\\s+${escaped}\\s*$`, 'im');
        expect(headingRegex.test(docContent), `Referenced heading "${sectionHeading}" not found in ${relDocPath}`).toBe(
          true
        );
      }
    }
  });

  it('matches the real "Promote to Baseline" button label on the Evals page (L1)', () => {
    const evalsStop = TOUR_STOPS.find((s) => s.id === 'evals');
    expect(evalsStop).toBeDefined();
    expect(evalsStop?.oneThingToDo).toContain('Promote to Baseline');

    const evalsSrc = fs.readFileSync(path.resolve(import.meta.dirname, '../client/src/pages/Evals.tsx'), 'utf8');
    expect(evalsSrc).toContain('Promote to Baseline');
  });

  it('pins the 5-step change-set help copy, exact button names, honest Check step, and all 13 next-step states', () => {
    const cs = PAGE_PLAIN_COPY.changeSets;
    expect(cs.howItWorks.steps.map((s) => s.id)).toEqual(['draft', 'plan', 'approve', 'apply', 'check']);
    expect(cs.howItWorks.steps.map((s) => s.title)).toEqual(['Draft', 'Plan', 'Approve', 'Apply', 'Check']);
    for (const step of cs.howItWorks.steps) {
      expect(step.who.trim().length).toBeGreaterThan(0);
      expect(step.summary).toContain('Next:');
      expect(step.summary).not.toMatch(/nightly drift check/i);
    }
    expect(cs.howItWorks.steps[0].summary).toBe(
      'You propose one or more changes to the kit. The app writes your proposal as files in a draft change set. Next: open the draft and click Plan.'
    );
    expect(cs.howItWorks.steps[1].summary).toContain('the list of changes (the envelope)');
    expect(cs.howItWorks.steps[2].summary).toContain('Approve plan');
    expect(cs.howItWorks.steps[4].summary).toBe(
      'After each stage, `cap-ci` plans that stage again and records the result in the Job run. Next: nothing more to do. Open the Changes log for the record.'
    );
    expect(cs.howItWorks.steps[4].summary).not.toContain('click Plan');

    expect(Object.keys(cs.nextStep).sort()).toEqual([
      'applied',
      'applying',
      'approval_expired',
      'approved',
      'approved_older',
      'drafted',
      'failed',
      'not_approvable',
      'plan_expired',
      'planned',
      'planning',
      'stale',
      'unreadable',
      'upgrade',
    ]);
    for (const [key, line] of Object.entries(cs.nextStep)) {
      expect(line, `nextStep.${key} must end with Next: guidance`).toContain('Next:');
      expect(line, `nextStep.${key} must not name paused nightly drift check`).not.toMatch(/drift check/i);
    }
    expect(cs.nextStep.applying).toContain('may blink');
    expect(cs.nextStep.applying).not.toMatch(/\bwill blink\b/i);
  });

  it('N-1: pins Start a change copy, routes, tabs, and every Next: control verbatim on its target page', () => {
    const start = PAGE_PLAIN_COPY.changeSets.startChangeSet;
    expect(start.buttonLabel).toBe('Start a change');
    expect(start.emptyStateBody).toContain('Click Start a change to pick what you want to change.');
    expect(start.dialogTitle).toBe('What do you want to change?');
    expect(start.rows).toHaveLength(6);
    expect(start.outsideRows).toHaveLength(2);
    expect(start.assistantRow.unavailableSummary).toContain("The assistant isn't available to you here");
    expect(start.assistantRow.availableSummary).toContain('Turn eval launches from the app on or off');
    expect(start.assistantRow.unavailableSummary).toContain('turning eval launches from the app on or off');
    expect(start.assistantRow.prefillPrompt).toContain('turn eval launches from the app on or off');
    expect(start.assistantRow.manualLine).toContain('`kit-admin`');
    expect(start.assistantRow.manualLine).toContain('`cap-draft-change`');
    expect(start.assistantRow.manualLine).toContain('`edit_inputs`');
    expect(start.assistantRow.manualLine).toContain('docs/admin-playbook.md');
    expect(start.outsideRows[0].summary).toContain('`cap-bootstrap-<release>`');
    expect(start.outsideRows[0].summary).toContain('click Run all');
    expect(start.outsideRows[0].linkLabel).toBe('Check installed release');
    expect(start.outsideRows[0].linkTo).toBe('/changes?view=deployments');

    const appRoot = path.resolve(import.meta.dirname, '..');
    const repoRoot = path.resolve(appRoot, '../../..');
    const appSource = fs.readFileSync(path.join(appRoot, 'client/src/App.tsx'), 'utf8');
    const partsSource = fs.readFileSync(path.join(appRoot, 'client/src/pages/Parts.tsx'), 'utf8');
    const addModelSource = fs.readFileSync(path.join(appRoot, 'client/src/components/AddModelServiceForm.tsx'), 'utf8');
    const skillsUploadSource = fs.readFileSync(
      path.join(appRoot, 'client/src/components/SkillsUploadCard.tsx'),
      'utf8'
    );
    const benchmarksSource = fs.readFileSync(path.join(appRoot, 'client/src/pages/Benchmarks.tsx'), 'utf8');
    const evalsSource = fs.readFileSync(path.join(appRoot, 'client/src/pages/Evals.tsx'), 'utf8');
    const changeSetSource = fs.readFileSync(path.join(appRoot, 'client/src/pages/ChangeSet.tsx'), 'utf8');
    const bootstrapSource = fs.readFileSync(path.join(repoRoot, 'ops/bootstrap.py'), 'utf8');

    const partsBundle = `${partsSource}\n${addModelSource}\n${skillsUploadSource}`;

    // Verify every guided route and footer link resolves to a real route in App.tsx (and real ?tab= in Parts.tsx or valid ?view=).
    const allLinks = [
      ...start.rows.map((r) => ({ label: r.id, to: r.to })),
      ...start.outsideRows.filter((r) => r.linkTo).map((r) => ({ label: r.id, to: r.linkTo! })),
    ];
    for (const { label, to } of allLinks) {
      const [pathname, query] = to.split('?');
      expect(appSource, `route "${pathname}" for "${label}" must exist in App.tsx`).toContain(`path: '${pathname}'`);
      expect(REDIRECTING_PATHS.has(pathname), `link "${to}" for "${label}" must not target a redirect`).toBe(false);
      if (query) {
        const params = new URLSearchParams(query);
        const tab = params.get('tab');
        const view = params.get('view');
        expect(tab || view, `expected ?tab= or ?view= query on ${to}`).toBeTruthy();
        if (tab) {
          if (pathname === '/evals' && view === 'benchmarks') {
            expect(benchmarksSource, `tab "${tab}" for "${label}" must exist in Benchmarks.tsx`).toContain(
              `value="${tab}"`
            );
          } else {
            expect(partsSource, `tab "${tab}" for "${label}" must exist in Parts.tsx`).toContain(`id: '${tab}'`);
          }
        }
      }
    }

    // Verify every row & footer row includes Next: and every named control exists verbatim on its target page.
    const rowControls: Record<string, { targetSource: string; controls: string[] }> = {
      models: {
        targetSource: partsBundle,
        controls: ['Add model', 'Turn off', 'Roll back to an earlier version'],
      },
      harnesses: {
        targetSource: partsBundle,
        controls: ['Edit model access', 'Edit harnesses', 'Edit models', 'Edit settings', 'Offer system.ai model'],
      },
      mcp: {
        targetSource: partsBundle,
        controls: ['Add tool', 'Kill MCP server', 'Roll back'],
      },
      skills: {
        targetSource: partsBundle,
        controls: ['Edit enabled skills'],
      },
      benchmarks: {
        targetSource: benchmarksSource,
        controls: ['Draft Change in Databricks'],
      },
      evals: {
        targetSource: evalsSource,
        controls: ['Promote to Baseline'],
      },
    };

    for (const row of start.rows) {
      expect(row.summary, `row ${row.id} must include Next:`).toContain('Next:');
      const nextClause = row.summary.slice(row.summary.indexOf('Next:'));
      const spec = rowControls[row.id];
      expect(spec, `missing control-existence mapping for row ${row.id}`).toBeDefined();
      for (const control of spec.controls) {
        expect(nextClause, `row ${row.id} Next: should name "${control}"`).toContain(control);
        expect(spec.targetSource, `control "${control}" must exist verbatim on target page for ${row.id}`).toContain(
          control
        );
      }
    }

    // Row 7 (assistant available & unavailable Next: controls)
    expect(start.assistantRow.availableSummary).toContain('Next:');
    expect(start.assistantRow.availableSummary).toContain(`click ${start.assistantRow.buttonLabel}`);
    expect(start.assistantRow.unavailableSummary).toContain('Next:');
    expect(start.assistantRow.unavailableSummary).toContain('click Plan');
    expect(changeSetSource).toContain('Plan');

    // Footer rows (upgrade notebook + admin playbook / kit-admin)
    for (const row of start.outsideRows) {
      expect(row.summary, `footer row ${row.id} must include Next:`).toContain('Next:');
    }
    expect(bootstrapSource).toContain('Run all');
    expect(fs.existsSync(path.join(repoRoot, 'docs/admin-playbook.md'))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, '.agents/skills/kit-admin/SKILL.md'))).toBe(true);
  });

  it('O-1: pins Value business-value headline copy with honest est. list cost label and zero hours-saved claims', () => {
    const headline = PAGE_PLAIN_COPY.value.headline;
    expect(headline.label).toBe('Engineering value');
    expect(headline.emptyTitle).toBe('No measured engineering outcome yet.');
    expect(headline.emptyBody).toContain('est. list cost per solved task');
    expect(headline.emptyBody).not.toMatch(/hours saved/i);
    expect(headline.emptyCtaLabel).toBe('Create benchmark');
  });
});
