import { randomUUID } from 'node:crypto';
import {
  countNonRetiredAgents,
  countOccupiedRequestSlots,
  type AgentLifecycle,
  type RequestTicketState,
} from '@opc/domain';
import {
  CommandBus,
  EXECUTION_TIERS,
  bootstrapCompany,
  createTask,
  parseSafeIntColumn,
  rearmCompany,
  resolveBearerToken,
  setQuotaPolicy,
  stopCompany,
  type ExecutionTier,
  type ResolvedBearerIdentity,
} from '@opc/kernel';
import { OpcError, companyId, nonNegativeMicroUsd, type CompanyId } from '@opc/shared';
import type { Pool } from 'pg';

export interface CliDeps {
  readonly pool: Pool;
  readonly bus?: CommandBus;
  readonly defaultToken?: string;
}

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly data?: unknown;
}

export interface QuotaShowResult {
  readonly companyId: CompanyId;
  readonly maxAgents: number;
  readonly maxRequests: number;
  readonly maxQueued: number;
  readonly maxWaitMs: number;
  readonly version: number;
  readonly headcount: number;
  readonly runningDistinctAgents: number;
  readonly occupiedSlots: number;
  readonly queuedCount: number;
  readonly headcountOverLimit: boolean;
  readonly requestsOverLimit: boolean;
  readonly overLimit: boolean;
}

const HELP_TEXT = [
  'OPC OS CLI (opc)',
  '',
  'Usage:',
  '  opc init --name <name> --cap-micro-usd <int> --max-agents <int> --max-requests <int> --max-queued <int> --max-wait-ms <int> [--company-id <uuid>] [--founder-name <name>] [--idempotency-key <key>]',
  '  opc quota show --token <bearer>',
  '  opc quota set --token <bearer> --expected-version <int> --max-agents <int> --max-requests <int> --max-queued <int> --max-wait-ms <int> [--approval-ref <ref>] [--idempotency-key <key>]',
  '  opc task create --token <bearer> --title <title> [--goal <text>] [--goal-ref <ref>] [--plan-ref <ref>] [--contract-ref <ref>] [--step-key <key>] [--execution-tier <T0..T5>] [--idempotency-key <key>]',
  '  opc stop --token <bearer> [--reason <text>] [--idempotency-key <key>]',
  '  opc rearm --token <bearer> --expected-stop-epoch <int> --approval-ref <ref> [--reason <text>] [--idempotency-key <key>]',
  '',
].join('\n');

