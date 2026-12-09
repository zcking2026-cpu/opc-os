import { randomUUID } from 'node:crypto';
import {
  assertRunTransition,
  assertStepTransition,
  type RunStatus,
  type StepStatus,
} from '@opc/domain';
import {
  OpcError,
  companyId,
  runId,
  stepId,
  taskId,
  type CompanyId,
  type LeaseId,
  type RunId,
  type StepId,
  type TaskId,
} from '@opc/shared';
import type { Pool, PoolClient } from 'pg';
import type { CommandOutboxEventInput } from '../bus.js';
import { withTransaction } from '../db/client.js';
import {
  appendOutboxEvent,
  assertNonEmptyText,
  assertNonNegativeSafeInt,
  assertUuidString,
  lockCompanyGuard,
  parseBigIntColumn,
  parseNonNegativeBigIntInput,
  parseTimestampColumn,
} from '../repositories/guard.js';

export type WaitKind = 'EVENT' | 'TIMER';
export type WaitRegistrationState = 'PENDING' | 'CONSUMED' | 'EXPIRED' | 'CANCELLED';

const UUID_STRING_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RegisterWaitTxInput {
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly anchorId: string;
  readonly anchorSequence: bigint;
  readonly waitKind: WaitKind;
  readonly matchEventType: string | null;
  readonly matchCorrelationKey: string | null;
  readonly deadlineMs: number | null;
  readonly deadlineAtIso: string | null;
  readonly currentStepStatus: StepStatus;
  readonly currentRunStatus: RunStatus;
}

export interface RegisterWaitTxResult {
  readonly waitId: string;
  readonly anchorId: string;
  readonly anchorSequence: string;
  readonly waitKind: WaitKind;
  readonly matchEventType: string | null;
  readonly matchCorrelationKey: string | null;
  readonly deadlineAtIso: string | null;
  readonly waitState: WaitRegistrationState;
  readonly stepStatus: StepStatus;
  readonly runStatus: RunStatus;
  readonly matchedEventId: string | null;
  readonly wokenImmediately: boolean;
  readonly events: readonly CommandOutboxEventInput[];
}

export interface NormalizedWaitSpec {
  readonly anchorId: string;
  readonly anchorSequence: bigint;
  readonly waitKind: WaitKind;
  readonly matchEventType: string | null;
  readonly matchCorrelationKey: string | null;
  readonly deadlineMs: number | null;
  readonly deadlineAtIso: string | null;
}

export interface WokenWaitSummary {
  readonly waitId: string;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly waitKind: WaitKind;
  readonly matchedEventId: string | null;
}

export interface ExpiredWaitSummary {
  readonly waitId: string;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly waitKind: WaitKind;
}

export interface WakeDueWaitsResult {
  readonly companyId: CompanyId;
  readonly woken: readonly WokenWaitSummary[];
  readonly expired: readonly ExpiredWaitSummary[];
  readonly wokenCount: number;
  readonly expiredCount: number;
}

interface RawWaitAnchorRow {
  readonly id: string;
  readonly company_id: string;
  readonly task_id: string;
  readonly run_id: string;
  readonly step_id: string;
  readonly lease_id: string;
  readonly anchor_sequence: string | number;
}

interface RawPendingWaitRow {
  readonly id: string;
  readonly task_id: string;
  readonly step_id: string;
  readonly run_id: string;
  readonly wait_kind: WaitKind;
  readonly is_past_deadline: boolean;
}

