import {
  OpcError,
  microUsd,
  nonNegativeMicroUsd,
  type MicroUsd,
  type OpcErrorCode,
} from '@opc/shared';
import { ACTOR_KINDS, type ActorKind } from './commands.js';
import {
  EVALUATION_VERDICTS,
  analyzePatchEvolutionImpact,
  type EvaluationVerdict,
} from './memory-evolution.js';
import { PROTECTED_EVOLUTION_DOMAINS, type ProtectedEvolutionDomain } from './org-lifecycle.js';
import { assertTransition, buildTransitionMap, type TransitionMap } from './state-machines.js';

export const DIAGNOSIS_SIGNAL_SOURCES = Object.freeze([
  'SLO_BURN',
  'EXECUTION_FRICTION',
  'REPLAY_DIVERGENCE',
  'COMPLEXITY_COST',
] as const);

export type DiagnosisSignalSource = (typeof DIAGNOSIS_SIGNAL_SOURCES)[number];

export const DIAGNOSIS_SEVERITIES = Object.freeze([
  'CRITICAL',
  'HIGH',
  'MEDIUM',
  'LOW',
] as const);

export type DiagnosisSeverity = (typeof DIAGNOSIS_SEVERITIES)[number];

export const DIAGNOSIS_SEVERITY_RANK: Readonly<Record<DiagnosisSeverity, number>> = Object.freeze({
  CRITICAL: 4,
  HIGH: 3,
  MEDIUM: 2,
  LOW: 1,
});

export const SYSTEM_PROPOSAL_STATUSES = Object.freeze([
  'DRAFT',
  'REVIEW',
  'EXPERIMENT',
  'CANARY',
  'ACTIVE',
  'REJECTED',
  'QUARANTINED',
  'ROLLED_BACK',
] as const);

export type SystemProposalStatus = (typeof SYSTEM_PROPOSAL_STATUSES)[number];

/**
 * Authoritative M7 `SystemChangeProposal` transitions.
 * `REJECTED`, `QUARANTINED`, and `ROLLED_BACK` are strictly terminal and non-resurrectable.
 */
export const SYSTEM_PROPOSAL_TRANSITIONS: TransitionMap<SystemProposalStatus> =
  buildTransitionMap<SystemProposalStatus>({
    DRAFT: ['REVIEW', 'REJECTED', 'QUARANTINED'],
    REVIEW: ['EXPERIMENT', 'REJECTED', 'QUARANTINED'],
    EXPERIMENT: ['CANARY', 'REJECTED', 'QUARANTINED'],
    CANARY: ['ACTIVE', 'QUARANTINED', 'ROLLED_BACK'],
    ACTIVE: ['QUARANTINED', 'ROLLED_BACK'],
    REJECTED: [],
    QUARANTINED: [],
    ROLLED_BACK: [],
  });

/**
 * Validates a `SystemProposalStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertSystemProposalTransition(
  from: SystemProposalStatus,
  to: SystemProposalStatus,
): void {
  assertTransition('SystemProposalStatus', SYSTEM_PROPOSAL_TRANSITIONS, from, to);
}

export const RD_RUNTIME_STATES = Object.freeze([
  'NOT_STARTED',
  'DISPATCHED',
  'COMPLETED',
  'UNKNOWN',
  'CANCEL_REQUESTED',
  'FAILED',
] as const);

export type RdRuntimeState = (typeof RD_RUNTIME_STATES)[number];

export const RELEASE_DECISION_KINDS = Object.freeze([
  'REJECT',
  'CANARY',
  'PROMOTE',
  'REVOKE',
] as const);

export type ReleaseDecisionKind = (typeof RELEASE_DECISION_KINDS)[number];

export const CANARY_ROLLOUT_STATUSES = Object.freeze([
  'CANARY_ACTIVE',
  'EXPANDING',
  'PROMOTED',
  'AUTO_ROLLED_BACK',
  'HALTED_MIGRATION',
  'QUARANTINED',
] as const);

export type CanaryRolloutStatus = (typeof CANARY_ROLLOUT_STATUSES)[number];

/**
 * Authoritative M7 `CanaryRolloutStatus` transitions.
 * `AUTO_ROLLED_BACK` and `QUARANTINED` are strictly terminal and non-resurrectable.
 */
export const CANARY_ROLLOUT_TRANSITIONS: TransitionMap<CanaryRolloutStatus> =
  buildTransitionMap<CanaryRolloutStatus>({
    CANARY_ACTIVE: [
      'EXPANDING',
      'PROMOTED',
      'AUTO_ROLLED_BACK',
      'HALTED_MIGRATION',
      'QUARANTINED',
    ],
    EXPANDING: [
      'CANARY_ACTIVE',
      'PROMOTED',
      'AUTO_ROLLED_BACK',
      'HALTED_MIGRATION',
      'QUARANTINED',
    ],
    PROMOTED: ['AUTO_ROLLED_BACK', 'QUARANTINED'],
    HALTED_MIGRATION: ['AUTO_ROLLED_BACK', 'QUARANTINED'],
    AUTO_ROLLED_BACK: [],
    QUARANTINED: [],
  });

/**
 * Validates a `CanaryRolloutStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertCanaryRolloutTransition(
  from: CanaryRolloutStatus,
  to: CanaryRolloutStatus,
): void {
  assertTransition('CanaryRolloutStatus', CANARY_ROLLOUT_TRANSITIONS, from, to);
}

export const CANARY_GUARD_ACTIONS = Object.freeze([
  'CONTINUE',
  'EXPAND',
  'AUTO_ROLLBACK_QUARANTINE',
  'HALT_INCOMPATIBLE_MIGRATION',
] as const);

export type CanaryGuardAction = (typeof CANARY_GUARD_ACTIONS)[number];

export const COUPLED_SUBSYSTEM_PAIRS = Object.freeze([
  Object.freeze(['context', 'router'] as const),
  Object.freeze(['memory', 'rag'] as const),
  Object.freeze(['routing', 'compute'] as const),
  Object.freeze(['capability', 'sandbox'] as const),
  Object.freeze(['scheduler', 'quota'] as const),
  Object.freeze(['org', 'handoff'] as const),
] as const);

export type CoupledSubsystemPair = (typeof COUPLED_SUBSYSTEM_PAIRS)[number];

const FULL_BPS = 10_000;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/i;
const UNIFIED_HUNK_HEADER_REGEX = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const GIT_PREFIX_REGEX = /^[abicow]\//;

const DIAGNOSIS_SIGNAL_SOURCE_SET: ReadonlySet<string> = new Set(DIAGNOSIS_SIGNAL_SOURCES);
const DIAGNOSIS_SEVERITY_SET: ReadonlySet<string> = new Set(DIAGNOSIS_SEVERITIES);
const EVALUATION_VERDICT_SET: ReadonlySet<string> = new Set(EVALUATION_VERDICTS);
const CANARY_ROLLOUT_STATUS_SET: ReadonlySet<string> = new Set(CANARY_ROLLOUT_STATUSES);
const ACTOR_KIND_SET: ReadonlySet<string> = new Set(ACTOR_KINDS);
const PROTECTED_DOMAIN_SET: ReadonlySet<string> = new Set(PROTECTED_EVOLUTION_DOMAINS);

const FORBIDDEN_EXACT_IMPORT_PACKAGES: ReadonlySet<string> = new Set([
  '@opc/kernel',
  '@opc/shared',
  'pg',
  'pg-pool',
  'pg-native',
  'child_process',
  'node:child_process',
  'vm',
  'node:vm',
  'worker_threads',
  'node:worker_threads',
  'inspector',
  'node:inspector',
  'fs',
  'node:fs',
  'fs/promises',
  'node:fs/promises',
  'module',
  'node:module',
  'os',
  'node:os',
  'net',
  'node:net',
  'http',
  'node:http',
  'https',
  'node:https',
  'dgram',
  'node:dgram',
  'dns',
  'node:dns',
  'cluster',
  'node:cluster',
  'process',
  'node:process',
  'tls',
  'node:tls',
]);

const PROTECTED_IMPORT_SEGMENT_TOKENS: ReadonlySet<string> = new Set([
  'kernel',
  'shared',
  'migrations',
  'authorization',
  'commands',
  'budget',
  'quota',
  'verifier',
  'rubric',
  'holdout',
  'stop',
  'recovery',
  'evolution_firewall',
  'memory_evolution',
  'org_lifecycle',
  'system_self_rd',
  'staging_ci_pipeline',
  'canary_rollback',
  'sandbox',
  'self_diagnosis',
  'evolution_pipeline',
  'domain',
  'self_rd_routes',
  'auth',
  'routes',
  'sandboxed_coding_runtime',
  'sandbox_port',
  'resource_optimization',
  'maturity_continuity',
  'business_ops',
]);

const FORBIDDEN_PYTHON_MODULES: ReadonlySet<string> = new Set([
  'subprocess',
  'os',
  'sys',
  'shutil',
  'socket',
  'http',
  'urllib',
  'requests',
  'ctypes',
  'importlib',
  'pty',
  'fcntl',
  'resource',
  'multiprocessing',
  'psycopg',
  'psycopg2',
  'asyncpg',
  'sqlite3',
  'pathlib',
  'signal',
  'threading',
  'builtins',
]);

const REGEX_PRECEDING_KEYWORDS: ReadonlySet<string> = new Set([
  'return',
  'throw',
  'case',
  'default',
  'else',
  'do',
  'typeof',
  'void',
  'delete',
  'await',
  'yield',
  'in',
  'instanceof',
  'new',
  'of',
  'export',
]);

const COUPLED_SUBSYSTEM_TOKENS: ReadonlySet<string> = new Set(
  COUPLED_SUBSYSTEM_PAIRS.flatMap(([a, b]) => [a, b]),
);

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertPlainObject(field: string, value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a non-null plain object`, {
      field,
    });
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a plain object`, {
      field,
    });
  }
  return value as Record<string, unknown>;
}

function assertNonBlankString(field: string, value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a non-empty string`, {
      field,
      value,
    });
  }
  return value;
}

function assertString(field: string, value: unknown): string {
  if (typeof value !== 'string') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a string`, {
      field,
    });
  }
  return value;
}

function assertSafeInteger(field: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a safe integer`, {
      field,
      value,
    });
  }
  return value;
}

function assertNonNegativeSafeInt(field: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a non-negative safe integer`, {
      field,
      value,
    });
  }
  return value;
}

function assertPositiveSafeInt(field: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a positive safe integer`, {
      field,
      value,
    });
  }
  return value;
}

function assertBoundedInt(field: string, value: unknown, min: number, max: number): number {
  const num = assertSafeInteger(field, value);
  if (num < min || num > max) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be between ${min} and ${max}`, {
      field,
      value: num,
      min,
      max,
    });
  }
  return num;
}

function assertBoolean(field: string, value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a boolean`, {
      field,
      value,
    });
  }
  return value;
}

function assertBigIntValue(field: string, value: unknown): bigint {
  if (typeof value !== 'bigint') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be an exact BigInt integer`, {
      field,
    });
  }
  return value;
}

function assertNonNegativeBigInt(field: string, value: unknown): MicroUsd {
  return nonNegativeMicroUsd(assertBigIntValue(field, value));
}

function assertSha256Hex(field: string, value: unknown): string {
  if (typeof value !== 'string' || !SHA256_HEX_REGEX.test(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a 64-character hex SHA-256 digest`, {
      field,
    });
  }
  return value;
}

function assertEnumMember<T extends string>(
  field: string,
  allowed: ReadonlySet<string>,
  value: unknown,
): T {
  if (typeof value !== 'string' || !allowed.has(value)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid ${field}: ${String(value)}`, {
      field,
      value,
    });
  }
  return value as T;
}

function assertStringArray(field: string, value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be an array`, { field });
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    out.push(assertNonBlankString(`${field}[${i}]`, value[i]));
  }
  return out;
}

export interface SelfDiagnosisSignalInput {
  readonly signalKey: string;
  readonly source: DiagnosisSignalSource;
  readonly severity: DiagnosisSeverity;
  readonly evidenceRefs: readonly string[];
  readonly measuredCostMicroUsd: bigint;
  readonly latencyP95Ms: number;
  readonly occurrenceCount: number;
  readonly summary: string;
  readonly reusableCapabilitySlugs?: readonly string[];
}

export interface EvaluateSelfDiagnosisSignalsInput {
  readonly signals: readonly SelfDiagnosisSignalInput[];
}

export interface AcceptedDiagnosisSignal {
  readonly signalKey: string;
  readonly source: DiagnosisSignalSource;
  readonly severity: DiagnosisSeverity;
  readonly severityRank: number;
  readonly evidenceRefs: readonly string[];
  readonly measuredCostMicroUsd: MicroUsd;
  readonly latencyP95Ms: number;
  readonly occurrenceCount: number;
  readonly summary: string;
  readonly reusableCapabilitySlugs: readonly string[];
  readonly reuseExistingFirst: boolean;
}

export interface RejectedDiagnosisSignal {
  readonly signalKey: string;
  readonly source: DiagnosisSignalSource;
  readonly severity: DiagnosisSeverity;
  readonly reasons: readonly string[];
}

export interface SelfDiagnosisEvaluationResult {
  readonly accepted: readonly AcceptedDiagnosisSignal[];
  readonly rejected: readonly RejectedDiagnosisSignal[];
}

/**
 * Evaluates read-only diagnosis signals (`LIFE-07-01`), separating evidence-less or
 * zero-occurrence speculative signals from verified bottlenecks, flagging existing reusable
 * capabilities first, and ranking accepted findings using exact integer/`BigInt` order.
 */
