import { createHash } from 'node:crypto';
import { STUDIO_MCP_SERVER, STUDIO_MCP_TOOLS, validOntologyDomain } from '../shared/studio-arm-pins';
import type { StudyArmsPlan } from '../shared/study-types';
import { ontologyCheck, type OntologyCheck } from '../shared/studio-launch-history';

// The lock covers the name. Only the normalized digest goes to Jobs. The marker
// "tools" explicitly limits older, unnamed comparisons to service discovery.
export function ontologyAccessScope(plan: StudyArmsPlan): string | undefined {
  if (!Array.isArray(plan?.arms)) return;
  const arm = plan.arms[0];
  if (
    plan.arms.length !== 1 ||
    arm.reader_pair !== undefined ||
    plan.shipped_components !== 'none' ||
    arm.mcp_servers !== STUDIO_MCP_SERVER ||
    arm.mcp_tools !== STUDIO_MCP_TOOLS
  )
    return;
  if (plan.ontology_domain === undefined) return 'tools';
  if (!validOntologyDomain(plan.ontology_domain)) throw new Error('The saved Ontology domain is invalid.');
  return createHash('sha256').update(plan.ontology_domain.toLowerCase(), 'utf8').digest('hex');
}

// A display-only observation, never permission to run. The workspace check in
// the Job is mandatory for each request, even after a previous success.
export function accessReport(logs: string | undefined, expected: string, running: boolean): OntologyCheck | undefined {
  const records = logs
    ?.split('\n')
    .slice(0, -1)
    .filter((line) => line.startsWith('CAP_ONTOLOGY_ACCESS_V1 '));
  if (!records?.length || records.length > 2) return;
  const prefix = 'CAP_ONTOLOGY_ACCESS_V1 ' + expected + ' ';
  if (records[0].trimEnd() !== prefix + 'started') return;
  const end = records[1]?.trimEnd();
  if (!end && !running) return;
  if (end && (!end.startsWith(prefix) || end === prefix + 'started')) return;
  const state = end ? end.slice(prefix.length) : 'started';
  if (expected === 'tools' && ['domain_not_visible', 'ambiguous_domain'].includes(state)) return;
  return ontologyCheck.safeParse({ scope: expected === 'tools' ? 'tools' : 'domain', state }).data;
}