interface RawMatchedOutboxRow {
  readonly id: string;
  readonly stream_sequence: string | number;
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

/**
 * Validates and normalizes `register_wait` parameters prior to acquiring a transaction lock.
 */
export function normalizeWaitSpec(raw: {
  readonly anchorId: string;
  readonly anchorSequence: bigint | number | string;
  readonly waitKind: WaitKind;
  readonly matchEventType?: string | undefined;
  readonly matchCorrelationKey?: string | null | undefined;
  readonly deadlineMs?: number | undefined;
  readonly deadlineAtIso?: string | undefined;
}): NormalizedWaitSpec {
  const anchorId = assertUuidString(raw.anchorId, 'anchorId');
  const anchorSequence = parseNonNegativeBigIntInput(raw.anchorSequence, 'anchorSequence');

  if (raw.waitKind !== 'EVENT' && raw.waitKind !== 'TIMER') {
    throw new OpcError('VALIDATION_ERROR', `Invalid waitKind: ${String(raw.waitKind)}`, {
      waitKind: raw.waitKind,
    });
  }

  if (raw.deadlineMs !== undefined && raw.deadlineAtIso !== undefined) {
    throw new OpcError('VALIDATION_ERROR', 'Specify at most one of deadlineMs or deadlineAtIso');
  }

  const deadlineMs =
    raw.deadlineMs !== undefined ? assertNonNegativeSafeInt(raw.deadlineMs, 'deadlineMs') : null;
  const deadlineAtIso =
    raw.deadlineAtIso !== undefined ? parseIsoTimestampField(raw.deadlineAtIso, 'deadlineAtIso') : null;

  if (raw.waitKind === 'EVENT') {
    const matchEventType = assertNonEmptyText(raw.matchEventType ?? '', 'matchEventType');
    const matchCorrelationKey =
      raw.matchCorrelationKey !== undefined && raw.matchCorrelationKey !== null
        ? assertNonEmptyText(raw.matchCorrelationKey, 'matchCorrelationKey')
        : null;
    return {
      anchorId,
      anchorSequence,
      waitKind: 'EVENT',
      matchEventType,
      matchCorrelationKey,
      deadlineMs,
      deadlineAtIso,
    };
  }

  if (raw.matchEventType !== undefined || (raw.matchCorrelationKey !== undefined && raw.matchCorrelationKey !== null)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'matchEventType and matchCorrelationKey are only valid for EVENT waits',
    );
  }
  if (deadlineMs === null && deadlineAtIso === null) {
    throw new OpcError('VALIDATION_ERROR', 'TIMER waits require deadlineMs or deadlineAtIso');
  }

  return {
    anchorId,
    anchorSequence,
    waitKind: 'TIMER',
    matchEventType: null,
    matchCorrelationKey: null,
    deadlineMs,
    deadlineAtIso,
  };
}

/**
 * Finds the earliest `opc.outbox_event` matching a `PENDING` `EVENT` wait registration
 * strictly after its `anchor_sequence` (and within `deadline_at` if configured).
 */
async function findMatchingOutboxEventForWait(
  client: PoolClient,
  targetCompanyId: CompanyId,
  waitId: string,
): Promise<RawMatchedOutboxRow | null> {
  const res = await client.query<RawMatchedOutboxRow>(
    `SELECT o.id, o.stream_sequence
     FROM opc.wait_registration w
     JOIN opc.outbox_event o
       ON o.company_id = w.company_id
      AND o.event_type = w.match_event_type
      AND o.stream_sequence > w.anchor_sequence
      AND (w.match_correlation_key IS NULL OR o.correlation_key = w.match_correlation_key)
      AND (w.deadline_at IS NULL OR o.created_at <= w.deadline_at)
     WHERE w.company_id = $1
       AND w.id = $2
       AND w.wait_kind = 'EVENT'
       AND w.state = 'PENDING'
     ORDER BY o.stream_sequence ASC
     LIMIT 1`,
    [targetCompanyId, waitId],
  );
  return res.rows[0] ?? null;
}

/**
 * Atomically transitions a `PENDING` wait registration to `CONSUMED` and wakes its step (`WAITING -> READY_TO_RESUME`).
 */
async function consumeWaitAndWakeStep(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly waitId: string;
    readonly stepId: StepId;
    readonly runId: RunId;
    readonly currentStepStatus: StepStatus;
    readonly currentRunStatus: RunStatus;
    readonly matchedEventId: string | null;
  },
): Promise<boolean> {
  const casRes = await client.query<{ readonly id: string }>(
    `UPDATE opc.wait_registration
     SET state = 'CONSUMED',
         matched_event_id = $3,
         version = version + 1,
         resolved_at = clock_timestamp()
     WHERE company_id = $1
       AND id = $2
       AND state = 'PENDING'
     RETURNING id`,
    [params.companyId, params.waitId, params.matchedEventId],
  );

  if (casRes.rows[0] === undefined) {
    return false;
  }

  assertStepTransition(params.currentStepStatus, 'READY_TO_RESUME');
  await client.query(
    `UPDATE opc.step
     SET status = 'READY_TO_RESUME',
         version = version + 1,
         updated_at = clock_timestamp()
     WHERE company_id = $1 AND id = $2`,
    [params.companyId, params.stepId],
  );

  if (params.currentRunStatus === 'WAITING') {
    assertRunTransition('WAITING', 'CHECKPOINTED');
    await client.query(
      `UPDATE opc.run
       SET status = 'CHECKPOINTED',
           version = version + 1,
           updated_at = clock_timestamp()
       WHERE company_id = $1 AND id = $2`,
      [params.companyId, params.runId],
    );
  }

  return true;
}

