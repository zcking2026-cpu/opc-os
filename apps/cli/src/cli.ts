import { randomUUID } from 'node:crypto';
import {
  ATTENTION_ITEM_STATUSES,
  CAPABILITY_KINDS,
  CHANGE_PROPOSAL_STATUSES,
  COMMITMENT_STATUSES,
  EPISTEMIC_TYPES,
  EXPERIMENT_STATUSES,
  MEMORY_KINDS,
  MEMORY_STATUSES,
  PRODUCT_STATUSES,
  PROJECT_STATUSES,
  REPLAY_MODES,
  type AttentionItemStatus,
  type CapabilityKind,
  type ChangeProposalStatus,
  type CommitmentStatus,
  type EpistemicType,
  type ExperimentStatus,
  type MemoryKind,
  type MemoryStatus,
  type ProductStatus,
  type ProjectStatus,
  type ReplayMode,
} from '@opc/domain';
import {
  evaluateExperimentReport,
  listCapabilities,
  listChangeProposals,
  listExperiments,
  listMemories,
  proposeMemory,
  publishCapability,
  quarantineOrRevokeCapability,
  queryHybridRag,
  revokeMemoryOrSource,
} from '@opc/evolution';
import {
  DeterministicEmbeddingProvider,
  LocalArtifactStore,
  type EmbeddingProviderPort,
} from '@opc/gateway';
import {
  CommandBus,
  EXECUTION_TIERS,
  bootstrapCompany,
  createTask,
  getQuotaOverview,
  rearmCompany,
  resolveBearerToken,
  setQuotaPolicy,
  stopCompany,
  type ExecutionTier,
  type QuotaOverview,
  type ResolvedBearerIdentity,
} from '@opc/kernel';
import {
  createVerifiedBackupSnapshot,
  evaluateArtifactGcPlan,
  executeDisasterRecoveryDrill,
  getAttentionInbox,
  getRevenueFiveStateSummary,
  listCustomerCommitments,
  listInitiativeMissions,
  listProducts,
  listProjects,
  listRecoveryDrills,
  runOfflineReplayDebug,
  scanProactiveUtcSlot,
} from '@opc/operations';
import {
  getOrgTree,
  installInitialOrgBlueprint,
  routeOrgRequest,
  transitionAgentLifecycle,
} from '@opc/org';
import {
  OpcError,
  backupSnapshotId,
  capabilityId,
  companyId,
  customerRefId,
  experimentId,
  memoryId,
  missionId,
  nonNegativeMicroUsd,
  orderRefId,
  orgId,
  principalId,
  productId,
  serviceContractId,
  taskId,
  type OpcErrorCode,
} from '@opc/shared';
import type { Pool } from 'pg';

export interface CliDeps {
  readonly pool: Pool;
  readonly bus?: CommandBus;
  readonly defaultToken?: string;
  readonly serverUrl?: string;
  readonly embeddingProvider?: EmbeddingProviderPort;
  readonly artifactStore?: LocalArtifactStore;
}

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly data?: unknown;
}

export type QuotaShowResult = QuotaOverview;

const HELP_TEXT = [
  'OPC OS CLI (opc)',
  '',
  'Usage:',
  '  opc init --name <name> --cap-micro-usd <int> --max-agents <int> --max-requests <int> --max-queued <int> --max-wait-ms <int> [--company-id <uuid>] [--founder-name <name>] [--idempotency-key <key>]',
  '  opc quota show --token <bearer>',
  '  opc quota set --token <bearer> --expected-version <int> --max-agents <int> --max-requests <int> --max-queued <int> --max-wait-ms <int> [--approval-ref <ref>] [--idempotency-key <key>]',
  '  opc task create --token <bearer> --title <title> [--goal <text>] [--goal-ref <ref>] [--plan-ref <ref>] [--contract-ref <ref>] [--step-key <key>] [--step-title <title>] [--execution-tier <T0..T5>] [--idempotency-key <key>]',
  '  opc stop --token <bearer> [--reason <text>] [--idempotency-key <key>]',
  '  opc rearm --token <bearer> [--server-url <url>] --expected-stop-epoch <int> [--expected-recovery-epoch <int>] --approval-ref <ref> [--reconciliation-inventory-ref <ref>] [--reason <text>] [--idempotency-key <key>]',
  '  opc org install-blueprint --token <bearer> [--idempotency-key <key>]',
  '  opc org tree --token <bearer>',
  '  opc org route --token <bearer> --task-id <uuid> --source-org-id <uuid> (--capability-ref <ref> | --service-contract-id <uuid> | --target-org-id <uuid>) --purpose <text> [--return-to-org-id <uuid>] [--return-to-principal-id <uuid>] [--data-return-scope <a,b>] [--request-direct-call] [--estimated-cost-micro-usd <int>] [--service-version <int>] [--target-recipient-principal-id <uuid>] [--idempotency-key <key>]',
  '  opc hr retire [<agentId>] [--agent-id <uuid>] --token <bearer> [--expected-version <int>] [--unknown-dependencies <int>] [--reason <text>] [--idempotency-key <key>]',
  '  opc memory list --token <bearer> [--server-url <url>] [--scope <scope>] [--fact-key <key>] [--purpose <purpose>] [--kind <kind>] [--status <status>] [--limit <n>]',
  '  opc memory propose --token <bearer> [--server-url <url>] --scope <scope> [--fact-key <key>] --purpose <purpose> --kind <kind> --epistemic-type <type> --title <title> --content <text> --source <sourceRef> [--rights <rightsRef>] [--memory-id <uuid>] [--idempotency-key <key>]',
  '  opc memory rag --token <bearer> [--server-url <url>] --query <text> [--limit <n>] [--purpose <purpose>] [--scope <scope>]',
  '  opc memory revoke --token <bearer> [--server-url <url>] (--memory-id <uuid> | --source <sourceRef>) --reason <reason> [--idempotency-key <key>]',
  '  opc capability list --token <bearer> [--server-url <url>] [--kind <kind>] [--enabled-only]',
  '  opc capability publish --token <bearer> [--server-url <url>] --capability-id <uuid> --version-id <uuid> [--target-status <CANARY|ACTIVE>] [--reason <reason>] [--idempotency-key <key>]',
  '  opc capability quarantine --token <bearer> [--server-url <url>] --capability-id <uuid> --reason <reason> [--action <QUARANTINE|REVOKE>] [--version-id <uuid>] [--idempotency-key <key>]',
  '  opc evolution proposals --token <bearer> [--server-url <url>] [--status <status>] [--limit <n>]',
  '  opc evolution experiments --token <bearer> [--server-url <url>] [--status <status>] [--limit <n>]',
  '  opc evolution report --token <bearer> [--server-url <url>] --experiment-id <uuid>',
  '  opc business projects --token <bearer> [--server-url <url>] [--state <status>] [--limit <n>]',
  '  opc business products --token <bearer> [--server-url <url>] [--state <status>] [--limit <n>]',
  '  opc business commitments --token <bearer> [--server-url <url>] [--customer-id <uuid>] [--product-id <uuid>] [--order-id <uuid>] [--state <status>] [--limit <n>]',
  '  opc business revenue --token <bearer> [--server-url <url>] [--currency <ISO>] [--filter-to-currency] [--require-single-currency] [--order-id <uuid>]',
  '  opc proactive missions --token <bearer> [--server-url <url>] [--mission-id <uuid>] [--enabled] [--limit <n>]',
  '  opc proactive scan --token <bearer> [--server-url <url>] --mission-id <uuid> [--now-iso <iso>] [--idempotency-key <key>]',
  '  opc proactive inbox --token <bearer> [--server-url <url>] [--recipient-id <uuid>] [--status <status>] [--category <cat>] [--include-silenced] [--limit <n>]',
  '  opc replay run --token <bearer> [--server-url <url>] [--mode <OFFLINE_REPLAY|INSPECT>] [--from-iso <iso>] [--event-cutoff-iso <iso>] [--target-principal-id <uuid>] [--limit <n>]',
  '  opc dr backup --token <bearer> [--server-url <url>] [--artifact-dir <dir>] [--logical-id-prefix <prefix>] [--idempotency-key <key>]',
  '  opc dr drill --token <bearer> [--server-url <url>] --backup-snapshot-id <uuid> --external-anchor-epoch <int> --reconciliation-inventory-ref <ref> [--approval-ref <ref>] [--no-fence-old-site] [--artifact-dir <dir>] [--idempotency-key <key>]',
  '  opc dr drills --token <bearer> [--server-url <url>] [--backup-snapshot-id <uuid>] [--verdict <REARM_CANDIDATE|KEEP_STOPPED>] [--limit <n>]',
  '  opc dr gc --token <bearer> [--server-url <url>] [--artifact-dir <dir>] [--limit <n>]',
  '',
].join('\n');

