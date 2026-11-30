import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { OpcError, microUsd, nonNegativeMicroUsd } from '@opc/shared';
import {
  LoopDetector,
  assembleEightLayerContext,
  buildCanonicalActionSignature,
  defaultEstimateTokens,
  extractJsonText,
  parseStructuredWithRepair,
  selectStaticExecutionProfile,
  type DataSensitivity,
  type ExecutionProfileCandidate,
} from '../src/index.js';

describe('assembleEightLayerContext', () => {
  it('keeps all 4 non-droppable anchors intact while trimming L8 then oldest L7 history under tight budget', () => {
    const estimateChars = (text: string): number => text.length;

    const snapshot = assembleEightLayerContext({
      maxContextTokens: 120,
      constitutionPolicy: 'L1:CONSTITUTION', // 15
      goalAcceptance: 'L2:GOAL_ACCEPTANCE', // 18
      taskContract: 'L3:TASK_CONTRACT', // 16 -> anchors = 49
      outputReserveTokens: 20, // remaining for dynamic = 120 - 20 - 49 = 51
      workingState: 'L5:STATE_OK', // 11
      evidenceRefs: ['L6:ART_1'], // 8 -> L5 + L6 = 19 -> remaining for L7/L8 = 32
      episodicHistory: [
        { role: 'user', content: 'OLDEST_TURN_0123456789' }, // 22
        { role: 'assistant', content: 'MIDDLE_TURN_012345' }, // 18
        { role: 'tool', content: 'LATEST_TURN_OK' }, // 14 (middle + latest = 32!)
      ],
      scratch: 'L8:EPHEMERAL_SCRATCH_NOTES', // 26 (must be dropped first)
      estimateTokens: estimateChars,
    });

    expect(snapshot.droppedLayers).toEqual(['scratch']);
    expect(snapshot.droppedHistoryCount).toBe(1);
    expect(snapshot.reservedOutputTokens).toBe(20);
    expect(snapshot.totalEstimatedInputTokens + snapshot.reservedOutputTokens).toBeLessThanOrEqual(
      120,
    );
    expect(snapshot.totalEstimatedInputTokens).toBe(49 + 11 + 8 + 18 + 14);
    expect(snapshot.renderedPrompt).toContain('L1:CONSTITUTION');
    expect(snapshot.renderedPrompt).toContain('L2:GOAL_ACCEPTANCE');
    expect(snapshot.renderedPrompt).toContain('L3:TASK_CONTRACT');
    expect(snapshot.renderedPrompt).toContain('L5:STATE_OK');
    expect(snapshot.renderedPrompt).toContain('L6:ART_1');
    expect(snapshot.renderedPrompt).not.toContain('L8:EPHEMERAL_SCRATCH_NOTES');
    expect(snapshot.renderedPrompt).not.toContain('OLDEST_TURN_0123456789');
    expect(snapshot.renderedPrompt).toContain('MIDDLE_TURN_012345');
    expect(snapshot.renderedPrompt).toContain('LATEST_TURN_OK');
    expect(snapshot.messages.map((m) => m.content)).toContain('LATEST_TURN_OK');
    expect(snapshot.messages.map((m) => m.content)).not.toContain('OLDEST_TURN_0123456789');
    expect(snapshot.snapshotHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('drops L8 -> all L7 -> L6 -> L5 progressively when budget only fits anchors', () => {
    const estimateChars = (text: string): number => text.length;

    const snapshot = assembleEightLayerContext({
      maxContextTokens: 50,
      constitutionPolicy: 'CONSTITUTION', // 12
      goalAcceptance: 'GOAL_RULE', // 9
      taskContract: 'TASK_SPEC', // 9 -> anchors = 30
      outputReserveTokens: 20, // remaining = 0
      workingState: 'WORKING',
      evidenceRefs: ['ev-1'],
      episodicHistory: [{ role: 'user', content: 'turn-1' }],
      scratch: 'scratch',
      estimateTokens: estimateChars,
    });

    expect(snapshot.droppedLayers).toEqual([
      'scratch',
      'episodicHistory',
      'evidenceRefs',
      'workingState',
    ]);
    expect(snapshot.droppedHistoryCount).toBe(1);
    expect(snapshot.totalEstimatedInputTokens).toBe(30);
    expect(snapshot.totalEstimatedInputTokens + snapshot.reservedOutputTokens).toBe(50);
  });

  it('fails closed with VALIDATION_ERROR if non-droppable anchors exceed maxContextTokens', () => {
    let caught: unknown;
    try {
      assembleEightLayerContext({
        maxContextTokens: 60,
        constitutionPolicy: 'A'.repeat(25),
        goalAcceptance: 'B'.repeat(20),
        taskContract: 'C'.repeat(10),
        outputReserveTokens: 10, // 25 + 20 + 10 + 10 = 65 > 60
        estimateTokens: (text) => text.length,
      });
    } catch (err: unknown) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OpcError);
    expect((caught as OpcError).code).toBe('VALIDATION_ERROR');
    expect((caught as OpcError).message).toContain('Non-droppable context anchors exceed maxContextTokens');
  });

  it('uses conservative UTF-8 heuristic by default for ASCII and CJK text', () => {
    // '你好世界' = 12 UTF-8 bytes => Math.ceil(12 / 3) = 4 tokens
    expect(defaultEstimateTokens('你好世界')).toBe(4);
    expect(defaultEstimateTokens('abcdef')).toBe(2);
    expect(defaultEstimateTokens('')).toBe(0);
  });
});

describe('parseStructuredWithRepair', () => {
  const DecisionSchema = z
    .object({
      type: z.literal('complete'),
      outputText: z.string().min(1),
      count: z.number().int().nonnegative(),
    })
    .strict();

  it('extracts JSON from fenced markdown blocks cleanly', () => {
    const fenced = 'Here is the result:\n```json\n{"type":"complete","outputText":"ok","count":2}\n```\n';
    expect(JSON.parse(extractJsonText(fenced))).toEqual({
      type: 'complete',
      outputText: 'ok',
      count: 2,
    });
  });

  it('repairs malformed JSON or schema mismatch on retry within maxRetries', async () => {
    const repairContexts: unknown[] = [];
    let callCount = 0;

    const parsed = await parseStructuredWithRepair(
      DecisionSchema,
      async (repair) => {
        callCount += 1;
        if (repair === null) {
          return '{"type":"complete","outputText":';
        }
        repairContexts.push(repair);
        if (repair.attempt === 1) {
          // Valid JSON, invalid Zod schema (count missing)
          return '{"type":"complete","outputText":"almost"}';
        }
        return '```json\n{"type":"complete","outputText":"fixed","count":3}\n```';
      },
      2,
    );

    expect(callCount).toBe(3);
    expect(repairContexts).toHaveLength(2);
    expect(parsed).toEqual({
      type: 'complete',
      outputText: 'fixed',
      count: 3,
    });
  });

  it('fails cleanly with VALIDATION_ERROR after exhausting maxRetries and never loops infinitely', async () => {
    let calls = 0;
    let caught: unknown;
    try {
      await parseStructuredWithRepair(
        DecisionSchema,
        async () => {
          calls += 1;
          return '{broken json';
        },
        2,
      );
    } catch (err: unknown) {
      caught = err;
    }

    expect(calls).toBe(3); // 1 initial + 2 retries
    expect(caught).toBeInstanceOf(OpcError);
    expect((caught as OpcError).code).toBe('VALIDATION_ERROR');
  });

  it('propagates non-parse transport errors immediately without retrying', async () => {
    let calls = 0;
    let caught: unknown;
    try {
      await parseStructuredWithRepair(
        DecisionSchema,
        async () => {
          calls += 1;
          throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', 'stream dropped');
        },
        2,
      );
    } catch (err: unknown) {
      caught = err;
    }

    expect(calls).toBe(1);
    expect(caught).toBeInstanceOf(OpcError);
    expect((caught as OpcError).code).toBe('UNKNOWN_EXTERNAL_EFFECT');
  });
});

describe('LoopDetector', () => {
  it('halts 3 identical consecutive canonical calls', () => {
    const detector = new LoopDetector({ maxIdenticalConsecutive: 3 });
    const sig1 = buildCanonicalActionSignature({
      kind: 'call_tool',
      tool: 'text.dedupe_lines',
      args: { b: 2, a: 1 },
    });
    const sig2 = buildCanonicalActionSignature({
      kind: 'call_tool',
      tool: 'text.dedupe_lines',
      args: { a: 1, b: 2 },
    });

    expect(sig1).toBe(sig2);
    expect(detector.record(sig1)).toEqual({ looped: false });
    expect(detector.record(sig2)).toEqual({ looped: false });
    const third = detector.record(sig1);
    expect(third.looped).toBe(true);
    expect(third.reason).toBe('IDENTICAL_CONSECUTIVE_LOOP');
  });

  it('halts A -> B -> A -> B 2-cycle oscillation and supports state serialization/restoration', () => {
    const detector = new LoopDetector();
    expect(detector.record('tool:A')).toEqual({ looped: false });
    expect(detector.record('tool:B')).toEqual({ looped: false });
    expect(detector.record('tool:A')).toEqual({ looped: false });

    // Simulate crash/checkpoint restore right before the 4th call
    const exported = detector.exportState();
    const restored = LoopDetector.restoreState(exported);
    const fourth = restored.record('tool:B');

    expect(fourth.looped).toBe(true);
    expect(fourth.reason).toBe('OSCILLATING_2_CYCLE_LOOP');
  });
});

describe('selectStaticExecutionProfile', () => {
  const baseCandidates: readonly ExecutionProfileCandidate[] = [
    {
      profileId: 't0-deterministic-eu-us',
      supportedTiers: ['T0'],
      modelId: null,
      providerId: null,
      dataRegions: ['us-east-1', 'eu-west-1'],
      capabilities: ['text.dedupe_lines'],
      maxSensitivity: 'restricted',
      qualityScore: 100,
      expectedLatencyMs: 25,
      expectedModelCostMicroUsd: microUsd(0n),
      expectedToolCostMicroUsd: microUsd(0n),
    },
    {
      profileId: 't2-us-only-cheap',
      supportedTiers: ['T1', 'T2'],
      modelId: 'cheap-us-model',
      providerId: 'mock',
      dataRegions: ['us-east-1'],
      capabilities: ['streaming', 'json_mode', 'tool_calls'],
      maxSensitivity: 'internal',
      qualityScore: 80,
      expectedLatencyMs: 400,
      expectedModelCostMicroUsd: nonNegativeMicroUsd(100n),
    },
    {
      profileId: 't2-eu-low-quality',
      supportedTiers: ['T1', 'T2'],
      modelId: 'eu-tiny-model',
      providerId: 'mock',
      dataRegions: ['eu-west-1'],
      capabilities: ['streaming', 'json_mode', 'tool_calls'],
      maxSensitivity: 'confidential',
      qualityScore: 55,
      expectedLatencyMs: 200,
      expectedModelCostMicroUsd: nonNegativeMicroUsd(50n),
    },
    {
      profileId: 't2-eu-good-affordable',
      supportedTiers: ['T1', 'T2', 'T3'],
      modelId: 'eu-balanced-model',
      providerId: 'mock',
      dataRegions: ['eu-west-1'],
      capabilities: ['streaming', 'json_mode', 'tool_calls'],
      maxSensitivity: 'confidential',
      qualityScore: 82,
      expectedLatencyMs: 600,
      expectedModelCostMicroUsd: nonNegativeMicroUsd(500n),
    },
    {
      profileId: 't2-eu-expensive',
      supportedTiers: ['T1', 'T2', 'T3', 'T4'],
      modelId: 'eu-premium-model',
      providerId: 'mock',
      dataRegions: ['eu-west-1'],
      capabilities: ['streaming', 'json_mode', 'tool_calls'],
      maxSensitivity: 'restricted',
      qualityScore: 95,
      expectedLatencyMs: 800,
      expectedModelCostMicroUsd: nonNegativeMicroUsd(5_000n),
    },
  ];

  it('picks T0 deterministic profile with 0n model cost and null modelId', () => {
    const selection = selectStaticExecutionProfile({
      requiredTier: 'T0',
      candidates: baseCandidates,
      allowedDataRegions: ['eu-west-1'],
      requiredCapabilities: ['text.dedupe_lines'],
      dataSensitivity: 'confidential',
      minQualityScore: 90,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(0n),
    });

    expect(selection.tier).toBe('T0');
    expect(selection.profile.profileId).toBe('t0-deterministic-eu-us');
    expect(selection.profile.modelId).toBeNull();
    expect(selection.expectedModelCostMicroUsd).toBe(0n);
    expect(selection.expectedTotalCostMicroUsd).toBe(0n);
  });

  it('filters disallowed region, below-floor quality, and over-budget candidates and picks cheapest feasible profile', () => {
    const selection = selectStaticExecutionProfile({
      requiredTier: 'T2',
      candidates: baseCandidates,
      allowedDataRegions: ['eu-west-1'],
      requiredCapabilities: ['streaming', 'json_mode'],
      dataSensitivity: 'confidential',
      minQualityScore: 75,
      maxLatencyMs: 1_000,
      remainingBudgetMicroUsd: nonNegativeMicroUsd(1_000n),
    });

    expect(selection.profile.profileId).toBe('t2-eu-good-affordable');
    expect(selection.selectedDataRegion).toBe('eu-west-1');
    expect(selection.expectedTotalCostMicroUsd).toBe(500n);
  });

  it('throws NO_FEASIBLE_PROFILE instead of downgrading below minQualityScore', () => {
    let caught: unknown;
    try {
      selectStaticExecutionProfile({
        requiredTier: 'T2',
        candidates: baseCandidates,
        allowedDataRegions: ['eu-west-1'],
        requiredCapabilities: ['streaming'],
        dataSensitivity: 'confidential',
        minQualityScore: 90,
        remainingBudgetMicroUsd: nonNegativeMicroUsd(1_000n), // excludes t2-eu-expensive (5000n)
      });
    } catch (err: unknown) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OpcError);
    expect((caught as OpcError).code).toBe('VALIDATION_ERROR');
    expect((caught as OpcError).message).toBe('NO_FEASIBLE_PROFILE');
    expect((caught as OpcError).details).toBeDefined();
  });

  it('rejects unknown runtime dataSensitivity and candidate maxSensitivity values with VALIDATION_ERROR', () => {
    for (const invalidSensitivity of ['top-secret', 'toString', '__proto__', '']) {
      let caughtInput: unknown;
      try {
        selectStaticExecutionProfile({
          requiredTier: 'T2',
          candidates: baseCandidates,
          allowedDataRegions: ['eu-west-1'],
          dataSensitivity: invalidSensitivity as unknown as DataSensitivity,
          minQualityScore: 70,
          remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
        });
      } catch (err: unknown) {
        caughtInput = err;
      }
      expect(caughtInput).toBeInstanceOf(OpcError);
      expect((caughtInput as OpcError).code).toBe('VALIDATION_ERROR');

      let caughtCandidate: unknown;
      try {
        selectStaticExecutionProfile({
          requiredTier: 'T2',
          candidates: [
            {
              ...baseCandidates[3]!,
              maxSensitivity: invalidSensitivity as unknown as DataSensitivity,
            },
          ],
          allowedDataRegions: ['eu-west-1'],
          dataSensitivity: 'internal',
          minQualityScore: 70,
          remainingBudgetMicroUsd: nonNegativeMicroUsd(10_000n),
        });
      } catch (err: unknown) {
        caughtCandidate = err;
      }
      expect(caughtCandidate).toBeInstanceOf(OpcError);
      expect((caughtCandidate as OpcError).code).toBe('VALIDATION_ERROR');
    }
  });
});