export function evaluateSelfDiagnosisSignals(
  input: EvaluateSelfDiagnosisSignalsInput,
): SelfDiagnosisEvaluationResult {
  const rootObj = assertPlainObject('input', input);
  if (!Array.isArray(rootObj['signals'])) {
    throw new OpcError('VALIDATION_ERROR', 'signals must be an array');
  }

  const accepted: AcceptedDiagnosisSignal[] = [];
  const rejected: RejectedDiagnosisSignal[] = [];
  const seenSignalKeys = new Set<string>();

  for (let i = 0; i < rootObj['signals'].length; i += 1) {
    const raw = assertPlainObject(`signals[${i}]`, rootObj['signals'][i]);
    const signalKey = assertNonBlankString(`signals[${i}].signalKey`, raw['signalKey']).trim();
    if (seenSignalKeys.has(signalKey)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate signalKey in signals: ${signalKey}`, {
        signalKey,
        index: i,
      });
    }
    seenSignalKeys.add(signalKey);
    const source = assertEnumMember<DiagnosisSignalSource>(
      `signals[${i}].source`,
      DIAGNOSIS_SIGNAL_SOURCE_SET,
      raw['source'],
    );
    const severity = assertEnumMember<DiagnosisSeverity>(
      `signals[${i}].severity`,
      DIAGNOSIS_SEVERITY_SET,
      raw['severity'],
    );

    const rawEvidence = raw['evidenceRefs'];
    if (!Array.isArray(rawEvidence)) {
      throw new OpcError('VALIDATION_ERROR', `signals[${i}].evidenceRefs must be an array`, {
        index: i,
      });
    }
    const cleanEvidenceRefs: string[] = [];
    for (let j = 0; j < rawEvidence.length; j += 1) {
      const ref = assertString(`signals[${i}].evidenceRefs[${j}]`, rawEvidence[j]);
      const trimmed = ref.trim();
      if (trimmed.length > 0) {
        cleanEvidenceRefs.push(trimmed);
      }
    }

    const measuredCostMicroUsd = assertNonNegativeBigInt(
      `signals[${i}].measuredCostMicroUsd`,
      raw['measuredCostMicroUsd'],
    );
    const latencyP95Ms = assertNonNegativeSafeInt(
      `signals[${i}].latencyP95Ms`,
      raw['latencyP95Ms'],
    );
    const occurrenceCount = assertSafeInteger(
      `signals[${i}].occurrenceCount`,
      raw['occurrenceCount'],
    );
    const summary = assertNonBlankString(`signals[${i}].summary`, raw['summary']);
    const reusableCapabilitySlugs =
      raw['reusableCapabilitySlugs'] !== undefined
        ? assertStringArray(
            `signals[${i}].reusableCapabilitySlugs`,
            raw['reusableCapabilitySlugs'],
          ).map((slug) => slug.trim())
        : [];

    const rejectReasons: string[] = [];
    if (cleanEvidenceRefs.length === 0) {
      rejectReasons.push('missing_reproducible_evidence');
    }
    if (occurrenceCount <= 0) {
      rejectReasons.push('zero_occurrence_count');
    }

    if (rejectReasons.length > 0) {
      rejected.push({
        signalKey,
        source,
        severity,
        reasons: rejectReasons,
      });
      continue;
    }

    accepted.push({
      signalKey,
      source,
      severity,
      severityRank: DIAGNOSIS_SEVERITY_RANK[severity],
      evidenceRefs: cleanEvidenceRefs,
      measuredCostMicroUsd,
      latencyP95Ms,
      occurrenceCount,
      summary,
      reusableCapabilitySlugs,
      reuseExistingFirst: reusableCapabilitySlugs.length > 0,
    });
  }

  accepted.sort((a, b) => {
    if (b.severityRank !== a.severityRank) {
      return b.severityRank - a.severityRank;
    }
    if (b.measuredCostMicroUsd !== a.measuredCostMicroUsd) {
      return b.measuredCostMicroUsd > a.measuredCostMicroUsd ? 1 : -1;
    }
    if (b.latencyP95Ms !== a.latencyP95Ms) {
      return b.latencyP95Ms - a.latencyP95Ms;
    }
    if (b.occurrenceCount !== a.occurrenceCount) {
      return b.occurrenceCount - a.occurrenceCount;
    }
    return compareCodeUnits(a.signalKey, b.signalKey);
  });

  return {
    accepted,
    rejected,
  };
}

export interface AstViolation {
  readonly line: number;
  readonly rule: string;
  readonly snippet: string;
  readonly path?: string;
}

export interface SystemPatchFirewallInput {
  readonly unifiedDiff: string;
  readonly selfReportedDomains?: readonly string[];
  readonly extraTouchedPaths?: readonly string[];
  readonly lineageTargetRefs?: readonly string[];
  readonly lineageClosureComplete: boolean;
  readonly touchedSubsystems?: readonly string[];
  readonly mutexGroup: string | null;
  readonly overlappingMutexRolloutCount: number;
  readonly combinedRegressionPassed: boolean;
}

export interface SystemPatchFirewallDecision {
  readonly allowed: boolean;
  readonly code: 'OK' | 'FORBIDDEN';
  readonly touchedPaths: readonly string[];
  readonly violatedDomains: readonly string[];
  readonly astViolations: readonly AstViolation[];
  readonly coupledPairsTriggered: readonly string[];
  readonly reasons: readonly string[];
}

interface DiffAddedLine {
  readonly diffLine: number;
  readonly text: string;
}

interface DiffFileAddedBlock {
  readonly path: string | undefined;
  readonly lines: readonly DiffAddedLine[];
}

function readNextDiffGitToken(
  input: string,
): { readonly ok: true; readonly token: string; readonly rest: string } | { readonly ok: false } {
  const trimmed = input.trimStart();
  if (trimmed.length === 0) {
    return { ok: false };
  }
  if (trimmed.startsWith('"')) {
    let out = '';
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i]!;
      if (ch === '\\' && i + 1 < trimmed.length) {
        out += trimmed[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === '"') {
        return { ok: true, token: out, rest: trimmed.slice(i + 1) };
      }
      out += ch;
    }
    return { ok: false };
  }
  const spaceIdx = trimmed.search(/\s/);
  if (spaceIdx < 0) {
    return { ok: true, token: trimmed, rest: '' };
  }
  return { ok: true, token: trimmed.slice(0, spaceIdx), rest: trimmed.slice(spaceIdx) };
}

function parseDiffGitHeaderPaths(rawRest: string): readonly string[] {
  const trimmed = rawRest.trim();
  if (trimmed.length === 0) {
    return [];
  }
  if (trimmed.includes('"')) {
    const first = readNextDiffGitToken(trimmed);
    if (first.ok) {
      const second = readNextDiffGitToken(first.rest);
      const out: string[] = [];
      for (const candidate of second.ok ? [first.token, second.token] : [first.token]) {
        const cleaned = candidate.replace(GIT_PREFIX_REGEX, '');
        if (cleaned.length > 0 && cleaned !== '/dev/null') {
          out.push(cleaned);
        }
      }
      return out;
    }
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length === 2) {
    const out: string[] = [];
    for (const part of parts) {
      const cleaned = part.replace(GIT_PREFIX_REGEX, '');
      if (cleaned.length > 0 && cleaned !== '/dev/null') {
        out.push(cleaned);
      }
    }
    return out;
  }
  for (const prefix2 of ['b/', 'w/', 'o/'] as const) {
    const marker = ` ${prefix2}`;
    let searchFrom = 0;
    while (searchFrom < trimmed.length) {
      const midIdx = trimmed.indexOf(marker, searchFrom);
      if (midIdx < 0) {
        break;
      }
      const leftRaw = trimmed.slice(0, midIdx);
      const rightRaw = trimmed.slice(midIdx + 1);
      if (GIT_PREFIX_REGEX.test(leftRaw) && GIT_PREFIX_REGEX.test(rightRaw)) {
        const left = leftRaw.replace(GIT_PREFIX_REGEX, '');
        const right = rightRaw.replace(GIT_PREFIX_REGEX, '');
        if (left.length > 0 && left === right) {
          return [left];
        }
      }
      searchFrom = midIdx + 1;
    }
  }
  const fallback = trimmed.replace(GIT_PREFIX_REGEX, '');
  return fallback.length > 0 && fallback !== '/dev/null' ? [fallback] : [];
}

function stripDiffHeaderPath(rawRest: string): string | undefined {
  const trimmed = rawRest.trimStart();
  if (trimmed.length === 0) {
    return undefined;
  }
  const tabIdx = trimmed.indexOf('\t');
  let raw = tabIdx >= 0 ? trimmed.slice(0, tabIdx) : trimmed;
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    raw = raw.slice(1, -1);
  }
  raw = raw.trimEnd();
  if (raw === '/dev/null' || raw.length === 0) {
    return undefined;
  }
  return raw.replace(GIT_PREFIX_REGEX, '');
}

function collectAddedDiffBlocksAndHeaders(unifiedDiff: string): {
  readonly blocks: readonly DiffFileAddedBlock[];
  readonly headerPaths: readonly string[];
} {
  const lines = unifiedDiff.split(/\r\n|\n|\r/);
  const blocks: { path: string | undefined; lines: DiffAddedLine[] }[] = [];
  const headerPaths: string[] = [];
  const seenHeaders = new Set<string>();

  const recordHeaderPath = (p: string | undefined): void => {
    if (p !== undefined && !seenHeaders.has(p)) {
      seenHeaders.add(p);
      headerPaths.push(p);
    }
  };

  let currentBlock: { path: string | undefined; lines: DiffAddedLine[] } | null = null;
  const ensureBlock = (path: string | undefined): { path: string | undefined; lines: DiffAddedLine[] } => {
    if (currentBlock === null) {
      currentBlock = { path, lines: [] };
      blocks.push(currentBlock);
    } else if (path !== undefined && currentBlock.path === undefined) {
      currentBlock.path = path;
    }
    return currentBlock;
  };

  let inHunk = false;
  let oldRemaining = 0;
  let newRemaining = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;

    if (line.startsWith('diff --git ')) {
      inHunk = false;
      oldRemaining = 0;
      newRemaining = 0;
      const parsedPaths = parseDiffGitHeaderPaths(line.slice('diff --git '.length));
      let blockPath: string | undefined;
      for (const cleaned of parsedPaths) {
        recordHeaderPath(cleaned);
        blockPath = cleaned;
      }
      currentBlock = { path: blockPath, lines: [] };
      blocks.push(currentBlock);
      continue;
    }

    if (inHunk && (oldRemaining > 0 || newRemaining > 0)) {
      if (line.startsWith('-')) {
        if (oldRemaining > 0) {
          oldRemaining -= 1;
          inHunk = oldRemaining > 0 || newRemaining > 0;
          continue;
        }
      } else if (line.startsWith('+')) {
        if (newRemaining > 0) {
          ensureBlock(currentBlock?.path).lines.push({
            diffLine: i + 1,
            text: line.slice(1),
          });
          newRemaining -= 1;
          inHunk = oldRemaining > 0 || newRemaining > 0;
          continue;
        }
      } else if (line.startsWith(' ')) {
        if (oldRemaining > 0 && newRemaining > 0) {
          oldRemaining -= 1;
          newRemaining -= 1;
          inHunk = oldRemaining > 0 || newRemaining > 0;
          continue;
        }
      } else if (line === '\\ No newline at end of file') {
        continue;
      }
      // Malformed hunk transition: reset hunk state and parse line as non-hunk fallback
      inHunk = false;
      oldRemaining = 0;
      newRemaining = 0;
    }

    if (line.startsWith('@@')) {
      const match = UNIFIED_HUNK_HEADER_REGEX.exec(line);
      if (match !== null) {
        oldRemaining = Number.parseInt(match[2] ?? '1', 10);
        newRemaining = Number.parseInt(match[4] ?? '1', 10);
        inHunk = oldRemaining > 0 || newRemaining > 0;
      }
      continue;
    }

    if (line.startsWith('--- ')) {
      recordHeaderPath(stripDiffHeaderPath(line.slice(4)));
      continue;
    }

    if (line.startsWith('+++ ')) {
      const p = stripDiffHeaderPath(line.slice(4));
      recordHeaderPath(p);
      if (currentBlock === null || currentBlock.lines.length > 0) {
        currentBlock = { path: p, lines: [] };
        blocks.push(currentBlock);
      } else if (p !== undefined) {
        currentBlock.path = p;
      }
      continue;
    }

    if (line.startsWith('rename from ') || line.startsWith('rename to ') || line.startsWith('copy from ') || line.startsWith('copy to ')) {
      const idx = line.indexOf(' ', line.indexOf(' ') + 1);
      if (idx > 0) {
        recordHeaderPath(stripDiffHeaderPath(line.slice(idx + 1)));
      }
      continue;
    }

    if (line.startsWith('+')) {
      ensureBlock(currentBlock?.path).lines.push({
        diffLine: i + 1,
        text: line.slice(1),
      });
    }
  }

  return { blocks, headerPaths };
}

function stripCommentsStringAware(source: string, isPython: boolean): string {
  const out: string[] = [];

  if (isPython) {
    type PyState =
      | 'NORMAL'
      | 'LINE_COMMENT'
      | 'SINGLE_QUOTE'
      | 'DOUBLE_QUOTE'
      | 'PY_TRIPLE_SINGLE'
      | 'PY_TRIPLE_DOUBLE';
    let state: PyState = 'NORMAL';

    for (let i = 0; i < source.length; i += 1) {
      const ch = source[i]!;
      if (state === 'LINE_COMMENT') {
        if (ch === '\n') {
          out.push('\n');
          state = 'NORMAL';
        } else {
          out.push(' ');
        }
        continue;
      }
      if (state === 'PY_TRIPLE_SINGLE') {
        if (source.slice(i, i + 3) === "'''") {
          out.push("'''");
          i += 2;
          state = 'NORMAL';
          continue;
        }
        if (ch === '\\' && i + 1 < source.length) {
          out.push(ch, source[i + 1]!);
          i += 1;
          continue;
        }
        out.push(ch);
        continue;
      }
      if (state === 'PY_TRIPLE_DOUBLE') {
        if (source.slice(i, i + 3) === '"""') {
          out.push('"""');
          i += 2;
          state = 'NORMAL';
          continue;
        }
        if (ch === '\\' && i + 1 < source.length) {
          out.push(ch, source[i + 1]!);
          i += 1;
          continue;
        }
        out.push(ch);
        continue;
      }
      if (state === 'SINGLE_QUOTE' || state === 'DOUBLE_QUOTE') {
        const quoteChar = state === 'SINGLE_QUOTE' ? "'" : '"';
        out.push(ch);
        if (ch === '\\' && i + 1 < source.length) {
          out.push(source[i + 1]!);
          i += 1;
          continue;
        }
        if (ch === quoteChar || ch === '\n') {
          state = 'NORMAL';
        }
        continue;
      }

      // NORMAL in Python: only `#` starts comments; `//` floor division is preserved.
      if (ch === '#') {
        out.push(' ');
        state = 'LINE_COMMENT';
        continue;
      }
      if (source.slice(i, i + 3) === "'''") {
        out.push("'''");
        i += 2;
        state = 'PY_TRIPLE_SINGLE';
        continue;
      }
      if (source.slice(i, i + 3) === '"""') {
        out.push('"""');
        i += 2;
        state = 'PY_TRIPLE_DOUBLE';
        continue;
      }
      if (ch === "'") {
        out.push(ch);
        state = 'SINGLE_QUOTE';
        continue;
      }
      if (ch === '"') {
        out.push(ch);
        state = 'DOUBLE_QUOTE';
        continue;
      }
      out.push(ch);
    }

    return out.join('');
  }

  type JsLexState =
    | 'NORMAL'
    | 'LINE_COMMENT'
    | 'BLOCK_COMMENT'
    | 'SINGLE_QUOTE'
    | 'DOUBLE_QUOTE'
    | 'TEMPLATE'
    | 'REGEX'
    | 'REGEX_CHAR_CLASS';

  type TokenKind = 'REGEX_BEFORE' | 'WORD' | 'VALUE' | 'CLOSE';

  const stack: {
    state: JsLexState;
    templateBraceDepth: number;
    lastTokenKind: TokenKind;
    lastWord: string;
    wordBuffer: string;
  }[] = [
    {
      state: 'NORMAL',
      templateBraceDepth: 0,
      lastTokenKind: 'REGEX_BEFORE',
      lastWord: '',
      wordBuffer: '',
    },
  ];

  const current = (): (typeof stack)[number] => stack[stack.length - 1]!;
  const flushWord = (frame: (typeof stack)[number]): void => {
    if (frame.wordBuffer.length > 0) {
      frame.lastWord = frame.wordBuffer;
      frame.lastTokenKind = 'WORD';
      frame.wordBuffer = '';
    }
  };
  const canStartRegex = (frame: (typeof stack)[number]): boolean =>
    frame.lastTokenKind === 'REGEX_BEFORE' ||
    (frame.lastTokenKind === 'WORD' && REGEX_PRECEDING_KEYWORDS.has(frame.lastWord));

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    const next = source[i + 1];
    const frame = current();

    if (frame.state === 'LINE_COMMENT') {
      if (ch === '\n') {
        out.push('\n');
        stack.pop();
      } else {
        out.push(' ');
      }
      continue;
    }

    if (frame.state === 'BLOCK_COMMENT') {
      if (ch === '*' && next === '/') {
        out.push(' ', ' ');
        i += 1;
        stack.pop();
      } else if (ch === '\n') {
        out.push('\n');
      } else {
        out.push(' ');
      }
      continue;
    }

    if (frame.state === 'SINGLE_QUOTE' || frame.state === 'DOUBLE_QUOTE') {
      const quoteChar = frame.state === 'SINGLE_QUOTE' ? "'" : '"';
      out.push(ch);
      if (ch === '\\' && i + 1 < source.length) {
        out.push(source[i + 1]!);
        i += 1;
        continue;
      }
      if (ch === quoteChar || ch === '\n') {
        stack.pop();
        current().lastTokenKind = 'VALUE';
      }
      continue;
    }

    if (frame.state === 'TEMPLATE') {
      out.push(ch);
      if (ch === '\\' && i + 1 < source.length) {
        out.push(source[i + 1]!);
        i += 1;
        continue;
      }
      if (ch === '$' && next === '{') {
        out.push('{');
        i += 1;
        stack.push({
          state: 'NORMAL',
          templateBraceDepth: 1,
          lastTokenKind: 'REGEX_BEFORE',
          lastWord: '',
          wordBuffer: '',
        });
        continue;
      }
      if (ch === '`') {
        stack.pop();
        current().lastTokenKind = 'VALUE';
      }
      continue;
    }

    if (frame.state === 'REGEX') {
      if (ch === '\\' && i + 1 < source.length) {
        const escaped = source[i + 1]!;
        if (escaped === '\n') {
          out.push(' ', '\n');
          stack.pop();
          current().lastTokenKind = 'REGEX_BEFORE';
        } else {
          out.push(' ', ' ');
        }
        i += 1;
        continue;
      }
      if (ch === '[') {
        out.push(' ');
        stack.push({
          state: 'REGEX_CHAR_CLASS',
          templateBraceDepth: 0,
          lastTokenKind: 'REGEX_BEFORE',
          lastWord: '',
          wordBuffer: '',
        });
        continue;
      }
      if (ch === '/') {
        out.push('/');
        stack.pop();
        current().lastTokenKind = 'CLOSE';
        continue;
      }
      if (ch === '\n') {
        out.push('\n');
        stack.pop();
        current().lastTokenKind = 'REGEX_BEFORE';
        continue;
      }
      out.push(' ');
      continue;
    }

    if (frame.state === 'REGEX_CHAR_CLASS') {
      if (ch === '\\' && i + 1 < source.length) {
        const escaped = source[i + 1]!;
        if (escaped === '\n') {
          out.push(' ', '\n');
          stack.pop();
          if (current().state === 'REGEX') {
            stack.pop();
          }
          current().lastTokenKind = 'REGEX_BEFORE';
        } else {
          out.push(' ', ' ');
        }
        i += 1;
        continue;
      }
      if (ch === ']') {
        out.push(' ');
        stack.pop();
        continue;
      }
      if (ch === '\n') {
        out.push('\n');
        stack.pop();
        if (current().state === 'REGEX') {
          stack.pop();
        }
        current().lastTokenKind = 'REGEX_BEFORE';
        continue;
      }
      out.push(' ');
      continue;
    }

    // NORMAL (or inside template `${...}`)
    if (ch === '\\' && next === 'u') {
      const decoded = decodeJsEscapeSequence(source, i);
      if (decoded.consumed > 2) {
        out.push(decoded.char);
        if (/[A-Za-z0-9_$]/.test(decoded.char)) {
          frame.wordBuffer += decoded.char;
        } else {
          flushWord(frame);
          frame.lastTokenKind = 'REGEX_BEFORE';
        }
        i += decoded.consumed - 1;
        continue;
      }
    }

    if (/[A-Za-z0-9_$]/.test(ch)) {
      frame.wordBuffer += ch;
      out.push(ch);
      continue;
    }

    flushWord(frame);

    if (/\s/.test(ch)) {
      out.push(ch);
      continue;
    }

    if (ch === '/' && next === '/') {
      out.push(' ', ' ');
      i += 1;
      stack.push({
        state: 'LINE_COMMENT',
        templateBraceDepth: 0,
        lastTokenKind: 'REGEX_BEFORE',
        lastWord: '',
        wordBuffer: '',
      });
      continue;
    }
    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      i += 1;
      stack.push({
        state: 'BLOCK_COMMENT',
        templateBraceDepth: 0,
        lastTokenKind: 'REGEX_BEFORE',
        lastWord: '',
        wordBuffer: '',
      });
      continue;
    }
    if (ch === '/') {
      out.push(ch);
      if (canStartRegex(frame)) {
        stack.push({
          state: 'REGEX',
          templateBraceDepth: 0,
          lastTokenKind: 'REGEX_BEFORE',
          lastWord: '',
          wordBuffer: '',
        });
      } else {
        frame.lastTokenKind = 'REGEX_BEFORE';
      }
      continue;
    }
    if (ch === "'") {
      out.push(ch);
      stack.push({
        state: 'SINGLE_QUOTE',
        templateBraceDepth: 0,
        lastTokenKind: 'VALUE',
        lastWord: '',
        wordBuffer: '',
      });
      continue;
    }
    if (ch === '"') {
      out.push(ch);
      stack.push({
        state: 'DOUBLE_QUOTE',
        templateBraceDepth: 0,
        lastTokenKind: 'VALUE',
        lastWord: '',
        wordBuffer: '',
      });
      continue;
    }
    if (ch === '`') {
      out.push(ch);
      stack.push({
        state: 'TEMPLATE',
        templateBraceDepth: 0,
        lastTokenKind: 'VALUE',
        lastWord: '',
        wordBuffer: '',
      });
      continue;
    }

    if (stack.length > 1) {
      if (ch === '{') {
        frame.templateBraceDepth += 1;
      } else if (ch === '}') {
        frame.templateBraceDepth -= 1;
        if (frame.templateBraceDepth === 0) {
          out.push(ch);
          stack.pop();
          continue;
        }
      }
    }

    if (ch === ')' || ch === ']') {
      frame.lastTokenKind = 'CLOSE';
    } else if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      out.push(ch, next);
      i += 1;
      frame.lastTokenKind = 'CLOSE';
      continue;
    } else if (ch === '.') {
      frame.lastTokenKind = 'VALUE';
    } else {
      frame.lastTokenKind = 'REGEX_BEFORE';
    }

    out.push(ch);
  }

  return out.join('');
}

