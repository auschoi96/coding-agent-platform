import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@databricks/appkit-ui/react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ClipboardCopy,
  ExternalLink as ExternalLinkIcon,
  FlaskConical,
  Play,
} from 'lucide-react';
import { ActionConfirmCard } from '@/components/ActionConfirmCard';
import { AttemptsExplainerBlock } from '@/components/AttemptsExplainerBlock';
import { EvalLaunchOffPointer } from '@/components/EvalLaunchOffPointer';
import { ExternalLink, Failed, Loading } from '@/components/ui';
import { AppActionError, prepareAppAction } from '@/lib/actions';
import { buildE6BannerState } from '@/lib/e6-banner';
import {
  buildInitialMultiPartArmDraft,
  buildMeasureCliCommand,
  buildMeasureProposeRequest,
  buildMultiPartArmSpec,
  buildWhatChangedWhatPreset,
  computeCandidatesDeclaredCoverage,
  filterHarnessOfferedModels,
  filterSuitesForRole,
  formatArmSetupSummary,
  getArmChangedParts,
  jobDefaultService,
  normalizeMcpList,
  normalizeSkillList,
  stripHarborModelProvider,
  suggestMultiPartArmName,
  ucSkillFqnToFolder,
  validateCandidateArmSpecs,
  type CandidatePartKind,
  type CurrentSetupSpec,
  type HarnessAgentDefaultsInput,
  type HarnessModelOption,
  type InstalledHarnessDefaults,
  type MeasureCandidateTarget,
  type MultiPartArmDraft,
  type PartCoverageLookup,
  type PartMcpOption,
  type PartSkillOption,
} from '@/lib/measure-candidate';
import {
  detectOneTaskSuiteWarning,
  findRecentMatchingRun,
  type RecentMeasurementRecord,
} from '@/lib/measure-duplicate';
import {
  buildWatchedSpecsFromConfirm,
  upsertWatchedMeasureRuns,
  type WatchedMeasureRunSpec,
} from '@/lib/measure-run-watch';
import {
  MAX_EVAL_ATTEMPTS,
  MAX_EVAL_CANDIDATE_ARMS,
  MAX_EVAL_CONCURRENT,
  MULTI_ARM_TRADEOFF_NOTE,
  type AppActionsStatusResponse,
  type ChildCancelResult,
  type ChildRunResult,
  type ConfirmActionResponse,
  type EvalArmSpec,
  type EvalPreRegisteredClaim,
  type FailedChildLaunch,
  type GovernedByoOverlaysResponse,
  type GovernedOverlayOption,
  type PrepareActionResponse,
  type SubagentsDirOption,
  type SubagentsDirsResponse,
  type SuiteLaunchSpec,
} from '../../../shared/action-types';
import type { BenchmarkSuitesResponse, CostPreviewResponse } from '../../../shared/benchmark-types';
import {
  CODEX_MCP_SANDBOX_WARNING,
  UPGRADE_NOT_FINISHED_NOTE,
  type PartsCoverageResponse,
} from '../../../shared/parts-types';
import {
  buildShakedownVariant,
  evaluatePilotRecommendation,
  formatSkipPilotReason,
  PILOT_NO_AUTO_DROP_NOTE,
} from '../../../shared/pilot-shakedown';

export type { CandidatePartKind, MeasureCandidateTarget };

const SHIPPED_SUITE_TASK_COUNTS: Readonly<Record<string, number>> = {
  'suites/calibrated.yaml': 10,
  'suites/smoke.yaml': 1,
};

function shippedTaskCount(suitePath: string): number | null {
  return Object.prototype.hasOwnProperty.call(SHIPPED_SUITE_TASK_COUNTS, suitePath)
    ? SHIPPED_SUITE_TASK_COUNTS[suitePath]
    : null;
}

function formatUsdRange(preview: CostPreviewResponse['preview'] | null, suiteTaskCountKnown = true): string {
  if (!preview || !preview.known || preview.estimated_median_usd === null) {
    return preview?.display
      ? `${preview.display} (${preview.reason || 'unpriced — never $0'})`
      : 'unknown (unpriced — never $0)';
  }
  if (!suiteTaskCountKnown) {
    const perTrial = preview.per_trial_median_usd ?? preview.estimated_median_usd;
    return `unknown total ($${perTrial.toFixed(2)}/trial; suite task count unavailable)`;
  }
  const pt = `$${preview.estimated_median_usd.toFixed(2)}`;
  if (preview.estimated_p75_usd !== null) {
    return `${pt} (p75 $${preview.estimated_p75_usd.toFixed(2)})`;
  }
  return pt;
}

interface RefusalBannerState {
  error: string;
  nextAction: string | null;
}

interface ConfirmedActionResult {
  runId: string;
  jobId?: string;
  runUrl?: string | null;
  auditWarning?: string;
  measurementGroup?: string;
  measurementGroupRoles?: string;
  childRuns?: ChildRunResult[];
  failedChildren?: FailedChildLaunch[];
  cancelResults?: ChildCancelResult[];
  partialLaunch?: boolean;
}

