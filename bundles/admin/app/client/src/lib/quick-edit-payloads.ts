export type QuickEditKind =
  | 'kill_model_service'
  | 'restore_model_service'
  | 'set_model_service_users'
  | 'set_harness_models'
  | 'offer_system_ai_model'
  | 'set_harnesses'
  | 'set_harness_settings'
  | 'add_mcp_server'
  | 'remove_mcp_server'
  | 'set_enabled_skills';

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
  enableAgents?: string[];
  disableAgents?: string[];
  defaultAgent?: string;
  settingKey?: string;
  settingClear?: boolean;
  settingValueText?: string;
  mcpFqn?: string;
  systemAiModel?: string;
  acknowledgedRisks?: boolean;
  enabledSkillsText?: string;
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
  } else if (opts.kind === 'offer_system_ai_model') {
    payload.agent = opts.agent.trim();
    payload.model = (opts.systemAiModel ?? '').trim();
    payload.acknowledged_risks = opts.acknowledgedRisks === true;
  } else if (opts.kind === 'set_harnesses') {
    if (opts.enableAgents && opts.enableAgents.length > 0) payload.enableAgents = opts.enableAgents;
    if (opts.disableAgents && opts.disableAgents.length > 0) payload.disableAgents = opts.disableAgents;
    if (opts.defaultAgent?.trim()) payload.defaultAgent = opts.defaultAgent.trim();
  } else if (opts.kind === 'set_harness_settings') {
    payload.agent = opts.agent.trim();
    payload.key = (opts.settingKey ?? '').trim();
    payload.clear = Boolean(opts.settingClear);
    if (!opts.settingClear) {
      const raw = (opts.settingValueText ?? '').trim();
      payload.value = raw ? (JSON.parse(raw) as unknown) : {};
    }
  } else if (opts.kind === 'add_mcp_server' || opts.kind === 'remove_mcp_server') {
    payload.fqn = (opts.mcpFqn ?? '').trim();
  } else if (opts.kind === 'set_enabled_skills') {
    payload.names = parseListInput(opts.enabledSkillsText ?? '');
  }
  return payload;
}

export function encodeBytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function buildStageSkillFilesPayload(files: ReadonlyArray<{ path: string; bytes: Uint8Array }>): {
  format: 'files';
  files: Array<{ path: string; contentBase64: string }>;
} {
  return {
    format: 'files',
    files: files.map((f) => ({
      path: f.path,
      contentBase64: encodeBytesToBase64(f.bytes),
    })),
  };
}

export function buildStageSkillZipPayload(zipBytes: Uint8Array): {
  format: 'zip';
  zipBase64: string;
} {
  return {
    format: 'zip',
    zipBase64: encodeBytesToBase64(zipBytes),
  };
}

export function buildSkillDraftPreviewPayload(opts: {
  changeId: string;
  stagingId: string;
  version: number;
  registerInConfig: boolean;
  skillsSchema: 'cap_skills_stable' | 'cap_skills_beta';
  note: string;
}): Record<string, unknown> {
  return {
    kind: 'draft_skill_version',
    changeId: opts.changeId.trim(),
    stagingId: opts.stagingId.trim(),
    version: opts.version,
    registerInConfig: opts.registerInConfig,
    skillsSchema: opts.skillsSchema,
    ...(opts.note.trim() ? { note: opts.note.trim() } : {}),
  };
}

export function buildQuickConfirmPayload(
  proposalToken: string,
  options?: { acknowledgedRisks?: boolean }
): { proposalToken: string; acknowledgedRisks?: boolean } {
  return {
    proposalToken,
    ...(options?.acknowledgedRisks === true ? { acknowledgedRisks: true } : {}),
  };
}
