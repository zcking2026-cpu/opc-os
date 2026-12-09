import { randomUUID } from 'node:crypto';
import {
  countOccupiedRequestSlots,
  evaluateCommandAuthorization,
  selectFairQueuedTickets,
  type QueuedTicketCandidate,
  type QuotaPolicy,
  type RequestTicketState,
} from '@opc/domain';
import {
  OpcError,
  companyId,
  computeCommandDigest,
  leaseId,
  principalId,
  runId,
  stepId,
  taskId,
  ticketId,
  type CompanyId,
  type LeaseId,
  type PrincipalId,
  type RunId,
  type StepId,
  type TaskId,
  type TicketId,
} from '@opc/shared';
import type { Pool, PoolClient } from 'pg';
import {
  CommandBus,
  wasDeniedAuditRecorded,
  type CommandExecutionResult,
  type CommandOutboxEventInput,
} from '../bus.js';
import { withTransaction } from '../db/client.js';
import {
  appendOutboxEvent,
  assertNonEmptyText,
  assertPositiveSafeInt,
  assertUuidString,
  lockCompanyGuard,
  parseBigIntColumn,
  parseNonNegativeBigIntInput,
  parseSafeIntColumn,
  parseTimestampColumn,
} from '../repositories/guard.js';

export const DEFAULT_DISPATCH_TTL_MS = 30_000;
export const DEFAULT_QUEUE_AGING_HALF_LIFE_MS = 5_000;
const PG_INT4_MIN = -2_147_483_648;
const PG_INT4_MAX = 2_147_483_647;

export type ProviderAccountStatus = 'ACTIVE' | 'FROZEN' | 'DISABLED';
export type ProviderLimitDimension = 'CONCURRENCY' | 'RPM' | 'TPM';
export type ProviderLimitRuleStatus = 'ACTIVE' | 'FROZEN' | 'RETIRED';

export interface RegisterProviderAccountInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly providerAccountId?: string;
  readonly providerName: string;
  readonly accountFingerprint: string;
  readonly credentialRef: string;
  readonly providerVersionTag?: string;
  readonly status?: ProviderAccountStatus;
}

export interface UpdateProviderAccountVersionTagInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly providerAccountId: string;
  readonly providerVersionTag: string;
}

export interface ProviderAccountView {
  readonly providerAccountId: string;
  readonly companyId: CompanyId;
  readonly providerName: string;
  readonly accountFingerprint: string;
  readonly credentialRef: string;
  readonly providerVersionTag: string;
  readonly status: ProviderAccountStatus;
  readonly version: number;
  readonly createdAtIso: string;
}

export interface AddProviderLimitRuleInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly ruleId?: string;
  readonly providerAccountId: string;
  readonly deploymentRef?: string | null;
  readonly dimension: ProviderLimitDimension;
  readonly limitValue: bigint | number | string;
  readonly windowMs?: bigint | number | string;
  readonly status?: ProviderLimitRuleStatus;
}

export interface ProviderLimitRuleView {
  readonly ruleId: string;
  readonly companyId: CompanyId;
  readonly providerAccountId: string;
  readonly deploymentRef: string | null;
  readonly dimension: ProviderLimitDimension;
  readonly limitValue: string;
  readonly windowMs: string;
  readonly status: ProviderLimitRuleStatus;
  readonly version: number;
  readonly createdAtIso: string;
}

export interface RequestGatewaySlotInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly ticketId?: TicketId;
  readonly taskId?: TaskId | null;
  readonly stepId?: StepId | null;
  readonly runId?: RunId | null;
  readonly leaseId?: LeaseId | null;
  readonly providerAccountId?: string | null;
  readonly deploymentRef?: string | null;
  readonly requestKind: string;
  readonly requestKey: string;
  readonly payload?: unknown;
  readonly requestedTokens?: bigint | number | string;
  readonly priority?: number;
  readonly requestDeadlineIso?: string;
  readonly requestTimeoutMs?: number;
  readonly dispatchTtlMs?: number;
  readonly agingHalfLifeMs?: number;
}

export interface RequestTicketView {
  readonly ticketId: TicketId;
  readonly companyId: CompanyId;
  readonly principalId: PrincipalId;
  readonly taskId: TaskId | null;
  readonly stepId: StepId | null;
  readonly runId: RunId | null;
  readonly leaseId: LeaseId | null;
  readonly providerAccountId: string | null;
  readonly requestKind: string;
  readonly requestKey: string;
  readonly requestHash: string;
  readonly state: RequestTicketState;
  readonly priority: number;
  readonly queueSeq: string;
  readonly queuedAtIso: string;
  readonly expiresAtIso: string;
  readonly requestDeadlineIso: string;
  readonly admittedAtIso: string | null;
  readonly dispatchExpiresAtIso: string | null;
  readonly handoffAtIso: string | null;
  readonly endedAtIso: string | null;
  readonly evidenceRef: string | null;
  readonly version: number;
}

export interface MarkTicketHandoffInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly ticketId: TicketId;
  readonly expectedStopEpoch?: number;
  readonly leaseId?: LeaseId;
  readonly fencingEpoch?: number;
}

export type ReleaseOrObserveOutcome = 'UNKNOWN' | 'RELEASED';

export interface ReleaseOrObserveTicketTxInput {
  readonly companyId: CompanyId;
  readonly ticketId: TicketId;
  readonly outcome: ReleaseOrObserveOutcome;
  readonly evidenceRef?: string | null;
  readonly companyStopped: boolean;
  readonly nowMs: number;
  readonly nowIso?: string;
  readonly agingHalfLifeMs?: number;
}

export interface ReleaseOrObserveTicketInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly ticketId: TicketId;
  readonly outcome: ReleaseOrObserveOutcome;
  readonly evidenceRef?: string | null;
  readonly agingHalfLifeMs?: number;
}

export interface PromotedTicketSummary {
  readonly ticketId: TicketId;
  readonly principalId: PrincipalId;
  readonly providerAccountId: string | null;
  readonly state: 'RESERVED';
  readonly queueSeq: string;
  readonly priority: number;
  readonly admittedAtIso: string;
  readonly dispatchExpiresAtIso: string;
}

export interface ReleaseOrObserveTicketResult extends RequestTicketView {
  readonly promotedTickets: readonly PromotedTicketSummary[];
}

export interface ReleaseOrObserveTicketTxResult {
  readonly result: ReleaseOrObserveTicketResult;
  readonly events: readonly CommandOutboxEventInput[];
}

export interface CancelQueuedTicketInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly ticketId: TicketId;
  readonly reason?: string;
  readonly agingHalfLifeMs?: number;
}

export interface CancelQueuedTicketResult extends RequestTicketView {
  readonly promotedTickets: readonly PromotedTicketSummary[];
}

interface RawQuotaPolicyRow {
  readonly company_id: string;
  readonly max_agents: number;
  readonly max_requests: number;
  readonly max_queued: number;
  readonly max_wait_ms: string | number;
  readonly next_queue_seq: string | number;
  readonly version: string | number;
}

interface RawProviderAccountRow {
  readonly company_id: string;
  readonly id: string;
  readonly provider_name: string;
  readonly account_fingerprint: string;
  readonly credential_ref: string;
  readonly provider_version_tag: string;
  readonly status: ProviderAccountStatus;
  readonly version: string | number;
  readonly created_at: Date | string;
}

interface RawProviderLimitRuleRow {
  readonly company_id: string;
  readonly id: string;
  readonly provider_account_id: string;
  readonly deployment_ref: string | null;
  readonly dimension: ProviderLimitDimension;
  readonly limit_value: string | number;
  readonly window_ms: string | number;
  readonly status: ProviderLimitRuleStatus;
  readonly version: string | number;
  readonly created_at: Date | string;
}

interface RawTicketRow {
  readonly company_id: string;
  readonly id: string;
  readonly principal_id: string;
  readonly task_id: string | null;
  readonly step_id: string | null;
  readonly run_id: string | null;
  readonly lease_id: string | null;
  readonly provider_account_id: string | null;
  readonly request_kind: string;
  readonly request_key: string;
  readonly request_hash: string;
  readonly state: RequestTicketState;
  readonly priority: number;
  readonly queue_seq: string | number;
  readonly queued_at: Date | string;
  readonly expires_at: Date | string;
  readonly request_deadline: Date | string;
  readonly admitted_at: Date | string | null;
  readonly dispatch_expires_at: Date | string | null;
  readonly handoff_at: Date | string | null;
  readonly ended_at: Date | string | null;
  readonly evidence_ref: string | null;
  readonly version: string | number;
}

interface RawRuleUsageRow {
  readonly rule_id: string;
  readonly used_units: string | number;
}

interface QueuedTicketMetadata {
  readonly deploymentRef: string | null;
  readonly requestedTokens: bigint;
  readonly dispatchTtlMs: number;
}

interface LockedProviderState {
  readonly accountsById: Map<string, RawProviderAccountRow>;
  readonly rulesByAccount: Map<string, RawProviderLimitRuleRow[]>;
  readonly usageByRuleId: Map<string, bigint>;
}

const TICKET_COLUMNS = `
  company_id, id, principal_id, task_id, step_id, run_id, lease_id,
  provider_account_id, request_kind, request_key, request_hash, state,
  priority, queue_seq, queued_at, expires_at, request_deadline,
  admitted_at, dispatch_expires_at, handoff_at, ended_at, evidence_ref, version
`;

function assertSignedInt32(value: number, field: string): number {
  if (!Number.isInteger(value) || value < PG_INT4_MIN || value > PG_INT4_MAX) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a 32-bit signed integer`, {
      field,
      value,
    });
  }
  return value;
}

function assertSafeCredentialRef(value: string): string {
  const trimmed = assertNonEmptyText(value, 'credentialRef');
  if (
    trimmed.startsWith('sk-') ||
    trimmed.startsWith('opc_tok_') ||
    trimmed.startsWith('Bearer ')
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'credentialRef must be a secret reference, not a plaintext credential',
    );
  }
  return trimmed;
}

function parseIsoTimestampField(value: string, field: string): string {
  const trimmed = assertNonEmptyText(value, field);
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a valid ISO-8601 timestamp`, {
      field,
      value,
    });
  }
  return new Date(ms).toISOString();
}