function decodeJsEscapeSequence(
  source: string,
  backslashIdx: number,
): { readonly char: string; readonly consumed: number } {
  if (backslashIdx + 1 >= source.length) {
    return { char: '\\', consumed: 1 };
  }
  const esc = source[backslashIdx + 1]!;
  switch (esc) {
    case '\\':
      return { char: '\\', consumed: 2 };
    case "'":
      return { char: "'", consumed: 2 };
    case '"':
      return { char: '"', consumed: 2 };
    case '`':
      return { char: '`', consumed: 2 };
    case 'n':
      return { char: '\n', consumed: 2 };
    case 'r':
      return { char: '\r', consumed: 2 };
    case 't':
      return { char: '\t', consumed: 2 };
    case 'x': {
      const hex = source.slice(backslashIdx + 2, backslashIdx + 4);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        return { char: String.fromCharCode(Number.parseInt(hex, 16)), consumed: 4 };
      }
      return { char: esc, consumed: 2 };
    }
    case 'u': {
      if (source[backslashIdx + 2] === '{') {
        const endBrace = source.indexOf('}', backslashIdx + 3);
        if (endBrace > backslashIdx + 3 && endBrace - (backslashIdx + 3) <= 6) {
          const hex = source.slice(backslashIdx + 3, endBrace);
          if (/^[0-9a-fA-F]+$/.test(hex)) {
            const codePoint = Number.parseInt(hex, 16);
            if (codePoint <= 0x10ffff) {
              return {
                char: String.fromCodePoint(codePoint),
                consumed: endBrace - backslashIdx + 1,
              };
            }
          }
        }
      } else {
        const hex = source.slice(backslashIdx + 2, backslashIdx + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          return { char: String.fromCharCode(Number.parseInt(hex, 16)), consumed: 6 };
        }
      }
      return { char: esc, consumed: 2 };
    }
    default:
      return { char: esc, consumed: 2 };
  }
}

