import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  ACTOR_KINDS,
  AGENT_LIFECYCLES,
  COMMAND_POLICY_REGISTRY,
  assertHeadcountAdmission,
  countNonRetiredAgents,
  countOccupiedRequestSlots,
  type ActorKind,
  type AgentLifecycle,
  type QuotaPolicy,
  type RequestTicketState,
} from '@opc/domain';
import {
  OpcError,
  actionId,
  companyId,
  computeCommandDigest,
  leaseId,
  nonNegativeMicroUsd,
  orgId,
  principalId,
  runId,
  stepId,
  taskId,
  ticketId,
  type ActionId,
  type CompanyId,
  type LeaseId,
  type MicroUsd,
  type OrgId,
  type PrincipalId,
  type RunId,
  type StepId,
  type TaskId,
  type TicketId,
} from '@opc/shared';
import type { Pool, PoolClient } from 'pg';
import {
  CommandBus,
  type CommandExecutionResult,
  type ExternalRecoveryAuthorityReader,
  type ExternalRecoveryAuthorityStateSnapshot,
  type LockedCommandTx,
} from '../bus.js';
import { withTransaction } from '../db/client.js';
import {
  appendAuditLog,
  appendOutboxEvent,
  assertNonEmptyText,
  assertNonNegativePgInt32,
  assertNonNegativeSafeInt,
  assertPositiveSafeInt,
  parseSafeIntColumn,
  parseTimestampColumn,
} from '../repositories/guard.js';

const AUDIT_READ_ALL_PERMISSION = 'audit.read_all';
const T0_WORKER_PERMISSIONS: readonly string[] = [
  COMMAND_POLICY_REGISTRY.TransitionTask.permission,
  COMMAND_POLICY_REGISTRY.ClaimStep.permission,
  COMMAND_POLICY_REGISTRY.SubmitStepOutcome.permission,
  COMMAND_POLICY_REGISTRY.PrepareAction.permission,
  COMMAND_POLICY_REGISTRY.CommitAction.permission,
  COMMAND_POLICY_REGISTRY.RouteOrgRequest.permission,
  COMMAND_POLICY_REGISTRY.QueryAuthorizedView.permission,
];

function collectAllFounderPermissions(): readonly string[] {
  const perms = new Set<string>();
  for (const spec of Object.values(COMMAND_POLICY_REGISTRY)) {
    perms.add(spec.permission);
  }
  perms.add(AUDIT_READ_ALL_PERMISSION);
  return [...perms];
}

function validateFiniteIntegerQuotaPolicy(policy: QuotaPolicy): QuotaPolicy {
  if (typeof policy !== 'object' || policy === null) {
    throw new OpcError('VALIDATION_ERROR', 'quotaPolicy must be an object');
  }
  return {
    maxAgents: assertNonNegativePgInt32(policy.maxAgents, 'quotaPolicy.maxAgents'),
    maxRequests: assertNonNegativePgInt32(policy.maxRequests, 'quotaPolicy.maxRequests'),
    maxQueued: assertNonNegativePgInt32(policy.maxQueued, 'quotaPolicy.maxQueued'),
    maxWaitMs: assertNonNegativeSafeInt(policy.maxWaitMs, 'quotaPolicy.maxWaitMs'),
  };
}

/**
 * Computes the 64-char lowercase hex SHA-256 hash of a raw bearer token.
 */
export function hashApiToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

/**
 * Generates a high-entropy bearer API token and its SHA-256 storage hash.
 */
export function generateApiToken(): { readonly rawToken: string; readonly tokenHash: string } {
  const rawToken = `opc_tok_${randomBytes(32).toString('hex')}`;
  return { rawToken, tokenHash: hashApiToken(rawToken) };
}

/**
 * Server-resolved identity returned by `resolveBearerToken`.
 */
export interface ResolvedBearerIdentity {
  readonly companyId: CompanyId;
  readonly principalId: PrincipalId;
  readonly kind: ActorKind;
}

/**
 * Resolves a raw bearer token to its trusted `(companyId, principalId, kind)` tuple
 * by comparing its SHA-256 hash against active, non-revoked, non-expired `opc.api_token` rows.
 */
export async function resolveBearerToken(
  pool: Pool,
  rawToken: string,
): Promise<ResolvedBearerIdentity | null> {
  if (typeof rawToken !== 'string' || rawToken.trim().length === 0) {
    return null;
  }
  const tokenHash = hashApiToken(rawToken);
  const res = await pool.query<{
    readonly company_id: string;
    readonly principal_id: string;
    readonly kind: ActorKind;
  }>(
    `SELECT
       t.company_id,
       t.principal_id,
       p.kind
     FROM opc.api_token t
     JOIN opc.principal p
       ON p.company_id = t.company_id
      AND p.id = t.principal_id
     JOIN opc.company c
       ON c.id = t.company_id
     WHERE t.token_hash = $1
       AND t.revoked_at IS NULL
       AND (t.expires_at IS NULL OR t.expires_at > clock_timestamp())
       AND p.active = true
       AND c.status = 'ACTIVE'`,
    [tokenHash],
  );

  const row = res.rows[0];
  if (row === undefined) {
    return null;
  }

  return {
    companyId: companyId(row.company_id),
    principalId: principalId(row.principal_id),
    kind: row.kind,
  };
}

export interface BootstrapCompanyInput {
  readonly companyId?: CompanyId;
  readonly companyName: string;
  readonly rootOrgName?: string;
  readonly founderName?: string;
  readonly founderPrincipalId?: PrincipalId;
  readonly t0WorkerName?: string;
  readonly t0WorkerPrincipalId?: PrincipalId;
  readonly budgetAccountName?: string;
  readonly capMicroUsd: MicroUsd;
  readonly quotaPolicy: QuotaPolicy;
  readonly idempotencyKey: string;
}

export interface BootstrapCompanyResult {
  readonly companyId: CompanyId;
  readonly rootOrgId: OrgId;
  readonly founderPrincipalId: PrincipalId;
  /** Returned ONCE on initial creation (`replayed: false`); `null` on idempotent replay. */
  readonly founderToken: string | null;
  readonly t0WorkerPrincipalId: PrincipalId;
  /** Returned ONCE on initial creation (`replayed: false`); `null` on idempotent replay. */
  readonly t0WorkerToken: string | null;
  readonly budgetAccountId: string;
  readonly capMicroUsd: string;
  readonly quotaPolicy: QuotaPolicy;
  readonly commandId: string;
  readonly replayed: boolean;
}

/**
 * Deterministic no-model company bootstrap inside a single PostgreSQL transaction.
 * Seeds `company`, `company_guard`, root `organization`, founder `human` principal + all 18 core permissions + `audit.read_all` + API token,
 * initial T0 `service` principal + worker grants + API token, initial `budget_account`, explicit finite `agent_quota_policy`,
 * immutable `command_receipt`, `outbox_event`, and `audit_log`.
 */
