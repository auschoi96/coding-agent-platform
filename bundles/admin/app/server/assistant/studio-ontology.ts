import { STUDIO_MCP_SERVER, STUDIO_MCP_TOOLS } from '../../shared/studio-arm-pins';
import type { StudioInventory } from '../../shared/studio-readiness';

// This GET reads the configured service selector only. It cannot establish
// access to a domain, list actual tools or prove that a trial used one.
export async function readOntologyService(
  get: (path: string) => Promise<unknown>
): Promise<NonNullable<StudioInventory['ontology']>> {
  const unknown = { state: 'unavailable' as const, permitsReads: false };
  const name = 'mcp-services/' + STUDIO_MCP_SERVER;
  try {
    const response = await get('/api/2.1/unity-catalog/' + name);
    if (
      !response ||
      typeof response !== 'object' ||
      !('name' in response) ||
      response.name !== name ||
      !('config' in response) ||
      !response.config ||
      typeof response.config !== 'object' ||
      Array.isArray(response.config)
    )
      return unknown;
    const selectors = 'include_tool_selectors' in response.config ? response.config.include_tool_selectors : [];
    if (
      !Array.isArray(selectors) ||
      selectors.length > 1024 ||
      !selectors.every((x: unknown) => typeof x === 'string' && x.length > 0 && x.length <= 256)
    )
      return unknown;
    const permitsReads =
      selectors.length === 0 ||
      STUDIO_MCP_TOOLS.split(',').every((tool) =>
        selectors.some((s: string) => (s.endsWith('*') ? tool.startsWith(s.slice(0, -1)) : s === tool))
      );
    return { state: 'checked', permitsReads };
  } catch {
    return unknown;
  }
}
