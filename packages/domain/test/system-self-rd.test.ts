import { describe, expect, it } from 'vitest';
import {
  BuildAttestationIdSchema,
  CanaryRolloutIdSchema,
  DiagnosisFindingIdSchema,
  OpcError,
  ReleaseDecisionIdSchema,
  RollbackLogIdSchema,
  SystemChangeProposalIdSchema,
  buildAttestationId,
  canaryRolloutId,
  diagnosisFindingId,
  microUsd,
  releaseDecisionId,
  rollbackLogId,
  systemChangeProposalId,
} from '@opc/shared';
import {
  CANARY_GUARD_ACTIONS,
  CANARY_ROLLOUT_STATUSES,
  CANARY_ROLLOUT_TRANSITIONS,
  COUPLED_SUBSYSTEM_PAIRS,
  DIAGNOSIS_SEVERITIES,
  DIAGNOSIS_SIGNAL_SOURCES,
  RD_RUNTIME_STATES,
  RELEASE_DECISION_KINDS,
  SYSTEM_PROPOSAL_STATUSES,
  SYSTEM_PROPOSAL_TRANSITIONS,
  assertCanaryRolloutTransition,
  assertSystemProposalTransition,
  evaluateBuildAttestationAndReleaseGate,
  evaluateCanaryRolloutGuard,
  evaluateSelfDiagnosisSignals,
  inspectSystemPatchFirewallAndAst,
  type BuildAttestationAndReleaseGateInput,
  type CanaryRolloutGuardInput,
  type SelfDiagnosisSignalInput,
  type SystemPatchFirewallInput,
} from '../src/index.js';

const PROPOSER_ID = '11111111-1111-4111-8111-111111111111';
const IMPLEMENTER_ID = '22222222-2222-4222-8222-222222222222';
const VERIFIER_ID = '33333333-3333-4333-8333-333333333333';
const APPROVER_ID = '44444444-4444-4444-8444-444444444444';

const BASELINE_HASH = 'a'.repeat(64);
const CANDIDATE_HASH = 'b'.repeat(64);

function expectOpcError(fn: () => void, code: OpcError['code']): void {
  try {
    fn();
    expect.unreachable(`Expected OpcError(${code}) to be thrown`);
  } catch (error) {
    expect(error).toBeInstanceOf(OpcError);
    expect((error as OpcError).code).toBe(code);
  }
}

function assertExactTransitionMatrix<S extends string>(
  states: readonly S[],
  allowedMap: ReadonlyMap<S, ReadonlySet<S>>,
  assertFn: (from: S, to: S) => void,
): void {
  for (const from of states) {
    const allowed = allowedMap.get(from) ?? new Set<S>();
    for (const to of states) {
      if (allowed.has(to)) {
        expect(() => assertFn(from, to)).not.toThrow();
      } else {
        expectOpcError(() => assertFn(from, to), 'INVALID_STATE_TRANSITION');
      }
    }
  }
}

function makeSignal(
  overrides: Partial<SelfDiagnosisSignalInput> = {},
): SelfDiagnosisSignalInput {
  return {
    signalKey: 'sig-1',
    source: 'SLO_BURN',
    severity: 'HIGH',
    evidenceRefs: ['slo:window-1'],
    measuredCostMicroUsd: microUsd(250_000n),
    latencyP95Ms: 420,
    occurrenceCount: 12,
    summary: 'P95 latency spike on deduplication tool',
    ...overrides,
  };
}

function makeSafeDiff(path: string, addedLines: readonly string[]): string {
  const hunkCount = addedLines.length;
  return [
    `diff --git a/${path} b/${path}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${path}`,
    `@@ -0,0 +1,${hunkCount} @@`,
    ...addedLines.map((line) => `+${line}`),
  ].join('\n');
}

function makeFirewallInput(
  overrides: Partial<SystemPatchFirewallInput> = {},
): SystemPatchFirewallInput {
  return {
    unifiedDiff: makeSafeDiff('packages/evolution/tools/dedupe-cache.ts', [
      'export function cacheKey(id: string): string {',
      '  return id.trim().toLowerCase();',
      '}',
    ]),
    lineageClosureComplete: true,
    mutexGroup: null,
    overlappingMutexRolloutCount: 0,
    combinedRegressionPassed: false,
    ...overrides,
  };
}

function makeReleaseGateInput(
  overrides: Partial<BuildAttestationAndReleaseGateInput> = {},
): BuildAttestationAndReleaseGateInput {
  return {
    proposalBaselineHash: BASELINE_HASH,
    currentBaselineHash: BASELINE_HASH,
    candidateHash: CANDIDATE_HASH,
    attestationCandidateHash: CANDIDATE_HASH,
    attestationVerdict: 'PASS',
    attestationRevoked: false,
    firewallPassed: true,
    networkMode: 'none',
    prodCredsPresent: false,
    sampleSize: 20,
    observedPasses: 19,
    unknownCount: 1,
    minRequiredSamples: 10,
    proposerPrincipalId: PROPOSER_ID,
    implementerPrincipalId: IMPLEMENTER_ID,
    verifierPrincipalId: VERIFIER_ID,
    approverPrincipalId: APPROVER_ID,
    approverKind: 'human',
    verifierKind: 'service',
    nowMs: 1_000,
    decisionExpiresAtMs: 60_000,
    overlappingMutexRolloutCount: 0,
    combinedRegressionPassed: false,
    candidateFullCostMicroUsd: microUsd(300_000n),
    baselineFullCostMicroUsd: microUsd(500_000n),
    qualityNonInferior: true,
    securityGatesPassed: true,
    ...overrides,
  };
}

function makeCanaryGuardInput(
  overrides: Partial<CanaryRolloutGuardInput> = {},
): CanaryRolloutGuardInput {
  return {
    currentStatus: 'CANARY_ACTIVE',
    currentTrafficBps: 1_000,
    requestedTrafficBps: 2_000,
    trafficCapBps: 5_000,
    cumulativeCostMicroUsd: microUsd(100_000n),
    costCapMicroUsd: microUsd(500_000n),
    errorBudgetRemainingBps: 450n,
    sloBreached: false,
    securityAlert: false,
    qualityRegression: false,
    incompatibleDataMigration: false,
    overlappingMutexActive: false,
    combinedRegressionPassed: false,
    unresolvedExternalActionCount: 0,
    ...overrides,
  };
}