export async function bootstrapCompany(
  pool: Pool,
  input: BootstrapCompanyInput,
): Promise<BootstrapCompanyResult> {
  const targetCompanyId =
    input.companyId !== undefined ? companyId(input.companyId) : companyId(randomUUID());
  const companyName = assertNonEmptyText(input.companyName, 'companyName');
  const rootOrgName =
    input.rootOrgName !== undefined
      ? assertNonEmptyText(input.rootOrgName, 'rootOrgName')
      : 'Root Organization';
  const founderName =
    input.founderName !== undefined
      ? assertNonEmptyText(input.founderName, 'founderName')
      : 'Founder';
  const t0WorkerName =
    input.t0WorkerName !== undefined
      ? assertNonEmptyText(input.t0WorkerName, 't0WorkerName')
      : 'T0-Worker';
  const budgetAccountName =
    input.budgetAccountName !== undefined
      ? assertNonEmptyText(input.budgetAccountName, 'budgetAccountName')
      : 'Primary Operating Account';
  const idempotencyKey = assertNonEmptyText(input.idempotencyKey, 'idempotencyKey');
  const validCap = nonNegativeMicroUsd(input.capMicroUsd);
  const validQuota = validateFiniteIntegerQuotaPolicy(input.quotaPolicy);

  const requestedFounderId =
    input.founderPrincipalId !== undefined ? principalId(input.founderPrincipalId) : null;
  const requestedT0WorkerId =
    input.t0WorkerPrincipalId !== undefined ? principalId(input.t0WorkerPrincipalId) : null;
  if (
    requestedFounderId !== null &&
    requestedT0WorkerId !== null &&
    requestedFounderId === requestedT0WorkerId
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'founderPrincipalId and t0WorkerPrincipalId must be distinct',
    );
  }

  const canonicalPayload = {
    companyName,
    rootOrgName,
    founderName,
    founderPrincipalId: requestedFounderId,
    t0WorkerName,
    t0WorkerPrincipalId: requestedT0WorkerId,
    budgetAccountName,
    capMicroUsd: validCap.toString(),
    quotaPolicy: validQuota,
  };
  const requestHash = computeCommandDigest({
    operation: 'BootstrapCompany',
    companyId: targetCompanyId,
    principalId: requestedFounderId ?? targetCompanyId,
    payload: canonicalPayload,
  });

  return await withTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
      `bootstrap:${targetCompanyId}`,
    ]);

    const existingCompany = await client.query<{ readonly id: string }>(
      'SELECT id FROM opc.company WHERE id = $1 FOR UPDATE',
      [targetCompanyId],
    );

    if (existingCompany.rows.length > 0) {
      const existingReceipt = await client.query<{
        readonly id: string;
        readonly idempotency_key: string;
        readonly request_hash: string;
        readonly result_json: Omit<BootstrapCompanyResult, 'replayed'>;
      }>(
        `SELECT id, idempotency_key, request_hash, result_json
         FROM opc.command_receipt
         WHERE company_id = $1 AND operation = 'BootstrapCompany'
         ORDER BY created_at ASC
         LIMIT 1`,
        [targetCompanyId],
      );

      const receipt = existingReceipt.rows[0];
      if (receipt === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Company already exists without bootstrap receipt', {
          companyId: targetCompanyId,
        });
      }
      if (receipt.idempotency_key !== idempotencyKey) {
        throw new OpcError(
          'CONFLICT_CAS',
          'Company has already been bootstrapped with a different idempotency key',
          { companyId: targetCompanyId },
        );
      }
      if (receipt.request_hash !== requestHash) {
        throw new OpcError(
          'IDEMPOTENCY_CONFLICT',
          'BootstrapCompany idempotency key reused with a different payload',
          { companyId: targetCompanyId, idempotencyKey },
        );
      }

      return {
        ...receipt.result_json,
        founderToken: null,
        t0WorkerToken: null,
        commandId: receipt.id,
        replayed: true,
      };
    }

    const rootOrgId = orgId(randomUUID());
    const founderId = requestedFounderId ?? principalId(randomUUID());
    let t0WorkerId = requestedT0WorkerId ?? principalId(randomUUID());
    if (t0WorkerId === founderId) {
      t0WorkerId = principalId(randomUUID());
    }
    const explicitIds = [requestedFounderId, requestedT0WorkerId].filter(
      (id): id is PrincipalId => id !== null,
    );
    if (explicitIds.length > 0) {
      const existingPrincipal = await client.query<{ readonly id: string }>(
        'SELECT id FROM opc.principal WHERE id = ANY($1::uuid[])',
        [explicitIds],
      );
      if (existingPrincipal.rows.length > 0) {
        throw new OpcError('CONFLICT_CAS', 'Requested bootstrap principal ID already exists', {
          principalId: existingPrincipal.rows[0]?.id,
        });
      }
    }
    const budgetAccountId = randomUUID();
    const receiptId = randomUUID();
    const founderTokenPair = generateApiToken();
    const t0TokenPair = generateApiToken();

    await client.query('INSERT INTO opc.company (id, name) VALUES ($1, $2)', [
      targetCompanyId,
      companyName,
    ]);
    await client.query('INSERT INTO opc.company_guard (company_id) VALUES ($1)', [
      targetCompanyId,
    ]);
    await client.query(
      `INSERT INTO opc.organization (company_id, id, parent_org_id, name)
       VALUES ($1, $2, NULL, $3)`,
      [targetCompanyId, rootOrgId, rootOrgName],
    );

    await client.query(
      `INSERT INTO opc.principal (company_id, id, org_id, kind, name, agent_lifecycle, active)
       VALUES
         ($1, $2, $3, 'human', $4, NULL, true),
         ($1, $5, $3, 'service', $6, NULL, true)`,
      [targetCompanyId, founderId, rootOrgId, founderName, t0WorkerId, t0WorkerName],
    );

    for (const permission of collectAllFounderPermissions()) {
      await client.query(
        `INSERT INTO opc.grant_record (company_id, id, principal_id, issuer_id, permission, purpose)
         VALUES ($1, $2, $3, $3, $4, 'bootstrap.founder')`,
        [targetCompanyId, randomUUID(), founderId, permission],
      );
    }

    for (const permission of T0_WORKER_PERMISSIONS) {
      await client.query(
        `INSERT INTO opc.grant_record (company_id, id, principal_id, issuer_id, permission, purpose)
         VALUES ($1, $2, $3, $4, $5, 'bootstrap.t0_worker')`,
        [targetCompanyId, randomUUID(), t0WorkerId, founderId, permission],
      );
    }

    await client.query(
      `INSERT INTO opc.api_token (company_id, id, principal_id, token_hash, label)
       VALUES
         ($1, $2, $3, $4, 'bootstrap-founder'),
         ($1, $5, $6, $7, 'bootstrap-t0-worker')`,
      [
        targetCompanyId,
        randomUUID(),
        founderId,
        founderTokenPair.tokenHash,
        randomUUID(),
        t0WorkerId,
        t0TokenPair.tokenHash,
      ],
    );

    await client.query(
      `INSERT INTO opc.budget_account (company_id, id, name, total_cap, allocated)
       VALUES ($1, $2, $3, $4, 0)`,
      [targetCompanyId, budgetAccountId, budgetAccountName, validCap.toString()],
    );

    await client.query(
      `INSERT INTO opc.agent_quota_policy (
         company_id, max_agents, max_requests, max_queued, max_wait_ms
       ) VALUES ($1, $2, $3, $4, $5)`,
      [
        targetCompanyId,
        validQuota.maxAgents,
        validQuota.maxRequests,
        validQuota.maxQueued,
        validQuota.maxWaitMs,
      ],
    );

    const receiptResult: BootstrapCompanyResult = {
      companyId: targetCompanyId,
      rootOrgId,
      founderPrincipalId: founderId,
      founderToken: null,
      t0WorkerPrincipalId: t0WorkerId,
      t0WorkerToken: null,
      budgetAccountId,
      capMicroUsd: validCap.toString(),
      quotaPolicy: validQuota,
      commandId: receiptId,
      replayed: false,
    };

    await client.query(
      `INSERT INTO opc.command_receipt (
         company_id, id, principal_id, operation, idempotency_key, request_hash, status, result_json
       ) VALUES ($1, $2, $3, 'BootstrapCompany', $4, $5, 'SUCCEEDED', $6::jsonb)`,
      [
        targetCompanyId,
        receiptId,
        founderId,
        idempotencyKey,
        requestHash,
        JSON.stringify(receiptResult),
      ],
    );

    await appendOutboxEvent(client, {
      companyId: targetCompanyId,
      eventType: 'company.bootstrapped',
      aggregateType: 'company',
      aggregateId: targetCompanyId,
      causationCommandId: receiptId,
      actorPrincipalId: founderId,
      payload: {
        companyName,
        rootOrgId,
        founderPrincipalId: founderId,
        t0WorkerPrincipalId: t0WorkerId,
        budgetAccountId,
        capMicroUsd: validCap.toString(),
        quotaPolicy: validQuota,
      },
    });

    await appendAuditLog(client, {
      companyId: targetCompanyId,
      principalId: founderId,
      operation: 'BootstrapCompany',
      targetType: 'company',
      targetId: targetCompanyId,
      commandReceiptId: receiptId,
      decision: 'ALLOW',
      reason: 'Company bootstrapped',
      metadata: {
        companyName,
        budgetAccountId,
        capMicroUsd: validCap.toString(),
      },
    });

    return {
      ...receiptResult,
      founderToken: founderTokenPair.rawToken,
      t0WorkerToken: t0TokenPair.rawToken,
    };
  });
}