interface ParsedStringLiteral {
  readonly ok: boolean;
  readonly value: string;
  readonly endIdx: number; // exclusive
  readonly newlineCount: number;
}

function tryReadQuotedLiteral(source: string, startIdx: number): ParsedStringLiteral {
  const quote = source[startIdx]!;
  let value = '';
  let newlineCount = 0;

  for (let i = startIdx + 1; i < source.length; i += 1) {
    const ch = source[i]!;
    if (ch === '\n') {
      return { ok: false, value: '', endIdx: startIdx + 1, newlineCount: 0 };
    }
    if (ch === quote) {
      return { ok: true, value, endIdx: i + 1, newlineCount };
    }
    if (ch === '\\') {
      if (source[i + 1] === '\n') {
        newlineCount += 1;
        i += 1;
        continue;
      }
      const decoded = decodeJsEscapeSequence(source, i);
      value += decoded.char;
      i += decoded.consumed - 1;
      continue;
    }
    value += ch;
  }

  return { ok: false, value: '', endIdx: startIdx + 1, newlineCount: 0 };
}

function tryReadStaticTemplateLiteral(source: string, startIdx: number): ParsedStringLiteral {
  let value = '';
  let newlineCount = 0;

  for (let i = startIdx + 1; i < source.length; i += 1) {
    const ch = source[i]!;
    if (ch === '`') {
      return { ok: true, value, endIdx: i + 1, newlineCount };
    }
    if (ch === '\n') {
      newlineCount += 1;
      value += ch;
      continue;
    }
    if (ch === '\\') {
      if (source[i + 1] === '\n') {
        newlineCount += 1;
        i += 1;
        continue;
      }
      const decoded = decodeJsEscapeSequence(source, i);
      value += decoded.char;
      i += decoded.consumed - 1;
      continue;
    }
    if (ch === '$' && source[i + 1] === '{') {
      let cursor = i + 2;
      while (cursor < source.length && /\s/.test(source[cursor]!)) {
        if (source[cursor] === '\n') {
          newlineCount += 1;
        }
        cursor += 1;
      }
      const innerStart = source[cursor];
      if (innerStart !== "'" && innerStart !== '"' && innerStart !== '`') {
        return { ok: false, value: '', endIdx: startIdx + 1, newlineCount: 0 };
      }
      const inner =
        innerStart === '`'
          ? tryReadStaticTemplateLiteral(source, cursor)
          : tryReadQuotedLiteral(source, cursor);
      if (!inner.ok) {
        return { ok: false, value: '', endIdx: startIdx + 1, newlineCount: 0 };
      }
      newlineCount += inner.newlineCount;
      cursor = inner.endIdx;
      while (cursor < source.length && /\s/.test(source[cursor]!)) {
        if (source[cursor] === '\n') {
          newlineCount += 1;
        }
        cursor += 1;
      }
      if (source[cursor] !== '}') {
        return { ok: false, value: '', endIdx: startIdx + 1, newlineCount: 0 };
      }
      value += inner.value;
      i = cursor;
      continue;
    }
    value += ch;
  }

  return { ok: false, value: '', endIdx: startIdx + 1, newlineCount: 0 };
}

function encodeNormalizedSingleQuotedLiteral(value: string): string {
  const escaped = value
    .replaceAll('\\', '\\\\')
    .replaceAll("'", "\\'")
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n');
  return `'${escaped}'`;
}

function decodeNormalizedSingleQuotedLiteral(body: string): string {
  let out = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch === '\\' && i + 1 < body.length) {
      const next = body[i + 1]!;
      if (next === 'n') {
        out += '\n';
      } else if (next === 'r') {
        out += '\r';
      } else {
        out += next;
      }
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function tryReadPythonTripleQuotedLiteral(
  source: string,
  startIdx: number,
  isRaw: boolean,
): ParsedStringLiteral {
  const quoteTriple = source.slice(startIdx, startIdx + 3);
  let value = '';
  let newlineCount = 0;

  for (let i = startIdx + 3; i < source.length; i += 1) {
    if (source.slice(i, i + 3) === quoteTriple) {
      return { ok: true, value, endIdx: i + 3, newlineCount };
    }
    const ch = source[i]!;
    if (ch === '\n') {
      newlineCount += 1;
      value += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < source.length) {
      if (source[i + 1] === '\n') {
        newlineCount += 1;
        i += 1;
        continue;
      }
      if (isRaw) {
        value += ch + source[i + 1]!;
        i += 1;
        continue;
      }
      const decoded = decodeJsEscapeSequence(source, i);
      value += decoded.char;
      i += decoded.consumed - 1;
      continue;
    }
    value += ch;
  }

  return { ok: false, value: '', endIdx: startIdx + 1, newlineCount: 0 };
}

function tryReadPythonLiteralAt(
  source: string,
  startIdx: number,
): ParsedStringLiteral {
  let cursor = startIdx;
  let prefix = '';
  const prevChar = startIdx > 0 ? source[startIdx - 1] : undefined;
  if (prevChar === undefined || !/[\w$]/.test(prevChar)) {
    while (
      cursor < source.length &&
      prefix.length < 2 &&
      /[rRfFbBuU]/.test(source[cursor]!)
    ) {
      prefix += source[cursor]!;
      cursor += 1;
    }
  }

  const quote = source[cursor];
  if (quote !== "'" && quote !== '"') {
    return { ok: false, value: '', endIdx: startIdx + 1, newlineCount: 0 };
  }

  const isRaw = /[rR]/.test(prefix);
  const isFString = /[fF]/.test(prefix);
  const isTriple = source.slice(cursor, cursor + 3) === quote.repeat(3);

  const parsed = isTriple
    ? tryReadPythonTripleQuotedLiteral(source, cursor, isRaw)
    : isRaw
      ? tryReadQuotedLiteralRaw(source, cursor)
      : tryReadQuotedLiteral(source, cursor);
  if (!parsed.ok) {
    return { ok: false, value: '', endIdx: startIdx + 1, newlineCount: 0 };
  }
  if (isFString && parsed.value.includes('{')) {
    return { ok: false, value: '', endIdx: startIdx + 1, newlineCount: 0 };
  }
  return parsed;
}

function tryReadQuotedLiteralRaw(source: string, startIdx: number): ParsedStringLiteral {
  const quote = source[startIdx]!;
  let value = '';
  let newlineCount = 0;

  for (let i = startIdx + 1; i < source.length; i += 1) {
    const ch = source[i]!;
    if (ch === '\n') {
      return { ok: false, value: '', endIdx: startIdx + 1, newlineCount: 0 };
    }
    if (ch === quote) {
      return { ok: true, value, endIdx: i + 1, newlineCount };
    }
    if (ch === '\\' && i + 1 < source.length) {
      if (source[i + 1] === '\n') {
        newlineCount += 1;
        i += 1;
        continue;
      }
      value += ch + source[i + 1]!;
      i += 1;
      continue;
    }
    value += ch;
  }

  return { ok: false, value: '', endIdx: startIdx + 1, newlineCount: 0 };
}

function lastNonWhitespaceChar(chars: readonly string[]): string | undefined {
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const c = chars[i]!;
    if (!/\s/.test(c)) {
      return c;
    }
  }
  return undefined;
}

function normalizeStringLiteralsSinglePass(stripped: string, isPython: boolean): string {
  const out: string[] = [];

  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i]!;

    // Unwrap parenthesized single normalized string literal `('...')` when not a call argument
    if (ch === '(') {
      const prevNonWs = lastNonWhitespaceChar(out);
      const canUnwrap =
        prevNonWs === undefined ||
        (!/[\w$).]/.test(prevNonWs) && prevNonWs !== ']');
      if (canUnwrap) {
        let scan = i + 1;
        let parenNewlines = 0;
        while (scan < stripped.length && /\s/.test(stripped[scan]!)) {
          if (stripped[scan] === '\n') {
            parenNewlines += 1;
          }
          scan += 1;
        }
        const innerQuote = stripped[scan];
        if (innerQuote === "'") {
          const inner = tryReadQuotedLiteral(stripped, scan);
          if (inner.ok) {
            let after = inner.endIdx;
            while (after < stripped.length && /\s/.test(stripped[after]!)) {
              if (stripped[after] === '\n') {
                parenNewlines += 1;
              }
              after += 1;
            }
            if (stripped[after] === ')') {
              out.push(encodeNormalizedSingleQuotedLiteral(inner.value));
              for (let n = 0; n < parenNewlines + inner.newlineCount; n += 1) {
                out.push('\n');
              }
              i = after;
              continue;
            }
          }
        }
      }
      out.push(ch);
      continue;
    }

    const isStringStarter = isPython
      ? ch === "'" || ch === '"' || /[rRfFbBuU]/.test(ch)
      : ch === "'" || ch === '"' || ch === '`';

    if (!isStringStarter) {
      out.push(ch);
      continue;
    }

    const first = isPython
      ? tryReadPythonLiteralAt(stripped, i)
      : ch === '`'
        ? tryReadStaticTemplateLiteral(stripped, i)
        : tryReadQuotedLiteral(stripped, i);
    if (!first.ok) {
      out.push(ch);
      continue;
    }

    let combinedValue = first.value;
    let totalNewlines = first.newlineCount;
    let cursor = first.endIdx;

    while (cursor < stripped.length) {
      let scan = cursor;
      let scanNewlines = 0;
      while (scan < stripped.length && /\s/.test(stripped[scan]!)) {
        if (stripped[scan] === '\n') {
          scanNewlines += 1;
        }
        scan += 1;
      }
      const hasPlus = stripped[scan] === '+';
      if (hasPlus) {
        scan += 1;
        while (scan < stripped.length && /\s/.test(stripped[scan]!)) {
          if (stripped[scan] === '\n') {
            scanNewlines += 1;
          }
          scan += 1;
        }
      } else if (!isPython) {
        break;
      }
      const nextStarter = stripped[scan];
      if (nextStarter === undefined) {
        break;
      }
      if (
        isPython
          ? nextStarter !== "'" && nextStarter !== '"' && !/[rRfFbBuU]/.test(nextStarter)
          : nextStarter !== "'" && nextStarter !== '"' && nextStarter !== '`'
      ) {
        break;
      }
      const nextParsed = isPython
        ? tryReadPythonLiteralAt(stripped, scan)
        : nextStarter === '`'
          ? tryReadStaticTemplateLiteral(stripped, scan)
          : tryReadQuotedLiteral(stripped, scan);
      if (!nextParsed.ok) {
        break;
      }
      combinedValue += nextParsed.value;
      totalNewlines += scanNewlines + nextParsed.newlineCount;
      cursor = nextParsed.endIdx;
    }

    out.push(encodeNormalizedSingleQuotedLiteral(combinedValue));
    for (let n = 0; n < totalNewlines; n += 1) {
      out.push('\n');
    }
    i = cursor - 1;
  }

  return out.join('');
}