/**
 * Registers a durable wait inside an active `company_guard`-locked `SubmitStepOutcome` transaction
 * and immediately scans `opc.outbox_event` (`stream_sequence > anchor_sequence`) so wake-before-wait
 * races resolve atomically in the same transaction.
 */
export async function registerWaitInsideTx(
  client: PoolClient,
  input: RegisterWaitTxInput,
): Promise<RegisterWaitTxResult> {
  const anchorRes = await client.query<RawWaitAnchorRow>(
    `SELECT id, company_id, task_id, run_id, step_id, lease_id, anchor_sequence
     FROM opc.wait_anchor
     WHERE id = $1`,
    [input.anchorId],
  );
  const anchor = anchorRes.rows[0];
  if (anchor === undefined) {
    throw new OpcError('VALIDATION_ERROR', 'Wait anchor not found', { anchorId: input.anchorId });
  }
  if (anchor.company_id !== input.companyId) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Wait anchor not found or access denied');
  }
  if (
    anchor.task_id !== input.taskId ||
    anchor.run_id !== input.runId ||
    anchor.step_id !== input.stepId ||
    anchor.lease_id !== input.leaseId
  ) {
    throw new OpcError('VALIDATION_ERROR', 'Wait anchor does not match active lease/run/step/task', {
      anchorId: input.anchorId,
    });
  }
  const recordedAnchorSeq = parseBigIntColumn(
    anchor.anchor_sequence,
    'wait_anchor.anchor_sequence',
  );
  if (recordedAnchorSeq !== input.anchorSequence) {
    throw new OpcError('VALIDATION_ERROR', 'anchorSequence does not match recorded wait_anchor', {
      expected: recordedAnchorSeq.toString(),
      provided: input.anchorSequence.toString(),
    });
  }

  assertStepTransition(input.currentStepStatus, 'WAITING');
  assertRunTransition(input.currentRunStatus, 'WAITING');

  // Deactivate the worker lease and park Step & Run in WAITING before scanning outbox.
  await client.query(
    `UPDATE opc.lease
     SET active = false,
         released_at = clock_timestamp()
     WHERE company_id = $1 AND id = $2 AND active = true`,
    [input.companyId, input.leaseId],
  );

  await client.query(
    `UPDATE opc.step
     SET status = 'WAITING',
         version = version + 1,
         updated_at = clock_timestamp()
     WHERE company_id = $1 AND id = $2`,
    [input.companyId, input.stepId],
  );

  await client.query(
    `UPDATE opc.run
     SET status = 'WAITING',
         version = version + 1,
         updated_at = clock_timestamp()
     WHERE company_id = $1 AND id = $2`,
    [input.companyId, input.runId],
  );

  const waitId = randomUUID();
  let deadlineExpr = 'NULL';
  const insertParams: unknown[] = [
    input.companyId,
    waitId,
    input.anchorId,
    input.taskId,
    input.stepId,
    input.runId,
    input.waitKind,
    input.matchEventType,
    input.matchCorrelationKey,
    input.anchorSequence.toString(),
  ];
  if (input.deadlineMs !== null) {
    insertParams.push(input.deadlineMs);
    deadlineExpr = `clock_timestamp() + ($${insertParams.length}::bigint * interval '1 millisecond')`;
  } else if (input.deadlineAtIso !== null) {
    insertParams.push(input.deadlineAtIso);
    deadlineExpr = `$${insertParams.length}::timestamptz`;
  }

  const waitInsertRes = await client.query<{ readonly deadline_at: Date | string | null }>(
    `INSERT INTO opc.wait_registration (
       company_id, id, anchor_id, task_id, step_id, run_id,
       wait_kind, match_event_type, match_correlation_key, anchor_sequence, deadline_at, state
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, ${deadlineExpr}, 'PENDING')
     RETURNING deadline_at`,
    insertParams,
  );
  const insertedRow = waitInsertRes.rows[0];
  const resolvedDeadlineAtIso =
    insertedRow !== undefined && insertedRow.deadline_at !== null
      ? parseTimestampColumn(insertedRow.deadline_at, 'wait_registration.deadline_at').iso
      : null;

  const events: CommandOutboxEventInput[] = [
    {
      eventType: 'step.wait_registered',
      aggregateType: 'step',
      aggregateId: input.stepId,
      correlationKey: input.stepId,
      payload: {
        waitId,
        anchorId: input.anchorId,
        taskId: input.taskId,
        stepId: input.stepId,
        runId: input.runId,
        waitKind: input.waitKind,
        matchEventType: input.matchEventType,
        matchCorrelationKey: input.matchCorrelationKey,
        anchorSequence: input.anchorSequence.toString(),
        deadlineAt: resolvedDeadlineAtIso,
      },
    },
  ];

  if (input.waitKind === 'EVENT') {
    const matched = await findMatchingOutboxEventForWait(client, input.companyId, waitId);
    let immediateMatchedEventId: string | null = null;
    let shouldWakeImmediately = false;

    if (matched !== null) {
      immediateMatchedEventId = matched.id;
      shouldWakeImmediately = true;
    } else if (
      input.matchEventType === 'action.approved' &&
      input.matchCorrelationKey !== null &&
      UUID_STRING_PATTERN.test(input.matchCorrelationKey)
    ) {
      // Resolve approvals already revoked/cancelled or authorized between prepareAction and registerWait (B1 F-006).
      const intentRow = (
        await client.query<{ readonly status: string }>(
          `SELECT status
           FROM opc.action_intent
           WHERE company_id = $1 AND id = $2`,
          [input.companyId, input.matchCorrelationKey],
        )
      ).rows[0];
      const latestApproval = (
        await client.query<{ readonly status: string }>(
          `SELECT status
           FROM opc.approval
           WHERE company_id = $1 AND action_intent_id = $2
           ORDER BY created_at DESC, id DESC
           LIMIT 1`,
          [input.companyId, input.matchCorrelationKey],
        )
      ).rows[0];
      const revokedOutboxEvent =
        (
          await client.query<RawMatchedOutboxRow>(
            `SELECT id, stream_sequence
             FROM opc.outbox_event
             WHERE company_id = $1
               AND event_type IN ('action.approval_revoked', 'action.cancelled')
               AND correlation_key = $2
               AND stream_sequence > $3
             ORDER BY stream_sequence ASC
             LIMIT 1`,
            [input.companyId, input.matchCorrelationKey, input.anchorSequence.toString()],
          )
        ).rows[0] ?? null;

      if (
        intentRow?.status === 'CANCELLED' ||
        intentRow?.status === 'FAILED' ||
        latestApproval?.status === 'REVOKED' ||
        latestApproval?.status === 'EXPIRED' ||
        revokedOutboxEvent !== null
      ) {
        immediateMatchedEventId = revokedOutboxEvent?.id ?? null;
        shouldWakeImmediately = true;
      } else if (
        intentRow?.status === 'AUTHORIZED' &&
        latestApproval?.status === 'ACTIVE'
      ) {
        const approvedOutboxEvent =
          (
            await client.query<RawMatchedOutboxRow>(
              `SELECT id, stream_sequence
               FROM opc.outbox_event
               WHERE company_id = $1
                 AND event_type = 'action.approved'
                 AND correlation_key = $2
               ORDER BY stream_sequence DESC
               LIMIT 1`,
              [input.companyId, input.matchCorrelationKey],
            )
          ).rows[0] ?? null;
        immediateMatchedEventId = approvedOutboxEvent?.id ?? null;
        shouldWakeImmediately = true;
      }
    }

    if (shouldWakeImmediately) {
      const woken = await consumeWaitAndWakeStep(client, {
        companyId: input.companyId,
        waitId,
        stepId: input.stepId,
        runId: input.runId,
        currentStepStatus: 'WAITING',
        currentRunStatus: 'WAITING',
        matchedEventId: immediateMatchedEventId,
      });
      if (woken) {
        events.push({
          eventType: 'step.woken',
          aggregateType: 'step',
          aggregateId: input.stepId,
          correlationKey: input.stepId,
          payload: {
            waitId,
            taskId: input.taskId,
            stepId: input.stepId,
            runId: input.runId,
            waitKind: 'EVENT',
            matchedEventId: immediateMatchedEventId,
            wokenImmediately: true,
          },
        });
        return {
          waitId,
          anchorId: input.anchorId,
          anchorSequence: input.anchorSequence.toString(),
          waitKind: input.waitKind,
          matchEventType: input.matchEventType,
          matchCorrelationKey: input.matchCorrelationKey,
          deadlineAtIso: resolvedDeadlineAtIso,
          waitState: 'CONSUMED',
          stepStatus: 'READY_TO_RESUME',
          runStatus: 'CHECKPOINTED',
          matchedEventId: immediateMatchedEventId,
          wokenImmediately: true,
          events,
        };
      }
    }
  }

  return {
    waitId,
    anchorId: input.anchorId,
    anchorSequence: input.anchorSequence.toString(),
    waitKind: input.waitKind,
    matchEventType: input.matchEventType,
    matchCorrelationKey: input.matchCorrelationKey,
    deadlineAtIso: resolvedDeadlineAtIso,
    waitState: 'PENDING',
    stepStatus: 'WAITING',
    runStatus: 'WAITING',
    matchedEventId: null,
    wokenImmediately: false,
    events,
  };
}