export interface GrantPermissionInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly targetPrincipalId: PrincipalId;
  readonly permission: string;
  readonly idempotencyKey: string;
  readonly scopeRef?: string | null;
  readonly purpose?: string | null;
  readonly expiresAtMs?: number | null;
}

export interface GrantPermissionResult {
  readonly grantId: string;
  readonly companyId: CompanyId;
  readonly targetPrincipalId: PrincipalId;
  readonly permission: string;
  readonly scopeRef: string | null;
  readonly purpose: string | null;
  readonly expiresAtIso: string | null;
}

/**
 * Issues a permission grant (`opc.grant_record`) through `CommandBus` (`ManageAgentLifecycle`).
 */
export async function grantPermission(
  bus: CommandBus,
  input: GrantPermissionInput,
): Promise<CommandExecutionResult<GrantPermissionResult>> {
  const targetPrincipal = principalId(input.targetPrincipalId);
  const permission = assertNonEmptyText(input.permission, 'permission');
  const scopeRef = input.scopeRef ?? null;
  const purpose = input.purpose ?? null;

  let expiresAtIso: string | null = null;
  if (input.expiresAtMs !== undefined && input.expiresAtMs !== null) {
    if (!Number.isFinite(input.expiresAtMs)) {
      throw new OpcError('VALIDATION_ERROR', 'expiresAtMs must be a finite epoch millisecond value');
    }
    expiresAtIso = new Date(input.expiresAtMs).toISOString();
  }

  return await bus.execute<GrantPermissionResult>({
    command: 'ManageAgentLifecycle',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'grant_permission',
      targetPrincipalId: targetPrincipal,
      permission,
      scopeRef,
      purpose,
      expiresAtIso,
    },
    resolveAuthContext: async (tx) => {
      const targetRow = await tx.client.query<{ readonly company_id: string }>(
        'SELECT company_id FROM opc.principal WHERE id = $1',
        [targetPrincipal],
      );
      const found = targetRow.rows[0];
      if (found === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Target principal not found or access denied');
      }
      return {
        resource: {
          companyId: companyId(found.company_id),
        },
      };
    },
    handler: async (tx) => {
      const grantId = randomUUID();
      await tx.client.query(
        `INSERT INTO opc.grant_record (
           company_id, id, principal_id, issuer_id, permission, scope_ref, purpose, expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)`,
        [
          tx.companyId,
          grantId,
          targetPrincipal,
          tx.actor.principalId,
          permission,
          scopeRef,
          purpose,
          expiresAtIso,
        ],
      );

      const result: GrantPermissionResult = {
        grantId,
        companyId: tx.companyId,
        targetPrincipalId: targetPrincipal,
        permission,
        scopeRef,
        purpose,
        expiresAtIso,
      };

      return {
        result,
        targetType: 'grant_record',
        targetId: grantId,
        auditSummary: `Granted ${permission} to ${targetPrincipal}`,
        events: [
          {
            eventType: 'principal.grant_issued',
            aggregateType: 'principal',
            aggregateId: targetPrincipal,
            payload: {
              grantId,
              targetPrincipalId: targetPrincipal,
              permission,
              scopeRef,
              expiresAtIso,
            },
          },
        ],
      };
    },
  });
}

export interface CreatePrincipalInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly principalId?: PrincipalId;
  readonly orgId?: OrgId | null;
  readonly kind: ActorKind;
  readonly name: string;
  readonly agentLifecycle?: AgentLifecycle;
  readonly active?: boolean;
  readonly permissions?: readonly string[];
  readonly issueApiToken?: boolean;
  readonly tokenLabel?: string;
}

export interface CreatePrincipalResult {
  readonly principalId: PrincipalId;
  readonly companyId: CompanyId;
  readonly orgId: OrgId | null;
  readonly kind: ActorKind;
  readonly name: string;
  readonly agentLifecycle: AgentLifecycle | null;
  readonly active: boolean;
  readonly permissions: readonly string[];
  /** Returned ONCE when `issueApiToken: true` (`replayed: false`); `null` otherwise or on replay. */
  readonly apiToken: string | null;
}

async function resolveDefaultOrgId(
  client: PoolClient,
  targetCompanyId: CompanyId,
  requestedOrgId: OrgId | null | undefined,
): Promise<OrgId | null> {
  if (requestedOrgId === null) {
    return null;
  }
  if (requestedOrgId !== undefined) {
    return orgId(requestedOrgId);
  }
  const rootRes = await client.query<{ readonly id: string }>(
    'SELECT id FROM opc.organization WHERE company_id = $1 AND parent_org_id IS NULL',
    [targetCompanyId],
  );
  const rootRow = rootRes.rows[0];
  return rootRow !== undefined ? orgId(rootRow.id) : null;
}

/**
 * Creates a `human`, `agent`, or `service` principal under `company_guard` lock.
 * When `kind === 'agent'` and `agentLifecycle !== 'RETIRED'`, enforces `agent_quota_policy.max_agents`
 * counting all non-retired agents (including `CREATED`, `ACTIVE`, `SUSPENDED`, `QUARANTINED`).
 */