function mapProviderAccountRow(row: RawProviderAccountRow): ProviderAccountView {
  return {
    providerAccountId: row.id,
    companyId: companyId(row.company_id),
    providerName: row.provider_name,
    accountFingerprint: row.account_fingerprint,
    credentialRef: row.credential_ref,
    providerVersionTag: row.provider_version_tag,
    status: row.status,
    version: parseSafeIntColumn(row.version, 'provider_account.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'provider_account.created_at').iso,
  };
}

function mapProviderLimitRuleRow(row: RawProviderLimitRuleRow): ProviderLimitRuleView {
  return {
    ruleId: row.id,
    companyId: companyId(row.company_id),
    providerAccountId: row.provider_account_id,
    deploymentRef: row.deployment_ref,
    dimension: row.dimension,
    limitValue: parseBigIntColumn(row.limit_value, 'provider_limit_rule.limit_value').toString(),
    windowMs: parseBigIntColumn(row.window_ms, 'provider_limit_rule.window_ms').toString(),
    status: row.status,
    version: parseSafeIntColumn(row.version, 'provider_limit_rule.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'provider_limit_rule.created_at').iso,
  };
}

function mapTicketRow(row: RawTicketRow): RequestTicketView {
  return {
    ticketId: ticketId(row.id),
    companyId: companyId(row.company_id),
    principalId: principalId(row.principal_id),
    taskId: row.task_id !== null ? taskId(row.task_id) : null,
    stepId: row.step_id !== null ? stepId(row.step_id) : null,
    runId: row.run_id !== null ? runId(row.run_id) : null,
    leaseId: row.lease_id !== null ? leaseId(row.lease_id) : null,
    providerAccountId: row.provider_account_id,
    requestKind: row.request_kind,
    requestKey: row.request_key,
    requestHash: row.request_hash,
    state: row.state,
    priority: row.priority,
    queueSeq: parseBigIntColumn(row.queue_seq, 'agent_request_ticket.queue_seq').toString(),
    queuedAtIso: parseTimestampColumn(row.queued_at, 'agent_request_ticket.queued_at').iso,
    expiresAtIso: parseTimestampColumn(row.expires_at, 'agent_request_ticket.expires_at').iso,
    requestDeadlineIso: parseTimestampColumn(
      row.request_deadline,
      'agent_request_ticket.request_deadline',
    ).iso,
    admittedAtIso:
      row.admitted_at !== null
        ? parseTimestampColumn(row.admitted_at, 'agent_request_ticket.admitted_at').iso
        : null,
    dispatchExpiresAtIso:
      row.dispatch_expires_at !== null
        ? parseTimestampColumn(
            row.dispatch_expires_at,
            'agent_request_ticket.dispatch_expires_at',
          ).iso
        : null,
    handoffAtIso:
      row.handoff_at !== null
        ? parseTimestampColumn(row.handoff_at, 'agent_request_ticket.handoff_at').iso
        : null,
    endedAtIso:
      row.ended_at !== null
        ? parseTimestampColumn(row.ended_at, 'agent_request_ticket.ended_at').iso
        : null,
    evidenceRef: row.evidence_ref,
    version: parseSafeIntColumn(row.version, 'agent_request_ticket.version'),
  };
}

async function collectNestedCompanyIds(
  client: PoolClient,
  refs: readonly {
    readonly table:
      | 'opc.provider_account'
      | 'opc.agent_request_ticket'
      | 'opc.task'
      | 'opc.step'
      | 'opc.run'
      | 'opc.lease';
    readonly id: string | null | undefined;
  }[],
): Promise<readonly CompanyId[]> {
  const nested: CompanyId[] = [];
  for (const ref of refs) {
    if (ref.id === undefined || ref.id === null) {
      continue;
    }
    const res = await client.query<{ readonly company_id: string }>(
      `SELECT company_id FROM ${ref.table} WHERE id = $1`,
      [ref.id],
    );
    const row = res.rows[0];
    if (row !== undefined) {
      nested.push(companyId(row.company_id));
    }
  }
  return nested;
}

async function lockQuotaPolicyForUpdate(
  client: PoolClient,
  targetCompanyId: CompanyId,
): Promise<{ readonly row: RawQuotaPolicyRow; readonly policy: QuotaPolicy }> {
  const res = await client.query<RawQuotaPolicyRow>(
    `SELECT company_id, max_agents, max_requests, max_queued, max_wait_ms, next_queue_seq, version
     FROM opc.agent_quota_policy
     WHERE company_id = $1
     FOR UPDATE`,
    [targetCompanyId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError('VALIDATION_ERROR', 'Agent quota policy is not configured for company');
  }
  const policy: QuotaPolicy = {
    maxAgents: row.max_agents,
    maxRequests: row.max_requests,
    maxQueued: row.max_queued,
    maxWaitMs: parseSafeIntColumn(row.max_wait_ms, 'agent_quota_policy.max_wait_ms'),
  };
  return { row, policy };
}

async function lockProviderAccountsAndRules(
  client: PoolClient,
  targetCompanyId: CompanyId,
): Promise<{
  readonly accountsById: Map<string, RawProviderAccountRow>;
  readonly rulesByAccount: Map<string, RawProviderLimitRuleRow[]>;
}> {
  const accountsRes = await client.query<RawProviderAccountRow>(
    `SELECT company_id, id, provider_name, account_fingerprint, credential_ref, provider_version_tag, status, version, created_at
     FROM opc.provider_account
     WHERE company_id = $1
     ORDER BY id ASC
     FOR UPDATE`,
    [targetCompanyId],
  );
  const accountsById = new Map<string, RawProviderAccountRow>();
  for (const row of accountsRes.rows) {
    accountsById.set(row.id, row);
  }

  const rulesRes = await client.query<RawProviderLimitRuleRow>(
    `SELECT company_id, id, provider_account_id, deployment_ref, dimension, limit_value, window_ms, status, version, created_at
     FROM opc.provider_limit_rule
     WHERE company_id = $1
     ORDER BY id ASC
     FOR UPDATE`,
    [targetCompanyId],
  );
  const rulesByAccount = new Map<string, RawProviderLimitRuleRow[]>();
  for (const rule of rulesRes.rows) {
    if (rule.status === 'RETIRED') {
      continue;
    }
    const list = rulesByAccount.get(rule.provider_account_id);
    if (list !== undefined) {
      list.push(rule);
    } else {
      rulesByAccount.set(rule.provider_account_id, [rule]);
    }
  }

  return { accountsById, rulesByAccount };
}

async function computeProviderRuleUsage(
  client: PoolClient,
  targetCompanyId: CompanyId,
  asOfIso?: string,
): Promise<Map<string, bigint>> {
  const usageRes = await client.query<RawRuleUsageRow>(
    `SELECT
       b.rule_id,
       COALESCE(SUM(b.reserved_units), 0) AS used_units
     FROM opc.provider_ticket_binding b
     JOIN opc.agent_request_ticket t
       ON t.company_id = b.company_id
      AND t.id = b.ticket_id
     JOIN opc.provider_limit_rule r
       ON r.company_id = b.company_id
      AND r.id = b.rule_id
     WHERE b.company_id = $1
       AND (
         t.state IN ('RESERVED', 'HANDOFF_MARKED', 'UNKNOWN')
         OR (
           r.dimension IN ('RPM', 'TPM')
           AND t.state = 'RELEASED'
           AND t.ended_at > COALESCE($2::timestamptz, clock_timestamp()) - (r.window_ms * interval '1 millisecond')
         )
       )
     GROUP BY b.rule_id`,
    [targetCompanyId, asOfIso ?? null],
  );
  const usageByRuleId = new Map<string, bigint>();
  for (const row of usageRes.rows) {
    usageByRuleId.set(row.rule_id, parseBigIntColumn(row.used_units, 'provider_usage.used_units'));
  }
  return usageByRuleId;
}

async function lockProviderStateForCompany(
  client: PoolClient,
  targetCompanyId: CompanyId,
  asOfIso?: string,
): Promise<LockedProviderState> {
  const { accountsById, rulesByAccount } = await lockProviderAccountsAndRules(client, targetCompanyId);
  const usageByRuleId = await computeProviderRuleUsage(client, targetCompanyId, asOfIso);
  return { accountsById, rulesByAccount, usageByRuleId };
}

function getMatchingProviderRules(
  state: LockedProviderState,
  providerAccountId: string | null,
  deploymentRef: string | null,
): readonly RawProviderLimitRuleRow[] {
  if (providerAccountId === null) {
    return [];
  }
  const rules = state.rulesByAccount.get(providerAccountId) ?? [];
  return rules.filter(
    (r) => r.deployment_ref === null || (deploymentRef !== null && r.deployment_ref === deploymentRef),
  );
}

function getRequestedUnitsForRule(
  dimension: ProviderLimitDimension,
  requestedTokens: bigint,
): bigint {
  switch (dimension) {
    case 'CONCURRENCY':
    case 'RPM':
      return 1n;
    case 'TPM':
      return requestedTokens;
  }
}

function evaluateProviderEligibility(
  state: LockedProviderState,
  providerAccountId: string | null,
  deploymentRef: string | null,
  requestedTokens: bigint,
): {
  readonly eligible: boolean;
  readonly disabled: boolean;
  readonly impossibleLimit: boolean;
  readonly reason?: string;
  readonly matchingActiveRules: readonly RawProviderLimitRuleRow[];
} {
  if (providerAccountId === null) {
    return { eligible: true, disabled: false, impossibleLimit: false, matchingActiveRules: [] };
  }

  const account = state.accountsById.get(providerAccountId);
  if (account === undefined) {
    return {
      eligible: false,
      disabled: true,
      impossibleLimit: false,
      reason: 'Provider account not found',
      matchingActiveRules: [],
    };
  }
  if (account.status === 'DISABLED') {
    return {
      eligible: false,
      disabled: true,
      impossibleLimit: false,
      reason: 'Provider account is DISABLED',
      matchingActiveRules: [],
    };
  }
  if (account.status === 'FROZEN') {
    return {
      eligible: false,
      disabled: false,
      impossibleLimit: false,
      reason: 'Provider account is FROZEN',
      matchingActiveRules: [],
    };
  }

  const matching = getMatchingProviderRules(state, providerAccountId, deploymentRef);
  const matchingActiveRules: RawProviderLimitRuleRow[] = [];
  for (const rule of matching) {
    if (rule.status === 'FROZEN') {
      return {
        eligible: false,
        disabled: false,
        impossibleLimit: false,
        reason: `Provider limit rule ${rule.id} is FROZEN`,
        matchingActiveRules: [],
      };
    }
    matchingActiveRules.push(rule);
  }

  // First check single-request impossible limits across ALL matching active rules so a
  // temporarily saturated rule (e.g. RPM=1) never masks a hard QUOTA_EXCEEDED failure (e.g. TPM).
  for (const rule of matchingActiveRules) {
    const limitVal = parseBigIntColumn(rule.limit_value, 'provider_limit_rule.limit_value');
    const reqUnits = getRequestedUnitsForRule(rule.dimension, requestedTokens);
    if (reqUnits > limitVal) {
      return {
        eligible: false,
        disabled: false,
        impossibleLimit: true,
        reason: `Requested units (${reqUnits.toString()}) exceed provider ${rule.dimension} limit (${limitVal.toString()})`,
        matchingActiveRules,
      };
    }
  }

  for (const rule of matchingActiveRules) {
    const limitVal = parseBigIntColumn(rule.limit_value, 'provider_limit_rule.limit_value');
    const reqUnits = getRequestedUnitsForRule(rule.dimension, requestedTokens);
    const used = state.usageByRuleId.get(rule.id) ?? 0n;
    if (used + reqUnits > limitVal) {
      return {
        eligible: false,
        disabled: false,
        impossibleLimit: false,
        reason: `Provider ${rule.dimension} limit (${limitVal.toString()}) reached`,
        matchingActiveRules,
      };
    }
  }

  return {
    eligible: true,
    disabled: false,
    impossibleLimit: false,
    matchingActiveRules,
  };
}

async function insertBindingsForTicket(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly ticketId: TicketId;
    readonly providerAccountId: string | null;
    readonly rules: readonly RawProviderLimitRuleRow[];
    readonly requestedTokens: bigint;
    readonly usageByRuleId: Map<string, bigint>;
  },
): Promise<void> {
  if (params.providerAccountId === null || params.rules.length === 0) {
    return;
  }
  for (const rule of params.rules) {
    const units = getRequestedUnitsForRule(rule.dimension, params.requestedTokens);
    const ruleVersion = parseSafeIntColumn(rule.version, 'provider_limit_rule.version');
    await client.query(
      `INSERT INTO opc.provider_ticket_binding (
         company_id, id, ticket_id, provider_account_id, rule_id, rule_version, reserved_units
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        params.companyId,
        randomUUID(),
        params.ticketId,
        params.providerAccountId,
        rule.id,
        ruleVersion,
        units.toString(),
      ],
    );
    const prev = params.usageByRuleId.get(rule.id) ?? 0n;
    params.usageByRuleId.set(rule.id, prev + units);
  }
}

async function expireStaleTicketsInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  asOfIso?: string,
): Promise<CommandOutboxEventInput[]> {
  const events: CommandOutboxEventInput[] = [];

  const expiredQueued = await client.query<{
    readonly id: string;
    readonly principal_id: string;
    readonly queue_seq: string;
  }>(
    `UPDATE opc.agent_request_ticket
     SET state = 'EXPIRED',
         ended_at = COALESCE($2::timestamptz, clock_timestamp()),
         version = version + 1
     WHERE company_id = $1
       AND state = 'QUEUED'
       AND expires_at <= COALESCE($2::timestamptz, clock_timestamp())
     RETURNING id, principal_id, queue_seq`,
    [targetCompanyId, asOfIso ?? null],
  );
  for (const row of expiredQueued.rows) {
    events.push({
      eventType: 'quota.request_expired',
      aggregateType: 'agent_request_ticket',
      aggregateId: row.id,
      correlationKey: row.id,
      payload: {
        ticketId: row.id,
        principalId: row.principal_id,
        queueSeq: row.queue_seq,
        previousState: 'QUEUED',
        reason: 'queue_wait_expired',
      },
    });
  }

  const expiredReserved = await client.query<{
    readonly id: string;
    readonly principal_id: string;
    readonly queue_seq: string;
  }>(
    `UPDATE opc.agent_request_ticket
     SET state = 'EXPIRED',
         ended_at = COALESCE($2::timestamptz, clock_timestamp()),
         version = version + 1
     WHERE company_id = $1
       AND state = 'RESERVED'
       AND dispatch_expires_at IS NOT NULL
       AND dispatch_expires_at <= COALESCE($2::timestamptz, clock_timestamp())
     RETURNING id, principal_id, queue_seq`,
    [targetCompanyId, asOfIso ?? null],
  );
  for (const row of expiredReserved.rows) {
    events.push({
      eventType: 'quota.request_expired',
      aggregateType: 'agent_request_ticket',
      aggregateId: row.id,
      correlationKey: row.id,
      payload: {
        ticketId: row.id,
        principalId: row.principal_id,
        queueSeq: row.queue_seq,
        previousState: 'RESERVED',
        reason: 'dispatch_window_expired',
      },
    });
  }

  return events;
}

async function loadQueuedMetadataMap(
  client: PoolClient,
  targetCompanyId: CompanyId,
  ticketIds: readonly string[],
): Promise<Map<string, QueuedTicketMetadata>> {
  const map = new Map<string, QueuedTicketMetadata>();
  if (ticketIds.length === 0) {
    return map;
  }
  const res = await client.query<{
    readonly aggregate_id: string;
    readonly payload_json: Record<string, unknown>;
  }>(
    `SELECT aggregate_id, payload_json
     FROM opc.outbox_event
     WHERE company_id = $1
       AND event_type IN ('quota.request_queued', 'quota.request_reserved')
       AND aggregate_id = ANY($2::text[])
     ORDER BY stream_sequence ASC`,
    [targetCompanyId, [...ticketIds]],
  );
  for (const row of res.rows) {
    const payload = row.payload_json;
    const rawDep = payload['deploymentRef'];
    const deploymentRef = typeof rawDep === 'string' && rawDep.length > 0 ? rawDep : null;
    const rawTokens = payload['requestedTokens'];
    let requestedTokens = 0n;
    if (typeof rawTokens === 'string' && /^\d+$/.test(rawTokens)) {
      requestedTokens = BigInt(rawTokens);
    } else if (typeof rawTokens === 'number' && Number.isInteger(rawTokens) && rawTokens >= 0) {
      requestedTokens = BigInt(rawTokens);
    }
    const rawTtl = payload['dispatchTtlMs'];
    const dispatchTtlMs =
      typeof rawTtl === 'number' && Number.isInteger(rawTtl) && rawTtl >= 1
        ? rawTtl
        : DEFAULT_DISPATCH_TTL_MS;
    map.set(row.aggregate_id, {
      deploymentRef,
      requestedTokens,
      dispatchTtlMs,
    });
  }
  return map;
}

interface InternalQueuedCandidate extends QueuedTicketCandidate {
  readonly row: RawTicketRow;
  readonly metadata: QueuedTicketMetadata;
}

type ContinuityDegradationTier = 'FULL' | 'CAPACITY_LIMITED' | 'CORE_ONLY' | 'READ_ONLY' | 'SAFE_STOP';

const CONTINUITY_TIER_RANK: Readonly<Record<ContinuityDegradationTier, number>> = {
  FULL: 0,
  CAPACITY_LIMITED: 1,
  CORE_ONLY: 2,
  READ_ONLY: 3,
  SAFE_STOP: 4,
};

interface CompanyContinuityPolicy {
  readonly strictestTier: ContinuityDegradationTier;
  readonly emergencyReserveSlots: number;
  readonly byPrimaryAccountId: ReadonlyMap<
    string,
    {
      readonly tier: ContinuityDegradationTier;
      readonly emergencyReserveSlots: number;
    }
  >;
}

async function loadCompanyContinuityPolicyInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
): Promise<CompanyContinuityPolicy> {
  const regRes = await client.query<{ readonly exists: string | null }>(
    `SELECT to_regclass('opc.provider_continuity_plan')::text AS exists`,
  );
  if (regRes.rows[0]?.exists === null || regRes.rows[0]?.exists === undefined) {
    return { strictestTier: 'FULL', emergencyReserveSlots: 0, byPrimaryAccountId: new Map() };
  }

  const plansRes = await client.query<{
    readonly primary_account_id: string;
    readonly degradation_tier: ContinuityDegradationTier;
    readonly emergency_reserve_slots: string | number;
  }>(
    `SELECT primary_account_id, degradation_tier, emergency_reserve_slots
     FROM opc.provider_continuity_plan
     WHERE company_id = $1`,
    [targetCompanyId],
  );

  let strictestTier: ContinuityDegradationTier = 'FULL';
  let maxEmergencyReserve = 0;
  const byPrimaryAccountId = new Map<
    string,
    {
      readonly tier: ContinuityDegradationTier;
      readonly emergencyReserveSlots: number;
    }
  >();

  for (const row of plansRes.rows) {
    const reserve = Math.max(
      0,
      parseSafeIntColumn(
        row.emergency_reserve_slots,
        'provider_continuity_plan.emergency_reserve_slots',
      ),
    );
    if (CONTINUITY_TIER_RANK[row.degradation_tier] > CONTINUITY_TIER_RANK[strictestTier]) {
      strictestTier = row.degradation_tier;
    }
    if (row.degradation_tier === 'CAPACITY_LIMITED' && reserve > maxEmergencyReserve) {
      maxEmergencyReserve = reserve;
    }
    const existingAccountPlan = byPrimaryAccountId.get(row.primary_account_id);
    const mergedTier =
      existingAccountPlan !== undefined &&
      CONTINUITY_TIER_RANK[existingAccountPlan.tier] > CONTINUITY_TIER_RANK[row.degradation_tier]
        ? existingAccountPlan.tier
        : row.degradation_tier;
    const mergedReserve = Math.max(
      existingAccountPlan?.emergencyReserveSlots ?? 0,
      row.degradation_tier === 'CAPACITY_LIMITED' ? reserve : 0,
    );
    byPrimaryAccountId.set(row.primary_account_id, {
      tier: mergedTier,
      emergencyReserveSlots: mergedReserve,
    });
  }

  return {
    strictestTier,
    emergencyReserveSlots: maxEmergencyReserve,
    byPrimaryAccountId,
  };
}

function resolveContinuityRestriction(
  continuity: CompanyContinuityPolicy,
  providerAccountId: string | null,
): {
  readonly effectiveTier: ContinuityDegradationTier;
  readonly reserveSlots: number;
} {
  const accountPlan =
    providerAccountId !== null ? continuity.byPrimaryAccountId.get(providerAccountId) : undefined;
  const effectiveTier: ContinuityDegradationTier =
    accountPlan !== undefined &&
    CONTINUITY_TIER_RANK[accountPlan.tier] > CONTINUITY_TIER_RANK[continuity.strictestTier]
      ? accountPlan.tier
      : continuity.strictestTier;
  const reserveSlots = Math.max(
    continuity.emergencyReserveSlots,
    accountPlan?.tier === 'CAPACITY_LIMITED' ? accountPlan.emergencyReserveSlots : 0,
  );
  return { effectiveTier, reserveSlots };
}

/**
 * In-transaction fair queue promoter.
 * Assumes `company_guard` and `agent_quota_policy` are locked by caller (locks `provider_account`/`provider_limit_rule`/`agent_request_ticket` canonically).
 * Promotes eligible `QUEUED` tickets using `@opc/domain`'s `selectFairQueuedTickets`, skipping when `companyStopped === true` or continuity tier blocks promotion.
 */
export async function grantEligibleQueuedTicketsInTx(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly policy: QuotaPolicy;
    readonly companyStopped: boolean;
    readonly nowMs: number;
    readonly nowIso?: string;
    readonly agingHalfLifeMs?: number;
    readonly lockedCatalog?: {
      readonly accountsById: Map<string, RawProviderAccountRow>;
      readonly rulesByAccount: Map<string, RawProviderLimitRuleRow[]>;
    };
    readonly lockedContinuity?: CompanyContinuityPolicy;
  },
): Promise<{
  readonly promoted: readonly PromotedTicketSummary[];
  readonly events: readonly CommandOutboxEventInput[];
  readonly providerState: LockedProviderState;
  readonly occupiedSlots: number;
  readonly remainingEligibleQueuedCount: number;
}> {
  const catalog =
    params.lockedCatalog ?? (await lockProviderAccountsAndRules(client, params.companyId));
  const continuity =
    params.lockedContinuity ?? (await loadCompanyContinuityPolicyInTx(client, params.companyId));

  if (
    params.companyStopped ||
    continuity.strictestTier === 'SAFE_STOP' ||
    continuity.strictestTier === 'READ_ONLY'
  ) {
    const usageByRuleId = await computeProviderRuleUsage(client, params.companyId, params.nowIso);
    const providerState: LockedProviderState = { ...catalog, usageByRuleId };
    const occRes = await client.query<{ readonly state: RequestTicketState }>(
      `SELECT state
       FROM opc.agent_request_ticket
       WHERE company_id = $1 AND state IN ('RESERVED', 'HANDOFF_MARKED', 'UNKNOWN')`,
      [params.companyId],
    );
    return {
      promoted: [],
      events: [],
      providerState,
      occupiedSlots: countOccupiedRequestSlots(occRes.rows),
      remainingEligibleQueuedCount: 0,
    };
  }

  const events: CommandOutboxEventInput[] = [];
  const expiredEvents = await expireStaleTicketsInTx(client, params.companyId, params.nowIso);
  events.push(...expiredEvents);

  // Recompute provider rule usage AFTER any ticket expirations or release/cancel mutations,
  // pinned to the authoritative post-lock transaction clock (`params.nowIso`) so rolling windows
  // do not drift across intra-transaction queries.
  const usageByRuleId = await computeProviderRuleUsage(client, params.companyId, params.nowIso);
  const providerState: LockedProviderState = { ...catalog, usageByRuleId };

  const occupiedRes = await client.query<{ readonly state: RequestTicketState }>(
    `SELECT state
     FROM opc.agent_request_ticket
     WHERE company_id = $1 AND state IN ('RESERVED', 'HANDOFF_MARKED', 'UNKNOWN')`,
    [params.companyId],
  );
  let occupiedSlots = countOccupiedRequestSlots(occupiedRes.rows);

  const queuedRes = await client.query<RawTicketRow>(
    `SELECT ${TICKET_COLUMNS}
     FROM opc.agent_request_ticket
     WHERE company_id = $1 AND state = 'QUEUED'
     ORDER BY queue_seq ASC
     FOR UPDATE`,
    [params.companyId],
  );

  if (queuedRes.rows.length === 0) {
    return {
      promoted: [],
      events,
      providerState,
      occupiedSlots,
      remainingEligibleQueuedCount: 0,
    };
  }

  const metadataMap = await loadQueuedMetadataMap(
    client,
    params.companyId,
    queuedRes.rows.map((r) => r.id),
  );
  const agingHalfLifeMs = params.agingHalfLifeMs ?? DEFAULT_QUEUE_AGING_HALF_LIFE_MS;

  let remainingRows = [...queuedRes.rows];
  const promoted: PromotedTicketSummary[] = [];

  const buildCandidates = (rows: readonly RawTicketRow[]): InternalQueuedCandidate[] =>
    rows.map((row) => {
      const meta = metadataMap.get(row.id) ?? {
        deploymentRef: null,
        requestedTokens: 0n,
        dispatchTtlMs: DEFAULT_DISPATCH_TTL_MS,
      };
      const evalRes = evaluateProviderEligibility(
        providerState,
        row.provider_account_id,
        meta.deploymentRef,
        meta.requestedTokens,
      );
      const { effectiveTier, reserveSlots } = resolveContinuityRestriction(
        continuity,
        row.provider_account_id,
      );
      let continuityEligible = true;
      if (effectiveTier === 'SAFE_STOP' || effectiveTier === 'READ_ONLY') {
        continuityEligible = false;
      } else if (effectiveTier === 'CORE_ONLY') {
        continuityEligible = row.priority >= 50;
      } else if (effectiveTier === 'CAPACITY_LIMITED') {
        const nonEmergencyCap = Math.max(0, params.policy.maxRequests - reserveSlots);
        continuityEligible = row.priority >= 80 || occupiedSlots < nonEmergencyCap;
      }
      return {
        ticketId: row.id,
        priority: row.priority,
        enqueuedAtMs: parseTimestampColumn(row.queued_at, 'agent_request_ticket.queued_at').ms,
        queueSeq: parseSafeIntColumn(row.queue_seq, 'agent_request_ticket.queue_seq'),
        eligible: evalRes.eligible && continuityEligible,
        row,
        metadata: meta,
      };
    });

  while (occupiedSlots < params.policy.maxRequests && remainingRows.length > 0) {
    const candidates = buildCandidates(remainingRows);
    const chosen = selectFairQueuedTickets({
      policy: params.policy,
      occupiedSlots,
      nowMs: params.nowMs,
      queued: candidates,
      agingHalfLifeMs,
    });
    const nextWinner = chosen[0];
    if (nextWinner === undefined) {
      break;
    }

    const evalRes = evaluateProviderEligibility(
      providerState,
      nextWinner.row.provider_account_id,
      nextWinner.metadata.deploymentRef,
      nextWinner.metadata.requestedTokens,
    );
    if (!evalRes.eligible) {
      break;
    }

    const updatedRes = await client.query<RawTicketRow>(
      `UPDATE opc.agent_request_ticket
       SET state = 'RESERVED',
           admitted_at = clock_timestamp(),
           dispatch_expires_at = LEAST(
             request_deadline,
             clock_timestamp() + ($3::bigint * interval '1 millisecond')
           ),
           version = version + 1
       WHERE company_id = $1 AND id = $2 AND state = 'QUEUED'
       RETURNING ${TICKET_COLUMNS}`,
      [params.companyId, nextWinner.row.id, nextWinner.metadata.dispatchTtlMs],
    );
    const updatedRow = updatedRes.rows[0];
    if (updatedRow !== undefined) {
      const validTicketId = ticketId(updatedRow.id);
      await insertBindingsForTicket(client, {
        companyId: params.companyId,
        ticketId: validTicketId,
        providerAccountId: updatedRow.provider_account_id,
        rules: evalRes.matchingActiveRules,
        requestedTokens: nextWinner.metadata.requestedTokens,
        usageByRuleId: providerState.usageByRuleId,
      });

      const admittedAtIso = parseTimestampColumn(
        updatedRow.admitted_at!,
        'agent_request_ticket.admitted_at',
      ).iso;
      const dispatchExpiresAtIso = parseTimestampColumn(
        updatedRow.dispatch_expires_at!,
        'agent_request_ticket.dispatch_expires_at',
      ).iso;
      const queueSeqStr = parseBigIntColumn(
        updatedRow.queue_seq,
        'agent_request_ticket.queue_seq',
      ).toString();
      const winnerPrincipalId = principalId(updatedRow.principal_id);

      const summary: PromotedTicketSummary = {
        ticketId: validTicketId,
        principalId: winnerPrincipalId,
        providerAccountId: updatedRow.provider_account_id,
        state: 'RESERVED',
        queueSeq: queueSeqStr,
        priority: updatedRow.priority,
        admittedAtIso,
        dispatchExpiresAtIso,
      };
      promoted.push(summary);
      events.push({
        eventType: 'quota.request_ready',
        aggregateType: 'agent_request_ticket',
        aggregateId: validTicketId,
        correlationKey: validTicketId,
        payload: {
          ticketId: validTicketId,
          principalId: winnerPrincipalId,
          providerAccountId: updatedRow.provider_account_id,
          deploymentRef: nextWinner.metadata.deploymentRef,
          state: 'RESERVED',
          queueSeq: queueSeqStr,
          priority: updatedRow.priority,
          admittedAt: admittedAtIso,
          dispatchExpiresAt: dispatchExpiresAtIso,
        },
      });
      occupiedSlots += 1;
    }

    remainingRows = remainingRows.filter((r) => r.id !== nextWinner.row.id);
  }

  const remainingCandidates = buildCandidates(remainingRows);
  const remainingEligibleQueuedCount = remainingCandidates.filter((c) => c.eligible).length;

  return {
    promoted,
    events,
    providerState,
    occupiedSlots,
    remainingEligibleQueuedCount,
  };
}

/**
 * Registers a provider account with global unique `account_fingerprint` and non-plaintext `credentialRef`.
 */
export async function registerProviderAccount(
  bus: CommandBus,
  input: RegisterProviderAccountInput,
): Promise<CommandExecutionResult<ProviderAccountView>> {
  const providerAccountId =
    input.providerAccountId !== undefined
      ? assertUuidString(input.providerAccountId, 'providerAccountId')
      : randomUUID();
  const providerName = assertNonEmptyText(input.providerName, 'providerName');
  const accountFingerprint = assertNonEmptyText(input.accountFingerprint, 'accountFingerprint');
  const credentialRef = assertSafeCredentialRef(input.credentialRef);
  const providerVersionTag =
    input.providerVersionTag !== undefined
      ? assertNonEmptyText(input.providerVersionTag, 'providerVersionTag')
      : 'v1';
  const status: ProviderAccountStatus = input.status ?? 'ACTIVE';
  if (status !== 'ACTIVE' && status !== 'FROZEN' && status !== 'DISABLED') {
    throw new OpcError('VALIDATION_ERROR', `Invalid provider account status: ${String(status)}`);
  }

  return await bus.execute<ProviderAccountView>({
    command: 'SetQuotaPolicy',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'register_provider_account',
      providerAccountId,
      providerName,
      accountFingerprint,
      credentialRef,
      providerVersionTag,
      status,
    },
    handler: async (tx) => {
      const dupId = await tx.client.query<{ readonly id: string }>(
        'SELECT id FROM opc.provider_account WHERE id = $1',
        [providerAccountId],
      );
      if (dupId.rows.length > 0) {
        throw new OpcError('CONFLICT_CAS', 'Provider account ID already exists', {
          providerAccountId,
        });
      }

      const dupFp = await tx.client.query<{ readonly id: string }>(
        'SELECT id FROM opc.provider_account WHERE account_fingerprint = $1',
        [accountFingerprint],
      );
      if (dupFp.rows.length > 0) {
        throw new OpcError(
          'CONFLICT_CAS',
          'Provider account fingerprint is already registered',
          { accountFingerprint },
        );
      }

      let inserted;
      try {
        inserted = await tx.client.query<RawProviderAccountRow>(
          `INSERT INTO opc.provider_account (
             company_id, id, provider_name, account_fingerprint, credential_ref, provider_version_tag, status
           ) VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING company_id, id, provider_name, account_fingerprint, credential_ref, provider_version_tag, status, version, created_at`,
          [
            tx.companyId,
            providerAccountId,
            providerName,
            accountFingerprint,
            credentialRef,
            providerVersionTag,
            status,
          ],
        );
      } catch (error: unknown) {
        const pgErr =
          typeof error === 'object' && error !== null
            ? (error as { readonly code?: unknown; readonly constraint?: unknown })
            : undefined;
        if (pgErr?.code === '23505') {
          if (typeof pgErr.constraint === 'string' && pgErr.constraint.includes('fingerprint')) {
            throw new OpcError(
              'CONFLICT_CAS',
              'Provider account fingerprint is already registered',
              { accountFingerprint },
            );
          }
          throw new OpcError('CONFLICT_CAS', 'Provider account ID already exists', {
            providerAccountId,
          });
        }
        throw error;
      }
      const view = mapProviderAccountRow(inserted.rows[0]!);

      return {
        result: view,
        targetType: 'provider_account',
        targetId: providerAccountId,
        auditSummary: `Registered provider account ${providerName} (${providerAccountId})`,
        events: [
          {
            eventType: 'provider.account_registered',
            aggregateType: 'provider_account',
            aggregateId: providerAccountId,
            payload: {
              providerAccountId,
              providerName,
              accountFingerprint,
              providerVersionTag,
              status,
            },
          },
        ],
      };
    },
  });
}

/**
 * Updates the authoritative `provider_version_tag` of an existing `opc.provider_account`
 * (`PublishCapability`, `human | service` ONLY; forbids `agent` principals with `FORBIDDEN` + durable `DENY` audit).
 */
export async function updateProviderAccountVersionTag(
  bus: CommandBus,
  input: UpdateProviderAccountVersionTagInput,
): Promise<CommandExecutionResult<ProviderAccountView>> {
  const validProviderAccountId = assertUuidString(input.providerAccountId, 'providerAccountId');
  const providerVersionTag = assertNonEmptyText(input.providerVersionTag, 'providerVersionTag');

  const busPayload: Record<string, unknown> = {
    action: 'update_provider_account_version_tag',
    providerAccountId: validProviderAccountId,
    providerVersionTag,
  };

  try {
    return await bus.execute<ProviderAccountView>({
      command: 'PublishCapability',
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      idempotencyKey: input.idempotencyKey,
      payload: busPayload,
      deniedAuditTarget: {
        targetType: 'provider_account',
        targetId: validProviderAccountId,
        metadata: busPayload,
      },
      resolveAuthContext: async (tx) => ({
        resource: {
          companyId: tx.companyId,
          nestedCompanyIds: await collectNestedCompanyIds(tx.client, [
            { table: 'opc.provider_account', id: validProviderAccountId },
          ]),
        },
      }),
      handler: async (tx) => {
        if (tx.actor.kind === 'agent') {
          throw new OpcError(
            'FORBIDDEN',
            'Only human or service principals may update provider account version tags',
          );
        }

        const existingRes = await tx.client.query<RawProviderAccountRow>(
          `SELECT company_id, id, provider_name, account_fingerprint, credential_ref, provider_version_tag, status, version, created_at
           FROM opc.provider_account
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, validProviderAccountId],
        );
        const existing = existingRes.rows[0];
        if (existing === undefined) {
          throw new OpcError(
            'NOT_FOUND_OR_FORBIDDEN',
            'Provider account not found or access denied',
          );
        }

        const previousVersionTag = existing.provider_version_tag;
        const updatedRes = await tx.client.query<RawProviderAccountRow>(
          `UPDATE opc.provider_account
           SET provider_version_tag = $3,
               version = version + 1
           WHERE company_id = $1 AND id = $2
           RETURNING company_id, id, provider_name, account_fingerprint, credential_ref, provider_version_tag, status, version, created_at`,
          [tx.companyId, validProviderAccountId, providerVersionTag],
        );
        const view = mapProviderAccountRow(updatedRes.rows[0]!);

        return {
          result: view,
          targetType: 'provider_account',
          targetId: validProviderAccountId,
          auditSummary: `Updated provider account ${validProviderAccountId} version tag ${previousVersionTag} -> ${providerVersionTag}`,
          events: [
            {
              eventType: 'provider.account_version_updated',
              aggregateType: 'provider_account',
              aggregateId: validProviderAccountId,
              correlationKey: validProviderAccountId,
              payload: {
                providerAccountId: validProviderAccountId,
                previousVersionTag,
                providerVersionTag,
                version: view.version,
              },
            },
          ],
        };
      },
    });
  } catch (error) {
    if (error instanceof OpcError && error.code === 'FORBIDDEN' && !wasDeniedAuditRecorded(error)) {
      await bus.recordDeniedAudit({
        companyId: input.companyId,
        principalId: input.actorPrincipalId,
        operation: 'PublishCapability',
        targetType: 'provider_account',
        targetId: validProviderAccountId,
        reason: error.message,
        metadata: busPayload,
      });
    }
    throw error;
  }
}