/**
 * Scans `PENDING` durable waits for a company under `company_guard` `FOR UPDATE` lock:
 * - `EVENT` waits match against `opc.outbox_event` (`stream_sequence > anchor_sequence`, optional `created_at <= deadline_at`),
 *   waking `WAITING -> READY_TO_RESUME` once, or transitioning `PENDING -> EXPIRED` once deadline elapses.
 * - `TIMER` waits wake `WAITING -> READY_TO_RESUME` once `deadline_at <= clock_timestamp()`.
 * Strictly idempotent: repeated calls never double-wake or double-expire a wait.
 */
export async function wakeDueWaits(
  pool: Pool,
  targetCompanyId: CompanyId,
): Promise<WakeDueWaitsResult> {
  const validCompanyId = companyId(targetCompanyId);

  return await withTransaction(pool, async (client) => {
    const guard = await lockCompanyGuard(client, validCompanyId);
    if (guard.stopped) {
      return {
        companyId: validCompanyId,
        woken: [],
        expired: [],
        wokenCount: 0,
        expiredCount: 0,
      };
    }

    const continuityRegRes = await client.query<{ readonly exists: string | null }>(
      `SELECT to_regclass('opc.provider_continuity_plan')::text AS exists`,
    );
    if (
      continuityRegRes.rows[0]?.exists !== null &&
      continuityRegRes.rows[0]?.exists !== undefined
    ) {
      const continuityTierRes = await client.query<{ readonly degradation_tier: string }>(
        `SELECT degradation_tier
         FROM opc.provider_continuity_plan
         WHERE company_id = $1
           AND degradation_tier IN ('SAFE_STOP', 'READ_ONLY')
         LIMIT 1`,
        [validCompanyId],
      );
      if (continuityTierRes.rows.length > 0) {
        return {
          companyId: validCompanyId,
          woken: [],
          expired: [],
          wokenCount: 0,
          expiredCount: 0,
        };
      }
    }

    const pendingRes = await client.query<RawPendingWaitRow>(
      `SELECT
         id,
         task_id,
         step_id,
         run_id,
         wait_kind,
         (deadline_at IS NOT NULL AND deadline_at <= clock_timestamp()) AS is_past_deadline
       FROM opc.wait_registration
       WHERE company_id = $1 AND state = 'PENDING'
       ORDER BY created_at ASC, id ASC
       FOR UPDATE`,
      [validCompanyId],
    );

    const woken: WokenWaitSummary[] = [];
    const expired: ExpiredWaitSummary[] = [];

    for (const wait of pendingRes.rows) {
      const targetTaskId = taskId(wait.task_id);
      const targetStepId = stepId(wait.step_id);
      const targetRunId = runId(wait.run_id);

      const stepRes = await client.query<{ readonly status: StepStatus }>(
        `SELECT status
         FROM opc.step
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [validCompanyId, targetStepId],
      );
      const stepRow = stepRes.rows[0];

      const runRes = await client.query<{ readonly status: RunStatus }>(
        `SELECT status
         FROM opc.run
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [validCompanyId, targetRunId],
      );
      const runRow = runRes.rows[0];

      if (stepRow === undefined || runRow === undefined) {
        continue;
      }

      if (stepRow.status !== 'WAITING') {
        await client.query(
          `UPDATE opc.wait_registration
           SET state = 'CANCELLED',
               version = version + 1,
               resolved_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2 AND state = 'PENDING'`,
          [validCompanyId, wait.id],
        );
        continue;
      }

      const wakeMatchedWait = async (
        waitKind: WaitKind,
        matchedEventId: string | null,
      ): Promise<void> => {
        const didWake = await consumeWaitAndWakeStep(client, {
          companyId: validCompanyId,
          waitId: wait.id,
          stepId: targetStepId,
          runId: targetRunId,
          currentStepStatus: stepRow.status,
          currentRunStatus: runRow.status,
          matchedEventId,
        });
        if (!didWake) {
          return;
        }
        await appendOutboxEvent(client, {
          companyId: validCompanyId,
          eventType: 'step.woken',
          aggregateType: 'step',
          aggregateId: targetStepId,
          correlationKey: targetStepId,
          payload: {
            waitId: wait.id,
            taskId: targetTaskId,
            stepId: targetStepId,
            runId: targetRunId,
            waitKind,
            matchedEventId,
            wokenImmediately: false,
          },
        });
        woken.push({
          waitId: wait.id,
          taskId: targetTaskId,
          stepId: targetStepId,
          runId: targetRunId,
          waitKind,
          matchedEventId,
        });
      };

      if (wait.wait_kind === 'EVENT') {
        const matched = await findMatchingOutboxEventForWait(client, validCompanyId, wait.id);
        if (matched !== null) {
          await wakeMatchedWait('EVENT', matched.id);
          continue;
        }

        if (wait.is_past_deadline) {
          const expireRes = await client.query<{ readonly id: string }>(
            `UPDATE opc.wait_registration
             SET state = 'EXPIRED',
                 version = version + 1,
                 resolved_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2 AND state = 'PENDING'
             RETURNING id`,
            [validCompanyId, wait.id],
          );
          if (expireRes.rows[0] !== undefined) {
            assertStepTransition(stepRow.status, 'FAILED');
            await client.query(
              `UPDATE opc.step
               SET status = 'FAILED',
                   version = version + 1,
                   updated_at = clock_timestamp()
               WHERE company_id = $1 AND id = $2`,
              [validCompanyId, targetStepId],
            );

            assertRunTransition(runRow.status, 'FAILED');
            await client.query(
              `UPDATE opc.run
               SET status = 'FAILED',
                   ended_at = COALESCE(ended_at, clock_timestamp()),
                   version = version + 1,
                   updated_at = clock_timestamp()
               WHERE company_id = $1 AND id = $2`,
              [validCompanyId, targetRunId],
            );

            await appendOutboxEvent(client, {
              companyId: validCompanyId,
              eventType: 'wait.expired',
              aggregateType: 'step',
              aggregateId: targetStepId,
              correlationKey: targetStepId,
              payload: {
                waitId: wait.id,
                taskId: targetTaskId,
                stepId: targetStepId,
                runId: targetRunId,
                waitKind: 'EVENT',
                stepStatus: 'FAILED',
                runStatus: 'FAILED',
              },
            });
            expired.push({
              waitId: wait.id,
              taskId: targetTaskId,
              stepId: targetStepId,
              runId: targetRunId,
              waitKind: 'EVENT',
            });
          }
        }
        continue;
      }

      // TIMER wait: expires into wake-ready once deadline_at <= clock_timestamp().
      if (wait.is_past_deadline) {
        await wakeMatchedWait('TIMER', null);
      }
    }

    return {
      companyId: validCompanyId,
      woken,
      expired,
      wokenCount: woken.length,
      expiredCount: expired.length,
    };
  });
}