export async function createPrincipal(
  bus: CommandBus,
  input: CreatePrincipalInput,
): Promise<CommandExecutionResult<CreatePrincipalResult>> {
  if (!ACTOR_KINDS.includes(input.kind)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid principal kind: ${String(input.kind)}`);
  }
  const name = assertNonEmptyText(input.name, 'name');
  const requestedPrincipalId =
    input.principalId !== undefined ? principalId(input.principalId) : null;
  const requestedOrgId =
    input.orgId !== undefined && input.orgId !== null ? orgId(input.orgId) : input.orgId;

  let lifecycle: AgentLifecycle | null = null;
  if (input.kind === 'agent') {
    const resolved = input.agentLifecycle ?? 'ACTIVE';
    if (!AGENT_LIFECYCLES.includes(resolved)) {
      throw new OpcError('VALIDATION_ERROR', `Invalid agentLifecycle: ${String(resolved)}`);
    }
    lifecycle = resolved;
  } else if (input.agentLifecycle !== undefined) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'agentLifecycle may only be specified when kind === "agent"',
    );
  }

  const permissions = (input.permissions ?? []).map((perm, idx) =>
    assertNonEmptyText(perm, `permissions[${idx}]`),
  );
  const active = input.active ?? (lifecycle !== 'RETIRED');
  const issueApiToken = input.issueApiToken === true;
  const tokenLabel =
    input.tokenLabel !== undefined
      ? assertNonEmptyText(input.tokenLabel, 'tokenLabel')
      : `${input.kind}-token`;

  return await bus.execute<CreatePrincipalResult>({
    command: 'ManageAgentLifecycle',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'create_principal',
      principalId: requestedPrincipalId,
      orgId: requestedOrgId ?? null,
      kind: input.kind,
      name,
      agentLifecycle: lifecycle,
      active,
      permissions,
      issueApiToken,
      tokenLabel: issueApiToken ? tokenLabel : null,
    },
    resolveAuthContext: async (tx) => {
      if (requestedOrgId !== undefined && requestedOrgId !== null) {
        const orgRes = await tx.client.query<{ readonly company_id: string }>(
          'SELECT company_id FROM opc.organization WHERE id = $1',
          [requestedOrgId],
        );
        const orgRow = orgRes.rows[0];
        if (orgRow === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Organization not found or access denied');
        }
        return {
          resource: {
            companyId: companyId(orgRow.company_id),
          },
        };
      }
      return {};
    },
    handler: async (tx) => {
      const targetPrincipalId = requestedPrincipalId ?? principalId(randomUUID());
      if (requestedPrincipalId !== null) {
        const dupCheck = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.principal WHERE id = $1',
          [targetPrincipalId],
        );
        if (dupCheck.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'Principal ID already exists', {
            principalId: targetPrincipalId,
          });
        }
      }

      if (input.kind === 'agent' && lifecycle !== null && lifecycle !== 'RETIRED') {
        const policyRes = await tx.client.query<{
          readonly max_agents: number;
          readonly max_requests: number;
          readonly max_queued: number;
          readonly max_wait_ms: string | number;
        }>(
          `SELECT max_agents, max_requests, max_queued, max_wait_ms
           FROM opc.agent_quota_policy
           WHERE company_id = $1
           FOR UPDATE`,
          [tx.companyId],
        );
        const policyRow = policyRes.rows[0];
        if (policyRow === undefined) {
          throw new OpcError('VALIDATION_ERROR', 'Agent quota policy is not configured for company');
        }
        const policy: QuotaPolicy = {
          maxAgents: policyRow.max_agents,
          maxRequests: policyRow.max_requests,
          maxQueued: policyRow.max_queued,
          maxWaitMs: parseSafeIntColumn(policyRow.max_wait_ms, 'agent_quota_policy.max_wait_ms'),
        };

        const agentsRes = await tx.client.query<{ readonly agent_lifecycle: AgentLifecycle }>(
          `SELECT agent_lifecycle
           FROM opc.principal
           WHERE company_id = $1 AND kind = 'agent'`,
          [tx.companyId],
        );
        const occupiedHeadcount = countNonRetiredAgents(
          agentsRes.rows.map((r) => ({ lifecycle: r.agent_lifecycle })),
        );
        assertHeadcountAdmission(policy, occupiedHeadcount);
      }

      const resolvedOrgId = await resolveDefaultOrgId(tx.client, tx.companyId, requestedOrgId);

      await tx.client.query(
        `INSERT INTO opc.principal (
           company_id, id, org_id, kind, name, agent_lifecycle, active
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [tx.companyId, targetPrincipalId, resolvedOrgId, input.kind, name, lifecycle, active],
      );

      for (const perm of permissions) {
        await tx.client.query(
          `INSERT INTO opc.grant_record (company_id, id, principal_id, issuer_id, permission, purpose)
           VALUES ($1, $2, $3, $4, $5, 'principal.create')`,
          [tx.companyId, randomUUID(), targetPrincipalId, tx.actor.principalId, perm],
        );
      }

      let rawToken: string | null = null;
      if (issueApiToken) {
        const pair = generateApiToken();
        rawToken = pair.rawToken;
        await tx.client.query(
          `INSERT INTO opc.api_token (company_id, id, principal_id, token_hash, label)
           VALUES ($1, $2, $3, $4, $5)`,
          [tx.companyId, randomUUID(), targetPrincipalId, pair.tokenHash, tokenLabel],
        );
      }

      const baseResult: CreatePrincipalResult = {
        principalId: targetPrincipalId,
        companyId: tx.companyId,
        orgId: resolvedOrgId,
        kind: input.kind,
        name,
        agentLifecycle: lifecycle,
        active,
        permissions,
        apiToken: null,
      };

      return {
        result: { ...baseResult, apiToken: rawToken },
        receiptResult: baseResult,
        targetType: 'principal',
        targetId: targetPrincipalId,
        auditSummary: `Created ${input.kind} principal ${name}`,
        events: [
          {
            eventType: 'principal.created',
            aggregateType: 'principal',
            aggregateId: targetPrincipalId,
            payload: {
              principalId: targetPrincipalId,
              orgId: resolvedOrgId,
              kind: input.kind,
              name,
              agentLifecycle: lifecycle,
              active,
            },
          },
        ],
      };
    },
  });
}

export interface SetQuotaPolicyInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly expectedVersion: number;
  readonly maxAgents: number;
  readonly maxRequests: number;
  readonly maxQueued: number;
  readonly maxWaitMs: number;
  readonly approvalRef?: string;
}

export interface SetQuotaPolicyResult {
  readonly companyId: CompanyId;
  readonly maxAgents: number;
  readonly maxRequests: number;
  readonly maxQueued: number;
  readonly maxWaitMs: number;
  readonly version: number;
  readonly approvalRef: string | null;
  readonly currentNonRetiredAgents: number;
  readonly currentOccupiedRequestSlots: number;
  readonly headcountOverLimit: boolean;
  readonly requestsOverLimit: boolean;
  readonly overLimit: boolean;
}