function parseFlags(
  tokens: readonly string[],
  allowedFlags: ReadonlySet<string>,
  booleanFlags: ReadonlySet<string> = new Set(),
): ReadonlyMap<string, string> {
  const flags = new Map<string, string>();
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (!token.startsWith('--')) {
      throw new OpcError('VALIDATION_ERROR', `Unexpected positional argument: ${token}`);
    }
    const eqIndex = token.indexOf('=');
    let name: string;
    let value: string;
    if (eqIndex !== -1) {
      name = token.slice(2, eqIndex);
      value = token.slice(eqIndex + 1);
    } else {
      name = token.slice(2);
      const next = tokens[i + 1];
      if (booleanFlags.has(name)) {
        if (
          next !== undefined &&
          !next.startsWith('--') &&
          (next === 'true' || next === 'false' || next === '1' || next === '0')
        ) {
          value = next;
          i += 1;
        } else {
          value = 'true';
        }
      } else {
        if (next === undefined || next.startsWith('--')) {
          throw new OpcError('VALIDATION_ERROR', `Missing value for flag --${name}`);
        }
        value = next;
        i += 1;
      }
    }

    if (!allowedFlags.has(name)) {
      throw new OpcError('VALIDATION_ERROR', `Unknown flag --${name}`);
    }
    if (flags.has(name)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate flag --${name}`);
    }
    flags.set(name, value);
  }
  return flags;
}

function requireStringFlag(flags: ReadonlyMap<string, string>, name: string): string {
  const value = flags.get(name);
  if (value === undefined || value.trim().length === 0) {
    throw new OpcError('VALIDATION_ERROR', `Missing required flag --${name}`);
  }
  return value.trim();
}

function optionalStringFlag(flags: ReadonlyMap<string, string>, name: string): string | undefined {
  const value = flags.get(name);
  if (value === undefined) {
    return undefined;
  }
  if (value.trim().length === 0) {
    throw new OpcError('VALIDATION_ERROR', `Flag --${name} must not be empty`);
  }
  return value.trim();
}

function requireNonNegativeIntFlag(flags: ReadonlyMap<string, string>, name: string): number {
  const raw = requireStringFlag(flags, name);
  if (!/^\d+$/.test(raw)) {
    throw new OpcError('VALIDATION_ERROR', `Flag --${name} must be a non-negative integer`, {
      flag: name,
      value: raw,
    });
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new OpcError('VALIDATION_ERROR', `Flag --${name} is out of safe integer range`, {
      flag: name,
      value: raw,
    });
  }
  return num;
}

function requirePositiveIntFlag(flags: ReadonlyMap<string, string>, name: string): number {
  const num = requireNonNegativeIntFlag(flags, name);
  if (num < 1) {
    throw new OpcError('VALIDATION_ERROR', `Flag --${name} must be a positive integer`, {
      flag: name,
      value: num,
    });
  }
  return num;
}

function requireNonNegativeBigIntFlag(flags: ReadonlyMap<string, string>, name: string): bigint {
  const raw = requireStringFlag(flags, name);
  if (!/^\d+$/.test(raw)) {
    throw new OpcError('VALIDATION_ERROR', `Flag --${name} must be a non-negative integer`, {
      flag: name,
      value: raw,
    });
  }
  return BigInt(raw);
}

function optionalNonNegativeIntFlag(
  flags: ReadonlyMap<string, string>,
  name: string,
): number | undefined {
  if (!flags.has(name)) {
    return undefined;
  }
  return requireNonNegativeIntFlag(flags, name);
}

function optionalPositiveIntFlag(
  flags: ReadonlyMap<string, string>,
  name: string,
): number | undefined {
  if (!flags.has(name)) {
    return undefined;
  }
  return requirePositiveIntFlag(flags, name);
}

function optionalNonNegativeBigIntFlag(
  flags: ReadonlyMap<string, string>,
  name: string,
): bigint | undefined {
  if (!flags.has(name)) {
    return undefined;
  }
  return requireNonNegativeBigIntFlag(flags, name);
}

function optionalBooleanFlag(
  flags: ReadonlyMap<string, string>,
  name: string,
): boolean | undefined {
  const raw = flags.get(name);
  if (raw === undefined) {
    return undefined;
  }
  if (raw === 'true' || raw === '1') {
    return true;
  }
  if (raw === 'false' || raw === '0') {
    return false;
  }
  throw new OpcError('VALIDATION_ERROR', `Flag --${name} must be a boolean (true|false)`, {
    flag: name,
    value: raw,
  });
}

function optionalCsvListFlag(
  flags: ReadonlyMap<string, string>,
  name: string,
): readonly string[] | undefined {
  const raw = flags.get(name);
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return [];
  }
  const items = trimmed.split(',').map((part) => part.trim());
  if (items.some((part) => part.length === 0)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Flag --${name} must not contain empty comma-separated items`,
      { flag: name, value: raw },
    );
  }
  return items;
}

const KNOWN_OPC_ERROR_CODES: ReadonlySet<string> = new Set<OpcErrorCode>([
  'UNAUTHORIZED',
  'FORBIDDEN',
  'SEPARATION_OF_DUTIES_VIOLATION',
  'NOT_FOUND_OR_FORBIDDEN',
  'VALIDATION_ERROR',
  'CONFLICT_CAS',
  'IDEMPOTENCY_CONFLICT',
  'INVALID_STATE_TRANSITION',
  'COMPANY_STOPPED',
  'FENCING_EPOCH_STALE',
  'BUDGET_EXCEEDED',
  'QUOTA_EXCEEDED',
  'RESOURCE_BUSY',
  'UNKNOWN_EXTERNAL_EFFECT',
]);

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuidValue(raw: string, flagName: string): string {
  if (!UUID_REGEX.test(raw)) {
    throw new OpcError('VALIDATION_ERROR', `Flag --${flagName} must be a valid UUID`, {
      flag: flagName,
      value: raw,
    });
  }
  return raw;
}

