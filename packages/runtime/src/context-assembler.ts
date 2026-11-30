import { createHash } from 'node:crypto';
import type { ModelMessage, ModelMessageRole } from '@opc/gateway';
import { OpcError, canonicalizeJson } from '@opc/shared';

/**
 * Trimmable dynamic context layers (Layers 5–8), ordered from highest retention priority (L5) to lowest (L8).
 */
export type ContextTrimmedLayerName =
  | 'workingState'
  | 'evidenceRefs'
  | 'episodicHistory'
  | 'scratch';

/**
 * Single chronological turn entry in Layer 7 (`episodicHistory`).
 */
export interface EpisodicHistoryEntry {
  readonly role: ModelMessageRole;
  readonly content: string;
  readonly name?: string;
  readonly toolCallId?: string;
}

/**
 * Input specification for deterministic 8-layer context assembly.
 * Layers 1–4 are non-droppable server anchors; Layers 5–8 are progressively trimmed under tight budgets.
 */
export interface ContextAssemblyInput {
  readonly maxContextTokens: number;
  /** Layer 1: Constitution & hard security/policy rules (non-droppable). */
  readonly constitutionPolicy: string;
  /** Layer 2: Root goal & acceptance criteria (non-droppable). */
  readonly goalAcceptance: string;
  /** Layer 3: Current task/step contract & input specification (non-droppable). */
  readonly taskContract: string;
  /** Layer 4: Explicitly reserved output token budget (non-droppable, integer >= 0). */
  readonly outputReserveTokens: number;
  /** Layer 5: Structured checkpoint / current step working state. */
  readonly workingState?: string | Record<string, unknown>;
  /** Layer 6: Verified evidence / artifact references. */
  readonly evidenceRefs?: readonly string[];
  /** Layer 7: Ordered prior turn entries (oldest dropped first, keeping most recent). */
  readonly episodicHistory?: readonly EpisodicHistoryEntry[];
  /** Layer 8: Ephemeral scratch notes (dropped first). */
  readonly scratch?: string;
  /** Optional custom token counter; defaults to conservative UTF-8 `Math.ceil(bytes / 3)`. */
  readonly estimateTokens?: (text: string) => number;
}

/**
 * Per-layer token breakdown recorded inside `ContextSnapshot`.
 */
export interface ContextLayerTokenUsage {
  readonly constitutionPolicy: number;
  readonly goalAcceptance: number;
  readonly taskContract: number;
  readonly workingState: number;
  readonly evidenceRefs: number;
  readonly episodicHistory: number;
  readonly scratch: number;
}

/**
 * Deterministic assembled context snapshot returned by `assembleEightLayerContext`.
 */
export interface ContextSnapshot {
  readonly messages: readonly ModelMessage[];
  readonly renderedPrompt: string;
  readonly totalEstimatedInputTokens: number;
  readonly reservedOutputTokens: number;
  readonly droppedLayers: readonly ContextTrimmedLayerName[];
  readonly droppedHistoryCount: number;
  readonly layerTokens: ContextLayerTokenUsage;
  readonly snapshotHash: string;
}

/**
 * Default conservative byte-oriented token estimator (`Math.ceil(utf8Bytes / 3)`),
 * safely bounding both ASCII and multi-byte CJK/Chinese characters without floating drift.
 */
export function defaultEstimateTokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3);
}

function assertPositiveSafeInteger(value: number, fieldName: string): number {
  if (!Number.isInteger(value) || value <= 0 || !Number.isSafeInteger(value)) {
    throw new OpcError('VALIDATION_ERROR', `${fieldName} must be a positive safe integer`, {
      fieldName,
      value,
    });
  }
  return value;
}

function assertNonNegativeSafeInteger(value: number, fieldName: string): number {
  if (!Number.isInteger(value) || value < 0 || !Number.isSafeInteger(value)) {
    throw new OpcError('VALIDATION_ERROR', `${fieldName} must be a non-negative safe integer`, {
      fieldName,
      value,
    });
  }
  return value;
}