export interface QuotaOverview {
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

export interface GetQuotaOverviewInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
}

/**
 * Reads `opc.agent_quota_policy` together with the 4 separated live counters
 * (`headcount`, `runningDistinctAgents`, `occupiedSlots`, `queuedCount`) inside an
 * active `CommandBus` transaction.
 */
export async function getQuotaOverviewInTx(tx: LockedCommandTx): Promise<QuotaOverview> {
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
    throw new OpcError('VALIDATION_ERROR', 'Agent quota policy is not configured for company');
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
  const queuedCount = parseSafeIntColumn(queuedRes.rows[0]?.cnt ?? 0, 'quota.queuedCount');

  const maxAgents = policyRow.max_agents;
  const maxRequests = policyRow.max_requests;
  const maxQueued = policyRow.max_queued;
  const maxWaitMs = parseSafeIntColumn(policyRow.max_wait_ms, 'agent_quota_policy.max_wait_ms');
  const version = parseSafeIntColumn(policyRow.version, 'agent_quota_policy.version');
  const headcountOverLimit = headcount > maxAgents;
  const requestsOverLimit = occupiedSlots > maxRequests;
  const overLimit = headcountOverLimit || requestsOverLimit;

  return {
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
}

/**
 * Authorized read query returning the company's quota policy and 4 separated live counters (`QueryAuthorizedView`).
 */
export async function getQuotaOverview(
  bus: CommandBus,
  input: GetQuotaOverviewInput,
): Promise<CommandExecutionResult<QuotaOverview>> {
  return await bus.execute<QuotaOverview>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: { view: 'QuotaOverview' },
    handler: async (tx) => {
      const overview = await getQuotaOverviewInTx(tx);
      return {
        result: overview,
        targetType: 'agent_quota_policy',
        targetId: tx.companyId,
        auditSummary: 'Read quota policy & live counts',
      };
    },
  });
}

/**
 * Updates `opc.agent_quota_policy` with CAS `expectedVersion`.
 * Lowering limits below current headcount or occupied slots succeeds and reports `overLimit: true`
 * without deleting existing agents or in-flight request tickets.
 */
export async function setQuotaPolicy(
  bus: CommandBus,
  input: SetQuotaPolicyInput,
): Promise<CommandExecutionResult<SetQuotaPolicyResult>> {
  const expectedVersion = assertPositiveSafeInt(input.expectedVersion, 'expectedVersion');
  const policy = validateFiniteIntegerQuotaPolicy({
    maxAgents: input.maxAgents,
    maxRequests: input.maxRequests,
    maxQueued: input.maxQueued,
    maxWaitMs: input.maxWaitMs,
  });
  const approvalRef =
    input.approvalRef !== undefined ? assertNonEmptyText(input.approvalRef, 'approvalRef') : null;

  return await bus.execute<SetQuotaPolicyResult>({
    command: 'SetQuotaPolicy',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      expectedVersion,
      ...policy,
      ...(approvalRef !== null ? { approvalRef } : {}),
    },
    handler: async (tx) => {
      const currentRes = await tx.client.query<{ readonly version: string | number }>(
        `SELECT version
         FROM opc.agent_quota_policy
         WHERE company_id = $1
         FOR UPDATE`,
        [tx.companyId],
      );
      const currentRow = currentRes.rows[0];
      if (currentRow === undefined) {
        throw new OpcError('VALIDATION_ERROR', 'Quota policy does not exist for company');
      }
      const actualVersion = parseSafeIntColumn(currentRow.version, 'agent_quota_policy.version');
      if (actualVersion !== expectedVersion) {
        throw new OpcError('CONFLICT_CAS', 'Quota policy version mismatch', {
          expectedVersion,
          actualVersion,
        });
      }

      const updatedRes = await tx.client.query<{ readonly version: string | number }>(
        `UPDATE opc.agent_quota_policy
         SET max_agents = $2,
             max_requests = $3,
             max_queued = $4,
             max_wait_ms = $5,
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND version = $6
         RETURNING version`,
        [
          tx.companyId,
          policy.maxAgents,
          policy.maxRequests,
          policy.maxQueued,
          policy.maxWaitMs,
          expectedVersion,
        ],
      );
      const updatedRow = updatedRes.rows[0];
      if (updatedRow === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Quota policy CAS update conflicted');
      }
      const nextVersion = parseSafeIntColumn(updatedRow.version, 'agent_quota_policy.version');

      const agentsRes = await tx.client.query<{ readonly agent_lifecycle: AgentLifecycle }>(
        `SELECT agent_lifecycle
         FROM opc.principal
         WHERE company_id = $1 AND kind = 'agent'`,
        [tx.companyId],
      );
      const currentNonRetiredAgents = countNonRetiredAgents(
        agentsRes.rows.map((r) => ({ lifecycle: r.agent_lifecycle })),
      );

      const ticketsRes = await tx.client.query<{ readonly state: RequestTicketState }>(
        `SELECT state
         FROM opc.agent_request_ticket
         WHERE company_id = $1 AND state IN ('RESERVED', 'HANDOFF_MARKED', 'UNKNOWN')`,
        [tx.companyId],
      );
      const currentOccupiedRequestSlots = countOccupiedRequestSlots(ticketsRes.rows);

      const headcountOverLimit = currentNonRetiredAgents > policy.maxAgents;
      const requestsOverLimit = currentOccupiedRequestSlots > policy.maxRequests;
      const overLimit = headcountOverLimit || requestsOverLimit;

      const result: SetQuotaPolicyResult = {
        companyId: tx.companyId,
        ...policy,
        version: nextVersion,
        approvalRef,
        currentNonRetiredAgents,
        currentOccupiedRequestSlots,
        headcountOverLimit,
        requestsOverLimit,
        overLimit,
      };

      return {
        result,
        targetType: 'agent_quota_policy',
        targetId: tx.companyId,
        auditSummary:
          approvalRef !== null
            ? `Updated quota policy to v${nextVersion} (approval=${approvalRef})`
            : `Updated quota policy to v${nextVersion}`,
        ...(approvalRef !== null ? { auditMetadata: { approvalRef } } : {}),
        events: [
          {
            eventType: 'quota.policy_updated',
            aggregateType: 'agent_quota_policy',
            aggregateId: tx.companyId,
            payload: {
              ...policy,
              version: nextVersion,
              currentNonRetiredAgents,
              currentOccupiedRequestSlots,
              overLimit,
              ...(approvalRef !== null ? { approvalRef } : {}),
            },
          },
        ],
      };
    },
  });
}

export interface StopCompanyInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly reason?: string;
}

export interface InFlightLeaseSummary {
  readonly leaseId: LeaseId;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly workerPrincipalId: PrincipalId;
  readonly epoch: number;
  readonly stopEpoch: number;
  readonly recoveryEpoch: number;
  readonly expiresAtIso: string;
}

export interface InFlightDispatchAttemptSummary {
  readonly dispatchAttemptId: string;
  readonly actionIntentId: ActionId;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly ticketId: TicketId | null;
  readonly producerPrincipalId: PrincipalId;
  readonly attemptNo: number;
  readonly status: 'HANDOFF_MARKED' | 'UNKNOWN';
  readonly stopEpoch: number;
  readonly handoffAtIso: string | null;
}