function serializeCliJson(value: unknown, indent = 2): string {
  return `${JSON.stringify(
    value,
    (_key, v) => (typeof v === 'bigint' ? v.toString() : v),
    indent,
  )}\n`;
}

function resolveOptionalServerUrl(
  flags: ReadonlyMap<string, string>,
  deps: CliDeps,
): string | undefined {
  const raw =
    optionalStringFlag(flags, 'server-url') ??
    deps.serverUrl?.trim() ??
    process.env['OPC_SERVER_URL']?.trim();
  if (raw === undefined || raw.length === 0) {
    return undefined;
  }
  if (!/^https?:\/\/\S+$/i.test(raw)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid server URL: ${raw}`);
  }
  return raw.replace(/\/+$/, '');
}

function resolveRawBearerToken(
  flags: ReadonlyMap<string, string>,
  defaultToken: string | undefined,
): string {
  const rawToken = optionalStringFlag(flags, 'token') ?? defaultToken;
  if (rawToken === undefined || rawToken.trim().length === 0) {
    throw new OpcError('UNAUTHORIZED', 'Missing required --token');
  }
  return rawToken.trim();
}

async function callServerApi<T = unknown>(
  serverUrl: string,
  token: string,
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
): Promise<T> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
  };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`${serverUrl}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const errBody =
      typeof parsed === 'object' && parsed !== null && 'error' in parsed
        ? (parsed as {
            readonly error?: {
              readonly code?: unknown;
              readonly message?: unknown;
              readonly details?: unknown;
            };
          }).error
        : undefined;
    const rawCode = typeof errBody?.code === 'string' ? errBody.code : undefined;
    const msg =
      typeof errBody?.message === 'string'
        ? errBody.message
        : `HTTP ${response.status} ${response.statusText}`;
    if (rawCode !== undefined && KNOWN_OPC_ERROR_CODES.has(rawCode)) {
      const details =
        typeof errBody?.details === 'object' &&
        errBody.details !== null &&
        !Array.isArray(errBody.details)
          ? (errBody.details as Record<string, unknown>)
          : undefined;
      throw new OpcError(rawCode as OpcErrorCode, msg, details);
    }
    throw new Error(msg);
  }

  return parsed as T;
}