function countTokensStrict(text: string, estimate: (text: string) => number, label: string): number {
  const count = estimate(text);
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
    throw new OpcError('VALIDATION_ERROR', `Token estimator returned invalid count for ${label}`, {
      label,
      count,
    });
  }
  return Math.ceil(count);
}

function normalizeWorkingState(workingState: string | Record<string, unknown> | undefined): string {
  if (workingState === undefined) {
    return '';
  }
  if (typeof workingState === 'string') {
    return workingState;
  }
  return canonicalizeJson(workingState);
}

function toModelMessage(entry: EpisodicHistoryEntry): ModelMessage {
  return {
    role: entry.role,
    content: entry.content,
    ...(entry.name !== undefined ? { name: entry.name } : {}),
    ...(entry.toolCallId !== undefined ? { toolCallId: entry.toolCallId } : {}),
  };
}

/**
 * Deterministically assembles an 8-layer prompt/message bundle within `maxContextTokens`,
 * failing closed if non-droppable anchor layers (L1–L4) alone exceed `maxContextTokens`,
 * and progressively trimming dynamic layers from L8 up to L5 (and oldest-first within L7).
 */
export function assembleEightLayerContext(input: ContextAssemblyInput): ContextSnapshot {
  const maxContextTokens = assertPositiveSafeInteger(input.maxContextTokens, 'maxContextTokens');
  const reservedOutputTokens = assertNonNegativeSafeInteger(
    input.outputReserveTokens,
    'outputReserveTokens',
  );
  const estimate = input.estimateTokens ?? defaultEstimateTokens;

  if (
    typeof input.constitutionPolicy !== 'string' ||
    typeof input.goalAcceptance !== 'string' ||
    typeof input.taskContract !== 'string'
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Anchor layers constitutionPolicy, goalAcceptance, and taskContract must be strings',
    );
  }

  const l1Tokens = countTokensStrict(input.constitutionPolicy, estimate, 'constitutionPolicy');
  const l2Tokens = countTokensStrict(input.goalAcceptance, estimate, 'goalAcceptance');
  const l3Tokens = countTokensStrict(input.taskContract, estimate, 'taskContract');

  const anchorTokens = l1Tokens + l2Tokens + l3Tokens;
  if (anchorTokens + reservedOutputTokens > maxContextTokens) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Non-droppable context anchors exceed maxContextTokens',
      {
        anchorTokens,
        reservedOutputTokens,
        maxContextTokens,
        overflowTokens: anchorTokens + reservedOutputTokens - maxContextTokens,
      },
    );
  }

  const remainingBudget = maxContextTokens - reservedOutputTokens - anchorTokens;

  const workingStateText = normalizeWorkingState(input.workingState);
  const evidenceRefsList = input.evidenceRefs !== undefined ? [...input.evidenceRefs] : [];
  const evidenceRefsText = evidenceRefsList.join('\n');
  const historyEntries = input.episodicHistory !== undefined ? [...input.episodicHistory] : [];
  const scratchText = input.scratch ?? '';

  let workingStateTokens =
    workingStateText.length > 0 ? countTokensStrict(workingStateText, estimate, 'workingState') : 0;
  let evidenceRefsTokens =
    evidenceRefsText.length > 0 ? countTokensStrict(evidenceRefsText, estimate, 'evidenceRefs') : 0;
  const historyEntryTokens = historyEntries.map((entry, idx) =>
    countTokensStrict(entry.content, estimate, `episodicHistory[${idx}]`),
  );
  let scratchTokens =
    scratchText.length > 0 ? countTokensStrict(scratchText, estimate, 'scratch') : 0;

  let historyTotalTokens = historyEntryTokens.reduce((acc, n) => acc + n, 0);
  let dynamicTotalTokens =
    workingStateTokens + evidenceRefsTokens + historyTotalTokens + scratchTokens;

  const droppedLayers: ContextTrimmedLayerName[] = [];
  let droppedHistoryCount = 0;

  let keepWorkingState = workingStateText.length > 0;
  let keepEvidenceRefs = evidenceRefsText.length > 0;
  let keepScratch = scratchText.length > 0;

  // Trim strictly from L8 -> L7 (oldest-first) -> L6 -> L5.
  if (dynamicTotalTokens > remainingBudget && keepScratch) {
    keepScratch = false;
    dynamicTotalTokens -= scratchTokens;
    scratchTokens = 0;
    droppedLayers.push('scratch');
  }

  const keptHistory = [...historyEntries];
  const keptHistoryTokens = [...historyEntryTokens];
  const hadHistory = keptHistory.length > 0;

  while (dynamicTotalTokens > remainingBudget && keptHistory.length > 0) {
    keptHistory.shift();
    const removedTokens = keptHistoryTokens.shift() ?? 0;
    droppedHistoryCount += 1;
    historyTotalTokens -= removedTokens;
    dynamicTotalTokens -= removedTokens;
  }

  if (hadHistory && keptHistory.length === 0) {
    droppedLayers.push('episodicHistory');
  }

  if (dynamicTotalTokens > remainingBudget && keepEvidenceRefs) {
    keepEvidenceRefs = false;
    dynamicTotalTokens -= evidenceRefsTokens;
    evidenceRefsTokens = 0;
    droppedLayers.push('evidenceRefs');
  }

  if (dynamicTotalTokens > remainingBudget && keepWorkingState) {
    keepWorkingState = false;
    dynamicTotalTokens -= workingStateTokens;
    workingStateTokens = 0;
    droppedLayers.push('workingState');
  }

  const systemSections = [
    `[L1 CONSTITUTION_POLICY]\n${input.constitutionPolicy}`,
    `[L2 GOAL_ACCEPTANCE]\n${input.goalAcceptance}`,
  ];
  const userSections = [`[L3 TASK_CONTRACT]\n${input.taskContract}`];
  if (keepWorkingState) {
    userSections.push(`[L5 WORKING_STATE]\n${workingStateText}`);
  }
  if (keepEvidenceRefs) {
    userSections.push(`[L6 EVIDENCE_REFS]\n${evidenceRefsText}`);
  }
  if (keepScratch) {
    userSections.push(`[L8 SCRATCH]\n${scratchText}`);
  }

  const systemMessage: ModelMessage = {
    role: 'system',
    content: systemSections.join('\n\n'),
  };
  const contractMessage: ModelMessage = {
    role: 'user',
    content: userSections.join('\n\n'),
  };
  const historyMessages = keptHistory.map(toModelMessage);
  const messages: readonly ModelMessage[] = [systemMessage, contractMessage, ...historyMessages];

  const promptSections = [...systemSections, ...userSections];
  if (keptHistory.length > 0) {
    const renderedHistory = keptHistory
      .map((entry) => {
        const label = entry.name !== undefined ? `${entry.role}:${entry.name}` : entry.role;
        return `${label}: ${entry.content}`;
      })
      .join('\n');
    promptSections.push(`[L7 EPISODIC_HISTORY]\n${renderedHistory}`);
  }
  const renderedPrompt = promptSections.join('\n\n');

  const totalEstimatedInputTokens = anchorTokens + dynamicTotalTokens;
  const layerTokens: ContextLayerTokenUsage = {
    constitutionPolicy: l1Tokens,
    goalAcceptance: l2Tokens,
    taskContract: l3Tokens,
    workingState: workingStateTokens,
    evidenceRefs: evidenceRefsTokens,
    episodicHistory: historyTotalTokens,
    scratch: scratchTokens,
  };

  const snapshotHash = createHash('sha256')
    .update(
      canonicalizeJson({
        messages,
        renderedPrompt,
        totalEstimatedInputTokens,
        reservedOutputTokens,
        droppedLayers,
        droppedHistoryCount,
        layerTokens,
      }),
      'utf8',
    )
    .digest('hex');

  return {
    messages,
    renderedPrompt,
    totalEstimatedInputTokens,
    reservedOutputTokens,
    droppedLayers,
    droppedHistoryCount,
    layerTokens,
    snapshotHash,
  };
}
