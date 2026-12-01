export type QuickEditKind =
  | 'kill_model_service'
  | 'restore_model_service'
  | 'set_model_service_users'
  | 'set_harness_models';

function parseListInput(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseDefaultModelsInput(raw: string): Record<string, string> | undefined {
  const lines = raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const line of lines) {
    const eq = line.indexOf('=');
    if (eq > 0) {
      const k = line.slice(0, eq).trim();
      const v = line.slice(eq + 1).trim();
      if (k && v) out[k] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function buildQuickPreviewPayload(opts: {
  kind: QuickEditKind;
  changeId: string;
  note: string;
  service: string;
  addPrincipalsText: string;
  removePrincipals: string[];
  manualRemoveText: string;
  agent: string;
  modelServicesText: string;
  defaultModelsText: string;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    kind: opts.kind,
    changeId: opts.changeId.trim(),
    ...(opts.note.trim() ? { note: opts.note.trim() } : {}),
  };
  if (opts.kind === 'kill_model_service' || opts.kind === 'restore_model_service') {
    payload.service = opts.service.trim();
  } else if (opts.kind === 'set_model_service_users') {
    const add = parseListInput(opts.addPrincipalsText);
    const remove = [...new Set([...opts.removePrincipals, ...parseListInput(opts.manualRemoveText)])];
    if (add.length > 0) payload.add = add;
    if (remove.length > 0) payload.remove = remove;
  } else if (opts.kind === 'set_harness_models') {
    payload.agent = opts.agent.trim();
    payload.modelServices = parseListInput(opts.modelServicesText);
    const dm = parseDefaultModelsInput(opts.defaultModelsText);
    if (dm) payload.defaultModels = dm;
  }
  return payload;
}

export function buildQuickConfirmPayload(proposalToken: string): { proposalToken: string } {
  return { proposalToken };
}
