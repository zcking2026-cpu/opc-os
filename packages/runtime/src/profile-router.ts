import { OpcError, microUsd, nonNegativeMicroUsd, type MicroUsd } from '@opc/shared';

/**
 * Execution tiers supported across deterministic (T0) and model-driven (T1–T5) tasks.
 */
export const EXECUTION_TIERS = ['T0', 'T1', 'T2', 'T3', 'T4', 'T5'] as const;
export type ExecutionTier = (typeof EXECUTION_TIERS)[number];

/**
 * Ordered data sensitivity classifications (lowest to highest).
 */
export const DATA_SENSITIVITY_LEVELS = [
  'public',
  'internal',
  'confidential',
  'restricted',
] as const;
export type DataSensitivity = (typeof DATA_SENSITIVITY_LEVELS)[number];

const SENSITIVITY_RANK: Readonly<Record<DataSensitivity, number>> = {
  public: 0,
  internal: 1,
  confidential: 2,
  restricted: 3,
};

function parseSensitivityRank(value: DataSensitivity, fieldName: string): number {
  if (
    typeof value !== 'string' ||
    !(DATA_SENSITIVITY_LEVELS as readonly string[]).includes(value) ||
    !Object.hasOwn(SENSITIVITY_RANK, value)
  ) {
    throw new OpcError('VALIDATION_ERROR', `Invalid ${fieldName}: ${String(value)}`, {
      field: fieldName,
      value: String(value),
      allowedValues: DATA_SENSITIVITY_LEVELS,
    });
  }
  return SENSITIVITY_RANK[value];
}

/**
 * Candidate execution profile evaluated by `selectStaticExecutionProfile`.
 */
export interface ExecutionProfileCandidate {
  readonly profileId: string;
  readonly supportedTiers: readonly ExecutionTier[];
  readonly modelId: string | null;
  readonly providerId?: string | null;
  readonly dataRegions: readonly string[];
  readonly capabilities: readonly string[];
  readonly maxSensitivity: DataSensitivity;
  readonly qualityScore: number;
  readonly expectedLatencyMs: number;
  readonly expectedModelCostMicroUsd: MicroUsd;
  readonly expectedToolCostMicroUsd?: MicroUsd;
}

/**
 * Hard-filter constraints and optimization objectives for static profile routing.
 */
export interface ProfileSelectionInput {
  readonly requiredTier: ExecutionTier;
  readonly candidates: readonly ExecutionProfileCandidate[];
  readonly allowedDataRegions: readonly string[];
  readonly requiredCapabilities?: readonly string[];
  readonly dataSensitivity: DataSensitivity;
  readonly minQualityScore: number;
  readonly maxLatencyMs?: number;
  readonly remainingBudgetMicroUsd: MicroUsd;
}

/**
 * Structured explanation when a candidate fails one or more hard filters.
 */
export interface ProfileRejection {
  readonly profileId: string;
  readonly reasons: readonly string[];
}

/**
 * Selected execution profile alongside computed `MicroUsd` cost breakdown and audit rejections.
 */
export interface ExecutionProfileSelection {
  readonly profile: ExecutionProfileCandidate;
  readonly tier: ExecutionTier;
  readonly selectedDataRegion: string;
  readonly expectedModelCostMicroUsd: MicroUsd;
  readonly expectedToolCostMicroUsd: MicroUsd;
  readonly expectedTotalCostMicroUsd: MicroUsd;
  readonly rejectedCandidates: readonly ProfileRejection[];
}

interface FeasibleCandidateEntry {
  readonly candidate: ExecutionProfileCandidate;
  readonly selectedDataRegion: string;
  readonly expectedModelCostMicroUsd: MicroUsd;
  readonly expectedToolCostMicroUsd: MicroUsd;
  readonly expectedTotalCostMicroUsd: MicroUsd;
}

