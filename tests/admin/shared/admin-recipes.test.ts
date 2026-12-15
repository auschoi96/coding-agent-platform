import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyEditInputsAndDiff } from '@app/server/input-edits';
import {
  ADMIN_RECIPES,
  ADMIN_RECIPE_TOPICS,
  getAdminRecipe,
  listAdminRecipeSummaries,
  searchAdminRecipes,
  type AdminRecipeTopic,
} from '@app/shared/admin-recipes';

const REPO_ROOT = resolve(process.cwd(), '../../..');

function extractMarkdownHeadings(markdown: string): string[] {
  const headings: string[] = [];
  let inFence = false;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^#{1,6}\s+(.+?)\s*#*$/.exec(trimmed);
    if (m) {
      headings.push(m[1].trim());
    }
  }
  return headings;
}

describe('shared/admin-recipes catalog & doc-link contract', () => {
  it('covers all 12 required topics with non-empty fields, >=2 terminal_steps, and >=1 doc_links', () => {
    expect(ADMIN_RECIPE_TOPICS).toHaveLength(12);
    expect(ADMIN_RECIPES).toHaveLength(12);

    const seen = new Set<string>();
    for (const topic of ADMIN_RECIPE_TOPICS) {
      const recipe = getAdminRecipe(topic);
      expect(seen.has(topic)).toBe(false);
      seen.add(topic);

      expect(recipe.topic).toBe(topic);
      expect(recipe.title.trim().length).toBeGreaterThan(5);
      expect(recipe.summary.trim().length).toBeGreaterThan(10);
      expect(recipe.why_terminal_or_release.trim().length).toBeGreaterThan(15);
      expect(recipe.who_can_run.trim().length).toBeGreaterThan(3);
      expect(recipe.terminal_steps.length).toBeGreaterThanOrEqual(2);
      for (const step of recipe.terminal_steps) {
        expect(step.trim().length).toBeGreaterThan(10);
      }
      expect(recipe.doc_links.length).toBeGreaterThanOrEqual(1);
    }

    expect(listAdminRecipeSummaries()).toHaveLength(12);
  });

  it('verifies EVERY doc_links path and heading resolves to a real file and markdown heading in the repo', () => {
    const fileHeadingsCache = new Map<string, string[]>();

    for (const recipe of ADMIN_RECIPES) {
      for (const link of recipe.doc_links) {
        expect(link.path).not.toMatch(/^\/|\.\./);
        const absPath = resolve(REPO_ROOT, link.path);
        let headings = fileHeadingsCache.get(absPath);
        if (!headings) {
          const content = readFileSync(absPath, 'utf8');
          headings = extractMarkdownHeadings(content);
          fileHeadingsCache.set(absPath, headings);
        }
        expect(headings, `${recipe.topic}: doc_links heading "${link.heading}" not found in ${link.path}`).toContain(
          link.heading
        );
      }
    }
  });

  it('matches expected recipes for representative admin keyword queries', () => {
    const cases: Array<{ query: string; expectedTop: AdminRecipeTopic }> = [
      { query: 'what is a change set and what does approve authorize', expectedTop: 'how_change_sets_work' },
      { query: 'Explain how a change set works, in plain words', expectedTop: 'how_change_sets_work' },
      { query: 'add a model', expectedTop: 'add_governed_model' },
      { query: 'rate limit', expectedTop: 'change_rate_limits' },
      { query: 'strict tier', expectedTop: 'policy_tiers' },
      { query: 'spend limit', expectedTop: 'smart_defaults_and_spend_limits' },
      { query: 'external provider', expectedTop: 'external_provider' },
      { query: 'tracing', expectedTop: 'mlflow_tracing' },
      { query: 'system.ai', expectedTop: 'restrict_system_ai' },
      { query: 'change backing model fallback', expectedTop: 'change_backing_model' },
      { query: 'add command center viewer group', expectedTop: 'command_center_code_or_viewers' },
      { query: 'bump claude_code version pin', expectedTop: 'client_version_pins' },
      { query: 'permanently remove model service', expectedTop: 'remove_model_service' },
    ];

    for (const { query, expectedTop } of cases) {
      const results = searchAdminRecipes(query);
      expect(results.length, `expected search match for "${query}"`).toBeGreaterThan(0);
      expect(results[0]?.topic, `query "${query}"`).toBe(expectedTop);
    }

    expect(searchAdminRecipes('')).toEqual([]);
    expect(searchAdminRecipes('   !!!   ')).toEqual([]);
    expect(() => getAdminRecipe('nonexistent_topic' as AdminRecipeTopic)).toThrow(/Unknown admin recipe topic/);

    const howRecipe = getAdminRecipe('how_change_sets_work');
    expect(howRecipe.terminal_steps[0]).toContain('you propose one or more changes to the kit');
    expect(howRecipe.terminal_steps[0]).not.toContain('you propose one change to the kit');
  });

  it('references only real repository paths in terminal_steps', () => {
    const pathPattern = /\b((?:bundles|config|docs|evals|infra|ops|policies|skills)\/[A-Za-z0-9_.*<>/-]+)/g;

    const checked: string[] = [];
    for (const recipe of ADMIN_RECIPES) {
      for (const step of recipe.terminal_steps) {
        for (const match of step.matchAll(pathPattern)) {
          const raw = match[1].replace(/[.,:;)`'"]+$/, '');
          // Skip glob wildcards or placeholder-leading template filenames like <model>.json.tftpl (never skip model_services_<env>.yml!)
          if (raw.includes('*') || /(^|\/)<[a-z_-]+>\.[^/]+$/.test(raw)) continue;
          const concrete = raw.replace(/<env>/g, 'dev');
          if (concrete.includes('<')) continue;
          const full = resolve(REPO_ROOT, concrete);
          expect(existsSync(full), `Missing repo path "${raw}" (checked "${concrete}") in ${recipe.topic}`).toBe(true);
          checked.push(concrete);
        }
      }
    }
    expect(checked.length).toBeGreaterThanOrEqual(8);
  });

  it('pins who_can_run roles across all 11 recipes (A1)', () => {
    const roles = Object.fromEntries(ADMIN_RECIPES.map((r) => [r.topic, r.who_can_run]));
    expect(roles.add_governed_model).toBe('workspace admin + cap-ci release');
    expect(roles.change_backing_model).toBe('workspace admin + cap-ci release');
    expect(roles.change_rate_limits).toBe('workspace admin + cap-ci release');
    expect(roles.restrict_system_ai).toBe('Metastore Admin');
    expect(roles.external_provider).toBe('workspace admin + cap-ci release');
    expect(roles.smart_defaults_and_spend_limits).toBe(
      'Databricks Account Admin (for budget) + workspace admin (for config)'
    );
    expect(roles.policy_tiers).toBe('workspace admin + MDM admin (for per-machine scoping)');
    expect(roles.mlflow_tracing).toBe('workspace admin (SQL function + grant) + MDM admin');
    expect(roles.command_center_code_or_viewers).toBe('workspace admin + cap-ci release');
    expect(roles.client_version_pins).toBe('workspace admin + cap-ci release (+ MDM admin if using MDM)');
    expect(roles.remove_model_service).toBe('workspace admin + cap-ci release');
  });

  it('pins every required change.md accuracy caveat (A2-A9)', () => {
    // Rate-limit recipe: propose_draft_edit_inputs creates bundles.core.user_requests_per_minute even when absent
    // (input-edits.ts allowCreateLeaf / allowCreateParents); never claim the leaf must already exist.
    const rateLimits = getAdminRecipe('change_rate_limits');
    const rateLimitsAlt = rateLimits.in_app_alternatives.join(' ');
    expect(rateLimitsAlt).toContain('propose_draft_edit_inputs');
    expect(rateLimitsAlt).toContain('bundles.core.user_requests_per_minute');
    expect(rateLimitsAlt).toContain('even when not present yet');
    expect(rateLimitsAlt).not.toMatch(/only if\b.*already/i);
    expect(rateLimitsAlt).not.toContain('already in your');
    expect(rateLimitsAlt).not.toContain('if `cap-deploy` runs `bundles/core` on apply');

    const pins = getAdminRecipe('client_version_pins');
    expect(pins.in_app_alternatives.join(' ')).toContain(
      'Only if `bundles.evals.claude_code_version` or `bundles.evals.codex_version` is already in your `kit.yaml`'
    );
    expect(pins.in_app_alternatives.join(' ')).toContain('otherwise use the terminal recipe');

    // A3: change_backing_model shared file reaches every environment; stage via new service + side-by-side path + zero recreate lines (A2)
    const backing = getAdminRecipe('change_backing_model');
    expect(backing.terminal_steps.join(' ')).toContain('shared, so changing a service there reaches every environment');
    expect(backing.terminal_steps.join(' ')).toContain('to stage first, add a new service');
    expect(backing.terminal_steps.join(' ')).toContain('zero recreate lines, which would drop grants');
    expect(backing.terminal_steps.join(' ')).toContain('add_governed_model');
    expect(backing.terminal_steps.join(' ')).toContain('measure it first');
    expect(backing.terminal_steps.join(' ')).toContain('propose_draft_set_harness_models');
    expect(backing.terminal_steps.join(' ')).toContain('propose_draft_kill_model_service');

    // A1 caveat: rate-limit readback key
    expect(rateLimits.terminal_steps.join(' ')).toContain('RATE_LIMIT_KEY_USER_DEFAULT');

    // A4: restrict_system_ai not done or tested; plan to rehearse; no invented step 4; Genie One MCP revoke warning
    const sysAi = getAdminRecipe('restrict_system_ai');
    expect(sysAi.terminal_steps.join(' ')).toContain(
      'not been done or tested on system.ai; treat it as a plan to rehearse'
    );
    expect(sysAi.terminal_steps.join(' ')).toContain('Genie One MCP server unless it is explicitly re-granted');
    expect(sysAi.terminal_steps.join(' ')).not.toContain('Test with a non-admin developer account');

    // A6 caveat: external_provider untested in the kit (gap 66)
    const extProv = getAdminRecipe('external_provider');
    expect(extProv.why_terminal_or_release).toContain('untested in the kit (gap 66)');

    // A6: add_governed_model cap-ci ownership for good (gap 46)
    const addModel = getAdminRecipe('add_governed_model');
    expect(addModel.terminal_steps.join(' ')).toContain('owned by cap-ci for good (gap 46)');

    // A7: smart_defaults untested in the kit
    const smart = getAdminRecipe('smart_defaults_and_spend_limits');
    expect(smart.terminal_steps.join(' ')).toContain('untested in the kit');

    // A8: mlflow_tracing prompts and responses in full
    const tracing = getAdminRecipe('mlflow_tracing');
    expect(tracing.terminal_steps.join(' ')).toContain('prompts and responses in full');

    // A9: remove_model_service explicit yes & kill switch after apply (not immediately)
    const remove = getAdminRecipe('remove_model_service');
    expect(remove.terminal_steps.join(' ')).toContain("only after the admin's explicit yes");
    expect(remove.in_app_alternatives.join(' ')).toContain('after the change set is applied');
    expect(remove.in_app_alternatives.join(' ')).not.toContain('immediately');
  });

  it('agrees with server/input-edits.ts that setting bundles.core.user_requests_per_minute creates missing parent and leaf', () => {
    const rateLimits = getAdminRecipe('change_rate_limits');
    const alt = rateLimits.in_app_alternatives.join(' ');
    expect(alt).not.toMatch(/must (?:already )?exist|already in your/i);
    expect(alt).toContain('propose_draft_edit_inputs');
    expect(alt).toContain('bundles.core.user_requests_per_minute');

    const applied = applyEditInputsAndDiff(
      {
        kitDoc: { catalog: 'test_cat', bundles: { admin: { allow_eval_launch: 'true' } } },
        kitYamlHasComments: false,
        killSwitchDoc: null,
      },
      [
        {
          file: 'kit.yaml',
          op: 'set',
          path: ['bundles', 'core', 'user_requests_per_minute'],
          value: '360',
        },
      ]
    );
    expect(applied.diffLines).toEqual([
      {
        file: 'kit.yaml',
        path: 'bundles.core.user_requests_per_minute',
        op: 'set',
        oldValue: null,
        newValue: '360',
        accessImpact: false,
      },
    ]);
    expect(applied.touchesAccess).toBe(false);
  });
});
