import { useState, type FormEvent } from 'react';
import {
  COGNITIVE_HEALTH_DIMENSIONS_LIST,
  DEGRADATION_TIERS_LIST,
  formatMicroUsdString,
  type AssetCriticalityDto,
  type AssetInventoryHealthDto,
  type AssetRetirementDecisionDto,
  type AssetRetirementReadinessDto,
  type AssetRetirementRecordDto,
  type CognitiveHealthStatusDto,
  type ContinuityDrillKindDto,
  type ContinuityDrillRecordDto,
  type ContinuityFailureCauseDto,
  type ContinuityPlanDto,
  type CurrentDegradationStateDto,
  type DegradationTierDto,
  type FailoverModeDto,
  type OperationWindowDto,
  type OperationWindowObjectivesDto,
  type OperationWindowStatusDto,
  type OperationalRetrospectiveDto,
  type RetrospectiveVerdictDto,
  type SloSnapshotDto,
  type TechDebtItemDto,
  type TechDebtStatusDto,
} from '../api';
import {
  formatBpsPercent,
  parseNonNegativeBigIntInput,
  parseOptionalNonNegSafeIntInput,
  parseOptionalUuidInput,
  parsePositiveSafeIntInput,
  parseStrictIsoWithTzInput,
  splitCsvInput,
} from '../form-utils';
import { ConfirmDialog } from '../design-system/components';

export interface MaturityContinuityTabProps {
  readonly windows: readonly OperationWindowDto[];
  readonly snapshots: readonly SloSnapshotDto[];
  readonly retrospectives: readonly OperationalRetrospectiveDto[];
  readonly techDebtItems: readonly TechDebtItemDto[];
  readonly assetInventory: AssetInventoryHealthDto | null;
  readonly retirementEvaluation: AssetRetirementReadinessDto | null;
  readonly assetRetirements: readonly AssetRetirementRecordDto[];
  readonly continuityPlans: readonly ContinuityPlanDto[];
  readonly continuityDrills: readonly ContinuityDrillRecordDto[];
  readonly degradationState: CurrentDegradationStateDto | null;
  readonly busyAction: boolean;
  readonly guardBlocked?: boolean | undefined;
  readonly onValidationError: (message: string) => void;
  readonly onRegisterWindow: (input: {
    readonly name: string;
    readonly businessScope: string;
    readonly windowDays: number;
    readonly baselineRef: string;
    readonly metricPolicyVersion: string;
    readonly objectives: OperationWindowObjectivesDto;
    readonly ownerPrincipalId: string;
    readonly evaluatorPrincipalId: string;
    readonly startImmediately?: boolean;
  }) => Promise<boolean>;
  readonly onTransitionWindow: (
    windowId: string,
    expectedVersion: number,
    nextStatus: OperationWindowStatusDto,
  ) => Promise<boolean>;
  readonly onCaptureSnapshot: (
    windowId: string,
    input: {
      readonly cutoffAt?: string;
      readonly allHardGatesPassed?: boolean;
      readonly extraHumanMinutes?: number;
    },
  ) => Promise<boolean>;
  readonly onRecordRetrospective: (
    windowId: string,
    input: {
      readonly snapshotId: string;
      readonly verdict: RetrospectiveVerdictDto;
      readonly findings: readonly string[];
      readonly proposalRefs: readonly string[];
      readonly evidenceRefs: readonly string[];
      readonly notes?: string;
    },
  ) => Promise<boolean>;
  readonly onRegisterTechDebt: (input: {
    readonly assetRef: string;
    readonly assetKind: string;
    readonly criticality: AssetCriticalityDto;
    readonly ownerPrincipalId: string;
    readonly purpose: string;
    readonly maintenanceCommitment: string;
    readonly exitCriteria: string;
    readonly upkeepCostMicroUsd: string;
  }) => Promise<boolean>;
  readonly onTransitionTechDebt: (
    techDebtId: string,
    expectedVersion: number,
    nextStatus: TechDebtStatusDto,
  ) => Promise<boolean>;
  readonly onEvaluateRetirement: (input: {
    readonly assetRef: string;
    readonly assetKind: string;
    readonly criticality: AssetCriticalityDto;
    readonly explicitCriticalOverrideApproval?: boolean;
    readonly criticalOverrideReason?: string | null;
    readonly unknownDependenciesCount?: number;
  }) => Promise<boolean>;
  readonly onExecuteRetirement: (input: {
    readonly assetRef: string;
    readonly assetKind: string;
    readonly criticality: AssetCriticalityDto;
    readonly replacementRef?: string | null;
    readonly reason: string;
    readonly explicitCriticalOverrideApproval?: boolean;
    readonly criticalOverrideReason?: string | null;
    readonly unknownDependenciesCount?: number;
  }) => Promise<boolean>;
  readonly onRegisterContinuityPlan: (input: {
    readonly providerKey: string;
    readonly primaryAccountId: string;
    readonly max429BackoffMs: number;
    readonly emergencyReserveSlots: number;
    readonly agingThresholdSeconds: number;
    readonly degradationTier?: DegradationTierDto;
  }) => Promise<boolean>;
  readonly onTransitionDegradation: (
    planId: string,
    input: {
      readonly expectedVersion: number;
      readonly nextTier: DegradationTierDto;
      readonly triggerReason: string;
      readonly failureCause?: ContinuityFailureCauseDto;
    },
  ) => Promise<boolean>;
  readonly onExecuteContinuityDrill: (
    planId: string,
    input: {
      readonly drillKind: ContinuityDrillKindDto;
      readonly failureCause: ContinuityFailureCauseDto;
      readonly requestedFailoverMode: FailoverModeDto;
      readonly accountSwitchAttempted: boolean;
      readonly retryUnknownAttempted?: boolean;
      readonly sourceCounters: {
        readonly stepSeq: number;
        readonly attemptSeq: number;
        readonly budgetLedgerSeq: number;
      };
      readonly targetCounters: {
        readonly stepSeq: number;
        readonly attemptSeq: number;
        readonly budgetLedgerSeq: number;
      };
      readonly sourceLeaseRef: string;
      readonly targetLeaseRef: string;
      readonly sourceManifestRef: string;
      readonly targetManifestRef: string;
      readonly backoffMs?: number;
      readonly applyDegradationTier?: boolean;
    },
  ) => Promise<boolean>;
}

function windowStatusPill(status: OperationWindowStatusDto): string {
  switch (status) {
    case 'ACTIVE':
      return 'pill-emerald';
    case 'DRAFT':
      return 'pill-sky';
    case 'CLOSED':
      return 'pill-muted';
    case 'ABORTED':
      return 'pill-crimson';
  }
}

function cognitiveStatusPill(status: CognitiveHealthStatusDto): string {
  switch (status) {
    case 'HEALTHY':
      return 'pill-emerald';
    case 'DEGRADED':
      return 'pill-amber';
    case 'UNHEALTHY':
      return 'pill-crimson';
    case 'UNKNOWN':
      return 'pill-violet';
  }
}

function tierPill(tier: DegradationTierDto): string {
  switch (tier) {
    case 'FULL':
      return 'pill-emerald';
    case 'CAPACITY_LIMITED':
      return 'pill-sky';
    case 'CORE_ONLY':
    case 'READ_ONLY':
      return 'pill-amber';
    case 'SAFE_STOP':
      return 'pill-crimson';
  }
}

function retirementDecisionPill(decision: AssetRetirementDecisionDto): string {
  switch (decision) {
    case 'RETIRED':
    case 'RESTORED_PRIOR':
      return 'pill-emerald';
    case 'DRAINING':
      return 'pill-amber';
    case 'BLOCKED':
      return 'pill-crimson';
  }
}

function drillVerdictPill(verdict: 'PASS' | 'FAIL' | 'UNKNOWN'): string {
  switch (verdict) {
    case 'PASS':
      return 'pill-emerald';
    case 'FAIL':
      return 'pill-crimson';
    case 'UNKNOWN':
      return 'pill-amber';
  }
}

const DEBT_NEXT_STATUS_OPTIONS: readonly TechDebtStatusDto[] = [
  'TRIAGED',
  'MITIGATING',
  'RESOLVED',
  'ACCEPTED_RISK',
  'WONT_FIX',
  'OPEN',
];