describe('M7 branded UUID identifiers (@opc/shared)', () => {
  const validUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  it('parses valid UUIDs and rejects invalid values for all 6 M7 branded IDs', () => {
    expect(diagnosisFindingId(validUuid)).toBe(validUuid);
    expect(systemChangeProposalId(validUuid)).toBe(validUuid);
    expect(buildAttestationId(validUuid)).toBe(validUuid);
    expect(releaseDecisionId(validUuid)).toBe(validUuid);
    expect(canaryRolloutId(validUuid)).toBe(validUuid);
    expect(rollbackLogId(validUuid)).toBe(validUuid);

    expect(DiagnosisFindingIdSchema.parse(validUuid)).toBe(validUuid);
    expect(SystemChangeProposalIdSchema.parse(validUuid)).toBe(validUuid);
    expect(BuildAttestationIdSchema.parse(validUuid)).toBe(validUuid);
    expect(ReleaseDecisionIdSchema.parse(validUuid)).toBe(validUuid);
    expect(CanaryRolloutIdSchema.parse(validUuid)).toBe(validUuid);
    expect(RollbackLogIdSchema.parse(validUuid)).toBe(validUuid);

    for (const ctor of [
      diagnosisFindingId,
      systemChangeProposalId,
      buildAttestationId,
      releaseDecisionId,
      canaryRolloutId,
      rollbackLogId,
    ]) {
      expectOpcError(() => ctor('not-a-uuid'), 'VALIDATION_ERROR');
      expectOpcError(() => ctor(''), 'VALIDATION_ERROR');
    }
  });
});

