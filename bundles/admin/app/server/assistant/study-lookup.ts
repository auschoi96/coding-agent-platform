import { createHash } from 'node:crypto';
import { z } from 'zod';
import { METRIC_NAME_RE } from '../../shared/metric-spec-contract';
import { STUDIO_MCP_SERVER } from '../../shared/studio-arm-pins';
import { ontologyRequested } from '../../shared/studio-provision';
import {
  canonicalJsonStringify,
  type StudyClaimsMatrixRow,
  type StudyLookup,
  type StudyPurposeBrief,
} from '../../shared/study-types';
import { redactSecrets } from '../redact';

const text = z
  .string()
  .trim()
  .max(240)
  .refine((s) => compact(s).length >= 6 && redactSecrets(s) === s);
export const lookupSpec = z
  .strictObject({
    metric: z.string().regex(METRIC_NAME_RE),
    source: text,
    rule: text,
    alternative: text,
  })
  .refine((l) => compact(l.rule) !== compact(l.alternative));

function compact(s: string) {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

// Conservative screening for direct giveaways and instructions like those
// that turned a scoped lookup comparison into two identical local exercises.
// This cannot establish that the source is accessible or catch every paraphrase.
function conflicts(text: string, lookup: StudyLookup) {
  const words = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ');
  return (
    compact(text).includes(compact(lookup.rule)) ||
    /\boff ?line\b|\b(?:local|files?|fixtures?) only\b|\b(?:use|rely on|work from) only (?:the )?(?:local|supplied|provided|attached|bundled|included)\b/.test(
      words
    ) ||
    /\b(?:no|without|avoid|never|do not|don['’]t) (?:use |using |consult |query |call |access |need (?:for |to )?)?(?:the |a |any )?(?:external|online|outside|remote|network|internet|catalog|live|mcp|genie|(?:unity )?ontology|lookups?)\b/.test(
      words
    ) ||
    /\b(?:external|live|catalog|service) (?:data|lookups?|access|calls?) (?:is |are )?(?:unnecessary|not (?:needed|required|allowed))\b/.test(
      words
    )
  );
}

export class LookupDraftError extends Error {
  constructor() {
    super(
      'Keep the approved rule out of the task and starter files. Allow the lookup and test its result against a plausible alternative.'
    );
  }
}

export function checkLookupDraft(lookup: StudyLookup, instruction: string, files: { path: string; content: string }[]) {
  if (conflicts(instruction, lookup) || files.some((f) => conflicts(f.path + '\n' + f.content, lookup))) {
    throw new LookupDraftError();
  }
}

export function lookupPlanError(brief: StudyPurposeBrief | null, rows: StudyClaimsMatrixRow[], compare: boolean) {
  const intent = brief?.execution;
  const targeted = rows.filter((r) => r.lookup);
  if (targeted.length && (!compare || intent?.kind !== 'tool' || !intent.target))
    return 'Use a named tool comparison for lookup cases.';
  if (!compare || intent?.kind !== 'tool') return;
  if (
    !targeted.length &&
    (ontologyRequested({ purpose_brief: brief }) || intent.target?.toLowerCase() === STUDIO_MCP_SERVER)
  )
    return 'This comparison needs a lookup case with a required business metric, a source, the approved rule and a plausible alternative. Ask for the missing reference if necessary. Other cases can be controls.';
  if (targeted.some((row) => conflicts(row.prompt_goal, row.lookup!)))
    return 'Leave the approved rule out of the lookup question and allow the agent to consult the source. Only grading is offline.';
  return;
}

// The task checksum binds the reviewed lookup, without placing its solution
// or the source text in agent-visible metadata. One test for both setups.
export function lookupMetadata(lookup: StudyLookup) {
  const digest = createHash('sha256').update(canonicalJsonStringify(lookup)).digest('hex');
  return ['studio_lookup_metric = ' + JSON.stringify(lookup.metric), 'studio_lookup_digest = "' + digest + '"'];
}

const NOTICE_START = '\n\nUse the approved business definition for this decision. ';
export function lookupNotice(ontology: boolean) {
  const directions = ontology
    ? 'If Unity Ontology is available, call ontology_search for the requested definition, then use ontology_get_asset_info on the matching knowledge page. Listing domains alone cannot establish the rule. '
    : 'If the relevant read-only tools are available, look up the definition in the published source. ';
  return (
    NOTICE_START +
    directions +
    'Confirm the scope and effective date. Keep supplied records local. If a source is unavailable, use the evidence you have and disclose any unresolved uncertainty. Your work is graded on the business result.'
  );
}