function parseFlags(
  tokens: readonly string[],
  allowedFlags: ReadonlySet<string>,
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
      if (next === undefined || next.startsWith('--')) {
        throw new OpcError('VALIDATION_ERROR', `Missing value for flag --${name}`);
      }
      value = next;
      i += 1;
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

async function resolveCliToken(
  pool: Pool,
  flags: ReadonlyMap<string, string>,
  defaultToken: string | undefined,
): Promise<ResolvedBearerIdentity> {
  const rawToken = optionalStringFlag(flags, 'token') ?? defaultToken;
  if (rawToken === undefined || rawToken.trim().length === 0) {
    throw new OpcError('UNAUTHORIZED', 'Missing required --token');
  }
  const identity = await resolveBearerToken(pool, rawToken.trim());
  if (identity === null) {
    throw new OpcError('UNAUTHORIZED', 'Invalid, revoked, or expired bearer token');
  }
  return identity;
}

function formatCliError(err: unknown): string {
  if (err instanceof OpcError) {
    return `${JSON.stringify({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      },
    })}\n`;
  }
  const message = err instanceof Error ? err.message : String(err);
  return `${JSON.stringify({
    error: {
      code: 'CLI_ERROR',
      message,
    },
  })}\n`;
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
        stdout: `${JSON.stringify(result, null, 2)}\n`,
        stderr: '',
        data: result,
      };
    }

    if (cmd === 'quota') {
      const sub = argv[1];
      if (sub === 'show') {
        const flags = parseFlags(argv.slice(2), new Set(['token']));
        const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);

        const execResult = await bus.execute<QuotaShowResult>({
          command: 'QueryAuthorizedView',
          companyId: auth.companyId,
          actorPrincipalId: auth.principalId,
          payload: { view: 'QuotaShow' },
          handler: async (tx) => {
            const policyRes = await tx.client.query<{
              readonly max_agents: number;
              readonly max_requests: number;
              readonly max_queued: number;
              readonly max_wait_ms: string | number;
              readonly version: string | number;
            }>(
              `SELECT max_agents, max_requests, max_queued, max_wait_ms, version
               FROM opc.agent_quota_policy
               WHERE company_id = $1`,
              [tx.companyId],
            );
            const policyRow = policyRes.rows[0];
            if (policyRow === undefined) {
              throw new OpcError(
                'VALIDATION_ERROR',
                'Agent quota policy is not configured for company',
              );
            }

            const agentsRes = await tx.client.query<{ readonly agent_lifecycle: AgentLifecycle }>(
              `SELECT agent_lifecycle
               FROM opc.principal
               WHERE company_id = $1 AND kind = 'agent'`,
              [tx.companyId],
            );
            const headcount = countNonRetiredAgents(
              agentsRes.rows.map((r) => ({ lifecycle: r.agent_lifecycle })),
            );

            const runningRes = await tx.client.query<{ readonly cnt: string | number }>(
              `SELECT COUNT(DISTINCT l.worker_principal_id) AS cnt
               FROM opc.lease l
               JOIN opc.principal p
                 ON p.company_id = l.company_id
                AND p.id = l.worker_principal_id
               WHERE l.company_id = $1
                 AND p.kind = 'agent'
                 AND l.active = true
                 AND l.revoked = false
                 AND l.expires_at > clock_timestamp()
                 AND l.stop_epoch = $2
                 AND l.recovery_epoch = $3`,
              [tx.companyId, tx.guard.stopEpoch, tx.guard.recoveryEpoch],
            );
            const runningDistinctAgents = parseSafeIntColumn(
              runningRes.rows[0]?.cnt ?? 0,
              'quota.runningDistinctAgents',
            );

            const occupiedRes = await tx.client.query<{ readonly state: RequestTicketState }>(
              `SELECT state
               FROM opc.agent_request_ticket
               WHERE company_id = $1
                 AND state IN ('RESERVED', 'HANDOFF_MARKED', 'UNKNOWN')`,
              [tx.companyId],
            );
            const occupiedSlots = countOccupiedRequestSlots(occupiedRes.rows);

            const queuedRes = await tx.client.query<{ readonly cnt: string | number }>(
              `SELECT COUNT(*) AS cnt
               FROM opc.agent_request_ticket
               WHERE company_id = $1
                 AND state = 'QUEUED'
                 AND expires_at > clock_timestamp()`,
              [tx.companyId],
            );
            const queuedCount = parseSafeIntColumn(
              queuedRes.rows[0]?.cnt ?? 0,
              'quota.queuedCount',
            );

            const maxAgents = policyRow.max_agents;
            const maxRequests = policyRow.max_requests;
            const maxQueued = policyRow.max_queued;
            const maxWaitMs = parseSafeIntColumn(
              policyRow.max_wait_ms,
              'agent_quota_policy.max_wait_ms',
            );
            const version = parseSafeIntColumn(policyRow.version, 'agent_quota_policy.version');
            const headcountOverLimit = headcount > maxAgents;
            const requestsOverLimit = occupiedSlots > maxRequests;
            const overLimit = headcountOverLimit || requestsOverLimit;

            const view: QuotaShowResult = {
              companyId: tx.companyId,
              maxAgents,
              maxRequests,
              maxQueued,
              maxWaitMs,
              version,
              headcount,
              runningDistinctAgents,
              occupiedSlots,
              queuedCount,
              headcountOverLimit,
              requestsOverLimit,
              overLimit,
            };

            return {
              result: view,
              targetType: 'agent_quota_policy',
              targetId: tx.companyId,
              auditSummary: 'Read quota policy & live counts via CLI',
            };
          },
        });

        return {
          exitCode: 0,
          stdout: `${JSON.stringify(execResult.result, null, 2)}\n`,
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
        optionalStringFlag(flags, 'approval-ref');

        const execResult = await setQuotaPolicy(bus, {
          companyId: auth.companyId,
          actorPrincipalId: auth.principalId,
          expectedVersion: requirePositiveIntFlag(flags, 'expected-version'),
          maxAgents: requireNonNegativeIntFlag(flags, 'max-agents'),
          maxRequests: requireNonNegativeIntFlag(flags, 'max-requests'),
          maxQueued: requireNonNegativeIntFlag(flags, 'max-queued'),
          maxWaitMs: requireNonNegativeIntFlag(flags, 'max-wait-ms'),
          idempotencyKey: optionalStringFlag(flags, 'idempotency-key') ?? randomUUID(),
        });

        return {
          exitCode: 0,
          stdout: `${JSON.stringify(execResult.result, null, 2)}\n`,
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
          stdout: `${JSON.stringify(execResult.result, null, 2)}\n`,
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
        stdout: `${JSON.stringify(execResult.result, null, 2)}\n`,
        stderr: '',
        data: execResult.result,
      };
    }

    if (cmd === 'rearm') {
      const flags = parseFlags(
        argv.slice(1),
        new Set(['token', 'expected-stop-epoch', 'approval-ref', 'reason', 'idempotency-key']),
      );
      const auth = await resolveCliToken(deps.pool, flags, deps.defaultToken);
      optionalStringFlag(flags, 'reason');

      const execResult = await rearmCompany(bus, {
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        expectedStopEpoch: requireNonNegativeIntFlag(flags, 'expected-stop-epoch'),
        approvalRef: requireStringFlag(flags, 'approval-ref'),
        idempotencyKey: optionalStringFlag(flags, 'idempotency-key') ?? randomUUID(),
      });

      return {
        exitCode: 0,
        stdout: `${JSON.stringify(execResult.result, null, 2)}\n`,
        stderr: '',
        data: execResult.result,
      };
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
