import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CommandBus,
  ackEvents,
  bootstrapCompany,
  configureEventSubscription,
  createPgPool,
  createPrincipal,
  getCommandResult,
  grantPermission,
  readEvents,
  rearmCompany,
  resolveBearerToken,
  setQuotaPolicy,
  stopCompany,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import { COMMAND_POLICY_REGISTRY } from '../../packages/domain/src/index.js';
import {
  OpcError,
  companyId,
  microUsd,
} from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

async function expectOpcErrorCode(
  promise: Promise<unknown>,
  expectedCode: OpcError['code'],
): Promise<OpcError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught, `Expected OpcError(${expectedCode})`).toBeInstanceOf(OpcError);
  const opcError = caught as OpcError;
  expect(opcError.code).toBe(expectedCode);
  return opcError;
}

describe('M1 Task 2: CommandBus, Bootstrap, Headcount Guard, Stop/Rearm & Authorized Views', () => {
  it('bootstraps a company atomically with hashed tokens, all 18+1 grants, budget & quota, and handles replay/conflict', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const targetCompanyId = companyId(randomUUID());
      const quotaPolicy = {
        maxAgents: 5,
        maxRequests: 3,
        maxQueued: 10,
        maxWaitMs: 5_000,
      };

      const seeded = await bootstrapCompany(pool, {
        companyId: targetCompanyId,
        companyName: 'Alpha Autonomous LLC',
        capMicroUsd: microUsd(25_000_000n),
        quotaPolicy,
        idempotencyKey: 'boot-alpha-1',
      });

      expect(seeded.replayed).toBe(false);
      expect(seeded.companyId).toBe(targetCompanyId);
      expect(seeded.capMicroUsd).toBe('25000000');
      expect(seeded.quotaPolicy).toEqual(quotaPolicy);
      expect(seeded.founderToken).toBeTruthy();
      expect(seeded.t0WorkerToken).toBeTruthy();
      expect(seeded.founderToken).not.toBe(seeded.t0WorkerToken);

      // Verify bearer token resolution returns trusted identity without trusting headers.
      const founderAuth = await resolveBearerToken(pool, seeded.founderToken!);
      expect(founderAuth).toEqual({
        companyId: targetCompanyId,
        principalId: seeded.founderPrincipalId,
        kind: 'human',
      });

      const workerAuth = await resolveBearerToken(pool, seeded.t0WorkerToken!);
      expect(workerAuth).toEqual({
        companyId: targetCompanyId,
        principalId: seeded.t0WorkerPrincipalId,
        kind: 'service',
      });

      expect(await resolveBearerToken(pool, 'opc_tok_nonexistent')).toBeNull();
      expect(await resolveBearerToken(pool, '')).toBeNull();

      // Verify token hashes in DB match SHA-256 and raw tokens never appear in DB rows.
      const tokenRows = await pool.query<{ principal_id: string; token_hash: string }>(
        'SELECT principal_id, token_hash FROM opc.api_token WHERE company_id = $1',
        [targetCompanyId],
      );
      expect(tokenRows.rows).toHaveLength(2);
      const founderHash = createHash('sha256').update(seeded.founderToken!, 'utf8').digest('hex');
      expect(tokenRows.rows.some((r) => r.token_hash === founderHash)).toBe(true);

      // Verify founder holds all 18 core permissions + audit.read_all.
      const grantRows = await pool.query<{ permission: string }>(
        `SELECT permission FROM opc.grant_record
         WHERE company_id = $1 AND principal_id = $2 AND revoked_at IS NULL`,
        [targetCompanyId, seeded.founderPrincipalId],
      );
      const founderPermissions = new Set(grantRows.rows.map((r) => r.permission));
      for (const spec of Object.values(COMMAND_POLICY_REGISTRY)) {
        expect(founderPermissions.has(spec.permission), `Missing ${spec.permission}`).toBe(true);
      }
      expect(founderPermissions.has('audit.read_all')).toBe(true);

      // Verify initial outbox_event and command_receipt were recorded without exposing raw tokens.
      const outboxRows = await pool.query<{
        stream_sequence: string;
        event_type: string;
        payload_json: Record<string, unknown>;
      }>(
        'SELECT stream_sequence, event_type, payload_json FROM opc.outbox_event WHERE company_id = $1 ORDER BY stream_sequence ASC',
        [targetCompanyId],
      );
      expect(outboxRows.rows).toHaveLength(1);
      expect(outboxRows.rows[0]?.stream_sequence).toBe('1');
      expect(outboxRows.rows[0]?.event_type).toBe('company.bootstrapped');
      expect(JSON.stringify(outboxRows.rows[0]?.payload_json)).not.toContain(seeded.founderToken!);
      expect(JSON.stringify(outboxRows.rows[0]?.payload_json)).not.toContain(seeded.t0WorkerToken!);

      // Revoking a token immediately invalidates resolveBearerToken; replay never re-exposes plaintext token.
      const bus = new CommandBus(pool);
      const tokenPrincipal = await createPrincipal(bus, {
        companyId: targetCompanyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'principal-with-token',
        kind: 'service',
        name: 'Tokened-Service',
        issueApiToken: true,
        tokenLabel: 'svc-cli',
      });
      expect(tokenPrincipal.result.apiToken).toBeTruthy();
      const rawSvcToken = tokenPrincipal.result.apiToken!;
      expect(await resolveBearerToken(pool, rawSvcToken)).toEqual({
        companyId: targetCompanyId,
        principalId: tokenPrincipal.result.principalId,
        kind: 'service',
      });
      const tokenPrincipalReplay = await createPrincipal(bus, {
        companyId: targetCompanyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'principal-with-token',
        kind: 'service',
        name: 'Tokened-Service',
        issueApiToken: true,
        tokenLabel: 'svc-cli',
      });
      expect(tokenPrincipalReplay.replayed).toBe(true);
      expect(tokenPrincipalReplay.result.apiToken).toBeNull();

      await pool.query(
        'UPDATE opc.api_token SET revoked_at = clock_timestamp() WHERE company_id = $1 AND principal_id = $2',
        [targetCompanyId, tokenPrincipal.result.principalId],
      );
      expect(await resolveBearerToken(pool, rawSvcToken)).toBeNull();

      // Exact same company + idempotencyKey + payload replays idempotently without re-exposing tokens.
      const replayed = await bootstrapCompany(pool, {
        companyId: targetCompanyId,
        companyName: 'Alpha Autonomous LLC',
        capMicroUsd: microUsd(25_000_000n),
        quotaPolicy,
        idempotencyKey: 'boot-alpha-1',
      });
      expect(replayed.replayed).toBe(true);
      expect(replayed.companyId).toBe(targetCompanyId);
      expect(replayed.founderPrincipalId).toBe(seeded.founderPrincipalId);
      expect(replayed.founderToken).toBeNull();
      expect(replayed.t0WorkerToken).toBeNull();

      // Re-seed existing company with different idempotencyKey fails with CONFLICT_CAS.
      await expectOpcErrorCode(
        bootstrapCompany(pool, {
          companyId: targetCompanyId,
          companyName: 'Alpha Autonomous LLC',
          capMicroUsd: microUsd(25_000_000n),
          quotaPolicy,
          idempotencyKey: 'boot-alpha-2',
        }),
        'CONFLICT_CAS',
      );

      // Re-seed existing company with same idempotencyKey but different payload fails with IDEMPOTENCY_CONFLICT.
      await expectOpcErrorCode(
        bootstrapCompany(pool, {
          companyId: targetCompanyId,
          companyName: 'Mutated Name LLC',
          capMicroUsd: microUsd(25_000_000n),
          quotaPolicy,
          idempotencyKey: 'boot-alpha-1',
        }),
        'IDEMPOTENCY_CONFLICT',
      );

      // Reject invalid negative/non-integer bootstrap inputs.
      await expectOpcErrorCode(
        bootstrapCompany(pool, {
          companyName: 'Bad Cap Corp',
          capMicroUsd: microUsd(-1n),
          quotaPolicy,
          idempotencyKey: 'boot-bad-cap',
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        bootstrapCompany(pool, {
          companyName: 'Bad Quota Corp',
          capMicroUsd: microUsd(1_000n),
          quotaPolicy: { ...quotaPolicy, maxWaitMs: 1.5 },
          idempotencyKey: 'boot-bad-quota',
        }),
        'VALIDATION_ERROR',
      );
    });
  });

  it('replays identical idempotent commands once and rejects payload drift with IDEMPOTENCY_CONFLICT', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Replay Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-replay',
      });
      const bus = new CommandBus(pool);

      let handlerRuns = 0;
      const runSampleCommand = (idempotencyKey: string, note: string) =>
        bus.execute({
          command: 'CreateTask',
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey,
          payload: { title: 'Test Replay', note },
          handler: async () => {
            handlerRuns += 1;
            return {
              result: { acceptedNote: note, runNo: handlerRuns },
              targetType: 'task',
              targetId: null,
              events: [
                {
                  eventType: 'test.task_note_recorded',
                  aggregateType: 'task',
                  payload: { note },
                },
              ],
            };
          },
        });

      const first = await runSampleCommand('cmd-key-1', 'alpha');
      expect(first.replayed).toBe(false);
      expect(first.result).toEqual({ acceptedNote: 'alpha', runNo: 1 });
      expect(handlerRuns).toBe(1);

      const second = await runSampleCommand('cmd-key-1', 'alpha');
      expect(second.replayed).toBe(true);
      expect(second.commandId).toBe(first.commandId);
      expect(second.result).toEqual({ acceptedNote: 'alpha', runNo: 1 });
      expect(handlerRuns).toBe(1);

      await expectOpcErrorCode(runSampleCommand('cmd-key-1', 'beta'), 'IDEMPOTENCY_CONFLICT');
      expect(handlerRuns).toBe(1);

      // Missing idempotencyKey on mutating command fails with VALIDATION_ERROR.
      await expectOpcErrorCode(
        bus.execute({
          command: 'CreateTask',
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          payload: { title: 'No Key' },
          handler: async () => ({ result: {} }),
        }),
        'VALIDATION_ERROR',
      );

      // Padded idempotencyKey is trimmed consistently across CommandBus and GetCommandResult.
      const paddedFirst = await runSampleCommand('  padded-key-1  ', 'trimmed');
      expect(paddedFirst.replayed).toBe(false);
      expect(handlerRuns).toBe(2);

      const paddedReplay = await runSampleCommand('padded-key-1', 'trimmed');
      expect(paddedReplay.replayed).toBe(true);
      expect(paddedReplay.commandId).toBe(paddedFirst.commandId);
      expect(handlerRuns).toBe(2);

      const receiptFromPadded = await getCommandResult(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        operation: 'CreateTask',
        idempotencyKey: '  padded-key-1  ',
      });
      expect(receiptFromPadded.result.receiptId).toBe(paddedFirst.commandId);
      expect(receiptFromPadded.result.idempotencyKey).toBe('padded-key-1');

      const receiptFromTrimmed = await getCommandResult(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        operation: 'CreateTask',
        idempotencyKey: 'padded-key-1',
      });
      expect(receiptFromTrimmed.result.receiptId).toBe(paddedFirst.commandId);

      // Revoking an actor's grant (or deactivating the actor) after commit blocks replaying the same idempotencyKey.
      const scopedOperator = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'create-scoped-op',
        kind: 'human',
        name: 'Scoped-Operator',
        permissions: ['task.create'],
      });
      const operatorId = scopedOperator.result.principalId;

      let operatorHandlerRuns = 0;
      const runOperatorCommand = () =>
        bus.execute({
          command: 'CreateTask',
          companyId: seeded.companyId,
          actorPrincipalId: operatorId,
          idempotencyKey: 'op-revoke-replay-key',
          payload: { title: 'Operator Task' },
          handler: async () => {
            operatorHandlerRuns += 1;
            return { result: { ok: true } };
          },
        });

      const opFirst = await runOperatorCommand();
      expect(opFirst.replayed).toBe(false);
      expect(operatorHandlerRuns).toBe(1);

      await pool.query(
        `UPDATE opc.grant_record SET revoked_at = clock_timestamp()
         WHERE company_id = $1 AND principal_id = $2 AND permission = 'task.create'`,
        [seeded.companyId, operatorId],
      );
      await expectOpcErrorCode(runOperatorCommand(), 'FORBIDDEN');
      expect(operatorHandlerRuns).toBe(1);

      await grantPermission(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        targetPrincipalId: operatorId,
        permission: 'task.create',
        idempotencyKey: 'regrant-op-task-create',
      });
      await pool.query(
        'UPDATE opc.principal SET active = false WHERE company_id = $1 AND id = $2',
        [seeded.companyId, operatorId],
      );
      await expectOpcErrorCode(runOperatorCommand(), 'NOT_FOUND_OR_FORBIDDEN');
      expect(operatorHandlerRuns).toBe(1);
    });
  });

  it('enforces maxAgents headcount under company_guard lock across concurrent connections, counts dormant agents, and supports overLimit lowering', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Headcount Race Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-headcount',
      });
      const bus = new CommandBus(pool);

      // Create 3 ACTIVE agents + 1 SUSPENDED (dormant) agent = 4 non-retired agents.
      for (let i = 1; i <= 3; i++) {
        await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: `agent-active-${i}`,
          kind: 'agent',
          name: `Agent-${i}`,
          agentLifecycle: 'ACTIVE',
        });
      }
      await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'agent-dormant-4',
        kind: 'agent',
        name: 'Agent-Dormant',
        agentLifecycle: 'SUSPENDED',
      });

      // Human, service, and RETIRED agents must NOT consume agent headcount slots.
      await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'extra-human',
        kind: 'human',
        name: 'Operator-Human',
      });
      await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'extra-service',
        kind: 'service',
        name: 'Verifier-Service',
      });
      await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'retired-agent',
        kind: 'agent',
        name: 'Retired-Agent',
        agentLifecycle: 'RETIRED',
      });

      // Dual-connection concurrency race for the 5th (last) slot!
      const poolOpts = pool.options;
      const poolA = createPgPool(
        poolOpts.connectionString ??
          `postgresql://${poolOpts.user ?? 'opc'}:${String(poolOpts.password ?? 'opc_dev_only')}@${poolOpts.host ?? '127.0.0.1'}:${String(poolOpts.port ?? 54329)}/${poolOpts.database ?? 'postgres'}`,
      );
      const poolB = createPgPool(
        poolOpts.connectionString ??
          `postgresql://${poolOpts.user ?? 'opc'}:${String(poolOpts.password ?? 'opc_dev_only')}@${poolOpts.host ?? '127.0.0.1'}:${String(poolOpts.port ?? 54329)}/${poolOpts.database ?? 'postgres'}`,
      );
      try {
        const busA = new CommandBus(poolA);
        const busB = new CommandBus(poolB);

        const outcomes = await Promise.allSettled([
          createPrincipal(busA, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'race-slot-5-a',
            kind: 'agent',
            name: 'Racer-A',
            agentLifecycle: 'ACTIVE',
          }),
          createPrincipal(busB, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'race-slot-5-b',
            kind: 'agent',
            name: 'Racer-B',
            agentLifecycle: 'ACTIVE',
          }),
        ]);

        const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
        const rejected = outcomes.filter((o) => o.status === 'rejected');
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        const rejectionReason = (rejected[0] as PromiseRejectedResult).reason;
        expect(rejectionReason).toBeInstanceOf(OpcError);
        expect((rejectionReason as OpcError).code).toBe('QUOTA_EXCEEDED');
      } finally {
        await poolA.end();
        await poolB.end();
      }

      // Count in DB must be exactly 5 non-retired agents.
      const countRes = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM opc.principal
         WHERE company_id = $1 AND kind = 'agent' AND agent_lifecycle <> 'RETIRED'`,
        [seeded.companyId],
      );
      expect(countRes.rows[0]?.cnt).toBe('5');

      // Lowering maxAgents below current headcount succeeds with overLimit: true and preserves existing agents.
      const lowered = await setQuotaPolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lower-quota-1',
        expectedVersion: 1,
        maxAgents: 2,
        maxRequests: 3,
        maxQueued: 10,
        maxWaitMs: 5_000,
      });
      expect(lowered.result.overLimit).toBe(true);
      expect(lowered.result.headcountOverLimit).toBe(true);
      expect(lowered.result.currentNonRetiredAgents).toBe(5);
      expect(lowered.result.version).toBe(2);

      // Stale CAS version rejected.
      await expectOpcErrorCode(
        setQuotaPolicy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'lower-quota-stale',
          expectedVersion: 1,
          maxAgents: 10,
          maxRequests: 3,
          maxQueued: 10,
          maxWaitMs: 5_000,
        }),
        'CONFLICT_CAS',
      );

      // Existing 5 agents untouched; new creation still blocked with QUOTA_EXCEEDED.
      const postLowerCount = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM opc.principal
         WHERE company_id = $1 AND kind = 'agent' AND agent_lifecycle <> 'RETIRED'`,
        [seeded.companyId],
      );
      expect(postLowerCount.rows[0]?.cnt).toBe('5');

      await expectOpcErrorCode(
        createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'over-limit-create',
          kind: 'agent',
          name: 'Blocked-Over-Limit',
        }),
        'QUOTA_EXCEEDED',
      );
    });
  });

  it('enforces StopCompany & RearmCompany epochs, reports in-flight inventory, blocks mutations, and never revives old leases', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Stop Rearm Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-stop-rearm',
      });
      const bus = new CommandBus(pool);

      const agentRes = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'worker-agent-1',
        kind: 'agent',
        name: 'Worker-Agent',
        agentLifecycle: 'ACTIVE',
      });
      const agentId = agentRes.result.principalId;

      // Seed active lease (epoch 1, stop_epoch 0, recovery_epoch 0) and in-flight dispatch attempts.
      const taskId = randomUUID();
      const stepId = randomUUID();
      const runId = randomUUID();
      const leaseId = randomUUID();
      const intentId1 = randomUUID();
      const intentId2 = randomUUID();
      const intentId3 = randomUUID();
      const attemptHandoffId = randomUUID();
      const attemptUnknownId = randomUUID();
      const attemptNotSentId = randomUUID();
      const paramsHash = createHash('sha256').update('{}', 'utf8').digest('hex');

      await pool.query(
        `INSERT INTO opc.task (company_id, id, org_id, created_by_principal_id, title, status)
         VALUES ($1, $2, $3, $4, 'In-Flight Task', 'ACTIVE')`,
        [seeded.companyId, taskId, seeded.rootOrgId, seeded.founderPrincipalId],
      );
      await pool.query(
        `INSERT INTO opc.step (company_id, id, task_id, step_key, title, status, epoch, assigned_principal_id)
         VALUES ($1, $2, $3, 's1', 'Step 1', 'RUNNING', 1, $4)`,
        [seeded.companyId, stepId, taskId, agentId],
      );
      await pool.query(
        `INSERT INTO opc.run (company_id, id, task_id, step_id, worker_principal_id, status)
         VALUES ($1, $2, $3, $4, $5, 'RUNNING')`,
        [seeded.companyId, runId, taskId, stepId, agentId],
      );
      await pool.query(
        `INSERT INTO opc.lease (
           company_id, id, task_id, step_id, run_id, worker_principal_id,
           epoch, stop_epoch, recovery_epoch, active, expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 1, 0, 0, true, clock_timestamp() + interval '5 minutes')`,
        [seeded.companyId, leaseId, taskId, stepId, runId, agentId],
      );
      await pool.query(
        `INSERT INTO opc.action_intent (
           company_id, id, task_id, step_id, run_id, requester_principal_id,
           capability_ref, business_key, params_hash, status
         ) VALUES
           ($1, $2, $5, $6, $7, $8, 'webhook.send', 'k-handoff', $9, 'DISPATCH_INTENT'),
           ($1, $3, $5, $6, $7, $8, 'webhook.send', 'k-unknown', $9, 'UNKNOWN'),
           ($1, $4, $5, $6, $7, $8, 'webhook.send', 'k-notsent', $9, 'FAILED')`,
        [seeded.companyId, intentId1, intentId2, intentId3, taskId, stepId, runId, agentId, paramsHash],
      );
      await pool.query(
        `INSERT INTO opc.dispatch_attempt (
           company_id, id, action_intent_id, task_id, step_id, run_id, lease_id,
           producer_principal_id, attempt_no, status, stop_epoch
         ) VALUES
           ($1, $2, $5, $8, $9, $10, $11, $12, 1, 'HANDOFF_MARKED', 0),
           ($1, $3, $6, $8, $9, $10, $11, $12, 1, 'UNKNOWN', 0),
           ($1, $4, $7, $8, $9, $10, $11, $12, 1, 'NOT_SENT', 0)`,
        [
          seeded.companyId,
          attemptHandoffId,
          attemptUnknownId,
          attemptNotSentId,
          intentId1,
          intentId2,
          intentId3,
          taskId,
          stepId,
          runId,
          leaseId,
          agentId,
        ],
      );

      const stopped = await stopCompany(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'stop-1',
        reason: 'emergency halt',
      });
      expect(stopped.result.stopped).toBe(true);
      expect(stopped.result.stopEpoch).toBe(1);
      expect(stopped.result.recoveryEpoch).toBe(0);
      expect(stopped.result.activeLeases.map((l) => l.leaseId)).toEqual([leaseId]);
      expect(stopped.result.inFlightDispatchAttempts.map((a) => a.dispatchAttemptId).sort()).toEqual(
        [attemptHandoffId, attemptUnknownId].sort(),
      );

      // Mutating commands blocked with COMPANY_STOPPED.
      await expectOpcErrorCode(
        createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'blocked-during-stop',
          kind: 'agent',
          name: 'Blocked-Agent',
        }),
        'COMPANY_STOPPED',
      );
      await expectOpcErrorCode(
        setQuotaPolicy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'blocked-quota-during-stop',
          expectedVersion: 1,
          maxAgents: 10,
          maxRequests: 5,
          maxQueued: 20,
          maxWaitMs: 5_000,
        }),
        'COMPANY_STOPPED',
      );

      // QueryAuthorizedView and SettleUsage remain permitted while company is stopped.
      const receiptWhileStopped = await getCommandResult(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        operation: 'StopCompany',
        idempotencyKey: 'stop-1',
      });
      expect(receiptWhileStopped.result.status).toBe('SUCCEEDED');

      const settleWhileStopped = await bus.execute({
        command: 'SettleUsage',
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'settle-during-stop',
        payload: { billLine: 'post-stop-bill-1' },
        handler: async () => ({ result: { settled: true } }),
      });
      expect(settleWhileStopped.result).toEqual({ settled: true });

      // Rearm with stale expectedStopEpoch -> CONFLICT_CAS.
      await expectOpcErrorCode(
        rearmCompany(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'rearm-stale',
          expectedStopEpoch: 0,
          approvalRef: 'founder-ok',
        }),
        'CONFLICT_CAS',
      );

      // Rearm with empty approvalRef -> VALIDATION_ERROR.
      await expectOpcErrorCode(
        rearmCompany(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'rearm-empty-ref',
          expectedStopEpoch: 1,
          approvalRef: '   ',
        }),
        'VALIDATION_ERROR',
      );

      // Valid rearm increments BOTH stop_epoch (1 -> 2) and recovery_epoch (0 -> 1).
      const rearmed = await rearmCompany(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rearm-1',
        expectedStopEpoch: 1,
        approvalRef: 'founder-approval-ref-001',
      });
      expect(rearmed.result.stopped).toBe(false);
      expect(rearmed.result.stopEpoch).toBe(2);
      expect(rearmed.result.recoveryEpoch).toBe(1);

      // Old lease MUST NOT have its stop_epoch or recovery_epoch updated (never revived).
      const leaseCheck = await pool.query<{ stop_epoch: string; recovery_epoch: string }>(
        'SELECT stop_epoch, recovery_epoch FROM opc.lease WHERE id = $1',
        [leaseId],
      );
      expect(leaseCheck.rows[0]).toEqual({ stop_epoch: '0', recovery_epoch: '0' });

      // Rearm when already armed -> INVALID_STATE_TRANSITION.
      await expectOpcErrorCode(
        rearmCompany(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'rearm-again-when-running',
          expectedStopEpoch: 2,
          approvalRef: 'founder-approval-ref-002',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Mutations work again after rearm.
      const postRearmAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'post-rearm-agent',
        kind: 'agent',
        name: 'Post-Rearm-Worker',
      });
      expect(postRearmAgent.replayed).toBe(false);
    });
  });

  it('enforces opaque NOT_FOUND_OR_FORBIDDEN on GetCommandResult and generation/monotonic ack on Event Subscriptions', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Tenant A',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Tenant B',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-b',
      });
      const bus = new CommandBus(pool);

      // Create an unprivileged human operator (has view.query, lacks audit.read_all) and an auditor (has both).
      const operatorRes = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'create-op-a',
        kind: 'human',
        name: 'Operator-A',
        permissions: ['view.query', 'company.quota.set'],
      });
      const operatorId = operatorRes.result.principalId;

      const auditorRes = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'create-auditor-a',
        kind: 'human',
        name: 'Auditor-A',
        permissions: ['view.query', 'audit.read_all'],
      });
      const auditorId = auditorRes.result.principalId;

      // Operator executes SetQuotaPolicy; Founder executes another SetQuotaPolicy.
      await setQuotaPolicy(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: operatorId,
        idempotencyKey: 'op-quota-1',
        expectedVersion: 1,
        maxAgents: 6,
        maxRequests: 3,
        maxQueued: 10,
        maxWaitMs: 5_000,
      });

      // Operator can read its own receipt.
      const ownView = await getCommandResult(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: operatorId,
        operation: 'SetQuotaPolicy',
        idempotencyKey: 'op-quota-1',
      });
      expect(ownView.result.principalId).toBe(operatorId);

      // T0 worker (lacks audit.read_all) cannot inspect Operator's receipt -> NOT_FOUND_OR_FORBIDDEN.
      await expectOpcErrorCode(
        getCommandResult(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.t0WorkerPrincipalId,
          targetPrincipalId: operatorId,
          operation: 'SetQuotaPolicy',
          idempotencyKey: 'op-quota-1',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Operator cannot inspect Founder's BootstrapCompany receipt (whether exists or not) -> NOT_FOUND_OR_FORBIDDEN.
      await expectOpcErrorCode(
        getCommandResult(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: operatorId,
          targetPrincipalId: companyA.founderPrincipalId,
          operation: 'BootstrapCompany',
          idempotencyKey: 'boot-a',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        getCommandResult(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: operatorId,
          targetPrincipalId: companyA.founderPrincipalId,
          operation: 'BootstrapCompany',
          idempotencyKey: 'does-not-exist',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Auditor WITH audit.read_all CAN inspect Operator's receipt.
      const auditedView = await getCommandResult(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: auditorId,
        targetPrincipalId: operatorId,
        operation: 'SetQuotaPolicy',
        idempotencyKey: 'op-quota-1',
      });
      expect(auditedView.result.principalId).toBe(operatorId);

      // Cross-tenant query (Founder B querying Company A, or Founder A querying Founder B's receipt) -> NOT_FOUND_OR_FORBIDDEN.
      await expectOpcErrorCode(
        getCommandResult(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          targetPrincipalId: operatorId,
          operation: 'SetQuotaPolicy',
          idempotencyKey: 'op-quota-1',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        getCommandResult(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          targetPrincipalId: companyB.founderPrincipalId,
          operation: 'BootstrapCompany',
          idempotencyKey: 'boot-b',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Revoking view.query denies subsequent QueryAuthorizedView with FORBIDDEN.
      await pool.query(
        `UPDATE opc.grant_record SET revoked_at = clock_timestamp()
         WHERE company_id = $1 AND principal_id = $2 AND permission = 'view.query'`,
        [companyA.companyId, operatorId],
      );
      await expectOpcErrorCode(
        getCommandResult(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: operatorId,
          operation: 'SetQuotaPolicy',
          idempotencyKey: 'op-quota-1',
        }),
        'FORBIDDEN',
      );
      // Re-grant view.query for subscription tests below.
      await grantPermission(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        targetPrincipalId: operatorId,
        permission: 'view.query',
        idempotencyKey: 'regrant-view-op',
      });

      // Configure event subscription (gen 1) and read outbox events.
      const sub1 = await configureEventSubscription(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        purpose: 'console-stream',
      });
      expect(sub1.result.generation).toBe(1);
      expect(sub1.result.ackedSeq).toBe('0');

      const read1 = await readEvents(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        subscriptionId: sub1.result.subscriptionId,
        generation: 1,
      });
      expect(read1.result.events.length).toBeGreaterThanOrEqual(4);
      const latestSeq = BigInt(read1.result.latestVisibleSeq);
      expect(latestSeq).toBeGreaterThanOrEqual(4n);

      // Cannot ack past latestVisibleSeq.
      await expectOpcErrorCode(
        ackEvents(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          subscriptionId: sub1.result.subscriptionId,
          generation: 1,
          ackedSeq: latestSeq + 1n,
        }),
        'VALIDATION_ERROR',
      );

      // Advance ack cursor monotonically.
      const ackMid = await ackEvents(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        subscriptionId: sub1.result.subscriptionId,
        generation: 1,
        ackedSeq: 2n,
      });
      expect(ackMid.result.ackedSeq).toBe('2');
      expect(ackMid.result.version).toBe(2);

      // Cannot regress ack cursor backwards (2 -> 1).
      await expectOpcErrorCode(
        ackEvents(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          subscriptionId: sub1.result.subscriptionId,
          generation: 1,
          ackedSeq: 1n,
        }),
        'VALIDATION_ERROR',
      );

      // Reading again starts strictly after ackedSeq = 2.
      const readAfterAck = await readEvents(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        subscriptionId: sub1.result.subscriptionId,
        generation: 1,
      });
      expect(readAfterAck.result.events.every((e) => BigInt(e.streamSequence) > 2n)).toBe(true);

      // Another principal or tenant cannot read/ack Founder A's subscription -> NOT_FOUND_OR_FORBIDDEN.
      await expectOpcErrorCode(
        readEvents(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: operatorId,
          subscriptionId: sub1.result.subscriptionId,
          generation: 1,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        ackEvents(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          subscriptionId: sub1.result.subscriptionId,
          generation: 1,
          ackedSeq: 2n,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Rotate subscription -> generation 2; old subscription & stale generation 1 fail with CONFLICT_CAS.
      const sub2 = await configureEventSubscription(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        purpose: 'console-stream',
        rotateGeneration: true,
        expectedVersion: 2,
      });
      expect(sub2.result.generation).toBe(2);
      expect(sub2.result.baseOutboxSeq).toBe('2');
      expect(sub2.result.ackedSeq).toBe('2');

      await expectOpcErrorCode(
        readEvents(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          subscriptionId: sub1.result.subscriptionId,
          generation: 1,
        }),
        'CONFLICT_CAS',
      );
      await expectOpcErrorCode(
        ackEvents(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          subscriptionId: sub2.result.subscriptionId,
          generation: 1,
          ackedSeq: 3n,
        }),
        'CONFLICT_CAS',
      );

      // Cannot read before rotated subscription's baseOutboxSeq (2).
      await expectOpcErrorCode(
        readEvents(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          subscriptionId: sub2.result.subscriptionId,
          generation: 2,
          afterSeq: 1n,
        }),
        'VALIDATION_ERROR',
      );

      // Generation 2 succeeds cleanly.
      const ackGen2 = await ackEvents(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        subscriptionId: sub2.result.subscriptionId,
        generation: 2,
        ackedSeq: latestSeq,
      });
      expect(ackGen2.result.ackedSeq).toBe(latestSeq.toString());
    });
  });
});
