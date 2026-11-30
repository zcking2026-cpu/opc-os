import { randomUUID } from 'node:crypto';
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
  getOrgTree,
  installInitialOrgBlueprint,
  routeOrgRequest,
  transitionAgentLifecycle,
} from '@opc/org';
import {
  OpcError,
  companyId,
  nonNegativeMicroUsd,
  orgId,
  principalId,
  serviceContractId,
  taskId,
} from '@opc/shared';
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
  '  opc rearm --token <bearer> --expected-stop-epoch <int> --approval-ref <ref> [--reason <text>] [--idempotency-key <key>]',
  '  opc org install-blueprint --token <bearer> [--idempotency-key <key>]',
  '  opc org tree --token <bearer>',
  '  opc org route --token <bearer> --task-id <uuid> --source-org-id <uuid> (--capability-ref <ref> | --service-contract-id <uuid> | --target-org-id <uuid>) --purpose <text> [--return-to-org-id <uuid>] [--return-to-principal-id <uuid>] [--data-return-scope <a,b>] [--request-direct-call] [--estimated-cost-micro-usd <int>] [--service-version <int>] [--target-recipient-principal-id <uuid>] [--idempotency-key <key>]',
  '  opc hr retire [<agentId>] [--agent-id <uuid>] --token <bearer> [--expected-version <int>] [--unknown-dependencies <int>] [--reason <text>] [--idempotency-key <key>]',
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

        const execResult = await getQuotaOverview(bus, {
          companyId: auth.companyId,
          actorPrincipalId: auth.principalId,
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
      const reason = optionalStringFlag(flags, 'reason');

      const execResult = await rearmCompany(bus, {
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        expectedStopEpoch: requireNonNegativeIntFlag(flags, 'expected-stop-epoch'),
        approvalRef: requireStringFlag(flags, 'approval-ref'),
        ...(reason !== undefined ? { reason } : {}),
        idempotencyKey: optionalStringFlag(flags, 'idempotency-key') ?? randomUUID(),
      });

      return {
        exitCode: 0,
        stdout: `${JSON.stringify(execResult.result, null, 2)}\n`,
        stderr: '',
        data: execResult.result,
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
          stdout: `${JSON.stringify(execResult.result, null, 2)}\n`,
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
          stdout: `${JSON.stringify(execResult.result, null, 2)}\n`,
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
          stdout: `${JSON.stringify(execResult.result, null, 2)}\n`,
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
          stdout: `${JSON.stringify(execResult.result, null, 2)}\n`,
          stderr: '',
          data: execResult.result,
        };
      }

      throw new OpcError('VALIDATION_ERROR', `Unknown hr subcommand: ${String(sub)}`);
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
