import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ADMIN_RECIPES,
  ADMIN_RECIPE_TOPICS,
  getAdminRecipe,
  listAdminRecipeSummaries,
  searchAdminRecipes,
  type AdminRecipeTopic,
} from './admin-recipes';

const REPO_ROOT = resolve(import.meta.dirname, '../../../../');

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
  it('covers all 11 required topics with non-empty fields, >=2 terminal_steps, and >=1 doc_links', () => {
    expect(ADMIN_RECIPE_TOPICS).toHaveLength(11);
    expect(ADMIN_RECIPES).toHaveLength(11);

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

    expect(listAdminRecipeSummaries()).toHaveLength(11);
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
  });
});
