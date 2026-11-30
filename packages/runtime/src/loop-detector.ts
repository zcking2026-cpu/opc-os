import { OpcError, canonicalizeJson } from '@opc/shared';

/**
 * Deterministic runaway loop pattern identifiers detected by `LoopDetector`.
 */
export type LoopReason = 'IDENTICAL_CONSECUTIVE_LOOP' | 'OSCILLATING_2_CYCLE_LOOP';

/**
 * Result returned by `LoopDetector.record`.
 */
export interface LoopDetectionResult {
  readonly looped: boolean;
  readonly reason?: LoopReason;
  readonly signature?: string;
  readonly repeatCount?: number;
  readonly cycleSignatures?: readonly [string, string];
}

/**
 * Configuration options for `LoopDetector`.
 */
export interface LoopDetectorOptions {
  readonly maxIdenticalConsecutive?: number;
  readonly minAlternatingCycles?: number;
  readonly maxHistoryLength?: number;
}

/**
 * Pure JSON-serializable state snapshot persisted in Kernel checkpoints across crash/resume.
 */
export interface LoopDetectorState {
  readonly maxIdenticalConsecutive: number;
  readonly minAlternatingCycles: number;
  readonly maxHistoryLength: number;
  readonly history: readonly string[];
}

function assertMinInteger(value: number, min: number, fieldName: string): number {
  if (!Number.isInteger(value) || value < min || !Number.isSafeInteger(value)) {
    throw new OpcError('VALIDATION_ERROR', `${fieldName} must be an integer >= ${min}`, {
      fieldName,
      value,
    });
  }
  return value;
}

/**
 * Builds a deterministic RFC 8785 canonical signature string for a tool or action invocation.
 */
export function buildCanonicalActionSignature(input: {
  readonly kind: string;
  readonly tool?: string | null;
  readonly args?: unknown;
}): string {
  return canonicalizeJson({
    kind: input.kind,
    tool: input.tool ?? null,
    args: input.args ?? null,
  });
}

/**
 * Pure, checkpoint-serializable runaway loop detector halting consecutive identical repeats
 * and `A -> B -> A -> B` 2-cycle oscillations deterministically.
 */
export class LoopDetector {
  #maxIdenticalConsecutive: number;
  #minAlternatingCycles: number;
  #maxHistoryLength: number;
  #history: string[];

  constructor(options: LoopDetectorOptions = {}) {
    this.#maxIdenticalConsecutive = assertMinInteger(
      options.maxIdenticalConsecutive ?? 3,
      2,
      'maxIdenticalConsecutive',
    );
    this.#minAlternatingCycles = assertMinInteger(
      options.minAlternatingCycles ?? 2,
      2,
      'minAlternatingCycles',
    );
    const minWindow = Math.max(this.#maxIdenticalConsecutive, this.#minAlternatingCycles * 2);
    this.#maxHistoryLength = assertMinInteger(
      options.maxHistoryLength ?? Math.max(minWindow, 64),
      minWindow,
      'maxHistoryLength',
    );
    this.#history = [];
  }

  /**
   * Restores a `LoopDetector` instance from a serialized checkpoint state snapshot.
   */
  static restoreState(state: LoopDetectorState): LoopDetector {
    const detector = new LoopDetector({
      maxIdenticalConsecutive: state.maxIdenticalConsecutive,
      minAlternatingCycles: state.minAlternatingCycles,
      maxHistoryLength: state.maxHistoryLength,
    });
    detector.restoreState(state);
    return detector;
  }

  /**
   * Records a canonical action signature and checks whether consecutive-repeat or 2-cycle thresholds tripped.
   */
  record(actionSignature: string): LoopDetectionResult {
    if (typeof actionSignature !== 'string' || actionSignature.length === 0) {
      throw new OpcError('VALIDATION_ERROR', 'actionSignature must be a non-empty string');
    }

    this.#history.push(actionSignature);
    if (this.#history.length > this.#maxHistoryLength) {
      this.#history.splice(0, this.#history.length - this.#maxHistoryLength);
    }

    const len = this.#history.length;

    // 1. Consecutive identical repeat check (>= maxIdenticalConsecutive).
    if (len >= this.#maxIdenticalConsecutive) {
      const start = len - this.#maxIdenticalConsecutive;
      let allIdentical = true;
      for (let i = start; i < len; i++) {
        if (this.#history[i] !== actionSignature) {
          allIdentical = false;
          break;
        }
      }
      if (allIdentical) {
        return {
          looped: true,
          reason: 'IDENTICAL_CONSECUTIVE_LOOP',
          signature: actionSignature,
          repeatCount: this.#maxIdenticalConsecutive,
        };
      }
    }

    // 2. 2-cycle oscillation check (A -> B -> A -> B ... for >= minAlternatingCycles cycles, A !== B).
    const cycleSpan = this.#minAlternatingCycles * 2;
    if (len >= cycleSpan) {
      const start = len - cycleSpan;
      const first = this.#history[start]!;
      const second = this.#history[start + 1]!;
      if (first !== second) {
        let isOscillating = true;
        for (let offset = 0; offset < cycleSpan; offset++) {
          const expected = offset % 2 === 0 ? first : second;
          if (this.#history[start + offset] !== expected) {
            isOscillating = false;
            break;
          }
        }
        if (isOscillating) {
          return {
            looped: true,
            reason: 'OSCILLATING_2_CYCLE_LOOP',
            signature: actionSignature,
            repeatCount: this.#minAlternatingCycles,
            cycleSignatures: [first, second],
          };
        }
      }
    }

    return { looped: false };
  }

  /**
   * Exports pure JSON-serializable state for checkpoint persistence.
   */
  exportState(): LoopDetectorState {
    return {
      maxIdenticalConsecutive: this.#maxIdenticalConsecutive,
      minAlternatingCycles: this.#minAlternatingCycles,
      maxHistoryLength: this.#maxHistoryLength,
      history: [...this.#history],
    };
  }

  /**
   * Restores detector configuration and history in-place from a serialized snapshot.
   */
  restoreState(state: LoopDetectorState): void {
    const maxIdentical = assertMinInteger(
      state.maxIdenticalConsecutive,
      2,
      'state.maxIdenticalConsecutive',
    );
    const minAlternating = assertMinInteger(
      state.minAlternatingCycles,
      2,
      'state.minAlternatingCycles',
    );
    const minWindow = Math.max(maxIdentical, minAlternating * 2);
    const maxHistory = assertMinInteger(state.maxHistoryLength, minWindow, 'state.maxHistoryLength');

    if (!Array.isArray(state.history) || state.history.some((item) => typeof item !== 'string')) {
      throw new OpcError('VALIDATION_ERROR', 'LoopDetector state.history must be an array of strings');
    }

    this.#maxIdenticalConsecutive = maxIdentical;
    this.#minAlternatingCycles = minAlternating;
    this.#maxHistoryLength = maxHistory;
    this.#history = state.history.slice(-maxHistory);
  }

  getHistory(): readonly string[] {
    return [...this.#history];
  }

  reset(): void {
    this.#history = [];
  }
}