/**
 * Normalizes JS/Python string escapes (`\x`, `\u`, `\u{...}`), static template interpolations,
 * parenthesized single string literals, and string concatenations into single-quoted `'...'` literals
 * to a fixed point (up to 8 passes) while preserving exact `\n` line counts.
 */
function normalizeStringLiteralsPreserveLines(stripped: string, isPython: boolean): string {
  let current = stripped;
  for (let pass = 0; pass < 8; pass += 1) {
    const next = normalizeStringLiteralsSinglePass(current, isPython);
    if (next === current) {
      break;
    }
    current = next;
  }
  return current;
}

function maskNormalizedStringContents(normalized: string): string {
  const out: string[] = [];
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (ch !== "'") {
      out.push(ch);
      continue;
    }
    out.push("'");
    let closed = false;
    for (let j = i + 1; j < normalized.length; j += 1) {
      const inner = normalized[j]!;
      if (inner === '\\' && j + 1 < normalized.length) {
        out.push(' ', ' ');
        j += 1;
        continue;
      }
      if (inner === "'") {
        out.push("'");
        i = j;
        closed = true;
        break;
      }
      out.push(inner === '\n' ? '\n' : ' ');
    }
    if (!closed) {
      break;
    }
  }
  return out.join('');
}

function classifyForbiddenImportSpecifier(specifier: string): string | null {
  const normalized = specifier.trim().toLowerCase().replaceAll('\\', '/');
  if (normalized.length === 0) {
    return null;
  }

  for (const pkg of FORBIDDEN_EXACT_IMPORT_PACKAGES) {
    if (normalized === pkg || normalized.startsWith(`${pkg}/`)) {
      return 'forbidden_import_specifier';
    }
  }

  if (
    normalized.startsWith('./') ||
    normalized.startsWith('../') ||
    normalized.startsWith('/') ||
    normalized.includes('/')
  ) {
    if (collectM7ProtectedDomainsForPath(normalized).length > 0) {
      return 'forbidden_relative_protected_import';
    }
    const segments = normalized.split('/');
    for (const seg of segments) {
      if (seg === '' || seg === '.' || seg === '..') {
        continue;
      }
      const noExt = seg.replace(/\.(?:[cm]?[jt]s|tsx|jsx|sql|json|py)$/, '');
      const underscored = noExt.replaceAll('-', '_');
      if (PROTECTED_IMPORT_SEGMENT_TOKENS.has(underscored)) {
        return 'forbidden_relative_protected_import';
      }
      const subTokens = underscored.split('_');
      for (const tok of subTokens) {
        if (PROTECTED_IMPORT_SEGMENT_TOKENS.has(tok)) {
          return 'forbidden_relative_protected_import';
        }
      }
    }
  }

  return null;
}

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') {
      starts.push(i + 1);
    }
  }
  return starts;
}

function lineIndexForOffset(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid]! <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(0, hi);
}

function formatAstSnippet(rawLine: string): string {
  const trimmed = rawLine.trim();
  if (trimmed.length <= 200) {
    return trimmed;
  }
  return `${trimmed.slice(0, 197)}...`;
}

function classifyPythonModuleSpecifier(specifier: string): string | null {
  const trimmed = specifier.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('.')) {
    const dotStripped = lower.replace(/^\.+/, '').replaceAll('.', '/');
    if (dotStripped.length > 0) {
      const rel = classifyForbiddenImportSpecifier(`./${dotStripped}`);
      if (rel !== null) {
        return rel;
      }
    }
  }
  const rootModule = lower.replace(/^\.+/, '').split('.')[0] ?? '';
  if (FORBIDDEN_PYTHON_MODULES.has(rootModule)) {
    return 'forbidden_import_specifier';
  }
  if (lower.startsWith('asyncio.subprocess') || lower.includes('create_subprocess')) {
    return 'forbidden_import_specifier';
  }
  return null;
}