function assertCliEnum<T extends string>(
  raw: string,
  allowed: readonly T[],
  flagName: string,
): T {
  if (!allowed.includes(raw as T)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid --${flagName}: ${raw}`, {
      flag: flagName,
      value: raw,
      allowed,
    });
  }
  return raw as T;
}

async function resolveCliToken(
  pool: Pool,
  flags: ReadonlyMap<string, string>,
  defaultToken: string | undefined,
): Promise<ResolvedBearerIdentity> {
  const rawToken = resolveRawBearerToken(flags, defaultToken);
  const identity = await resolveBearerToken(pool, rawToken);
  if (identity === null) {
    throw new OpcError('UNAUTHORIZED', 'Invalid, revoked, or expired bearer token');
  }
  return identity;
}

function formatCliError(err: unknown): string {
  if (err instanceof OpcError) {
    return serializeCliJson(
      {
        error: {
          code: err.code,
          message: err.message,
          ...(err.details !== undefined ? { details: err.details } : {}),
        },
      },
      0,
    );
  }
  const message = err instanceof Error ? err.message : String(err);
  return serializeCliJson(
    {
      error: {
        code: 'CLI_ERROR',
        message,
      },
    },
    0,
  );
}

/**
 * Executes an `opc` CLI invocation deterministically without calling `process.exit()`.
 */
export async function runCli(argv: readonly string[], deps: CliDeps): Promise<CliResult> {
  try {
    if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
      return {
        exitCode: 0,
        stdout: `${HELP_TEXT}\n`,
        stderr: '',
      };
    }

    const bus = deps.bus ?? new CommandBus(deps.pool);
    const cmd = argv[0];

    if (cmd === 'init') {
      const flags = parseFlags(
        argv.slice(1),
        new Set([
          'company-id',
          'name',
          'founder-name',
          'cap-micro-usd',
          'max-agents',
          'max-requests',
          'max-queued',
          'max-wait-ms',
          'idempotency-key',
        ]),
      );

      const rawCompanyId = optionalStringFlag(flags, 'company-id');
      const founderName = optionalStringFlag(flags, 'founder-name');
      const result = await bootstrapCompany(deps.pool, {
        ...(rawCompanyId !== undefined ? { companyId: companyId(rawCompanyId) } : {}),
        companyName: requireStringFlag(flags, 'name'),
        ...(founderName !== undefined ? { founderName } : {}),
        capMicroUsd: nonNegativeMicroUsd(requireNonNegativeBigIntFlag(flags, 'cap-micro-usd')),
        quotaPolicy: {
          maxAgents: requireNonNegativeIntFlag(flags, 'max-agents'),
          maxRequests: requireNonNegativeIntFlag(flags, 'max-requests'),
          maxQueued: requireNonNegativeIntFlag(flags, 'max-queued'),
          maxWaitMs: requireNonNegativeIntFlag(flags, 'max-wait-ms'),
        },
        idempotencyKey: optionalStringFlag(flags, 'idempotency-key') ?? randomUUID(),
      });

      return {
        exitCode: 0,
        stdout: serializeCliJson(result),
        stderr: '',
        data: result,
      };
    }

    if (cmd === 'quota') {
      const sub = argv[1];
      if (sub === 'show') {
        const flags = parseFlags(argv.slice(2), new Set(['token']));
        const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);

        const execResult = await getQuotaOverview(bus, {
          companyId: auth.companyId,
          actorPrincipalId: auth.principalId,
        });

        return {
          exitCode: 0,
          stdout: serializeCliJson(execResult.result),
          stderr: '',
          data: execResult.result,
        };
      }

      if (sub === 'set') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'expected-version',
            'max-agents',
            'max-requests',
            'max-queued',
            'max-wait-ms',
            'approval-ref',
            'idempotency-key',
          ]),
        );
        const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
        const approvalRef = optionalStringFlag(flags, 'approval-ref');

        const execResult = await setQuotaPolicy(bus, {
          companyId: auth.companyId,
          actorPrincipalId: auth.principalId,
          expectedVersion: requirePositiveIntFlag(flags, 'expected-version'),
          maxAgents: requireNonNegativeIntFlag(flags, 'max-agents'),
          maxRequests: requireNonNegativeIntFlag(flags, 'max-requests'),
          maxQueued: requireNonNegativeIntFlag(flags, 'max-queued'),
          maxWaitMs: requireNonNegativeIntFlag(flags, 'max-wait-ms'),
          ...(approvalRef !== undefined ? { approvalRef } : {}),
          idempotencyKey: optionalStringFlag(flags, 'idempotency-key') ?? randomUUID(),
        });

        return {
          exitCode: 0,
          stdout: serializeCliJson(execResult.result),
          stderr: '',
          data: execResult.result,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown quota subcommand: ${String(sub)}`);
    }

    if (cmd === 'task') {
      const sub = argv[1];
      if (sub === 'create') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'title',
            'goal',
            'goal-ref',
            'plan-ref',
            'contract-ref',
            'step-key',
            'step-title',
            'execution-tier',
            'idempotency-key',
          ]),
        );
        const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
        const title = requireStringFlag(flags, 'title');
        const goal = optionalStringFlag(flags, 'goal');
        const goalRef = optionalStringFlag(flags, 'goal-ref');
        const planRef = optionalStringFlag(flags, 'plan-ref');
        const contractRef = optionalStringFlag(flags, 'contract-ref');
        const stepKey = optionalStringFlag(flags, 'step-key') ?? 'step-1';
        const stepTitle = optionalStringFlag(flags, 'step-title') ?? title;
        const rawTier = optionalStringFlag(flags, 'execution-tier') ?? 'T0';
        if (!EXECUTION_TIERS.includes(rawTier as ExecutionTier)) {
          throw new OpcError('VALIDATION_ERROR', `Invalid --execution-tier: ${rawTier}`);
        }
        const executionTier = rawTier as ExecutionTier;

        const metadata: Record<string, unknown> = {
          ...(goalRef !== undefined ? { goalRef } : {}),
          ...(planRef !== undefined ? { planRef } : {}),
          ...(contractRef !== undefined ? { contractRef } : {}),
        };
        const resolvedGoal = goal ?? goalRef;

        const execResult = await createTask(bus, {
          companyId: auth.companyId,
          actorPrincipalId: auth.principalId,
          idempotencyKey: optionalStringFlag(flags, 'idempotency-key') ?? randomUUID(),
          title,
          ...(resolvedGoal !== undefined ? { goal: resolvedGoal } : {}),
          ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
          steps: [
            {
              stepKey,
              title: stepTitle,
              executionTier,
            },
          ],
        });

        return {
          exitCode: 0,
          stdout: serializeCliJson(execResult.result),
          stderr: '',
          data: execResult.result,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown task subcommand: ${String(sub)}`);
    }

    if (cmd === 'stop') {
      const flags = parseFlags(
        argv.slice(1),
        new Set(['token', 'reason', 'idempotency-key']),
      );
      const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
      const reason = optionalStringFlag(flags, 'reason');

      const execResult = await stopCompany(bus, {
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        idempotencyKey: optionalStringFlag(flags, 'idempotency-key') ?? randomUUID(),
        ...(reason !== undefined ? { reason } : {}),
      });

      return {
        exitCode: 0,
        stdout: serializeCliJson(execResult.result),
        stderr: '',
        data: execResult.result,
      };
    }

    if (cmd === 'rearm') {
      const flags = parseFlags(
        argv.slice(1),
        new Set([
          'token',
          'server-url',
          'expected-stop-epoch',
          'expected-recovery-epoch',
          'approval-ref',
          'reconciliation-inventory-ref',
          'reason',
          'idempotency-key',
        ]),
      );
      const serverUrl = resolveOptionalServerUrl(flags, deps);
      const expectedStopEpoch = requireNonNegativeIntFlag(flags, 'expected-stop-epoch');
      const expectedRecoveryEpoch = optionalNonNegativeIntFlag(flags, 'expected-recovery-epoch');
      const approvalRef = requireStringFlag(flags, 'approval-ref');
      const reconciliationInventoryRef = optionalStringFlag(flags, 'reconciliation-inventory-ref');
      const reason = optionalStringFlag(flags, 'reason');
      const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

      let data: unknown;
      if (serverUrl !== undefined) {
        const token = resolveRawBearerToken(flags, deps.defaultToken);
        data = await callServerApi(serverUrl, token, 'POST', '/api/company/rearm', {
          expectedStopEpoch,
          ...(expectedRecoveryEpoch !== undefined ? { expectedRecoveryEpoch } : {}),
          approvalRef,
          ...(reconciliationInventoryRef !== undefined ? { reconciliationInventoryRef } : {}),
          ...(reason !== undefined ? { reason } : {}),
          idempotencyKey,
        });
      } else {
        const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
        const execResult = await rearmCompany(bus, {
          companyId: auth.companyId,
          actorPrincipalId: auth.principalId,
          expectedStopEpoch,
          ...(expectedRecoveryEpoch !== undefined ? { expectedRecoveryEpoch } : {}),
          approvalRef,
          ...(reconciliationInventoryRef !== undefined ? { reconciliationInventoryRef } : {}),
          ...(reason !== undefined ? { reason } : {}),
          idempotencyKey,
        });
        data = execResult.result;
      }

      return {
        exitCode: 0,
        stdout: serializeCliJson(data),
        stderr: '',
        data,
      };
    }

    if (cmd === 'org') {
      const sub = argv[1];
      if (sub === 'install-blueprint') {
        const flags = parseFlags(argv.slice(2), new Set(['token', 'idempotency-key']));
        const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);

        const execResult = await installInitialOrgBlueprint(bus, {
          companyId: auth.companyId,
          actorPrincipalId: auth.principalId,
          idempotencyKey: optionalStringFlag(flags, 'idempotency-key') ?? randomUUID(),
        });

        return {
          exitCode: 0,
          stdout: serializeCliJson(execResult.result),
          stderr: '',
          data: execResult.result,
        };
      }

      if (sub === 'tree') {
        const flags = parseFlags(argv.slice(2), new Set(['token']));
        const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);

        const execResult = await getOrgTree(bus, {
          companyId: auth.companyId,
          actorPrincipalId: auth.principalId,
        });

        return {
          exitCode: 0,
          stdout: serializeCliJson(execResult.result),
          stderr: '',
          data: execResult.result,
        };
      }

      if (sub === 'route') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'task-id',
            'source-org-id',
            'capability-ref',
            'service-contract-id',
            'service-version',
            'target-org-id',
            'target-recipient-principal-id',
            'purpose',
            'return-to-org-id',
            'return-to-principal-id',
            'data-return-scope',
            'request-direct-call',
            'estimated-cost-micro-usd',
            'idempotency-key',
          ]),
          new Set(['request-direct-call']),
        );
        const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
        const capabilityRef = optionalStringFlag(flags, 'capability-ref');
        const rawContractId = optionalStringFlag(flags, 'service-contract-id');
        const serviceVersion = optionalPositiveIntFlag(flags, 'service-version');
        const rawTargetOrgId = optionalStringFlag(flags, 'target-org-id');
        const rawRecipientId = optionalStringFlag(flags, 'target-recipient-principal-id');
        const rawReturnToOrgId = optionalStringFlag(flags, 'return-to-org-id');
        const rawReturnToPrincipalId = optionalStringFlag(flags, 'return-to-principal-id');
        const dataReturnScope = optionalCsvListFlag(flags, 'data-return-scope');
        const requestDirectCall = optionalBooleanFlag(flags, 'request-direct-call');
        const estimatedCost = optionalNonNegativeBigIntFlag(flags, 'estimated-cost-micro-usd');

        const execResult = await routeOrgRequest(bus, {
          companyId: auth.companyId,
          actorPrincipalId: auth.principalId,
          idempotencyKey: optionalStringFlag(flags, 'idempotency-key') ?? randomUUID(),
          taskId: taskId(requireStringFlag(flags, 'task-id')),
          sourceOrgId: orgId(requireStringFlag(flags, 'source-org-id')),
          ...(rawReturnToOrgId !== undefined ? { returnToOrgId: orgId(rawReturnToOrgId) } : {}),
          ...(rawReturnToPrincipalId !== undefined
            ? { returnToPrincipalId: principalId(rawReturnToPrincipalId) }
            : {}),
          ...(rawContractId !== undefined
            ? { serviceContractId: serviceContractId(rawContractId) }
            : {}),
          ...(capabilityRef !== undefined ? { capabilityRef } : {}),
          ...(serviceVersion !== undefined ? { serviceVersion } : {}),
          ...(rawTargetOrgId !== undefined ? { targetOrgId: orgId(rawTargetOrgId) } : {}),
          ...(rawRecipientId !== undefined
            ? { targetRecipientPrincipalId: principalId(rawRecipientId) }
            : {}),
          purpose: requireStringFlag(flags, 'purpose'),
          ...(dataReturnScope !== undefined ? { dataReturnScope } : {}),
          ...(requestDirectCall !== undefined ? { requestDirectCall } : {}),
          ...(estimatedCost !== undefined
            ? { estimatedCostMicroUsd: nonNegativeMicroUsd(estimatedCost) }
            : {}),
        });

        return {
          exitCode: 0,
          stdout: serializeCliJson(execResult.result),
          stderr: '',
          data: execResult.result,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown org subcommand: ${String(sub)}`);
    }

    if (cmd === 'hr') {
      const sub = argv[1];
      if (sub === 'retire') {
        let positionalAgentId: string | undefined;
        let flagStart = 2;
        const maybeAgentArg = argv[2];
        if (maybeAgentArg !== undefined && !maybeAgentArg.startsWith('--')) {
          positionalAgentId = maybeAgentArg.trim();
          if (positionalAgentId.length === 0) {
            throw new OpcError('VALIDATION_ERROR', 'Agent ID must not be empty');
          }
          flagStart = 3;
        }
        const flags = parseFlags(
          argv.slice(flagStart),
          new Set([
            'token',
            'agent-id',
            'expected-version',
            'unknown-dependencies',
            'reason',
            'idempotency-key',
          ]),
        );
        const flagAgentId = optionalStringFlag(flags, 'agent-id');
        if (
          positionalAgentId !== undefined &&
          flagAgentId !== undefined &&
          positionalAgentId !== flagAgentId
        ) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'Positional <agentId> and --agent-id must match when both are provided',
          );
        }
        const resolvedAgentId = positionalAgentId ?? flagAgentId;
        if (resolvedAgentId === undefined) {
          throw new OpcError('VALIDATION_ERROR', 'Missing required <agentId> or --agent-id');
        }

        const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
        const expectedVersion = optionalPositiveIntFlag(flags, 'expected-version');
        const unknownDependencies = optionalNonNegativeIntFlag(flags, 'unknown-dependencies');
        const reason = optionalStringFlag(flags, 'reason');

        const execResult = await transitionAgentLifecycle(bus, {
          companyId: auth.companyId,
          actorPrincipalId: auth.principalId,
          idempotencyKey: optionalStringFlag(flags, 'idempotency-key') ?? randomUUID(),
          agentPrincipalId: principalId(resolvedAgentId),
          targetLifecycle: 'RETIRED',
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          ...(unknownDependencies !== undefined ? { unknownDependencies } : {}),
          ...(reason !== undefined ? { reason } : {}),
        });

        return {
          exitCode: 0,
          stdout: serializeCliJson(execResult.result),
          stderr: '',
          data: execResult.result,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown hr subcommand: ${String(sub)}`);
    }

    if (cmd === 'memory') {
      const sub = argv[1];
      if (sub === 'list') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'server-url',
            'scope',
            'fact-key',
            'purpose',
            'kind',
            'status',
            'limit',
          ]),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const scopeRef = optionalStringFlag(flags, 'scope');
        const factKey = optionalStringFlag(flags, 'fact-key');
        const purpose = optionalStringFlag(flags, 'purpose');
        const rawKind = optionalStringFlag(flags, 'kind');
        const kind =
          rawKind !== undefined ? assertCliEnum<MemoryKind>(rawKind, MEMORY_KINDS, 'kind') : undefined;
        const rawStatus = optionalStringFlag(flags, 'status');
        const status =
          rawStatus !== undefined
            ? assertCliEnum<MemoryStatus>(rawStatus, MEMORY_STATUSES, 'status')
            : undefined;
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (scopeRef !== undefined) params.set('scopeRef', scopeRef);
          if (factKey !== undefined) params.set('factKey', factKey);
          if (purpose !== undefined) params.set('purpose', purpose);
          if (kind !== undefined) params.set('kind', kind);
          if (status !== undefined) params.set('status', status);
          if (limit !== undefined) params.set('limit', String(limit));
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/memory${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await listMemories(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(scopeRef !== undefined ? { scopeRef } : {}),
            ...(factKey !== undefined ? { factKey } : {}),
            ...(purpose !== undefined ? { purpose } : {}),
            ...(kind !== undefined ? { kind } : {}),
            ...(status !== undefined ? { status } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = { memories: execResult.result };
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'propose') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'server-url',
            'memory-id',
            'scope',
            'fact-key',
            'purpose',
            'kind',
            'epistemic-type',
            'title',
            'content',
            'source',
            'rights',
            'idempotency-key',
          ]),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawMemId = optionalStringFlag(flags, 'memory-id');
        if (rawMemId !== undefined) {
          assertUuidValue(rawMemId, 'memory-id');
        }
        const scopeRef = requireStringFlag(flags, 'scope');
        const factKey = optionalStringFlag(flags, 'fact-key');
        const purpose = requireStringFlag(flags, 'purpose');
        const kind = assertCliEnum<MemoryKind>(
          requireStringFlag(flags, 'kind'),
          MEMORY_KINDS,
          'kind',
        );
        const epistemicType = assertCliEnum<EpistemicType>(
          requireStringFlag(flags, 'epistemic-type'),
          EPISTEMIC_TYPES,
          'epistemic-type',
        );
        const title = requireStringFlag(flags, 'title');
        const contentText = requireStringFlag(flags, 'content');
        const sourceRef = requireStringFlag(flags, 'source');
        const rightsRef = optionalStringFlag(flags, 'rights') ?? 'internal';
        const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(serverUrl, token, 'POST', '/api/memory/propose', {
            ...(rawMemId !== undefined ? { memoryId: rawMemId } : {}),
            scopeRef,
            ...(factKey !== undefined ? { factKey } : {}),
            purpose,
            rightsRef,
            kind,
            epistemicType,
            title,
            contentText,
            sourceRef,
            idempotencyKey,
          });
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const embeddingProvider = deps.embeddingProvider ?? new DeterministicEmbeddingProvider();
          const execResult = await proposeMemory(bus, embeddingProvider, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            idempotencyKey,
            ...(rawMemId !== undefined ? { memoryId: memoryId(rawMemId) } : {}),
            scopeRef,
            ...(factKey !== undefined ? { factKey } : {}),
            purpose,
            rightsRef,
            kind,
            epistemicType,
            title,
            contentText,
            sourceRef,
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'rag') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'query', 'limit', 'purpose', 'scope']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const queryText = requireStringFlag(flags, 'query');
        const limit = optionalPositiveIntFlag(flags, 'limit');
        const purpose = optionalStringFlag(flags, 'purpose');
        const scopeRef = optionalStringFlag(flags, 'scope');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(serverUrl, token, 'POST', '/api/memory/rag', {
            queryText,
            ...(limit !== undefined ? { limit } : {}),
            ...(purpose !== undefined ? { purpose } : {}),
            ...(scopeRef !== undefined ? { scopeRef } : {}),
          });
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const embeddingProvider = deps.embeddingProvider ?? new DeterministicEmbeddingProvider();
          const execResult = await queryHybridRag(bus, embeddingProvider, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            queryText,
            ...(limit !== undefined ? { limit } : {}),
            ...(purpose !== undefined ? { purpose } : {}),
            ...(scopeRef !== undefined ? { scopeRef } : {}),
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'revoke') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'memory-id', 'source', 'reason', 'idempotency-key']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawMemoryId = optionalStringFlag(flags, 'memory-id');
        if (rawMemoryId !== undefined) {
          assertUuidValue(rawMemoryId, 'memory-id');
        }
        const sourceRef = optionalStringFlag(flags, 'source');
        if (rawMemoryId === undefined && sourceRef === undefined) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'Either --memory-id or --source must be provided',
          );
        }
        const reason = requireStringFlag(flags, 'reason');
        const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(serverUrl, token, 'POST', '/api/memory/revoke', {
            ...(rawMemoryId !== undefined ? { memoryId: rawMemoryId } : {}),
            ...(sourceRef !== undefined ? { sourceRef } : {}),
            reason,
            idempotencyKey,
          });
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await revokeMemoryOrSource(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            idempotencyKey,
            ...(rawMemoryId !== undefined ? { memoryId: memoryId(rawMemoryId) } : {}),
            ...(sourceRef !== undefined ? { sourceRef } : {}),
            reason,
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown memory subcommand: ${String(sub)}`);
    }

    if (cmd === 'capability') {
      const sub = argv[1];
      if (sub === 'list') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'kind', 'enabled-only']),
          new Set(['enabled-only']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawKind = optionalStringFlag(flags, 'kind');
        const kind =
          rawKind !== undefined
            ? assertCliEnum<CapabilityKind>(rawKind, CAPABILITY_KINDS, 'kind')
            : undefined;
        const enabledOnly = optionalBooleanFlag(flags, 'enabled-only');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (kind !== undefined) params.set('kind', kind);
          if (enabledOnly !== undefined) params.set('enabledOnly', String(enabledOnly));
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/capabilities${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await listCapabilities(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(kind !== undefined ? { kind } : {}),
            ...(enabledOnly !== undefined ? { enabledOnly } : {}),
          });
          data = { capabilities: execResult.result };
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'publish') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'server-url',
            'capability-id',
            'version-id',
            'target-status',
            'reason',
            'idempotency-key',
          ]),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawCapId = assertUuidValue(requireStringFlag(flags, 'capability-id'), 'capability-id');
        const versionId = assertUuidValue(requireStringFlag(flags, 'version-id'), 'version-id');
        const rawTargetStatus = optionalStringFlag(flags, 'target-status') ?? 'ACTIVE';
        const targetStatus = assertCliEnum<'CANARY' | 'ACTIVE'>(
          rawTargetStatus,
          ['CANARY', 'ACTIVE'],
          'target-status',
        );
        const reason = optionalStringFlag(flags, 'reason');
        const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(
            serverUrl,
            token,
            'POST',
            `/api/capabilities/${encodeURIComponent(rawCapId)}/publish`,
            {
              capabilityVersionId: versionId,
              targetStatus,
              ...(reason !== undefined ? { reason } : {}),
              idempotencyKey,
            },
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await publishCapability(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            idempotencyKey,
            capabilityId: capabilityId(rawCapId),
            capabilityVersionId: versionId,
            targetStatus,
            ...(reason !== undefined ? { reason } : {}),
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'quarantine') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'server-url',
            'capability-id',
            'version-id',
            'action',
            'reason',
            'idempotency-key',
          ]),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawCapId = assertUuidValue(requireStringFlag(flags, 'capability-id'), 'capability-id');
        const rawVersionId = optionalStringFlag(flags, 'version-id');
        if (rawVersionId !== undefined) {
          assertUuidValue(rawVersionId, 'version-id');
        }
        const rawAction = optionalStringFlag(flags, 'action') ?? 'QUARANTINE';
        const action = assertCliEnum<'QUARANTINE' | 'REVOKE'>(
          rawAction,
          ['QUARANTINE', 'REVOKE'],
          'action',
        );
        const reason = requireStringFlag(flags, 'reason');
        const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(
            serverUrl,
            token,
            'POST',
            `/api/capabilities/${encodeURIComponent(rawCapId)}/quarantine`,
            {
              ...(rawVersionId !== undefined ? { versionId: rawVersionId } : {}),
              action,
              reason,
              idempotencyKey,
            },
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await quarantineOrRevokeCapability(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            idempotencyKey,
            capabilityId: capabilityId(rawCapId),
            ...(rawVersionId !== undefined ? { versionId: rawVersionId } : {}),
            action,
            reason,
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown capability subcommand: ${String(sub)}`);
    }

    if (cmd === 'evolution') {
      const sub = argv[1];
      if (sub === 'proposals') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'status', 'limit']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawStatus = optionalStringFlag(flags, 'status');
        const status =
          rawStatus !== undefined
            ? assertCliEnum<ChangeProposalStatus>(rawStatus, CHANGE_PROPOSAL_STATUSES, 'status')
            : undefined;
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (status !== undefined) params.set('status', status);
          if (limit !== undefined) params.set('limit', String(limit));
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/evolution/proposals${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await listChangeProposals(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(status !== undefined ? { status } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = { proposals: execResult.result };
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'experiments') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'status', 'limit']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawStatus = optionalStringFlag(flags, 'status');
        const status =
          rawStatus !== undefined
            ? assertCliEnum<ExperimentStatus>(rawStatus, EXPERIMENT_STATUSES, 'status')
            : undefined;
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (status !== undefined) params.set('status', status);
          if (limit !== undefined) params.set('limit', String(limit));
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/experiments${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await listExperiments(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(status !== undefined ? { status } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = { experiments: execResult.result };
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'report') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'experiment-id']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawExpId = assertUuidValue(
          requireStringFlag(flags, 'experiment-id'),
          'experiment-id',
        );

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/experiments/${encodeURIComponent(rawExpId)}/report`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await evaluateExperimentReport(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            experimentId: experimentId(rawExpId),
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown evolution subcommand: ${String(sub)}`);
    }

    if (cmd === 'business') {
      const sub = argv[1];
      if (sub === 'projects') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'state', 'limit']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawState = optionalStringFlag(flags, 'state');
        const state =
          rawState !== undefined
            ? assertCliEnum<ProjectStatus>(rawState, PROJECT_STATUSES, 'state')
            : undefined;
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (state !== undefined) params.set('state', state);
          if (limit !== undefined) params.set('limit', String(limit));
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/business/projects${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await listProjects(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(state !== undefined ? { state } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = { projects: execResult.result };
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'products') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'state', 'limit']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawState = optionalStringFlag(flags, 'state');
        const state =
          rawState !== undefined
            ? assertCliEnum<ProductStatus>(rawState, PRODUCT_STATUSES, 'state')
            : undefined;
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (state !== undefined) params.set('state', state);
          if (limit !== undefined) params.set('limit', String(limit));
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/business/products${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await listProducts(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(state !== undefined ? { state } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = { products: execResult.result };
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'commitments') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'server-url',
            'customer-id',
            'product-id',
            'order-id',
            'state',
            'limit',
          ]),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawCustomerId = optionalStringFlag(flags, 'customer-id');
        if (rawCustomerId !== undefined) assertUuidValue(rawCustomerId, 'customer-id');
        const rawProductId = optionalStringFlag(flags, 'product-id');
        if (rawProductId !== undefined) assertUuidValue(rawProductId, 'product-id');
        const rawOrderId = optionalStringFlag(flags, 'order-id');
        if (rawOrderId !== undefined) assertUuidValue(rawOrderId, 'order-id');
        const rawState = optionalStringFlag(flags, 'state');
        const state =
          rawState !== undefined
            ? assertCliEnum<CommitmentStatus>(rawState, COMMITMENT_STATUSES, 'state')
            : undefined;
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (rawCustomerId !== undefined) params.set('customerId', rawCustomerId);
          if (rawProductId !== undefined) params.set('productId', rawProductId);
          if (rawOrderId !== undefined) params.set('orderId', rawOrderId);
          if (state !== undefined) params.set('state', state);
          if (limit !== undefined) params.set('limit', String(limit));
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/business/commitments${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await listCustomerCommitments(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(rawCustomerId !== undefined ? { customerId: customerRefId(rawCustomerId) } : {}),
            ...(rawProductId !== undefined ? { productId: productId(rawProductId) } : {}),
            ...(rawOrderId !== undefined ? { orderId: orderRefId(rawOrderId) } : {}),
            ...(state !== undefined ? { state } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = { commitments: execResult.result };
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'revenue') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'server-url',
            'currency',
            'filter-to-currency',
            'require-single-currency',
            'order-id',
          ]),
          new Set(['filter-to-currency', 'require-single-currency']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawCurrency = optionalStringFlag(flags, 'currency');
        if (rawCurrency !== undefined && !/^[A-Z]{3}$/.test(rawCurrency)) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'Flag --currency must be a 3-letter uppercase ISO currency code',
            { currency: rawCurrency },
          );
        }
        const rawOrderId = optionalStringFlag(flags, 'order-id');
        if (rawOrderId !== undefined) assertUuidValue(rawOrderId, 'order-id');
        const explicitFilterToCurrency = optionalBooleanFlag(flags, 'filter-to-currency');
        const requireSingleCurrency = optionalBooleanFlag(flags, 'require-single-currency');
        const filterToCurrency =
          explicitFilterToCurrency ??
          (rawCurrency !== undefined && requireSingleCurrency !== true ? true : undefined);

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (rawCurrency !== undefined) params.set('currency', rawCurrency);
          if (filterToCurrency !== undefined) {
            params.set('filterToCurrency', String(filterToCurrency));
          }
          if (requireSingleCurrency !== undefined) {
            params.set('requireSingleCurrency', String(requireSingleCurrency));
          }
          if (rawOrderId !== undefined) params.set('orderId', rawOrderId);
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/revenue/summary${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await getRevenueFiveStateSummary(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(rawCurrency !== undefined ? { currency: rawCurrency } : {}),
            ...(filterToCurrency !== undefined ? { filterToCurrency } : {}),
            ...(requireSingleCurrency !== undefined ? { requireSingleCurrency } : {}),
            ...(rawOrderId !== undefined ? { orderId: orderRefId(rawOrderId) } : {}),
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown business subcommand: ${String(sub)}`);
    }

    if (cmd === 'proactive') {
      const sub = argv[1];
      if (sub === 'missions') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'mission-id', 'enabled', 'limit']),
          new Set(['enabled']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawMissionId = optionalStringFlag(flags, 'mission-id');
        if (rawMissionId !== undefined) assertUuidValue(rawMissionId, 'mission-id');
        const enabled = optionalBooleanFlag(flags, 'enabled');
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (rawMissionId !== undefined) params.set('missionId', rawMissionId);
          if (enabled !== undefined) params.set('enabled', String(enabled));
          if (limit !== undefined) params.set('limit', String(limit));
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/proactive/missions${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await listInitiativeMissions(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(rawMissionId !== undefined ? { missionId: missionId(rawMissionId) } : {}),
            ...(enabled !== undefined ? { enabled } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = { missions: execResult.result };
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'scan') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'mission-id', 'now-iso', 'idempotency-key']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawMissionId = assertUuidValue(
          requireStringFlag(flags, 'mission-id'),
          'mission-id',
        );
        const nowIso = optionalStringFlag(flags, 'now-iso');
        const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(
            serverUrl,
            token,
            'POST',
            `/api/proactive/missions/${encodeURIComponent(rawMissionId)}/scan`,
            {
              ...(nowIso !== undefined ? { nowIso } : {}),
              idempotencyKey,
            },
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await scanProactiveUtcSlot(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            idempotencyKey,
            missionId: missionId(rawMissionId),
            ...(nowIso !== undefined ? { nowIso } : {}),
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'inbox') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'server-url',
            'recipient-id',
            'status',
            'category',
            'include-silenced',
            'limit',
          ]),
          new Set(['include-silenced']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawRecipientId = optionalStringFlag(flags, 'recipient-id');
        if (rawRecipientId !== undefined) assertUuidValue(rawRecipientId, 'recipient-id');
        const rawStatus = optionalStringFlag(flags, 'status');
        const status =
          rawStatus !== undefined
            ? assertCliEnum<AttentionItemStatus>(rawStatus, ATTENTION_ITEM_STATUSES, 'status')
            : undefined;
        const category = optionalStringFlag(flags, 'category');
        const includeSilenced = optionalBooleanFlag(flags, 'include-silenced');
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (rawRecipientId !== undefined) params.set('recipientPrincipalId', rawRecipientId);
          if (status !== undefined) params.set('status', status);
          if (category !== undefined) params.set('category', category);
          if (includeSilenced !== undefined) {
            params.set('includeSilenced', String(includeSilenced));
          }
          if (limit !== undefined) params.set('limit', String(limit));
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/attention/inbox${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await getAttentionInbox(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(rawRecipientId !== undefined
              ? { recipientPrincipalId: principalId(rawRecipientId) }
              : {}),
            ...(status !== undefined ? { status } : {}),
            ...(category !== undefined ? { category } : {}),
            ...(includeSilenced !== undefined ? { includeSilenced } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown proactive subcommand: ${String(sub)}`);
    }

    if (cmd === 'replay') {
      const sub = argv[1];
      if (sub === 'run') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'server-url',
            'mode',
            'from-iso',
            'event-cutoff-iso',
            'target-principal-id',
            'limit',
          ]),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawMode = optionalStringFlag(flags, 'mode') ?? 'OFFLINE_REPLAY';
        const mode = assertCliEnum<ReplayMode>(rawMode, REPLAY_MODES, 'mode');
        const fromIso = optionalStringFlag(flags, 'from-iso');
        const eventCutoffIso = optionalStringFlag(flags, 'event-cutoff-iso');
        const rawTargetPrincipalId = optionalStringFlag(flags, 'target-principal-id');
        if (rawTargetPrincipalId !== undefined) {
          assertUuidValue(rawTargetPrincipalId, 'target-principal-id');
        }
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(serverUrl, token, 'POST', '/api/replay/run', {
            mode,
            ...(fromIso !== undefined ? { fromIso } : {}),
            ...(eventCutoffIso !== undefined ? { eventCutoffIso } : {}),
            ...(rawTargetPrincipalId !== undefined
              ? { targetPrincipalId: rawTargetPrincipalId }
              : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await runOfflineReplayDebug(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            mode,
            ...(fromIso !== undefined ? { fromIso } : {}),
            ...(eventCutoffIso !== undefined ? { eventCutoffIso } : {}),
            ...(rawTargetPrincipalId !== undefined
              ? { targetPrincipalId: principalId(rawTargetPrincipalId) }
              : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown replay subcommand: ${String(sub)}`);
    }

    if (cmd === 'dr') {
      const sub = argv[1];
      if (sub === 'backup') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'server-url',
            'artifact-dir',
            'logical-id-prefix',
            'idempotency-key',
          ]),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const artifactDir = optionalStringFlag(flags, 'artifact-dir');
        const logicalIdPrefix = optionalStringFlag(flags, 'logical-id-prefix');
        const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(serverUrl, token, 'POST', '/api/dr/backups', {
            ...(logicalIdPrefix !== undefined ? { logicalIdPrefix } : {}),
            idempotencyKey,
          });
        } else {
          const store =
            artifactDir !== undefined ? new LocalArtifactStore(artifactDir) : deps.artifactStore;
          if (store === undefined) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Missing required --artifact-dir for direct-DB dr backup',
            );
          }
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await createVerifiedBackupSnapshot(bus, store, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            idempotencyKey,
            ...(logicalIdPrefix !== undefined ? { logicalIdPrefix } : {}),
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'drill') {
        const flags = parseFlags(
          argv.slice(2),
          new Set([
            'token',
            'server-url',
            'backup-snapshot-id',
            'external-anchor-epoch',
            'reconciliation-inventory-ref',
            'approval-ref',
            'no-fence-old-site',
            'artifact-dir',
            'idempotency-key',
          ]),
          new Set(['no-fence-old-site']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawBackupSnapshotId = assertUuidValue(
          requireStringFlag(flags, 'backup-snapshot-id'),
          'backup-snapshot-id',
        );
        const externalAnchorEpoch = requireNonNegativeIntFlag(flags, 'external-anchor-epoch');
        const reconciliationInventoryRef = requireStringFlag(flags, 'reconciliation-inventory-ref');
        const approvalRef = optionalStringFlag(flags, 'approval-ref');
        const noFenceOldSite = optionalBooleanFlag(flags, 'no-fence-old-site') === true;
        const fenceOldSite = !noFenceOldSite;
        const artifactDir = optionalStringFlag(flags, 'artifact-dir');
        const idempotencyKey = optionalStringFlag(flags, 'idempotency-key') ?? randomUUID();

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(serverUrl, token, 'POST', '/api/dr/drill', {
            backupSnapshotId: rawBackupSnapshotId,
            externalAnchorEpoch,
            reconciliationInventoryRef,
            ...(approvalRef !== undefined ? { approvalRef } : {}),
            fenceOldSite,
            idempotencyKey,
          });
        } else {
          const store =
            artifactDir !== undefined ? new LocalArtifactStore(artifactDir) : deps.artifactStore;
          if (store === undefined) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Missing required --artifact-dir for direct-DB dr drill',
            );
          }
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await executeDisasterRecoveryDrill(bus, store, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            idempotencyKey,
            backupSnapshotId: backupSnapshotId(rawBackupSnapshotId),
            externalAnchorEpoch,
            reconciliationInventoryRef,
            ...(approvalRef !== undefined ? { approvalRef } : {}),
            fenceOldSite,
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'drills') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'backup-snapshot-id', 'verdict', 'limit']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const rawBackupId = optionalStringFlag(flags, 'backup-snapshot-id');
        if (rawBackupId !== undefined) assertUuidValue(rawBackupId, 'backup-snapshot-id');
        const rawVerdict = optionalStringFlag(flags, 'verdict');
        const verdict =
          rawVerdict !== undefined
            ? assertCliEnum<'REARM_CANDIDATE' | 'KEEP_STOPPED'>(
                rawVerdict,
                ['REARM_CANDIDATE', 'KEEP_STOPPED'],
                'verdict',
              )
            : undefined;
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          const params = new URLSearchParams();
          if (rawBackupId !== undefined) params.set('backupSnapshotId', rawBackupId);
          if (verdict !== undefined) params.set('verdict', verdict);
          if (limit !== undefined) params.set('limit', String(limit));
          const qs = params.toString();
          data = await callServerApi(
            serverUrl,
            token,
            'GET',
            `/api/dr/drills${qs.length > 0 ? `?${qs}` : ''}`,
          );
        } else {
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await listRecoveryDrills(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(rawBackupId !== undefined
              ? { backupSnapshotId: backupSnapshotId(rawBackupId) }
              : {}),
            ...(verdict !== undefined ? { verdict } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = { drills: execResult.result };
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      if (sub === 'gc') {
        const flags = parseFlags(
          argv.slice(2),
          new Set(['token', 'server-url', 'artifact-dir', 'limit']),
        );
        const serverUrl = resolveOptionalServerUrl(flags, deps);
        const artifactDir = optionalStringFlag(flags, 'artifact-dir');
        const limit = optionalPositiveIntFlag(flags, 'limit');

        let data: unknown;
        if (serverUrl !== undefined) {
          const token = resolveRawBearerToken(flags, deps.defaultToken);
          data = await callServerApi(serverUrl, token, 'POST', '/api/dr/gc-plan', {
            ...(limit !== undefined ? { limit } : {}),
          });
        } else {
          const store =
            artifactDir !== undefined ? new LocalArtifactStore(artifactDir) : deps.artifactStore;
          const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
          const execResult = await evaluateArtifactGcPlan(bus, {
            companyId: auth.companyId,
            actorPrincipalId: auth.principalId,
            ...(store !== undefined ? { artifactStore: store } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          data = execResult.result;
        }

        return {
          exitCode: 0,
          stdout: serializeCliJson(data),
          stderr: '',
          data,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown dr subcommand: ${String(sub)}`);
    }

    throw new OpcError('VALIDATION_ERROR', `Unknown command: ${String(cmd)}`);
  } catch (error: unknown) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: formatCliError(error),
    };
  }
}