function compareBigIntAsc(a: bigint, b: bigint): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function compareLexicalAsc(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/**
 * Statically routes a step to the lowest-cost feasible execution profile using pure `BigInt` `MicroUsd`.
 * Enforces T0 deterministic invariant (`modelId === null` & `expectedModelCostMicroUsd === 0n`),
 * data region, capability, sensitivity, quality floor, latency ceiling, and budget constraints.
 * Fails closed with `OpcError('VALIDATION_ERROR', 'NO_FEASIBLE_PROFILE')` — never downgrades below `minQualityScore`.
 */
export function selectStaticExecutionProfile(
  input: ProfileSelectionInput,
): ExecutionProfileSelection {
  if (!EXECUTION_TIERS.includes(input.requiredTier)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid requiredTier: ${String(input.requiredTier)}`);
  }
  if (!Number.isFinite(input.minQualityScore)) {
    throw new OpcError('VALIDATION_ERROR', 'minQualityScore must be a finite number');
  }
  if (
    input.maxLatencyMs !== undefined &&
    (!Number.isFinite(input.maxLatencyMs) || input.maxLatencyMs < 0)
  ) {
    throw new OpcError('VALIDATION_ERROR', 'maxLatencyMs must be a non-negative finite number');
  }

  const remainingBudget = nonNegativeMicroUsd(input.remainingBudgetMicroUsd);
  const allowedRegionSet = new Set(input.allowedDataRegions);
  const requiredCapabilities = input.requiredCapabilities ?? [];
  const requiredSensitivityRank = parseSensitivityRank(input.dataSensitivity, 'dataSensitivity');

  const feasible: FeasibleCandidateEntry[] = [];
  const rejections: ProfileRejection[] = [];

  for (const candidate of input.candidates) {
    const reasons: string[] = [];

    if (!candidate.supportedTiers.includes(input.requiredTier)) {
      reasons.push(`tier_unsupported:${input.requiredTier}`);
    }

    if (input.requiredTier === 'T0') {
      if (candidate.modelId !== null) {
        reasons.push('t0_requires_null_model_id');
      }
      if (candidate.expectedModelCostMicroUsd !== 0n) {
        reasons.push('t0_requires_zero_model_cost');
      }
    } else if (candidate.modelId === null || candidate.modelId.trim().length === 0) {
      reasons.push('model_tier_requires_non_null_model_id');
    }

    const matchingRegions = candidate.dataRegions.filter((region) => allowedRegionSet.has(region));
    if (matchingRegions.length === 0) {
      reasons.push('disallowed_data_region');
    }

    const capSet = new Set(candidate.capabilities);
    const missingCapabilities = requiredCapabilities.filter((cap) => !capSet.has(cap));
    if (missingCapabilities.length > 0) {
      reasons.push(`missing_capabilities:${missingCapabilities.join(',')}`);
    }

    const candidateSensitivityRank = parseSensitivityRank(
      candidate.maxSensitivity,
      `candidates[${candidate.profileId}].maxSensitivity`,
    );
    if (candidateSensitivityRank < requiredSensitivityRank) {
      reasons.push(`insufficient_sensitivity:${candidate.maxSensitivity}<${input.dataSensitivity}`);
    }

    if (!Number.isFinite(candidate.qualityScore) || candidate.qualityScore < input.minQualityScore) {
      reasons.push(`below_quality_floor:${candidate.qualityScore}<${input.minQualityScore}`);
    }

    if (
      input.maxLatencyMs !== undefined &&
      (!Number.isFinite(candidate.expectedLatencyMs) ||
        candidate.expectedLatencyMs > input.maxLatencyMs)
    ) {
      reasons.push(`exceeds_max_latency:${candidate.expectedLatencyMs}>${input.maxLatencyMs}`);
    }

    const modelCost = nonNegativeMicroUsd(candidate.expectedModelCostMicroUsd);
    const toolCost = nonNegativeMicroUsd(candidate.expectedToolCostMicroUsd ?? 0n);
    const totalCost = microUsd(modelCost + toolCost);
    if (totalCost > remainingBudget) {
      reasons.push(
        `exceeds_remaining_budget:${totalCost.toString()}>${remainingBudget.toString()}`,
      );
    }

    if (reasons.length > 0) {
      rejections.push({
        profileId: candidate.profileId,
        reasons,
      });
      continue;
    }

    feasible.push({
      candidate,
      selectedDataRegion: matchingRegions[0]!,
      expectedModelCostMicroUsd: modelCost,
      expectedToolCostMicroUsd: toolCost,
      expectedTotalCostMicroUsd: totalCost,
    });
  }

  if (feasible.length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'NO_FEASIBLE_PROFILE', {
      requiredTier: input.requiredTier,
      rejections,
    });
  }

  feasible.sort((a, b) => {
    const costCmp = compareBigIntAsc(a.expectedTotalCostMicroUsd, b.expectedTotalCostMicroUsd);
    if (costCmp !== 0) {
      return costCmp;
    }
    const qualityCmp = b.candidate.qualityScore - a.candidate.qualityScore;
    if (qualityCmp !== 0) {
      return qualityCmp;
    }
    return compareLexicalAsc(a.candidate.profileId, b.candidate.profileId);
  });

  const winner = feasible[0]!;
  return {
    profile: winner.candidate,
    tier: input.requiredTier,
    selectedDataRegion: winner.selectedDataRegion,
    expectedModelCostMicroUsd: winner.expectedModelCostMicroUsd,
    expectedToolCostMicroUsd: winner.expectedToolCostMicroUsd,
    expectedTotalCostMicroUsd: winner.expectedTotalCostMicroUsd,
    rejectedCandidates: rejections,
  };
}