export interface StopCompanyResult {
  readonly companyId: CompanyId;
  readonly stopped: true;
  readonly stopEpoch: number;
  readonly recoveryEpoch: number;
  readonly reason: string;
  readonly activeLeases: readonly InFlightLeaseSummary[];
  readonly inFlightDispatchAttempts: readonly InFlightDispatchAttemptSummary[];
}

/**
 * Triggers an emergency company stop: sets `stopped = true`, increments `stop_epoch`,
 * blocks subsequent normal mutations with `COMPANY_STOPPED`, and reports in-flight active leases
 * plus `HANDOFF_MARKED`/`UNKNOWN` dispatch attempts.
 */
export async function stopCompany(
  bus: CommandBus,
  input: StopCompanyInput,
): Promise<CommandExecutionResult<StopCompanyResult>> {
  const reason =
    input.reason !== undefined
      ? assertNonEmptyText(input.reason, 'reason')
      : 'operator_stop';

  return await bus.execute<StopCompanyResult>({
    command: 'StopCompany',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: { reason },
    handler: async (tx) => {
      const updatedRes = await tx.client.query<{
        readonly stop_epoch: string | number;
        readonly recovery_epoch: string | number;
      }>(
        `UPDATE opc.company_guard
         SET stopped = true,
             stop_epoch = stop_epoch + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1
         RETURNING stop_epoch, recovery_epoch`,
        [tx.companyId],
      );
      const updated = updatedRes.rows[0];
      if (updated === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Company guard not found');
      }
      const nextStopEpoch = parseSafeIntColumn(updated.stop_epoch, 'company_guard.stop_epoch');
      const recoveryEpoch = parseSafeIntColumn(
        updated.recovery_epoch,
        'company_guard.recovery_epoch',
      );

      const leaseRows = await tx.client.query<{
        readonly id: string;
        readonly task_id: string;
        readonly step_id: string;
        readonly run_id: string;
        readonly worker_principal_id: string;
        readonly epoch: string | number;
        readonly stop_epoch: string | number;
        readonly recovery_epoch: string | number;
        readonly expires_at: Date | string;
      }>(
        `SELECT
           id, task_id, step_id, run_id, worker_principal_id,
           epoch, stop_epoch, recovery_epoch, expires_at
         FROM opc.lease
         WHERE company_id = $1 AND active = true AND revoked = false
         ORDER BY created_at ASC, id ASC`,
        [tx.companyId],
      );

      const activeLeases: InFlightLeaseSummary[] = leaseRows.rows.map((row) => ({
        leaseId: leaseId(row.id),
        taskId: taskId(row.task_id),
        stepId: stepId(row.step_id),
        runId: runId(row.run_id),
        workerPrincipalId: principalId(row.worker_principal_id),
        epoch: parseSafeIntColumn(row.epoch, 'lease.epoch'),
        stopEpoch: parseSafeIntColumn(row.stop_epoch, 'lease.stop_epoch'),
        recoveryEpoch: parseSafeIntColumn(row.recovery_epoch, 'lease.recovery_epoch'),
        expiresAtIso: parseTimestampColumn(row.expires_at, 'lease.expires_at').iso,
      }));

      const attemptRows = await tx.client.query<{
        readonly id: string;
        readonly action_intent_id: string;
        readonly task_id: string;
        readonly step_id: string;
        readonly run_id: string;
        readonly lease_id: string;
        readonly ticket_id: string | null;
        readonly producer_principal_id: string;
        readonly attempt_no: number;
        readonly status: 'HANDOFF_MARKED' | 'UNKNOWN';
        readonly stop_epoch: string | number;
        readonly handoff_at: Date | string | null;
      }>(
        `SELECT
           id, action_intent_id, task_id, step_id, run_id, lease_id, ticket_id,
           producer_principal_id, attempt_no, status, stop_epoch, handoff_at
         FROM opc.dispatch_attempt
         WHERE company_id = $1 AND status IN ('HANDOFF_MARKED', 'UNKNOWN')
         ORDER BY created_at ASC, id ASC`,
        [tx.companyId],
      );

      const inFlightDispatchAttempts: InFlightDispatchAttemptSummary[] = attemptRows.rows.map(
        (row) => ({
          dispatchAttemptId: row.id,
          actionIntentId: actionId(row.action_intent_id),
          taskId: taskId(row.task_id),
          stepId: stepId(row.step_id),
          runId: runId(row.run_id),
          leaseId: leaseId(row.lease_id),
          ticketId: row.ticket_id !== null ? ticketId(row.ticket_id) : null,
          producerPrincipalId: principalId(row.producer_principal_id),
          attemptNo: row.attempt_no,
          status: row.status,
          stopEpoch: parseSafeIntColumn(row.stop_epoch, 'dispatch_attempt.stop_epoch'),
          handoffAtIso:
            row.handoff_at !== null
              ? parseTimestampColumn(row.handoff_at, 'dispatch_attempt.handoff_at').iso
              : null,
        }),
      );

      const result: StopCompanyResult = {
        companyId: tx.companyId,
        stopped: true,
        stopEpoch: nextStopEpoch,
        recoveryEpoch,
        reason,
        activeLeases,
        inFlightDispatchAttempts,
      };

      return {
        result,
        targetType: 'company_guard',
        targetId: tx.companyId,
        auditSummary: reason,
        events: [
          {
            eventType: 'company.stopped',
            aggregateType: 'company',
            aggregateId: tx.companyId,
            payload: {
              stopEpoch: nextStopEpoch,
              recoveryEpoch,
              reason,
              activeLeaseCount: activeLeases.length,
              inFlightDispatchCount: inFlightDispatchAttempts.length,
            },
          },
        ],
      };
    },
  });
}

export interface RearmCompanyInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly expectedStopEpoch: number;
  readonly expectedRecoveryEpoch?: number | undefined;
  readonly approvalRef: string;
  readonly reconciliationInventoryRef?: string | undefined;
  readonly reason?: string | undefined;
}

export interface RearmCompanyResult {
  readonly companyId: CompanyId;
  readonly stopped: false;
  readonly stopEpoch: number;
  readonly recoveryEpoch: number;
  readonly approvalRef: string;
  readonly reconciliationInventoryRef?: string | null | undefined;
  readonly reason: string | null;
}

export type { ExternalRecoveryAuthorityReader, ExternalRecoveryAuthorityStateSnapshot };

export interface RearmCompanyDeps {
  readonly recoveryAuthority?: ExternalRecoveryAuthorityReader | undefined;
}

/**
 * Safely rearms a stopped company after validating `expectedStopEpoch` (and optional `expectedRecoveryEpoch`) CAS,
 * DR drill verdict/inventory, completed failover handover + external authority ownership (when restored to a persistent
 * failover target), and a non-empty `approvalRef`.
 * Increments BOTH `stop_epoch` and `recovery_epoch`, clears `stopped`, and NEVER revives old leases.
 */
