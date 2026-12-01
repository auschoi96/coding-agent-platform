import {
  DEFAULT_MODEL_RATE_LIMITS_NOTE,
  RULE_204_FALLBACK_WARNING,
  buildAddModelServiceOperations,
  formatFallbackCompatibilityAckLabel,
  validateNewModelServiceInput,
  type AddModelServiceFormInput,
  type CanonicalAddModelServicePayload,
  type RollbackPartKind,
} from '../../../shared/parts-types';

export {
  DEFAULT_MODEL_RATE_LIMITS_NOTE,
  RULE_204_FALLBACK_WARNING,
  buildAddModelServiceOperations,
  formatFallbackCompatibilityAckLabel,
  validateNewModelServiceInput,
  type AddModelServiceFormInput,
  type CanonicalAddModelServicePayload,
};

export type QuickEditKind =
  | 'kill_model_service'
  | 'restore_model_service'
  | 'set_model_service_users'
  | 'set_harness_models'
  | 'add_model_service'
  | 'rollback_part';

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

export function buildAddModelServiceQuickPreviewPayload(opts: {
  changeId: string;
  note?: string;
  input: AddModelServiceFormInput;
}): Record<string, unknown> {
  const hasFallback = Boolean(opts.input.fallbackModel?.trim());
  return {
    kind: 'add_model_service',
    changeId: opts.changeId.trim(),
    ...(opts.note?.trim() ? { note: opts.note.trim() } : {}),
    serviceName: opts.input.serviceName.trim(),
    primaryModel: opts.input.primaryModel.trim(),
    ...(hasFallback ? { fallbackModel: opts.input.fallbackModel!.trim() } : {}),
    ...(hasFallback && opts.input.acknowledgedFallbackCompatibility === true
      ? { acknowledgedFallbackCompatibility: true }
      : {}),
    ...(opts.input.comment?.trim() ? { comment: opts.input.comment.trim() } : {}),
    ...(opts.input.modelLabel?.trim() ? { modelLabel: opts.input.modelLabel.trim() } : {}),
    addToExtraModelServices: opts.input.addToExtraModelServices ?? true,
    addToClaudeModels: opts.input.addToClaudeModels ?? true,
    addToCodexModels: opts.input.addToCodexModels ?? false,
  };
}

export function buildRollbackPartQuickPreviewPayload(opts: {
  changeId: string;
  targetDigest: string;
  partKind: RollbackPartKind;
  partName?: string;
  note?: string;
}): Record<string, unknown> {
  return {
    kind: 'rollback_part',
    changeId: opts.changeId.trim(),
    targetDigest: opts.targetDigest.trim(),
    partKind: opts.partKind,
    ...(opts.partName?.trim() ? { partName: opts.partName.trim() } : {}),
    ...(opts.note?.trim() ? { note: opts.note.trim() } : {}),
  };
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
  serviceName?: string;
  primaryModel?: string;
  fallbackModel?: string;
  comment?: string;
  modelLabel?: string;
  addToExtraModelServices?: boolean;
  addToClaudeModels?: boolean;
  addToCodexModels?: boolean;
  targetDigest?: string;
  partKind?: RollbackPartKind;
  partName?: string;
}): Record<string, unknown> {
  if (opts.kind === 'add_model_service') {
    return buildAddModelServiceQuickPreviewPayload({
      changeId: opts.changeId,
      note: opts.note,
      input: {
        serviceName: opts.serviceName ?? '',
        primaryModel: opts.primaryModel ?? '',
        fallbackModel: opts.fallbackModel,
        comment: opts.comment,
        modelLabel: opts.modelLabel,
        addToExtraModelServices: opts.addToExtraModelServices,
        addToClaudeModels: opts.addToClaudeModels,
        addToCodexModels: opts.addToCodexModels,
      },
    });
  }
  if (opts.kind === 'rollback_part') {
    return buildRollbackPartQuickPreviewPayload({
      changeId: opts.changeId,
      targetDigest: opts.targetDigest ?? '',
      partKind: opts.partKind ?? 'mcp_servers',
      partName: opts.partName,
      note: opts.note,
    });
  }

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

export function buildQuickConfirmPayload(
  proposalToken: string,
  options?: { acknowledgedFallbackCompatibility?: boolean }
): {
  proposalToken: string;
  acknowledgedFallbackCompatibility?: true;
} {
  return {
    proposalToken,
    ...(options?.acknowledgedFallbackCompatibility === true ? { acknowledgedFallbackCompatibility: true } : {}),
  };
}