/**
 * Adds a finite positive `CONCURRENCY`, `RPM`, or `TPM` limit rule to a provider account.
 */
export async function addProviderLimitRule(
  bus: CommandBus,
  input: AddProviderLimitRuleInput,
): Promise<CommandExecutionResult<ProviderLimitRuleView>> {
  const ruleId =
    input.ruleId !== undefined ? assertUuidString(input.ruleId, 'ruleId') : randomUUID();
  const providerAccountId = assertUuidString(input.providerAccountId, 'providerAccountId');
  const deploymentRef =
    input.deploymentRef !== undefined && input.deploymentRef !== null
      ? assertNonEmptyText(input.deploymentRef, 'deploymentRef')
      : null;

  if (input.dimension !== 'CONCURRENCY' && input.dimension !== 'RPM' && input.dimension !== 'TPM') {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Invalid provider limit dimension: ${String(input.dimension)}`,
    );
  }

  const limitValue = parseNonNegativeBigIntInput(input.limitValue, 'limitValue');
  if (limitValue <= 0n) {
    throw new OpcError('VALIDATION_ERROR', 'limitValue must be a positive integer', {
      limitValue: limitValue.toString(),
    });
  }

  const windowMs =
    input.windowMs !== undefined
      ? parseNonNegativeBigIntInput(input.windowMs, 'windowMs')
      : 0n;
  if (input.dimension !== 'CONCURRENCY' && windowMs <= 0n) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `${input.dimension} rules require a positive finite windowMs`,
      { dimension: input.dimension, windowMs: windowMs.toString() },
    );
  }

  const status: ProviderLimitRuleStatus = input.status ?? 'ACTIVE';
  if (status !== 'ACTIVE' && status !== 'FROZEN' && status !== 'RETIRED') {
    throw new OpcError('VALIDATION_ERROR', `Invalid provider limit rule status: ${String(status)}`);
  }

  return await bus.execute<ProviderLimitRuleView>({
    command: 'SetQuotaPolicy',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'add_provider_limit_rule',
      ruleId,
      providerAccountId,
      deploymentRef,
      dimension: input.dimension,
      limitValue: limitValue.toString(),
      windowMs: windowMs.toString(),
      status,
    },
    resolveAuthContext: async (tx) => ({
      resource: {
        companyId: tx.companyId,
        nestedCompanyIds: await collectNestedCompanyIds(tx.client, [
          { table: 'opc.provider_account', id: providerAccountId },
        ]),
      },
    }),
    handler: async (tx) => {
      const acctRes = await tx.client.query<{ readonly id: string }>(
        `SELECT id FROM opc.provider_account WHERE company_id = $1 AND id = $2 FOR UPDATE`,
        [tx.companyId, providerAccountId],
      );
      if (acctRes.rows[0] === undefined) {
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          'Provider account not found or access denied',
        );
      }

      const dupRule = await tx.client.query<{ readonly id: string }>(
        'SELECT id FROM opc.provider_limit_rule WHERE id = $1',
        [ruleId],
      );
      if (dupRule.rows.length > 0) {
        throw new OpcError('CONFLICT_CAS', 'Provider limit rule ID already exists', { ruleId });
      }

      const inserted = await tx.client.query<RawProviderLimitRuleRow>(
        `INSERT INTO opc.provider_limit_rule (
           company_id, id, provider_account_id, deployment_ref,
           dimension, limit_value, window_ms, status
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING company_id, id, provider_account_id, deployment_ref, dimension, limit_value, window_ms, status, version, created_at`,
        [
          tx.companyId,
          ruleId,
          providerAccountId,
          deploymentRef,
          input.dimension,
          limitValue.toString(),
          windowMs.toString(),
          status,
        ],
      );
      const view = mapProviderLimitRuleRow(inserted.rows[0]!);

      if (status !== 'RETIRED') {
        const existingTickets = await tx.client.query<{
          readonly id: string;
          readonly state: RequestTicketState;
          readonly ended_at: Date | string | null;
        }>(
          `SELECT id, state, ended_at
           FROM opc.agent_request_ticket
           WHERE company_id = $1
             AND provider_account_id = $2
             AND (
               state IN ('HANDOFF_MARKED', 'UNKNOWN')
               OR (
                 $3::text IN ('RPM', 'TPM')
                 AND state = 'RELEASED'
                 AND ended_at > $4::timestamptz - ($5::bigint * interval '1 millisecond')
               )
             )
           ORDER BY queue_seq ASC`,
          [tx.companyId, providerAccountId, input.dimension, tx.nowIso, windowMs.toString()],
        );

        if (existingTickets.rows.length > 0) {
          const metadataByTicketId = await loadQueuedMetadataMap(
            tx.client,
            tx.companyId,
            existingTickets.rows.map((r) => r.id),
          );
          for (const ticketRow of existingTickets.rows) {
            const meta = metadataByTicketId.get(ticketRow.id) ?? {
              deploymentRef: null,
              requestedTokens: 0n,
              dispatchTtlMs: DEFAULT_DISPATCH_TTL_MS,
            };
            if (deploymentRef !== null && meta.deploymentRef !== deploymentRef) {
              continue;
            }
            const units = getRequestedUnitsForRule(input.dimension, meta.requestedTokens);
            await tx.client.query(
              `INSERT INTO opc.provider_ticket_binding (
                 company_id, id, ticket_id, provider_account_id, rule_id, rule_version, reserved_units
               ) VALUES ($1, $2, $3, $4, $5, $6, $7)
               ON CONFLICT (company_id, ticket_id, rule_id) DO NOTHING`,
              [
                tx.companyId,
                randomUUID(),
                ticketRow.id,
                providerAccountId,
                ruleId,
                view.version,
                units.toString(),
              ],
            );
          }
        }
      }

      return {
        result: view,
        targetType: 'provider_limit_rule',
        targetId: ruleId,
        auditSummary: `Added ${input.dimension} rule (${limitValue.toString()}) to provider ${providerAccountId}`,
        events: [
          {
            eventType: 'provider.limit_rule_added',
            aggregateType: 'provider_limit_rule',
            aggregateId: ruleId,
            correlationKey: providerAccountId,
            payload: {
              ruleId,
              providerAccountId,
              deploymentRef,
              dimension: input.dimension,
              limitValue: limitValue.toString(),
              windowMs: windowMs.toString(),
              status,
            },
          },
        ],
      };
    },
  });
}

/**
 * Requests an outbound gateway slot under `company_guard -> agent_quota_policy -> provider_account/rule`:
 * - Admits immediately as `RESERVED` if company `max_requests` & all matching active provider rules permit & no eligible queued ticket waits ahead.
 * - Else enqueues as `QUEUED` up to `max_queued` with bounded `expires_at = min(request_deadline, now + max_wait_ms)`.
 * - Else throws `OpcError('RESOURCE_BUSY')`.
 */
export async function requestGatewaySlot(
  bus: CommandBus,
  input: RequestGatewaySlotInput,
): Promise<CommandExecutionResult<RequestTicketView>> {
  const targetTicketId =
    input.ticketId !== undefined ? ticketId(input.ticketId) : ticketId(randomUUID());
  const targetTaskId =
    input.taskId !== undefined && input.taskId !== null ? taskId(input.taskId) : null;
  const targetStepId =
    input.stepId !== undefined && input.stepId !== null ? stepId(input.stepId) : null;
  const targetRunId =
    input.runId !== undefined && input.runId !== null ? runId(input.runId) : null;
  const targetLeaseId =
    input.leaseId !== undefined && input.leaseId !== null ? leaseId(input.leaseId) : null;
  const providerAccountId =
    input.providerAccountId !== undefined && input.providerAccountId !== null
      ? assertUuidString(input.providerAccountId, 'providerAccountId')
      : null;
  const deploymentRef =
    input.deploymentRef !== undefined && input.deploymentRef !== null
      ? assertNonEmptyText(input.deploymentRef, 'deploymentRef')
      : null;
  const requestKind = assertNonEmptyText(input.requestKind, 'requestKind');
  const requestKey = assertNonEmptyText(input.requestKey, 'requestKey');
  const requestedTokens =
    input.requestedTokens !== undefined
      ? parseNonNegativeBigIntInput(input.requestedTokens, 'requestedTokens')
      : 0n;
  const priority =
    input.priority !== undefined ? assertSignedInt32(input.priority, 'priority') : 0;
  const dispatchTtlMs =
    input.dispatchTtlMs !== undefined
      ? assertPositiveSafeInt(input.dispatchTtlMs, 'dispatchTtlMs')
      : DEFAULT_DISPATCH_TTL_MS;

  if (input.requestDeadlineIso !== undefined && input.requestTimeoutMs !== undefined) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Specify at most one of requestDeadlineIso or requestTimeoutMs',
    );
  }
  const requestDeadlineIsoInput =
    input.requestDeadlineIso !== undefined
      ? parseIsoTimestampField(input.requestDeadlineIso, 'requestDeadlineIso')
      : null;
  const requestTimeoutMsInput =
    input.requestTimeoutMs !== undefined
      ? assertPositiveSafeInt(input.requestTimeoutMs, 'requestTimeoutMs')
      : null;

  const agingHalfLifeMs =
    input.agingHalfLifeMs !== undefined
      ? assertPositiveSafeInt(input.agingHalfLifeMs, 'agingHalfLifeMs')
      : DEFAULT_QUEUE_AGING_HALF_LIFE_MS;

  const requestHash = computeCommandDigest({
    operation: 'RequestGatewaySlot',
    companyId: input.companyId,
    principalId: input.actorPrincipalId,
    payload: {
      requestKind,
      requestKey,
      providerAccountId,
      deploymentRef,
      requestedTokens: requestedTokens.toString(),
      payload: input.payload ?? null,
    },
  });

  return await bus.execute<RequestTicketView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'request_gateway_slot',
      ticketId: targetTicketId,
      taskId: targetTaskId,
      stepId: targetStepId,
      runId: targetRunId,
      leaseId: targetLeaseId,
      providerAccountId,
      deploymentRef,
      requestKind,
      requestKey,
      requestHash,
      requestedTokens: requestedTokens.toString(),
      priority,
      requestDeadlineIso: requestDeadlineIsoInput,
      requestTimeoutMs: requestTimeoutMsInput,
      dispatchTtlMs,
    },
    resolveAuthContext: async (tx) => {
      const nestedCompanyIds = await collectNestedCompanyIds(tx.client, [
        { table: 'opc.task', id: targetTaskId },
        { table: 'opc.step', id: targetStepId },
        { table: 'opc.run', id: targetRunId },
        { table: 'opc.lease', id: targetLeaseId },
        { table: 'opc.provider_account', id: providerAccountId },
      ]);
      return {
        resource: {
          companyId: tx.companyId,
          nestedCompanyIds,
        },
      };
    },
    handler: async (tx) => {
      // Verify optional foreign-key references belong to company.
      for (const ref of [
        { table: 'opc.task', id: targetTaskId, label: 'Task' },
        { table: 'opc.step', id: targetStepId, label: 'Step' },
        { table: 'opc.run', id: targetRunId, label: 'Run' },
        { table: 'opc.lease', id: targetLeaseId, label: 'Lease' },
        { table: 'opc.provider_account', id: providerAccountId, label: 'Provider account' },
      ]) {
        if (ref.id === null) {
          continue;
        }
        const exists = await tx.client.query<{ readonly id: string }>(
          `SELECT id FROM ${ref.table} WHERE company_id = $1 AND id = $2`,
          [tx.companyId, ref.id],
        );
        if (exists.rows[0] === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', `${ref.label} not found or access denied`);
        }
      }

      const dupTicket = await tx.client.query<{ readonly id: string }>(
        'SELECT id FROM opc.agent_request_ticket WHERE id = $1',
        [targetTicketId],
      );
      if (dupTicket.rows.length > 0) {
        throw new OpcError('CONFLICT_CAS', 'Ticket ID already exists', {
          ticketId: targetTicketId,
        });
      }

      const { row: policyRow, policy } = await lockQuotaPolicyForUpdate(tx.client, tx.companyId);
      const lockedCatalog = await lockProviderAccountsAndRules(tx.client, tx.companyId);
      const continuity = await loadCompanyContinuityPolicyInTx(tx.client, tx.companyId);
      const continuityRestriction = resolveContinuityRestriction(continuity, providerAccountId);
      if (
        tx.guard.stopped ||
        continuityRestriction.effectiveTier === 'SAFE_STOP' ||
        continuityRestriction.effectiveTier === 'READ_ONLY'
      ) {
        throw new OpcError(
          'COMPANY_STOPPED',
          continuityRestriction.effectiveTier === 'READ_ONLY'
            ? 'Company continuity plan is in READ_ONLY degradation tier'
            : 'Company continuity plan is in SAFE_STOP degradation tier',
          {
            degradationTier: continuityRestriction.effectiveTier,
            providerAccountId,
          },
        );
      }

      // Check provider account & rule sanity first (reject DISABLED or impossible single-request TPM limits)
      // without executing a redundant pre-promotion usage query.
      const preEval = evaluateProviderEligibility(
        {
          ...lockedCatalog,
          usageByRuleId: new Map(),
        },
        providerAccountId,
        deploymentRef,
        requestedTokens,
      );
      if (preEval.disabled) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          preEval.reason ?? 'Provider account is not active',
          { providerAccountId },
        );
      }
      if (preEval.impossibleLimit) {
        throw new OpcError(
          'QUOTA_EXCEEDED',
          preEval.reason ?? 'Request exceeds provider limit',
          { providerAccountId, deploymentRef },
        );
      }

      // First expire stale tickets & promote any eligible queued tickets in fair order (no queue jumping),
      // reusing the already-locked continuity policy and authoritative post-lock transaction clock.
      const promoted = await grantEligibleQueuedTicketsInTx(tx.client, {
        companyId: tx.companyId,
        policy,
        companyStopped: tx.guard.stopped,
        nowMs: tx.nowMs,
        nowIso: tx.nowIso,
        agingHalfLifeMs,
        lockedCatalog,
        lockedContinuity: continuity,
      });
      const events: CommandOutboxEventInput[] = [...promoted.events];

      // Re-evaluate provider eligibility after any queued promotions updated providerState.usageByRuleId.
      const evalAfterPromote = evaluateProviderEligibility(
        promoted.providerState,
        providerAccountId,
        deploymentRef,
        requestedTokens,
      );

      // Compute authoritative DB request_deadline.
      if (requestDeadlineIsoInput !== null && Date.parse(requestDeadlineIsoInput) <= tx.nowMs) {
        throw new OpcError('VALIDATION_ERROR', 'requestDeadlineIso must be in the future');
      }

      const effectiveTimeoutMs =
        requestTimeoutMsInput ?? Math.max(policy.maxWaitMs, dispatchTtlMs);
      const deadlineExpr =
        requestDeadlineIsoInput !== null
          ? `$14::timestamptz`
          : `clock_timestamp() + ($14::bigint * interval '1 millisecond')`;
      const deadlineParam: unknown =
        requestDeadlineIsoInput !== null ? requestDeadlineIsoInput : effectiveTimeoutMs;

      let continuityAllowsImmediateAdmission = true;
      if (continuityRestriction.effectiveTier === 'CORE_ONLY') {
        continuityAllowsImmediateAdmission = priority >= 50;
      } else if (continuityRestriction.effectiveTier === 'CAPACITY_LIMITED') {
        const nonEmergencyCap = Math.max(0, policy.maxRequests - continuityRestriction.reserveSlots);
        continuityAllowsImmediateAdmission =
          priority >= 80 || promoted.occupiedSlots < nonEmergencyCap;
      }

      const canAdmitImmediately =
        promoted.occupiedSlots < policy.maxRequests &&
        evalAfterPromote.eligible &&
        continuityAllowsImmediateAdmission &&
        promoted.remainingEligibleQueuedCount === 0;

      const nextSeq = parseBigIntColumn(
        policyRow.next_queue_seq,
        'agent_quota_policy.next_queue_seq',
      );

      if (canAdmitImmediately) {
        await tx.client.query(
          `UPDATE opc.agent_quota_policy
           SET next_queue_seq = next_queue_seq + 1,
               updated_at = clock_timestamp()
           WHERE company_id = $1`,
          [tx.companyId],
        );

        const insertedRes = await tx.client.query<RawTicketRow>(
          `INSERT INTO opc.agent_request_ticket (
             company_id, id, principal_id, task_id, step_id, run_id, lease_id,
             provider_account_id, request_kind, request_key, request_hash, state,
             priority, queue_seq, queued_at, expires_at, request_deadline,
             admitted_at, dispatch_expires_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7,
             $8, $9, $10, $11, 'RESERVED',
             $12, $13, clock_timestamp(),
             LEAST(${deadlineExpr}, clock_timestamp() + ($15::bigint * interval '1 millisecond')),
             ${deadlineExpr},
             clock_timestamp(),
             LEAST(${deadlineExpr}, clock_timestamp() + ($16::bigint * interval '1 millisecond'))
           )
           RETURNING ${TICKET_COLUMNS}`,
          [
            tx.companyId,
            targetTicketId,
            tx.actor.principalId,
            targetTaskId,
            targetStepId,
            targetRunId,
            targetLeaseId,
            providerAccountId,
            requestKind,
            requestKey,
            requestHash,
            priority,
            nextSeq.toString(),
            deadlineParam,
            policy.maxWaitMs,
            dispatchTtlMs,
          ],
        );
        const ticketRow = insertedRes.rows[0]!;
        await insertBindingsForTicket(tx.client, {
          companyId: tx.companyId,
          ticketId: targetTicketId,
          providerAccountId,
          rules: evalAfterPromote.matchingActiveRules,
          requestedTokens,
          usageByRuleId: promoted.providerState.usageByRuleId,
        });

        const view = mapTicketRow(ticketRow);
        events.push({
          eventType: 'quota.request_reserved',
          aggregateType: 'agent_request_ticket',
          aggregateId: targetTicketId,
          correlationKey: targetTicketId,
          payload: {
            ticketId: targetTicketId,
            principalId: tx.actor.principalId,
            providerAccountId,
            deploymentRef,
            requestedTokens: requestedTokens.toString(),
            state: 'RESERVED',
            priority,
            queueSeq: view.queueSeq,
            admittedAt: view.admittedAtIso,
            dispatchExpiresAt: view.dispatchExpiresAtIso,
          },
        });

        return {
          result: view,
          targetType: 'agent_request_ticket',
          targetId: targetTicketId,
          auditSummary: `Reserved gateway slot ${targetTicketId} (seq=${view.queueSeq})`,
          events,
        };
      }

      // Otherwise enqueue if max_queued permits and max_wait_ms > 0.
      const queuedCountRes = await tx.client.query<{ readonly cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM opc.agent_request_ticket
         WHERE company_id = $1 AND state = 'QUEUED'`,
        [tx.companyId],
      );
      const currentQueuedCount = Number.parseInt(queuedCountRes.rows[0]?.cnt ?? '0', 10);

      if (policy.maxQueued <= 0 || currentQueuedCount >= policy.maxQueued || policy.maxWaitMs <= 0) {
        throw new OpcError(
          'RESOURCE_BUSY',
          !continuityAllowsImmediateAdmission
            ? `Gateway admission restricted by continuity tier ${continuityRestriction.effectiveTier} and queue capacity is unavailable`
            : 'Gateway concurrency slots and queue capacity are exhausted',
          {
            maxRequests: policy.maxRequests,
            occupiedSlots: promoted.occupiedSlots,
            maxQueued: policy.maxQueued,
            currentQueuedCount,
            providerReason: evalAfterPromote.reason ?? null,
            degradationTier: continuityRestriction.effectiveTier,
          },
        );
      }

      await tx.client.query(
        `UPDATE opc.agent_quota_policy
         SET next_queue_seq = next_queue_seq + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1`,
        [tx.companyId],
      );

      const queuedRes = await tx.client.query<RawTicketRow>(
        `INSERT INTO opc.agent_request_ticket (
           company_id, id, principal_id, task_id, step_id, run_id, lease_id,
           provider_account_id, request_kind, request_key, request_hash, state,
           priority, queue_seq, queued_at, expires_at, request_deadline
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7,
           $8, $9, $10, $11, 'QUEUED',
           $12, $13, clock_timestamp(),
           LEAST(${deadlineExpr}, clock_timestamp() + ($15::bigint * interval '1 millisecond')),
           ${deadlineExpr}
         )
         RETURNING ${TICKET_COLUMNS}`,
        [
          tx.companyId,
          targetTicketId,
          tx.actor.principalId,
          targetTaskId,
          targetStepId,
          targetRunId,
          targetLeaseId,
          providerAccountId,
          requestKind,
          requestKey,
          requestHash,
          priority,
          nextSeq.toString(),
          deadlineParam,
          policy.maxWaitMs,
        ],
      );
      const view = mapTicketRow(queuedRes.rows[0]!);

      events.push({
        eventType: 'quota.request_queued',
        aggregateType: 'agent_request_ticket',
        aggregateId: targetTicketId,
        correlationKey: targetTicketId,
        payload: {
          ticketId: targetTicketId,
          principalId: tx.actor.principalId,
          providerAccountId,
          deploymentRef,
          requestedTokens: requestedTokens.toString(),
          dispatchTtlMs,
          state: 'QUEUED',
          priority,
          queueSeq: view.queueSeq,
          expiresAt: view.expiresAtIso,
        },
      });

      return {
        result: view,
        targetType: 'agent_request_ticket',
        targetId: targetTicketId,
        auditSummary: `Queued gateway slot ${targetTicketId} (seq=${view.queueSeq})`,
        events,
      };
    },
  });
}