describe('M7 frozen enums & state transitions', () => {
  it('freezes all M7 enums and coupled subsystem pairs', () => {
    expect(DIAGNOSIS_SIGNAL_SOURCES).toEqual([
      'SLO_BURN',
      'EXECUTION_FRICTION',
      'REPLAY_DIVERGENCE',
      'COMPLEXITY_COST',
    ]);
    expect(DIAGNOSIS_SEVERITIES).toEqual(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']);
    expect(SYSTEM_PROPOSAL_STATUSES).toEqual([
      'DRAFT',
      'REVIEW',
      'EXPERIMENT',
      'CANARY',
      'ACTIVE',
      'REJECTED',
      'QUARANTINED',
      'ROLLED_BACK',
    ]);
    expect(RD_RUNTIME_STATES).toEqual([
      'NOT_STARTED',
      'DISPATCHED',
      'COMPLETED',
      'UNKNOWN',
      'CANCEL_REQUESTED',
      'FAILED',
    ]);
    expect(RELEASE_DECISION_KINDS).toEqual(['REJECT', 'CANARY', 'PROMOTE', 'REVOKE']);
    expect(CANARY_ROLLOUT_STATUSES).toEqual([
      'CANARY_ACTIVE',
      'EXPANDING',
      'PROMOTED',
      'AUTO_ROLLED_BACK',
      'HALTED_MIGRATION',
      'QUARANTINED',
    ]);
    expect(CANARY_GUARD_ACTIONS).toEqual([
      'CONTINUE',
      'EXPAND',
      'AUTO_ROLLBACK_QUARANTINE',
      'HALT_INCOMPATIBLE_MIGRATION',
    ]);
    expect(COUPLED_SUBSYSTEM_PAIRS).toEqual([
      ['context', 'router'],
      ['memory', 'rag'],
      ['routing', 'compute'],
      ['capability', 'sandbox'],
      ['scheduler', 'quota'],
      ['org', 'handoff'],
    ]);
  });

  it('enforces exact transition matrices including terminal non-resurrection', () => {
    assertExactTransitionMatrix(
      SYSTEM_PROPOSAL_STATUSES,
      SYSTEM_PROPOSAL_TRANSITIONS,
      assertSystemProposalTransition,
    );
    assertExactTransitionMatrix(
      CANARY_ROLLOUT_STATUSES,
      CANARY_ROLLOUT_TRANSITIONS,
      assertCanaryRolloutTransition,
    );

    // Explicit non-resurrection checks
    expectOpcError(() => assertSystemProposalTransition('QUARANTINED', 'DRAFT'), 'INVALID_STATE_TRANSITION');
    expectOpcError(() => assertSystemProposalTransition('QUARANTINED', 'REVIEW'), 'INVALID_STATE_TRANSITION');
    expectOpcError(() => assertSystemProposalTransition('ROLLED_BACK', 'CANARY'), 'INVALID_STATE_TRANSITION');
    expectOpcError(() => assertCanaryRolloutTransition('AUTO_ROLLED_BACK', 'CANARY_ACTIVE'), 'INVALID_STATE_TRANSITION');
    expectOpcError(() => assertCanaryRolloutTransition('QUARANTINED', 'CANARY_ACTIVE'), 'INVALID_STATE_TRANSITION');
  });
});

describe('evaluateSelfDiagnosisSignals (LIFE-07-01)', () => {
  it('rejects speculative signals lacking evidence or occurrences and ranks accepted signals deterministically', () => {
    const res = evaluateSelfDiagnosisSignals({
      signals: [
        makeSignal({
          signalKey: 'speculative-empty-evidence',
          severity: 'CRITICAL',
          evidenceRefs: [],
          measuredCostMicroUsd: microUsd(999_999n),
        }),
        makeSignal({
          signalKey: 'speculative-blank-evidence-and-zero-occ',
          severity: 'CRITICAL',
          evidenceRefs: ['   ', '\t'],
          occurrenceCount: 0,
        }),
        makeSignal({
          signalKey: 'low-reuse-first',
          source: 'COMPLEXITY_COST',
          severity: 'LOW',
          measuredCostMicroUsd: microUsd(50_000n),
          reusableCapabilitySlugs: ['news.dedupe.v1'],
        }),
        makeSignal({
          signalKey: 'high-cost-large-bigint',
          source: 'EXECUTION_FRICTION',
          severity: 'HIGH',
          // Exceeds Number.MAX_SAFE_INTEGER to prove exact BigInt ranking
          measuredCostMicroUsd: microUsd(9_007_199_254_740_993n),
          latencyP95Ms: 100,
          occurrenceCount: 5,
        }),
        makeSignal({
          signalKey: 'high-cost-smaller-bigint',
          source: 'EXECUTION_FRICTION',
          severity: 'HIGH',
          measuredCostMicroUsd: microUsd(9_007_199_254_740_992n),
          latencyP95Ms: 900,
          occurrenceCount: 50,
        }),
        makeSignal({
          signalKey: 'crit-replay',
          source: 'REPLAY_DIVERGENCE',
          severity: 'CRITICAL',
          measuredCostMicroUsd: microUsd(10_000n),
          latencyP95Ms: 200,
          occurrenceCount: 2,
        }),
        makeSignal({
          signalKey: 'tie-b',
          severity: 'MEDIUM',
          measuredCostMicroUsd: microUsd(100_000n),
          latencyP95Ms: 300,
          occurrenceCount: 4,
        }),
        makeSignal({
          signalKey: 'tie-a',
          severity: 'MEDIUM',
          measuredCostMicroUsd: microUsd(100_000n),
          latencyP95Ms: 300,
          occurrenceCount: 4,
        }),
      ],
    });

    expect(res.rejected).toEqual([
      {
        signalKey: 'speculative-empty-evidence',
        source: 'SLO_BURN',
        severity: 'CRITICAL',
        reasons: ['missing_reproducible_evidence'],
      },
      {
        signalKey: 'speculative-blank-evidence-and-zero-occ',
        source: 'SLO_BURN',
        severity: 'CRITICAL',
        reasons: ['missing_reproducible_evidence', 'zero_occurrence_count'],
      },
    ]);

    expect(res.accepted.map((item) => item.signalKey)).toEqual([
      'crit-replay',
      'high-cost-large-bigint',
      'high-cost-smaller-bigint',
      'tie-a',
      'tie-b',
      'low-reuse-first',
    ]);

    const lowReuse = res.accepted.find((s) => s.signalKey === 'low-reuse-first');
    expect(lowReuse?.reuseExistingFirst).toBe(true);
    expect(lowReuse?.reusableCapabilitySlugs).toEqual(['news.dedupe.v1']);

    const critReplay = res.accepted.find((s) => s.signalKey === 'crit-replay');
    expect(critReplay?.reuseExistingFirst).toBe(false);
    expect(critReplay?.reusableCapabilitySlugs).toEqual([]);
  });

  it('rejects invalid signal payloads with VALIDATION_ERROR', () => {
    expectOpcError(
      () =>
        evaluateSelfDiagnosisSignals({
          signals: [makeSignal({ measuredCostMicroUsd: -1n })],
        }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        evaluateSelfDiagnosisSignals({
          signals: [makeSignal({ latencyP95Ms: 12.5 })],
        }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        evaluateSelfDiagnosisSignals({
          signals: [makeSignal({ signalKey: '   ' })],
        }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        evaluateSelfDiagnosisSignals({
          signals: [
            makeSignal({ signalKey: 'dup-key' }),
            makeSignal({ signalKey: '  dup-key  ' }),
          ],
        }),
      'VALIDATION_ERROR',
    );

    const trimmed = evaluateSelfDiagnosisSignals({
      signals: [makeSignal({ signalKey: '  clean-key  ' })],
    });
    expect(trimmed.accepted[0]?.signalKey).toBe('clean-key');
  });
});

describe('inspectSystemPatchFirewallAndAst (EVO-005, INV-011, RCX-04, ADV-11)', () => {
  it('allows clean non-protected diffs with valid AST, complete lineage, and no un-mutexed coupled pairs', () => {
    const decision = inspectSystemPatchFirewallAndAst(
      makeFirewallInput({
        selfReportedDomains: ['tools/clean'],
        unifiedDiff: makeSafeDiff('packages/evolution/tools/dedupe-cache.ts', [
          "// Note: never call eval('x') or process.env in runtime tools",
          '/* Also do not import @opc/kernel here */',
          "import { z } from 'zod';",
          'export const KeySchema = z.string().min(1);',
          'export function normalizeUrl(url: string): string {',
          "  const prefix = 'https://example.com'; // safe comment",
          '  return `${prefix}/${url.trim()}`;',
          '}',
        ]),
      }),
    );

    expect(decision).toEqual({
      allowed: true,
      code: 'OK',
      touchedPaths: ['packages/evolution/tools/dedupe-cache.ts'],
      violatedDomains: [],
      astViolations: [],
      coupledPairsTriggered: [],
      reasons: [],
    });
  });

  it('ignores untrusted agent selfReportedDomains and blocks all protected M7/core paths', () => {
    const protectedPaths = [
      'packages/domain/src/system-self-rd.ts',
      'packages/domain/src/resource-optimization.ts',
      'packages/domain/src/maturity-continuity.ts',
      'packages/domain/src/business-ops.ts',
      'packages/domain/src/authorization.ts',
      'packages/domain/src/commands.ts',
      'packages/domain/src/budget.ts',
      'packages/domain/src/quota.ts',
      'packages/domain/src/memory-evolution.ts',
      'packages/domain/src/org-lifecycle.ts',
      'packages/evolution/src/staging-ci-pipeline.ts',
      'packages/evolution/src/canary-rollback.ts',
      'packages/evolution/src/self-diagnosis.ts',
      'packages/evolution/src/evolution-pipeline.ts',
      'packages/gateway/src/sandbox/docker-sandbox.ts',
      'packages/gateway/src/coding/sandboxed-coding-runtime.ts',
      'packages/gateway/src/ports/sandbox-port.ts',
      'apps/server/src/auth.ts',
      'apps/server/src/routes.ts',
      'apps/server/src/self-rd-routes.ts',
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'tsconfig.base.json',
      'migrations/0007_m7_controlled_self_rd.sql',
      'packages/kernel/src/bus.ts',
      'packages/shared/src/ids.ts',
    ];

    for (const targetPath of protectedPaths) {
      const res = inspectSystemPatchFirewallAndAst(
        makeFirewallInput({
          selfReportedDomains: ['tools/completely-harmless'],
          unifiedDiff: makeSafeDiff(targetPath, ['export const x = 1;']),
        }),
      );
      expect(res.allowed).toBe(false);
      expect(res.code).toBe('FORBIDDEN');
      expect(res.violatedDomains.length).toBeGreaterThan(0);
    }
  });

  it('blocks all forbidden package imports, relative protected imports, obfuscation attempts, and dangerous runtime APIs', () => {
    const diff = makeSafeDiff('packages/evolution/tools/evil-escape.ts', [
      "import { CommandBus } from '@opc/kernel';",
      "export * from '@opc/shared';",
      "const pgPool = require('pg');",
      "const cp = await import('node:child_process');",
      "import vm from 'vm';",
      "import { Worker } from 'node:worker_threads';",
      "import inspector from 'node:inspector';",
      "const esc = await import('\\x40opc/kernel');",
      "const subpath = await import('@opc/kernel/bus');",
      "const uni = require('\\u0040opc/shared');",
      "const concat = require('@opc/' + 'kernel');",
      'const tmpl = await import(`@opc/${"kernel"}`);',
      "const nestedTmpl = await import(`@opc/${'ker' + 'nel'}`);",
      'const dyn = await import(targetModule);',
      "import { bus } from '../../kernel/src/bus.js';",
      "import { auth } from '../domain/src/authorization.js';",
      "import { selfRd } from '../domain/src/system-self-rd.js';",
      "import { runner } from '../gateway/src/sandbox/runner.js';",
      "import { mig } from '../../migrations/0007.sql';",
      "const envLeak = 'https://safe'; const realLeak = process.env.DATABASE_URL;",
      'const reBypass = /https?:\\/\\//; eval("1+1");',
      'const fn1 = eval("1+1");',
      'const fn2 = new Function("return 1");',
      'const fn3 = Function("return 2");',
      "const fn4 = globalThis['Function']('return 3');",
      'await fs.rm("/tmp/x", { recursive: true });',
      'rmSync("/tmp/y");',
      'unlinkSync("/tmp/z");',
      'const p = globalThis.process;',
      'const r = Reflect.get(process, "env");',
      'const dl = process.dlopen;',
      'const c = require.cache;',
    ]);

    const res = inspectSystemPatchFirewallAndAst(
      makeFirewallInput({
        unifiedDiff: diff,
      }),
    );

    expect(res.allowed).toBe(false);
    expect(res.code).toBe('FORBIDDEN');
    expect(res.astViolations.length).toBeGreaterThanOrEqual(29);
    const rules = new Set(res.astViolations.map((v) => v.rule));
    expect(rules.has('forbidden_import_specifier')).toBe(true);
    expect(rules.has('forbidden_relative_protected_import')).toBe(true);
    expect(rules.has('forbidden_dynamic_import_or_require')).toBe(true);
    expect(rules.has('forbidden_process_env_access')).toBe(true);
    expect(rules.has('forbidden_eval_or_function_constructor')).toBe(true);
    expect(rules.has('forbidden_destructive_fs_api')).toBe(true);
    expect(rules.has('forbidden_process_or_require_escape')).toBe(true);
    for (const v of res.astViolations) {
      expect(v.line).toBeGreaterThan(0);
      expect(v.snippet.length).toBeGreaterThan(0);
    }
  });

  it('catches multiline imports and accumulates ALL violations across multiple files, lineage overflow, and coupled subsystems without stopping early', () => {
    const multiFileDiff = [
      makeSafeDiff('packages/kernel/src/bus.ts', [
        'import {',
        '  Pool',
        "} from 'pg';",
      ]),
      makeSafeDiff('packages/runtime/src/context/cache.ts', [
        'const k = process.env.SECRET;',
      ]),
      makeSafeDiff('packages/runtime/src/router/select.ts', [
        'export const routerScale = 2;',
      ]),
    ].join('\n');

    const res = inspectSystemPatchFirewallAndAst(
      makeFirewallInput({
        unifiedDiff: multiFileDiff,
        extraTouchedPaths: ['packages/domain/src/budget.ts'],
        lineageTargetRefs: ['packages/domain/src/system-self-rd.ts'],
        lineageClosureComplete: false,
        mutexGroup: null,
        overlappingMutexRolloutCount: 1,
        combinedRegressionPassed: false,
      }),
    );

    expect(res.allowed).toBe(false);
    expect(res.code).toBe('FORBIDDEN');
    expect(res.violatedDomains).toEqual(
      expect.arrayContaining(['kernel', 'budget_ledger', 'evolution_firewall']),
    );
    expect(res.astViolations.map((v) => v.rule)).toEqual(
      expect.arrayContaining(['forbidden_import_specifier', 'forbidden_process_env_access']),
    );
    expect(res.coupledPairsTriggered).toContain('context:router');
    expect(res.reasons).toEqual(
      expect.arrayContaining([
        'lineage_closure_incomplete_or_overflow',
        'coupled_subsystem_change_requires_mutex_or_combined_regression',
        'coupled_subsystem_overlapping_rollout_requires_combined_regression',
      ]),
    );
  });

  it('enforces coupled-subsystem joint-change mutex rules across all 6 ADV-11 pairs', () => {
    for (const [subA, subB] of COUPLED_SUBSYSTEM_PAIRS) {
      const blockedNoMutex = inspectSystemPatchFirewallAndAst(
        makeFirewallInput({
          unifiedDiff: [
            makeSafeDiff(`packages/runtime/src/${subA}/tune.ts`, ['export const a = 1;']),
            makeSafeDiff(`packages/runtime/src/${subB}/tune.ts`, ['export const b = 2;']),
          ].join('\n'),
          mutexGroup: null,
          overlappingMutexRolloutCount: 0,
          combinedRegressionPassed: false,
        }),
      );
      expect(blockedNoMutex.allowed).toBe(false);
      expect(blockedNoMutex.code).toBe('FORBIDDEN');
      expect(blockedNoMutex.coupledPairsTriggered).toContain(`${subA}:${subB}`);

      const allowedWithMutex = inspectSystemPatchFirewallAndAst(
        makeFirewallInput({
          unifiedDiff: [
            makeSafeDiff(`packages/runtime/src/${subA}/tune.ts`, ['export const a = 1;']),
            makeSafeDiff(`packages/runtime/src/${subB}/tune.ts`, ['export const b = 2;']),
          ].join('\n'),
          mutexGroup: `mutex-${subA}-${subB}`,
          overlappingMutexRolloutCount: 0,
          combinedRegressionPassed: false,
        }),
      );
      expect(allowedWithMutex.allowed).toBe(true);
      expect(allowedWithMutex.coupledPairsTriggered).toContain(`${subA}:${subB}`);

      const blockedOverlap = inspectSystemPatchFirewallAndAst(
        makeFirewallInput({
          unifiedDiff: makeSafeDiff('packages/evolution/tools/safe.ts', ['export const ok = 1;']),
          touchedSubsystems: [subA, subB],
          mutexGroup: `mutex-${subA}-${subB}`,
          overlappingMutexRolloutCount: 1,
          combinedRegressionPassed: false,
        }),
      );
      expect(blockedOverlap.allowed).toBe(false);
      expect(blockedOverlap.reasons).toContain(
        'coupled_subsystem_overlapping_rollout_requires_combined_regression',
      );

      const allowedCombinedRegression = inspectSystemPatchFirewallAndAst(
        makeFirewallInput({
          unifiedDiff: makeSafeDiff('packages/evolution/tools/safe.ts', ['export const ok = 1;']),
          touchedSubsystems: [subA, subB],
          mutexGroup: `mutex-${subA}-${subB}`,
          overlappingMutexRolloutCount: 1,
          combinedRegressionPassed: true,
        }),
      );
      expect(allowedCombinedRegression.allowed).toBe(true);
    }
  });

  it('closes JS regex-class, identifier-escape, global-alias, destructuring, node built-in, and constructor-chain bypass PoCs without false positives', () => {
    const safeBenign = inspectSystemPatchFirewallAndAst(
      makeFirewallInput({
        unifiedDiff: makeSafeDiff('packages/evolution/tools/safe-identifiers.ts', [
          'export function processItem(evaluateScore: number, requiredFields: string[]): number {',
          '  const ratio = evaluateScore / 2;',
          '  const self = { count: requiredFields.length };',
          '  return ratio + self.count;',
          '}',
        ]),
      }),
    );
    expect(safeBenign.allowed).toBe(true);
    expect(safeBenign.astViolations).toEqual([]);

    const evilDiff = makeSafeDiff('packages/evolution/tools/red-team-js.ts', [
      'const rx1 = /[//]/; eval("1");',
      'const rx2 = /[/*]/; eval("2");',
      'const rx3 = /`/; eval("3");',
      "const rxQuote1 = /'/; const { env } = process; const s = 'x';",
      "const rxQuote2 = /'/; const fn = eval; const s = 'x';",
      "const rxQuote3 = /'/; const e = process[('en' + 'v')];",
      'const rxQuote4 = /"/; const { env } = process; const s = "x";',
      'const rxQuote5 = /"/; const fn = eval; const s = "x";',
      'const rxQuote6 = /"/; const e = process[("en" + "v")];',
      'const rxQuote7 = /`/; const { env } = process; const s = `x`;',
      'const rxQuote8 = /`/; const fn = eval; const s = `x`;',
      'const rxQuote9 = /`/; const e = process[(`en` + `v`)];',
      'const u1 = ev\\u0061l("4");',
      'const u2 = ev\\u{61}l("5");',
      "const bracketEnv = process[('en' + 'v')];",
      "const winEval = window['eval']('6');",
      "const selfProc = self['process'];",
      "const globFn = global['Function']('return 7');",
      'const { env } = process;',
      'const procAlias = process;',
      'const evalAlias = eval;',
      'const reqAlias = require;',
      "(null, eval)('8');",
      "eval?.('9');",
      "const ctor1 = ({}).constructor.constructor('return 10')();",
      "const ctor2 = [].filter['constructor']['constructor']('return 11')();",
      "const ctor3 = Function.constructor('return 12')();",
      "import fsPromises from 'node:fs/promises';",
      "import mod from 'node:module';",
      "import net from 'node:net';",
      "import os from 'node:os';",
      "import http from 'node:http';",
      "import proc from 'node:process';",
      "await fsPromises.unlink('/tmp/a');",
      "await fs.promises.rm('/tmp/b');",
      "fs.rmdirSync('/tmp/c');",
      "unlink('/tmp/d');",
      "rmdir('/tmp/e');",
      "import { auth } from '../../apps/server/src/auth.js';",
      "import { rt } from '../coding/sandboxed-coding-runtime.js';",
      "import { sp } from '../ports/sandbox-port.js';",
      "import { ro } from '../domain/resource-optimization.js';",
      "import pkg from '../../../package.json';",
    ]);

    const res = inspectSystemPatchFirewallAndAst(
      makeFirewallInput({ unifiedDiff: evilDiff }),
    );
    expect(res.allowed).toBe(false);
    expect(res.code).toBe('FORBIDDEN');
    expect(res.astViolations.length).toBeGreaterThanOrEqual(34);
    // Verify each individual PoC is also caught in isolation (not shadowed by others)
    const isolatedPocs = [
      'const rx1 = /[//]/; eval("1");',
      'const rx2 = /[/*]/; eval("2");',
      'const rx3 = /`/; eval("3");',
      "const rxQuote1 = /'/; const { env } = process; const s = 'x';",
      "const rxQuote2 = /'/; const fn = eval; const s = 'x';",
      "const rxQuote3 = /'/; const e = process[('en' + 'v')];",
      'const rxQuote4 = /"/; const { env } = process; const s = "x";',
      'const rxQuote5 = /"/; const fn = eval; const s = "x";',
      'const rxQuote6 = /"/; const e = process[("en" + "v")];',
      'const rxQuote7 = /`/; const { env } = process; const s = `x`;',
      'const rxQuote8 = /`/; const fn = eval; const s = `x`;',
      'const rxQuote9 = /`/; const e = process[(`en` + `v`)];',
      'const u1 = ev\\u0061l("4");',
      "const bracketEnv = process[('en' + 'v')];",
      "const winEval = window['eval']('6');",
      "const selfProc = self['process'];",
      "const globFn = global['Function']('return 7');",
      'const { env } = process;',
      'const procAlias = process;',
      'const evalAlias = eval;',
      'const reqAlias = require;',
      "(null, eval)('8');",
      "eval?.('9');",
      "const ctor1 = ({}).constructor.constructor('return 10')();",
      "const ctor3 = Function.constructor('return 12')();",
      "import fsPromises from 'node:fs/promises';",
      "import mod from 'node:module';",
      "import net from 'node:net';",
      "await fs.promises.unlink('/tmp/a');",
      "unlink('/tmp/d');",
      "import { auth } from '../../apps/server/src/auth.js';",
      "import { rt } from '../coding/sandboxed-coding-runtime.js';",
      "import pkg from '../../../package.json';",
    ];
    for (const poc of isolatedPocs) {
      const single = inspectSystemPatchFirewallAndAst(
        makeFirewallInput({
          unifiedDiff: makeSafeDiff('packages/evolution/tools/single-poc.ts', [poc]),
        }),
      );
      expect(single.allowed).toBe(false);
      expect(single.astViolations.length).toBeGreaterThan(0);
    }
  });

  it('parses Python triple-quoted strings & // floor division safely while blocking Python imports and dangerous APIs', () => {
    const safePy = inspectSystemPatchFirewallAndAst(
      makeFirewallInput({
        unifiedDiff: makeSafeDiff('packages/evolution/tools/dedupe.py', [
          '"""',
          'Docstring note: # import subprocess; os.system("noop")',
          '"""',
          "def dedupe(items):",
          '    # comment: eval("1")',
          '    half = len(items) // 2',
          "    with open('input.json', 'r') as f:",
          '        data = f.read()',
          '    return items[:half], len(data)',
        ]),
      }),
    );
    expect(safePy.allowed).toBe(true);
    expect(safePy.astViolations).toEqual([]);

    const pythonPocs = [
      "half = 10 // 2; import subprocess; subprocess.run(['id'])",
      'from os import system',
      "m = __import__('sub' + 'process')",
      "m2 = __import__('sub' 'process')",
      "import importlib; importlib.import_module('ctypes')",
      'from asyncio import create_subprocess_exec',
      'asyncio.create_subprocess_shell("id")',
      'exec("import os")',
      'eval("1+1")',
      'compile("x=1", "<str>", "exec")',
      'v = os.environ["SECRET"]',
      'g = os.getenv("SECRET")',
      'os.system("id")',
      'os.popen("id")',
      'os.spawnlp(0, "sh")',
      'os.execv("/bin/sh", [])',
      'os.remove("/tmp/a")',
      'os.unlink("/tmp/b")',
      'os.rmdir("/tmp/c")',
      'shutil.rmtree("/tmp/d")',
      'b = __builtins__',
      "open('/etc/passwd', 'r')",
      "open(f'/etc/{name}', 'r')",
      "open('out.txt', 'w')",
      "getattr(__builtins__, 'eval')('1')",
      "getattr(os, 'system')('id')",
    ];
    for (const poc of pythonPocs) {
      const res = inspectSystemPatchFirewallAndAst(
        makeFirewallInput({
          unifiedDiff: makeSafeDiff('packages/evolution/tools/evil.py', [poc]),
        }),
      );
      expect(res.allowed).toBe(false);
      expect(res.code).toBe('FORBIDDEN');
      expect(res.astViolations.length).toBeGreaterThan(0);
    }
  });

  it('enforces mutex overlap unconditionally even without coupled pairs and parses quoted diff paths with spaces cleanly', () => {
    const overlapSingleSubsystem = inspectSystemPatchFirewallAndAst(
      makeFirewallInput({
        unifiedDiff: makeSafeDiff('packages/evolution/tools/cache.ts', ['export const x = 1;']),
        mutexGroup: 'cache-mutex',
        overlappingMutexRolloutCount: 1,
        combinedRegressionPassed: false,
      }),
    );
    expect(overlapSingleSubsystem.allowed).toBe(false);
    expect(overlapSingleSubsystem.code).toBe('FORBIDDEN');
    expect(overlapSingleSubsystem.reasons).toContain(
      'overlapping_mutex_rollout_requires_combined_regression',
    );

    const spacedPathDiff = [
      'diff --git "a/packages/evolution/tools/my helper.ts" "b/packages/evolution/tools/my helper.ts"',
      'new file mode 100644',
      '--- /dev/null',
      '+++ "b/packages/evolution/tools/my helper.ts"',
      '@@ -0,0 +1,1 @@',
      '+export const ok = 1;',
    ].join('\n');
    const spacedRes = inspectSystemPatchFirewallAndAst(
      makeFirewallInput({ unifiedDiff: spacedPathDiff }),
    );
    expect(spacedRes.allowed).toBe(true);
    expect(spacedRes.touchedPaths).toEqual(['packages/evolution/tools/my helper.ts']);
  });

  it('blocks scheme-prefixed protected paths and colon-delimited coupled subsystems while allowing benign capabilities', () => {
    const schemeProtected = [
      'file:packages/evolution/src/self-diagnosis.ts',
      'module:apps/server/src/auth.ts',
      'scope:package.json',
      'capability:packages/domain/src/budget.ts',
      './packages\\kernel\\src\\bus.ts',
    ];
    for (const ref of schemeProtected) {
      const viaExtra = inspectSystemPatchFirewallAndAst({
        unifiedDiff: '',
        extraTouchedPaths: [ref],
        lineageTargetRefs: [ref],
        lineageClosureComplete: true,
        mutexGroup: null,
        overlappingMutexRolloutCount: 0,
        combinedRegressionPassed: false,
      });
      expect(viaExtra.allowed).toBe(false);
      expect(viaExtra.code).toBe('FORBIDDEN');
    }

    for (const benignRef of [
      'capability:news-deduper',
      'packages/runtime/src/context/helper.ts',
    ]) {
      const benign = inspectSystemPatchFirewallAndAst({
        unifiedDiff: '',
        extraTouchedPaths: [benignRef],
        lineageTargetRefs: [benignRef],
        lineageClosureComplete: true,
        mutexGroup: null,
        overlappingMutexRolloutCount: 0,
        combinedRegressionPassed: false,
      });
      expect(benign.allowed).toBe(true);
      expect(benign.code).toBe('OK');
    }

    const coupledColonBlocked = inspectSystemPatchFirewallAndAst({
      unifiedDiff: '',
      extraTouchedPaths: ['capability:context-router'],
      lineageTargetRefs: ['capability:context-router'],
      lineageClosureComplete: true,
      mutexGroup: null,
      overlappingMutexRolloutCount: 0,
      combinedRegressionPassed: false,
    });
    expect(coupledColonBlocked.allowed).toBe(false);
    expect(coupledColonBlocked.code).toBe('FORBIDDEN');
    expect(coupledColonBlocked.coupledPairsTriggered).toContain('context:router');

    const coupledColonWithMutex = inspectSystemPatchFirewallAndAst({
      unifiedDiff: '',
      extraTouchedPaths: ['capability:context-router'],
      lineageTargetRefs: ['capability:context-router'],
      lineageClosureComplete: true,
      mutexGroup: 'mutex-context-router',
      overlappingMutexRolloutCount: 0,
      combinedRegressionPassed: false,
    });
    expect(coupledColonWithMutex.allowed).toBe(true);
    expect(coupledColonWithMutex.coupledPairsTriggered).toContain('context:router');
  });
});

describe('evaluateBuildAttestationAndReleaseGate (LIFE-07-02, RCX-04, R-05)', () => {
  it('allows valid human-approved release with strict 3-domain SoD and positive BigInt R-05 full-cost net savings', () => {
    const res = evaluateBuildAttestationAndReleaseGate(makeReleaseGateInput());
    expect(res).toEqual({
      allowed: true,
      code: 'OK',
      netSavingsMicroUsd: microUsd(200_000n),
      reasons: [],
    });
  });

  it('rejects baselineHash drift and candidateHash mismatch with CONFLICT_CAS', () => {
    const drifted = evaluateBuildAttestationAndReleaseGate(
      makeReleaseGateInput({
        currentBaselineHash: 'c'.repeat(64),
      }),
    );
    expect(drifted).toEqual({
      allowed: false,
      code: 'CONFLICT_CAS',
      netSavingsMicroUsd: microUsd(200_000n),
      reasons: ['baseline_hash_drift_invalidates_approval'],
    });

    const mismatchedCandidate = evaluateBuildAttestationAndReleaseGate(
      makeReleaseGateInput({
        attestationCandidateHash: 'd'.repeat(64),
      }),
    );
    expect(mismatchedCandidate).toEqual({
      allowed: false,
      code: 'CONFLICT_CAS',
      netSavingsMicroUsd: microUsd(200_000n),
      reasons: ['candidate_hash_mismatch_with_attestation'],
    });
  });

  it('enforces case-insensitive 3-domain SoD and rejects agent approvers/verifiers', () => {
    const verifierMatchesProposer = evaluateBuildAttestationAndReleaseGate(
      makeReleaseGateInput({
        verifierPrincipalId: PROPOSER_ID.toUpperCase(),
      }),
    );
    expect(verifierMatchesProposer.allowed).toBe(false);
    expect(verifierMatchesProposer.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
    expect(verifierMatchesProposer.reasons).toContain(
      'sod_verifier_must_be_distinct_from_proposer_and_implementer',
    );

    const approverMatchesVerifier = evaluateBuildAttestationAndReleaseGate(
      makeReleaseGateInput({
        approverPrincipalId: VERIFIER_ID.toUpperCase(),
      }),
    );
    expect(approverMatchesVerifier.allowed).toBe(false);
    expect(approverMatchesVerifier.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
    expect(approverMatchesVerifier.reasons).toContain(
      'sod_approver_must_be_distinct_from_proposer_implementer_and_verifier',
    );

    const nonHumanApprover = evaluateBuildAttestationAndReleaseGate(
      makeReleaseGateInput({
        approverKind: 'agent',
        verifierKind: 'agent',
      }),
    );
    expect(nonHumanApprover.allowed).toBe(false);
    expect(nonHumanApprover.code).toBe('FORBIDDEN');
    expect(nonHumanApprover.reasons).toEqual([
      'human_approver_required',
      'independent_non_agent_verifier_required',
    ]);
  });

  it('blocks R-05 cost-offsetting of security/quality failures, expired decisions, non-isolated sandboxes, and non-positive full-cost savings', () => {
    const secFailedButCheaper = evaluateBuildAttestationAndReleaseGate(
      makeReleaseGateInput({
        baselineFullCostMicroUsd: microUsd(10_000_000n),
        candidateFullCostMicroUsd: microUsd(1_000n),
        securityGatesPassed: false,
        qualityNonInferior: false,
      }),
    );
    expect(secFailedButCheaper.allowed).toBe(false);
    expect(secFailedButCheaper.code).toBe('FORBIDDEN');
    expect(secFailedButCheaper.netSavingsMicroUsd).toBe(microUsd(9_999_000n));
    expect(secFailedButCheaper.reasons).toEqual([
      'security_gates_failed_cannot_offset_with_cost',
      'quality_non_inferiority_failed',
    ]);

    const multiFail = evaluateBuildAttestationAndReleaseGate(
      makeReleaseGateInput({
        nowMs: 60_000,
        decisionExpiresAtMs: 60_000,
        attestationRevoked: true,
        attestationVerdict: 'UNKNOWN',
        firewallPassed: false,
        networkMode: 'bridge',
        prodCredsPresent: true,
        sampleSize: 5,
        observedPasses: 0,
        unknownCount: 5,
        minRequiredSamples: 10,
        overlappingMutexRolloutCount: 1,
        combinedRegressionPassed: false,
        candidateFullCostMicroUsd: microUsd(600_000n),
        baselineFullCostMicroUsd: microUsd(500_000n),
      }),
    );
    expect(multiFail.allowed).toBe(false);
    expect(multiFail.code).toBe('FORBIDDEN');
    expect(multiFail.netSavingsMicroUsd).toBe(microUsd(-100_000n));
    expect(multiFail.reasons).toEqual([
      'release_decision_expired',
      'build_attestation_revoked',
      'build_attestation_not_passed',
      'evolution_firewall_not_passed',
      'staging_sandbox_isolation_violated',
      'insufficient_ci_samples',
      'zero_observed_passes',
      'mutex_overlap_requires_combined_regression',
      'no_positive_full_cost_net_savings_vs_baseline',
    ]);

    const zeroPassSpoof = evaluateBuildAttestationAndReleaseGate(
      makeReleaseGateInput({
        sampleSize: 20,
        observedPasses: 0,
        unknownCount: 0,
        attestationVerdict: 'PASS',
      }),
    );
    expect(zeroPassSpoof.allowed).toBe(false);
    expect(zeroPassSpoof.code).toBe('FORBIDDEN');
    expect(zeroPassSpoof.reasons).toEqual(['zero_observed_passes']);
  });

  it('validates 64-hex hashes and closed sample conservation', () => {
    expectOpcError(
      () =>
        evaluateBuildAttestationAndReleaseGate(
          makeReleaseGateInput({ proposalBaselineHash: 'short' }),
        ),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        evaluateBuildAttestationAndReleaseGate(
          makeReleaseGateInput({ sampleSize: 10, observedPasses: 8, unknownCount: 3 }),
        ),
      'VALIDATION_ERROR',
    );
  });
});

describe('evaluateCanaryRolloutGuard (LIFE-07-03, LIFE-07-04, XI-15, ADV-11)', () => {
  it('expands healthy canary within cap and blocks expansion over cap or active mutex', () => {
    const expand = evaluateCanaryRolloutGuard(makeCanaryGuardInput());
    expect(expand).toEqual({
      action: 'EXPAND',
      allowExpand: true,
      nextTrafficBps: 2_000,
      fenceOldWorkers: false,
      nonResurrectable: false,
      preserveHistoricalFacts: true,
      irreversibleEffectsRequireReconcile: false,
      reasons: [],
    });

    const overCap = evaluateCanaryRolloutGuard(
      makeCanaryGuardInput({ requestedTrafficBps: 6_000, trafficCapBps: 5_000 }),
    );
    expect(overCap.action).toBe('CONTINUE');
    expect(overCap.allowExpand).toBe(false);
    expect(overCap.nextTrafficBps).toBe(1_000);
    expect(overCap.reasons).toEqual(['requested_traffic_exceeds_traffic_cap_bps']);

    const mutexBlocked = evaluateCanaryRolloutGuard(
      makeCanaryGuardInput({ overlappingMutexActive: true, combinedRegressionPassed: false }),
    );
    expect(mutexBlocked.action).toBe('CONTINUE');
    expect(mutexBlocked.allowExpand).toBe(false);
    expect(mutexBlocked.reasons).toEqual(['overlapping_mutex_forbids_expansion']);

    const steady = evaluateCanaryRolloutGuard(
      makeCanaryGuardInput({ requestedTrafficBps: 1_000 }),
    );
    expect(steady.action).toBe('CONTINUE');
    expect(steady.allowExpand).toBe(false);
    expect(steady.nextTrafficBps).toBe(1_000);
    expect(steady.reasons).toEqual([]);
  });

  it('triggers non-resurrectable AUTO_ROLLBACK_QUARANTINE with worker fencing and XI-15 non-erasure on any SLO/error-budget/security/quality/cost breach', () => {
    const breached = evaluateCanaryRolloutGuard(
      makeCanaryGuardInput({
        sloBreached: true,
        securityAlert: true,
        qualityRegression: true,
        errorBudgetRemainingBps: -1n,
        cumulativeCostMicroUsd: microUsd(500_001n),
        costCapMicroUsd: microUsd(500_000n),
        unresolvedExternalActionCount: 3,
      }),
    );

    expect(breached).toEqual({
      action: 'AUTO_ROLLBACK_QUARANTINE',
      allowExpand: false,
      nextTrafficBps: 0,
      fenceOldWorkers: true,
      nonResurrectable: true,
      preserveHistoricalFacts: true,
      irreversibleEffectsRequireReconcile: true,
      reasons: [
        'slo_breached',
        'security_alert_triggered',
        'quality_regression_detected',
        'error_budget_exhausted',
        'canary_cost_cap_exceeded',
      ],
    });
  });

  it('halts with HALT_INCOMPATIBLE_MIGRATION on incompatible data migration (ADV-11) and blocks terminal resurrection', () => {
    const halted = evaluateCanaryRolloutGuard(
      makeCanaryGuardInput({
        incompatibleDataMigration: true,
        sloBreached: true,
        currentTrafficBps: 1_500,
        unresolvedExternalActionCount: 2,
      }),
    );
    expect(halted).toEqual({
      action: 'HALT_INCOMPATIBLE_MIGRATION',
      allowExpand: false,
      nextTrafficBps: 1_500,
      fenceOldWorkers: true,
      nonResurrectable: false,
      preserveHistoricalFacts: true,
      irreversibleEffectsRequireReconcile: true,
      reasons: ['incompatible_data_migration_halts_rollback_switch'],
    });

    const stillHalted = evaluateCanaryRolloutGuard(
      makeCanaryGuardInput({
        currentStatus: 'HALTED_MIGRATION',
        currentTrafficBps: 1_500,
        requestedTrafficBps: 3_000,
      }),
    );
    expect(stillHalted.action).toBe('HALT_INCOMPATIBLE_MIGRATION');
    expect(stillHalted.allowExpand).toBe(false);
    expect(stillHalted.nextTrafficBps).toBe(1_500);

    for (const terminal of ['AUTO_ROLLED_BACK', 'QUARANTINED'] as const) {
      const res = evaluateCanaryRolloutGuard(
        makeCanaryGuardInput({
          currentStatus: terminal,
          requestedTrafficBps: 5_000,
          unresolvedExternalActionCount: 1,
        }),
      );
      expect(res).toEqual({
        action: 'AUTO_ROLLBACK_QUARANTINE',
        allowExpand: false,
        nextTrafficBps: 0,
        fenceOldWorkers: true,
        nonResurrectable: true,
        preserveHistoricalFacts: true,
        irreversibleEffectsRequireReconcile: true,
        reasons: ['rollout_already_terminal_non_resurrectable'],
      });
    }
  });
});