export async function rearmCompany(
  bus: CommandBus,
  input: RearmCompanyInput,
  deps?: RearmCompanyDeps,
): Promise<CommandExecutionResult<RearmCompanyResult>> {
  const expectedStopEpoch = assertNonNegativeSafeInt(input.expectedStopEpoch, 'expectedStopEpoch');
  const expectedRecoveryEpoch =
    input.expectedRecoveryEpoch !== undefined
      ? assertNonNegativeSafeInt(input.expectedRecoveryEpoch, 'expectedRecoveryEpoch')
      : undefined;
  const approvalRef = assertNonEmptyText(input.approvalRef, 'approvalRef');
  const reconciliationInventoryRef =
    input.reconciliationInventoryRef !== undefined
      ? assertNonEmptyText(input.reconciliationInventoryRef, 'reconciliationInventoryRef')
      : null;
  const reason = input.reason !== undefined ? assertNonEmptyText(input.reason, 'reason') : null;

  const runRearm = async (): Promise<CommandExecutionResult<RearmCompanyResult>> =>
    await bus.execute<RearmCompanyResult>({
      command: 'RearmCompany',
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      idempotencyKey: input.idempotencyKey,
      payload: {
        expectedStopEpoch,
        ...(expectedRecoveryEpoch !== undefined ? { expectedRecoveryEpoch } : {}),
        approvalRef,
        ...(reconciliationInventoryRef !== null ? { reconciliationInventoryRef } : {}),
        ...(reason !== null ? { reason } : {}),
      },
      handler: async (tx) => {
      if (tx.guard.fencedSourcePermanently) {
        throw new OpcError(
          'FORBIDDEN',
          'Company source site is permanently fenced after disaster recovery failover; rearm the restored target site instead',
          {
            companyId: tx.companyId,
            stopEpoch: tx.guard.stopEpoch,
            recoveryEpoch: tx.guard.recoveryEpoch,
          },
        );
      }
      if (tx.guard.stopEpoch !== expectedStopEpoch) {
        throw new OpcError('CONFLICT_CAS', 'Company stop_epoch mismatch on rearm', {
          expectedStopEpoch,
          actualStopEpoch: tx.guard.stopEpoch,
        });
      }
      if (expectedRecoveryEpoch !== undefined && tx.guard.recoveryEpoch !== expectedRecoveryEpoch) {
        throw new OpcError('CONFLICT_CAS', 'Company recovery_epoch mismatch on rearm', {
          expectedRecoveryEpoch,
          actualRecoveryEpoch: tx.guard.recoveryEpoch,
        });
      }
      if (!tx.guard.stopped) {
        throw new OpcError('INVALID_STATE_TRANSITION', 'Cannot rearm a company that is not stopped');
      }

      const drRearmRequired = tx.guard.requiresDrRearm || reconciliationInventoryRef !== null;
      if (drRearmRequired) {
        if (expectedRecoveryEpoch === undefined) {
          throw new OpcError(
            'CONFLICT_CAS',
            'expectedRecoveryEpoch is required when rearming after a disaster recovery drill',
            {
              actualRecoveryEpoch: tx.guard.recoveryEpoch,
              drRequiredRecoveryEpoch: tx.guard.drRequiredRecoveryEpoch,
            },
          );
        }
        if (
          tx.guard.drRequiredRecoveryEpoch !== null &&
          expectedRecoveryEpoch !== tx.guard.drRequiredRecoveryEpoch
        ) {
          throw new OpcError(
            'CONFLICT_CAS',
            'expectedRecoveryEpoch does not match required DR recovery_epoch',
            {
              expectedRecoveryEpoch,
              drRequiredRecoveryEpoch: tx.guard.drRequiredRecoveryEpoch,
            },
          );
        }
        if (reconciliationInventoryRef === null) {
          throw new OpcError(
            'CONFLICT_CAS',
            'reconciliationInventoryRef is required when rearming after a disaster recovery drill',
            {
              actualRecoveryEpoch: tx.guard.recoveryEpoch,
            },
          );
        }

        const latestDrillRes = await tx.client.query<{
          readonly id: string;
          readonly verdict: string;
          readonly reconciliation_inventory_ref: string;
          readonly stop_epoch_at_drill: string | number;
          readonly restore_verified: boolean;
        }>(
          `SELECT id, verdict, reconciliation_inventory_ref, stop_epoch_at_drill, restore_verified
           FROM opc.recovery_drill
           WHERE company_id = $1
             AND new_recovery_epoch = $2
           ORDER BY created_at DESC, id DESC
           LIMIT 1`,
          [tx.companyId, tx.guard.recoveryEpoch],
        );
        const latestDrill = latestDrillRes.rows[0];
        if (latestDrill === undefined) {
          throw new OpcError(
            'CONFLICT_CAS',
            'No recovery_drill exists for the current recovery_epoch to authorize DR rearm',
            {
              companyId: tx.companyId,
              recoveryEpoch: tx.guard.recoveryEpoch,
            },
          );
        }
        if (latestDrill.verdict !== 'REARM_CANDIDATE') {
          throw new OpcError(
            'FORBIDDEN',
            `Cannot rearm company after disaster recovery drill verdict ${latestDrill.verdict}`,
            {
              drillId: latestDrill.id,
              verdict: latestDrill.verdict,
              recoveryEpoch: tx.guard.recoveryEpoch,
            },
          );
        }
        if (latestDrill.restore_verified !== true) {
          throw new OpcError(
            'CONFLICT_CAS',
            'Cannot rearm company: latest recovery_drill did not verify an independent restore',
            {
              drillId: latestDrill.id,
              recoveryEpoch: tx.guard.recoveryEpoch,
            },
          );
        }
        const drillStopEpoch = parseSafeIntColumn(
          latestDrill.stop_epoch_at_drill,
          'recovery_drill.stop_epoch_at_drill',
        );
        if (drillStopEpoch !== tx.guard.stopEpoch) {
          throw new OpcError(
            'CONFLICT_CAS',
            'Company stop_epoch changed after verified recovery_drill; re-run DR verification before rearm',
            {
              drillId: latestDrill.id,
              drillStopEpoch,
              actualStopEpoch: tx.guard.stopEpoch,
            },
          );
        }
        if (latestDrill.reconciliation_inventory_ref !== reconciliationInventoryRef) {
          throw new OpcError(
            'CONFLICT_CAS',
            'reconciliationInventoryRef does not match latest verified REARM_CANDIDATE recovery_drill',
            {
              drillId: latestDrill.id,
              expectedInventoryRef: latestDrill.reconciliation_inventory_ref,
              suppliedInventoryRef: reconciliationInventoryRef,
            },
          );
        }
      }

      // B2 F-008 / F-004: Persistent failover targets MUST have completed handover AND hold current
      // single-target ownership in the external recovery authority across BOTH DR rearm AND subsequent
      // operational rearms. Require an authority writer (`advanceActiveOwnerEpoch`) and allow durable
      // resumable recovery if a prior rearm advanced the authority from E -> E+1 before PG rolled back.
      const recoveryAuthority = deps?.recoveryAuthority ?? bus.recoveryAuthority;
      let authorityAlreadyAdvancedForResumableRearm = false;
      if (tx.guard.drHandoverTargetId !== null) {
        if (!tx.guard.drHandoverCompleted) {
          throw new OpcError(
            'CONFLICT_CAS',
            'Cannot rearm failover target: disaster recovery handover did not complete on this target',
            {
              companyId: tx.companyId,
              targetId: tx.guard.drHandoverTargetId,
              recoveryEpoch: tx.guard.recoveryEpoch,
            },
          );
        }
        if (recoveryAuthority === undefined) {
          throw new OpcError(
            'CONFLICT_CAS',
            'Cannot rearm failover target without external recovery authority verification',
            {
              companyId: tx.companyId,
              targetId: tx.guard.drHandoverTargetId,
              recoveryEpoch: tx.guard.recoveryEpoch,
            },
          );
        }
        if (recoveryAuthority.advanceActiveOwnerEpoch === undefined) {
          throw new OpcError(
            'CONFLICT_CAS',
            'Cannot rearm failover target without an external recovery authority writer (advanceActiveOwnerEpoch)',
            {
              companyId: tx.companyId,
              targetId: tx.guard.drHandoverTargetId,
              recoveryEpoch: tx.guard.recoveryEpoch,
            },
          );
        }
        const authority = await recoveryAuthority.readAuthorityState(tx.companyId);
        const exactOwnerMatch =
          authority.activeOwnerTargetId === tx.guard.drHandoverTargetId &&
          authority.activeOwnerEpoch === tx.guard.recoveryEpoch &&
          authority.recoveryEpoch === tx.guard.recoveryEpoch;
        const resumableCrashRecoveryMatch =
          authority.activeOwnerTargetId === tx.guard.drHandoverTargetId &&
          authority.activeOwnerEpoch === tx.guard.recoveryEpoch + 1 &&
          authority.recoveryEpoch === tx.guard.recoveryEpoch + 1 &&
          authority.previousActiveOwnerEpoch === tx.guard.recoveryEpoch;

        if (!exactOwnerMatch && !resumableCrashRecoveryMatch) {
          throw new OpcError(
            'FORBIDDEN',
            'Failover target is not the current external recovery authority owner for this recovery_epoch',
            {
              companyId: tx.companyId,
              targetId: tx.guard.drHandoverTargetId,
              localRecoveryEpoch: tx.guard.recoveryEpoch,
              authorityRecoveryEpoch: authority.recoveryEpoch,
              authorityOwnerTargetId: authority.activeOwnerTargetId,
              authorityOwnerEpoch: authority.activeOwnerEpoch,
              previousActiveOwnerEpoch: authority.previousActiveOwnerEpoch ?? null,
            },
          );
        }
        authorityAlreadyAdvancedForResumableRearm = resumableCrashRecoveryMatch;
      } else if (recoveryAuthority !== undefined) {
        const authority = await recoveryAuthority.readAuthorityState(tx.companyId);
        if (
          authority.recoveryEpoch > tx.guard.recoveryEpoch ||
          authority.activeOwnerTargetId !== null ||
          (authority.pendingPriorOwnerFencingTargetId !== undefined &&
            authority.pendingPriorOwnerFencingTargetId !== null)
        ) {
          throw new OpcError(
            'FORBIDDEN',
            'Site cannot rearm because external recovery authority epoch or ownership has moved to a failover target',
            {
              companyId: tx.companyId,
              localRecoveryEpoch: tx.guard.recoveryEpoch,
              authorityRecoveryEpoch: authority.recoveryEpoch,
              authorityOwnerTargetId: authority.activeOwnerTargetId,
            },
          );
        }
      }

      const updateSql =
        expectedRecoveryEpoch !== undefined
          ? `UPDATE opc.company_guard
             SET stopped = false,
                 stop_epoch = stop_epoch + 1,
                 recovery_epoch = recovery_epoch + 1,
                 requires_dr_rearm = false,
                 dr_required_recovery_epoch = NULL,
                 updated_at = clock_timestamp()
             WHERE company_id = $1
               AND stop_epoch = $2
               AND recovery_epoch = $3
               AND stopped = true
               AND fenced_source_permanently = false
             RETURNING stop_epoch, recovery_epoch`
          : `UPDATE opc.company_guard
             SET stopped = false,
                 stop_epoch = stop_epoch + 1,
                 recovery_epoch = recovery_epoch + 1,
                 requires_dr_rearm = false,
                 dr_required_recovery_epoch = NULL,
                 updated_at = clock_timestamp()
             WHERE company_id = $1
               AND stop_epoch = $2
               AND stopped = true
               AND requires_dr_rearm = false
               AND fenced_source_permanently = false
             RETURNING stop_epoch, recovery_epoch`;
      const updateParams =
        expectedRecoveryEpoch !== undefined
          ? [tx.companyId, expectedStopEpoch, expectedRecoveryEpoch]
          : [tx.companyId, expectedStopEpoch];

      const updatedRes = await tx.client.query<{
        readonly stop_epoch: string | number;
        readonly recovery_epoch: string | number;
      }>(updateSql, updateParams);
      const updated = updatedRes.rows[0];
      if (updated === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Company rearm CAS update conflicted');
      }

      const stopEpoch = parseSafeIntColumn(updated.stop_epoch, 'company_guard.stop_epoch');
      const recoveryEpoch = parseSafeIntColumn(
        updated.recovery_epoch,
        'company_guard.recovery_epoch',
      );

      if (
        tx.guard.drHandoverTargetId !== null &&
        !authorityAlreadyAdvancedForResumableRearm
      ) {
        await recoveryAuthority!.advanceActiveOwnerEpoch!(
          tx.companyId,
          tx.guard.recoveryEpoch,
          tx.guard.drHandoverTargetId,
          recoveryEpoch,
        );
      }

      const result: RearmCompanyResult = {
        companyId: tx.companyId,
        stopped: false,
        stopEpoch,
        recoveryEpoch,
        approvalRef,
        ...(reconciliationInventoryRef !== null ? { reconciliationInventoryRef } : {}),
        reason,
      };

      return {
        result,
        targetType: 'company_guard',
        targetId: tx.companyId,
        auditSummary:
          reason !== null
            ? `Rearmed company with approval ${approvalRef}: ${reason}`
            : `Rearmed company with approval ${approvalRef}`,
        auditMetadata: {
          approvalRef,
          ...(expectedRecoveryEpoch !== undefined ? { expectedRecoveryEpoch } : {}),
          ...(reconciliationInventoryRef !== null ? { reconciliationInventoryRef } : {}),
          ...(reason !== null ? { reason } : {}),
        },
        events: [
          {
            eventType: 'company.rearmed',
            aggregateType: 'company',
            aggregateId: tx.companyId,
            payload: {
              stopEpoch,
              recoveryEpoch,
              approvalRef,
              ...(expectedRecoveryEpoch !== undefined ? { expectedRecoveryEpoch } : {}),
              ...(reconciliationInventoryRef !== null ? { reconciliationInventoryRef } : {}),
              ...(reason !== null ? { reason } : {}),
            },
          },
        ],
      };
    },
  });

  if (bus.recoveryAuthority === undefined && deps?.recoveryAuthority?.withCompanyFence !== undefined) {
    return await deps.recoveryAuthority.withCompanyFence(input.companyId, runRearm);
  }
  return await runRearm();
}
