import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  COMMAND_POLICY_REGISTRY,
  evaluateCommandAuthorization,
  type AgentLifecycle,
  type CommandPolicySpec,
  type CoreCommandName,
  type TrustedActorContext,
  type TrustedAuthContext,
  type TrustedGrant,
  type TrustedLeaseContext,
  type TrustedResourceContext,
} from '@opc/domain';
import {
  OpcError,
  companyId,
  computeCommandDigest,
  orgId,
  principalId,
  type CompanyId,
  type OpcErrorCode,
  type OrgId,
  type PrincipalId,
} from '@opc/shared';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from './db/client.js';
import {
  appendAuditLog,
  appendOutboxEvent,
  assertNonEmptyText,
  lockCompanyGuard,
  parseSafeIntColumn,
  parseTimestampColumn,
  type CompanyGuardRow,
} from './repositories/guard.js';

/**
 * Trusted DB-loaded principal snapshot including active grants.
 */
export interface TrustedActorSnapshot extends TrustedActorContext {
  readonly orgId: OrgId | null;
  readonly name: string;
  readonly agentLifecycle: AgentLifecycle | null;
  readonly version: number;
}

/**
 * Authorization context overrides resolved atomically inside the `company_guard`-locked transaction.
 */
export interface PartialAuthContextOverrides {
  readonly resource?: Partial<TrustedResourceContext>;
  readonly lease?: TrustedLeaseContext;
  readonly executionRevoked?: boolean;
}

/**
 * Outbox event definition emitted by a command handler inside the same transaction.
 */
export interface CommandOutboxEventInput {
  readonly eventId?: string;
  readonly eventType: string;
  readonly correlationKey?: string | null;
  readonly aggregateType?: string;
  readonly aggregateId?: string | null;
  readonly payload?: Record<string, unknown>;
}

/**
 * Audit record input persisted when a policy gate denies execution outside a rolled-back command transaction.
 */
export interface DeniedAuditEntry {
  readonly companyId: CompanyId;
  readonly principalId?: PrincipalId | null;
  readonly operation: CoreCommandName | string;
  readonly targetType: string;
  readonly targetId?: string | null;
  readonly reason: string;
  readonly metadata?: Record<string, unknown>;
}

/**
 * Return value from a `CommandBus` handler.
 */
export interface CommandHandlerOutput<TResult> {
  readonly result: TResult;
  /** Optional sanitized representation persisted in `opc.command_receipt.result_json` (e.g. stripping one-time secrets). */
  readonly receiptResult?: TResult;
  readonly receiptStatus?: 'SUCCEEDED' | 'ACCEPTED';
  readonly targetType?: string;
  readonly targetId?: string | null;
  readonly auditSummary?: string;
  readonly auditMetadata?: Record<string, unknown>;
  readonly events?: readonly CommandOutboxEventInput[];
}

/**
 * Locked PostgreSQL command transaction context passed to `resolveAuthContext` and `handler`.
 */
export interface LockedCommandTx {
  readonly client: PoolClient;
  readonly companyId: CompanyId;
  readonly command: CoreCommandName;
  readonly actor: TrustedActorSnapshot;
  readonly guard: CompanyGuardRow;
  readonly nowMs: number;
  readonly nowIso: string;
  readonly idempotencyKey?: string;
  readonly requestHash: string;
  readonly recordPostRollbackDeniedAudit?: (entry: DeniedAuditEntry) => void;
}

export type CommandHandler<TResult> = (
  tx: LockedCommandTx,
) => Promise<CommandHandlerOutput<TResult>>;

/**
 * Optional domain target override applied when `CommandBus` persists an automatic post-rollback
 * `DENY` audit entry for authorization or separation-of-duties rejections.
 */
export interface CommandDeniedAuditTarget {
  readonly targetType: string;
  readonly targetId?: string | null | undefined;
  readonly metadata?: Record<string, unknown> | undefined;
}

/**
 * Request envelope accepted by `CommandBus.execute`.
 */
export interface CommandExecutionRequest<TResult> {
  readonly command: CoreCommandName;
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey?: string;
  readonly payload: unknown;
  readonly isolationLevel?: 'READ COMMITTED' | 'REPEATABLE READ' | undefined;
  readonly deniedAuditTarget?: CommandDeniedAuditTarget | undefined;
  readonly recordTenantDenyAudit?: boolean | undefined;
  readonly resolveAuthContext?: (tx: LockedCommandTx) => Promise<PartialAuthContextOverrides>;
  readonly handler: CommandHandler<TResult>;
}

export type CommandEnvelope<TResult> = CommandExecutionRequest<TResult>;

/**
 * Request envelope accepted by `CommandBus.preflightAuthorizeAndCheckReceipt`.
 */
export type CommandPreflightRequest<TResult> = Omit<CommandExecutionRequest<TResult>, 'handler'> & {
  readonly preflightCheck?: ((tx: LockedCommandTx) => Promise<void>) | undefined;
  readonly skipReceiptCheck?: boolean | undefined;
};

/**
 * Result returned by `CommandBus.preflightAuthorizeAndCheckReceipt`.
 */
export type CommandPreflightResult<TResult> =
  | { readonly replayed: true; readonly result: CommandExecutionResult<TResult> }
  | { readonly replayed: false; readonly requestHash: string };

/**
 * Result returned by `CommandBus.execute`.
 */
export interface CommandExecutionResult<TResult> {
  readonly commandId: string | null;
  readonly operation: CoreCommandName;
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly replayed: boolean;
  readonly requestHash: string;
  readonly result: TResult;
}

interface RawPrincipalRow {
  readonly id: string;
  readonly company_id: string;
  readonly org_id: string | null;
  readonly kind: TrustedActorContext['kind'];
  readonly name: string;
  readonly agent_lifecycle: AgentLifecycle | null;
  readonly active: boolean;
  readonly version: string | number;
}

interface RawGrantRow {
  readonly permission: string;
  readonly expires_at: Date | string | null;
}

interface RawReceiptRow {
  readonly id: string;
  readonly request_hash: string;
  readonly status: 'SUCCEEDED' | 'ACCEPTED' | 'FAILED';
  readonly result_json: unknown;
  readonly error_code: string | null;
}

interface PreparedCommandRequest {
  readonly validCompanyId: CompanyId;
  readonly validActorId: PrincipalId;
  readonly spec: CommandPolicySpec | undefined;
  readonly normalizedIdempotencyKey: string | undefined;
  readonly requestHash: string;
  readonly shouldTrackReceipt: boolean;
}

type AuthorizedOrReplayedInTx<TResult> =
  | { readonly replayed: true; readonly result: CommandExecutionResult<TResult> }
  | { readonly replayed: false; readonly tx: LockedCommandTx };

async function loadTrustedActor(
  client: PoolClient,
  targetCompanyId: CompanyId,
  actorPrincipalId: PrincipalId,
): Promise<TrustedActorSnapshot> {
  const principalRes = await client.query<RawPrincipalRow>(
    `SELECT id, company_id, org_id, kind, name, agent_lifecycle, active, version
     FROM opc.principal
     WHERE company_id = $1 AND id = $2`,
    [targetCompanyId, actorPrincipalId],
  );
  const row = principalRes.rows[0];
  if (row === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Principal not found or access denied');
  }

  const grantsRes = await client.query<RawGrantRow>(
    `SELECT permission, expires_at
     FROM opc.grant_record
     WHERE company_id = $1 AND principal_id = $2 AND revoked_at IS NULL`,
    [targetCompanyId, actorPrincipalId],
  );

  const grants: TrustedGrant[] = grantsRes.rows.map((grantRow) => {
    if (grantRow.expires_at === null) {
      return { permission: grantRow.permission };
    }
    const parsed = parseTimestampColumn(grantRow.expires_at, 'grant_record.expires_at');
    return {
      permission: grantRow.permission,
      expiresAtMs: parsed.ms,
    };
  });

  return {
    principalId: principalId(row.id),
    companyId: companyId(row.company_id),
    orgId: row.org_id !== null ? orgId(row.org_id) : null,
    kind: row.kind,
    name: row.name,
    agentLifecycle: row.agent_lifecycle,
    active: row.active,
    version: parseSafeIntColumn(row.version, 'principal.version'),
    grants,
  };
}