export function MeasureCandidateModal({
  open,
  onOpenChange,
  target,
  defaultSuite,
  allowEvalLaunch,
  workspaceUrl,
  regressionJobId,
  codexJobId,
  modelOptions = [],
  enabledAgents,
  installedHarnessDefaults,
  skillOptions = [],
  mcpOptions = [],
  subagentsDirOptions,
  byoOverlays,
  currentSkills,
  currentMcpServers,
  partCoverage,
  watchCatalog = '',
  currentUser = '',
  recentMeasurements = [],
  onLaunched,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: MeasureCandidateTarget | null;
  defaultSuite: string;
  allowEvalLaunch: boolean;
  workspaceUrl: string;
  regressionJobId: string | null;
  codexJobId: string | null;
  modelOptions?: ReadonlyArray<HarnessModelOption>;
  enabledAgents?: ReadonlyArray<HarnessAgentDefaultsInput>;
  installedHarnessDefaults?: InstalledHarnessDefaults;
  skillOptions?: ReadonlyArray<PartSkillOption>;
  mcpOptions?: ReadonlyArray<PartMcpOption>;
  subagentsDirOptions?: ReadonlyArray<SubagentsDirOption>;
  byoOverlays?: GovernedByoOverlaysResponse;
  currentSkills?: ReadonlyArray<string>;
  currentMcpServers?: ReadonlyArray<string>;
  partCoverage?: PartsCoverageResponse | null;
  watchCatalog?: string;
  currentUser?: string;
  recentMeasurements?: ReadonlyArray<RecentMeasurementRecord>;
  onLaunched?: (runs: WatchedMeasureRunSpec[]) => void;
}) {
  const [jobKey, setJobKey] = useState<'cap_harbor_regression' | 'cap_harbor_codex'>('cap_harbor_regression');
  const [currentModel, setCurrentModel] = useState<string>('');
  const [suite, setSuite] = useState(defaultSuite);
  const [groupValueSuite, setGroupValueSuite] = useState('');
  const [groupGuardSuite, setGroupGuardSuite] = useState('');
  const [groupDiagnosticSuite, setGroupDiagnosticSuite] = useState('');
  const [preRegisteredClaim, setPreRegisteredClaim] = useState<EvalPreRegisteredClaim>('better');
  const [suitesData, setSuitesData] = useState<BenchmarkSuitesResponse | null>(null);
  const [actionsStatus, setActionsStatus] = useState<AppActionsStatusResponse | null>(null);
  const [fetchedPartCoverage, setFetchedPartCoverage] = useState<PartsCoverageResponse | null>(null);
  const [fetchedSubagentsDirs, setFetchedSubagentsDirs] = useState<SubagentsDirOption[]>([]);
  const [fetchedByoOverlays, setFetchedByoOverlays] = useState<GovernedByoOverlaysResponse | null>(null);
  const [attempts, setAttempts] = useState(1);
  const [nConcurrent, setNConcurrent] = useState(2);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [primaryArm, setPrimaryArm] = useState<MultiPartArmDraft | null>(null);
  const [extraCandidates, setExtraCandidates] = useState<MultiPartArmDraft[]>([]);
  const [presetTruncatedNotice, setPresetTruncatedNotice] = useState<string | null>(null);
  const [pilotOverride, setPilotOverride] = useState<boolean | null>(null);
  const [skipPilotReason, setSkipPilotReason] = useState('');

  const [costLoading, setCostLoading] = useState(false);
  const [currentCost, setCurrentCost] = useState<CostPreviewResponse | null>(null);
  const [candidateCost, setCandidateCost] = useState<CostPreviewResponse | null>(null);
  const [extraCandidateCosts, setExtraCandidateCosts] = useState<Array<CostPreviewResponse | null>>([]);

  const [proposeBusy, setProposeBusy] = useState(false);
  const [prepared, setPrepared] = useState<PrepareActionResponse | null>(null);
  const [confirmRefused, setConfirmRefused] = useState(false);
  const [launched, setLaunched] = useState<ConfirmedActionResult | null>(null);
  const [guardrailRefusal, setGuardrailRefusal] = useState<RefusalBannerState | null>(null);
  const [copiedCli, setCopiedCli] = useState(false);

  const selectableModels = useMemo(
    () => filterHarnessOfferedModels({ jobKey, enabledAgents, modelOptions }),
    [jobKey, enabledAgents, modelOptions]
  );

  const effectiveCurrentSkills = useMemo<string[]>(() => {
    if (currentSkills !== undefined) {
      return normalizeSkillList(currentSkills);
    }
    return normalizeSkillList(skillOptions.filter((s) => s.inConfig).map((s) => s.folder || s.fqn));
  }, [currentSkills, skillOptions]);

  const effectiveCurrentMcpServers = useMemo<string[]>(() => {
    if (currentMcpServers !== undefined) {
      return normalizeMcpList(currentMcpServers);
    }
    return normalizeMcpList(mcpOptions.filter((m) => m.inConfig).map((m) => m.fqn));
  }, [currentMcpServers, mcpOptions]);

  const availableSkillOptions = useMemo<PartSkillOption[]>(() => {
    const byFolder = new Map<string, PartSkillOption>();
    for (const s of skillOptions) {
      const folder = ucSkillFqnToFolder(s.folder || s.fqn);
      if (!folder) continue;
      byFolder.set(folder, { ...s, folder });
    }
    for (const folder of effectiveCurrentSkills) {
      if (!byFolder.has(folder)) {
        const seg = folder.split('/')[1] ?? folder;
        byFolder.set(folder, {
          fqn: folder,
          skillName: seg,
          version: null,
          folder,
          inConfig: true,
          inRepoOverlay: true,
        });
      }
    }
    if (target?.kind === 'skill') {
      const folder = ucSkillFqnToFolder(target.candidateValue);
      if (folder && !byFolder.has(folder)) {
        byFolder.set(folder, {
          fqn: target.candidateValue,
          skillName: target.name,
          version: null,
          folder,
          inConfig: effectiveCurrentSkills.includes(folder),
          inRepoOverlay: true,
          declaredTasks: target.declaredTasks,
        });
      }
    }
    return Array.from(byFolder.values());
  }, [skillOptions, effectiveCurrentSkills, target]);

  const availableMcpOptions = useMemo<PartMcpOption[]>(() => {
    const byFqn = new Map<string, PartMcpOption>();
    for (const m of mcpOptions) {
      const fqn = m.fqn.trim();
      if (!fqn) continue;
      byFqn.set(fqn, { ...m, fqn });
    }
    for (const fqn of effectiveCurrentMcpServers) {
      if (!byFqn.has(fqn)) {
        byFqn.set(fqn, {
          fqn,
          shortName: fqn.split('.').pop() ?? fqn,
          inConfig: true,
        });
      }
    }
    if (target?.kind === 'mcp') {
      const fqn = target.candidateValue.trim();
      if (fqn && !byFqn.has(fqn)) {
        byFqn.set(fqn, {
          fqn,
          shortName: target.name,
          inConfig: effectiveCurrentMcpServers.includes(fqn),
          declaredTasks: target.declaredTasks,
        });
      }
    }
    return Array.from(byFqn.values());
  }, [mcpOptions, effectiveCurrentMcpServers, target]);

  const defaultModelForJob = (jk: 'cap_harbor_regression' | 'cap_harbor_codex'): string => {
    const offered = filterHarnessOfferedModels({ jobKey: jk, enabledAgents, modelOptions });
    const installed = installedHarnessDefaults?.[jk]?.trim();
    if (installed) {
      if (
        !enabledAgents ||
        offered.length === 0 ||
        offered.some((m) => m.fqn === installed || m.shortName === installed)
      ) {
        const matched = offered.find((m) => m.fqn === installed || m.shortName === installed);
        if (matched) return matched.fqn;
        if (!enabledAgents) return installed;
      }
    }
    const fallbackShort = jobDefaultService(jk);
    const row = offered.find((m) => m.shortName === fallbackShort);
    if (row) return row.fqn;
    // Without a Codex list the picker may contain only Claude services. Leave the job default intact.
    if (jk === 'cap_harbor_codex' && !enabledAgents?.some((a) => a.agent === 'CODING_AGENT_CODEX' && a.models?.length))
      return '';
    return offered[0]?.fqn ?? '';
  };

  useEffect(() => {
    if (!open || !target) return;
    const initModel = defaultModelForJob('cap_harbor_regression');
    setJobKey('cap_harbor_regression');
    setCurrentModel(initModel);
    setSuite(defaultSuite);
    setGroupValueSuite('');
    setGroupGuardSuite('');
    setGroupDiagnosticSuite('');
    setPreRegisteredClaim('better');
    setAttempts(1);
    setNConcurrent(2);
    setAdvancedOpen(false);
    setPrimaryArm(
      buildInitialMultiPartArmDraft(target, {
        model: initModel || null,
        skills: effectiveCurrentSkills,
        mcpServers: effectiveCurrentMcpServers,
      })
    );
    setExtraCandidates([]);
    setExtraCandidateCosts([]);
    setPresetTruncatedNotice(null);
    setPilotOverride(null);
    setSkipPilotReason('');
    setPrepared(null);
    setConfirmRefused(false);
    setLaunched(null);
    setGuardrailRefusal(
      allowEvalLaunch
        ? null
        : {
            error: 'In-app evaluation launch is disabled by guardrail (bundles.admin.allow_eval_launch is "false").',
            nextAction:
              'Use the 1-click CLI command or Workspace Job UI link below, or draft a change set enabling allow_eval_launch.',
          }
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, target, defaultSuite, allowEvalLaunch, installedHarnessDefaults, enabledAgents]);

  const currentSetup = useMemo<CurrentSetupSpec>(
    () => ({
      model: currentModel || null,
      skills: effectiveCurrentSkills,
      mcpServers: effectiveCurrentMcpServers,
    }),
    [currentModel, effectiveCurrentSkills, effectiveCurrentMcpServers]
  );

  const effectivePrimaryArm = useMemo<MultiPartArmDraft | null>(() => {
    if (primaryArm) return primaryArm;
    if (!target) return null;
    return buildInitialMultiPartArmDraft(target, currentSetup);
  }, [primaryArm, target, currentSetup]);

  const allArmDrafts = useMemo<MultiPartArmDraft[]>(
    () => (effectivePrimaryArm ? [effectivePrimaryArm, ...extraCandidates] : []),
    [effectivePrimaryArm, extraCandidates]
  );

  const effectiveCurrentLivePricingModel = useMemo(() => {
    if (currentModel) {
      const stripped = stripHarborModelProvider(currentModel);
      const match = selectableModels.find((m) => m.fqn === stripped || m.shortName === stripped);
      if (match?.pricingDestinationModel) return match.pricingDestinationModel;
    }
    // Parts and Evals supply the Claude Code baseline here, even after a switch to Codex.
    return jobKey === 'cap_harbor_codex' ? null : (target?.currentLivePricingModel ?? null);
  }, [jobKey, currentModel, selectableModels, target?.currentLivePricingModel]);

  const resolveArmLivePricingModel = (draft: MultiPartArmDraft | null, isPrimary: boolean): string | null => {
    if (!draft) return null;
    const trimmed = draft.model.trim();
    if (!trimmed) return effectiveCurrentLivePricingModel;
    const stripped = stripHarborModelProvider(trimmed);
    const curStripped = stripHarborModelProvider(currentModel);
    if (curStripped && stripped === curStripped) {
      return effectiveCurrentLivePricingModel;
    }
    const match = selectableModels.find((m) => m.fqn === stripped || m.shortName === stripped);
    if (match) return match.pricingDestinationModel;
    if (isPrimary && target?.kind === 'model' && stripHarborModelProvider(target.candidateValue) === stripped) {
      return target.livePricingModel;
    }
    return null;
  };

  const effectiveCandidateLivePricingModel = useMemo(
    () => resolveArmLivePricingModel(effectivePrimaryArm, true),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [effectivePrimaryArm, selectableModels, effectiveCurrentLivePricingModel, currentModel, target]
  );

  const extraArmSpecs = useMemo<EvalArmSpec[]>(
    () => extraCandidates.map((draft) => buildMultiPartArmSpec(draft, currentSetup, jobKey)),
    [extraCandidates, currentSetup, jobKey]
  );

  const extraCandidatePricingModels = useMemo<Array<string | null>>(
    () => extraCandidates.map((draft) => resolveArmLivePricingModel(draft, false)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [extraCandidates, selectableModels, effectiveCurrentLivePricingModel, currentModel]
  );

  const extraPricingKey = extraCandidatePricingModels.map((m) => m ?? '').join('|');

  // Fetch grouped suites (general default vs opt-in targeted), action cap status, and optional part coverage
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const ctrl = new AbortController();
    fetch('/api/cc/benchmarks/suites', { signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((raw: unknown) => {
        if (cancelled) return;
        if (raw && typeof raw === 'object' && Array.isArray((raw as BenchmarkSuitesResponse).suites)) {
          setSuitesData(raw as BenchmarkSuitesResponse);
        }
      })
      .catch(() => {
        // Fallback cleanly to manual suite path input
      });
    fetch('/api/cc/actions/status', { signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((raw: unknown) => {
        if (cancelled) return;
        if (raw && typeof raw === 'object' && 'dailySpentUsd' in raw) {
          setActionsStatus(raw as AppActionsStatusResponse);
        }
      })
      .catch(() => {
        // Cap status preview is advisory; server enforces caps at prepare/confirm.
      });
    if (partCoverage === undefined && (skillOptions.length > 0 || mcpOptions.length > 0)) {
      fetch('/api/cc/parts/coverage', { signal: ctrl.signal })
        .then((r) => (r.ok ? r.json() : null))
        .then((raw: unknown) => {
          if (cancelled) return;
          if (raw && typeof raw === 'object' && 'skills' in raw && 'mcpServers' in raw) {
            setFetchedPartCoverage(raw as PartsCoverageResponse);
          }
        })
        .catch(() => {
          // Optional coverage union enrichment; falls back to target/option declaredTasks.
        });
    }
    if (subagentsDirOptions === undefined && byoOverlays === undefined) {
      fetch('/api/cc/actions/byo-overlays', { signal: ctrl.signal })
        .then((r) => (r.ok ? r.json() : null))
        .then((raw: unknown) => {
          if (cancelled) return;
          if (raw && typeof raw === 'object' && Array.isArray((raw as GovernedByoOverlaysResponse).subagentsDirs)) {
            const parsed = raw as GovernedByoOverlaysResponse;
            setFetchedByoOverlays(parsed);
            setFetchedSubagentsDirs(parsed.subagentsDirs);
          }
        })
        .catch(() => {
          // Optional governed overlay picker; server enforces allowlist at prepare/confirm.
        });
    } else if (subagentsDirOptions === undefined) {
      fetch('/api/cc/actions/subagents-dirs', { signal: ctrl.signal })
        .then((r) => (r.ok ? r.json() : null))
        .then((raw: unknown) => {
          if (cancelled) return;
          if (raw && typeof raw === 'object' && Array.isArray((raw as SubagentsDirsResponse).dirs)) {
            setFetchedSubagentsDirs((raw as SubagentsDirsResponse).dirs);
          }
        })
        .catch(() => {
          // Optional governed subagents picker; server enforces allowlist at prepare/confirm.
        });
    }
    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [open, partCoverage, skillOptions.length, mcpOptions.length, subagentsDirOptions, byoOverlays]);

  const availableSubagentsOptions = useMemo<ReadonlyArray<SubagentsDirOption>>(
    () => subagentsDirOptions ?? byoOverlays?.subagentsDirs ?? fetchedSubagentsDirs,
    [subagentsDirOptions, byoOverlays, fetchedSubagentsDirs]
  );
  const effectiveByoOverlays = byoOverlays ?? fetchedByoOverlays;
  const availableInstructionsFiles = useMemo<ReadonlyArray<GovernedOverlayOption>>(
    () => effectiveByoOverlays?.instructionsFiles ?? [],
    [effectiveByoOverlays]
  );
  const availableDropinsDirs = useMemo<ReadonlyArray<GovernedOverlayOption>>(
    () => effectiveByoOverlays?.claudeDropinsDirs ?? [],
    [effectiveByoOverlays]
  );
  const availableByoConfigDirs = useMemo<ReadonlyArray<GovernedOverlayOption>>(
    () => effectiveByoOverlays?.commandConfigDirs ?? [],
    [effectiveByoOverlays]
  );
  const availableByoReqFiles = useMemo<ReadonlyArray<GovernedOverlayOption>>(
    () => effectiveByoOverlays?.commandRequirementsFiles ?? [],
    [effectiveByoOverlays]
  );
  const availableByoWheelhouseDirs = useMemo<ReadonlyArray<GovernedOverlayOption>>(
    () => effectiveByoOverlays?.commandWheelhouseDirs ?? [],
    [effectiveByoOverlays]
  );

  const effectivePartCoverage = partCoverage ?? fetchedPartCoverage;

  const coverageLookup = useMemo<PartCoverageLookup>(() => {
    const skillsMap: Record<string, readonly string[]> = {};
    const mcpMap: Record<string, readonly string[]> = {};
    if (effectivePartCoverage) {
      for (const [k, item] of Object.entries(effectivePartCoverage.skills ?? {})) {
        if (item && Array.isArray(item.declaredTasks)) {
          skillsMap[k] = item.declaredTasks;
        }
      }
      for (const [k, item] of Object.entries(effectivePartCoverage.mcpServers ?? {})) {
        if (item && Array.isArray(item.declaredTasks)) {
          mcpMap[k] = item.declaredTasks;
        }
      }
    }
    for (const s of availableSkillOptions) {
      if (s.declaredTasks && s.declaredTasks.length > 0) {
        if (!skillsMap[s.folder]) skillsMap[s.folder] = s.declaredTasks;
        if (!skillsMap[s.skillName]) skillsMap[s.skillName] = s.declaredTasks;
      }
    }
    for (const m of availableMcpOptions) {
      if (m.declaredTasks && m.declaredTasks.length > 0) {
        if (!mcpMap[m.fqn]) mcpMap[m.fqn] = m.declaredTasks;
        if (!mcpMap[m.shortName]) mcpMap[m.shortName] = m.declaredTasks;
      }
    }
    return {
      skills: skillsMap,
      mcpServers: mcpMap,
      targetFallback: target,
    };
  }, [effectivePartCoverage, availableSkillOptions, availableMcpOptions, target]);

  const declaredCoverageUnion = useMemo(() => {
    const computed = computeCandidatesDeclaredCoverage(allArmDrafts, currentSetup, coverageLookup);
    // Preserve legacy fixtures that pass a higher declaredTaskCount than their truncated declaredTasks preview
    const primaryChanges = effectivePrimaryArm ? getArmChangedParts(effectivePrimaryArm, currentSetup) : [];
    const singleTargetUnchanged =
      target !== null &&
      extraCandidates.length === 0 &&
      primaryChanges.length === 1 &&
      primaryChanges[0].kind === target.kind &&
      target.declaredTaskCount > target.declaredTasks.length &&
      computed.declaredTaskCount <= target.declaredTasks.length;
    if (singleTargetUnchanged) {
      return {
        declaredTasks: computed.declaredTasks.length > 0 ? computed.declaredTasks : target.declaredTasks,
        declaredTaskCount: target.declaredTaskCount,
      };
    }
    return computed;
  }, [allArmDrafts, currentSetup, coverageLookup, effectivePrimaryArm, target, extraCandidates.length]);

  const generalSuites = useMemo(() => (suitesData?.suites ?? []).filter((s) => s.group === 'general'), [suitesData]);
  const targetedSuites = useMemo(() => (suitesData?.suites ?? []).filter((s) => s.group === 'targeted'), [suitesData]);
  const shippedSuites = useMemo(() => (suitesData?.suites ?? []).filter((s) => s.group === 'shipped'), [suitesData]);
  const activeSuitePath = suite.trim() || defaultSuite;
  const selectedSuiteInfo = useMemo(
    () => (suitesData?.suites ?? []).find((s) => s.suitePath === activeSuitePath) ?? null,
    [suitesData, activeSuitePath]
  );
  const selectedSuiteTaskCount = useMemo<number | null>(() => {
    if (selectedSuiteInfo && selectedSuiteInfo.tasks.length > 0) return selectedSuiteInfo.tasks.length;
    return shippedTaskCount(activeSuitePath);
  }, [selectedSuiteInfo, activeSuitePath]);

  // Fetch multi-arm (`current` + all candidates) cost preview strictly using LIVE destination models and real suite task count.
  // When the selected suite's task count is unknown, query a single trial (tasks=1, attempts=1 — never fabricating 3)
  // so per-trial cost, base_pass_rate, and unpriced-model warnings still load while totals display "unknown".
  useEffect(() => {
    if (!open || !target) return;
    let cancelled = false;
    const ctrl = new AbortController();
    const queryTasks = selectedSuiteTaskCount ?? 1;
    const queryAttempts = selectedSuiteTaskCount === null ? 1 : attempts;

    const loadOne = async (modelId: string | null): Promise<CostPreviewResponse | null> => {
      const normalized = modelId?.trim() ?? '';
      if (!normalized) return null;
      const qs = new URLSearchParams({
        model: normalized,
        suite: activeSuitePath,
        tasks: String(queryTasks),
        attempts: String(queryAttempts),
      });
      const r = await fetch(`/api/cc/benchmarks/cost-preview?${qs.toString()}`, { signal: ctrl.signal });
      if (!r.ok) return null;
      const body: unknown = await r.json().catch(() => null);
      return body && typeof body === 'object' ? (body as CostPreviewResponse) : null;
    };

    setCostLoading(true);
    Promise.all([
      loadOne(effectiveCurrentLivePricingModel),
      loadOne(effectiveCandidateLivePricingModel),
      ...extraCandidatePricingModels.map((m) => loadOne(m)),
    ])
      .then(([cur, cand, ...extras]) => {
        if (cancelled) return;
        setCurrentCost(cur);
        setCandidateCost(cand);
        setExtraCandidateCosts(extras);
      })
      .catch(() => {
        if (!cancelled) {
          setCurrentCost(null);
          setCandidateCost(null);
          setExtraCandidateCosts([]);
        }
      })
      .finally(() => {
        if (!cancelled) setCostLoading(false);
      });

    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [
    open,
    target,
    activeSuitePath,
    selectedSuiteTaskCount,
    attempts,
    effectiveCurrentLivePricingModel,
    effectiveCandidateLivePricingModel,
    extraPricingKey,
  ]);

  const armSpec = useMemo(
    () => (effectivePrimaryArm ? buildMultiPartArmSpec(effectivePrimaryArm, currentSetup, jobKey) : null),
    [effectivePrimaryArm, currentSetup, jobKey]
  );
  const allCandidateArmSpecs = useMemo<EvalArmSpec[]>(
    () => (armSpec ? [armSpec, ...extraArmSpecs] : []),
    [armSpec, extraArmSpecs]
  );
  const candidateCount = Math.max(1, allCandidateArmSpecs.length);
  const totalArmCount = 1 + candidateCount;
  const armValidationError = useMemo(
    () => (allCandidateArmSpecs.length > 0 ? validateCandidateArmSpecs(allCandidateArmSpecs, currentSetup) : null),
    [allCandidateArmSpecs, currentSetup]
  );
  const canAddCandidate = candidateCount < MAX_EVAL_CANDIDATE_ARMS;

  const whatChangedWhatPreset = useMemo(
    () => (effectivePrimaryArm ? buildWhatChangedWhatPreset(effectivePrimaryArm, currentSetup) : null),
    [effectivePrimaryArm, currentSetup]
  );

  const updatePrimaryArm = (
    updater: (prev: MultiPartArmDraft) => MultiPartArmDraft,
    options?: { manualName?: boolean }
  ) => {
    setPrimaryArm((prev) => {
      const base = prev ?? (target ? buildInitialMultiPartArmDraft(target, currentSetup) : null);
      if (!base) return prev;
      const next = updater(base);
      if (!options?.manualName && !next.nameEdited) {
        const otherNames = new Set(extraCandidates.map((c) => c.name.trim()).filter(Boolean));
        next.name = suggestMultiPartArmName(next, currentSetup, otherNames);
      }
      return next;
    });
    setPresetTruncatedNotice(null);
    setPrepared(null);
    setConfirmRefused(false);
  };

  const handleApplyWhatChangedWhat = () => {
    if (!whatChangedWhatPreset) return;
    setPrimaryArm(whatChangedWhatPreset.arms[0]);
    setExtraCandidates(whatChangedWhatPreset.arms.slice(1));
    setPresetTruncatedNotice(whatChangedWhatPreset.truncatedNotice);
    setAdvancedOpen(true);
    setPrepared(null);
    setConfirmRefused(false);
  };

  const handleAddCandidate = () => {
    if (!canAddCandidate) return;
    const existingNames = new Set(allCandidateArmSpecs.map((a) => a.name));
    const usedModels = new Set(
      [currentModel, effectivePrimaryArm?.model ?? '', ...extraCandidates.map((c) => c.model)]
        .map((s) => stripHarborModelProvider(s))
        .filter(Boolean)
    );
    const alternateModel = selectableModels.find((m) => !usedModels.has(m.fqn) && !usedModels.has(m.shortName));
    const draft: MultiPartArmDraft = {
      id: `${Date.now()}-${extraCandidates.length}`,
      name: '',
      nameEdited: false,
      model: alternateModel?.fqn ?? '',
      skills: [...effectiveCurrentSkills],
      mcpServers: [...effectiveCurrentMcpServers],
      subagentsDir: '',
      skillsExtraRaw: '',
      mcpExtraRaw: '',
    };
    draft.name = suggestMultiPartArmName(draft, currentSetup, existingNames);
    setExtraCandidates((prev) => [...prev, draft]);
    setPresetTruncatedNotice(null);
    setPrepared(null);
    setConfirmRefused(false);
  };

  const handleRemoveCandidate = (id: string) => {
    setExtraCandidates((prev) => prev.filter((c) => c.id !== id));
    setPresetTruncatedNotice(null);
    setPrepared(null);
    setConfirmRefused(false);
  };

  const handleUpdateCandidate = (
    id: string,
    updater: (prev: MultiPartArmDraft) => MultiPartArmDraft,
    options?: { manualName?: boolean }
  ) => {
    setExtraCandidates((prev) =>
      prev.map((c) => {
        if (c.id !== id) return c;
        const next = updater(c);
        if (!options?.manualName && !next.nameEdited) {
          const otherNames = new Set(
            [effectivePrimaryArm?.name ?? '', ...prev.filter((o) => o.id !== id).map((o) => o.name)]
              .map((n) => n.trim())
              .filter(Boolean)
          );
          next.name = suggestMultiPartArmName(next, currentSetup, otherNames);
        }
        return next;
      })
    );
    setPresetTruncatedNotice(null);
    setPrepared(null);
    setConfirmRefused(false);
  };

  const currentModelLabel = currentModel.trim() || `job default (${jobDefaultService(jobKey)})`;
  const primarySummaryLabel = effectivePrimaryArm ? formatArmSetupSummary(effectivePrimaryArm, currentSetup) : '';
  const formatArmRealModelLabel = (draft: MultiPartArmDraft): string => {
    const effectiveDraft = jobKey === 'cap_harbor_regression' ? draft : { ...draft, subagentsDir: '' };
    const modelBase = effectiveDraft.model.trim() || currentModelLabel;
    const nonModelParts = getArmChangedParts(effectiveDraft, currentSetup)
      .filter((c) => c.kind !== 'model')
      .map((c) => {
        if (c.kind === 'skill') {
          return c.action === 'add' ? `skill ${c.label}` : `without skill ${c.label}`;
        }
        if (c.kind === 'subagents') {
          return c.action === 'add' ? `subagents ${c.label}` : `without subagents ${c.label}`;
        }
        if (c.kind === 'instructions') {
          return `instructions ${c.label}`;
        }
        if (c.kind === 'dropins') {
          return `dropins ${c.label}`;
        }
        if (c.kind === 'byo') {
          return c.label;
        }
        return c.action === 'add' ? `MCP ${c.label}` : `without MCP ${c.label}`;
      });
    return nonModelParts.length > 0 ? `${modelBase} + ${nonModelParts.join(' + ')}` : modelBase;
  };
  const showCodexSubagentsNote =
    jobKey === 'cap_harbor_codex' &&
    allArmDrafts.some((d) => Boolean(d.subagentsDir && d.subagentsDir.trim().length > 0));
  const showCodexMcpWarning =
    jobKey === 'cap_harbor_codex' &&
    (target?.kind === 'mcp' || allCandidateArmSpecs.some((a) => a.mcp_servers !== undefined));
  const benchmarkDeepLink = target
    ? `/benchmarks?part=${encodeURIComponent(`${target.kind}:${target.name}`)}`
    : '/benchmarks';

  const selectedJobId = jobKey === 'cap_harbor_codex' ? codexJobId : regressionJobId;
  const workspaceJobUrl = useMemo(() => {
    const base = (workspaceUrl ?? '').replace(/\/+$/, '');
    if (!base.startsWith('http://') && !base.startsWith('https://')) return null;
    return selectedJobId ? `${base}/jobs/${selectedJobId}` : `${base}/jobs`;
  }, [workspaceUrl, selectedJobId]);

  const selectedGroupSuites: SuiteLaunchSpec[] = useMemo(() => {
    const out: SuiteLaunchSpec[] = [];
    if (groupValueSuite.trim()) out.push({ suite: groupValueSuite.trim(), role: 'value' });
    if (groupGuardSuite.trim()) out.push({ suite: groupGuardSuite.trim(), role: 'guard' });
    if (groupDiagnosticSuite.trim()) out.push({ suite: groupDiagnosticSuite.trim(), role: 'diagnostic' });
    return out;
  }, [groupValueSuite, groupGuardSuite, groupDiagnosticSuite]);

  const allSuites = useMemo(() => suitesData?.suites ?? [], [suitesData]);

  const pilotRecommendation = useMemo(
    () =>
      evaluatePilotRecommendation({
        suiteInfo: selectedSuiteInfo,
        groupSuites:
          selectedGroupSuites.length > 0
            ? selectedGroupSuites.map((spec) => ({
                role: spec.role,
                suiteInfo: allSuites.find((s) => s.suitePath === spec.suite) ?? null,
              }))
            : undefined,
      }),
    [selectedSuiteInfo, selectedGroupSuites, allSuites]
  );

  const pilotEnabled = pilotOverride ?? pilotRecommendation.recommended;
  const skippingRecommendedPilot = pilotRecommendation.recommended && !pilotEnabled;
  const effectiveSuitePath = (selectedGroupSuites[0]?.suite ?? suite.trim()) || defaultSuite;
  const pilotVariant = useMemo(
    () => (pilotEnabled ? buildShakedownVariant(effectiveSuitePath) : null),
    [pilotEnabled, effectiveSuitePath]
  );

  // Pre-launch advisories (strictly non-blocking warnings — never disable Propose):
  // 1) Duplicate-measurement advisory computed from already-loaded eval history (0 new SQL queries).
  // 2) 1-task-suite warning for 2+ arm comparisons (paired CI needs >= 2 tasks, so gate marks run incomplete).
  const duplicateMeasurementMatch = useMemo(() => {
    if (recentMeasurements.length === 0 || allArmDrafts.length === 0) return null;
    const candidateSuites =
      selectedGroupSuites.length > 0 ? selectedGroupSuites.map((s) => s.suite) : [activeSuitePath];
    let bestMatch: ReturnType<typeof findRecentMatchingRun> = null;
    for (const suitePath of candidateSuites) {
      for (const armDraft of allArmDrafts) {
        const extraSkills = (armDraft.skillsExtraRaw ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const extraMcps = (armDraft.mcpExtraRaw ?? '')
          .split(',')
          .map((m) => m.trim())
          .filter(Boolean);
        const match = findRecentMatchingRun({
          suite: suitePath,
          jobKey,
          candidateModel: armDraft.model.trim() || currentSetup.model || '',
          candidateSkills: [...armDraft.skills, ...extraSkills],
          candidateMcpServers: [...armDraft.mcpServers, ...extraMcps],
          candidateVariant: pilotVariant,
          recentRuns: recentMeasurements,
        });
        if (match && (!bestMatch || match.ageHours < bestMatch.ageHours)) {
          bestMatch = match;
        }
      }
    }
    return bestMatch;
  }, [
    recentMeasurements,
    allArmDrafts,
    selectedGroupSuites,
    activeSuitePath,
    jobKey,
    currentSetup.model,
    pilotVariant,
  ]);

  const oneTaskSuiteWarning = useMemo(() => {
    const candidates =
      selectedGroupSuites.length > 0
        ? selectedGroupSuites.map((spec) => {
            const info = allSuites.find((s) => s.suitePath === spec.suite) ?? null;
            const taskCount = info && info.tasks.length > 0 ? info.tasks.length : shippedTaskCount(spec.suite);
            return { suitePath: spec.suite, taskCount };
          })
        : [{ suitePath: activeSuitePath, taskCount: selectedSuiteTaskCount }];
    return detectOneTaskSuiteWarning({ suites: candidates, totalArmCount });
  }, [selectedGroupSuites, allSuites, activeSuitePath, selectedSuiteTaskCount, totalArmCount]);

  const cliCommand = useMemo(() => {
    if (!target) return '';
    return buildMeasureCliCommand({
      target,
      jobKey,
      selectedJobId,
      suite: suite.trim() || defaultSuite,
      ...(selectedGroupSuites.length > 0 ? { suites: selectedGroupSuites, preRegisteredClaim } : {}),
      attempts,
      nConcurrent,
      currentModel: currentModel || null,
      ...(allCandidateArmSpecs.length > 0 ? { candidateArms: allCandidateArmSpecs } : {}),
      variant: pilotVariant,
    });
  }, [
    target,
    jobKey,
    selectedJobId,
    suite,
    defaultSuite,
    selectedGroupSuites,
    preRegisteredClaim,
    attempts,
    nConcurrent,
    currentModel,
    allCandidateArmSpecs,
    pilotVariant,
  ]);

  const combinedCostDisplay = useMemo(() => {
    if (selectedSuiteTaskCount === null) {
      return 'unknown (suite task count unavailable — never $0)';
    }
    const allArmPreviews = [
      currentCost?.preview ?? null,
      candidateCost?.preview ?? null,
      ...extraCandidates.map((_, idx) => extraCandidateCosts[idx]?.preview ?? null),
    ];
    if (allArmPreviews.some((p) => !p || !p.known || p.estimated_median_usd === null)) {
      return 'unknown (list price unavailable — never $0)';
    }
    const totalUsd = allArmPreviews.reduce((acc, p) => acc + (p?.estimated_median_usd ?? 0), 0);
    if (candidateCount === 1) {
      return `$${totalUsd.toFixed(2)} across 2 arms (current + candidate)`;
    }
    return `$${totalUsd.toFixed(2)} across ${totalArmCount} arms (current + ${candidateCount} candidates)`;
  }, [
    selectedSuiteTaskCount,
    currentCost,
    candidateCost,
    extraCandidates,
    extraCandidateCosts,
    candidateCount,
    totalArmCount,
  ]);
  const perTrialCombinedUsd = useMemo(() => {
    const curPerTrial =
      currentCost?.preview?.known && currentCost.preview.per_trial_median_usd !== null
        ? currentCost.preview.per_trial_median_usd
        : null;
    if (curPerTrial === null) return null;
    const candPerTrial =
      candidateCost?.preview?.known && candidateCost.preview.per_trial_median_usd !== null
        ? candidateCost.preview.per_trial_median_usd
        : null;
    if (candPerTrial === null) return null;
    let total = curPerTrial + candPerTrial;
    for (let i = 0; i < extraCandidates.length; i += 1) {
      const p = extraCandidateCosts[i]?.preview;
      if (!p || !p.known || p.per_trial_median_usd === null) return null;
      total += p.per_trial_median_usd;
    }
    return total;
  }, [currentCost, candidateCost, extraCandidates, extraCandidateCosts]);

  const capMaxLaunch = actionsStatus?.maxLaunchUsd ?? null;
  const groupCapRows = selectedGroupSuites.map((spec) => {
    const info = allSuites.find((s) => s.suitePath === spec.suite) ?? null;
    const taskCount = info && info.tasks.length > 0 ? info.tasks.length : shippedTaskCount(spec.suite);
    const estUsd =
      taskCount !== null && perTrialCombinedUsd !== null
        ? Math.round(perTrialCombinedUsd * taskCount * attempts * 100) / 100
        : null;
    return {
      role: spec.role,
      suite: spec.suite,
      taskCount,
      estUsd,
      countedUsd: estUsd ?? capMaxLaunch,
    };
  });
  const groupCapSumKnown =
    groupCapRows.length > 0 && groupCapRows.every((r) => r.countedUsd !== null)
      ? Math.round(groupCapRows.reduce((acc, r) => acc + (r.countedUsd ?? 0), 0) * 100) / 100
      : null;
  const valueRoleSuites = filterSuitesForRole(
    allSuites,
    'value',
    new Set([groupGuardSuite, groupDiagnosticSuite].filter(Boolean))
  );
  const guardRoleSuites = filterSuitesForRole(
    allSuites,
    'guard',
    new Set([groupValueSuite, groupDiagnosticSuite].filter(Boolean))
  );
  const diagnosticRoleSuites = filterSuitesForRole(
    allSuites,
    'diagnostic',
    new Set([groupValueSuite, groupGuardSuite].filter(Boolean))
  );

  const bannerSuiteInfo =
    (groupValueSuite.trim() ? allSuites.find((s) => s.suitePath === groupValueSuite.trim()) : null) ??
    (selectedGroupSuites[0] ? allSuites.find((s) => s.suitePath === selectedGroupSuites[0].suite) : null) ??
    selectedSuiteInfo;
  const bannerTaskCount = bannerSuiteInfo
    ? bannerSuiteInfo.tasks.length > 0
      ? bannerSuiteInfo.tasks.length
      : shippedTaskCount(bannerSuiteInfo.suitePath)
    : null;
  const e6Banner = bannerSuiteInfo?.profile
    ? buildE6BannerState({
        profile: bannerSuiteInfo.profile,
        taskCount: bannerTaskCount,
        attempts,
        claim: preRegisteredClaim,
        candidateCount,
      })
    : null;

  const handlePropose = async () => {
    if (!target || !armSpec || armValidationError) return;
    setGuardrailRefusal(null);
    setConfirmRefused(false);
    setPrepared(null);
    setProposeBusy(true);
    try {
      const requestBody = buildMeasureProposeRequest({
        target,
        jobKey,
        suite: suite.trim() || defaultSuite,
        ...(selectedGroupSuites.length > 0 ? { suites: selectedGroupSuites, preRegisteredClaim } : {}),
        attempts,
        nConcurrent,
        currentModel: currentModel || null,
        ...(allCandidateArmSpecs.length > 0 ? { candidateArms: allCandidateArmSpecs } : {}),
        variant: pilotVariant,
        reason: skippingRecommendedPilot ? formatSkipPilotReason(skipPilotReason) : null,
      });
      const res = await prepareAppAction(requestBody);
      if (
        !res ||
        typeof res.confirm_token !== 'string' ||
        !res.confirm_token.trim() ||
        !res.card ||
        typeof res.card !== 'object'
      ) {
        setGuardrailRefusal({
          error: 'Action broker returned no confirmation token; use the CLI fallback below.',
          nextAction: null,
        });
        return;
      }
      setPrepared(res);
    } catch (e) {
      if (e instanceof AppActionError && e.status === 404) {
        setGuardrailRefusal({
          error: `${UPGRADE_NOT_FINISHED_NOTE} (in-app action broker route is not active yet).`,
          nextAction: 'Use the 1-click CLI command or Workspace Job UI link below.',
        });
      } else if (e instanceof AppActionError) {
        setGuardrailRefusal({
          error: e.message,
          nextAction: e.nextAction,
        });
      } else {
        setGuardrailRefusal({
          error: e instanceof Error ? e.message : String(e),
          nextAction: null,
        });
      }
    } finally {
      setProposeBusy(false);
    }
  };

  const copyCli = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(cliCommand);
        setCopiedCli(true);
        setTimeout(() => setCopiedCli(false), 2000);
      }
    } catch {
      // Fallback: command text is directly selectable in <pre>.
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl max-h-[85vh] overflow-y-auto overflow-x-hidden">
        <DialogHeader className="min-w-0">
          <DialogTitle className="flex items-center gap-2 min-w-0">
            <FlaskConical className="size-4 shrink-0 text-primary" />
            <span className="truncate" title={target ? `Measure it first: ${target.name}` : 'Measure it first'}>
              Measure it first{target ? `: ${target.name}` : ''}
            </span>
          </DialogTitle>
          <DialogDescription className="break-words">
            Compare a <code>candidate</code> arm against <code>current</code> on your benchmark suite before promoting
            the change for everyone.
          </DialogDescription>
        </DialogHeader>

        {launched ? (
          <div className="min-w-0 space-y-3 text-xs" data-testid="measure-launched-summary">
            <Alert variant={launched.partialLaunch ? 'destructive' : 'default'}>
              {launched.partialLaunch ? (
                <AlertTriangle className="size-4" />
              ) : (
                <CheckCircle2 className="size-4 text-primary" />
              )}
              <AlertTitle className="text-xs font-semibold">
                {launched.partialLaunch
                  ? `Partial measurement-group launch (${launched.childRuns?.length ?? 0} started, ${launched.failedChildren?.length ?? 0} failed)`
                  : launched.childRuns && launched.childRuns.length > 0
                    ? `Measurement group started (${launched.childRuns.length} child runs)`
                    : 'Evaluation run started'}
              </AlertTitle>
              <AlertDescription className="space-y-1 text-xs">
                {launched.childRuns && launched.childRuns.length > 0 ? (
                  <>
                    {launched.measurementGroup && (
                      <div>
                        Group <code>{launched.measurementGroup}</code> · roster{' '}
                        <code>{launched.measurementGroupRoles}</code>.
                      </div>
                    )}
                    <ul className="list-disc pl-4 space-y-0.5">
                      {launched.childRuns.map((c) => (
                        <li key={`${c.role}:${c.run_id}`}>
                          <strong>{c.role}</strong> (<code>{c.suite}</code>):{' '}
                          {c.result_ref ? (
                            <ExternalLink href={c.result_ref}>Open Databricks Job run {c.run_id}</ExternalLink>
                          ) : (
                            <code>{c.run_id}</code>
                          )}
                        </li>
                      ))}
                    </ul>
                    {launched.partialLaunch && launched.failedChildren && launched.failedChildren.length > 0 && (
                      <div className="space-y-0.5 pt-1" data-testid="measure-partial-launch-warning">
                        <div>
                          <strong>Failed to start (no silent retry):</strong>{' '}
                          {launched.failedChildren.map((f) => `${f.role} (${f.suite}): ${f.error}`).join('; ')}
                        </div>
                        {launched.cancelResults && launched.cancelResults.length > 0 && (
                          <div data-testid="measure-partial-launch-cancellations">
                            <strong>Cleanup cancellations:</strong>{' '}
                            {launched.cancelResults
                              .map((c) =>
                                c.cancelled
                                  ? `${c.role} run ${c.run_id} cancelled`
                                  : `${c.role} run ${c.run_id} CANCEL FAILED (${c.error ?? 'error'})`
                              )
                              .join('; ')}
                          </div>
                        )}
                        <div>
                          Group incomplete: cannot approve. Check the Evaluations page for the incomplete status.
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    <div>
                      Started {totalArmCount}-arm comparison run <code>{launched.runId}</code>.
                    </div>
                    {launched.runUrl && (
                      <div>
                        <ExternalLink href={launched.runUrl}>Open Databricks Job run {launched.runId}</ExternalLink>
                      </div>
                    )}
                  </>
                )}
                {launched.auditWarning && <div className="text-warning-foreground">{launched.auditWarning}</div>}
                <div>
                  Track gate verdicts on{' '}
                  <Link to="/evals?view=evals" className="underline font-medium">
                    Evaluations
                  </Link>
                  .
                </div>
              </AlertDescription>
            </Alert>
            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                Done
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="min-w-0 space-y-3.5 text-xs" data-testid="measure-candidate-modal">
            {target && declaredCoverageUnion.declaredTaskCount === 0 ? (
              <Alert className="border-warning/50 bg-warning/10 py-2" data-testid="measure-coverage-banner">
                <AlertTriangle className="size-4 text-warning-foreground" />
                <AlertTitle className="text-xs font-semibold">0 custom tasks declare coverage for this part</AlertTitle>
                <AlertDescription className="space-y-1.5 text-[11px]">
                  <div>
                    No adopted <code>task.toml</code> currently lists <code>{target.name}</code> under{' '}
                    <code>[metadata] covers_*</code>. You can still run the suite, or build a targeted benchmark task
                    first:
                  </div>
                  <div>
                    <Link
                      to={benchmarkDeepLink}
                      className="inline-flex items-center gap-1 font-semibold text-primary underline break-all"
                      onClick={() => onOpenChange(false)}
                    >
                      Build test from sessions using this part ({benchmarkDeepLink})
                    </Link>
                  </div>
                </AlertDescription>
              </Alert>
            ) : target ? (
              <div
                data-testid="measure-coverage-banner"
                className="rounded-md border border-border/70 bg-muted/25 px-3 py-2 flex flex-wrap items-center justify-between gap-2"
              >
                <span>
                  Covered by <strong>{declaredCoverageUnion.declaredTaskCount}</strong> custom task
                  {declaredCoverageUnion.declaredTaskCount === 1 ? '' : 's'}
                </span>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {declaredCoverageUnion.declaredTasks.slice(0, 6).join(', ')}
                </span>
              </div>
            ) : null}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
              <label className="min-w-0 space-y-1">
                <span className="font-medium text-foreground">Evaluation Job (harness)</span>
                <select
                  aria-label="Evaluation Job harness"
                  className="w-full min-w-0 rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                  value={jobKey}
                  onChange={(e) => {
                    const nextJobKey = e.target.value as 'cap_harbor_regression' | 'cap_harbor_codex';
                    setJobKey(nextJobKey);
                    setCurrentModel(defaultModelForJob(nextJobKey));
                    setPrepared(null);
                    setConfirmRefused(false);
                  }}
                >
                  <option value="cap_harbor_regression">Claude Code (cap_harbor_regression)</option>
                  <option value="cap_harbor_codex">Codex (cap_harbor_codex)</option>
                </select>
              </label>

              <label className="min-w-0 space-y-1">
                <span className="font-medium text-foreground">Suite</span>
                {generalSuites.length > 0 || targetedSuites.length > 0 || shippedSuites.length > 0 ? (
                  <select
                    aria-label="Choose benchmark suite"
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                    value={selectedSuiteInfo ? selectedSuiteInfo.suitePath : '__custom__'}
                    onChange={(e) => {
                      if (e.target.value === '__custom__') {
                        setAdvancedOpen(true);
                      } else {
                        setSuite(e.target.value);
                        setPilotOverride(null);
                        setSkipPilotReason('');
                        setPrepared(null);
                        setConfirmRefused(false);
                      }
                    }}
                  >
                    {generalSuites.length > 0 && (
                      <optgroup label="Active default & general suites">
                        {generalSuites.map((s) => (
                          <option key={s.suitePath} value={s.suitePath}>
                            {s.suitePath}
                            {s.isActiveDefault ? ' (active default)' : ''}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {targetedSuites.length > 0 && (
                      <optgroup label="Opt-in targeted suites">
                        {targetedSuites.map((s) => (
                          <option key={s.suitePath} value={s.suitePath}>
                            {s.suitePath} ({s.tasks.length} {s.tasks.length === 1 ? 'task' : 'tasks'})
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {shippedSuites.length > 0 && (
                      <optgroup label="Shipped release suites">
                        {shippedSuites.map((s) => (
                          <option key={s.suitePath} value={s.suitePath}>
                            {s.suitePath}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    <option value="__custom__">Custom suite path…</option>
                  </select>
                ) : (
                  <div className="rounded-md border border-border bg-muted/30 px-2.5 py-1.5 font-mono text-xs text-foreground truncate">
                    {suite}
                  </div>
                )}
              </label>
            </div>

            {selectedSuiteInfo && selectedSuiteInfo.unprovenTasks.length > 0 && (
              <Alert className="border-warning/50 bg-warning/10 py-2" data-testid="unproven-suite-advisory">
                <AlertTriangle className="size-4 text-warning-foreground" />
                <AlertTitle className="text-xs font-semibold">
                  Unproven custom task{selectedSuiteInfo.unprovenTasks.length === 1 ? '' : 's'} in selected suite
                </AlertTitle>
                <AlertDescription className="text-[11px] space-y-1">
                  <div>
                    The following task{selectedSuiteInfo.unprovenTasks.length === 1 ? " hasn't" : "s haven't"} been
                    verified yet (no recorded reference-pass + empty-fail sanity check for this version):{' '}
                    <span className="font-mono">{selectedSuiteInfo.unprovenTasks.join(', ')}</span>.
                  </div>
                  <div>Advisory only — you can still launch, or run an oracle/nop proof first.</div>
                </AlertDescription>
              </Alert>
            )}

            {e6Banner && bannerSuiteInfo && (
              <div
                data-testid="e6-prelaunch-banner"
                className="rounded-md border border-border/70 bg-muted/20 p-3 space-y-2 text-[11px]"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-foreground">
                    Pre-launch power &amp; pre-registration (<code>{bannerSuiteInfo.suitePath}</code>)
                  </span>
                  <Badge variant={e6Banner.disableClaim ? 'destructive' : 'outline'} className="font-mono text-[10px]">
                    {e6Banner.disableClaim
                      ? 'Claims disabled (missing margin)'
                      : `Pre-registered claim: ${e6Banner.claimLabel}`}
                  </Badge>
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
                  <span>
                    <strong className="text-foreground">Margin:</strong>{' '}
                    {e6Banner.marginPoints !== null ? `${e6Banner.marginPoints} pts` : 'missing'}
                    {e6Banner.marginRationale ? ` (${e6Banner.marginRationale})` : ''}
                  </span>
                  {e6Banner.targetGainPoints !== null && (
                    <span>
                      <strong className="text-foreground">Target gain:</strong> +{e6Banner.targetGainPoints} pts
                    </span>
                  )}
                  {e6Banner.plannedPower !== null && (
                    <span data-testid="e6-planned-power">
                      <strong className="text-foreground">Planned power:</strong> about{' '}
                      {e6Banner.plannedPower.toFixed(2)} ({Math.round(e6Banner.plannedPower * 100)}%)
                      {e6Banner.candidateCount > 1 ? ` (adjusted for ${e6Banner.candidateCount} candidates)` : ''}
                    </span>
                  )}
                  {e6Banner.preRegistrationDigestPrefix && (
                    <span>
                      <strong className="text-foreground">Pre-reg digest:</strong>{' '}
                      <code className="font-mono text-foreground">{e6Banner.preRegistrationDigestPrefix}</code>
                    </span>
                  )}
                </div>
                {e6Banner.warnings.length > 0 && (
                  <ul className="space-y-1 pt-0.5" data-testid="e6-prelaunch-warnings">
                    {e6Banner.warnings.map((w) => (
                      <li
                        key={w.id}
                        data-testid={`e6-warning-${w.id}`}
                        className={
                          w.severity === 'error'
                            ? 'flex items-start gap-1.5 text-destructive font-medium'
                            : 'flex items-start gap-1.5 text-warning-foreground'
                        }
                      >
                        <AlertTriangle className="size-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                        <span>{w.message}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {showCodexMcpWarning && (
              <Alert className="border-warning/50 bg-warning/10 py-2">
                <AlertTriangle className="size-4 text-warning-foreground" />
                <AlertTitle className="text-xs font-semibold">Codex Sandbox MCP override notice</AlertTitle>
                <AlertDescription className="text-[11px]">{CODEX_MCP_SANDBOX_WARNING}</AlertDescription>
              </Alert>
            )}

            {showCodexSubagentsNote && (
              <Alert className="border-warning/50 bg-warning/10 py-2" data-testid="codex-subagents-unsupported-note">
                <AlertTriangle className="size-4 text-warning-foreground" />
                <AlertTitle className="text-xs font-semibold">Subagents are Claude Code only</AlertTitle>
                <AlertDescription className="text-[11px]">
                  Codex (<code>cap_harbor_codex</code>) does not support <code>subagents_dir</code>; your subagents
                  selection is omitted from Codex arms. Switch back to Claude Code (<code>cap_harbor_regression</code>)
                  to include subagents.
                </AlertDescription>
              </Alert>
            )}

            {selectedGroupSuites.length > 0 && (
              <div
                data-testid="group-cap-arithmetic"
                className="rounded-md border border-border/70 bg-background/80 px-3 py-2 space-y-1 text-[11px]"
              >
                <div className="font-medium text-foreground">
                  Spend-cap arithmetic before prepare (unpriced children count as max launch cap, never $0)
                </div>
                <ul className="space-y-0.5 font-mono text-muted-foreground">
                  {groupCapRows.map((row) => (
                    <li key={`${row.role}:${row.suite}`}>
                      {row.role} ({row.suite}
                      {row.taskCount !== null ? `, ${row.taskCount} tasks` : ', unknown size'}):{' '}
                      {row.estUsd !== null
                        ? `$${row.estUsd.toFixed(2)}`
                        : capMaxLaunch !== null
                          ? `unknown (counts as $${capMaxLaunch.toFixed(2)} max)`
                          : 'unknown (counts as max_launch_usd)'}
                    </li>
                  ))}
                </ul>
                <div className="text-muted-foreground">
                  Combined cap total:{' '}
                  <strong className="font-mono text-foreground">
                    {groupCapSumKnown !== null ? `$${groupCapSumKnown.toFixed(2)}` : 'unknown'}
                  </strong>
                  {capMaxLaunch !== null && (
                    <>
                      {' '}
                      · per-launch cap <span className="font-mono">${capMaxLaunch.toFixed(2)}</span>
                    </>
                  )}
                  {actionsStatus?.dailyUsdCap !== null && actionsStatus?.dailyUsdCap !== undefined && (
                    <>
                      {' '}
                      · 24h spend{' '}
                      <span className="font-mono">
                        ${actionsStatus.dailySpentUsd.toFixed(2)} / ${actionsStatus.dailyUsdCap.toFixed(2)}
                      </span>
                    </>
                  )}
                </div>
              </div>
            )}

            {effectivePrimaryArm && (
              <div
                data-testid="measure-primary-arm-card"
                className="min-w-0 rounded-md border border-border/70 bg-muted/15 p-3 space-y-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-medium text-foreground">Candidate arm 1</div>
                    <div data-testid="arm-setup-summary-0" className="text-[11px] text-muted-foreground break-words">
                      {jobKey === 'cap_harbor_regression'
                        ? primarySummaryLabel
                        : formatArmSetupSummary({ ...effectivePrimaryArm, subagentsDir: '' }, currentSetup)}
                    </div>
                  </div>
                  {whatChangedWhatPreset && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid="measure-preset-what-changed-what"
                      onClick={handleApplyWhatChangedWhat}
                    >
                      What changed what
                    </Button>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <label className="space-y-1">
                    <span className="text-[11px] font-medium text-foreground">Arm name</span>
                    <input
                      type="text"
                      aria-label="Candidate 1 arm name"
                      data-testid="candidate-arm-name-0"
                      className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                      value={effectivePrimaryArm.name}
                      onChange={(e) =>
                        updatePrimaryArm((prev) => ({ ...prev, name: e.target.value, nameEdited: true }), {
                          manualName: true,
                        })
                      }
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[11px] font-medium text-foreground">Model</span>
                    <select
                      aria-label="Candidate 1 model"
                      data-testid="candidate-arm-model-0"
                      className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                      value={effectivePrimaryArm.model}
                      onChange={(e) => updatePrimaryArm((prev) => ({ ...prev, model: e.target.value }))}
                    >
                      <option value="">Same as current ({currentModelLabel})</option>
                      {effectivePrimaryArm.model &&
                        !selectableModels.some(
                          (m) => m.fqn === effectivePrimaryArm.model || m.shortName === effectivePrimaryArm.model
                        ) && <option value={effectivePrimaryArm.model}>{effectivePrimaryArm.model}</option>}
                      {selectableModels.map((m) => (
                        <option key={m.fqn} value={m.fqn}>
                          {m.shortName} ({m.fqn})
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                {availableSkillOptions.length > 0 && (
                  <div className="space-y-1" data-testid="candidate-arm-skills-0">
                    <div className="text-[11px] font-medium text-foreground">
                      Skills: your current skills stay on unless you uncheck them
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {availableSkillOptions.map((skill) => {
                        const checked = effectivePrimaryArm.skills.includes(skill.folder);
                        return (
                          <label
                            key={skill.folder}
                            className="inline-flex items-center gap-1.5 rounded border border-border/70 bg-background px-2 py-1 text-[11px] cursor-pointer"
                          >
                            <input
                              type="checkbox"
                              aria-label={`Candidate 1 skill ${skill.skillName}`}
                              checked={checked}
                              onChange={(e) => {
                                const isChecked = e.target.checked;
                                updatePrimaryArm((prev) => ({
                                  ...prev,
                                  skills: isChecked
                                    ? normalizeSkillList([...prev.skills, skill.folder])
                                    : prev.skills.filter((s) => s !== skill.folder),
                                }));
                              }}
                            />
                            <span className="font-mono">{skill.skillName}</span>
                            {skill.inConfig && <span className="text-[10px] text-muted-foreground">(current)</span>}
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}

                {availableMcpOptions.length > 0 && (
                  <div className="space-y-1" data-testid="candidate-arm-mcp-0">
                    <div className="text-[11px] font-medium text-foreground">
                      MCP servers: your current servers stay on unless you uncheck them
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {availableMcpOptions.map((mcp) => {
                        const checked = effectivePrimaryArm.mcpServers.includes(mcp.fqn);
                        return (
                          <label
                            key={mcp.fqn}
                            className="inline-flex items-center gap-1.5 rounded border border-border/70 bg-background px-2 py-1 text-[11px] cursor-pointer"
                          >
                            <input
                              type="checkbox"
                              aria-label={`Candidate 1 MCP ${mcp.shortName}`}
                              checked={checked}
                              onChange={(e) => {
                                const isChecked = e.target.checked;
                                updatePrimaryArm((prev) => ({
                                  ...prev,
                                  mcpServers: isChecked
                                    ? normalizeMcpList([...prev.mcpServers, mcp.fqn])
                                    : prev.mcpServers.filter((m) => m !== mcp.fqn),
                                }));
                              }}
                            />
                            <span className="font-mono">{mcp.shortName}</span>
                            {mcp.inConfig && <span className="text-[10px] text-muted-foreground">(current)</span>}
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}

                {jobKey === 'cap_harbor_regression' &&
                  effectivePrimaryArm.agent !== 'command' &&
                  availableSubagentsOptions.length > 0 && (
                    <label className="block space-y-1">
                      <span className="text-[11px] font-medium text-foreground">
                        Subagents directory (Claude Code governed overlay)
                      </span>
                      <select
                        aria-label="Candidate 1 subagents directory"
                        data-testid="candidate-arm-subagents-0"
                        className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                        value={effectivePrimaryArm.subagentsDir ?? ''}
                        onChange={(e) =>
                          updatePrimaryArm((prev) => ({
                            ...prev,
                            subagentsDir: e.target.value,
                          }))
                        }
                      >
                        <option value="">None (no subagents)</option>
                        {availableSubagentsOptions.map((opt) => (
                          <option key={opt.path} value={opt.path}>
                            {opt.slug} ({opt.files.length} .md —{' '}
                            {opt.source === 'applied_inputs' ? 'applied overlay' : 'study_config'})
                          </option>
                        ))}
                      </select>
                    </label>
                  )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <label className="space-y-1">
                    <span className="text-[11px] font-medium text-foreground">Arm runtime</span>
                    <select
                      aria-label="Candidate 1 arm runtime"
                      data-testid="candidate-arm-agent-0"
                      className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                      value={effectivePrimaryArm.agent === 'command' ? 'command' : 'default'}
                      onChange={(e) => {
                        const nextAgent = e.target.value === 'command' ? 'command' : 'default';
                        updatePrimaryArm((prev) => ({
                          ...prev,
                          agent: nextAgent,
                          ...(nextAgent === 'command' ? { subagentsDir: '', instructionsFile: '' } : {}),
                        }));
                      }}
                    >
                      <option value="default">
                        Harness default ({jobKey === 'cap_harbor_codex' ? 'codex' : 'claude-code'})
                      </option>
                      <option value="command">BYO command runtime (agent=command)</option>
                    </select>
                  </label>

                  {jobKey === 'cap_harbor_regression' &&
                    effectivePrimaryArm.agent !== 'command' &&
                    availableInstructionsFiles.length > 0 && (
                      <label className="space-y-1">
                        <span className="text-[11px] font-medium text-foreground">
                          Lead instructions (CLAUDE.md overlay)
                        </span>
                        <select
                          aria-label="Candidate 1 instructions file"
                          data-testid="candidate-arm-instructions-0"
                          className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                          value={effectivePrimaryArm.instructionsFile ?? ''}
                          onChange={(e) =>
                            updatePrimaryArm((prev) => ({
                              ...prev,
                              instructionsFile: e.target.value,
                            }))
                          }
                        >
                          <option value="">None (no lead CLAUDE.md)</option>
                          {availableInstructionsFiles.map((opt) => (
                            <option key={opt.path} value={opt.path}>
                              {opt.label} ({opt.source === 'applied_inputs' ? 'applied overlay' : 'study_config'})
                            </option>
                          ))}
                        </select>
                      </label>
                    )}

                  {(jobKey === 'cap_harbor_regression' || effectivePrimaryArm.agent === 'command') &&
                    availableDropinsDirs.length > 0 && (
                      <label className="space-y-1">
                        <span className="text-[11px] font-medium text-foreground">
                          Claude drop-ins (5[6-9]-*.json overlay)
                        </span>
                        <select
                          aria-label="Candidate 1 claude dropins directory"
                          data-testid="candidate-arm-dropins-0"
                          className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                          value={effectivePrimaryArm.claudeDropinsDir ?? ''}
                          onChange={(e) =>
                            updatePrimaryArm((prev) => ({
                              ...prev,
                              claudeDropinsDir: e.target.value,
                            }))
                          }
                        >
                          <option value="">None</option>
                          {availableDropinsDirs.map((opt) => (
                            <option key={opt.path} value={opt.path}>
                              {opt.label} ({opt.source === 'applied_inputs' ? 'applied overlay' : 'study_config'})
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                </div>

                {effectivePrimaryArm.agent === 'command' && (
                  <div
                    data-testid="candidate-arm-byo-fields-0"
                    className="rounded-md border border-border/60 bg-background/80 p-2.5 space-y-2"
                  >
                    <label className="block space-y-1">
                      <span className="text-[11px] font-medium text-foreground">
                        BYO command argv JSON (argv[0] under /opt/ or /usr/local/bin/, no shell)
                      </span>
                      <input
                        type="text"
                        aria-label="Candidate 1 command_argv_json"
                        data-testid="candidate-arm-command-argv-0"
                        placeholder='["/opt/cap-byo-venv/bin/python", "-I", "/etc/cap-byo-agent/config/driver.py"]'
                        className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                        value={effectivePrimaryArm.commandArgvJson ?? ''}
                        onChange={(e) => updatePrimaryArm((prev) => ({ ...prev, commandArgvJson: e.target.value }))}
                      />
                    </label>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      {availableByoConfigDirs.length > 0 && (
                        <label className="space-y-1">
                          <span className="text-[11px] font-medium text-foreground">BYO config_dir</span>
                          <select
                            aria-label="Candidate 1 command_config_dir"
                            data-testid="candidate-arm-command-config-0"
                            className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                            value={effectivePrimaryArm.commandConfigDir ?? ''}
                            onChange={(e) =>
                              updatePrimaryArm((prev) => ({ ...prev, commandConfigDir: e.target.value }))
                            }
                          >
                            <option value="">None</option>
                            {availableByoConfigDirs.map((opt) => (
                              <option key={opt.path} value={opt.path}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      {availableByoReqFiles.length > 0 && (
                        <label className="space-y-1">
                          <span className="text-[11px] font-medium text-foreground">Hash-pinned requirements</span>
                          <select
                            aria-label="Candidate 1 command_setup_requirements"
                            data-testid="candidate-arm-command-reqs-0"
                            className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                            value={effectivePrimaryArm.commandSetupRequirements ?? ''}
                            onChange={(e) =>
                              updatePrimaryArm((prev) => ({ ...prev, commandSetupRequirements: e.target.value }))
                            }
                          >
                            <option value="">None (pre-baked image)</option>
                            {availableByoReqFiles.map((opt) => (
                              <option key={opt.path} value={opt.path}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      {availableByoWheelhouseDirs.length > 0 && (
                        <label className="space-y-1">
                          <span className="text-[11px] font-medium text-foreground">Air-gapped wheelhouse</span>
                          <select
                            aria-label="Candidate 1 command_pip_find_links"
                            data-testid="candidate-arm-command-wheelhouse-0"
                            className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                            value={effectivePrimaryArm.commandPipFindLinks ?? ''}
                            onChange={(e) =>
                              updatePrimaryArm((prev) => ({ ...prev, commandPipFindLinks: e.target.value }))
                            }
                          >
                            <option value="">None</option>
                            {availableByoWheelhouseDirs.map((opt) => (
                              <option key={opt.path} value={opt.path}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                    </div>
                    <label className="block space-y-1">
                      <span className="text-[11px] font-medium text-foreground">
                        Non-secret env allowlist (optional, one KEY=VALUE per line)
                      </span>
                      <textarea
                        rows={2}
                        aria-label="Candidate 1 command_env_allowlist"
                        data-testid="candidate-arm-command-env-0"
                        placeholder="CAP_ARM_LABEL=byo-a"
                        className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                        value={effectivePrimaryArm.commandEnvAllowlistRaw ?? ''}
                        onChange={(e) =>
                          updatePrimaryArm((prev) => ({ ...prev, commandEnvAllowlistRaw: e.target.value }))
                        }
                      />
                    </label>
                  </div>
                )}

                {presetTruncatedNotice && (
                  <Alert className="border-warning/50 bg-warning/10 py-2" data-testid="measure-preset-truncated-notice">
                    <AlertTriangle className="size-4 text-warning-foreground" />
                    <AlertDescription className="text-[11px]">{presetTruncatedNotice}</AlertDescription>
                  </Alert>
                )}
              </div>
            )}

            {armValidationError && (
              <Alert variant="destructive" className="py-2" data-testid="measure-arm-validation-errors">
                <AlertTriangle className="size-4" />
                <AlertTitle className="text-xs font-semibold">Invalid candidate arm configuration</AlertTitle>
                <AlertDescription className="text-[11px]">{armValidationError}</AlertDescription>
              </Alert>
            )}

            <div className="min-w-0 rounded-md border border-border/70 bg-background p-3 space-y-1.5 break-words">
              <div className="font-medium text-foreground">
                Estimated {totalArmCount}-arm token cost (from LIVE destination routing)
              </div>
              {effectivePrimaryArm && (
                <div
                  className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground break-all"
                  data-testid="measure-arm-models"
                >
                  <span>
                    <strong>current:</strong> <code className="text-foreground">{currentModelLabel}</code>
                  </span>
                  <span>
                    <strong>{effectivePrimaryArm.name.trim() || 'candidate'}:</strong>{' '}
                    <code className="text-foreground">{formatArmRealModelLabel(effectivePrimaryArm)}</code>
                  </span>
                  {extraCandidates.map((extra) => (
                    <span key={extra.id}>
                      <strong>{extra.name.trim() || 'extra candidate'}:</strong>{' '}
                      <code className="text-foreground">{formatArmRealModelLabel(extra)}</code>
                    </span>
                  ))}
                </div>
              )}
              {costLoading ? (
                <Loading rows={1} />
              ) : (
                <div className="space-y-1 text-[11px]">
                  <div>
                    <strong>Current arm</strong> (<code>{currentModelLabel}</code> ·{' '}
                    {effectiveCurrentLivePricingModel ?? 'live destination unavailable'}):{' '}
                    <span className="font-mono">
                      {formatUsdRange(currentCost?.preview ?? null, selectedSuiteTaskCount !== null)}
                    </span>
                  </div>
                  <div>
                    <strong>Candidate arm</strong> (<code>{primarySummaryLabel || 'candidate'}</code> ·{' '}
                    {effectiveCandidateLivePricingModel ?? 'live destination unavailable'}):{' '}
                    <span className="font-mono">
                      {formatUsdRange(candidateCost?.preview ?? null, selectedSuiteTaskCount !== null)}
                    </span>
                  </div>
                  {extraCandidates.map((extra, idx) => (
                    <div key={extra.id} data-testid={`extra-candidate-cost-${idx}`}>
                      <strong>Extra candidate</strong> (<code>{extra.name.trim() || `candidate-${idx + 2}`}</code> ·{' '}
                      {formatArmSetupSummary(extra, currentSetup)} ·{' '}
                      {extraCandidatePricingModels[idx] ?? 'live destination unavailable'}):{' '}
                      <span className="font-mono">
                        {formatUsdRange(extraCandidateCosts[idx]?.preview ?? null, selectedSuiteTaskCount !== null)}
                      </span>
                    </div>
                  ))}
                  <div className="pt-0.5 text-muted-foreground">
                    <strong>Total preview:</strong>{' '}
                    <span className="font-mono text-foreground">{combinedCostDisplay}</span>
                  </div>
                  {candidateCount > 1 && (
                    <div className="text-[11px] text-muted-foreground" data-testid="measure-multi-arm-note">
                      {MULTI_ARM_TRADEOFF_NOTE}
                    </div>
                  )}
                </div>
              )}
              <AttemptsExplainerBlock
                testId="measure-attempts-explainer"
                compact
                className="mt-1.5"
                input={{
                  tasks:
                    bannerTaskCount ??
                    (declaredCoverageUnion.declaredTaskCount > 0 ? declaredCoverageUnion.declaredTaskCount : null),
                  attempts,
                  basePassRate: currentCost?.preview?.base_pass_rate ?? null,
                  margin: bannerSuiteInfo?.profile?.margin ?? null,
                }}
              />
            </div>

            <div
              data-testid="measure-pilot-section"
              className="min-w-0 rounded-md border border-border/70 bg-muted/15 p-3 space-y-2 text-[11px]"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="inline-flex items-center gap-2 cursor-pointer font-medium text-foreground">
                  <input
                    id="measure-pilot-toggle"
                    type="checkbox"
                    aria-label="Pilot (discarded)"
                    checked={pilotEnabled}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setPilotOverride(next);
                      if (next) setSkipPilotReason('');
                      setPrepared(null);
                      setConfirmRefused(false);
                    }}
                  />
                  <span>Pilot (discarded)</span>
                </label>
                <div className="flex flex-wrap items-center gap-1.5">
                  {pilotRecommendation.recommended ? (
                    <Badge variant="secondary" className="text-[10px]" data-testid="measure-pilot-recommended-badge">
                      Recommended
                    </Badge>
                  ) : (
                    <Badge variant="outline" className="text-[10px]" data-testid="measure-pilot-default-off-badge">
                      Off by default
                    </Badge>
                  )}
                  {pilotVariant && (
                    <Badge
                      variant="outline"
                      className="font-mono text-[10px]"
                      data-testid="measure-pilot-variant-badge"
                    >
                      {pilotVariant}
                    </Badge>
                  )}
                </div>
              </div>
              {pilotEnabled ? (
                <p className="text-muted-foreground leading-relaxed" data-testid="measure-pilot-enabled-note">
                  Runs as discarded shakedown <code>{pilotVariant}</code> — excluded from rolling and accepted
                  baselines. After it finishes, inspect the per-task pass-rate readout with &ldquo;aced by every
                  arm&rdquo; / &ldquo;failed by every arm&rdquo; flags. {PILOT_NO_AUTO_DROP_NOTE}
                </p>
              ) : skippingRecommendedPilot ? (
                <div className="space-y-1.5" data-testid="measure-pilot-skip-box">
                  <p className="text-warning-foreground">
                    Pilot is recommended for this suite ({pilotRecommendation.reasons.join('; ')}). Provide a short
                    reason to skip it:
                  </p>
                  <input
                    type="text"
                    maxLength={120}
                    aria-label="Reason for skipping recommended pilot"
                    data-testid="measure-pilot-skip-reason"
                    placeholder="e.g. Already ran a shakedown on this suite version"
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
                    value={skipPilotReason}
                    onChange={(e) => {
                      setSkipPilotReason(e.target.value);
                      setPrepared(null);
                      setConfirmRefused(false);
                    }}
                  />
                </div>
              ) : (
                <p className="text-muted-foreground leading-relaxed" data-testid="measure-pilot-off-note">
                  Off by default for curated binary suites so you do not spend extra discarded trials. Turn on to run a{' '}
                  <code>shakedown-*</code> dry run first (cost preview above applies).
                </p>
              )}
            </div>

            <details
              open={advancedOpen || undefined}
              onToggle={(e) => setAdvancedOpen((e.currentTarget as HTMLDetailsElement).open)}
              data-testid="measure-advanced-options"
              className="min-w-0 rounded-md border border-border/70 bg-muted/15"
            >
              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-foreground hover:bg-muted/30 [&::-webkit-details-marker]:hidden">
                <span>Advanced options</span>
                <span className="flex items-center gap-1.5 text-[11px] font-normal text-muted-foreground min-w-0 truncate">
                  <span className="truncate font-mono">
                    {attempts} {attempts === 1 ? 'attempt' : 'attempts'} · {nConcurrent} concurrent
                    {candidateCount > 1 ? ` · ${totalArmCount} arms` : ''}
                    {selectedGroupSuites.length > 0
                      ? ` · group (${selectedGroupSuites.map((s) => s.role).join(',')})`
                      : ''}
                  </span>
                  <ChevronDown className="size-3.5 shrink-0" />
                </span>
              </summary>
              <div className="border-t border-border/60 p-3 space-y-3">
                <label className="block space-y-1">
                  <span className="font-medium text-foreground">Custom suite path</span>
                  <input
                    type="text"
                    aria-label="Evaluation suite path"
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                    value={suite}
                    onChange={(e) => {
                      setSuite(e.target.value);
                      setPilotOverride(null);
                      setSkipPilotReason('');
                      setPrepared(null);
                      setConfirmRefused(false);
                    }}
                  />
                </label>

                <div
                  className="min-w-0 rounded-md border border-border/70 bg-muted/20 p-3 space-y-2.5"
                  data-testid="measurement-group-picker"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      Same-window measurement group (1–3 suites, optional)
                    </span>
                    {selectedGroupSuites.length > 0 && (
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {selectedGroupSuites.map((s) => s.role).join(',')}
                      </Badge>
                    )}
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    Run 1–3 suites at the same time as one group, under one spend cap and one pre-registered claim. Each
                    suite must match the role its profile declares.
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <label className="space-y-1">
                      <span className="text-[11px] font-medium text-foreground">Value suite</span>
                      <select
                        aria-label="Measurement group value suite"
                        className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                        value={groupValueSuite}
                        onChange={(e) => {
                          setGroupValueSuite(e.target.value);
                          setPilotOverride(null);
                          setSkipPilotReason('');
                          setPrepared(null);
                          setConfirmRefused(false);
                        }}
                      >
                        <option value="">None</option>
                        {valueRoleSuites.map((s) => (
                          <option key={s.suitePath} value={s.suitePath}>
                            {s.suitePath}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="space-y-1">
                      <span className="text-[11px] font-medium text-foreground">Guard suite</span>
                      <select
                        aria-label="Measurement group guard suite"
                        className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                        value={groupGuardSuite}
                        onChange={(e) => {
                          setGroupGuardSuite(e.target.value);
                          setPilotOverride(null);
                          setSkipPilotReason('');
                          setPrepared(null);
                          setConfirmRefused(false);
                        }}
                      >
                        <option value="">None</option>
                        {guardRoleSuites.map((s) => (
                          <option key={s.suitePath} value={s.suitePath}>
                            {s.suitePath}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="space-y-1">
                      <span className="text-[11px] font-medium text-foreground">Diagnostic suite</span>
                      <select
                        aria-label="Measurement group diagnostic suite"
                        className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                        value={groupDiagnosticSuite}
                        onChange={(e) => {
                          setGroupDiagnosticSuite(e.target.value);
                          setPilotOverride(null);
                          setSkipPilotReason('');
                          setPrepared(null);
                          setConfirmRefused(false);
                        }}
                      >
                        <option value="">None</option>
                        {diagnosticRoleSuites.map((s) => (
                          <option key={s.suitePath} value={s.suitePath}>
                            {s.suitePath}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  {selectedGroupSuites.length > 0 && (
                    <label className="block space-y-1">
                      <span className="text-[11px] font-medium text-foreground">
                        Pre-registered claim (fixed before launch)
                      </span>
                      <select
                        aria-label="Pre-registered claim"
                        disabled={Boolean(e6Banner?.disableClaim)}
                        className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px] disabled:opacity-60"
                        value={preRegisteredClaim}
                        onChange={(e) => {
                          const nextClaim = e.target.value === 'safe' ? 'safe' : 'better';
                          if (nextClaim === 'safe' && e6Banner?.disableSafeClaim) return;
                          setPreRegisteredClaim(nextClaim);
                          setPrepared(null);
                          setConfirmRefused(false);
                        }}
                      >
                        <option value="better">better (value suite must read Better)</option>
                        <option value="safe" disabled={Boolean(e6Banner?.disableSafeClaim)}>
                          {e6Banner?.disableSafeClaim
                            ? 'safe (disabled — requires margin_rationale in suite profile)'
                            : 'safe (value suite must read Safe or Better)'}
                        </option>
                      </select>
                    </label>
                  )}
                </div>

                <label className="block space-y-1">
                  <span className="font-medium text-foreground">Current (baseline) model</span>
                  <select
                    aria-label="Current baseline model"
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                    value={currentModel}
                    onChange={(e) => {
                      setCurrentModel(e.target.value);
                      setPrepared(null);
                      setConfirmRefused(false);
                    }}
                  >
                    {!enabledAgents && currentModel && !selectableModels.some((m) => m.fqn === currentModel) && (
                      <option value={currentModel}>{currentModel}</option>
                    )}
                    {selectableModels.map((m) => (
                      <option key={m.fqn} value={m.fqn}>
                        {m.shortName} ({m.fqn})
                      </option>
                    ))}
                    {!currentModel && (jobKey === 'cap_harbor_codex' || selectableModels.length === 0) && (
                      <option value="">Job default ({jobDefaultService(jobKey)})</option>
                    )}
                  </select>
                  <span className="block text-[11px] text-muted-foreground">
                    {jobKey === 'cap_harbor_codex' ? (
                      'This baseline applies only to this comparison.'
                    ) : (
                      <>
                        Defaults to this harness&apos;s installed default from <code>coding-agent-config.json</code>.
                        Nightly canary Jobs stay pinned on <code>coding_default</code>.
                      </>
                    )}
                  </span>
                </label>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="space-y-1">
                    <span className="font-medium text-foreground">Attempts per task (1–{MAX_EVAL_ATTEMPTS})</span>
                    <input
                      type="number"
                      min={1}
                      max={MAX_EVAL_ATTEMPTS}
                      aria-label="Attempts per task"
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                      value={attempts}
                      onChange={(e) => {
                        setAttempts(Math.max(1, Math.min(MAX_EVAL_ATTEMPTS, Number(e.target.value) || 1)));
                        setPrepared(null);
                        setConfirmRefused(false);
                      }}
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="font-medium text-foreground">Concurrency (1–{MAX_EVAL_CONCURRENT})</span>
                    <input
                      type="number"
                      min={1}
                      max={MAX_EVAL_CONCURRENT}
                      aria-label="Trial concurrency"
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                      value={nConcurrent}
                      onChange={(e) => {
                        setNConcurrent(Math.max(1, Math.min(MAX_EVAL_CONCURRENT, Number(e.target.value) || 1)));
                        setPrepared(null);
                        setConfirmRefused(false);
                      }}
                    />
                  </label>
                </div>

                {armSpec && (
                  <div
                    className="min-w-0 rounded-md border border-border/70 bg-muted/20 p-3 space-y-2.5"
                    data-testid="measure-extra-candidates"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-foreground">
                        Candidate arms ({candidateCount} of {MAX_EVAL_CANDIDATE_ARMS} max · {totalArmCount} arms total)
                      </span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-testid="measure-add-candidate"
                        disabled={!canAddCandidate}
                        onClick={handleAddCandidate}
                      >
                        Add candidate
                      </Button>
                    </div>
                    <p className="text-[11px] text-muted-foreground" data-testid="multi-arm-tradeoff-note">
                      Default is 1 candidate (2 arms: <code>current</code> vs candidate). {MULTI_ARM_TRADEOFF_NOTE}
                    </p>
                    {extraCandidates.map((extra, idx) => (
                      <div
                        key={extra.id}
                        data-testid={`extra-candidate-row-${idx}`}
                        className="rounded-md border border-border/60 bg-background/80 p-2.5 space-y-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0 space-y-0.5">
                            <div className="text-[11px] font-medium text-foreground">Extra candidate #{idx + 2}</div>
                            <div
                              data-testid={`arm-setup-summary-${idx + 1}`}
                              className="text-[11px] text-muted-foreground break-words"
                            >
                              {formatArmSetupSummary(
                                jobKey === 'cap_harbor_regression' ? extra : { ...extra, subagentsDir: '' },
                                currentSetup
                              )}
                            </div>
                          </div>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            data-testid={`remove-extra-candidate-${idx}`}
                            aria-label={`Remove candidate ${idx + 2}`}
                            onClick={() => handleRemoveCandidate(extra.id)}
                          >
                            Remove
                          </Button>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <label className="space-y-1">
                            <span className="text-[11px] font-medium text-foreground">Arm name</span>
                            <input
                              type="text"
                              aria-label={`Extra candidate ${idx + 2} arm name`}
                              className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                              value={extra.name}
                              onChange={(e) =>
                                handleUpdateCandidate(
                                  extra.id,
                                  (prev) => ({ ...prev, name: e.target.value, nameEdited: true }),
                                  { manualName: true }
                                )
                              }
                            />
                          </label>
                          <label className="space-y-1">
                            <span className="text-[11px] font-medium text-foreground">Model override</span>
                            <select
                              aria-label={`Extra candidate ${idx + 2} model`}
                              className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                              value={extra.model}
                              onChange={(e) =>
                                handleUpdateCandidate(extra.id, (prev) => ({ ...prev, model: e.target.value }))
                              }
                            >
                              <option value="">Same as current (inherit)</option>
                              {extra.model &&
                                !selectableModels.some((m) => m.fqn === extra.model || m.shortName === extra.model) && (
                                  <option value={extra.model}>{extra.model}</option>
                                )}
                              {selectableModels.map((m) => (
                                <option key={m.fqn} value={m.fqn}>
                                  {m.shortName} ({m.fqn})
                                </option>
                              ))}
                            </select>
                          </label>
                          {availableSkillOptions.length > 0 ? (
                            <div className="space-y-1 sm:col-span-2">
                              <span className="text-[11px] font-medium text-foreground">
                                Skills: your current skills stay on unless you uncheck them
                              </span>
                              <div className="flex flex-wrap gap-1.5">
                                {availableSkillOptions.map((skill) => {
                                  const checked = extra.skills.includes(skill.folder);
                                  return (
                                    <label
                                      key={skill.folder}
                                      className="inline-flex items-center gap-1 rounded border border-border/70 bg-background px-2 py-0.5 text-[11px] cursor-pointer"
                                    >
                                      <input
                                        type="checkbox"
                                        aria-label={`Extra candidate ${idx + 2} skill ${skill.skillName}`}
                                        checked={checked}
                                        onChange={(e) => {
                                          const isChecked = e.target.checked;
                                          handleUpdateCandidate(extra.id, (prev) => ({
                                            ...prev,
                                            skills: isChecked
                                              ? normalizeSkillList([...prev.skills, skill.folder])
                                              : prev.skills.filter((s) => s !== skill.folder),
                                          }));
                                        }}
                                      />
                                      <span className="font-mono">{skill.skillName}</span>
                                    </label>
                                  );
                                })}
                              </div>
                            </div>
                          ) : (
                            <label className="space-y-1">
                              <span className="text-[11px] font-medium text-foreground">
                                Skills override (comma-separated, optional)
                              </span>
                              <input
                                type="text"
                                aria-label={`Extra candidate ${idx + 2} skills`}
                                placeholder="e.g. skills/example-skill/v2"
                                className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                                value={extra.skillsExtraRaw ?? ''}
                                onChange={(e) =>
                                  handleUpdateCandidate(extra.id, (prev) => ({
                                    ...prev,
                                    skillsExtraRaw: e.target.value,
                                  }))
                                }
                              />
                            </label>
                          )}
                          {availableMcpOptions.length > 0 ? (
                            <div className="space-y-1 sm:col-span-2">
                              <span className="text-[11px] font-medium text-foreground">
                                MCP servers: your current servers stay on unless you uncheck them
                              </span>
                              <div className="flex flex-wrap gap-1.5">
                                {availableMcpOptions.map((mcp) => {
                                  const checked = extra.mcpServers.includes(mcp.fqn);
                                  return (
                                    <label
                                      key={mcp.fqn}
                                      className="inline-flex items-center gap-1 rounded border border-border/70 bg-background px-2 py-0.5 text-[11px] cursor-pointer"
                                    >
                                      <input
                                        type="checkbox"
                                        aria-label={`Extra candidate ${idx + 2} MCP ${mcp.shortName}`}
                                        checked={checked}
                                        onChange={(e) => {
                                          const isChecked = e.target.checked;
                                          handleUpdateCandidate(extra.id, (prev) => ({
                                            ...prev,
                                            mcpServers: isChecked
                                              ? normalizeMcpList([...prev.mcpServers, mcp.fqn])
                                              : prev.mcpServers.filter((m) => m !== mcp.fqn),
                                          }));
                                        }}
                                      />
                                      <span className="font-mono">{mcp.shortName}</span>
                                    </label>
                                  );
                                })}
                              </div>
                            </div>
                          ) : (
                            <label className="space-y-1">
                              <span className="text-[11px] font-medium text-foreground">
                                MCP servers override (comma-separated, optional)
                              </span>
                              <input
                                type="text"
                                aria-label={`Extra candidate ${idx + 2} MCP servers`}
                                placeholder="e.g. prod_cat.mcp_tools.docs"
                                className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                                value={extra.mcpExtraRaw ?? ''}
                                onChange={(e) =>
                                  handleUpdateCandidate(extra.id, (prev) => ({
                                    ...prev,
                                    mcpExtraRaw: e.target.value,
                                  }))
                                }
                              />
                            </label>
                          )}
                          {jobKey === 'cap_harbor_regression' &&
                            extra.agent !== 'command' &&
                            availableSubagentsOptions.length > 0 && (
                              <label className="space-y-1 sm:col-span-2">
                                <span className="text-[11px] font-medium text-foreground">
                                  Subagents directory (Claude Code governed overlay)
                                </span>
                                <select
                                  aria-label={`Extra candidate ${idx + 2} subagents directory`}
                                  data-testid={`candidate-arm-subagents-${idx + 1}`}
                                  className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                                  value={extra.subagentsDir ?? ''}
                                  onChange={(e) =>
                                    handleUpdateCandidate(extra.id, (prev) => ({
                                      ...prev,
                                      subagentsDir: e.target.value,
                                    }))
                                  }
                                >
                                  <option value="">None (no subagents)</option>
                                  {availableSubagentsOptions.map((opt) => (
                                    <option key={opt.path} value={opt.path}>
                                      {opt.slug} ({opt.files.length} .md —{' '}
                                      {opt.source === 'applied_inputs' ? 'applied overlay' : 'study_config'})
                                    </option>
                                  ))}
                                </select>
                              </label>
                            )}
                          <label className="space-y-1">
                            <span className="text-[11px] font-medium text-foreground">Arm runtime</span>
                            <select
                              aria-label={`Extra candidate ${idx + 2} arm runtime`}
                              data-testid={`candidate-arm-agent-${idx + 1}`}
                              className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                              value={extra.agent === 'command' ? 'command' : 'default'}
                              onChange={(e) => {
                                const nextAgent = e.target.value === 'command' ? 'command' : 'default';
                                handleUpdateCandidate(extra.id, (prev) => ({
                                  ...prev,
                                  agent: nextAgent,
                                  ...(nextAgent === 'command' ? { subagentsDir: '', instructionsFile: '' } : {}),
                                }));
                              }}
                            >
                              <option value="default">
                                Harness default ({jobKey === 'cap_harbor_codex' ? 'codex' : 'claude-code'})
                              </option>
                              <option value="command">BYO command runtime (agent=command)</option>
                            </select>
                          </label>
                          {(jobKey === 'cap_harbor_regression' || extra.agent === 'command') &&
                            availableDropinsDirs.length > 0 && (
                              <label className="space-y-1">
                                <span className="text-[11px] font-medium text-foreground">
                                  Claude drop-ins (5[6-9]-*.json)
                                </span>
                                <select
                                  aria-label={`Extra candidate ${idx + 2} claude dropins directory`}
                                  data-testid={`candidate-arm-dropins-${idx + 1}`}
                                  className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                                  value={extra.claudeDropinsDir ?? ''}
                                  onChange={(e) =>
                                    handleUpdateCandidate(extra.id, (prev) => ({
                                      ...prev,
                                      claudeDropinsDir: e.target.value,
                                    }))
                                  }
                                >
                                  <option value="">None</option>
                                  {availableDropinsDirs.map((opt) => (
                                    <option key={opt.path} value={opt.path}>
                                      {opt.label}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            )}
                          {jobKey === 'cap_harbor_regression' &&
                            extra.agent !== 'command' &&
                            availableInstructionsFiles.length > 0 && (
                              <label className="space-y-1 sm:col-span-2">
                                <span className="text-[11px] font-medium text-foreground">
                                  Lead instructions (CLAUDE.md)
                                </span>
                                <select
                                  aria-label={`Extra candidate ${idx + 2} instructions file`}
                                  data-testid={`candidate-arm-instructions-${idx + 1}`}
                                  className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                                  value={extra.instructionsFile ?? ''}
                                  onChange={(e) =>
                                    handleUpdateCandidate(extra.id, (prev) => ({
                                      ...prev,
                                      instructionsFile: e.target.value,
                                    }))
                                  }
                                >
                                  <option value="">None</option>
                                  {availableInstructionsFiles.map((opt) => (
                                    <option key={opt.path} value={opt.path}>
                                      {opt.label}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            )}
                          {extra.agent === 'command' && (
                            <div
                              data-testid={`candidate-arm-byo-fields-${idx + 1}`}
                              className="sm:col-span-2 rounded border border-border/60 bg-background/80 p-2 space-y-2"
                            >
                              <label className="block space-y-1">
                                <span className="text-[11px] font-medium text-foreground">
                                  BYO command argv JSON (argv[0] under /opt/ or /usr/local/bin/)
                                </span>
                                <input
                                  type="text"
                                  aria-label={`Extra candidate ${idx + 2} command_argv_json`}
                                  data-testid={`candidate-arm-command-argv-${idx + 1}`}
                                  placeholder='["/opt/cap-byo-venv/bin/python", "-I", "/etc/cap-byo-agent/config/driver.py"]'
                                  className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                                  value={extra.commandArgvJson ?? ''}
                                  onChange={(e) =>
                                    handleUpdateCandidate(extra.id, (prev) => ({
                                      ...prev,
                                      commandArgvJson: e.target.value,
                                    }))
                                  }
                                />
                              </label>
                              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                                {availableByoConfigDirs.length > 0 && (
                                  <label className="space-y-1">
                                    <span className="text-[11px] font-medium text-foreground">BYO config_dir</span>
                                    <select
                                      aria-label={`Extra candidate ${idx + 2} command_config_dir`}
                                      data-testid={`candidate-arm-command-config-${idx + 1}`}
                                      className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                                      value={extra.commandConfigDir ?? ''}
                                      onChange={(e) =>
                                        handleUpdateCandidate(extra.id, (prev) => ({
                                          ...prev,
                                          commandConfigDir: e.target.value,
                                        }))
                                      }
                                    >
                                      <option value="">None</option>
                                      {availableByoConfigDirs.map((opt) => (
                                        <option key={opt.path} value={opt.path}>
                                          {opt.label}
                                        </option>
                                      ))}
                                    </select>
                                  </label>
                                )}
                                {availableByoReqFiles.length > 0 && (
                                  <label className="space-y-1">
                                    <span className="text-[11px] font-medium text-foreground">Requirements lock</span>
                                    <select
                                      aria-label={`Extra candidate ${idx + 2} command_setup_requirements`}
                                      data-testid={`candidate-arm-command-reqs-${idx + 1}`}
                                      className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                                      value={extra.commandSetupRequirements ?? ''}
                                      onChange={(e) =>
                                        handleUpdateCandidate(extra.id, (prev) => ({
                                          ...prev,
                                          commandSetupRequirements: e.target.value,
                                        }))
                                      }
                                    >
                                      <option value="">None</option>
                                      {availableByoReqFiles.map((opt) => (
                                        <option key={opt.path} value={opt.path}>
                                          {opt.label}
                                        </option>
                                      ))}
                                    </select>
                                  </label>
                                )}
                                {availableByoWheelhouseDirs.length > 0 && (
                                  <label className="space-y-1">
                                    <span className="text-[11px] font-medium text-foreground">Wheelhouse</span>
                                    <select
                                      aria-label={`Extra candidate ${idx + 2} command_pip_find_links`}
                                      data-testid={`candidate-arm-command-wheelhouse-${idx + 1}`}
                                      className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-[11px]"
                                      value={extra.commandPipFindLinks ?? ''}
                                      onChange={(e) =>
                                        handleUpdateCandidate(extra.id, (prev) => ({
                                          ...prev,
                                          commandPipFindLinks: e.target.value,
                                        }))
                                      }
                                    >
                                      <option value="">None</option>
                                      {availableByoWheelhouseDirs.map((opt) => (
                                        <option key={opt.path} value={opt.path}>
                                          {opt.label}
                                        </option>
                                      ))}
                                    </select>
                                  </label>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <span className="font-medium text-foreground">
                        {totalArmCount}-arm comparison spec (current vs{' '}
                        {candidateCount === 1 ? 'candidate' : `${candidateCount} candidates`})
                      </span>
                      <Badge variant="outline" className="font-mono text-[10px] max-w-full truncate">
                        {allCandidateArmSpecs.map((a) => a.name).join(', ')}
                      </Badge>
                    </div>
                    <pre className="w-full max-w-full overflow-x-auto whitespace-pre-wrap break-all font-mono text-[11px] text-muted-foreground">
                      {JSON.stringify(candidateCount === 1 ? armSpec : allCandidateArmSpecs)}
                    </pre>
                  </div>
                )}
              </div>
            </details>

            {prepared && (
              <ActionConfirmCard
                key={prepared.confirm_token_id}
                prepared={prepared}
                onCancel={() => {
                  setPrepared(null);
                  setConfirmRefused(false);
                }}
                onRefused={() => setConfirmRefused(true)}
                onConfirmed={(res: ConfirmActionResponse) => {
                  const armNames = (prepared.card.arms ?? []).map((a) => a.name).filter(Boolean);
                  const armSummary = armNames.length > 0 ? `current vs ${armNames.join(', ')}` : 'current vs candidate';
                  const specs = buildWatchedSpecsFromConfirm(res, {
                    targetName: target?.name || prepared.card.target_part || 'candidate',
                    suite: prepared.card.suite || suite,
                    armSummary,
                  });
                  if (specs.length > 0) {
                    upsertWatchedMeasureRuns({ workspaceUrl, catalog: watchCatalog, user: currentUser }, specs);
                    onLaunched?.(specs);
                  }
                  setPrepared(null);
                  setConfirmRefused(false);
                  setLaunched({
                    runId: res.run_id,
                    jobId: res.job_id,
                    runUrl: res.result_ref,
                    auditWarning: res.audit_warning,
                    measurementGroup: res.measurement_group,
                    measurementGroupRoles: res.measurement_group_roles,
                    childRuns: res.child_runs,
                    failedChildren: res.failed_children,
                    cancelResults: res.cancel_results,
                    partialLaunch: res.partial_launch,
                  });
                }}
              />
            )}

            {(guardrailRefusal || confirmRefused) && (
              <div className="space-y-2.5" data-testid="measure-guardrail-fallback">
                {guardrailRefusal && <Failed error={guardrailRefusal.error} nextAction={guardrailRefusal.nextAction} />}
                {!allowEvalLaunch && <EvalLaunchOffPointer onBeforeOpenAssistant={() => onOpenChange(false)} />}
                <div className="rounded-md border border-border bg-muted/35 p-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">1-click CLI fallback &amp; Workspace Job link</span>
                    <div className="flex items-center gap-2">
                      <Button type="button" variant="outline" size="sm" onClick={() => void copyCli()}>
                        <ClipboardCopy className="size-3.5 mr-1" />
                        {copiedCli ? 'Copied' : 'Copy CLI command'}
                      </Button>
                      {workspaceJobUrl && (
                        <a
                          href={workspaceJobUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted"
                        >
                          <span>Open Job in Workspace</span>
                          <ExternalLinkIcon className="size-3" />
                        </a>
                      )}
                    </div>
                  </div>
                  {selectedGroupSuites.length > 0 && (
                    <p className="text-[11px] text-muted-foreground">
                      Replace <code>&lt;measurement_group_id&gt;</code> with one shared ID across all{' '}
                      {selectedGroupSuites.length} commands so the runs link as a single measurement group.
                    </p>
                  )}
                  <pre className="overflow-x-auto rounded bg-background p-2 font-mono text-[11px] text-foreground">
                    {cliCommand}
                  </pre>
                </div>
              </div>
            )}

            {!(guardrailRefusal || confirmRefused) && (
              <details
                data-testid="measure-cli-copy-disclosure"
                className="min-w-0 rounded-md border border-border/70 bg-muted/15"
              >
                <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-foreground hover:bg-muted/30 [&::-webkit-details-marker]:hidden">
                  <span>Copy CLI command</span>
                  <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                </summary>
                <div className="border-t border-border/60 p-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] text-muted-foreground">
                      Run this exact measurement from your terminal without launching from the app.
                    </span>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-testid="measure-copy-cli-btn"
                        onClick={() => void copyCli()}
                      >
                        <ClipboardCopy className="size-3.5 mr-1" />
                        {copiedCli ? 'Copied' : 'Copy CLI command'}
                      </Button>
                      {workspaceJobUrl && (
                        <a
                          href={workspaceJobUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted"
                        >
                          <span>Open Job in Workspace</span>
                          <ExternalLinkIcon className="size-3" />
                        </a>
                      )}
                    </div>
                  </div>
                  {selectedGroupSuites.length > 0 && (
                    <p className="text-[11px] text-muted-foreground">
                      Replace <code>&lt;measurement_group_id&gt;</code> with one shared ID across all{' '}
                      {selectedGroupSuites.length} commands so the runs link as a single measurement group.
                    </p>
                  )}
                  <pre
                    data-testid="measure-cli-command-preview"
                    className="overflow-x-auto rounded bg-background p-2 font-mono text-[11px] text-foreground"
                  >
                    {cliCommand}
                  </pre>
                </div>
              </details>
            )}

            {!prepared && duplicateMeasurementMatch && (
              <Alert className="border-warning/50 bg-warning/10 py-2.5" data-testid="measure-duplicate-run-warning">
                <AlertTriangle className="size-4 text-warning-foreground" />
                <AlertTitle className="text-xs font-semibold text-warning-foreground">
                  An identical measurement ran {duplicateMeasurementMatch.ageLabel}
                </AlertTitle>
                <AlertDescription className="mt-1 space-y-1.5 text-xs text-warning-foreground">
                  <p>
                    <code className="font-mono text-[11px]">{duplicateMeasurementMatch.runId}</code>
                    {duplicateMeasurementMatch.passSummary ? ` (${duplicateMeasurementMatch.passSummary})` : ''} on{' '}
                    <code className="font-mono text-[11px]">{duplicateMeasurementMatch.suite}</code>. You can compare
                    against it instead of re-spending, or continue to launch a fresh run.
                  </p>
                  <div className="flex flex-wrap items-center gap-3 text-[11px] font-medium">
                    <Link
                      to={duplicateMeasurementMatch.openHref}
                      className="underline hover:opacity-80"
                      onClick={() => onOpenChange(false)}
                    >
                      Open existing run
                    </Link>
                    {duplicateMeasurementMatch.compareHref && (
                      <Link
                        to={duplicateMeasurementMatch.compareHref}
                        className="underline hover:opacity-80"
                        onClick={() => onOpenChange(false)}
                      >
                        Compare runs
                      </Link>
                    )}
                  </div>
                </AlertDescription>
              </Alert>
            )}

            {!prepared && oneTaskSuiteWarning && (
              <Alert className="border-warning/50 bg-warning/10 py-2.5" data-testid="measure-one-task-suite-warning">
                <AlertTriangle className="size-4 text-warning-foreground" />
                <AlertTitle className="text-xs font-semibold text-warning-foreground">
                  1-task suite comparison will be marked incomplete
                </AlertTitle>
                <AlertDescription className="mt-1 text-xs text-warning-foreground">
                  {oneTaskSuiteWarning.message}
                </AlertDescription>
              </Alert>
            )}

            <DialogFooter className="gap-2 sm:justify-between">
              <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                Close
              </Button>
              {!prepared && (
                <Button
                  type="button"
                  size="sm"
                  disabled={
                    !allowEvalLaunch ||
                    proposeBusy ||
                    Boolean(armValidationError) ||
                    (skippingRecommendedPilot && !skipPilotReason.trim()) ||
                    Boolean(selectedGroupSuites.length > 0 && e6Banner?.disableClaim) ||
                    Boolean(
                      selectedGroupSuites.length > 0 && preRegisteredClaim === 'safe' && e6Banner?.disableSafeClaim
                    )
                  }
                  onClick={() => void handlePropose()}
                >
                  <Play className="size-3.5 mr-1.5" />
                  {proposeBusy
                    ? 'Checking guardrails…'
                    : selectedGroupSuites.length > 0
                      ? `Propose measurement group (${selectedGroupSuites.length} ${selectedGroupSuites.length === 1 ? 'suite' : 'suites'})`
                      : `Propose ${totalArmCount}-arm evaluation`}
                </Button>
              )}
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