const RETIREMENT_BLOCKER_LABELS: readonly {
  readonly key: keyof NonNullable<AssetRetirementReadinessDto['blockers']>;
  readonly label: string;
}[] = [
  { key: 'activeConsumers', label: 'Active Consumers' },
  { key: 'unresolvedEffects', label: 'Unresolved Effects' },
  { key: 'openObligations', label: 'Open Obligations' },
  { key: 'unreleasedResources', label: 'Unreleased Resources' },
  { key: 'unsettledCosts', label: 'Unsettled Costs' },
  { key: 'untransferredResponsibilities', label: 'Untransferred Resp.' },
  { key: 'unknownDependencies', label: 'Unknown Dependencies' },
];

export function MaturityContinuityTab(props: MaturityContinuityTabProps) {
  const {
    windows,
    snapshots,
    retrospectives,
    techDebtItems,
    assetInventory,
    retirementEvaluation,
    assetRetirements,
    continuityPlans,
    continuityDrills,
    degradationState,
    busyAction,
    guardBlocked = false,
    onValidationError,
    onRegisterWindow,
    onTransitionWindow,
    onCaptureSnapshot,
    onRecordRetrospective,
    onRegisterTechDebt,
    onTransitionTechDebt,
    onEvaluateRetirement,
    onExecuteRetirement,
    onRegisterContinuityPlan,
    onTransitionDegradation,
    onExecuteContinuityDrill,
  } = props;

  const ordinaryMutationDisabled = Boolean(busyAction) || Boolean(guardBlocked);

  // --- Section 1: SLO Window, Snapshot & Retrospective forms ---
  const [winName, setWinName] = useState<string>('30-Day Production Baseline');
  const [winScope, setWinScope] = useState<string>('full-company');
  const [winDays, setWinDays] = useState<string>('30');
  const [winBaselineRef, setWinBaselineRef] = useState<string>('baseline:v1.3');
  const [winPolicyVer, setWinPolicyVer] = useState<string>('slo-v1.3');
  const [winOwnerId, setWinOwnerId] = useState<string>('');
  const [winEvaluatorId, setWinEvaluatorId] = useState<string>('');
  const [winMinSamples, setWinMinSamples] = useState<string>('20');
  const [winSloTargetBps, setWinSloTargetBps] = useState<string>('9500');
  const [winMaxUnknownBps, setWinMaxUnknownBps] = useState<string>('200');
  const [winMaxP95Ms, setWinMaxP95Ms] = useState<string>('1000');
  const [winMaxRpoMs, setWinMaxRpoMs] = useState<string>('5000');
  const [winMaxRtoMs, setWinMaxRtoMs] = useState<string>('30000');
  const [winStartImmediately, setWinStartImmediately] = useState<boolean>(true);

  const [snapWindowId, setSnapWindowId] = useState<string>('');
  const [snapCutoffAt, setSnapCutoffAt] = useState<string>('');
  const [snapHardGatesPassed, setSnapHardGatesPassed] = useState<boolean>(true);
  const [snapExtraHumanMin, setSnapExtraHumanMin] = useState<string>('0');

  const [retroWindowId, setRetroWindowId] = useState<string>('');
  const [retroSnapshotId, setRetroSnapshotId] = useState<string>('');
  const [retroVerdict, setRetroVerdict] = useState<RetrospectiveVerdictDto>('ACCEPTED');
  const [retroFindingsCsv, setRetroFindingsCsv] = useState<string>('SLO verified,Cost tracked');
  const [retroNotes, setRetroNotes] = useState<string>('');

  // --- Section 2: Tech Debt & Retirement forms ---
  const [debtAssetRef, setDebtAssetRef] = useState<string>('capability:example-legacy');
  const [debtAssetKind, setDebtAssetKind] = useState<string>('capability');
  const [debtCriticality, setDebtCriticality] = useState<AssetCriticalityDto>('STANDARD');
  const [debtOwnerId, setDebtOwnerId] = useState<string>('');
  const [debtPurpose, setDebtPurpose] = useState<string>('Legacy adapter bridge');
  const [debtMaintenance, setDebtMaintenance] = useState<string>('Weekly latency check');
  const [debtExitCriteria, setDebtExitCriteria] = useState<string>('Zero active consumers');
  const [debtUpkeepMicroUsd, setDebtUpkeepMicroUsd] = useState<string>('100000');
  const [debtNextStatusById, setDebtNextStatusById] = useState<Record<string, TechDebtStatusDto>>(
    {},
  );

  const [retAssetRef, setRetAssetRef] = useState<string>('workflow:legacy-job');
  const [retAssetKind, setRetAssetKind] = useState<string>('workflow');
  const [retCriticality, setRetCriticality] = useState<AssetCriticalityDto>('STANDARD');
  const [retOverride, setRetOverride] = useState<boolean>(false);
  const [retOverrideReason, setRetOverrideReason] = useState<string>('');
  const [retReplacementRef, setRetReplacementRef] = useState<string>('');
  const [retReason, setRetReason] = useState<string>('Controlled lifecycle sunset');
  const [retUnknownDeps, setRetUnknownDeps] = useState<string>('0');

  // --- Section 3: Provider Continuity & Degradation forms ---
  const [planProviderKey, setPlanProviderKey] = useState<string>('openai');
  const [planPrimaryAccountId, setPlanPrimaryAccountId] = useState<string>('');
  const [planMaxBackoffMs, setPlanMaxBackoffMs] = useState<string>('15000');
  const [planReserveSlots, setPlanReserveSlots] = useState<string>('2');
  const [planAgingThresholdSec, setPlanAgingThresholdSec] = useState<string>('45');

  const [degPlanId, setDegPlanId] = useState<string>('');
  const [degNextTier, setDegNextTier] = useState<DegradationTierDto>('CAPACITY_LIMITED');
  const [degCause, setDegCause] = useState<ContinuityFailureCauseDto>('RATE_LIMIT_429');
  const [degReason, setDegReason] = useState<string>('Bounded degradation escalation');

  const [drillPlanId, setDrillPlanId] = useState<string>('');
  const [drillKind, setDrillKind] = useState<ContinuityDrillKindDto>('RATE_LIMIT_429');
  const [drillCause, setDrillCause] = useState<ContinuityFailureCauseDto>('RATE_LIMIT_429');
  const [drillFailoverMode, setDrillFailoverMode] = useState<FailoverModeDto>('REBUILD');
  const [drillAccountSwitch, setDrillAccountSwitch] = useState<boolean>(false);
  const [drillRetryUnknown, setDrillRetryUnknown] = useState<boolean>(false);
  const [drillBackoffMs, setDrillBackoffMs] = useState<string>('5000');
  const [drillApplyTier, setDrillApplyTier] = useState<boolean>(true);
  const [pendingConfirm, setPendingConfirm] = useState<
    | {
        readonly kind: 'abort_window';
        readonly windowId: string;
        readonly name: string;
        readonly expectedVersion: number;
      }
    | {
        readonly kind: 'execute_retirement';
        readonly input: {
          readonly assetRef: string;
          readonly assetKind: string;
          readonly criticality: AssetCriticalityDto;
          readonly replacementRef: string | null;
          readonly reason: string;
          readonly explicitCriticalOverrideApproval: boolean;
          readonly criticalOverrideReason: string | null;
          readonly unknownDependenciesCount: number;
        };
      }
    | {
        readonly kind: 'transition_degradation';
        readonly planId: string;
        readonly providerKey: string;
        readonly currentTier: DegradationTierDto;
        readonly expectedVersion: number;
        readonly nextTier: DegradationTierDto;
        readonly triggerReason: string;
        readonly failureCause: ContinuityFailureCauseDto;
      }
    | {
        readonly kind: 'execute_continuity_drill';
        readonly planId: string;
        readonly providerKey: string;
        readonly currentTier: DegradationTierDto;
        readonly input: Parameters<MaturityContinuityTabProps['onExecuteContinuityDrill']>[1];
      }
    | null
  >(null);

  const resolvedSnapWindowId =
    snapWindowId.length > 0 && windows.some((w) => w.windowId === snapWindowId)
      ? snapWindowId
      : (windows[0]?.windowId ?? '');

  const resolvedRetroWindowId =
    retroWindowId.length > 0 && windows.some((w) => w.windowId === retroWindowId)
      ? retroWindowId
      : (windows[0]?.windowId ?? '');

  const matchingSnapshots = snapshots.filter(
    (s) => resolvedRetroWindowId.length === 0 || s.windowId === resolvedRetroWindowId,
  );
  const resolvedRetroSnapshotId =
    retroSnapshotId.length > 0 && matchingSnapshots.some((s) => s.snapshotId === retroSnapshotId)
      ? retroSnapshotId
      : (matchingSnapshots[0]?.snapshotId ?? '');

  const resolvedDegPlanId =
    degPlanId.length > 0 && continuityPlans.some((p) => p.planId === degPlanId)
      ? degPlanId
      : (continuityPlans[0]?.planId ?? '');

  const resolvedDrillPlanId =
    drillPlanId.length > 0 && continuityPlans.some((p) => p.planId === drillPlanId)
      ? drillPlanId
      : (continuityPlans[0]?.planId ?? '');

  const selectedDegPlan = continuityPlans.find((p) => p.planId === resolvedDegPlanId);

  const handleRegisterWindowSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (ordinaryMutationDisabled) {
      return;
    }
    const parsedDays = parsePositiveSafeIntInput(winDays, 'windowDays');
    if (!parsedDays.ok) {
      onValidationError(parsedDays.message);
      return;
    }
    const parsedOwner = parseOptionalUuidInput(winOwnerId, 'ownerPrincipalId');
    if (!parsedOwner.ok || parsedOwner.value === undefined) {
      onValidationError(parsedOwner.ok ? 'ownerPrincipalId UUID is required.' : parsedOwner.message);
      return;
    }
    const parsedEval = parseOptionalUuidInput(winEvaluatorId, 'evaluatorPrincipalId');
    if (!parsedEval.ok || parsedEval.value === undefined) {
      onValidationError(
        parsedEval.ok ? 'evaluatorPrincipalId UUID is required.' : parsedEval.message,
      );
      return;
    }
    const parsedMinSamples = parsePositiveSafeIntInput(winMinSamples, 'minRequiredSamples');
    const parsedSloTarget = parsePositiveSafeIntInput(winSloTargetBps, 'sloTargetSuccessBps');
    const parsedMaxUnknown = parseOptionalNonNegSafeIntInput(winMaxUnknownBps, 'maxUnknownRateBps');
    const parsedMaxP95 = parseOptionalNonNegSafeIntInput(winMaxP95Ms, 'maxP95Ms');
    const parsedMaxRpo = parseOptionalNonNegSafeIntInput(winMaxRpoMs, 'maxRpoMs');
    const parsedMaxRto = parseOptionalNonNegSafeIntInput(winMaxRtoMs, 'maxRtoMs');
    for (const check of [
      parsedMinSamples,
      parsedSloTarget,
      parsedMaxUnknown,
      parsedMaxP95,
      parsedMaxRpo,
      parsedMaxRto,
    ]) {
      if (!check.ok) {
        onValidationError(check.message);
        return;
      }
    }
    if (
      !parsedMinSamples.ok ||
      !parsedSloTarget.ok ||
      !parsedMaxUnknown.ok ||
      !parsedMaxP95.ok ||
      !parsedMaxRpo.ok ||
      !parsedMaxRto.ok
    ) {
      return;
    }

    await onRegisterWindow({
      name: winName.trim(),
      businessScope: winScope.trim(),
      windowDays: parsedDays.value,
      baselineRef: winBaselineRef.trim(),
      metricPolicyVersion: winPolicyVer.trim(),
      objectives: {
        minRequiredSamples: parsedMinSamples.value,
        sloTargetSuccessBps: parsedSloTarget.value,
        maxUnknownRateBps: parsedMaxUnknown.value,
        maxP95Ms: parsedMaxP95.value,
        maxRpoMs: parsedMaxRpo.value,
        maxRtoMs: parsedMaxRto.value,
      },
      ownerPrincipalId: parsedOwner.value,
      evaluatorPrincipalId: parsedEval.value,
      startImmediately: winStartImmediately,
    });
  };

  const handleCaptureSnapshotSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (ordinaryMutationDisabled) {
      return;
    }
    if (resolvedSnapWindowId.length === 0) {
      onValidationError('Register or select an Operation Window first.');
      return;
    }
    let validCutoff: string | undefined;
    if (snapCutoffAt.trim().length > 0) {
      const parsed = parseStrictIsoWithTzInput(snapCutoffAt, 'cutoffAt');
      if (!parsed.ok) {
        onValidationError(parsed.message);
        return;
      }
      validCutoff = parsed.value;
    }
    const parsedHuman = parseOptionalNonNegSafeIntInput(snapExtraHumanMin, 'extraHumanMinutes');
    if (!parsedHuman.ok) {
      onValidationError(parsedHuman.message);
      return;
    }
    await onCaptureSnapshot(resolvedSnapWindowId, {
      ...(validCutoff !== undefined ? { cutoffAt: validCutoff } : {}),
      allHardGatesPassed: snapHardGatesPassed,
      extraHumanMinutes: parsedHuman.value,
    });
  };

  const handleRecordRetroSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (ordinaryMutationDisabled) {
      return;
    }
    if (resolvedRetroWindowId.length === 0 || resolvedRetroSnapshotId.length === 0) {
      onValidationError('Select both an Operation Window and an SLO Snapshot first.');
      return;
    }
    await onRecordRetrospective(resolvedRetroWindowId, {
      snapshotId: resolvedRetroSnapshotId,
      verdict: retroVerdict,
      findings: splitCsvInput(retroFindingsCsv),
      proposalRefs: [],
      evidenceRefs: [],
      ...(retroNotes.trim().length > 0 ? { notes: retroNotes.trim() } : {}),
    });
  };

  const handleRegisterTechDebtSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (ordinaryMutationDisabled) {
      return;
    }
    const parsedOwner = parseOptionalUuidInput(debtOwnerId, 'ownerPrincipalId');
    if (!parsedOwner.ok || parsedOwner.value === undefined) {
      onValidationError(parsedOwner.ok ? 'ownerPrincipalId UUID is required.' : parsedOwner.message);
      return;
    }
    const parsedCost = parseNonNegativeBigIntInput(debtUpkeepMicroUsd, 'upkeepCostMicroUsd');
    if (!parsedCost.ok) {
      onValidationError(parsedCost.message);
      return;
    }
    await onRegisterTechDebt({
      assetRef: debtAssetRef.trim(),
      assetKind: debtAssetKind.trim(),
      criticality: debtCriticality,
      ownerPrincipalId: parsedOwner.value,
      purpose: debtPurpose.trim(),
      maintenanceCommitment: debtMaintenance.trim(),
      exitCriteria: debtExitCriteria.trim(),
      upkeepCostMicroUsd: parsedCost.value,
    });
  };

  const validateRetirementInputs = (): {
    readonly assetRef: string;
    readonly assetKind: string;
    readonly unknownDependenciesCount: number;
  } | null => {
    const assetRef = retAssetRef.trim();
    if (assetRef.length === 0) {
      onValidationError('Asset Ref is required for retirement readiness and execution.');
      return null;
    }
    const assetKind = retAssetKind.trim();
    if (assetKind.length === 0) {
      onValidationError('Asset Kind is required for retirement readiness and execution.');
      return null;
    }
    const parsedUnknown = parseOptionalNonNegSafeIntInput(
      retUnknownDeps,
      'unknownDependenciesCount',
    );
    if (!parsedUnknown.ok) {
      onValidationError(parsedUnknown.message);
      return null;
    }
    return { assetRef, assetKind, unknownDependenciesCount: parsedUnknown.value };
  };

  const handleEvaluateRetirementClick = async (): Promise<void> => {
    const valid = validateRetirementInputs();
    if (valid === null) {
      return;
    }
    await onEvaluateRetirement({
      assetRef: valid.assetRef,
      assetKind: valid.assetKind,
      criticality: retCriticality,
      explicitCriticalOverrideApproval: retOverride,
      criticalOverrideReason:
        retOverrideReason.trim().length > 0 ? retOverrideReason.trim() : null,
      unknownDependenciesCount: valid.unknownDependenciesCount,
    });
  };

  const handleExecuteRetirementSubmit = (e: FormEvent): void => {
    e.preventDefault();
    if (ordinaryMutationDisabled) {
      return;
    }
    const valid = validateRetirementInputs();
    if (valid === null) {
      return;
    }
    if (retReason.trim().length === 0) {
      onValidationError('Retirement reason is required.');
      return;
    }
    setPendingConfirm({
      kind: 'execute_retirement',
      input: {
        assetRef: valid.assetRef,
        assetKind: valid.assetKind,
        criticality: retCriticality,
        replacementRef: retReplacementRef.trim().length > 0 ? retReplacementRef.trim() : null,
        reason: retReason.trim(),
        explicitCriticalOverrideApproval: retOverride,
        criticalOverrideReason:
          retOverrideReason.trim().length > 0 ? retOverrideReason.trim() : null,
        unknownDependenciesCount: valid.unknownDependenciesCount,
      },
    });
  };

  const handleRegisterPlanSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (ordinaryMutationDisabled) {
      return;
    }
    const parsedAcct = parseOptionalUuidInput(planPrimaryAccountId, 'primaryAccountId');
    if (!parsedAcct.ok || parsedAcct.value === undefined) {
      onValidationError(parsedAcct.ok ? 'primaryAccountId UUID is required.' : parsedAcct.message);
      return;
    }
    const parsedBackoff = parseOptionalNonNegSafeIntInput(planMaxBackoffMs, 'max429BackoffMs');
    const parsedReserve = parseOptionalNonNegSafeIntInput(
      planReserveSlots,
      'emergencyReserveSlots',
    );
    const parsedAging = parsePositiveSafeIntInput(planAgingThresholdSec, 'agingThresholdSeconds');
    if (!parsedBackoff.ok) {
      onValidationError(parsedBackoff.message);
      return;
    }
    if (!parsedReserve.ok) {
      onValidationError(parsedReserve.message);
      return;
    }
    if (!parsedAging.ok) {
      onValidationError(parsedAging.message);
      return;
    }
    await onRegisterContinuityPlan({
      providerKey: planProviderKey.trim(),
      primaryAccountId: parsedAcct.value,
      max429BackoffMs: parsedBackoff.value,
      emergencyReserveSlots: parsedReserve.value,
      agingThresholdSeconds: parsedAging.value,
    });
  };

  const handleTransitionDegSubmit = (e: FormEvent): void => {
    e.preventDefault();
    if (ordinaryMutationDisabled) {
      return;
    }
    if (selectedDegPlan === undefined) {
      onValidationError('Select a Continuity Plan first.');
      return;
    }
    const trimmedReason = degReason.trim();
    if (trimmedReason.length === 0) {
      onValidationError('Trigger reason is required for degradation tier transition.');
      return;
    }
    setPendingConfirm({
      kind: 'transition_degradation',
      planId: selectedDegPlan.planId,
      providerKey: selectedDegPlan.providerKey,
      currentTier: selectedDegPlan.degradationTier,
      expectedVersion: selectedDegPlan.version,
      nextTier: degNextTier,
      triggerReason: trimmedReason,
      failureCause: degCause,
    });
  };

  const handleExecuteDrillSubmit = (e: FormEvent): void => {
    e.preventDefault();
    if (ordinaryMutationDisabled) {
      return;
    }
    if (resolvedDrillPlanId.length === 0) {
      onValidationError('Select a Continuity Plan first.');
      return;
    }
    const parsedBackoff = parseOptionalNonNegSafeIntInput(drillBackoffMs, 'backoffMs');
    if (!parsedBackoff.ok) {
      onValidationError(parsedBackoff.message);
      return;
    }
    const selectedDrillPlan = continuityPlans.find((p) => p.planId === resolvedDrillPlanId);
    setPendingConfirm({
      kind: 'execute_continuity_drill',
      planId: resolvedDrillPlanId,
      providerKey: selectedDrillPlan?.providerKey ?? resolvedDrillPlanId,
      currentTier: selectedDrillPlan?.degradationTier ?? 'FULL',
      input: {
        drillKind,
        failureCause: drillCause,
        requestedFailoverMode: drillFailoverMode,
        accountSwitchAttempted: drillAccountSwitch,
        retryUnknownAttempted: drillRetryUnknown,
        sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
        sourceLeaseRef: 'lease:console-src',
        targetLeaseRef: 'lease:console-dst',
        sourceManifestRef: 'man:console-src',
        targetManifestRef: 'man:console-dst',
        backoffMs: parsedBackoff.value,
        applyDegradationTier: drillApplyTier,
      },
    });
  };

  const companyTier = degradationState?.overallTier ?? 'FULL';

  return (
    <div className="stack-col">
      {/* ===================================================================== */}
      {/* Section 1: 30/90-Day SLO Windows, Snapshots & Read-Only Retrospectives */}
      {/* ===================================================================== */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">1. 30/90-Day SLO Windows, Cognitive Health &amp; Retrospectives</h2>
          <span className="pill pill-sky">{windows.length} windows · {snapshots.length} snapshots</span>
        </div>

        {windows.length === 0 ? (
          <div className="empty-state">No operation windows registered yet.</div>
        ) : (
          <div className="scroll-x" style={{ marginBottom: '12px' }}>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Name / Scope</th>
                  <th>Days</th>
                  <th>Status</th>
                  <th>Version</th>
                  <th>Owner != Evaluator</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {windows.map((w) => (
                  <tr key={w.windowId}>
                    <td>
                      <div><strong>{w.name}</strong></div>
                      <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        {w.windowId} · {w.businessScope} · {w.metricPolicyVersion}
                      </div>
                    </td>
                    <td className="tabular">{w.windowDays}d</td>
                    <td>
                      <span className={`pill ${windowStatusPill(w.status)}`}>{w.status}</span>
                    </td>
                    <td className="mono">v{w.version}</td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      {w.ownerPrincipalId.slice(0, 8)} / {w.evaluatorPrincipalId.slice(0, 8)}
                    </td>
                    <td>
                      <div className="chip-row" style={{ marginTop: 0 }}>
                        {w.status === 'DRAFT' && (
                          <button
                            type="button"
                            className="btn btn-sm btn-emerald"
                            disabled={ordinaryMutationDisabled}
                            onClick={() =>
                              void onTransitionWindow(w.windowId, w.version, 'ACTIVE')
                            }
                          >
                            Start ACTIVE
                          </button>
                        )}
                        {w.status === 'ACTIVE' && (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={ordinaryMutationDisabled}
                              onClick={() =>
                                void onTransitionWindow(w.windowId, w.version, 'CLOSED')
                              }
                            >
                              Close
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={ordinaryMutationDisabled}
                              onClick={() =>
                                setPendingConfirm({
                                  kind: 'abort_window',
                                  windowId: w.windowId,
                                  name: w.name,
                                  expectedVersion: w.version,
                                })
                              }
                            >
                              Abort
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <form className="inline-form" onSubmit={(e) => void handleRegisterWindowSubmit(e)}>
          <label className="field field-wide">
            <span>Window Name</span>
            <input type="text" value={winName} onChange={(e) => setWinName(e.target.value)} required />
          </label>
          <label className="field">
            <span>Scope</span>
            <input type="text" value={winScope} onChange={(e) => setWinScope(e.target.value)} required />
          </label>
          <label className="field">
            <span>Days</span>
            <input type="text" value={winDays} onChange={(e) => setWinDays(e.target.value)} required />
          </label>
          <label className="field field-wide">
            <span>Owner Principal UUID</span>
            <input
              type="text"
              placeholder="owner uuid"
              value={winOwnerId}
              onChange={(e) => setWinOwnerId(e.target.value)}
              required
            />
          </label>
          <label className="field field-wide">
            <span>Evaluator UUID (SoD)</span>
            <input
              type="text"
              placeholder="independent evaluator uuid"
              value={winEvaluatorId}
              onChange={(e) => setWinEvaluatorId(e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>Baseline Ref</span>
            <input
              type="text"
              value={winBaselineRef}
              onChange={(e) => setWinBaselineRef(e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>Policy Ver</span>
            <input
              type="text"
              value={winPolicyVer}
              onChange={(e) => setWinPolicyVer(e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>Min Samples</span>
            <input
              type="text"
              value={winMinSamples}
              onChange={(e) => setWinMinSamples(e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>SLO Target bps</span>
            <input
              type="text"
              value={winSloTargetBps}
              onChange={(e) => setWinSloTargetBps(e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>Max Unknown bps</span>
            <input
              type="text"
              value={winMaxUnknownBps}
              onChange={(e) => setWinMaxUnknownBps(e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>Max P95 ms</span>
            <input
              type="text"
              value={winMaxP95Ms}
              onChange={(e) => setWinMaxP95Ms(e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>Max RPO ms</span>
            <input
              type="text"
              value={winMaxRpoMs}
              onChange={(e) => setWinMaxRpoMs(e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>Max RTO ms</span>
            <input
              type="text"
              value={winMaxRtoMs}
              onChange={(e) => setWinMaxRtoMs(e.target.value)}
              required
            />
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={winStartImmediately}
              onChange={(e) => setWinStartImmediately(e.target.checked)}
            />
            Start ACTIVE
          </label>
          <button type="submit" className="btn btn-primary" disabled={ordinaryMutationDisabled}>
            Register Window
          </button>
        </form>

        <form className="inline-form" onSubmit={(e) => void handleCaptureSnapshotSubmit(e)}>
          <label className="field field-wide">
            <span>Snapshot Window</span>
            <select
              value={resolvedSnapWindowId}
              onChange={(e) => setSnapWindowId(e.target.value)}
            >
              {windows.length === 0 && <option value="">No windows</option>}
              {windows.map((w) => (
                <option key={w.windowId} value={w.windowId}>
                  {w.name} ({w.status})
                </option>
              ))}
            </select>
          </label>
          <label className="field field-wide">
            <span>Cutoff ISO (optional TZ)</span>
            <input
              type="text"
              placeholder="2026-12-31T00:00:00Z"
              value={snapCutoffAt}
              onChange={(e) => setSnapCutoffAt(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Extra Human Min</span>
            <input
              type="text"
              value={snapExtraHumanMin}
              onChange={(e) => setSnapExtraHumanMin(e.target.value)}
            />
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={snapHardGatesPassed}
              onChange={(e) => setSnapHardGatesPassed(e.target.checked)}
            />
            Hard Gates Passed
          </label>
          <button
            type="submit"
            className="btn btn-emerald"
            disabled={ordinaryMutationDisabled || resolvedSnapWindowId.length === 0}
          >
            Capture SLO Snapshot
          </button>
        </form>

        {snapshots.length > 0 && (
          <div className="scroll-x" style={{ marginTop: '12px' }}>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Cutoff / Window</th>
                  <th>Latency (p50/p95/p99)</th>
                  <th>Budget / Burn</th>
                  <th>Cold-Start vs Reuse (µUSD)</th>
                  <th>8 Cognitive Health Dimensions (UNKNOWN ≠ Healthy)</th>
                  <th>SLO / Promotion</th>
                </tr>
              </thead>
              <tbody>
                {snapshots.map((s) => (
                  <tr key={s.snapshotId}>
                    <td>
                      <div className="mono" style={{ fontSize: '11px' }}>
                        {s.cutoffAtIso}
                      </div>
                      <div style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        {s.elapsedDays}/{s.windowDays}d · {s.sampleCount} samples · {s.humanMinutes}m human
                      </div>
                    </td>
                    <td className="mono tabular">
                      {s.p50Ms} / {s.p95Ms} / {s.p99Ms} ms
                    </td>
                    <td className="mono tabular">
                      <div>Rem: {formatBpsPercent(s.errorBudgetRemainingBps)}</div>
                      <div style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        Err: {formatBpsPercent(s.errorRateBps)} · Burn: {s.burnRateBps}bps
                      </div>
                    </td>
                    <td className="mono tabular" style={{ fontSize: '11px' }}>
                      <div>Cold: {formatMicroUsdString(s.coldStartCostMicroUsd)}</div>
                      <div>Reuse: {formatMicroUsdString(s.reuseCostMicroUsd)}</div>
                      <div>Total: {formatMicroUsdString(s.totalCostMicroUsd)}</div>
                    </td>
                    <td>
                      <div className="chip-row" style={{ marginTop: 0 }}>
                        {COGNITIVE_HEALTH_DIMENSIONS_LIST.map((dim) => {
                          const metric = s.cognitiveHealth[dim];
                          const status = metric?.status ?? 'UNKNOWN';
                          return (
                            <span
                              key={dim}
                              className={`pill ${cognitiveStatusPill(status)}`}
                              title={`${dim}: ${metric?.sampleCount ?? 0} samples, ${
                                metric?.scoreBps !== null && metric?.scoreBps !== undefined
                                  ? `${metric.scoreBps}bps`
                                  : '—'
                              }`}
                            >
                              {dim}: {status === 'UNKNOWN' ? 'UNKNOWN (UNOBSERVED)' : status}
                            </span>
                          );
                        })}
                      </div>
                    </td>
                    <td>
                      <div className="chip-row" style={{ marginTop: 0 }}>
                        <span className={`pill ${s.sloPassed ? 'pill-emerald' : 'pill-crimson'}`}>
                          SLO {s.sloPassed ? 'PASS' : 'FAIL'}
                        </span>
                        <span
                          className={`pill ${
                            s.eligibleForMaturityPromotion ? 'pill-emerald' : 'pill-amber'
                          }`}
                        >
                          {s.eligibleForMaturityPromotion ? 'PROMOTABLE' : 'BLOCKED'}
                        </span>
                      </div>
                      {s.blockingReasons.length > 0 && (
                        <div className="mono" style={{ fontSize: '11px', color: 'var(--amber)' }}>
                          {s.blockingReasons.join(', ')}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <form className="inline-form" onSubmit={(e) => void handleRecordRetroSubmit(e)}>
          <label className="field field-wide">
            <span>Retrospective Window</span>
            <select
              value={resolvedRetroWindowId}
              onChange={(e) => setRetroWindowId(e.target.value)}
            >
              {windows.length === 0 && <option value="">No windows</option>}
              {windows.map((w) => (
                <option key={w.windowId} value={w.windowId}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field field-wide">
            <span>Snapshot</span>
            <select
              value={resolvedRetroSnapshotId}
              onChange={(e) => setRetroSnapshotId(e.target.value)}
            >
              {matchingSnapshots.length === 0 && <option value="">No snapshots</option>}
              {matchingSnapshots.map((s) => (
                <option key={s.snapshotId} value={s.snapshotId}>
                  {s.cutoffAtIso} ({s.sampleCount} samples)
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Verdict</span>
            <select
              value={retroVerdict}
              onChange={(e) => setRetroVerdict(e.target.value as RetrospectiveVerdictDto)}
            >
              <option value="ACCEPTED">ACCEPTED</option>
              <option value="REJECTED">REJECTED</option>
              <option value="DEFERRED">DEFERRED</option>
            </select>
          </label>
          <label className="field field-wide">
            <span>Findings (CSV)</span>
            <input
              type="text"
              value={retroFindingsCsv}
              onChange={(e) => setRetroFindingsCsv(e.target.value)}
            />
          </label>
          <label className="field field-wide">
            <span>Notes (Read-Only Attribution)</span>
            <input
              type="text"
              value={retroNotes}
              onChange={(e) => setRetroNotes(e.target.value)}
            />
          </label>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={ordinaryMutationDisabled || resolvedRetroSnapshotId.length === 0}
          >
            Record Retrospective
          </button>
        </form>

        {retrospectives.length > 0 && (
          <div className="scroll-x" style={{ marginTop: '12px' }}>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Recorded At</th>
                  <th>Verdict</th>
                  <th>Reviewer vs Owner (SoD)</th>
                  <th>Authority Guard</th>
                  <th>Findings / Notes</th>
                </tr>
              </thead>
              <tbody>
                {retrospectives.map((r) => (
                  <tr key={r.retrospectiveId}>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      {r.recordedAtIso}
                    </td>
                    <td>
                      <span
                        className={`pill ${
                          r.verdict === 'ACCEPTED'
                            ? 'pill-emerald'
                            : r.verdict === 'REJECTED'
                              ? 'pill-crimson'
                              : 'pill-amber'
                        }`}
                      >
                        {r.verdict}
                      </span>
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      rev:{r.reviewerPrincipalId.slice(0, 8)} / own:{r.ownerPrincipalId.slice(0, 8)}
                    </td>
                    <td>
                      <span className="pill pill-muted">
                        readOnlyAttribution={String(r.readOnlyAttribution)} · canMutate=
                        {String(r.canMutateAuthority)}
                      </span>
                    </td>
                    <td style={{ fontSize: '12px' }}>
                      <div>{r.findings.join('; ')}</div>
                      {r.notes.length > 0 && (
                        <div style={{ color: 'var(--muted)' }}>{r.notes}</div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ===================================================================== */}
      {/* Section 2: Asset Health Inventory, Tech Debt & Controlled Retirement  */}
      {/* ===================================================================== */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">
            2. Asset Inventory Health, Tech Debt &amp; Controlled Retirement
          </h2>
          <span className="pill pill-sky">{techDebtItems.length} debt items</span>
        </div>

        {assetInventory !== null && (
          <div className="quota-grid">
            <div className="stat-card">
              <div className="stat-label">Capabilities (Heads)</div>
              <div className="stat-value">{assetInventory.capabilities.activeHeadCount}</div>
              <div className="stat-sub">
                Quarantined: {assetInventory.capabilities.quarantinedHeadCount} · Total:{' '}
                {assetInventory.capabilities.totalIdentities}
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Products / Memories / Agents</div>
              <div className="stat-value">
                {assetInventory.products.activeCount} / {assetInventory.memories.promotedCount} /{' '}
                {assetInventory.agents.activeCount}
              </div>
              <div className="stat-sub">
                Retired Prod: {assetInventory.products.retiredCount} · Revoked Mem:{' '}
                {assetInventory.memories.revokedCount}
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Open Tech Debt &amp; Upkeep</div>
              <div className="stat-value">{assetInventory.techDebt.activeCount}</div>
              <div className="stat-sub">
                Critical Guard: {assetInventory.techDebt.criticalGuardActiveCount} · Upkeep:{' '}
                {formatMicroUsdString(assetInventory.techDebt.totalActiveUpkeepCostMicroUsd)}
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Open Obligations &amp; Retirements</div>
              <div className="stat-value">{assetInventory.obligations.totalOpenObligations}</div>
              <div className="stat-sub">
                Retirements: {assetInventory.retirements.totalCount} (Blocked:{' '}
                {assetInventory.retirements.byDecision.BLOCKED ?? 0})
              </div>
            </div>
          </div>
        )}

        <form className="inline-form" onSubmit={(e) => void handleRegisterTechDebtSubmit(e)}>
          <label className="field field-wide">
            <span>Asset Ref</span>
            <input
              type="text"
              value={debtAssetRef}
              onChange={(e) => setDebtAssetRef(e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>Asset Kind</span>
            <input
              type="text"
              value={debtAssetKind}
              onChange={(e) => setDebtAssetKind(e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>Criticality</span>
            <select
              value={debtCriticality}
              onChange={(e) => setDebtCriticality(e.target.value as AssetCriticalityDto)}
            >
              <option value="CRITICAL_GUARD">CRITICAL_GUARD</option>
              <option value="STANDARD">STANDARD</option>
              <option value="LOW">LOW</option>
            </select>
          </label>
          <label className="field field-wide">
            <span>Owner Principal UUID</span>
            <input
              type="text"
              placeholder="owner uuid"
              value={debtOwnerId}
              onChange={(e) => setDebtOwnerId(e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>Upkeep (µUSD)</span>
            <input
              type="text"
              value={debtUpkeepMicroUsd}
              onChange={(e) => setDebtUpkeepMicroUsd(e.target.value)}
              required
            />
          </label>
          <label className="field field-wide">
            <span>Purpose</span>
            <input
              type="text"
              value={debtPurpose}
              onChange={(e) => setDebtPurpose(e.target.value)}
              required
            />
          </label>
          <label className="field field-wide">
            <span>Maintenance</span>
            <input
              type="text"
              value={debtMaintenance}
              onChange={(e) => setDebtMaintenance(e.target.value)}
              required
            />
          </label>
          <label className="field field-wide">
            <span>Exit Criteria</span>
            <input
              type="text"
              value={debtExitCriteria}
              onChange={(e) => setDebtExitCriteria(e.target.value)}
              required
            />
          </label>
          <button type="submit" className="btn btn-primary" disabled={ordinaryMutationDisabled}>
            Register Tech Debt
          </button>
        </form>

        {techDebtItems.length > 0 && (
          <div className="scroll-x" style={{ marginTop: '12px' }}>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Asset Ref</th>
                  <th>Criticality</th>
                  <th>Status / Ver</th>
                  <th>Upkeep (µUSD)</th>
                  <th>Transition</th>
                </tr>
              </thead>
              <tbody>
                {techDebtItems.map((item) => {
                  const chosenNext = debtNextStatusById[item.techDebtId] ?? 'TRIAGED';
                  return (
                    <tr key={item.techDebtId}>
                      <td>
                        <div className="mono">{item.assetRef}</div>
                        <div style={{ fontSize: '11px', color: 'var(--muted)' }}>
                          {item.assetKind} · {item.purpose}
                        </div>
                      </td>
                      <td>
                        <span
                          className={`pill ${
                            item.criticality === 'CRITICAL_GUARD'
                              ? 'pill-crimson'
                              : item.criticality === 'STANDARD'
                                ? 'pill-amber'
                                : 'pill-muted'
                          }`}
                        >
                          {item.criticality}
                        </span>
                      </td>
                      <td className="mono">
                        {item.status} (v{item.version})
                      </td>
                      <td className="mono tabular">
                        {formatMicroUsdString(item.upkeepCostMicroUsd)}
                      </td>
                      <td>
                        <div className="chip-row" style={{ marginTop: 0 }}>
                          <select
                            value={chosenNext}
                            onChange={(e) =>
                              setDebtNextStatusById((prev) => ({
                                ...prev,
                                [item.techDebtId]: e.target.value as TechDebtStatusDto,
                              }))
                            }
                          >
                            {DEBT_NEXT_STATUS_OPTIONS.map((st) => (
                              <option key={st} value={st}>
                                {st}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={ordinaryMutationDisabled}
                            onClick={() =>
                              void onTransitionTechDebt(item.techDebtId, item.version, chosenNext)
                            }
                          >
                            Apply
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <form className="inline-form" onSubmit={handleExecuteRetirementSubmit}>
          <label className="field field-wide">
            <span>Retirement Asset Ref</span>
            <input
              type="text"
              value={retAssetRef}
              onChange={(e) => setRetAssetRef(e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>Kind</span>
            <input
              type="text"
              value={retAssetKind}
              onChange={(e) => setRetAssetKind(e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>Criticality</span>
            <select
              value={retCriticality}
              onChange={(e) => setRetCriticality(e.target.value as AssetCriticalityDto)}
            >
              <option value="CRITICAL_GUARD">CRITICAL_GUARD</option>
              <option value="STANDARD">STANDARD</option>
              <option value="LOW">LOW</option>
            </select>
          </label>
          <label className="field">
            <span>Unknown Deps</span>
            <input
              type="text"
              value={retUnknownDeps}
              onChange={(e) => setRetUnknownDeps(e.target.value)}
            />
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={retOverride}
              onChange={(e) => setRetOverride(e.target.checked)}
            />
            Critical Override
          </label>
          <label className="field field-wide">
            <span>Override Reason</span>
            <input
              type="text"
              value={retOverrideReason}
              onChange={(e) => setRetOverrideReason(e.target.value)}
            />
          </label>
          <label className="field field-wide">
            <span>Replacement Ref (optional)</span>
            <input
              type="text"
              value={retReplacementRef}
              onChange={(e) => setRetReplacementRef(e.target.value)}
            />
          </label>
          <label className="field field-wide">
            <span>Reason</span>
            <input
              type="text"
              value={retReason}
              onChange={(e) => setRetReason(e.target.value)}
              required
            />
          </label>
          <button
            type="button"
            className="btn"
            disabled={busyAction}
            onClick={() => void handleEvaluateRetirementClick()}
          >
            Evaluate Readiness (7-Blocker)
          </button>
          <button type="submit" className="btn btn-danger" disabled={ordinaryMutationDisabled}>
            Execute Controlled Retirement
          </button>
        </form>

        {retirementEvaluation !== null && (
          <div style={{ marginTop: '12px' }}>
            <div className={retirementEvaluation.decision === 'RETIRE_READY' ? 'banner-info' : 'banner-warn'}>
              <strong>{retirementEvaluation.decision}</strong> · Asset{' '}
              <code>{retirementEvaluation.assetRef}</code> · Effective Criticality:{' '}
              <code>{retirementEvaluation.effectiveCriticality}</code> · Lineage Closure Complete:{' '}
              <code>{String(retirementEvaluation.lineageClosureComplete)}</code> · Impacted Nodes:{' '}
              <code>{retirementEvaluation.impactedCount}</code> · Total Blockers:{' '}
              <code>{retirementEvaluation.totalBlockers}</code>
              {retirementEvaluation.blockingReasons.length > 0 && (
                <div>Blockers: {retirementEvaluation.blockingReasons.join(', ')}</div>
              )}
            </div>
            <div className="blocker-grid">
              {RETIREMENT_BLOCKER_LABELS.map(({ key, label }) => {
                const count = retirementEvaluation.blockers[key];
                return (
                  <div
                    key={key}
                    className={`blocker-card ${count > 0 ? 'blocker-card-active' : ''}`}
                  >
                    <div style={{ fontSize: '11px', color: 'var(--muted)' }}>{label}</div>
                    <div className="stat-value" style={{ fontSize: '20px' }}>
                      {count}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {assetRetirements.length > 0 && (
          <div className="scroll-x" style={{ marginTop: '12px' }}>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Recorded At</th>
                  <th>Asset Ref</th>
                  <th>Decision</th>
                  <th>Criticality / Impact</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {assetRetirements.map((rec) => (
                  <tr key={rec.retirementId}>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      {rec.recordedAtIso}
                    </td>
                    <td className="mono">{rec.assetRef}</td>
                    <td>
                      <span className={`pill ${retirementDecisionPill(rec.decision)}`}>
                        {rec.decision}
                      </span>
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      {rec.criticality} · impacted={rec.impactedCount} · closure=
                      {String(rec.lineageComplete)}
                    </td>
                    <td>{rec.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* ===================================================================== */}
      {/* Section 3: Provider Continuity & 5-Tier Degradation Ladder            */}
      {/* ===================================================================== */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">
            3. Provider Continuity, Anti-Account-Hop &amp; 5-Tier Degradation Ladder
          </h2>
          <span className={`pill ${tierPill(companyTier)}`}>
            Company Tier: {companyTier}
            {degradationState?.companyStopped ? ' (STOPPED)' : ''}
          </span>
        </div>

        <div className="five-stage-grid">
          {DEGRADATION_TIERS_LIST.map((tier) => (
            <div
              key={tier}
              className={`stat-card ${
                tier === companyTier ? 'blocker-card-active' : ''
              }`}
              style={
                tier === companyTier && tier !== 'SAFE_STOP'
                  ? { borderColor: 'var(--sky)', background: 'var(--sky-bg)' }
                  : undefined
              }
            >
              <div className="stat-label">
                <span>Tier</span>
                <span className={`pill ${tierPill(tier)}`}>{tier}</span>
              </div>
              <div className="stat-sub">
                {tier === companyTier ? 'ACTIVE COMPANY CEILING' : 'Ladder state'}
              </div>
            </div>
          ))}
        </div>

        <form className="inline-form" onSubmit={(e) => void handleRegisterPlanSubmit(e)}>
          <label className="field">
            <span>Provider Key</span>
            <input
              type="text"
              value={planProviderKey}
              onChange={(e) => setPlanProviderKey(e.target.value)}
              required
            />
          </label>
          <label className="field field-wide">
            <span>Primary Account UUID</span>
            <input
              type="text"
              placeholder="providerAccountId uuid"
              value={planPrimaryAccountId}
              onChange={(e) => setPlanPrimaryAccountId(e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>Max 429 Backoff ms</span>
            <input
              type="text"
              value={planMaxBackoffMs}
              onChange={(e) => setPlanMaxBackoffMs(e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>Reserve Slots</span>
            <input
              type="text"
              value={planReserveSlots}
              onChange={(e) => setPlanReserveSlots(e.target.value)}
              required
            />
          </label>
          <label className="field">
            <span>Aging Sec</span>
            <input
              type="text"
              value={planAgingThresholdSec}
              onChange={(e) => setPlanAgingThresholdSec(e.target.value)}
              required
            />
          </label>
          <button type="submit" className="btn btn-primary" disabled={ordinaryMutationDisabled}>
            Register Continuity Plan
          </button>
        </form>

        <form className="inline-form" onSubmit={handleTransitionDegSubmit}>
          <label className="field field-wide">
            <span>Plan</span>
            <select
              value={resolvedDegPlanId}
              onChange={(e) => setDegPlanId(e.target.value)}
            >
              {continuityPlans.length === 0 && <option value="">No plans</option>}
              {continuityPlans.map((p) => (
                <option key={p.planId} value={p.planId}>
                  {p.providerKey} ({p.degradationTier}, v{p.version})
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Next Tier</span>
            <select
              value={degNextTier}
              onChange={(e) => setDegNextTier(e.target.value as DegradationTierDto)}
            >
              {DEGRADATION_TIERS_LIST.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Failure Cause</span>
            <select
              value={degCause}
              onChange={(e) => setDegCause(e.target.value as ContinuityFailureCauseDto)}
            >
              <option value="RATE_LIMIT_429">RATE_LIMIT_429</option>
              <option value="PROVIDER_OUTAGE">PROVIDER_OUTAGE</option>
              <option value="TOOL_FAILURE">TOOL_FAILURE</option>
              <option value="POLICY_ERROR">POLICY_ERROR</option>
              <option value="LEDGER_OR_AUTHZ_FAILURE">LEDGER_OR_AUTHZ_FAILURE</option>
            </select>
          </label>
          <label className="field field-wide">
            <span>Trigger Reason</span>
            <input
              type="text"
              value={degReason}
              onChange={(e) => setDegReason(e.target.value)}
              required
            />
          </label>
          <button
            type="submit"
            className="btn btn-danger"
            disabled={ordinaryMutationDisabled || selectedDegPlan === undefined}
          >
            Transition Degradation Tier
          </button>
        </form>

        <form className="inline-form" onSubmit={handleExecuteDrillSubmit}>
          <label className="field field-wide">
            <span>Drill Plan</span>
            <select
              value={resolvedDrillPlanId}
              onChange={(e) => setDrillPlanId(e.target.value)}
            >
              {continuityPlans.length === 0 && <option value="">No plans</option>}
              {continuityPlans.map((p) => (
                <option key={p.planId} value={p.planId}>
                  {p.providerKey} ({p.degradationTier})
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Drill Kind</span>
            <select
              value={drillKind}
              onChange={(e) => setDrillKind(e.target.value as ContinuityDrillKindDto)}
            >
              <option value="RATE_LIMIT_429">RATE_LIMIT_429</option>
              <option value="PROVIDER_DISCONNECT">PROVIDER_DISCONNECT</option>
              <option value="QUOTA_EXHAUSTION">QUOTA_EXHAUSTION</option>
              <option value="MCP_DISCONNECT">MCP_DISCONNECT</option>
              <option value="WORKER_DRAIN">WORKER_DRAIN</option>
            </select>
          </label>
          <label className="field">
            <span>Failure Cause</span>
            <select
              value={drillCause}
              onChange={(e) => setDrillCause(e.target.value as ContinuityFailureCauseDto)}
            >
              <option value="RATE_LIMIT_429">RATE_LIMIT_429</option>
              <option value="PROVIDER_OUTAGE">PROVIDER_OUTAGE</option>
              <option value="TOOL_FAILURE">TOOL_FAILURE</option>
              <option value="LEDGER_OR_AUTHZ_FAILURE">LEDGER_OR_AUTHZ_FAILURE</option>
              <option value="CAPABILITY_INSUFFICIENT">CAPABILITY_INSUFFICIENT</option>
            </select>
          </label>
          <label className="field">
            <span>Mode</span>
            <select
              value={drillFailoverMode}
              onChange={(e) => setDrillFailoverMode(e.target.value as FailoverModeDto)}
            >
              <option value="REBUILD">REBUILD</option>
              <option value="NATIVE_RESUME">NATIVE_RESUME</option>
            </select>
          </label>
          <label className="field">
            <span>Backoff ms</span>
            <input
              type="text"
              value={drillBackoffMs}
              onChange={(e) => setDrillBackoffMs(e.target.value)}
            />
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={drillAccountSwitch}
              onChange={(e) => setDrillAccountSwitch(e.target.checked)}
            />
            Attempt Account Switch
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={drillRetryUnknown}
              onChange={(e) => setDrillRetryUnknown(e.target.checked)}
            />
            Retry UNKNOWN
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={drillApplyTier}
              onChange={(e) => setDrillApplyTier(e.target.checked)}
            />
            Apply Tier
          </label>
          <button
            type="submit"
            className="btn btn-emerald"
            disabled={ordinaryMutationDisabled || resolvedDrillPlanId.length === 0}
          >
            Execute Continuity Drill
          </button>
        </form>

        {continuityDrills.length > 0 && (
          <div className="scroll-x" style={{ marginTop: '12px' }}>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Recorded At</th>
                  <th>Drill Kind / Cause</th>
                  <th>Mode / Tier</th>
                  <th>Verdict</th>
                  <th>Account Hop Blocked / UNKNOWN Preserved</th>
                  <th>Reconciled Billing (µUSD)</th>
                </tr>
              </thead>
              <tbody>
                {continuityDrills.map((d) => (
                  <tr key={d.drillId}>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      {d.recordedAtIso}
                    </td>
                    <td>
                      <strong>{d.drillKind}</strong>
                      <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        {d.failureCause}
                      </div>
                    </td>
                    <td>
                      <div className="mono">{d.failoverMode}</div>
                      <span className={`pill ${tierPill(d.degradationTier)}`}>
                        {d.degradationTier}
                      </span>
                    </td>
                    <td>
                      <span className={`pill ${drillVerdictPill(d.verdict)}`}>{d.verdict}</span>
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      hopBlocked={String(d.accountHopBlocked)} · unknownPreserved=
                      {String(d.unknownActionsPreserved)} · dupPrevented=
                      {String(d.duplicateSendsPrevented)} · quotaPreserved=
                      {String(d.quotaCapsPreserved)}
                    </td>
                    <td className="mono tabular">
                      {formatMicroUsdString(d.reconciledBillingMicroUsd)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {(degradationState?.recentEvents.length ?? 0) > 0 && (
          <div className="scroll-x" style={{ marginTop: '12px' }}>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Recorded At</th>
                  <th>Transition</th>
                  <th>Trigger Reason</th>
                </tr>
              </thead>
              <tbody>
                {degradationState!.recentEvents.map((ev) => (
                  <tr key={ev.eventId}>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      {ev.recordedAtIso}
                    </td>
                    <td>
                      <span className={`pill ${tierPill(ev.previousTier)}`}>{ev.previousTier}</span>{' '}
                      → <span className={`pill ${tierPill(ev.nextTier)}`}>{ev.nextTier}</span>
                    </td>
                    <td>{ev.triggerReason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <ConfirmDialog
        open={pendingConfirm !== null}
        onClose={() => setPendingConfirm(null)}
        onConfirm={() => {
          if (pendingConfirm === null) {
            return;
          }
          const target = pendingConfirm;
          setPendingConfirm(null);
          if (target.kind === 'abort_window') {
            void onTransitionWindow(target.windowId, target.expectedVersion, 'ABORTED');
          } else if (target.kind === 'execute_retirement') {
            void onExecuteRetirement(target.input);
          } else if (target.kind === 'execute_continuity_drill') {
            void onExecuteContinuityDrill(target.planId, target.input);
          } else {
            void onTransitionDegradation(target.planId, {
              expectedVersion: target.expectedVersion,
              nextTier: target.nextTier,
              triggerReason: target.triggerReason,
              failureCause: target.failureCause,
            });
          }
        }}
        title={
          pendingConfirm?.kind === 'abort_window'
            ? '确认中止运营窗口（Abort Window）？'
            : pendingConfirm?.kind === 'execute_retirement'
              ? '确认执行受控资产退役（Controlled Retirement）？'
              : pendingConfirm?.kind === 'execute_continuity_drill'
                ? pendingConfirm.input.failureCause === 'LEDGER_OR_AUTHZ_FAILURE'
                  ? '高危警告：确认执行将强制触发全公司 SAFE_STOP 的连续性演练？'
                  : '确认执行连续性演练（Continuity Drill）？'
                : pendingConfirm?.nextTier === 'SAFE_STOP' ||
                    pendingConfirm?.failureCause === 'LEDGER_OR_AUTHZ_FAILURE'
                  ? '高危警告：确认执行将触发全公司 SAFE_STOP 的降级阶梯切换？'
                  : '确认切换服务降级阶梯（Degradation Tier）？'
        }
        description={
          pendingConfirm === null
            ? ''
            : pendingConfirm.kind === 'abort_window'
              ? `即将永久中止运营 SLO 窗口「${pendingConfirm.name}」（v${pendingConfirm.expectedVersion}），中止后无法恢复为 ACTIVE。`
              : pendingConfirm.kind === 'execute_retirement'
                ? `即将对资产「${pendingConfirm.input.assetRef}」（${pendingConfirm.input.assetKind} · ${pendingConfirm.input.criticality}）执行受控退役，原因：${pendingConfirm.input.reason}。退役后将永久下线该资产生命周期。`
                : pendingConfirm.kind === 'execute_continuity_drill'
                  ? `即将对连续性预案「${pendingConfirm.providerKey}」（当前阶梯 ${pendingConfirm.currentTier}）执行演练：${pendingConfirm.input.drillKind} · 故障原因 ${pendingConfirm.input.failureCause} · 模式 ${pendingConfirm.input.requestedFailoverMode}（Apply Tier=${String(pendingConfirm.input.applyDegradationTier)}）。${
                      pendingConfirm.input.failureCause === 'LEDGER_OR_AUTHZ_FAILURE'
                        ? ` 高危警告：选择 LEDGER_OR_AUTHZ_FAILURE 时，即使未勾选 Apply Tier（当前 Apply Tier=${String(pendingConfirm.input.applyDegradationTier)}），系统仍将强制触发全公司 SAFE_STOP 并围栏隔离（fence）所有活跃租约！`
                        : pendingConfirm.input.applyDegradationTier
                          ? ' 注意：已勾选 Apply Tier，演练将按所选故障原因实际应用降级阶梯变更。'
                          : ''
                    }`
                  : `即将将连续性预案「${pendingConfirm.providerKey}」从 ${pendingConfirm.currentTier} 切换至 ${pendingConfirm.nextTier}（原因：${pendingConfirm.triggerReason} · ${pendingConfirm.failureCause}）。${
                      pendingConfirm.failureCause === 'LEDGER_OR_AUTHZ_FAILURE'
                        ? ` 高危警告：failureCause 为 LEDGER_OR_AUTHZ_FAILURE 时，即使目标阶梯低于 SAFE_STOP（当前选择 ${pendingConfirm.nextTier}），系统仍将强制触发全公司 SAFE_STOP 并围栏隔离（fence）所有活跃租约！`
                        : pendingConfirm.nextTier === 'SAFE_STOP'
                          ? ' 高危警告：SAFE_STOP 将触发全局安全停机阶梯限制并围栏隔离活跃租约！'
                          : ''
                    }`
        }
        confirmLabel={
          pendingConfirm?.kind === 'abort_window'
            ? '确认中止窗口'
            : pendingConfirm?.kind === 'execute_retirement'
              ? '确认执行退役'
              : pendingConfirm?.kind === 'execute_continuity_drill'
                ? pendingConfirm.input.failureCause === 'LEDGER_OR_AUTHZ_FAILURE'
                  ? '确认演练（触发 SAFE_STOP）'
                  : '确认执行演练'
                : pendingConfirm?.nextTier === 'SAFE_STOP' ||
                    pendingConfirm?.failureCause === 'LEDGER_OR_AUTHZ_FAILURE'
                  ? '确认切换（触发 SAFE_STOP）'
                  : '确认切换阶梯'
        }
        cancelLabel="取消"
        tone="danger"
        busy={busyAction}
      />
    </div>
  );
}