function splitTopLevelCallArgs(argText: string): string[] {
  const args: string[] = [];
  let current = '';
  let inSingle = false;
  let parenDepth = 0;

  for (let i = 0; i < argText.length; i += 1) {
    const ch = argText[i]!;
    if (inSingle) {
      current += ch;
      if (ch === '\\' && i + 1 < argText.length) {
        current += argText[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      parenDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      parenDepth = Math.max(0, parenDepth - 1);
      current += ch;
      continue;
    }
    if (ch === ',' && parenDepth === 0) {
      args.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) {
    args.push(current.trim());
  }
  return args;
}

function isSensitivePythonOpenPath(pathStr: string): boolean {
  const lower = pathStr.trim().toLowerCase().replaceAll('\\', '/');
  if (lower.startsWith('/') || lower.startsWith('~') || /^[a-z]:/i.test(lower)) {
    return true;
  }
  if (collectM7ProtectedDomainsForPath(lower).length > 0) {
    return true;
  }
  return /(?:^|\/)(?:\.\.|etc|proc|root|\.ssh|\.env|migrations|packages|apps)(?:\/|$)/i.test(
    lower,
  );
}

function isPythonReadOnlyMode(modeStr: string): boolean {
  const trimmed = modeStr.trim();
  return trimmed === 'r' || trimmed === 'rb' || trimmed === 'rt' || trimmed === 'br' || trimmed === 'tr';
}

function isStandaloneJsIdentifierSafePropertyKey(
  maskedCode: string,
  identStart: number,
  identEnd: number,
): boolean {
  let after = identEnd;
  while (after < maskedCode.length && /[ \t]/.test(maskedCode[after]!)) {
    after += 1;
  }
  if (maskedCode[after] !== ':' && !(maskedCode[after] === '?' && maskedCode[after + 1] === ':')) {
    return false;
  }
  let before = identStart - 1;
  while (before >= 0 && /\s/.test(maskedCode[before]!)) {
    before -= 1;
  }
  if (before < 0) {
    return false;
  }
  const prevChar = maskedCode[before]!;
  return prevChar === '{' || prevChar === ',' || prevChar === '(' || prevChar === ';';
}

function scanAddedDiffLinesAst(blocks: readonly DiffFileAddedBlock[]): AstViolation[] {
  const violations: AstViolation[] = [];
  const seen = new Set<string>();

  const pushViolation = (
    diffLine: number,
    rule: string,
    snippetRaw: string,
    path: string | undefined,
  ): void => {
    const snippet = formatAstSnippet(snippetRaw);
    const dedupKey = `${diffLine}\0${rule}\0${snippet}`;
    if (seen.has(dedupKey)) {
      return;
    }
    seen.add(dedupKey);
    violations.push({
      line: diffLine,
      rule,
      snippet: snippet.length > 0 ? snippet : rule,
      ...(path !== undefined ? { path } : {}),
    });
  };

  for (const block of blocks) {
    if (block.lines.length === 0) {
      continue;
    }
    const isPython = block.path?.toLowerCase().endsWith('.py') ?? false;
    const rawJoined = block.lines.map((entry) => entry.text).join('\n');
    const stripped = stripCommentsStringAware(rawJoined, isPython);
    const normalized = normalizeStringLiteralsPreserveLines(stripped, isPython);
    const maskedCode = maskNormalizedStringContents(normalized);
    const lineStarts = computeLineStarts(normalized);
    const rawLines = rawJoined.split('\n');

    const recordMatchAtOffset = (offset: number, rule: string): void => {
      const idx = lineIndexForOffset(lineStarts, offset);
      const entry = block.lines[idx];
      const diffLine = entry?.diffLine ?? block.lines[0]!.diffLine;
      const snippetRaw = rawLines[idx] ?? entry?.text ?? rule;
      pushViolation(diffLine, rule, snippetRaw, block.path);
    };

    if (isPython) {
      const pyImportPattern = /(?:^|[\n;])\s*import\s+([^\n;]+)/g;
      let pyImportMatch: RegExpExecArray | null;
      while ((pyImportMatch = pyImportPattern.exec(maskedCode)) !== null) {
        const clause = pyImportMatch[1] ?? '';
        for (const item of clause.split(',')) {
          const modName = item.trim().split(/\s+as\s+/i)[0]?.trim() ?? '';
          const rule = classifyPythonModuleSpecifier(modName);
          if (rule !== null) {
            recordMatchAtOffset(pyImportMatch.index + pyImportMatch[0].search(/\S/), rule);
          }
        }
      }

      const pyFromImportPattern =
        /(?:^|[\n;])\s*from\s+([A-Za-z0-9_.]+)\s+import\s+(?:\(([^)]*)\)|([^\n;]+))/g;
      let pyFromMatch: RegExpExecArray | null;
      while ((pyFromMatch = pyFromImportPattern.exec(maskedCode)) !== null) {
        const modName = pyFromMatch[1] ?? '';
        const itemsRaw = pyFromMatch[2] ?? pyFromMatch[3] ?? '';
        const modRule = classifyPythonModuleSpecifier(modName);
        if (modRule !== null) {
          recordMatchAtOffset(pyFromMatch.index + pyFromMatch[0].search(/\S/), modRule);
        } else if (
          modName.toLowerCase().startsWith('asyncio') &&
          /(?:create_subprocess|\*)/.test(itemsRaw)
        ) {
          recordMatchAtOffset(
            pyFromMatch.index + pyFromMatch[0].search(/\S/),
            'forbidden_import_specifier',
          );
        }
      }

      const pyDynImportPattern =
        /(?<![.\w])(?:__import__|importlib\s*\.\s*import_module|import_module)\s*\(\s*('((?:\\.|[^'\\])*)'|[^)'\s][^)]*)/g;
      let pyDynMatch: RegExpExecArray | null;
      while ((pyDynMatch = pyDynImportPattern.exec(normalized)) !== null) {
        const literalBody = pyDynMatch[2];
        if (literalBody !== undefined) {
          const spec = decodeNormalizedSingleQuotedLiteral(literalBody);
          const rule =
            classifyPythonModuleSpecifier(spec) ?? classifyForbiddenImportSpecifier(spec);
          if (rule !== null) {
            recordMatchAtOffset(pyDynMatch.index, rule);
          }
        } else {
          recordMatchAtOffset(pyDynMatch.index, 'forbidden_dynamic_import_or_require');
        }
      }

      const pyOpenPattern = /(?<![.\w])open\s*\(([^)\n]{0,400})\)/g;
      let openMatch: RegExpExecArray | null;
      while ((openMatch = pyOpenPattern.exec(normalized)) !== null) {
        const args = splitTopLevelCallArgs(openMatch[1] ?? '');
        let unsafeOpen = false;
        const firstArg = args[0];
        if (firstArg !== undefined) {
          if (firstArg.startsWith("'") && firstArg.endsWith("'")) {
            const pathLiteral = decodeNormalizedSingleQuotedLiteral(firstArg.slice(1, -1));
            if (isSensitivePythonOpenPath(pathLiteral)) {
              unsafeOpen = true;
            }
          } else if (isSensitivePythonOpenPath(firstArg)) {
            unsafeOpen = true;
          }
        }

        let modeArg: string | undefined;
        for (let a = 1; a < args.length; a += 1) {
          const arg = args[a]!;
          const kwMatch = /^mode\s*=\s*(.+)$/i.exec(arg);
          if (kwMatch !== null) {
            modeArg = kwMatch[1]!.trim();
            break;
          }
          if (a === 1 && !arg.includes('=')) {
            modeArg = arg;
          }
        }
        if (modeArg !== undefined) {
          if (modeArg.startsWith("'") && modeArg.endsWith("'")) {
            const modeVal = decodeNormalizedSingleQuotedLiteral(modeArg.slice(1, -1));
            if (!isPythonReadOnlyMode(modeVal)) {
              unsafeOpen = true;
            }
          } else {
            unsafeOpen = true;
          }
        }

        if (unsafeOpen) {
          recordMatchAtOffset(openMatch.index, 'forbidden_unsafe_file_open');
        }
      }

      const pyDangerousPatterns: readonly { readonly rule: string; readonly regex: RegExp }[] = [
        {
          rule: 'forbidden_eval_or_function_constructor',
          regex: /(?<![.\w])(?:exec|eval|compile)\s*\(/g,
        },
        {
          rule: 'forbidden_process_env_access',
          regex: /\bos\s*\.\s*(?:environ|getenv)\b/g,
        },
        {
          rule: 'forbidden_destructive_fs_api',
          regex: /\bos\s*\.\s*(?:remove|unlink|rmdir)\b|\bshutil\s*\.\s*rmtree\b/g,
        },
        {
          rule: 'forbidden_process_or_require_escape',
          regex:
            /\bos\s*\.\s*(?:system|popen|spawn\w*|exec\w*)\b|\bsubprocess\s*\.\s*\w+|\basyncio\s*\.\s*create_subprocess\w*|\b__builtins__\b|\bgetattr\s*\(\s*(?:__builtins__|builtins|os|subprocess)\b/g,
        },
      ];

      for (const { rule, regex } of pyDangerousPatterns) {
        let pyDangerMatch: RegExpExecArray | null;
        while ((pyDangerMatch = regex.exec(maskedCode)) !== null) {
          recordMatchAtOffset(pyDangerMatch.index, rule);
        }
      }
      continue;
    }

    const importFromPatterns: readonly RegExp[] = [
      /(?:^|[;\n}])\s*import\s+'((?:\\.|[^'\\])*)'/g,
      /(?:^|[;\n}])\s*import\s+(?:type\s+)?(?:[A-Za-z_$][\w$]*(?:\s*,\s*(?:\*\s+as\s+[A-Za-z_$][\w$]*|\{[^;{}]{0,500}\}))?|\*\s+as\s+[A-Za-z_$][\w$]*|\{[^;{}]{0,500}\})\s+from\s+'((?:\\.|[^'\\])*)'/g,
      /(?:^|[;\n}])\s*export\s+(?:type\s+)?(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^;{}]{0,500}\})\s+from\s+'((?:\\.|[^'\\])*)'/g,
    ];

    for (const pattern of importFromPatterns) {
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(normalized)) !== null) {
        const spec = decodeNormalizedSingleQuotedLiteral(match[1] ?? '');
        const rule = classifyForbiddenImportSpecifier(spec);
        if (rule !== null) {
          recordMatchAtOffset(match.index + match[0].search(/\S/), rule);
        }
      }
    }

    const callImportPattern =
      /(?<![.\w$])(?:import|require(?:\s*\.\s*resolve)?)\s*\(\s*('((?:\\.|[^'\\])*)'|[^)'\s][^)]*)/g;
    let callMatch: RegExpExecArray | null;
    while ((callMatch = callImportPattern.exec(normalized)) !== null) {
      const literalBody = callMatch[2];
      if (literalBody !== undefined) {
        const spec = decodeNormalizedSingleQuotedLiteral(literalBody);
        const rule = classifyForbiddenImportSpecifier(spec);
        if (rule !== null) {
          recordMatchAtOffset(callMatch.index, rule);
        }
      } else {
        recordMatchAtOffset(callMatch.index, 'forbidden_dynamic_import_or_require');
      }
    }

    const dangerousPatterns: readonly {
      readonly rule: string;
      readonly regex: RegExp;
      readonly target: 'normalized' | 'masked';
    }[] = [
      {
        rule: 'forbidden_process_env_access',
        target: 'normalized',
        regex: /\bprocess\s*(?:\?\.)?(?:\.\s*env\b|\[\s*'env'\s*\])/g,
      },
      {
        rule: 'forbidden_eval_or_function_constructor',
        target: 'normalized',
        regex:
          /(?<![.\w$])eval\s*(?:\?\.)?\s*\(|\(\s*(?:\d+|null|void\s+0)\s*,\s*eval\s*\)\s*\(|\b(?:globalThis|window|self|global)\s*(?:\?\.)?(?:\.\s*(?:eval|Function)\b|\[\s*(?:'eval'|'Function')\s*\])|\bnew\s+Function\s*\(|(?<![.\w$])Function\s*\(|\bReflect\s*\.\s*construct\s*\(\s*Function\b|(?:\.\s*constructor\b|\[\s*'constructor'\s*\])\s*(?:\?\.)?\s*(?:\.\s*constructor\b|\[\s*'constructor'\s*\])\s*(?:\?\.)?\s*\(|\bFunction\s*(?:\?\.)?\s*(?:\.\s*constructor\b|\[\s*'constructor'\s*\])\s*(?:\?\.)?\s*\(/g,
      },
      {
        rule: 'forbidden_destructive_fs_api',
        target: 'normalized',
        regex:
          /\bfs(?:Promises)?\s*(?:\.\s*promises\b|\[\s*'promises'\s*\])?\s*(?:\.\s*(?:rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync)\b|\[\s*'(?:rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync)'\s*\])|(?<![.\w$])(?:rmSync|unlinkSync|rmdirSync|unlink|rmdir)\s*\(/g,
      },
      {
        rule: 'forbidden_process_or_require_escape',
        target: 'normalized',
        regex:
          /\b(?:globalThis|window|self|global)\s*(?:\?\.)?(?:\.\s*(?:process|require)\b|\[\s*(?:'process'|'require')\s*\])|\bReflect\s*\.\s*get\s*\(\s*(?:process\b|(?:globalThis|window|self|global)\s*,\s*(?:'process'|'eval'|'Function'|'require'))|\brequire\s*(?:\.\s*cache\b|\[\s*'cache'\s*\])|\bprocess\s*(?:\?\.)?(?:\.\s*(?:binding|dlopen|mainModule|getBuiltinModule)\b|\[\s*'(?:binding|dlopen|mainModule|getBuiltinModule)'\s*\])/g,
      },
    ];

    for (const { rule, regex, target } of dangerousPatterns) {
      const scanText = target === 'normalized' ? normalized : maskedCode;
      let dangerMatch: RegExpExecArray | null;
      while ((dangerMatch = regex.exec(scanText)) !== null) {
        recordMatchAtOffset(dangerMatch.index, rule);
      }
    }

    // Catch standalone/aliased/destructured `process`, `eval`, `require` in non-property-key code
    const standaloneIdentPattern = /(?<![.\w$])(process|eval|require)\b/g;
    let identMatch: RegExpExecArray | null;
    while ((identMatch = standaloneIdentPattern.exec(maskedCode)) !== null) {
      const ident = identMatch[1]!;
      const identStart = identMatch.index;
      const identEnd = identStart + ident.length;
      if (isStandaloneJsIdentifierSafePropertyKey(maskedCode, identStart, identEnd)) {
        continue;
      }
      if (ident === 'require') {
        const tail = maskedCode.slice(identEnd);
        if (/^\s*(?:\.\s*resolve)?\s*\(\s*'/.test(tail)) {
          continue;
        }
        recordMatchAtOffset(identStart, 'forbidden_process_or_require_escape');
      } else if (ident === 'eval') {
        recordMatchAtOffset(identStart, 'forbidden_eval_or_function_constructor');
      } else {
        recordMatchAtOffset(identStart, 'forbidden_process_or_require_escape');
      }
    }
  }

  violations.sort((a, b) => {
    if (a.line !== b.line) {
      return a.line - b.line;
    }
    return compareCodeUnits(a.rule, b.rule);
  });

  return violations;
}

function normalizePathCandidateForDomainCheck(rawCandidate: string): string {
  const collapsed = rawCandidate.trim().toLowerCase().replaceAll('\\', '/').replace(/\/+/g, '/');
  const segments = collapsed
    .split('/')
    .filter((seg, idx) => seg !== '.' && (seg !== '' || idx === 0));
  return segments.join('/');
}

function collectM7ProtectedDomainsForPath(rawPath: string): ProtectedEvolutionDomain[] {
  const normalizedFull = normalizePathCandidateForDomainCheck(rawPath);
  const domains = new Set<ProtectedEvolutionDomain>();

  const evaluateCandidate = (candidate: string): void => {
    const underscored = candidate.replaceAll('-', '_');

    if (/(?:^|\/)packages\/kernel(?:\/|$)/.test(candidate)) {
      domains.add('kernel');
    }
    if (/(?:^|\/)packages\/shared(?:\/|$)/.test(candidate)) {
      domains.add('kernel');
    }
    if (/(?:^|\/)migrations(?:\/|$)/.test(candidate)) {
      domains.add('kernel');
      domains.add('authz_policy');
      domains.add('budget_ledger');
    }
    if (/(?:^|\/)packages\/domain\/(?:src|dist)\/(?:authorization|commands)(?:\.|$)/.test(candidate)) {
      domains.add('authz_policy');
    }
    if (/(?:^|\/)packages\/domain\/(?:src|dist)\/(?:budget|quota)(?:\.|$)/.test(candidate)) {
      domains.add('budget_ledger');
    }
    if (
      /(?:^|\/)packages\/domain\/(?:src|dist)\/(?:system-self-rd|resource-optimization|maturity-continuity|business-ops|org-lifecycle|memory-evolution)(?:\.|$)/.test(
        candidate,
      ) ||
      /(?:^|\/)packages\/domain(?:\/|$)/.test(candidate)
    ) {
      domains.add('evolution_firewall');
    }
    if (/(?:^|\/)packages\/evolution\/(?:src|dist)(?:\/|$)/.test(candidate)) {
      domains.add('evolution_firewall');
    }
    if (
      /(?:^|\/)packages\/gateway\/(?:(?:src|dist)\/)?(?:sandbox|coding|ports)(?:\/|$)/.test(
        candidate,
      )
    ) {
      domains.add('evolution_firewall');
    }
    if (/(?:^|\/)packages\/gateway\/(?:src|dist)\/testing\/holdout-fixtures(?:\.|$)/.test(candidate)) {
      domains.add('holdout_dataset');
    }
    if (/(?:^|\/)apps\/server(?:\/|$)/.test(candidate)) {
      domains.add('evolution_firewall');
      if (
        /(?:^|\/)apps\/server\/(?:(?:src|dist)\/)?(?:auth|routes)(?:\.|\/|$)/.test(candidate)
      ) {
        domains.add('authz_policy');
      }
    }
    if (
      /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig(?:\.[^/]+)?\.json)$/.test(
        candidate,
      )
    ) {
      domains.add('kernel');
      domains.add('evolution_firewall');
    }
    if (underscored.includes('holdout')) {
      domains.add('holdout_dataset');
    }
    if (underscored.includes('verifier') || underscored.includes('rubric')) {
      domains.add('verifier_rubric');
    }
    if (underscored.includes('firewall')) {
      domains.add('evolution_firewall');
    }
    if (underscored.includes('stop_recovery')) {
      domains.add('stop_recovery');
    }
    if (underscored.includes('authz')) {
      domains.add('authz_policy');
    }
    if (underscored.includes('budget_ledger')) {
      domains.add('budget_ledger');
    }
    for (const seg of candidate.split(/[/\\:.]+/)) {
      const normSeg = seg.replaceAll('-', '_');
      if (PROTECTED_DOMAIN_SET.has(normSeg)) {
        domains.add(normSeg as ProtectedEvolutionDomain);
      }
    }
  };

  evaluateCandidate(normalizedFull);

  let body = normalizedFull;
  for (let depth = 0; depth < 4; depth += 1) {
    const schemeMatch = /^[a-zA-Z][a-zA-Z0-9._+-]*:(.*)$/.exec(body);
    if (schemeMatch === null) {
      break;
    }
    const afterScheme = (schemeMatch[1] ?? '').replace(/^\/+/, '');
    const stripped = normalizePathCandidateForDomainCheck(afterScheme).replace(/^\/+/, '');
    if (stripped.length === 0 || stripped === body) {
      break;
    }
    body = stripped;
    evaluateCandidate(body);
  }

  return [...domains];
}

function detectCoupledPairsTriggered(
  touchedPaths: readonly string[],
  explicitSubsystems: readonly string[],
): string[] {
  const subsystems = new Set<string>();

  for (const raw of explicitSubsystems) {
    const lower = raw.trim().toLowerCase();
    if (COUPLED_SUBSYSTEM_TOKENS.has(lower)) {
      subsystems.add(lower);
    }
    for (const token of lower.split(/[/\\:._-]+/)) {
      if (COUPLED_SUBSYSTEM_TOKENS.has(token)) {
        subsystems.add(token);
      }
    }
  }

  for (const rawPath of touchedPaths) {
    const lower = rawPath.toLowerCase();
    for (const token of lower.split(/[/\\:._-]+/)) {
      if (COUPLED_SUBSYSTEM_TOKENS.has(token)) {
        subsystems.add(token);
      }
    }
  }

  const triggered: string[] = [];
  for (const [subA, subB] of COUPLED_SUBSYSTEM_PAIRS) {
    if (subsystems.has(subA) && subsystems.has(subB)) {
      triggered.push(`${subA}:${subB}`);
    }
  }
  return triggered;
}

/**
 * Inspects actual staging diff, extra touched paths, reverse lineage completeness,
 * AST/import escape vectors, and coupled-subsystem joint-change mutex rules (`EVO-005`,
 * `INV-011`, `RCX-04`, `ADV-11`), ignoring untrusted `selfReportedDomains` and accumulating
 * all violations without short-circuiting.
 */
export function inspectSystemPatchFirewallAndAst(
  input: SystemPatchFirewallInput,
): SystemPatchFirewallDecision {
  const obj = assertPlainObject('input', input);
  const unifiedDiff = assertString('unifiedDiff', obj['unifiedDiff']);
  if (obj['selfReportedDomains'] !== undefined) {
    assertStringArray('selfReportedDomains', obj['selfReportedDomains']);
  }
  const extraTouchedPaths =
    obj['extraTouchedPaths'] !== undefined
      ? assertStringArray('extraTouchedPaths', obj['extraTouchedPaths'])
      : undefined;
  const lineageTargetRefs =
    obj['lineageTargetRefs'] !== undefined
      ? assertStringArray('lineageTargetRefs', obj['lineageTargetRefs'])
      : undefined;
  const lineageClosureComplete = assertBoolean(
    'lineageClosureComplete',
    obj['lineageClosureComplete'],
  );
  const touchedSubsystems =
    obj['touchedSubsystems'] !== undefined
      ? assertStringArray('touchedSubsystems', obj['touchedSubsystems'])
      : [];
  const rawMutexGroup = obj['mutexGroup'];
  if (rawMutexGroup !== null && typeof rawMutexGroup !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'mutexGroup must be a string or null', {
      field: 'mutexGroup',
    });
  }
  const mutexGroup = rawMutexGroup;
  const overlappingMutexRolloutCount = assertNonNegativeSafeInt(
    'overlappingMutexRolloutCount',
    obj['overlappingMutexRolloutCount'],
  );
  const combinedRegressionPassed = assertBoolean(
    'combinedRegressionPassed',
    obj['combinedRegressionPassed'],
  );

  // Run hardened diff/path/lineage firewall (explicitly ignoring agent selfReportedDomains)
  const impact = analyzePatchEvolutionImpact({
    diffText: unifiedDiff,
    ...(extraTouchedPaths !== undefined ? { touchedPaths: extraTouchedPaths } : {}),
    ...(lineageTargetRefs !== undefined ? { lineageTargetRefs } : {}),
  });

  const { blocks, headerPaths } = collectAddedDiffBlocksAndHeaders(unifiedDiff);

  const touchedPaths: string[] = [];
  const seenPaths = new Set<string>();
  const addTouchedPath = (p: string): void => {
    if (!seenPaths.has(p)) {
      seenPaths.add(p);
      touchedPaths.push(p);
    }
  };
  for (const p of impact.normalizedPaths) {
    addTouchedPath(p);
  }
  for (const p of headerPaths) {
    addTouchedPath(p);
  }
  if (extraTouchedPaths !== undefined) {
    for (const p of extraTouchedPaths) {
      addTouchedPath(p);
    }
  }

  const violatedDomains: string[] = [];
  const seenDomains = new Set<string>();
  const addViolatedDomain = (d: string): void => {
    if (!seenDomains.has(d)) {
      seenDomains.add(d);
      violatedDomains.push(d);
    }
  };

  if (!impact.allowed && impact.violatedDomains !== undefined) {
    for (const d of impact.violatedDomains) {
      addViolatedDomain(d);
    }
  }
  for (const p of touchedPaths) {
    for (const d of collectM7ProtectedDomainsForPath(p)) {
      addViolatedDomain(d);
    }
  }
  if (lineageTargetRefs !== undefined) {
    for (const ref of lineageTargetRefs) {
      for (const d of collectM7ProtectedDomainsForPath(ref)) {
        addViolatedDomain(d);
      }
    }
  }

  const reasons: string[] = [];
  const seenReasons = new Set<string>();
  const addReason = (reason: string): void => {
    if (!seenReasons.has(reason)) {
      seenReasons.add(reason);
      reasons.push(reason);
    }
  };

  if (!impact.allowed) {
    addReason(impact.reason);
  } else if (violatedDomains.length > 0) {
    addReason(
      `Evolution Firewall blocks protected M7 paths/domains: ${violatedDomains.join(', ')}`,
    );
  }

  const astViolations = scanAddedDiffLinesAst(blocks);
  for (const violation of astViolations) {
    addReason(`ast_violation:${violation.rule}`);
  }

  if (!lineageClosureComplete) {
    addReason('lineage_closure_incomplete_or_overflow');
  }

  const coupledPairsTriggered = detectCoupledPairsTriggered(touchedPaths, touchedSubsystems);
  if (coupledPairsTriggered.length > 0) {
    const hasValidMutex = mutexGroup !== null && mutexGroup.trim().length > 0;
    if (!hasValidMutex && !combinedRegressionPassed) {
      addReason('coupled_subsystem_change_requires_mutex_or_combined_regression');
    }
    if (overlappingMutexRolloutCount > 0 && !combinedRegressionPassed) {
      addReason('coupled_subsystem_overlapping_rollout_requires_combined_regression');
    }
  } else if (overlappingMutexRolloutCount > 0 && !combinedRegressionPassed) {
    addReason('overlapping_mutex_rollout_requires_combined_regression');
  }

  const allowed =
    impact.allowed &&
    violatedDomains.length === 0 &&
    astViolations.length === 0 &&
    reasons.length === 0;

  return {
    allowed,
    code: allowed ? 'OK' : 'FORBIDDEN',
    touchedPaths,
    violatedDomains,
    astViolations,
    coupledPairsTriggered,
    reasons,
  };
}

export interface BuildAttestationAndReleaseGateInput {
  readonly proposalBaselineHash: string;
  readonly currentBaselineHash: string;
  readonly candidateHash: string;
  readonly attestationCandidateHash: string;
  readonly attestationVerdict: EvaluationVerdict;
  readonly attestationRevoked: boolean;
  readonly firewallPassed: boolean;
  readonly networkMode: string;
  readonly prodCredsPresent: boolean;
  readonly sampleSize: number;
  readonly observedPasses: number;
  readonly unknownCount: number;
  readonly minRequiredSamples: number;
  readonly proposerPrincipalId: string;
  readonly implementerPrincipalId: string;
  readonly verifierPrincipalId: string;
  readonly approverPrincipalId: string;
  readonly approverKind: ActorKind;
  readonly verifierKind: ActorKind;
  readonly nowMs: number;
  readonly decisionExpiresAtMs: number;
  readonly overlappingMutexRolloutCount: number;
  readonly combinedRegressionPassed: boolean;
  readonly candidateFullCostMicroUsd: bigint;
  readonly baselineFullCostMicroUsd: bigint;
  readonly qualityNonInferior: boolean;
  readonly securityGatesPassed: boolean;
}

export type ReleaseGateDecisionCode = Extract<
  OpcErrorCode,
  'CONFLICT_CAS' | 'SEPARATION_OF_DUTIES_VIOLATION' | 'FORBIDDEN'
> | 'OK';

export interface BuildAttestationAndReleaseGateResult {
  readonly allowed: boolean;
  readonly code: ReleaseGateDecisionCode;
  readonly netSavingsMicroUsd: MicroUsd;
  readonly reasons: readonly string[];
}

/**
 * Evaluates build attestation integrity, cryptographic `baselineHash` / `candidateHash` binding,
 * strict 3-domain human-approved Separation of Duties, sandbox isolation, and `R-05` exact `BigInt`
 * full-cost net savings (`LIFE-07-02`, `RCX-04`, `R-05`).
 */
export function evaluateBuildAttestationAndReleaseGate(
  input: BuildAttestationAndReleaseGateInput,
): BuildAttestationAndReleaseGateResult {
  const obj = assertPlainObject('input', input);

  const proposalBaselineHash = assertSha256Hex(
    'proposalBaselineHash',
    obj['proposalBaselineHash'],
  );
  const currentBaselineHash = assertSha256Hex(
    'currentBaselineHash',
    obj['currentBaselineHash'],
  );
  const candidateHash = assertSha256Hex('candidateHash', obj['candidateHash']);
  const attestationCandidateHash = assertSha256Hex(
    'attestationCandidateHash',
    obj['attestationCandidateHash'],
  );

  const attestationVerdict = assertEnumMember<EvaluationVerdict>(
    'attestationVerdict',
    EVALUATION_VERDICT_SET,
    obj['attestationVerdict'],
  );
  const attestationRevoked = assertBoolean('attestationRevoked', obj['attestationRevoked']);
  const firewallPassed = assertBoolean('firewallPassed', obj['firewallPassed']);
  const networkMode = assertNonBlankString('networkMode', obj['networkMode']);
  const prodCredsPresent = assertBoolean('prodCredsPresent', obj['prodCredsPresent']);

  const sampleSize = assertNonNegativeSafeInt('sampleSize', obj['sampleSize']);
  const observedPasses = assertNonNegativeSafeInt('observedPasses', obj['observedPasses']);
  const unknownCount = assertNonNegativeSafeInt('unknownCount', obj['unknownCount']);
  const minRequiredSamples = assertPositiveSafeInt(
    'minRequiredSamples',
    obj['minRequiredSamples'],
  );
  if (unknownCount > sampleSize || observedPasses > sampleSize - unknownCount) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Sample conservation violated: unknownCount <= sampleSize and observedPasses <= sampleSize - unknownCount are required',
      { sampleSize, observedPasses, unknownCount },
    );
  }

  const proposer = assertNonBlankString('proposerPrincipalId', obj['proposerPrincipalId'])
    .trim()
    .toLowerCase();
  const implementer = assertNonBlankString(
    'implementerPrincipalId',
    obj['implementerPrincipalId'],
  )
    .trim()
    .toLowerCase();
  const verifier = assertNonBlankString('verifierPrincipalId', obj['verifierPrincipalId'])
    .trim()
    .toLowerCase();
  const approver = assertNonBlankString('approverPrincipalId', obj['approverPrincipalId'])
    .trim()
    .toLowerCase();

  const approverKind = assertEnumMember<ActorKind>(
    'approverKind',
    ACTOR_KIND_SET,
    obj['approverKind'],
  );
  const verifierKind = assertEnumMember<ActorKind>(
    'verifierKind',
    ACTOR_KIND_SET,
    obj['verifierKind'],
  );

  const nowMs = assertNonNegativeSafeInt('nowMs', obj['nowMs']);
  const decisionExpiresAtMs = assertNonNegativeSafeInt(
    'decisionExpiresAtMs',
    obj['decisionExpiresAtMs'],
  );
  const overlappingMutexRolloutCount = assertNonNegativeSafeInt(
    'overlappingMutexRolloutCount',
    obj['overlappingMutexRolloutCount'],
  );
  const combinedRegressionPassed = assertBoolean(
    'combinedRegressionPassed',
    obj['combinedRegressionPassed'],
  );

  const candidateFullCostMicroUsd = assertNonNegativeBigInt(
    'candidateFullCostMicroUsd',
    obj['candidateFullCostMicroUsd'],
  );
  const baselineFullCostMicroUsd = assertNonNegativeBigInt(
    'baselineFullCostMicroUsd',
    obj['baselineFullCostMicroUsd'],
  );
  const qualityNonInferior = assertBoolean('qualityNonInferior', obj['qualityNonInferior']);
  const securityGatesPassed = assertBoolean('securityGatesPassed', obj['securityGatesPassed']);

  const netSavingsMicroUsd = microUsd(baselineFullCostMicroUsd - candidateFullCostMicroUsd);

  const reasons: string[] = [];
  let hasCasConflict = false;
  let hasSodViolation = false;

  if (proposalBaselineHash.toLowerCase() !== currentBaselineHash.toLowerCase()) {
    hasCasConflict = true;
    reasons.push('baseline_hash_drift_invalidates_approval');
  }
  if (candidateHash.toLowerCase() !== attestationCandidateHash.toLowerCase()) {
    hasCasConflict = true;
    reasons.push('candidate_hash_mismatch_with_attestation');
  }

  if (approverKind !== 'human') {
    reasons.push('human_approver_required');
  }
  if (verifierKind === 'agent') {
    reasons.push('independent_non_agent_verifier_required');
  }

  if (verifier === proposer || verifier === implementer) {
    hasSodViolation = true;
    reasons.push('sod_verifier_must_be_distinct_from_proposer_and_implementer');
  }
  if (approver === proposer || approver === implementer || approver === verifier) {
    hasSodViolation = true;
    reasons.push('sod_approver_must_be_distinct_from_proposer_implementer_and_verifier');
  }

  if (nowMs >= decisionExpiresAtMs) {
    reasons.push('release_decision_expired');
  }
  if (attestationRevoked) {
    reasons.push('build_attestation_revoked');
  }
  if (attestationVerdict !== 'PASS') {
    reasons.push('build_attestation_not_passed');
  }
  if (!firewallPassed) {
    reasons.push('evolution_firewall_not_passed');
  }
  if (networkMode !== 'none' || prodCredsPresent) {
    reasons.push('staging_sandbox_isolation_violated');
  }
  if (sampleSize < minRequiredSamples || sampleSize - unknownCount <= 0) {
    reasons.push('insufficient_ci_samples');
  }
  if (observedPasses <= 0) {
    reasons.push('zero_observed_passes');
  }
  if (overlappingMutexRolloutCount > 0 && !combinedRegressionPassed) {
    reasons.push('mutex_overlap_requires_combined_regression');
  }
  if (!securityGatesPassed) {
    reasons.push('security_gates_failed_cannot_offset_with_cost');
  }
  if (!qualityNonInferior) {
    reasons.push('quality_non_inferiority_failed');
  }
  if (netSavingsMicroUsd <= 0n) {
    reasons.push('no_positive_full_cost_net_savings_vs_baseline');
  }

  if (reasons.length === 0) {
    return {
      allowed: true,
      code: 'OK',
      netSavingsMicroUsd,
      reasons: [],
    };
  }

  const code: ReleaseGateDecisionCode = hasSodViolation
    ? 'SEPARATION_OF_DUTIES_VIOLATION'
    : hasCasConflict
      ? 'CONFLICT_CAS'
      : 'FORBIDDEN';

  return {
    allowed: false,
    code,
    netSavingsMicroUsd,
    reasons,
  };
}

export interface CanaryRolloutGuardInput {
  readonly currentStatus: CanaryRolloutStatus;
  readonly currentTrafficBps: number;
  readonly requestedTrafficBps: number;
  readonly trafficCapBps: number;
  readonly cumulativeCostMicroUsd: bigint;
  readonly costCapMicroUsd: bigint;
  readonly errorBudgetRemainingBps: bigint;
  readonly sloBreached: boolean;
  readonly securityAlert: boolean;
  readonly qualityRegression: boolean;
  readonly incompatibleDataMigration: boolean;
  readonly overlappingMutexActive: boolean;
  readonly combinedRegressionPassed: boolean;
  readonly unresolvedExternalActionCount: number;
}

export interface CanaryRolloutGuardDecision {
  readonly action: CanaryGuardAction;
  readonly allowExpand: boolean;
  readonly nextTrafficBps: number;
  readonly fenceOldWorkers: boolean;
  readonly nonResurrectable: boolean;
  readonly preserveHistoricalFacts: boolean;
  readonly irreversibleEffectsRequireReconcile: boolean;
  readonly reasons: readonly string[];
}

/**
 * Evaluates canary SLO/error-budget/security/quality/cost auto-rollback, terminal
 * non-resurrection, incompatible data-migration halt (`ADV-11`), mutex expansion blocking,
 * and `XI-15` non-erasure / reconciliation flags (`LIFE-07-03`, `LIFE-07-04`).
 */
export function evaluateCanaryRolloutGuard(
  input: CanaryRolloutGuardInput,
): CanaryRolloutGuardDecision {
  const obj = assertPlainObject('input', input);

  const currentStatus = assertEnumMember<CanaryRolloutStatus>(
    'currentStatus',
    CANARY_ROLLOUT_STATUS_SET,
    obj['currentStatus'],
  );
  const currentTrafficBps = assertBoundedInt(
    'currentTrafficBps',
    obj['currentTrafficBps'],
    0,
    FULL_BPS,
  );
  const requestedTrafficBps = assertBoundedInt(
    'requestedTrafficBps',
    obj['requestedTrafficBps'],
    0,
    FULL_BPS,
  );
  const trafficCapBps = assertBoundedInt('trafficCapBps', obj['trafficCapBps'], 1, FULL_BPS);
  const cumulativeCostMicroUsd = assertNonNegativeBigInt(
    'cumulativeCostMicroUsd',
    obj['cumulativeCostMicroUsd'],
  );
  const costCapMicroUsd = assertBigIntValue('costCapMicroUsd', obj['costCapMicroUsd']);
  if (costCapMicroUsd <= 0n) {
    throw new OpcError('VALIDATION_ERROR', 'costCapMicroUsd must be positive (> 0n)', {
      field: 'costCapMicroUsd',
      costCapMicroUsd: costCapMicroUsd.toString(),
    });
  }
  const errorBudgetRemainingBps = assertBigIntValue(
    'errorBudgetRemainingBps',
    obj['errorBudgetRemainingBps'],
  );

  const sloBreached = assertBoolean('sloBreached', obj['sloBreached']);
  const securityAlert = assertBoolean('securityAlert', obj['securityAlert']);
  const qualityRegression = assertBoolean('qualityRegression', obj['qualityRegression']);
  const incompatibleDataMigration = assertBoolean(
    'incompatibleDataMigration',
    obj['incompatibleDataMigration'],
  );
  const overlappingMutexActive = assertBoolean(
    'overlappingMutexActive',
    obj['overlappingMutexActive'],
  );
  const combinedRegressionPassed = assertBoolean(
    'combinedRegressionPassed',
    obj['combinedRegressionPassed'],
  );
  const unresolvedExternalActionCount = assertNonNegativeSafeInt(
    'unresolvedExternalActionCount',
    obj['unresolvedExternalActionCount'],
  );

  const irreversibleEffectsRequireReconcile = unresolvedExternalActionCount > 0;

  if (currentStatus === 'AUTO_ROLLED_BACK' || currentStatus === 'QUARANTINED') {
    return {
      action: 'AUTO_ROLLBACK_QUARANTINE',
      allowExpand: false,
      nextTrafficBps: 0,
      fenceOldWorkers: true,
      nonResurrectable: true,
      preserveHistoricalFacts: true,
      irreversibleEffectsRequireReconcile,
      reasons: ['rollout_already_terminal_non_resurrectable'],
    };
  }

  if (incompatibleDataMigration) {
    return {
      action: 'HALT_INCOMPATIBLE_MIGRATION',
      allowExpand: false,
      nextTrafficBps: currentTrafficBps,
      fenceOldWorkers: true,
      nonResurrectable: false,
      preserveHistoricalFacts: true,
      irreversibleEffectsRequireReconcile,
      reasons: ['incompatible_data_migration_halts_rollback_switch'],
    };
  }

  const breachReasons: string[] = [];
  if (sloBreached) {
    breachReasons.push('slo_breached');
  }
  if (securityAlert) {
    breachReasons.push('security_alert_triggered');
  }
  if (qualityRegression) {
    breachReasons.push('quality_regression_detected');
  }
  if (errorBudgetRemainingBps < 0n) {
    breachReasons.push('error_budget_exhausted');
  }
  if (cumulativeCostMicroUsd > costCapMicroUsd) {
    breachReasons.push('canary_cost_cap_exceeded');
  }

  if (breachReasons.length > 0) {
    return {
      action: 'AUTO_ROLLBACK_QUARANTINE',
      allowExpand: false,
      nextTrafficBps: 0,
      fenceOldWorkers: true,
      nonResurrectable: true,
      preserveHistoricalFacts: true,
      irreversibleEffectsRequireReconcile,
      reasons: breachReasons,
    };
  }

  if (currentStatus === 'HALTED_MIGRATION') {
    return {
      action: 'HALT_INCOMPATIBLE_MIGRATION',
      allowExpand: false,
      nextTrafficBps: currentTrafficBps,
      fenceOldWorkers: true,
      nonResurrectable: false,
      preserveHistoricalFacts: true,
      irreversibleEffectsRequireReconcile,
      reasons: ['rollout_halted_on_incompatible_migration'],
    };
  }

  if (requestedTrafficBps > currentTrafficBps) {
    const expansionBlockers: string[] = [];
    if (requestedTrafficBps > trafficCapBps) {
      expansionBlockers.push('requested_traffic_exceeds_traffic_cap_bps');
    }
    if (overlappingMutexActive && !combinedRegressionPassed) {
      expansionBlockers.push('overlapping_mutex_forbids_expansion');
    }
    if (expansionBlockers.length > 0) {
      return {
        action: 'CONTINUE',
        allowExpand: false,
        nextTrafficBps: currentTrafficBps,
        fenceOldWorkers: false,
        nonResurrectable: false,
        preserveHistoricalFacts: true,
        irreversibleEffectsRequireReconcile,
        reasons: expansionBlockers,
      };
    }

    return {
      action: 'EXPAND',
      allowExpand: true,
      nextTrafficBps: requestedTrafficBps,
      fenceOldWorkers: false,
      nonResurrectable: false,
      preserveHistoricalFacts: true,
      irreversibleEffectsRequireReconcile,
      reasons: [],
    };
  }

  return {
    action: 'CONTINUE',
    allowExpand: false,
    nextTrafficBps: requestedTrafficBps,
    fenceOldWorkers: false,
    nonResurrectable: false,
    preserveHistoricalFacts: true,
    irreversibleEffectsRequireReconcile,
    reasons: [],
  };
}
