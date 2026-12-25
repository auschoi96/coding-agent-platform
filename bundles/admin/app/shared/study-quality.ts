import type { StudySpecRevision } from './study-types';

const normalized = (s: string) => s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const placeholder = /^(?:tbd|todo|n\/a|unknown|placeholder|to be (?:decided|defined|determined))\.?$/;

// Check new proposals before the model returns them. Existing approved
// benchmarks remain unchanged and receive review notes only.
export function checkDesignIssue(description: string, verify: string, fail: string) {
  const fields = [description, verify, fail].map(normalized);
  if (fields.some((value) => !value || placeholder.test(value))) {
    return 'Provide a concrete acceptance rule, an independent way to check it and a plausible wrong answer.';
  }
  if (fields[2] === fields[0] || fields[2] === fields[1]) {
    return 'Describe a specific wrong answer that fails this check. Keep it distinct from the criterion and verifier.';
  }
  return null;
}

type Draft = Pick<StudySpecRevision, 'claims_matrix' | 'metrics' | 'value_card' | 'purpose_brief'>;

/** Structural observations only. Never declare a good benchmark from text. */
export function reviewStudyQuality(draft: Draft) {
  const notes: string[] = [];
  const rows = draft.claims_matrix?.rows ?? [];
  const prompts = new Map<string, string>();
  const repeated: string[] = [];
  const required = (draft.metrics ?? []).filter((m) => m.kind === 'gating');
  const coverage = new Map(required.map((m) => [m.name, 0]));
  for (const row of rows) {
    const key = normalized(row.prompt_goal);
    const first = prompts.get(key);
    if (first) repeated.push(first + ' and ' + row.task_slug);
    else prompts.set(key, row.task_slug);
    for (const name of new Set(row.required_metrics ?? coverage.keys())) {
      if (coverage.has(name)) coverage.set(name, coverage.get(name)! + 1);
    }
  }
  if (repeated.length) {
    notes.push(
      `Check repeated briefs (${repeated.slice(0, 3).join(', ')}). Confirm separate inputs or treat them as repeats of one question.`
    );
  }
  if (rows.length === 1)
    notes.push(
      'One case measures that example. Try a different input where a plausible shortcut fails before generalizing.'
    );
  if (rows.length > 0 && rows.length < 7) {
    notes.push(
      rows.length < 3
        ? 'This is a design exercise. These cases cannot produce the 13 scored negative controls needed for calibration. Add different cases before planning a paid run.'
        : 'Review the negative controls before calibration. With zero false passes, at least 13 flawed answers must receive a score. Repeated agent attempts do not increase that count.'
    );
  }
  const unchecked = [...coverage].filter(([, n]) => n === 0).map(([name]) => name);
  if (unchecked.length)
    notes.push(
      'Link required checks to applicable cases before relying on them. Uncovered checks include ' +
        unchecked.join(', ') +
        '.'
    );
  for (const claim of draft.value_card?.claims ?? []) {
    const issue = checkDesignIssue(claim.claim_text, claim.ground_truth_ref, claim.falsifier_rule);
    if (issue) notes.push(claim.claim_id + '. ' + issue);
    else if (normalized(claim.claim_text) === normalized(claim.ground_truth_ref))
      notes.push(`For ${claim.claim_id}, name an independent source or calculation beyond the pass condition.`);
  }
  const lookup = rows.filter((row) => row.lookup).length;
  if (lookup && lookup === rows.length)
    notes.push(
      'Every case depends on a lookup. Consider a control that both setups can solve with the supplied facts.'
    );
  if (draft.purpose_brief?.execution?.kind === 'data')
    notes.push(
      'Confirm a matched snapshot, reader isolation and a protected answer set. Check the denominator for original questions separately from controls and rephrasings.'
    );
  return {
    cases: rows.length,
    distinctBriefs: prompts.size,
    lookupCases: lookup,
    requiredCoverage: [...coverage].map(([metric, cases]) => ({ metric, cases })),
    notes,
  };
}