/**
 * Transitions a `RESERVED` ticket -> `HANDOFF_MARKED` prior to outbound network I/O.
 * Re-verifies `dispatch_expires_at`, stop epoch, optional lease, and active provider account/rules.
 * Rejects already-handed-off, expired, or unknown tickets.
 */
export async function markTicketHandoff(
  bus: CommandBus,
  input: MarkTicketHandoffInput,
): Promise<CommandExecutionResult<RequestTicketView>> {
  const validTicketId = ticketId(input.ticketId);
  const expectedStopEpoch =
    input.expectedStopEpoch !== undefined
      ? assertPositiveOrZeroStopEpoch(input.expectedStopEpoch)
      : undefined;
  const expectedLeaseId = input.leaseId !== undefined ? leaseId(input.leaseId) : undefined;
  const expectedFencingEpoch =
    input.fencingEpoch !== undefined
      ? assertPositiveSafeInt(input.fencingEpoch, 'fencingEpoch')
      : undefined;

  return await bus.execute<RequestTicketView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'mark_ticket_handoff',
      ticketId: validTicketId,
      expectedStopEpoch: expectedStopEpoch ?? null,
      leaseId: expectedLeaseId ?? null,
      fencingEpoch: expectedFencingEpoch ?? null,
    },
    resolveAuthContext: async (tx) => ({
      resource: {
        companyId: tx.companyId,
        nestedCompanyIds: await collectNestedCompanyIds(tx.client, [
          { table: 'opc.agent_request_ticket', id: validTicketId },
          { table: 'opc.lease', id: expectedLeaseId },
        ]),
      },
    }),
    handler: async (tx) => {
      if (expectedStopEpoch !== undefined && expectedStopEpoch !== tx.guard.stopEpoch) {
        throw new OpcError('FENCING_EPOCH_STALE', 'Company stop_epoch does not match expectedStopEpoch', {
          expectedStopEpoch,
          actualStopEpoch: tx.guard.stopEpoch,
        });
      }

      await lockQuotaPolicyForUpdate(tx.client, tx.companyId);
      const providerState = await lockProviderStateForCompany(tx.client, tx.companyId, tx.nowIso);

      // Non-locking lookup to check lease binding and enforce canonical lock order: lease -> agent_request_ticket.
      const preLookup = await tx.client.query<{ readonly lease_id: string | null }>(
        'SELECT lease_id FROM opc.agent_request_ticket WHERE company_id = $1 AND id = $2',
        [tx.companyId, validTicketId],
      );
      const preRow = preLookup.rows[0];
      if (preRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Request ticket not found or access denied');
      }
      const boundLeaseId = preRow.lease_id !== null ? leaseId(preRow.lease_id) : null;
      if (boundLeaseId !== null && expectedLeaseId !== undefined && boundLeaseId !== expectedLeaseId) {
        throw new OpcError('FENCING_EPOCH_STALE', 'Ticket is bound to a different execution lease', {
          ticketId: validTicketId,
          boundLeaseId,
          expectedLeaseId,
        });
      }

      const leaseToVerify = boundLeaseId ?? expectedLeaseId ?? null;
      if (leaseToVerify !== null) {
        const leaseRes = await tx.client.query<{
          readonly active: boolean;
          readonly revoked: boolean;
          readonly epoch: string | number;
          readonly stop_epoch: string | number;
          readonly recovery_epoch: string | number;
          readonly is_expired: boolean;
        }>(
          `SELECT active, revoked, epoch, stop_epoch, recovery_epoch,
                  (expires_at <= clock_timestamp()) AS is_expired
           FROM opc.lease
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, leaseToVerify],
        );
        const leaseRow = leaseRes.rows[0];
        if (leaseRow === undefined) {
          throw new OpcError('FENCING_EPOCH_STALE', 'Bound lease not found');
        }
        const leaseEpoch = parseSafeIntColumn(leaseRow.epoch, 'lease.epoch');
        const leaseStopEpoch = parseSafeIntColumn(leaseRow.stop_epoch, 'lease.stop_epoch');
        const leaseRecoveryEpoch = parseSafeIntColumn(
          leaseRow.recovery_epoch,
          'lease.recovery_epoch',
        );
        if (
          !leaseRow.active ||
          leaseRow.revoked ||
          leaseRow.is_expired ||
          leaseStopEpoch !== tx.guard.stopEpoch ||
          leaseRecoveryEpoch !== tx.guard.recoveryEpoch ||
          (expectedFencingEpoch !== undefined && leaseEpoch !== expectedFencingEpoch)
        ) {
          throw new OpcError('FENCING_EPOCH_STALE', 'Lease or fencing epoch is stale');
        }
      }

      const ticketLookup = await tx.client.query<
        RawTicketRow & { readonly is_dispatch_expired: boolean; readonly is_deadline_expired: boolean }
      >(
        `SELECT ${TICKET_COLUMNS},
                (dispatch_expires_at IS NULL OR dispatch_expires_at <= clock_timestamp()) AS is_dispatch_expired,
                (request_deadline <= clock_timestamp()) AS is_deadline_expired
         FROM opc.agent_request_ticket
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, validTicketId],
      );
      const ticketRow = ticketLookup.rows[0];
      if (ticketRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Request ticket not found or access denied');
      }

      const lockedBoundLeaseId = ticketRow.lease_id !== null ? leaseId(ticketRow.lease_id) : null;
      if (lockedBoundLeaseId !== boundLeaseId) {
        throw new OpcError('CONFLICT_CAS', 'Ticket lease binding changed concurrently');
      }
      if (
        lockedBoundLeaseId !== null &&
        expectedLeaseId !== undefined &&
        lockedBoundLeaseId !== expectedLeaseId
      ) {
        throw new OpcError('FENCING_EPOCH_STALE', 'Ticket is bound to a different execution lease', {
          ticketId: validTicketId,
          boundLeaseId: lockedBoundLeaseId,
          expectedLeaseId,
        });
      }

      const continuity = await loadCompanyContinuityPolicyInTx(tx.client, tx.companyId);
      const continuityRestriction = resolveContinuityRestriction(
        continuity,
        ticketRow.provider_account_id,
      );
      if (
        tx.guard.stopped ||
        continuityRestriction.effectiveTier === 'SAFE_STOP' ||
        continuityRestriction.effectiveTier === 'READ_ONLY'
      ) {
        throw new OpcError(
          'COMPANY_STOPPED',
          continuityRestriction.effectiveTier === 'READ_ONLY'
            ? 'Company continuity plan is in READ_ONLY degradation tier'
            : 'Company continuity plan is in SAFE_STOP degradation tier',
          {
            ticketId: validTicketId,
            degradationTier: continuityRestriction.effectiveTier,
          },
        );
      }

      if (ticketRow.state !== 'RESERVED') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot mark handoff on ticket in state ${ticketRow.state}`,
          { ticketId: validTicketId, state: ticketRow.state },
        );
      }

      if (ticketRow.is_dispatch_expired || ticketRow.is_deadline_expired) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          'Ticket dispatch window or request deadline has expired',
          { ticketId: validTicketId },
        );
      }

      if (continuityRestriction.effectiveTier === 'CORE_ONLY' && ticketRow.priority < 50) {
        throw new OpcError(
          'RESOURCE_BUSY',
          'Continuity tier CORE_ONLY blocks handoff of non-core tickets (priority < 50)',
          {
            ticketId: validTicketId,
            priority: ticketRow.priority,
            degradationTier: continuityRestriction.effectiveTier,
          },
        );
      }

      // Re-verify provider account, existing bound rules, AND any newly added matching active/frozen
      // rules so post-reservation provider rule additions can never over-issue outbound calls.
      if (ticketRow.provider_account_id !== null) {
        const account = providerState.accountsById.get(ticketRow.provider_account_id);
        if (account === undefined || account.status !== 'ACTIVE') {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            `Provider account is ${account?.status ?? 'MISSING'}, cannot mark handoff`,
            { providerAccountId: ticketRow.provider_account_id },
          );
        }

        const bindingsRes = await tx.client.query<{
          readonly rule_id: string;
          readonly reserved_units: string | number;
        }>(
          `SELECT rule_id, reserved_units
           FROM opc.provider_ticket_binding
           WHERE company_id = $1 AND ticket_id = $2`,
          [tx.companyId, validTicketId],
        );
        const activeRules = providerState.rulesByAccount.get(ticketRow.provider_account_id) ?? [];
        const ruleById = new Map(activeRules.map((r) => [r.id, r]));
        const boundRuleIds = new Set<string>();

        for (const binding of bindingsRes.rows) {
          boundRuleIds.add(binding.rule_id);
          const rule = ruleById.get(binding.rule_id);
          if (rule === undefined || rule.status !== 'ACTIVE') {
            throw new OpcError(
              'RESOURCE_BUSY',
              'Bound provider limit rule is no longer active for handoff',
              { ruleId: binding.rule_id },
            );
          }
          const limitVal = parseBigIntColumn(rule.limit_value, 'provider_limit_rule.limit_value');
          const used = providerState.usageByRuleId.get(rule.id) ?? 0n;
          if (used > limitVal) {
            throw new OpcError(
              'RESOURCE_BUSY',
              `Provider ${rule.dimension} usage (${used.toString()}) exceeds current limit (${limitVal.toString()})`,
              { ruleId: rule.id },
            );
          }
        }

        const ticketMetadataMap = await loadQueuedMetadataMap(tx.client, tx.companyId, [
          validTicketId,
        ]);
        const ticketMeta = ticketMetadataMap.get(validTicketId) ?? {
          deploymentRef: null,
          requestedTokens: 0n,
          dispatchTtlMs: DEFAULT_DISPATCH_TTL_MS,
        };
        const matchingRules = getMatchingProviderRules(
          providerState,
          ticketRow.provider_account_id,
          ticketMeta.deploymentRef,
        );
        const unboundRulesToBind: RawProviderLimitRuleRow[] = [];
        for (const rule of matchingRules) {
          if (boundRuleIds.has(rule.id)) {
            continue;
          }
          if (rule.status !== 'ACTIVE') {
            throw new OpcError(
              'RESOURCE_BUSY',
              `Provider limit rule ${rule.id} is ${rule.status}, cannot mark handoff`,
              { ruleId: rule.id },
            );
          }
          const limitVal = parseBigIntColumn(rule.limit_value, 'provider_limit_rule.limit_value');
          const reqUnits = getRequestedUnitsForRule(rule.dimension, ticketMeta.requestedTokens);
          const used = providerState.usageByRuleId.get(rule.id) ?? 0n;
          if (reqUnits > limitVal || used + reqUnits > limitVal) {
            throw new OpcError(
              'RESOURCE_BUSY',
              `Provider ${rule.dimension} limit (${limitVal.toString()}) reached for handoff`,
              { ruleId: rule.id },
            );
          }
          unboundRulesToBind.push(rule);
        }

        if (unboundRulesToBind.length > 0) {
          await insertBindingsForTicket(tx.client, {
            companyId: tx.companyId,
            ticketId: validTicketId,
            providerAccountId: ticketRow.provider_account_id,
            rules: unboundRulesToBind,
            requestedTokens: ticketMeta.requestedTokens,
            usageByRuleId: providerState.usageByRuleId,
          });
        }
      }

      const updatedRes = await tx.client.query<RawTicketRow>(
        `UPDATE opc.agent_request_ticket
         SET state = 'HANDOFF_MARKED',
             handoff_at = clock_timestamp(),
             version = version + 1
         WHERE company_id = $1 AND id = $2 AND state = 'RESERVED'
         RETURNING ${TICKET_COLUMNS}`,
        [tx.companyId, validTicketId],
      );
      const updated = updatedRes.rows[0];
      if (updated === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Ticket handoff CAS update conflicted');
      }

      const view = mapTicketRow(updated);
      return {
        result: view,
        targetType: 'agent_request_ticket',
        targetId: validTicketId,
        auditSummary: `Marked ticket ${validTicketId} HANDOFF_MARKED`,
        events: [
          {
            eventType: 'quota.request_handoff_marked',
            aggregateType: 'agent_request_ticket',
            aggregateId: validTicketId,
            correlationKey: validTicketId,
            payload: {
              ticketId: validTicketId,
              principalId: view.principalId,
              providerAccountId: view.providerAccountId,
              handoffAt: view.handoffAtIso,
            },
          },
        ],
      };
    },
  });
}

function assertPositiveOrZeroStopEpoch(value: number): number {
  if (!Number.isInteger(value) || value < 0 || !Number.isSafeInteger(value)) {
    throw new OpcError('VALIDATION_ERROR', 'expectedStopEpoch must be a non-negative integer', {
      expectedStopEpoch: value,
    });
  }
  return value;
}

/**
 * In-transaction helper transitioning a ticket `HANDOFF_MARKED -> UNKNOWN` (keeps slot occupied)
 * or `HANDOFF_MARKED | UNKNOWN -> RELEASED` (with required non-empty `evidenceRef`),
 * and promoting eligible queued tickets via `grantEligibleQueuedTicketsInTx` when not stopped.
 */
export async function releaseOrObserveTicketInTx(
  client: PoolClient,
  input: ReleaseOrObserveTicketTxInput,
): Promise<ReleaseOrObserveTicketTxResult> {
  const validCompanyId = companyId(input.companyId);
  const validTicketId = ticketId(input.ticketId);
  if (input.outcome !== 'UNKNOWN' && input.outcome !== 'RELEASED') {
    throw new OpcError('VALIDATION_ERROR', `Invalid ticket outcome: ${String(input.outcome)}`);
  }

  let normalizedEvidenceRef: string | null = null;
  if (input.outcome === 'RELEASED') {
    normalizedEvidenceRef = assertNonEmptyText(input.evidenceRef ?? '', 'evidenceRef');
  } else if (input.evidenceRef !== undefined && input.evidenceRef !== null) {
    normalizedEvidenceRef = assertNonEmptyText(input.evidenceRef, 'evidenceRef');
  }

  const { policy } = await lockQuotaPolicyForUpdate(client, validCompanyId);
  const lockedCatalog = await lockProviderAccountsAndRules(client, validCompanyId);

  const ticketRes = await client.query<RawTicketRow>(
    `SELECT ${TICKET_COLUMNS}
     FROM opc.agent_request_ticket
     WHERE company_id = $1 AND id = $2
     FOR UPDATE`,
    [validCompanyId, validTicketId],
  );
  const ticketRow = ticketRes.rows[0];
  if (ticketRow === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Request ticket not found or access denied');
  }

  const events: CommandOutboxEventInput[] = [];

  if (input.outcome === 'UNKNOWN') {
    if (ticketRow.state !== 'HANDOFF_MARKED') {
      throw new OpcError(
        'INVALID_STATE_TRANSITION',
        `Cannot mark ticket in state ${ticketRow.state} as UNKNOWN`,
        { ticketId: validTicketId, state: ticketRow.state },
      );
    }

    const updatedRes = await client.query<RawTicketRow>(
      `UPDATE opc.agent_request_ticket
       SET state = 'UNKNOWN',
           evidence_ref = COALESCE($3, evidence_ref),
           version = version + 1
       WHERE company_id = $1 AND id = $2 AND state = 'HANDOFF_MARKED'
       RETURNING ${TICKET_COLUMNS}`,
      [validCompanyId, validTicketId, normalizedEvidenceRef],
    );
    const updated = updatedRes.rows[0]!;
    const view = mapTicketRow(updated);
    events.push({
      eventType: 'quota.request_unknown',
      aggregateType: 'agent_request_ticket',
      aggregateId: validTicketId,
      correlationKey: validTicketId,
      payload: {
        ticketId: validTicketId,
        principalId: view.principalId,
        providerAccountId: view.providerAccountId,
        state: 'UNKNOWN',
        evidenceRef: view.evidenceRef,
      },
    });

    return {
      result: {
        ...view,
        promotedTickets: [],
      },
      events,
    };
  }

  // outcome === 'RELEASED'
  if (ticketRow.state !== 'HANDOFF_MARKED' && ticketRow.state !== 'UNKNOWN') {
    throw new OpcError(
      'INVALID_STATE_TRANSITION',
      `Cannot release ticket in state ${ticketRow.state}; expected HANDOFF_MARKED or UNKNOWN`,
      { ticketId: validTicketId, state: ticketRow.state },
    );
  }

  const updatedRes = await client.query<RawTicketRow>(
    `UPDATE opc.agent_request_ticket
     SET state = 'RELEASED',
         ended_at = COALESCE($4::timestamptz, clock_timestamp()),
         evidence_ref = $3,
         version = version + 1
     WHERE company_id = $1 AND id = $2
     RETURNING ${TICKET_COLUMNS}`,
    [validCompanyId, validTicketId, normalizedEvidenceRef, input.nowIso ?? null],
  );
  const updated = updatedRes.rows[0]!;
  const view = mapTicketRow(updated);

  events.push({
    eventType: 'quota.request_released',
    aggregateType: 'agent_request_ticket',
    aggregateId: validTicketId,
    correlationKey: validTicketId,
    payload: {
      ticketId: validTicketId,
      principalId: view.principalId,
      providerAccountId: view.providerAccountId,
      state: 'RELEASED',
      evidenceRef: normalizedEvidenceRef,
      endedAt: view.endedAtIso,
    },
  });

  const promotionNowIso = input.nowIso ?? view.endedAtIso;
  const promotion = await grantEligibleQueuedTicketsInTx(client, {
    companyId: validCompanyId,
    policy,
    companyStopped: input.companyStopped,
    nowMs: input.nowMs,
    ...(promotionNowIso !== null ? { nowIso: promotionNowIso } : {}),
    ...(input.agingHalfLifeMs !== undefined ? { agingHalfLifeMs: input.agingHalfLifeMs } : {}),
    lockedCatalog,
  });
  events.push(...promotion.events);

  return {
    result: {
      ...view,
      promotedTickets: promotion.promoted,
    },
    events,
  };
}

/**
 * Observes `UNKNOWN` or releases (`RELEASED` with required `evidenceRef`) an in-flight ticket
 * via `ReconcileFact` (`action.reconcile`, `not_producer` SoD, permitted after `StopCompany` & execution revocation).
 */
export async function releaseOrObserveTicket(
  bus: CommandBus,
  input: ReleaseOrObserveTicketInput,
): Promise<CommandExecutionResult<ReleaseOrObserveTicketResult>> {
  const validTicketId = ticketId(input.ticketId);
  if (input.outcome !== 'UNKNOWN' && input.outcome !== 'RELEASED') {
    throw new OpcError('VALIDATION_ERROR', `Invalid ticket outcome: ${String(input.outcome)}`);
  }
  let normalizedEvidenceRef: string | null = null;
  if (input.outcome === 'RELEASED') {
    normalizedEvidenceRef = assertNonEmptyText(input.evidenceRef ?? '', 'evidenceRef');
  } else if (input.evidenceRef !== undefined && input.evidenceRef !== null) {
    normalizedEvidenceRef = assertNonEmptyText(input.evidenceRef, 'evidenceRef');
  }
  const agingHalfLifeMs =
    input.agingHalfLifeMs !== undefined
      ? assertPositiveSafeInt(input.agingHalfLifeMs, 'agingHalfLifeMs')
      : undefined;

  return await bus.execute<ReleaseOrObserveTicketResult>({
    command: 'ReconcileFact',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'release_or_observe_ticket',
      ticketId: validTicketId,
      outcome: input.outcome,
      evidenceRef: normalizedEvidenceRef,
      agingHalfLifeMs: agingHalfLifeMs ?? null,
    },
    resolveAuthContext: async (tx) => {
      const row = (
        await tx.client.query<{ readonly company_id: string; readonly principal_id: string }>(
          'SELECT company_id, principal_id FROM opc.agent_request_ticket WHERE id = $1',
          [validTicketId],
        )
      ).rows[0];
      if (row === undefined) {
        const preAuth = evaluateCommandAuthorization({
          command: 'ReconcileFact',
          nowMs: tx.guard.nowMs,
          companyStopped: tx.guard.stopped,
          actor: tx.actor,
          resource: {
            companyId: tx.companyId,
            producerPrincipalId: principalId('00000000-0000-0000-0000-000000000000'),
          },
        });
        if (!preAuth.allowed) {
          throw new OpcError(preAuth.code, preAuth.reason);
        }
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Request ticket not found or access denied');
      }

      return {
        resource: {
          companyId: companyId(row.company_id),
          producerPrincipalId: principalId(row.principal_id),
        },
      };
    },
    handler: async (tx) => {
      const txOut = await releaseOrObserveTicketInTx(tx.client, {
        companyId: tx.companyId,
        ticketId: validTicketId,
        outcome: input.outcome,
        evidenceRef: normalizedEvidenceRef,
        companyStopped: tx.guard.stopped,
        nowMs: tx.nowMs,
        nowIso: tx.nowIso,
        ...(agingHalfLifeMs !== undefined ? { agingHalfLifeMs } : {}),
      });
      return {
        result: txOut.result,
        targetType: 'agent_request_ticket',
        targetId: validTicketId,
        auditSummary: `Ticket ${validTicketId} -> ${txOut.result.state} (promoted=${txOut.result.promotedTickets.length})`,
        events: txOut.events,
      };
    },
  });
}

/**
 * Cancels a `QUEUED` or un-handed-off `RESERVED` ticket (`-> CANCELLED`).
 * Rejects `HANDOFF_MARKED`, `UNKNOWN`, and already-terminal tickets with `INVALID_STATE_TRANSITION`.
 * Cancelling a `RESERVED` ticket immediately invokes `grantEligibleQueuedTicketsInTx`.
 */
export async function cancelQueuedTicket(
  bus: CommandBus,
  input: CancelQueuedTicketInput,
): Promise<CommandExecutionResult<CancelQueuedTicketResult>> {
  const validTicketId = ticketId(input.ticketId);
  const reason =
    input.reason !== undefined ? assertNonEmptyText(input.reason, 'reason') : 'cancelled_by_caller';
  const agingHalfLifeMs =
    input.agingHalfLifeMs !== undefined
      ? assertPositiveSafeInt(input.agingHalfLifeMs, 'agingHalfLifeMs')
      : undefined;

  return await bus.execute<CancelQueuedTicketResult>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'cancel_queued_ticket',
      ticketId: validTicketId,
      reason,
      agingHalfLifeMs: agingHalfLifeMs ?? null,
    },
    resolveAuthContext: async (tx) => ({
      resource: {
        companyId: tx.companyId,
        nestedCompanyIds: await collectNestedCompanyIds(tx.client, [
          { table: 'opc.agent_request_ticket', id: validTicketId },
        ]),
      },
    }),
    handler: async (tx) => {
      const { policy } = await lockQuotaPolicyForUpdate(tx.client, tx.companyId);
      const lockedCatalog = await lockProviderAccountsAndRules(tx.client, tx.companyId);

      const ticketRes = await tx.client.query<RawTicketRow>(
        `SELECT ${TICKET_COLUMNS}
         FROM opc.agent_request_ticket
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, validTicketId],
      );
      const ticketRow = ticketRes.rows[0];
      if (ticketRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Request ticket not found or access denied');
      }

      if (ticketRow.state !== 'QUEUED' && ticketRow.state !== 'RESERVED') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot cancel ticket in state ${ticketRow.state}`,
          { ticketId: validTicketId, state: ticketRow.state },
        );
      }

      const previousState = ticketRow.state;
      const updatedRes = await tx.client.query<RawTicketRow>(
        `UPDATE opc.agent_request_ticket
         SET state = 'CANCELLED',
             ended_at = COALESCE($4::timestamptz, clock_timestamp()),
             evidence_ref = COALESCE(evidence_ref, $3),
             version = version + 1
         WHERE company_id = $1 AND id = $2
         RETURNING ${TICKET_COLUMNS}`,
        [tx.companyId, validTicketId, reason, tx.nowIso],
      );
      const view = mapTicketRow(updatedRes.rows[0]!);

      const events: CommandOutboxEventInput[] = [
        {
          eventType: 'quota.request_cancelled',
          aggregateType: 'agent_request_ticket',
          aggregateId: validTicketId,
          correlationKey: validTicketId,
          payload: {
            ticketId: validTicketId,
            previousState,
            reason,
          },
        },
      ];

      let promotedTickets: readonly PromotedTicketSummary[] = [];
      if (previousState === 'RESERVED') {
        const promotion = await grantEligibleQueuedTicketsInTx(tx.client, {
          companyId: tx.companyId,
          policy,
          companyStopped: tx.guard.stopped,
          nowMs: tx.nowMs,
          nowIso: tx.nowIso,
          ...(agingHalfLifeMs !== undefined ? { agingHalfLifeMs } : {}),
          lockedCatalog,
        });
        promotedTickets = promotion.promoted;
        events.push(...promotion.events);
      }

      return {
        result: {
          ...view,
          promotedTickets,
        },
        targetType: 'agent_request_ticket',
        targetId: validTicketId,
        auditSummary: `Cancelled ${previousState} ticket ${validTicketId}`,
        events,
      };
    },
  });
}

export interface PromoteQueuedTicketsResult {
  readonly companyId: CompanyId;
  readonly promoted: readonly PromotedTicketSummary[];
  readonly promotedCount: number;
  readonly occupiedSlots: number;
  readonly remainingEligibleQueuedCount: number;
  readonly eventsEmitted: number;
}

/**
 * Background worker transactional queue promoter.
 * Acquires canonical locks (`company_guard` -> `agent_quota_policy` -> `provider_account`/`provider_limit_rule`),
 * expires stale tickets, promotes eligible `QUEUED` tickets via `grantEligibleQueuedTicketsInTx`,
 * and durably appends all emitted events to `opc.outbox_event`.
 */
export async function promoteQueuedTickets(
  pool: Pool,
  targetCompanyId: CompanyId,
  options?: { readonly agingHalfLifeMs?: number },
): Promise<PromoteQueuedTicketsResult> {
  const validCompanyId = companyId(targetCompanyId);
  const agingHalfLifeMs =
    options?.agingHalfLifeMs !== undefined
      ? assertPositiveSafeInt(options.agingHalfLifeMs, 'agingHalfLifeMs')
      : undefined;

  return await withTransaction(pool, async (client) => {
    const guard = await lockCompanyGuard(client, validCompanyId);
    const { policy } = await lockQuotaPolicyForUpdate(client, validCompanyId);
    const lockedCatalog = await lockProviderAccountsAndRules(client, validCompanyId);

    const promotion = await grantEligibleQueuedTicketsInTx(client, {
      companyId: validCompanyId,
      policy,
      companyStopped: guard.stopped,
      nowMs: guard.nowMs,
      nowIso: guard.nowIso,
      ...(agingHalfLifeMs !== undefined ? { agingHalfLifeMs } : {}),
      lockedCatalog,
    });

    for (const ev of promotion.events) {
      await appendOutboxEvent(client, {
        companyId: validCompanyId,
        eventType: ev.eventType,
        ...(ev.eventId !== undefined ? { eventId: ev.eventId } : {}),
        ...(ev.correlationKey !== undefined ? { correlationKey: ev.correlationKey } : {}),
        ...(ev.aggregateType !== undefined ? { aggregateType: ev.aggregateType } : {}),
        ...(ev.aggregateId !== undefined ? { aggregateId: ev.aggregateId } : {}),
        ...(ev.payload !== undefined ? { payload: ev.payload } : {}),
      });
    }

    return {
      companyId: validCompanyId,
      promoted: promotion.promoted,
      promotedCount: promotion.promoted.length,
      occupiedSlots: promotion.occupiedSlots,
      remainingEligibleQueuedCount: promotion.remainingEligibleQueuedCount,
      eventsEmitted: promotion.events.length,
    };
  });
}