function serializeResultJson(value: unknown): string {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      return 'null';
    }
    return serialized;
  } catch (error) {
    throw new OpcError('VALIDATION_ERROR', 'Command result is not JSON-serializable', {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isAgentExecutionRevoked(actor: TrustedActorSnapshot): boolean {
  return (
    actor.kind === 'agent' &&
    (actor.agentLifecycle === 'CREATED' ||
      actor.agentLifecycle === 'SUSPENDED' ||
      actor.agentLifecycle === 'QUARANTINED' ||
      actor.agentLifecycle === 'RETIRED')
  );
}

export interface ExternalRecoveryAuthorityStateSnapshot {
  readonly recoveryEpoch: number;
  readonly activeOwnerTargetId: string | null;
  readonly activeOwnerEpoch: number | null;
  readonly previousActiveOwnerEpoch?: number | null | undefined;
  readonly pendingPriorOwnerFencingTargetId?: string | null | undefined;
}

export interface ExternalRecoveryAuthorityReader {
  readAuthorityState(companyId: CompanyId): Promise<ExternalRecoveryAuthorityStateSnapshot>;
  advanceActiveOwnerEpoch?(
    companyId: CompanyId,
    expectedEpoch: number,
    targetId: string,
    nextEpoch: number,
  ): Promise<ExternalRecoveryAuthorityStateSnapshot>;
  withCompanyFence?<T>(companyId: CompanyId, fn: () => Promise<T>): Promise<T>;
}

export interface CommandBusOptions {
  readonly recoveryAuthority?: ExternalRecoveryAuthorityReader | undefined;
  readonly onDeniedAuditFailure?: ((context: DeniedAuditFailureContext) => void) | undefined;
}

/**
 * Context passed to `CommandBusOptions.onDeniedAuditFailure` when persisting a mandatory
 * post-rollback `DENY` audit record fails.
 */
export interface DeniedAuditFailureContext {
  readonly originalError: unknown;
  readonly auditError: unknown;
  readonly entry: DeniedAuditEntry;
}

function sanitizeAuditErrorToken(value: unknown, fallback: string): string {
  if (typeof value !== 'string') {
    return fallback;
  }
  const cleaned = value.replace(/[\r\n\t]/g, ' ').trim();
  if (cleaned.length === 0) {
    return fallback;
  }
  return cleaned.length > 96 ? `${cleaned.slice(0, 96)}...` : cleaned;
}

/**
 * Fail-closed error thrown when `CommandBus` or `executeWithDeniedAudit` cannot durably persist
 * a mandatory post-rollback `DENY` audit entry in `opc.audit_log`.
 * Intentionally NOT an `OpcError` so HTTP layers map it fail-closed to 500 `INTERNAL_ERROR`
 * without leaking raw SQL or secrets.
 */
export class DeniedAuditPersistenceError extends Error {
  readonly originalError: unknown;
  readonly auditError: unknown;
  readonly entry: DeniedAuditEntry;

  constructor(context: DeniedAuditFailureContext) {
    const safeOperation = sanitizeAuditErrorToken(context.entry.operation, 'unknown_operation');
    const safeCompanyId = sanitizeAuditErrorToken(context.entry.companyId, 'unknown_company');
    const safeTargetType = sanitizeAuditErrorToken(context.entry.targetType, 'unknown_target');
    const safeTargetId =
      context.entry.targetId !== undefined && context.entry.targetId !== null
        ? sanitizeAuditErrorToken(context.entry.targetId, '')
        : '';
    const targetSummary =
      safeTargetId.length > 0 ? `${safeTargetType}:${safeTargetId}` : safeTargetType;

    super(
      `Failed to persist mandatory DENY audit log entry (operation=${safeOperation}, company=${safeCompanyId}, target=${targetSummary})`,
      { cause: context.auditError },
    );
    this.name = 'DeniedAuditPersistenceError';
    this.originalError = context.originalError;
    this.auditError = context.auditError;
    this.entry = context.entry;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

interface DeniedAuditOriginContext {
  readonly companyId: CompanyId;
  readonly principalId: PrincipalId | null;
}

const RECORDED_DENIED_AUDIT_ERRORS = new WeakSet<object>();

const ERROR_ORIGIN_CONTEXT = new WeakMap<object, DeniedAuditOriginContext>();

interface InFlightSlotCapture {
  readonly slot: ExternalDeniedAuditSlot;
  readonly authCtx: DeniedAuditOriginContext;
  stagedDuringTx: DeniedAuditEntry | null;
  disposed: boolean;
}

interface CommandOwnedExternalAuditState {
  readonly slot: ExternalDeniedAuditSlot;
  readonly authCtx: DeniedAuditOriginContext;
  readonly capturedPreEntry: DeniedAuditEntry | null;
  readonly claimedStageVersion: number | null;
  readonly claimedExplicitWrapperStage: boolean;
  readonly capture: InFlightSlotCapture;
  readonly capturedOnCaught: ((error: unknown) => DeniedAuditEntry | null) | undefined;
}

interface PropagatingPrimitiveRecord {
  readonly value: unknown;
  readonly origin: DeniedAuditOriginContext;
}

interface NestedPrimitivePropagation {
  readonly recordedValues: PropagatingPrimitiveRecord[];
}

interface ExternalDeniedAuditSlot {
  entry: DeniedAuditEntry | null;
  explicitWrapperStage: boolean;
  stageVersion: number;
  onCaught: ((error: unknown) => DeniedAuditEntry | null) | undefined;
  parent: ExternalDeniedAuditSlot | undefined;
  disposed: boolean;
  readonly propagatingPrimitives: PropagatingPrimitiveRecord[];
}

const EXTERNAL_DENIED_AUDIT_ALS = new AsyncLocalStorage<ExternalDeniedAuditSlot | undefined>();
const ACTIVE_COMMAND_CAPTURE_ALS = new AsyncLocalStorage<InFlightSlotCapture | undefined>();
const NESTED_PRIMITIVE_PROPAGATION_ALS = new AsyncLocalStorage<
  NestedPrimitivePropagation | undefined
>();

const BUS_FAIL_CLOSED_PERSISTER = new WeakMap<
  CommandBus,
  (
    error: unknown,
    entry: DeniedAuditEntry,
    externalSlot: ExternalDeniedAuditSlot | undefined,
    parentNestedCarrier: NestedPrimitivePropagation | undefined,
    originOverride?: DeniedAuditOriginContext | undefined,
  ) => Promise<void>
>();

function isWeakSetKey(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

function matchesDeniedAuditContext(
  entry: DeniedAuditEntry,
  context: DeniedAuditOriginContext,
): boolean {
  if (entry.companyId !== context.companyId) {
    return false;
  }
  if (
    context.principalId !== null &&
    entry.principalId !== undefined &&
    entry.principalId !== null &&
    entry.principalId !== context.principalId
  ) {
    return false;
  }
  return true;
}

function recordDistinctPropagatingPrimitive(
  list: PropagatingPrimitiveRecord[],
  record: PropagatingPrimitiveRecord,
): void {
  const alreadyPresent = list.some(
    (existing) =>
      Object.is(existing.value, record.value) &&
      existing.origin.companyId === record.origin.companyId &&
      existing.origin.principalId === record.origin.principalId,
  );
  if (!alreadyPresent) {
    list.push(record);
  }
}

function propagatePrimitiveToParents(
  error: unknown,
  origin: DeniedAuditOriginContext,
  externalSlot: ExternalDeniedAuditSlot | undefined,
  parentNestedCarrier: NestedPrimitivePropagation | undefined,
): void {
  if (isWeakSetKey(error)) {
    return;
  }
  const record: PropagatingPrimitiveRecord = { value: error, origin };
  if (parentNestedCarrier !== undefined) {
    recordDistinctPropagatingPrimitive(parentNestedCarrier.recordedValues, record);
  }
  if (externalSlot !== undefined && !externalSlot.disposed) {
    recordDistinctPropagatingPrimitive(externalSlot.propagatingPrimitives, record);
  }
}

function propagatePrimitivesToParents(
  error: unknown,
  records: readonly PropagatingPrimitiveRecord[],
  externalSlot: ExternalDeniedAuditSlot | undefined,
  parentNestedCarrier: NestedPrimitivePropagation | undefined,
): void {
  if (isWeakSetKey(error)) {
    return;
  }
  for (const record of records) {
    propagatePrimitiveToParents(error, record.origin, externalSlot, parentNestedCarrier);
  }
}

function consumePropagatingPrimitives(
  error: unknown,
  slot: ExternalDeniedAuditSlot,
): PropagatingPrimitiveRecord[] {
  if (isWeakSetKey(error)) {
    return [];
  }
  const matched: PropagatingPrimitiveRecord[] = [];
  let writeIdx = 0;
  for (let idx = 0; idx < slot.propagatingPrimitives.length; idx += 1) {
    const record = slot.propagatingPrimitives[idx]!;
    if (Object.is(record.value, error)) {
      recordDistinctPropagatingPrimitive(matched, record);
    } else {
      slot.propagatingPrimitives[writeIdx] = record;
      writeIdx += 1;
    }
  }
  slot.propagatingPrimitives.length = writeIdx;
  return matched;
}

function captureExternalDeniedAuditState(
  rawSlot: ExternalDeniedAuditSlot | undefined,
  validCompanyId: CompanyId,
  validActorId: PrincipalId,
): CommandOwnedExternalAuditState | undefined {
  if (rawSlot === undefined || rawSlot.disposed) {
    return undefined;
  }
  const authCtx: DeniedAuditOriginContext = {
    companyId: validCompanyId,
    principalId: validActorId,
  };
  let capturedPreEntry: DeniedAuditEntry | null = null;
  let claimedStageVersion: number | null = null;
  let claimedExplicitWrapperStage = false;
  if (rawSlot.entry !== null && matchesDeniedAuditContext(rawSlot.entry, authCtx)) {
    capturedPreEntry = rawSlot.entry;
    claimedStageVersion = rawSlot.stageVersion;
    claimedExplicitWrapperStage = rawSlot.explicitWrapperStage;
    rawSlot.entry = null;
    rawSlot.explicitWrapperStage = false;
  }
  const capture: InFlightSlotCapture = {
    slot: rawSlot,
    authCtx,
    stagedDuringTx: null,
    disposed: false,
  };
  return {
    slot: rawSlot,
    authCtx,
    capturedPreEntry,
    claimedStageVersion,
    claimedExplicitWrapperStage,
    capture,
    capturedOnCaught: rawSlot.onCaught,
  };
}

function releaseExternalDeniedAuditState(
  ownedState: CommandOwnedExternalAuditState | undefined,
): void {
  if (ownedState !== undefined) {
    ownedState.capture.disposed = true;
  }
}

function recordObjectDeniedAuditOrigin(
  error: object,
  persistedOrigin: DeniedAuditOriginContext,
): void {
  const existingOrigin = ERROR_ORIGIN_CONTEXT.get(error);
  if (
    existingOrigin === undefined ||
    (existingOrigin.companyId === persistedOrigin.companyId &&
      existingOrigin.principalId === null &&
      persistedOrigin.principalId !== null)
  ) {
    ERROR_ORIGIN_CONTEXT.set(error, persistedOrigin);
  }
  RECORDED_DENIED_AUDIT_ERRORS.add(error);
}

async function persistDeniedAuditFallback(
  bus: CommandBus,
  error: unknown,
  resolvedEntry: DeniedAuditEntry,
  externalSlot: ExternalDeniedAuditSlot | undefined,
  parentNestedCarrier: NestedPrimitivePropagation | undefined,
  originOverride?: DeniedAuditOriginContext | undefined,
): Promise<void> {
  try {
    await bus.recordDeniedAudit(resolvedEntry);
  } catch (auditError: unknown) {
    const persistenceError = new DeniedAuditPersistenceError({
      originalError: error,
      auditError,
      entry: resolvedEntry,
    });
    try {
      process.emitWarning(persistenceError.message, {
        code: 'OPC_DENIED_AUDIT_PERSISTENCE_FAILED',
      });
    } catch {
      // Never allow warning emission failure to mask DeniedAuditPersistenceError.
    }
    throw persistenceError;
  }

  const persistedOrigin: DeniedAuditOriginContext = originOverride ?? {
    companyId: resolvedEntry.companyId,
    principalId: resolvedEntry.principalId ?? null,
  };
  if (isWeakSetKey(error)) {
    recordObjectDeniedAuditOrigin(error, persistedOrigin);
  } else {
    propagatePrimitiveToParents(error, persistedOrigin, externalSlot, parentNestedCarrier);
  }
}

/**
 * Returns true if `CommandBus` has already persisted a durable post-rollback `DENY` audit row
 * in `opc.audit_log` for this thrown error (preventing duplicate `DENY` rows in outer `onCaught` wrappers).
 */
export function wasDeniedAuditRecorded(error: unknown): boolean {
  return isWeakSetKey(error) && RECORDED_DENIED_AUDIT_ERRORS.has(error);
}

/**
 * Runs a command workflow inside an `AsyncLocalStorage`-scoped denied-audit slot shared with
 * `CommandBus`, ensuring handler-specific `targetType`/`targetId`/`metadata` entries are recorded
 * ONCE post-rollback without double-writes, cross-principal hijacking, or loss of domain audit context.
 */
export async function executeWithDeniedAudit<TResult>(
  fn: (setDeniedAudit: (entry: DeniedAuditEntry) => void) => Promise<CommandExecutionResult<TResult>>,
  bus: CommandBus,
  onCaught?: (error: unknown) => DeniedAuditEntry | null,
): Promise<CommandExecutionResult<TResult>> {
  const rawParent = EXTERNAL_DENIED_AUDIT_ALS.getStore();
  const parent = rawParent !== undefined && !rawParent.disposed ? rawParent : undefined;
  const parentNestedCarrier = NESTED_PRIMITIVE_PROPAGATION_ALS.getStore();
  const slot: ExternalDeniedAuditSlot = {
    entry: null,
    explicitWrapperStage: false,
    stageVersion: 0,
    onCaught,
    parent,
    disposed: false,
    propagatingPrimitives: [],
  };

  return await EXTERNAL_DENIED_AUDIT_ALS.run(slot, async () => {
    try {
      return await fn((entry) => {
        const activeCapture = ACTIVE_COMMAND_CAPTURE_ALS.getStore();
        if (activeCapture !== undefined && activeCapture.slot === slot) {
          if (
            !activeCapture.disposed &&
            matchesDeniedAuditContext(entry, activeCapture.authCtx)
          ) {
            activeCapture.stagedDuringTx = entry;
          }
          return;
        }
        if (!slot.disposed) {
          slot.entry = entry;
          slot.explicitWrapperStage = true;
          slot.stageVersion += 1;
        }
      });
    } catch (error) {
      if (error instanceof DeniedAuditPersistenceError) {
        throw error;
      }
      const hasExplicitWrapperStage = slot.explicitWrapperStage && slot.entry !== null;
      slot.explicitWrapperStage = false;
      const propagatingPrimitives = isWeakSetKey(error)
        ? []
        : consumePropagatingPrimitives(error, slot);
      const alreadyRecorded =
        !hasExplicitWrapperStage &&
        (isWeakSetKey(error)
          ? wasDeniedAuditRecorded(error)
          : propagatingPrimitives.length > 0);
      if (alreadyRecorded) {
        if (propagatingPrimitives.length > 0) {
          propagatePrimitivesToParents(
            error,
            propagatingPrimitives,
            slot.parent,
            parentNestedCarrier,
          );
        }
      } else {
        const finalEntry = hasExplicitWrapperStage
          ? slot.entry
          : (slot.entry ?? slot.onCaught?.(error) ?? null);
        slot.entry = null;
        if (finalEntry !== null) {
          if (!isWeakSetKey(error) && propagatingPrimitives.length > 1) {
            propagatePrimitivesToParents(
              error,
              propagatingPrimitives,
              slot.parent,
              parentNestedCarrier,
            );
          } else {
            const origin = isWeakSetKey(error)
              ? ERROR_ORIGIN_CONTEXT.get(error)
              : propagatingPrimitives[0]?.origin;
            if (origin === undefined || matchesDeniedAuditContext(finalEntry, origin)) {
              const effectiveOrigin: DeniedAuditOriginContext | undefined =
                origin === undefined
                  ? undefined
                  : origin.principalId !== null
                    ? origin
                    : {
                        companyId: origin.companyId,
                        principalId: finalEntry.principalId ?? null,
                      };
              const persist = BUS_FAIL_CLOSED_PERSISTER.get(bus);
              if (persist !== undefined) {
                await persist(
                  error,
                  finalEntry,
                  slot.parent,
                  parentNestedCarrier,
                  effectiveOrigin,
                );
              } else {
                await persistDeniedAuditFallback(
                  bus,
                  error,
                  finalEntry,
                  slot.parent,
                  parentNestedCarrier,
                  effectiveOrigin,
                );
              }
            } else if (propagatingPrimitives.length > 0) {
              propagatePrimitivesToParents(
                error,
                propagatingPrimitives,
                slot.parent,
                parentNestedCarrier,
              );
            }
          }
        } else if (propagatingPrimitives.length > 0) {
          propagatePrimitivesToParents(
            error,
            propagatingPrimitives,
            slot.parent,
            parentNestedCarrier,
          );
        }
      }
      throw error;
    } finally {
      slot.disposed = true;
      slot.entry = null;
      slot.explicitWrapperStage = false;
      slot.onCaught = undefined;
      slot.parent = undefined;
      slot.propagatingPrimitives.length = 0;
    }
  });
}

/**
 * Deterministic PostgreSQL-backed Command Bus.
 * Every command executes inside a single `company_guard` `FOR UPDATE` transaction with
 * DB-backed principal/grant resolution, `@opc/domain` policy/SoD evaluation, RFC 8785 idempotency,
 * immutable receipt/audit persistence, external recovery-authority split-brain fencing, and
 * monotonic outbox event emission.
 */
export class CommandBus {
  readonly #recoveryAuthority: ExternalRecoveryAuthorityReader | undefined;
  readonly #onDeniedAuditFailure: ((context: DeniedAuditFailureContext) => void) | undefined;

  constructor(
    private readonly pool: Pool,
    options?: CommandBusOptions,
  ) {
    this.#recoveryAuthority = options?.recoveryAuthority;
    this.#onDeniedAuditFailure = options?.onDeniedAuditFailure;
    BUS_FAIL_CLOSED_PERSISTER.set(
      this,
      async (error, entry, externalSlot, parentNestedCarrier, originOverride) => {
        await this.#persistDeniedAuditOrFailClosed(
          error,
          entry,
          externalSlot,
          parentNestedCarrier,
          originOverride,
        );
      },
    );
  }

  get recoveryAuthority(): ExternalRecoveryAuthorityReader | undefined {
    return this.#recoveryAuthority;
  }

  /**
   * External recovery authority split-brain fencing (B2 F-008 / F-002 / F-003):
   * fails closed for protected mutating commands if a failover site lacks its external authority
   * or holds a stale recovery_epoch / ownership claim.
   */
  async #assertExternalRecoveryAuthorityInTx(
    validCompanyId: CompanyId,
    guard: CompanyGuardRow,
    spec: CommandPolicySpec | undefined,
  ): Promise<void> {
    if (spec === undefined || !spec.mutating || spec.allowWhenCompanyStopped) {
      return;
    }
    if (this.#recoveryAuthority === undefined) {
      if (guard.drHandoverTargetId !== null) {
        throw new OpcError(
          'FENCING_EPOCH_STALE',
          `External recovery authority is required for protected mutations on failover site '${guard.drHandoverTargetId}'`,
          {
            companyId: validCompanyId,
            localTargetId: guard.drHandoverTargetId,
            localRecoveryEpoch: guard.recoveryEpoch,
          },
        );
      }
      return;
    }

    const authority = await this.#recoveryAuthority.readAuthorityState(validCompanyId);
    if (authority.recoveryEpoch > guard.recoveryEpoch) {
      throw new OpcError(
        'FENCING_EPOCH_STALE',
        `Site recovery_epoch (${guard.recoveryEpoch}) has been superseded by external recovery authority epoch (${authority.recoveryEpoch})`,
        {
          companyId: validCompanyId,
          localRecoveryEpoch: guard.recoveryEpoch,
          authorityRecoveryEpoch: authority.recoveryEpoch,
          authorityOwnerTargetId: authority.activeOwnerTargetId,
        },
      );
    }
    if (
      authority.activeOwnerTargetId !== null &&
      authority.activeOwnerTargetId !== guard.drHandoverTargetId
    ) {
      throw new OpcError(
        'FENCING_EPOCH_STALE',
        `External recovery authority active ownership belongs to target '${authority.activeOwnerTargetId}', fencing this site`,
        {
          companyId: validCompanyId,
          localTargetId: guard.drHandoverTargetId,
          authorityOwnerTargetId: authority.activeOwnerTargetId,
          authorityOwnerEpoch: authority.activeOwnerEpoch,
        },
      );
    }
    if (
      guard.drHandoverTargetId !== null &&
      (authority.activeOwnerTargetId !== guard.drHandoverTargetId ||
        authority.activeOwnerEpoch !== guard.recoveryEpoch ||
        authority.pendingPriorOwnerFencingTargetId === guard.drHandoverTargetId)
    ) {
      throw new OpcError(
        'FENCING_EPOCH_STALE',
        `Site target '${guard.drHandoverTargetId}' does not hold active external recovery authority ownership at recovery_epoch ${guard.recoveryEpoch}`,
        {
          companyId: validCompanyId,
          localTargetId: guard.drHandoverTargetId,
          localRecoveryEpoch: guard.recoveryEpoch,
          authorityOwnerTargetId: authority.activeOwnerTargetId,
          authorityOwnerEpoch: authority.activeOwnerEpoch,
        },
      );
    }
  }

  async #lookupCommandReceipt(
    client: PoolClient,
    validCompanyId: CompanyId,
    validActorId: PrincipalId,
    command: CoreCommandName,
    normalizedIdempotencyKey: string,
    requestHash: string,
  ): Promise<RawReceiptRow | undefined> {
    const receiptRes = await client.query<RawReceiptRow>(
      `SELECT id, request_hash, status, result_json, error_code
       FROM opc.command_receipt
       WHERE company_id = $1
         AND principal_id = $2
         AND operation = $3
         AND idempotency_key = $4`,
      [validCompanyId, validActorId, command, normalizedIdempotencyKey],
    );
    const existing = receiptRes.rows[0];
    if (existing !== undefined && existing.request_hash !== requestHash) {
      throw new OpcError(
        'IDEMPOTENCY_CONFLICT',
        `Idempotency key "${normalizedIdempotencyKey}" already used for ${command} with a different payload`,
        {
          operation: command,
          idempotencyKey: normalizedIdempotencyKey,
        },
      );
    }
    return existing;
  }

  #prepareCommandRequest(
    req: Pick<
      CommandExecutionRequest<unknown>,
      'command' | 'companyId' | 'actorPrincipalId' | 'idempotencyKey' | 'payload'
    > & { readonly skipReceiptCheck?: boolean | undefined },
  ): PreparedCommandRequest {
    const validCompanyId = companyId(req.companyId);
    const validActorId = principalId(req.actorPrincipalId);

    const spec =
      typeof req.command === 'string' && Object.hasOwn(COMMAND_POLICY_REGISTRY, req.command)
        ? COMMAND_POLICY_REGISTRY[req.command]
        : undefined;

    const skipReceiptCheck = req.skipReceiptCheck === true;
    let normalizedIdempotencyKey: string | undefined;
    if (skipReceiptCheck) {
      if (req.idempotencyKey !== undefined) {
        normalizedIdempotencyKey = assertNonEmptyText(req.idempotencyKey, 'idempotencyKey');
      }
    } else if (spec !== undefined && spec.mutating) {
      normalizedIdempotencyKey = assertNonEmptyText(req.idempotencyKey ?? '', 'idempotencyKey');
    } else if (req.idempotencyKey !== undefined) {
      normalizedIdempotencyKey = assertNonEmptyText(req.idempotencyKey, 'idempotencyKey');
    }

    const requestHash = computeCommandDigest({
      operation: req.command,
      companyId: validCompanyId,
      principalId: validActorId,
      payload: req.payload,
    });

    const shouldTrackReceipt =
      !skipReceiptCheck &&
      spec !== undefined &&
      (spec.mutating || normalizedIdempotencyKey !== undefined);

    return {
      validCompanyId,
      validActorId,
      spec,
      normalizedIdempotencyKey,
      requestHash,
      shouldTrackReceipt,
    };
  }

  async #authorizeAndCheckReceiptInTx<TResult>(
    client: PoolClient,
    prepared: PreparedCommandRequest,
    req: Omit<CommandExecutionRequest<TResult>, 'handler'>,
    pendingDeniedAudit: { entry: DeniedAuditEntry | null },
    options?: {
      readonly recordPreflightAuthDenyAudit?: boolean;
      readonly recordTenantDenyAudit?: boolean;
      readonly skipReceiptCheck?: boolean;
    },
  ): Promise<AuthorizedOrReplayedInTx<TResult>> {
    const {
      validCompanyId,
      validActorId,
      spec,
      normalizedIdempotencyKey,
      requestHash,
      shouldTrackReceipt,
    } = prepared;

    // 1. Lock company_guard and read authoritative PostgreSQL clock_timestamp().
    const guard = await lockCompanyGuard(client, validCompanyId);

    // 2. Load trusted principal & active grants from DB.
    const actor = await loadTrustedActor(client, validCompanyId, validActorId);

    const tx: LockedCommandTx = {
      client,
      companyId: validCompanyId,
      command: req.command,
      actor,
      guard,
      nowMs: guard.nowMs,
      nowIso: guard.nowIso,
      requestHash,
      ...(normalizedIdempotencyKey !== undefined
        ? { idempotencyKey: normalizedIdempotencyKey }
        : {}),
      recordPostRollbackDeniedAudit: (entry) => {
        pendingDeniedAudit.entry = entry;
      },
    };

    const deniedTargetType = req.deniedAuditTarget?.targetType ?? 'principal';
    const deniedTargetId =
      req.deniedAuditTarget !== undefined
        ? (req.deniedAuditTarget.targetId ?? null)
        : validActorId;
    const deniedTargetMetadata = req.deniedAuditTarget?.metadata ?? {};

    // 3. Resolve resource/lease anchors inside lock & evaluate @opc/domain authorization.
    let authOverrides: PartialAuthContextOverrides | undefined;
    if (spec !== undefined && actor.active && req.resolveAuthContext !== undefined) {
      try {
        authOverrides = await req.resolveAuthContext(tx);
      } catch (error) {
        if (
          !(error instanceof DeniedAuditPersistenceError) &&
          !wasDeniedAuditRecorded(error) &&
          error instanceof OpcError &&
          pendingDeniedAudit.entry === null &&
          (error.code === 'FORBIDDEN' ||
            error.code === 'SEPARATION_OF_DUTIES_VIOLATION' ||
            ((options?.recordPreflightAuthDenyAudit === true ||
              options?.recordTenantDenyAudit === true) &&
              error.code === 'NOT_FOUND_OR_FORBIDDEN'))
        ) {
          pendingDeniedAudit.entry = {
            companyId: validCompanyId,
            principalId: validActorId,
            operation: req.command,
            targetType: deniedTargetType,
            targetId: deniedTargetId,
            reason: error.message.trim().length > 0 ? error.message : error.code,
            metadata: {
              ...deniedTargetMetadata,
              code: error.code,
              stage: 'resolveAuthContext',
              actorKind: actor.kind,
              actorActive: actor.active,
              agentLifecycle: actor.agentLifecycle,
            },
          };
        }
        throw error;
      }
    }

    const resource: TrustedResourceContext = {
      companyId: validCompanyId,
      ...authOverrides?.resource,
    };
    const executionRevoked =
      authOverrides?.executionRevoked ?? isAgentExecutionRevoked(actor);

    // 2b. Check persisted continuity degradation tier atomically under company_guard lock.
    let effectiveCompanyStopped = guard.stopped;
    let blockedByReadOnly = false;
    const payloadAction =
      typeof req.payload === 'object' && req.payload !== null
        ? (req.payload as Record<string, unknown>)['action']
        : undefined;
    const isReservationCleanup =
      req.command === 'RouteOrgRequest' &&
      (payloadAction === 'release_reservation' || payloadAction === 'cancel_queued_ticket');

    if (effectiveCompanyStopped) {
      if (isReservationCleanup && !guard.fencedSourcePermanently && !guard.requiresDrRearm) {
        const regRes = await client.query<{ readonly exists: string | null }>(
          `SELECT to_regclass('opc.provider_continuity_plan')::text AS exists`,
        );
        if (regRes.rows[0]?.exists !== null && regRes.rows[0]?.exists !== undefined) {
          const safeStopRes = await client.query<{ readonly degradation_tier: string }>(
            `SELECT degradation_tier
             FROM opc.provider_continuity_plan
             WHERE company_id = $1
               AND degradation_tier = 'SAFE_STOP'
             LIMIT 1`,
            [validCompanyId],
          );
          if (safeStopRes.rows.length > 0) {
            // Production SAFE_STOP sets company_guard.stopped = true via enforceSafeStopGuardInTx;
            // allow authorized release_reservation/cancel_queued_ticket cleanup while preserving
            // tx.guard.stopped = true (0 queued promotions) and all RBAC/tenant/fencing checks.
            effectiveCompanyStopped = false;
          }
        }
      }
    } else {
      const regRes = await client.query<{ readonly exists: string | null }>(
        `SELECT to_regclass('opc.provider_continuity_plan')::text AS exists`,
      );
      if (regRes.rows[0]?.exists !== null && regRes.rows[0]?.exists !== undefined) {
        const tierRes = await client.query<{ readonly degradation_tier: string }>(
          `SELECT degradation_tier
           FROM opc.provider_continuity_plan
           WHERE company_id = $1
             AND degradation_tier IN ('SAFE_STOP', 'READ_ONLY')`,
          [validCompanyId],
        );
        const hasSafeStop = tierRes.rows.some((r) => r.degradation_tier === 'SAFE_STOP');
        const hasReadOnly = tierRes.rows.some((r) => r.degradation_tier === 'READ_ONLY');

        if (hasSafeStop) {
          // SAFE_STOP mirrors guard.stopped = true under COMMAND_POLICY_REGISTRY
          // (allowing QueryAuthorizedView, StopCompany, RearmCompany, ReconcileFact, SettleUsage,
          // plus release_reservation/cancel_queued_ticket cleanup; PublishCapability is NOT permitted under SAFE_STOP).
          if (!isReservationCleanup) {
            effectiveCompanyStopped = true;
          }
        } else if (hasReadOnly) {
          // READ_ONLY permits allowWhenCompanyStopped commands, release_reservation/cancel_queued_ticket cleanup,
          // and human/service transition_degradation_tier recovery out of READ_ONLY.
          const isReadOnlyAllowedRecovery =
            actor.kind !== 'agent' &&
            (req.command === 'RouteOrgRequest' || req.command === 'PublishCapability') &&
            payloadAction === 'transition_degradation_tier';
          if (!isReservationCleanup && !isReadOnlyAllowedRecovery) {
            effectiveCompanyStopped = true;
            blockedByReadOnly = true;
          }
        }
      }
    }

    const authContext: TrustedAuthContext = {
      command: req.command,
      nowMs: guard.nowMs,
      companyStopped: effectiveCompanyStopped,
      actor,
      resource,
      ...(executionRevoked ? { executionRevoked: true } : {}),
      ...(authOverrides?.lease !== undefined ? { lease: authOverrides.lease } : {}),
    };

    const isClarificationSubmission =
      req.command === 'SubmitStepOutcome' &&
      isPlainRecord(req.payload) &&
      req.payload['kind'] === 'request_clarification';

    const decision = evaluateCommandAuthorization(authContext);
    if (!decision.allowed) {
      if (decision.code === 'COMPANY_STOPPED' && blockedByReadOnly) {
        throw new OpcError(
          'COMPANY_STOPPED',
          'Company continuity plan is in READ_ONLY degradation tier',
        );
      }

      // Scoped receipt-only replay for request_clarification after parking released the lease (Batch 1 F-005).
      const existingLease = authContext.lease;
      const expectedEpoch = authContext.resource.currentFencingEpoch;
      if (
        decision.code === 'FENCING_EPOCH_STALE' &&
        isClarificationSubmission &&
        shouldTrackReceipt &&
        options?.skipReceiptCheck !== true &&
        normalizedIdempotencyKey !== undefined &&
        existingLease !== undefined &&
        existingLease.active === false &&
        existingLease.revoked !== true &&
        existingLease.workerPrincipalId === validActorId &&
        existingLease.companyId === validCompanyId &&
        expectedEpoch !== undefined &&
        Number.isInteger(expectedEpoch) &&
        expectedEpoch > 0 &&
        existingLease.fencingEpoch === expectedEpoch
      ) {
        const nonLeaseDecision = evaluateCommandAuthorization({
          ...authContext,
          lease: {
            active: true,
            workerPrincipalId: existingLease.workerPrincipalId,
            fencingEpoch: existingLease.fencingEpoch,
            companyId: existingLease.companyId,
            ...(existingLease.revoked !== undefined
              ? { revoked: existingLease.revoked }
              : {}),
          },
        });
        if (nonLeaseDecision.allowed) {
          await this.#assertExternalRecoveryAuthorityInTx(validCompanyId, guard, spec);
          const existing = await this.#lookupCommandReceipt(
            client,
            validCompanyId,
            validActorId,
            req.command,
            normalizedIdempotencyKey,
            requestHash,
          );
          if (existing !== undefined && existing.status === 'SUCCEEDED') {
            return {
              replayed: true,
              result: {
                commandId: existing.id,
                operation: req.command,
                companyId: validCompanyId,
                actorPrincipalId: validActorId,
                replayed: true,
                requestHash,
                result: existing.result_json as TResult,
              },
            };
          }
        }
      }

      if (
        decision.code === 'FORBIDDEN' &&
        executionRevoked &&
        spec !== undefined &&
        !spec.allowAfterExecutionRevoked &&
        decision.reason ===
          `Command ${spec.name} is not permitted after execution capability revocation`
      ) {
        pendingDeniedAudit.entry = {
          companyId: validCompanyId,
          principalId: validActorId,
          operation: req.command,
          targetType: deniedTargetType,
          targetId: deniedTargetId,
          reason: decision.reason.trim().length > 0 ? decision.reason : decision.code,
          metadata: {
            ...deniedTargetMetadata,
            code: decision.code,
            executionRevoked: true,
            actorKind: actor.kind,
            agentLifecycle: actor.agentLifecycle,
          },
        };
      } else if (
        pendingDeniedAudit.entry === null &&
        (decision.code === 'FORBIDDEN' ||
          decision.code === 'SEPARATION_OF_DUTIES_VIOLATION' ||
          ((options?.recordPreflightAuthDenyAudit === true ||
            options?.recordTenantDenyAudit === true) &&
            decision.code === 'NOT_FOUND_OR_FORBIDDEN'))
      ) {
        pendingDeniedAudit.entry = {
          companyId: validCompanyId,
          principalId: validActorId,
          operation: req.command,
          targetType: deniedTargetType,
          targetId: deniedTargetId,
          reason: decision.reason.trim().length > 0 ? decision.reason : decision.code,
          metadata: {
            ...deniedTargetMetadata,
            ...(options?.recordPreflightAuthDenyAudit === true ? { preflight: true } : {}),
            ...(options?.recordTenantDenyAudit === true ? { tenantDenyAudit: true } : {}),
            code: decision.code,
            actorKind: actor.kind,
            actorActive: actor.active,
            agentLifecycle: actor.agentLifecycle,
          },
        };
      }

      throw new OpcError(decision.code, decision.reason);
    }

    // 3b. External recovery authority split-brain fencing (B2 F-008 / F-002 / F-003).
    await this.#assertExternalRecoveryAuthorityInTx(validCompanyId, guard, spec);

    // 4. Idempotency receipt check for mutating commands (and any command specifying idempotencyKey).
    if (
      shouldTrackReceipt &&
      options?.skipReceiptCheck !== true &&
      normalizedIdempotencyKey !== undefined
    ) {
      const existing = await this.#lookupCommandReceipt(
        client,
        validCompanyId,
        validActorId,
        req.command,
        normalizedIdempotencyKey,
        requestHash,
      );
      if (existing !== undefined) {
        if (existing.status === 'FAILED') {
          throw new OpcError(
            (existing.error_code as OpcErrorCode | null) ?? 'VALIDATION_ERROR',
            `Command ${req.command} previously failed for idempotency key "${normalizedIdempotencyKey}"`,
          );
        }

        return {
          replayed: true,
          result: {
            commandId: existing.id,
            operation: req.command,
            companyId: validCompanyId,
            actorPrincipalId: validActorId,
            replayed: true,
            requestHash,
            result: existing.result_json as TResult,
          },
        };
      }
    }

    return {
      replayed: false,
      tx,
    };
  }

  async #persistDeniedAuditOrFailClosed(
    error: unknown,
    resolvedEntry: DeniedAuditEntry,
    externalSlot: ExternalDeniedAuditSlot | undefined,
    parentNestedCarrier: NestedPrimitivePropagation | undefined,
    originOverride?: DeniedAuditOriginContext | undefined,
  ): Promise<void> {
    try {
      await this.recordDeniedAudit(resolvedEntry);
    } catch (auditError: unknown) {
      const failureContext: DeniedAuditFailureContext = {
        originalError: error,
        auditError,
        entry: resolvedEntry,
      };
      const persistenceError = new DeniedAuditPersistenceError(failureContext);
      if (this.#onDeniedAuditFailure !== undefined) {
        try {
          this.#onDeniedAuditFailure(failureContext);
        } catch {
          // Swallow callback errors so the fail-closed DeniedAuditPersistenceError is always thrown.
        }
      } else {
        try {
          process.emitWarning(persistenceError.message, {
            code: 'OPC_DENIED_AUDIT_PERSISTENCE_FAILED',
          });
        } catch {
          // Never allow warning emission failure to mask DeniedAuditPersistenceError.
        }
      }
      throw persistenceError;
    }

    const persistedOrigin: DeniedAuditOriginContext = originOverride ?? {
      companyId: resolvedEntry.companyId,
      principalId: resolvedEntry.principalId ?? null,
    };
    if (isWeakSetKey(error)) {
      recordObjectDeniedAuditOrigin(error, persistedOrigin);
    } else {
      propagatePrimitiveToParents(error, persistedOrigin, externalSlot, parentNestedCarrier);
    }
  }

  async #resolveAndRecordPostRollbackDeniedAudit(
    error: unknown,
    pendingDeniedAudit: { entry: DeniedAuditEntry | null },
    context: {
      readonly validCompanyId: CompanyId;
      readonly validActorId: PrincipalId;
      readonly command: CoreCommandName;
      readonly deniedTargetType: string;
      readonly deniedTargetId: string | null;
      readonly deniedTargetMetadata: Record<string, unknown>;
      readonly recordTenantDenyAudit?: boolean;
    },
    ownedState: CommandOwnedExternalAuditState | undefined,
    childNestedCarrier: NestedPrimitivePropagation,
    parentNestedCarrier: NestedPrimitivePropagation | undefined,
  ): Promise<void> {
    if (error instanceof DeniedAuditPersistenceError) {
      return;
    }

    const activeSlot =
      ownedState !== undefined && !ownedState.slot.disposed ? ownedState.slot : undefined;
    const hasExplicitlyStagedTxDenial =
      (ownedState !== undefined && ownedState.capture.stagedDuringTx !== null) ||
      pendingDeniedAudit.entry !== null;

    const childRecordedPrimitives = isWeakSetKey(error)
      ? []
      : childNestedCarrier.recordedValues.filter((record) => Object.is(record.value, error));

    if (isWeakSetKey(error)) {
      if (!hasExplicitlyStagedTxDenial && wasDeniedAuditRecorded(error)) {
        return;
      }
    } else if (!hasExplicitlyStagedTxDenial && childRecordedPrimitives.length > 0) {
      propagatePrimitivesToParents(
        error,
        childRecordedPrimitives,
        activeSlot,
        parentNestedCarrier,
      );
      return;
    }

    const authCtx: DeniedAuditOriginContext = {
      companyId: context.validCompanyId,
      principalId: context.validActorId,
    };

    if (isWeakSetKey(error)) {
      const existingOrigin = ERROR_ORIGIN_CONTEXT.get(error);
      if (existingOrigin === undefined) {
        ERROR_ORIGIN_CONTEXT.set(error, authCtx);
      } else if (
        existingOrigin.companyId !== authCtx.companyId ||
        (existingOrigin.principalId !== null && existingOrigin.principalId !== authCtx.principalId)
      ) {
        return;
      }
    } else if (childRecordedPrimitives.length > 1) {
      propagatePrimitivesToParents(
        error,
        childRecordedPrimitives,
        activeSlot,
        parentNestedCarrier,
      );
      return;
    } else if (childRecordedPrimitives.length === 1) {
      const existingOrigin = childRecordedPrimitives[0]!.origin;
      if (
        existingOrigin.companyId !== authCtx.companyId ||
        (existingOrigin.principalId !== null && existingOrigin.principalId !== authCtx.principalId)
      ) {
        propagatePrimitivesToParents(
          error,
          childRecordedPrimitives,
          activeSlot,
          parentNestedCarrier,
        );
        return;
      }
    }

    let resolvedEntry: DeniedAuditEntry | null = null;
    if (ownedState !== undefined && ownedState.capture.stagedDuringTx !== null) {
      resolvedEntry = ownedState.capture.stagedDuringTx;
    } else if (pendingDeniedAudit.entry !== null) {
      resolvedEntry = pendingDeniedAudit.entry;
    } else if (ownedState !== undefined && ownedState.capturedPreEntry !== null) {
      resolvedEntry = ownedState.capturedPreEntry;
    } else if (ownedState !== undefined) {
      const onCaughtFn = activeSlot?.onCaught ?? ownedState.capturedOnCaught;
      if (onCaughtFn !== undefined) {
        const candidate = onCaughtFn(error);
        if (candidate !== null && matchesDeniedAuditContext(candidate, authCtx)) {
          resolvedEntry = candidate;
        }
      }
    }

    if (
      resolvedEntry === null &&
      error instanceof OpcError &&
      (error.code === 'FORBIDDEN' ||
        error.code === 'SEPARATION_OF_DUTIES_VIOLATION' ||
        (context.recordTenantDenyAudit === true && error.code === 'NOT_FOUND_OR_FORBIDDEN'))
    ) {
      resolvedEntry = {
        companyId: context.validCompanyId,
        principalId: context.validActorId,
        operation: context.command,
        targetType: context.deniedTargetType,
        targetId: context.deniedTargetId,
        reason: error.message.trim().length > 0 ? error.message : error.code,
        metadata: {
          ...context.deniedTargetMetadata,
          code: error.code,
          handlerDenied: true,
        },
      };
    }

    if (resolvedEntry !== null) {
      await this.#persistDeniedAuditOrFailClosed(
        error,
        resolvedEntry,
        activeSlot,
        parentNestedCarrier,
        authCtx,
      );
    }
  }

  async #runCommandTxWithDeniedAudit<T>(
    prepared: PreparedCommandRequest,
    context: {
      readonly command: CoreCommandName;
      readonly deniedTargetType: string;
      readonly deniedTargetId: string | null;
      readonly deniedTargetMetadata: Record<string, unknown>;
      readonly recordTenantDenyAudit?: boolean;
    },
    runTx: (pendingDeniedAudit: { entry: DeniedAuditEntry | null }) => Promise<T>,
  ): Promise<T> {
    const ownedState = captureExternalDeniedAuditState(
      EXTERNAL_DENIED_AUDIT_ALS.getStore(),
      prepared.validCompanyId,
      prepared.validActorId,
    );
    const parentNestedCarrier = NESTED_PRIMITIVE_PROPAGATION_ALS.getStore();

    const runInTx = async (): Promise<T> => {
      const pendingDeniedAudit: { entry: DeniedAuditEntry | null } = { entry: null };
      const childNestedCarrier: NestedPrimitivePropagation = { recordedValues: [] };
      try {
        const result = await EXTERNAL_DENIED_AUDIT_ALS.run(
          undefined,
          async () =>
            await ACTIVE_COMMAND_CAPTURE_ALS.run(
              ownedState?.capture,
              async () =>
                await NESTED_PRIMITIVE_PROPAGATION_ALS.run(
                  childNestedCarrier,
                  async () => await runTx(pendingDeniedAudit),
                ),
            ),
        );
        if (
          ownedState !== undefined &&
          !ownedState.slot.disposed &&
          ownedState.capturedPreEntry !== null &&
          ownedState.slot.entry === null &&
          ownedState.slot.stageVersion === ownedState.claimedStageVersion
        ) {
          ownedState.slot.entry = ownedState.capturedPreEntry;
          ownedState.slot.explicitWrapperStage = ownedState.claimedExplicitWrapperStage;
        }
        return result;
      } catch (error) {
        await this.#resolveAndRecordPostRollbackDeniedAudit(
          error,
          pendingDeniedAudit,
          {
            validCompanyId: prepared.validCompanyId,
            validActorId: prepared.validActorId,
            command: context.command,
            deniedTargetType: context.deniedTargetType,
            deniedTargetId: context.deniedTargetId,
            deniedTargetMetadata: context.deniedTargetMetadata,
            ...(context.recordTenantDenyAudit === true ? { recordTenantDenyAudit: true } : {}),
          },
          ownedState,
          childNestedCarrier,
          parentNestedCarrier,
        );
        throw error;
      }
    };

    try {
      if (
        prepared.spec !== undefined &&
        prepared.spec.mutating &&
        this.#recoveryAuthority?.withCompanyFence !== undefined
      ) {
        return await this.#recoveryAuthority.withCompanyFence(prepared.validCompanyId, runInTx);
      }
      return await runInTx();
    } finally {
      releaseExternalDeniedAuditState(ownedState);
    }
  }

  /**
   * Executes steps 1..4 of the CommandBus authorization, continuity/stop guard, external recovery
   * fencing, idempotency receipt lookup, and optional read-only `preflightCheck` inside a short
   * transaction that commits cleanly with zero writes before any external side-effect (such as
   * outbound HTTP embedding) is invoked.
   */
  async preflightAuthorizeAndCheckReceipt<TResult>(
    req: CommandPreflightRequest<TResult>,
  ): Promise<CommandPreflightResult<TResult>> {
    const prepared = this.#prepareCommandRequest(req);
    const deniedTargetType = req.deniedAuditTarget?.targetType ?? 'principal';
    const deniedTargetId =
      req.deniedAuditTarget !== undefined
        ? (req.deniedAuditTarget.targetId ?? null)
        : prepared.validActorId;
    const deniedTargetMetadata = req.deniedAuditTarget?.metadata ?? {};

    return await this.#runCommandTxWithDeniedAudit(
      prepared,
      {
        command: req.command,
        deniedTargetType,
        deniedTargetId,
        deniedTargetMetadata,
      },
      async (pendingDeniedAudit) =>
        await withTransaction(
          this.pool,
          async (client) => {
            const authStep = await this.#authorizeAndCheckReceiptInTx<TResult>(
              client,
              prepared,
              req,
              pendingDeniedAudit,
              {
                recordPreflightAuthDenyAudit: true,
                ...(req.skipReceiptCheck === true ? { skipReceiptCheck: true } : {}),
              },
            );
            if (authStep.replayed) {
              return authStep;
            }
            if (req.preflightCheck !== undefined) {
              await req.preflightCheck(authStep.tx);
            }
            return {
              replayed: false as const,
              requestHash: prepared.requestHash,
            };
          },
          req.isolationLevel !== undefined ? { isolationLevel: req.isolationLevel } : undefined,
        ),
    );
  }

  async execute<TResult>(
    req: CommandExecutionRequest<TResult>,
  ): Promise<CommandExecutionResult<TResult>> {
    const prepared = this.#prepareCommandRequest(req);
    const {
      validCompanyId,
      validActorId,
      normalizedIdempotencyKey,
      requestHash,
      shouldTrackReceipt,
    } = prepared;
    const deniedTargetType = req.deniedAuditTarget?.targetType ?? 'principal';
    const deniedTargetId =
      req.deniedAuditTarget !== undefined
        ? (req.deniedAuditTarget.targetId ?? null)
        : validActorId;
    const deniedTargetMetadata = req.deniedAuditTarget?.metadata ?? {};

    return await this.#runCommandTxWithDeniedAudit(
      prepared,
      {
        command: req.command,
        deniedTargetType,
        deniedTargetId,
        deniedTargetMetadata,
        ...(req.recordTenantDenyAudit === true ? { recordTenantDenyAudit: true } : {}),
      },
      async (pendingDeniedAudit) =>
        await withTransaction(
          this.pool,
          async (client) => {
            const authStep = await this.#authorizeAndCheckReceiptInTx<TResult>(
              client,
              prepared,
              req,
              pendingDeniedAudit,
              req.recordTenantDenyAudit === true ? { recordTenantDenyAudit: true } : undefined,
            );
            if (authStep.replayed) {
              return authStep.result;
            }

            const { tx } = authStep;

            // 5. Execute command handler, persist receipt, emit monotonic outbox events, and record audit log.
            const output = await req.handler(tx);
            const serializedReceiptResult = serializeResultJson(
              output.receiptResult ?? output.result,
            );

            let receiptId: string | null = null;
            if (shouldTrackReceipt && normalizedIdempotencyKey !== undefined) {
              receiptId = randomUUID();
              await client.query(
                `INSERT INTO opc.command_receipt (
                   company_id,
                   id,
                   principal_id,
                   operation,
                   idempotency_key,
                   request_hash,
                   status,
                   result_json
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
                [
                  validCompanyId,
                  receiptId,
                  validActorId,
                  req.command,
                  normalizedIdempotencyKey,
                  requestHash,
                  output.receiptStatus ?? 'SUCCEEDED',
                  serializedReceiptResult,
                ],
              );
            }

            if (output.events !== undefined) {
              for (const event of output.events) {
                await appendOutboxEvent(client, {
                  ...event,
                  companyId: validCompanyId,
                  causationCommandId: receiptId,
                  actorPrincipalId: validActorId,
                });
              }
            }

            await appendAuditLog(client, {
              companyId: validCompanyId,
              principalId: validActorId,
              operation: req.command,
              targetType: output.targetType ?? 'company',
              targetId: output.targetId ?? validCompanyId,
              commandReceiptId: receiptId,
              decision: 'ALLOW',
              reason: output.auditSummary ?? null,
              metadata: output.auditMetadata ?? {},
            });

            return {
              commandId: receiptId,
              operation: req.command,
              companyId: validCompanyId,
              actorPrincipalId: validActorId,
              replayed: false,
              requestHash,
              result: output.result,
            };
          },
          req.isolationLevel !== undefined ? { isolationLevel: req.isolationLevel } : undefined,
        ),
    );
  }

  /**
   * Persists an immutable `DENY` entry in `opc.audit_log` in its own short committed transaction
   * (used when a policy or security gate rolls back a business command transaction).
   */
  async recordDeniedAudit(
    entry: DeniedAuditEntry,
    associatedError?: unknown,
  ): Promise<string> {
    const validCompanyId = companyId(entry.companyId);
    const validPrincipalId =
      entry.principalId !== undefined && entry.principalId !== null
        ? principalId(entry.principalId)
        : null;
    const operation = assertNonEmptyText(entry.operation, 'operation');
    const targetType = assertNonEmptyText(entry.targetType, 'targetType');
    const reason = assertNonEmptyText(entry.reason, 'reason');

    const auditId = await withTransaction(
      this.pool,
      async (client) =>
        await appendAuditLog(client, {
          companyId: validCompanyId,
          principalId: validPrincipalId,
          operation,
          targetType,
          targetId: entry.targetId ?? null,
          commandReceiptId: null,
          decision: 'DENY',
          reason,
          metadata: entry.metadata ?? {},
        }),
    );

    if (associatedError !== undefined && isWeakSetKey(associatedError)) {
      recordObjectDeniedAuditOrigin(associatedError, {
        companyId: validCompanyId,
        principalId: validPrincipalId,
      });
    }

    return auditId;
  }
}
