import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  acquireComputeLease,
  createDockerComputeTerminationVerifier,
  listComputeLeases,
  listComputeNodes,
  listComputePools,
  markComputeLeaseUnknown,
  recordComputeHeartbeat,
  recordComputeTerminationEvidence,
  registerComputeNode,
  registerComputePool,
  releaseComputeLease,
  updateComputePoolObservation,
} from '../../packages/evolution/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  createPrincipal,
  createTask,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  OpcError,
  computePoolId,
  microUsd,
  stepId,
  type CompanyId,
} from '../../packages/shared/src/index.js';

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const execFileAsync = promisify(execFile);

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 10,
  maxRequests: 10,
  maxQueued: 20,
  maxWaitMs: 5_000,
};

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
  expect(caught, `Expected OpcError(${expectedCode}), got ${String(caught)}`).toBeInstanceOf(
    OpcError,
  );
  const opcError = caught as OpcError;
  expect(opcError.code).toBe(expectedCode);
  return opcError;
}

async function countDeniedAudits(pool: TestPool, companyIdValue: CompanyId): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.audit_log
     WHERE company_id = $1 AND decision = 'DENY'`,
    [companyIdValue],
  );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

describe('M6 Task 4: Heterogeneous Compute Pools, Node Fencing, Atomic GPU Leases & BigInt Amortization', () => {
  it('enforces PublishCapability host telemetry trust, CAS, capacity lower-bound guard, clock rollback, and LIFE-06-04 DEGRADED freeze without truncating reserved holds', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Compute Pool Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-cp-1',
      });
      const otherCompany = await bootstrapCompany(pool, {
        companyName: 'Other Compute Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-cp-other',
      });
      const bus = new CommandBus(pool);

      const agent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-cp-agent',
        kind: 'agent',
        name: 'Rogue GPU Agent',
        permissions: ['capability.publish', 'org.request.route', 'view.query'],
      });
      const hostTelemetryService = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-cp-service',
        kind: 'service',
        name: 'Host GPU Telemetry Daemon',
        permissions: ['capability.publish', 'org.request.route', 'view.query'],
      });

      // Agents are strictly barred from PublishCapability pool registration & host telemetry updates
      await expectOpcErrorCode(
        registerComputePool(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'pool-agent-denied',
          poolKey: 'gpu-local-0',
          placement: 'LOCAL_GPU',
          region: 'local-dc-1',
          dataResidencyPolicy: 'LOCAL_ONLY',
          isolationLevel: 'VM_SANDBOX',
          vramCapacityMb: 24_576,
          slotCapacity: 4,
          emergencyReserveSlots: 1,
          maxTempCelsius: 85,
          maxObservationAgeSec: 60,
          hwAmortizationMicroUsdPerHour: microUsd(1_200_000n),
          energyMicroUsdPerHour: microUsd(180_000n),
        }),
        'FORBIDDEN',
      );

      // Invalid emergencyReserveSlots > slotCapacity or maxTempCelsius out of 1..150 -> VALIDATION_ERROR
      await expectOpcErrorCode(
        registerComputePool(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'pool-bad-reserve',
          poolKey: 'gpu-bad',
          placement: 'LOCAL_GPU',
          region: 'local-dc-1',
          dataResidencyPolicy: 'LOCAL_ONLY',
          isolationLevel: 'VM_SANDBOX',
          vramCapacityMb: 24_576,
          slotCapacity: 2,
          emergencyReserveSlots: 3,
          maxTempCelsius: 85,
          maxObservationAgeSec: 60,
          hwAmortizationMicroUsdPerHour: microUsd(1_000_000n),
          energyMicroUsdPerHour: microUsd(100_000n),
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        registerComputePool(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'pool-bad-temp',
          poolKey: 'gpu-bad-temp',
          placement: 'LOCAL_GPU',
          region: 'local-dc-1',
          dataResidencyPolicy: 'LOCAL_ONLY',
          isolationLevel: 'VM_SANDBOX',
          vramCapacityMb: 24_576,
          slotCapacity: 4,
          emergencyReserveSlots: 1,
          maxTempCelsius: 151,
          maxObservationAgeSec: 60,
          hwAmortizationMicroUsdPerHour: microUsd(1_000_000n),
          energyMicroUsdPerHour: microUsd(100_000n),
        }),
        'VALIDATION_ERROR',
      );

      // expectedVersion on non-existent pool -> CONFLICT_CAS
      await expectOpcErrorCode(
        registerComputePool(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'pool-nonexistent-cas',
          poolKey: 'gpu-missing',
          placement: 'LOCAL_GPU',
          region: 'local-dc-1',
          dataResidencyPolicy: 'LOCAL_ONLY',
          isolationLevel: 'VM_SANDBOX',
          vramCapacityMb: 24_576,
          slotCapacity: 4,
          emergencyReserveSlots: 1,
          maxTempCelsius: 85,
          maxObservationAgeSec: 60,
          hwAmortizationMicroUsdPerHour: microUsd(1_000_000n),
          energyMicroUsdPerHour: microUsd(100_000n),
          expectedVersion: 1,
        }),
        'CONFLICT_CAS',
      );

      // Register primary LOCAL_GPU pool + test idempotent replay BigInt revival
      const poolReg = await registerComputePool(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'pool-reg-1',
        poolKey: 'gpu-local-0',
        placement: 'LOCAL_GPU',
        region: 'local-dc-1',
        dataResidencyPolicy: 'LOCAL_ONLY',
        isolationLevel: 'VM_SANDBOX',
        vramCapacityMb: 24_576,
        slotCapacity: 4,
        emergencyReserveSlots: 1,
        maxTempCelsius: 85,
        maxObservationAgeSec: 60,
        hwAmortizationMicroUsdPerHour: microUsd(1_800_000n),
        energyMicroUsdPerHour: microUsd(360_000n),
      });
      expect(poolReg.replayed).toBe(false);
      expect(poolReg.result.status).toBe('ONLINE');
      expect(poolReg.result.version).toBe(1);
      expect(poolReg.result.vramReservedMb).toBe(0);
      expect(poolReg.result.slotsReserved).toBe(0);
      expect(poolReg.result.observedAtIso).toBeNull();
      expect(poolReg.result.hwAmortizationMicroUsdPerHour).toBe(microUsd(1_800_000n));
      expect(poolReg.result.energyMicroUsdPerHour).toBe(microUsd(360_000n));

      const poolRegReplay = await registerComputePool(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'pool-reg-1',
        poolKey: 'gpu-local-0',
        placement: 'LOCAL_GPU',
        region: 'local-dc-1',
        dataResidencyPolicy: 'LOCAL_ONLY',
        isolationLevel: 'VM_SANDBOX',
        vramCapacityMb: 24_576,
        slotCapacity: 4,
        emergencyReserveSlots: 1,
        maxTempCelsius: 85,
        maxObservationAgeSec: 60,
        hwAmortizationMicroUsdPerHour: microUsd(1_800_000n),
        energyMicroUsdPerHour: microUsd(360_000n),
      });
      expect(poolRegReplay.replayed).toBe(true);
      expect(typeof poolRegReplay.result.hwAmortizationMicroUsdPerHour).toBe('bigint');
      expect(poolRegReplay.result.hwAmortizationMicroUsdPerHour).toBe(microUsd(1_800_000n));
      expect(poolRegReplay.result.energyMicroUsdPerHour).toBe(microUsd(360_000n));

      // Agent also barred from updateComputePoolObservation
      await expectOpcErrorCode(
        updateComputePoolObservation(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'obs-agent-denied',
          poolId: poolReg.result.poolId,
          expectedVersion: 1,
          observedVramMb: 24_576,
          observedSlots: 4,
          observedTempCelsius: 60,
          capacityEvidenceRef: 'agent-fake-smi://0',
        }),
        'FORBIDDEN',
      );

      // Trusted host telemetry update succeeds & CAS mismatch is rejected
      await expectOpcErrorCode(
        updateComputePoolObservation(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: hostTelemetryService.result.principalId,
          idempotencyKey: 'obs-bad-cas',
          poolId: poolReg.result.poolId,
          expectedVersion: 99,
          observedVramMb: 24_576,
          observedSlots: 4,
          observedTempCelsius: 62,
          capacityEvidenceRef: 'nvidia-smi://gpu0/t1',
        }),
        'CONFLICT_CAS',
      );

      // Future clock skew (> tx.nowMs + 5000ms) rejected
      await expectOpcErrorCode(
        updateComputePoolObservation(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: hostTelemetryService.result.principalId,
          idempotencyKey: 'obs-future-skew',
          poolId: poolReg.result.poolId,
          expectedVersion: 1,
          observedVramMb: 24_576,
          observedSlots: 4,
          observedTempCelsius: 62,
          capacityEvidenceRef: 'nvidia-smi://gpu0/skew',
          observedAtIso: new Date(Date.now() + 60_000).toISOString(),
        }),
        'VALIDATION_ERROR',
      );

      const obs1 = await updateComputePoolObservation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: hostTelemetryService.result.principalId,
        idempotencyKey: 'obs-1',
        poolId: poolReg.result.poolId,
        expectedVersion: 1,
        observedVramMb: 24_576,
        observedSlots: 4,
        observedTempCelsius: 62,
        capacityEvidenceRef: 'nvidia-smi://gpu0/t1',
      });
      expect(obs1.result.version).toBe(2);
      expect(obs1.result.status).toBe('ONLINE');
      expect(obs1.result.observedVramMb).toBe(24_576);
      expect(obs1.result.observedSlots).toBe(4);
      expect(obs1.result.observedTempCelsius).toBe(62);
      expect(obs1.result.observedAtIso).not.toBeNull();

      // Clock rollback (observedAt < existing.observed_at) rejected with CONFLICT_CAS
      const rolledBackIso = new Date(Date.parse(obs1.result.observedAtIso!) - 10_000).toISOString();
      await expectOpcErrorCode(
        updateComputePoolObservation(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: hostTelemetryService.result.principalId,
          idempotencyKey: 'obs-rollback',
          poolId: poolReg.result.poolId,
          expectedVersion: 2,
          observedVramMb: 24_576,
          observedSlots: 4,
          observedTempCelsius: 63,
          capacityEvidenceRef: 'nvidia-smi://gpu0/rollback',
          observedAtIso: rolledBackIso,
        }),
        'CONFLICT_CAS',
      );

      // Acquire a lease reserving 12288 MB VRAM and 2 slots
      const lease1 = await acquireComputeLease(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'lease-cp-1',
        poolId: poolReg.result.poolId,
        holderPrincipalId: agent.result.principalId,
        requiredVramMb: 12_288,
        requiredSlots: 2,
        isEmergency: false,
        requiredResidency: 'LOCAL_ONLY',
        allowRemoteFallback: false,
      });
      expect(lease1.result.admittedPool.vramReservedMb).toBe(12_288);
      expect(lease1.result.admittedPool.slotsReserved).toBe(2);
      expect(lease1.result.admittedPool.version).toBe(3);

      // Cannot lower vramCapacityMb below vram_reserved_mb (12288) or slotCapacity below slots_reserved (2)
      await expectOpcErrorCode(
        registerComputePool(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'pool-lower-vram',
          poolKey: 'gpu-local-0',
          placement: 'LOCAL_GPU',
          region: 'local-dc-1',
          dataResidencyPolicy: 'LOCAL_ONLY',
          isolationLevel: 'VM_SANDBOX',
          vramCapacityMb: 8_192,
          slotCapacity: 4,
          emergencyReserveSlots: 1,
          maxTempCelsius: 85,
          maxObservationAgeSec: 60,
          hwAmortizationMicroUsdPerHour: microUsd(1_800_000n),
          energyMicroUsdPerHour: microUsd(360_000n),
          expectedVersion: 3,
        }),
        'CONFLICT_CAS',
      );
      await expectOpcErrorCode(
        registerComputePool(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'pool-lower-slots',
          poolKey: 'gpu-local-0',
          placement: 'LOCAL_GPU',
          region: 'local-dc-1',
          dataResidencyPolicy: 'LOCAL_ONLY',
          isolationLevel: 'VM_SANDBOX',
          vramCapacityMb: 24_576,
          slotCapacity: 1,
          emergencyReserveSlots: 0,
          maxTempCelsius: 85,
          maxObservationAgeSec: 60,
          hwAmortizationMicroUsdPerHour: microUsd(1_800_000n),
          energyMicroUsdPerHour: microUsd(360_000n),
          expectedVersion: 3,
        }),
        'CONFLICT_CAS',
      );

      // Valid CAS update preserves vram_reserved_mb, slots_reserved, and existing observations!
      const casPoolUpdate = await registerComputePool(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'pool-cas-update',
        poolKey: 'gpu-local-0',
        placement: 'LOCAL_GPU',
        region: 'local-dc-1',
        dataResidencyPolicy: 'LOCAL_ONLY',
        isolationLevel: 'VM_SANDBOX',
        vramCapacityMb: 32_768,
        slotCapacity: 6,
        emergencyReserveSlots: 1,
        maxTempCelsius: 85,
        maxObservationAgeSec: 60,
        hwAmortizationMicroUsdPerHour: microUsd(2_000_000n),
        energyMicroUsdPerHour: microUsd(400_000n),
        expectedVersion: 3,
      });
      expect(casPoolUpdate.result.version).toBe(4);
      expect(casPoolUpdate.result.vramCapacityMb).toBe(32_768);
      expect(casPoolUpdate.result.vramReservedMb).toBe(12_288);
      expect(casPoolUpdate.result.slotsReserved).toBe(2);
      expect(casPoolUpdate.result.observedVramMb).toBe(24_576);

      // LIFE-06-04: observedVramMb < vramReservedMb drops pool to DEGRADED WITHOUT truncating vram_reserved_mb / slots_reserved!
      const obsDrop = await updateComputePoolObservation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: hostTelemetryService.result.principalId,
        idempotencyKey: 'obs-vram-drop',
        poolId: poolReg.result.poolId,
        expectedVersion: 4,
        observedVramMb: 8_192, // < 12_288 reserved!
        observedSlots: 6,
        observedTempCelsius: 68,
        capacityEvidenceRef: 'nvidia-smi://gpu0/ecc-fault',
      });
      expect(obsDrop.result.status).toBe('DEGRADED');
      expect(obsDrop.result.vramReservedMb).toBe(12_288);
      expect(obsDrop.result.slotsReserved).toBe(2);
      expect(obsDrop.result.observedVramMb).toBe(8_192);
      expect(obsDrop.result.version).toBe(5);

      // Subsequent lease admission is frozen (QUOTA_EXCEEDED + DENY audit), holds remain intact
      const deniesBefore = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        acquireComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'lease-while-degraded',
          poolId: poolReg.result.poolId,
          holderPrincipalId: agent.result.principalId,
          requiredVramMb: 2_048,
          requiredSlots: 1,
          isEmergency: false,
          requiredResidency: 'LOCAL_ONLY',
          allowRemoteFallback: false,
        }),
        'QUOTA_EXCEEDED',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore + 1);

      // Cross-tenant observation update rejected with NOT_FOUND_OR_FORBIDDEN
      await expectOpcErrorCode(
        updateComputePoolObservation(bus, {
          companyId: otherCompany.companyId,
          actorPrincipalId: otherCompany.founderPrincipalId,
          idempotencyKey: 'obs-cross-tenant',
          poolId: poolReg.result.poolId,
          expectedVersion: 5,
          observedVramMb: 8_192,
          observedSlots: 6,
          observedTempCelsius: 60,
          capacityEvidenceRef: 'cross://tamper',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // ISOLATED pool preserves 'ISOLATED' status even when thermal overheat occurs
      const isoPool = await registerComputePool(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'pool-iso-1',
        poolKey: 'gpu-isolated-1',
        placement: 'LOCAL_GPU',
        region: 'local-dc-1',
        dataResidencyPolicy: 'LOCAL_ONLY',
        isolationLevel: 'VM_SANDBOX',
        vramCapacityMb: 16_384,
        slotCapacity: 2,
        emergencyReserveSlots: 0,
        maxTempCelsius: 80,
        maxObservationAgeSec: 60,
        hwAmortizationMicroUsdPerHour: microUsd(1_000_000n),
        energyMicroUsdPerHour: microUsd(100_000n),
        status: 'ISOLATED',
      });
      const isoOverheat = await updateComputePoolObservation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: hostTelemetryService.result.principalId,
        idempotencyKey: 'obs-iso-overheat',
        poolId: isoPool.result.poolId,
        expectedVersion: 1,
        observedVramMb: 16_384,
        observedSlots: 2,
        observedTempCelsius: 95,
        capacityEvidenceRef: 'nvidia-smi://gpu1/hot',
      });
      expect(isoOverheat.result.status).toBe('ISOLATED');

      // Thermal overheat on ONLINE pool transitions it to DEGRADED without truncating holds
      const hotPool = await registerComputePool(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'pool-hot-1',
        poolKey: 'gpu-hot-1',
        placement: 'LOCAL_GPU',
        region: 'local-dc-1',
        dataResidencyPolicy: 'LOCAL_ONLY',
        isolationLevel: 'VM_SANDBOX',
        vramCapacityMb: 16_384,
        slotCapacity: 2,
        emergencyReserveSlots: 0,
        maxTempCelsius: 80,
        maxObservationAgeSec: 60,
        hwAmortizationMicroUsdPerHour: microUsd(1_000_000n),
        energyMicroUsdPerHour: microUsd(100_000n),
      });
      const hotOverheat = await updateComputePoolObservation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: hostTelemetryService.result.principalId,
        idempotencyKey: 'obs-hot-overheat',
        poolId: hotPool.result.poolId,
        expectedVersion: 1,
        observedVramMb: 16_384,
        observedSlots: 2,
        observedTempCelsius: 88,
        capacityEvidenceRef: 'nvidia-smi://gpu2/overheat',
      });
      expect(hotOverheat.result.status).toBe('DEGRADED');
    });
  });

  it('enforces service-principal node registration, unique bootNonce, heartbeat fencing checks, and UNKNOWN_DISCONNECTED preservation on fenced nodes', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Compute Node Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-cn-1',
      });
      const otherCompany = await bootstrapCompany(pool, {
        companyName: 'Other Node Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-cn-other',
      });
      const bus = new CommandBus(pool);

      const agent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-cn-agent',
        kind: 'agent',
        name: 'Worker Impersonator Agent',
        permissions: ['org.request.route', 'view.query'],
      });
      const workerService = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-cn-svc-1',
        kind: 'service',
        name: 'GPU Node Worker 1',
        permissions: ['org.request.route', 'view.query'],
      });
      const otherService = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-cn-svc-2',
        kind: 'service',
        name: 'Unrelated Service',
        permissions: ['org.request.route', 'view.query'],
      });
      const inactiveService = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-cn-svc-inactive',
        kind: 'service',
        name: 'Inactive Worker Service',
        active: false,
        permissions: ['org.request.route'],
      });

      const localPool = await registerComputePool(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'cn-pool-1',
        poolKey: 'gpu-node-pool',
        placement: 'LOCAL_GPU',
        region: 'local-dc-1',
        dataResidencyPolicy: 'LOCAL_ONLY',
        isolationLevel: 'VM_SANDBOX',
        vramCapacityMb: 32_768,
        slotCapacity: 8,
        emergencyReserveSlots: 1,
        maxTempCelsius: 85,
        maxObservationAgeSec: 60,
        hwAmortizationMicroUsdPerHour: microUsd(1_000_000n),
        energyMicroUsdPerHour: microUsd(200_000n),
      });
      await updateComputePoolObservation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'cn-pool-obs-1',
        poolId: localPool.result.poolId,
        expectedVersion: 1,
        observedVramMb: 32_768,
        observedSlots: 8,
        observedTempCelsius: 60,
        capacityEvidenceRef: 'nvidia-smi://node-pool/init',
      });

      const deniesBefore = await countDeniedAudits(pool, seeded.companyId);

      // Rejects agent as servicePrincipalId (FORBIDDEN + DENY audit)
      await expectOpcErrorCode(
        registerComputeNode(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'cn-reg-agent-svc',
          poolId: localPool.result.poolId,
          servicePrincipalId: agent.result.principalId,
          deploymentVersion: 'v1.0.0',
          failureDomain: 'rack-a',
          bootNonce: 'nonce-bad-agent',
          activeSessionRef: 'sess-bad-1',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore + 1);

      // Rejects agent actor even when passing a real servicePrincipalId (FORBIDDEN + DENY audit)
      await expectOpcErrorCode(
        registerComputeNode(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'cn-reg-agent-actor',
          poolId: localPool.result.poolId,
          servicePrincipalId: workerService.result.principalId,
          deploymentVersion: 'v1.0.0',
          failureDomain: 'rack-a',
          bootNonce: 'nonce-bad-actor',
          activeSessionRef: 'sess-bad-2',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore + 2);

      // Rejects inactive servicePrincipalId (FORBIDDEN + DENY audit)
      await expectOpcErrorCode(
        registerComputeNode(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'cn-reg-inactive-svc',
          poolId: localPool.result.poolId,
          servicePrincipalId: inactiveService.result.principalId,
          deploymentVersion: 'v1.0.0',
          failureDomain: 'rack-a',
          bootNonce: 'nonce-bad-inactive',
          activeSessionRef: 'sess-bad-3',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore + 3);

      // Valid node registration by active service principal
      const node1 = await registerComputeNode(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: workerService.result.principalId,
        idempotencyKey: 'cn-reg-1',
        poolId: localPool.result.poolId,
        servicePrincipalId: workerService.result.principalId,
        deploymentVersion: 'v1.2.0',
        failureDomain: 'rack-a1',
        bootNonce: 'boot-nonce-001',
        activeSessionRef: 'sess-001',
      });
      expect(node1.result.status).toBe('ACTIVE');
      expect(node1.result.version).toBe(1);
      expect(node1.result.bootNonce).toBe('boot-nonce-001');

      // Duplicate bootNonce within same company rejected with CONFLICT_CAS
      await expectOpcErrorCode(
        registerComputeNode(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: workerService.result.principalId,
          idempotencyKey: 'cn-reg-dup-nonce',
          poolId: localPool.result.poolId,
          servicePrincipalId: workerService.result.principalId,
          deploymentVersion: 'v1.2.1',
          failureDomain: 'rack-a1',
          bootNonce: 'boot-nonce-001',
          activeSessionRef: 'sess-002',
        }),
        'CONFLICT_CAS',
      );

      // Unrelated agent or unrelated service cannot spoof heartbeat (FORBIDDEN + DENY audit)
      await expectOpcErrorCode(
        recordComputeHeartbeat(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'hb-agent-spoof',
          nodeId: node1.result.nodeId,
          bootNonce: 'boot-nonce-001',
          activeSessionRef: 'sess-hijack',
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        recordComputeHeartbeat(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: otherService.result.principalId,
          idempotencyKey: 'hb-other-svc-spoof',
          nodeId: node1.result.nodeId,
          bootNonce: 'boot-nonce-001',
          activeSessionRef: 'sess-hijack-2',
        }),
        'FORBIDDEN',
      );

      // boot_nonce mismatch -> FORBIDDEN + DENY audit
      const deniesBeforeMismatch = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        recordComputeHeartbeat(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: workerService.result.principalId,
          idempotencyKey: 'hb-wrong-nonce',
          nodeId: node1.result.nodeId,
          bootNonce: 'stale-boot-nonce',
          activeSessionRef: 'sess-001',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeMismatch + 1);

      // Valid heartbeat updates activeSessionRef & version
      const hbOk = await recordComputeHeartbeat(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: workerService.result.principalId,
        idempotencyKey: 'hb-ok-1',
        nodeId: node1.result.nodeId,
        bootNonce: 'boot-nonce-001',
        activeSessionRef: 'sess-001-renewed',
      });
      expect(hbOk.result.activeSessionRef).toBe('sess-001-renewed');
      expect(hbOk.result.version).toBe(2);

      // Acquire two active leases on node1
      const leaseA = await acquireComputeLease(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'cn-lease-a',
        poolId: localPool.result.poolId,
        nodeId: node1.result.nodeId,
        holderPrincipalId: agent.result.principalId,
        requiredVramMb: 8_192,
        requiredSlots: 2,
        isEmergency: false,
        requiredResidency: 'LOCAL_ONLY',
        allowRemoteFallback: false,
      });
      const leaseB = await acquireComputeLease(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'cn-lease-b',
        poolId: localPool.result.poolId,
        nodeId: node1.result.nodeId,
        holderPrincipalId: agent.result.principalId,
        requiredVramMb: 4_096,
        requiredSlots: 1,
        isEmergency: false,
        requiredResidency: 'LOCAL_ONLY',
        allowRemoteFallback: false,
      });
      expect(leaseB.result.admittedPool.vramReservedMb).toBe(12_288);
      expect(leaseB.result.admittedPool.slotsReserved).toBe(3);

      // Human fences node1 -> node becomes FENCED, active leases become UNKNOWN_DISCONNECTED,
      // AND pool physical holds (12288 MB, 3 slots) remain conservatively reserved!
      const fenced = await recordComputeHeartbeat(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'hb-fence-node1',
        nodeId: node1.result.nodeId,
        bootNonce: 'boot-nonce-001',
        activeSessionRef: 'sess-001-fenced',
        nextStatus: 'FENCED',
      });
      expect(fenced.result.status).toBe('FENCED');
      expect(fenced.result.version).toBe(3);

      const poolsAfterFence = await listComputePools(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
      });
      const poolAfterFence = poolsAfterFence.result.find(
        (p) => p.poolId === localPool.result.poolId,
      )!;
      expect(poolAfterFence.vramReservedMb).toBe(12_288);
      expect(poolAfterFence.slotsReserved).toBe(3);

      const leasesAfterFence = await listComputeLeases(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        poolId: localPool.result.poolId,
      });
      const updatedA = leasesAfterFence.result.find((l) => l.leaseId === leaseA.result.lease.leaseId)!;
      const updatedB = leasesAfterFence.result.find((l) => l.leaseId === leaseB.result.lease.leaseId)!;
      expect(updatedA.state).toBe('UNKNOWN_DISCONNECTED');
      expect(updatedA.leaseEpoch).toBe(2n);
      expect(updatedB.state).toBe('UNKNOWN_DISCONNECTED');
      expect(updatedB.leaseEpoch).toBe(2n);

      // FENCED node can NEVER resurrect to ACTIVE (FORBIDDEN + DENY audit)
      const deniesBeforeResurrect = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        recordComputeHeartbeat(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'hb-fenced-resurrect',
          nodeId: node1.result.nodeId,
          bootNonce: 'boot-nonce-001',
          activeSessionRef: 'sess-resurrect',
          nextStatus: 'ACTIVE',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeResurrect + 1);

      // Cannot acquire new lease on FENCED node
      await expectOpcErrorCode(
        acquireComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'cn-lease-on-fenced',
          poolId: localPool.result.poolId,
          nodeId: node1.result.nodeId,
          holderPrincipalId: agent.result.principalId,
          requiredVramMb: 1_024,
          requiredSlots: 1,
          isEmergency: false,
          requiredResidency: 'LOCAL_ONLY',
          allowRemoteFallback: false,
        }),
        'FORBIDDEN',
      );

      // Node belonging to a different pool in the same company rejected with VALIDATION_ERROR
      const secondPool = await registerComputePool(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'cn-pool-2',
        poolKey: 'gpu-node-pool-2',
        placement: 'LOCAL_GPU',
        region: 'local-dc-1',
        dataResidencyPolicy: 'LOCAL_ONLY',
        isolationLevel: 'VM_SANDBOX',
        vramCapacityMb: 16_384,
        slotCapacity: 4,
        emergencyReserveSlots: 0,
        maxTempCelsius: 85,
        maxObservationAgeSec: 60,
        hwAmortizationMicroUsdPerHour: microUsd(1_000_000n),
        energyMicroUsdPerHour: microUsd(200_000n),
      });
      await updateComputePoolObservation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'cn-pool-obs-2',
        poolId: secondPool.result.poolId,
        expectedVersion: 1,
        observedVramMb: 16_384,
        observedSlots: 4,
        observedTempCelsius: 58,
        capacityEvidenceRef: 'nvidia-smi://node-pool-2/init',
      });
      await expectOpcErrorCode(
        acquireComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'cn-lease-wrong-pool-node',
          poolId: secondPool.result.poolId,
          nodeId: node1.result.nodeId,
          holderPrincipalId: agent.result.principalId,
          requiredVramMb: 1_024,
          requiredSlots: 1,
          isEmergency: false,
          requiredResidency: 'LOCAL_ONLY',
          allowRemoteFallback: false,
        }),
        'VALIDATION_ERROR',
      );

      // listComputeNodes filters by poolId and status
      const fencedNodes = await listComputeNodes(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        poolId: localPool.result.poolId,
        status: 'FENCED',
      });
      expect(fencedNodes.result).toHaveLength(1);
      expect(fencedNodes.result[0]!.nodeId).toBe(node1.result.nodeId);

      // Cross-tenant node lookup blocked
      await expectOpcErrorCode(
        listComputeNodes(bus, {
          companyId: otherCompany.companyId,
          actorPrincipalId: otherCompany.founderPrincipalId,
          poolId: localPool.result.poolId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
    });
  });

  it('enforces atomic GPU/VRAM leases, emergencyReserveSlots protection, stale/unobserved freeze, residency-safe fallback (blocking LOCAL_ONLY exfil), disconnect retention, and BigInt amortization', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Residency Compute Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-rc-1',
      });
      const otherCompany = await bootstrapCompany(pool, {
        companyName: 'Other Residency Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-rc-other',
      });
      const bus = new CommandBus(pool);

      const agent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-rc-agent',
        kind: 'agent',
        name: 'Compute Consumer Agent',
        permissions: ['org.request.route', 'task.create', 'view.query'],
      });
      const hostSvc = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-rc-svc',
        kind: 'service',
        name: 'Host Compute Service',
        permissions: ['capability.publish', 'org.request.route', 'view.query'],
      });

      const createdTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rc-task-1',
        title: 'GPU Inference Task',
        steps: [{ stepKey: 'infer', title: 'Run GPU inference' }],
      });
      const tId = createdTask.result.taskId;
      const sId = createdTask.result.steps[0]!.stepId;

      const otherTask = await createTask(bus, {
        companyId: otherCompany.companyId,
        actorPrincipalId: otherCompany.founderPrincipalId,
        idempotencyKey: 'rc-other-task-1',
        title: 'Other Task',
        steps: [{ stepKey: 's1', title: 'Other step' }],
      });

      // 1. LOCAL_ONLY pool (24576 MB, 4 slots, 1 emergency reserve)
      const localOnlyPool = await registerComputePool(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rc-pool-local-only',
        poolKey: 'gpu-airgap',
        placement: 'LOCAL_GPU',
        region: 'local-dc',
        dataResidencyPolicy: 'LOCAL_ONLY',
        isolationLevel: 'DEDICATED_GPU',
        vramCapacityMb: 24_576,
        slotCapacity: 4,
        emergencyReserveSlots: 1,
        maxTempCelsius: 85,
        maxObservationAgeSec: 30,
        hwAmortizationMicroUsdPerHour: microUsd(3_600_000n),
        energyMicroUsdPerHour: microUsd(720_000n),
      });

      // Unobserved pool freezes admissions (QUOTA_EXCEEDED + DENY audit)
      const deniesStart = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        acquireComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'rc-unobserved-deny',
          poolId: localOnlyPool.result.poolId,
          holderPrincipalId: agent.result.principalId,
          requiredVramMb: 4_096,
          requiredSlots: 1,
          isEmergency: false,
          requiredResidency: 'LOCAL_ONLY',
          allowRemoteFallback: false,
        }),
        'QUOTA_EXCEEDED',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesStart + 1);

      // Observe healthy LOCAL_ONLY pool & register bound service node
      await updateComputePoolObservation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: hostSvc.result.principalId,
        idempotencyKey: 'rc-obs-local-only',
        poolId: localOnlyPool.result.poolId,
        expectedVersion: 1,
        observedVramMb: 24_576,
        observedSlots: 4,
        observedTempCelsius: 62,
        capacityEvidenceRef: 'nvidia-smi://airgap/t1',
      });
      const rcNode = await registerComputeNode(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: hostSvc.result.principalId,
        idempotencyKey: 'rc-node-local-only',
        poolId: localOnlyPool.result.poolId,
        servicePrincipalId: hostSvc.result.principalId,
        deploymentVersion: 'v1.0.0',
        failureDomain: 'rack-rc-1',
        bootNonce: 'rc-boot-nonce-1',
        activeSessionRef: 'rc-sess-1',
      });

      // Validation: both requiredVramMb=0 and requiredSlots=0 rejected
      await expectOpcErrorCode(
        acquireComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'rc-zero-req',
          poolId: localOnlyPool.result.poolId,
          holderPrincipalId: agent.result.principalId,
          requiredVramMb: 0,
          requiredSlots: 0,
          isEmergency: false,
          requiredResidency: 'LOCAL_ONLY',
          allowRemoteFallback: false,
        }),
        'VALIDATION_ERROR',
      );

      // Acquire 3 normal slots (leaving 1 emergencyReserveSlot)
      const normalLease = await acquireComputeLease(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'rc-lease-normal-3',
        poolId: localOnlyPool.result.poolId,
        nodeId: rcNode.result.nodeId,
        holderPrincipalId: agent.result.principalId,
        taskId: tId,
        stepId: sId,
        requiredVramMb: 12_288,
        requiredSlots: 3,
        isEmergency: false,
        requiredResidency: 'LOCAL_ONLY',
        allowRemoteFallback: false,
      });
      expect(normalLease.replayed).toBe(false);
      expect(normalLease.result.lease.leaseEpoch).toBe(1n);
      expect(normalLease.result.lease.state).toBe('ACTIVE');
      expect(normalLease.result.admittedPool.slotsReserved).toBe(3);

      // Idempotent replay revives leaseEpoch (bigint) and pool rates (MicroUsd)
      const normalReplay = await acquireComputeLease(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'rc-lease-normal-3',
        poolId: localOnlyPool.result.poolId,
        nodeId: rcNode.result.nodeId,
        holderPrincipalId: agent.result.principalId,
        taskId: tId,
        stepId: sId,
        requiredVramMb: 12_288,
        requiredSlots: 3,
        isEmergency: false,
        requiredResidency: 'LOCAL_ONLY',
        allowRemoteFallback: false,
      });
      expect(normalReplay.replayed).toBe(true);
      expect(typeof normalReplay.result.lease.leaseEpoch).toBe('bigint');
      expect(normalReplay.result.lease.leaseEpoch).toBe(1n);
      expect(typeof normalReplay.result.lease.amortizedCostMicroUsd).toBe('bigint');
      expect(typeof normalReplay.result.admittedPool.hwAmortizationMicroUsdPerHour).toBe('bigint');

      // Non-emergency request for 1 slot blocked because only emergencyReserveSlots=1 remains
      await expectOpcErrorCode(
        acquireComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'rc-reserve-protected',
          poolId: localOnlyPool.result.poolId,
          holderPrincipalId: agent.result.principalId,
          requiredVramMb: 2_048,
          requiredSlots: 1,
          isEmergency: false,
          requiredResidency: 'LOCAL_ONLY',
          allowRemoteFallback: false,
        }),
        'QUOTA_EXCEEDED',
      );

      // Emergency request (isEmergency: true) IS admitted using the reserved emergency slot!
      const emergencyLease = await acquireComputeLease(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'rc-emergency-lease',
        poolId: localOnlyPool.result.poolId,
        nodeId: null,
        holderPrincipalId: agent.result.principalId,
        requiredVramMb: 4_096,
        requiredSlots: 1,
        isEmergency: true,
        requiredResidency: 'LOCAL_ONLY',
        allowRemoteFallback: false,
      });
      expect(emergencyLease.result.admittedPool.slotsReserved).toBe(4);
      expect(emergencyLease.result.admittedPool.vramReservedMb).toBe(16_384);

      // Mark normalLease UNKNOWN_DISCONNECTED: unrelated agent griefing blocked (FORBIDDEN + DENY audit)
      const grieferAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-rc-griefer-agent',
        kind: 'agent',
        name: 'Griefer Agent',
        permissions: ['org.request.route'],
      });
      const deniesBeforeGrief = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        markComputeLeaseUnknown(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: grieferAgent.result.principalId,
          idempotencyKey: 'rc-grief-unknown',
          leaseId: normalLease.result.lease.leaseId,
          reason: 'grief_attempt',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeGrief + 1);

      // Cross-principal agent lease acquisition blocked (FORBIDDEN + DENY audit)
      await expectOpcErrorCode(
        acquireComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: grieferAgent.result.principalId,
          idempotencyKey: 'rc-cross-holder-agent',
          poolId: localOnlyPool.result.poolId,
          holderPrincipalId: agent.result.principalId,
          requiredVramMb: 1_024,
          requiredSlots: 1,
          isEmergency: true,
          requiredResidency: 'LOCAL_ONLY',
          allowRemoteFallback: false,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeGrief + 2);

      // Non-ACTIVE lifecycle agent holder (CREATED / SUSPENDED) blocked (FORBIDDEN + DENY audit)
      const createdLifecycleAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-rc-created-agent',
        kind: 'agent',
        name: 'Unactivated Agent',
        agentLifecycle: 'CREATED',
        permissions: ['org.request.route'],
      });
      await expectOpcErrorCode(
        acquireComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'rc-non-active-agent-holder',
          poolId: localOnlyPool.result.poolId,
          holderPrincipalId: createdLifecycleAgent.result.principalId,
          requiredVramMb: 1_024,
          requiredSlots: 1,
          isEmergency: true,
          requiredResidency: 'LOCAL_ONLY',
          allowRemoteFallback: false,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeGrief + 3);

      // Mark normalLease UNKNOWN_DISCONNECTED -> MUST retain 12288 MB & 3 slots in pool!
      const markedUnknown = await markComputeLeaseUnknown(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: hostSvc.result.principalId,
        idempotencyKey: 'rc-mark-unknown',
        leaseId: normalLease.result.lease.leaseId,
        reason: 'worker_network_partition_timeout',
      });
      expect(markedUnknown.result.state).toBe('UNKNOWN_DISCONNECTED');
      expect(markedUnknown.result.leaseEpoch).toBe(2n);

      // Replay markComputeLeaseUnknown revives BigInt
      const markedUnknownReplay = await markComputeLeaseUnknown(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: hostSvc.result.principalId,
        idempotencyKey: 'rc-mark-unknown',
        leaseId: normalLease.result.lease.leaseId,
        reason: 'worker_network_partition_timeout',
      });
      expect(markedUnknownReplay.replayed).toBe(true);
      expect(markedUnknownReplay.result.leaseEpoch).toBe(2n);

      // Double-dispatch blocked because UNKNOWN_DISCONNECTED retains all 4 slots!
      await expectOpcErrorCode(
        acquireComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'rc-double-dispatch-blocked',
          poolId: localOnlyPool.result.poolId,
          holderPrincipalId: agent.result.principalId,
          requiredVramMb: 2_048,
          requiredSlots: 1,
          isEmergency: true,
          requiredResidency: 'LOCAL_ONLY',
          allowRemoteFallback: false,
        }),
        'QUOTA_EXCEEDED',
      );

      // Holder agent is forbidden from releasing UNKNOWN_DISCONNECTED lease or recording termination evidence (`B3 F-006`)
      const terminationVerifier = createDockerComputeTerminationVerifier();
      await expectOpcErrorCode(
        recordComputeTerminationEvidence(bus, terminationVerifier, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'rc-agent-term-denied',
          leaseId: normalLease.result.lease.leaseId,
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        releaseComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'rc-agent-release-unknown-denied',
          leaseId: normalLease.result.lease.leaseId,
          releaseEvidenceRef: randomUUID(),
        }),
        'FORBIDDEN',
      );

      // Arbitrary string releaseEvidenceRef on UNKNOWN_DISCONNECTED fails closed (CONFLICT_CAS)
      await expectOpcErrorCode(
        releaseComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: hostSvc.result.principalId,
          idempotencyKey: 'rc-arbitrary-release-unknown-denied',
          leaseId: normalLease.result.lease.leaseId,
          releaseEvidenceRef: 'nvidia-smi://airgap/pid-9182-exited-vram-freed',
        }),
        'CONFLICT_CAS',
      );

      // Fence rcNode first, prove empty Docker listing fails closed, then verify exited container with all 4 labels
      await recordComputeHeartbeat(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rc-fence-node',
        nodeId: rcNode.result.nodeId,
        bootNonce: 'rc-boot-nonce-1',
        activeSessionRef: 'rc-sess-fenced',
        nextStatus: 'FENCED',
      });

      await expectOpcErrorCode(
        recordComputeTerminationEvidence(bus, terminationVerifier, {
          companyId: seeded.companyId,
          actorPrincipalId: hostSvc.result.principalId,
          idempotencyKey: 'rc-record-term-empty-denied',
          leaseId: normalLease.result.lease.leaseId,
        }),
        'CONFLICT_CAS',
      );

      const termContainerName = `opc-m6-hc-term-${randomUUID().slice(0, 8)}`;
      let terminationEvidence: Awaited<ReturnType<typeof recordComputeTerminationEvidence>>;
      try {
        await execFileAsync('docker', [
          'run',
          '--name',
          termContainerName,
          '--network=none',
          '--label',
          `opc.compute_lease_id=${normalLease.result.lease.leaseId}`,
          '--label',
          `opc.compute_node_id=${normalLease.result.lease.nodeId!}`,
          '--label',
          `opc.boot_nonce=${normalLease.result.lease.boundBootNonce!}`,
          '--label',
          `opc.workload_ref=${normalLease.result.lease.workloadRef!}`,
          'python:3.11-alpine',
          'true',
        ]);

        // Record verified termination evidence via Docker runtime inspector, then release UNKNOWN_DISCONNECTED lease
        terminationEvidence = await recordComputeTerminationEvidence(bus, terminationVerifier, {
          companyId: seeded.companyId,
          actorPrincipalId: hostSvc.result.principalId,
          idempotencyKey: 'rc-record-term-evidence',
          leaseId: normalLease.result.lease.leaseId,
        });
        expect(terminationEvidence.result.verifiedStopped).toBe(true);
        expect(terminationEvidence.result.verifierSource).toBe('docker_runtime_inspect');
      } finally {
        await execFileAsync('docker', ['rm', '-f', termContainerName]).catch(() => undefined);
      }

      // Release UNKNOWN_DISCONNECTED lease with verified termination evidence UUID -> frees 12288 MB & 3 slots,
      // computes exact BigInt amortization + largest-remainder allocation (sum + suspense === total)
      const released = await releaseComputeLease(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: hostSvc.result.principalId,
        idempotencyKey: 'rc-release-unknown',
        leaseId: normalLease.result.lease.leaseId,
        releaseEvidenceRef: terminationEvidence.result.evidenceId,
        durationMsOverride: 1_800_000, // 0.5h => hw 1_800_000n + energy 360_000n = 2_160_000n (+ test remainder via odd weights)
        consumers: [
          { consumerId: 'dept-b', weight: 1 },
          { consumerId: 'dept-a', weight: 1 },
          { consumerId: 'dept-c', weight: 5 },
        ],
      });
      expect(released.replayed).toBe(false);
      expect(released.result.lease.state).toBe('RELEASED');
      expect(released.result.lease.leaseEpoch).toBe(3n);
      expect(released.result.lease.releaseEvidenceRef).toBe(
        terminationEvidence.result.evidenceId,
      );
      expect(released.result.pool.vramReservedMb).toBe(4_096);
      expect(released.result.pool.slotsReserved).toBe(1);
      expect(released.result.amortization.hardwareCostMicroUsd).toBe(microUsd(1_800_000n));
      expect(released.result.amortization.energyCostMicroUsd).toBe(microUsd(360_000n));
      expect(released.result.amortization.totalMicroUsd).toBe(microUsd(2_160_000n));
      expect(released.result.lease.amortizedCostMicroUsd).toBe(microUsd(2_160_000n));
      const allocSum = released.result.amortization.allocations.reduce(
        (acc, a) => acc + a.allocatedMicroUsd,
        0n,
      );
      expect(allocSum + released.result.amortization.suspenseMicroUsd).toBe(
        released.result.amortization.totalMicroUsd,
      );

      // Verify COMPUTE_LEASE_RELEASED outbox event payload
      const outboxRel = await pool.query<{ readonly payload_json: Record<string, unknown> }>(
        `SELECT payload_json
         FROM opc.outbox_event
         WHERE company_id = $1 AND aggregate_id = $2 AND event_type = 'COMPUTE_LEASE_RELEASED'`,
        [seeded.companyId, normalLease.result.lease.leaseId],
      );
      expect(outboxRel.rows).toHaveLength(1);
      expect(outboxRel.rows[0]!.payload_json['hardwareCostMicroUsd']).toBe('1800000');
      expect(outboxRel.rows[0]!.payload_json['energyCostMicroUsd']).toBe('360000');
      expect(outboxRel.rows[0]!.payload_json['totalMicroUsd']).toBe('2160000');
      expect(outboxRel.rows[0]!.payload_json['suspenseMicroUsd']).toBe('0');
      expect(Array.isArray(outboxRel.rows[0]!.payload_json['allocations'])).toBe(true);

      // Replay releaseComputeLease revives all BigInts
      const releasedReplay = await releaseComputeLease(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: hostSvc.result.principalId,
        idempotencyKey: 'rc-release-unknown',
        leaseId: normalLease.result.lease.leaseId,
        releaseEvidenceRef: terminationEvidence.result.evidenceId,
        durationMsOverride: 1_800_000,
        consumers: [
          { consumerId: 'dept-b', weight: 1 },
          { consumerId: 'dept-a', weight: 1 },
          { consumerId: 'dept-c', weight: 5 },
        ],
      });
      expect(releasedReplay.replayed).toBe(true);
      expect(typeof releasedReplay.result.lease.leaseEpoch).toBe('bigint');
      expect(typeof releasedReplay.result.lease.amortizedCostMicroUsd).toBe('bigint');
      expect(typeof releasedReplay.result.amortization.totalMicroUsd).toBe('bigint');
      expect(typeof releasedReplay.result.amortization.allocations[0]!.allocatedMicroUsd).toBe(
        'bigint',
      );

      // Cannot mark RELEASED lease unknown or re-release it
      await expectOpcErrorCode(
        markComputeLeaseUnknown(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: hostSvc.result.principalId,
          idempotencyKey: 'rc-mark-released-fail',
          leaseId: normalLease.result.lease.leaseId,
          reason: 'late_timeout',
        }),
        'INVALID_STATE_TRANSITION',
      );
      await expectOpcErrorCode(
        releaseComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: hostSvc.result.principalId,
          idempotencyKey: 'rc-rerelease-fail',
          leaseId: normalLease.result.lease.leaseId,
          releaseEvidenceRef: 'double-release',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Release emergencyLease (ACTIVE -> RELEASED) with default single-holder consumer and durationMsOverride=1ms (ceiling!)
      const relEmergency = await releaseComputeLease(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: hostSvc.result.principalId,
        idempotencyKey: 'rc-release-emergency',
        leaseId: emergencyLease.result.lease.leaseId,
        releaseEvidenceRef: 'nvidia-smi://airgap/emergency-freed',
        durationMsOverride: 1,
      });
      expect(relEmergency.result.amortization.hardwareCostMicroUsd).toBe(microUsd(1n));
      expect(relEmergency.result.amortization.energyCostMicroUsd).toBe(microUsd(1n));
      expect(relEmergency.result.amortization.totalMicroUsd).toBe(microUsd(2n));
      expect(relEmergency.result.pool.vramReservedMb).toBe(0);
      expect(relEmergency.result.pool.slotsReserved).toBe(0);

      // 2. Controlled Local -> Remote Fallback vs LOCAL_ONLY anti-exfiltration
      const vpcLocalPool = await registerComputePool(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rc-pool-vpc-local',
        poolKey: 'gpu-vpc-local',
        placement: 'LOCAL_GPU',
        region: 'eu-central',
        dataResidencyPolicy: 'PRIVATE_VPC',
        isolationLevel: 'VM_SANDBOX',
        vramCapacityMb: 8_192,
        slotCapacity: 1,
        emergencyReserveSlots: 0,
        maxTempCelsius: 85,
        maxObservationAgeSec: 60,
        hwAmortizationMicroUsdPerHour: microUsd(1_000_000n),
        energyMicroUsdPerHour: microUsd(200_000n),
      });
      await updateComputePoolObservation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: hostSvc.result.principalId,
        idempotencyKey: 'rc-obs-vpc-local',
        poolId: vpcLocalPool.result.poolId,
        expectedVersion: 1,
        observedVramMb: 8_192,
        observedSlots: 1,
        observedTempCelsius: 60,
        capacityEvidenceRef: 'nvidia-smi://vpc-local/t1',
      });
      // Saturate vpcLocalPool
      await acquireComputeLease(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'rc-saturate-vpc',
        poolId: vpcLocalPool.result.poolId,
        holderPrincipalId: agent.result.principalId,
        requiredVramMb: 8_192,
        requiredSlots: 1,
        isEmergency: false,
        requiredResidency: 'PRIVATE_VPC',
        allowRemoteFallback: false,
      });

      const remoteGatewayPool = await registerComputePool(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rc-pool-remote',
        poolKey: 'remote-vpc-gateway',
        placement: 'REMOTE_GATEWAY',
        region: 'eu-central',
        dataResidencyPolicy: 'PRIVATE_VPC',
        isolationLevel: 'TLS_MTLS_GATEWAY',
        vramCapacityMb: 65_536,
        slotCapacity: 16,
        emergencyReserveSlots: 2,
        maxTempCelsius: 100,
        maxObservationAgeSec: 60,
        hwAmortizationMicroUsdPerHour: microUsd(5_000_000n),
        energyMicroUsdPerHour: microUsd(0n),
      });
      await updateComputePoolObservation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: hostSvc.result.principalId,
        idempotencyKey: 'rc-obs-remote',
        poolId: remoteGatewayPool.result.poolId,
        expectedVersion: 1,
        observedVramMb: 65_536,
        observedSlots: 16,
        observedTempCelsius: null,
        capacityEvidenceRef: 'gateway://eu-central/health',
      });

      // Fallback missing contextRebuilt/tokenizerRecalculated/qualityFloorVerified -> FORBIDDEN + DENY audit
      const deniesBeforeFb = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        acquireComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'rc-fb-incomplete',
          poolId: vpcLocalPool.result.poolId,
          holderPrincipalId: agent.result.principalId,
          requiredVramMb: 4_096,
          requiredSlots: 1,
          isEmergency: false,
          requiredResidency: 'PRIVATE_VPC',
          allowRemoteFallback: true,
          remoteResidencyAllowed: true,
          fallback: {
            targetPoolId: remoteGatewayPool.result.poolId,
            contextRebuilt: false,
            tokenizerRecalculated: true,
            qualityFloorVerified: true,
            remoteResidencyAllowed: true,
          },
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeFb + 1);

      // LOCAL_ONLY data NEVER falls back to remote cloud even when local pool is saturated and remoteResidencyAllowed=true!
      await acquireComputeLease(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'rc-resaturate-local-only',
        poolId: localOnlyPool.result.poolId,
        holderPrincipalId: agent.result.principalId,
        requiredVramMb: 24_576,
        requiredSlots: 4,
        isEmergency: true,
        requiredResidency: 'LOCAL_ONLY',
        allowRemoteFallback: false,
      });
      await expectOpcErrorCode(
        acquireComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'rc-local-only-exfil-blocked',
          poolId: localOnlyPool.result.poolId,
          holderPrincipalId: agent.result.principalId,
          requiredVramMb: 4_096,
          requiredSlots: 1,
          isEmergency: false,
          requiredResidency: 'LOCAL_ONLY',
          allowRemoteFallback: true,
          remoteResidencyAllowed: true,
          fallback: {
            targetPoolId: remoteGatewayPool.result.poolId,
            contextRebuilt: true,
            tokenizerRecalculated: true,
            qualityFloorVerified: true,
            remoteResidencyAllowed: true,
          },
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeFb + 2);

      // Valid controlled fallback on PRIVATE_VPC succeeds on remoteGatewayPool!
      const fallbackAdmitted = await acquireComputeLease(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'rc-fb-valid',
        poolId: vpcLocalPool.result.poolId,
        holderPrincipalId: agent.result.principalId,
        requiredVramMb: 4_096,
        requiredSlots: 2,
        isEmergency: false,
        requiredResidency: 'PRIVATE_VPC',
        allowRemoteFallback: true,
        remoteResidencyAllowed: true,
        fallback: {
          targetPoolId: remoteGatewayPool.result.poolId,
          contextRebuilt: true,
          tokenizerRecalculated: true,
          qualityFloorVerified: true,
          remoteResidencyAllowed: true,
        },
      });
      expect(fallbackAdmitted.result.placementDecision.decision).toBe('FALLBACK_REMOTE');
      expect(fallbackAdmitted.result.lease.poolId).toBe(remoteGatewayPool.result.poolId);
      expect(fallbackAdmitted.result.lease.nodeId).toBeNull();
      expect(fallbackAdmitted.result.lease.fallbackUsed).toBe(true);
      expect(fallbackAdmitted.result.lease.fallbackTargetRef).toBe(
        `compute_pool:${remoteGatewayPool.result.poolId}`,
      );
      expect(fallbackAdmitted.result.admittedPool.poolId).toBe(remoteGatewayPool.result.poolId);
      expect(fallbackAdmitted.result.admittedPool.vramReservedMb).toBe(4_096);
      expect(fallbackAdmitted.result.admittedPool.slotsReserved).toBe(2);

      // Stale primary pool observation blocks new admission (QUOTA_EXCEEDED)
      await pool.query(
        `UPDATE opc.compute_pool
         SET observed_at = clock_timestamp() - interval '300 seconds'
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, localOnlyPool.result.poolId],
      );
      // Free a slot artificially in DB? No, even without free slots or with stale observation on fresh pool:
      const stalePool = await registerComputePool(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rc-pool-stale',
        poolKey: 'gpu-stale-test',
        placement: 'LOCAL_GPU',
        region: 'local-dc',
        dataResidencyPolicy: 'LOCAL_ONLY',
        isolationLevel: 'VM_SANDBOX',
        vramCapacityMb: 16_384,
        slotCapacity: 4,
        emergencyReserveSlots: 0,
        maxTempCelsius: 85,
        maxObservationAgeSec: 10,
        hwAmortizationMicroUsdPerHour: microUsd(1_000_000n),
        energyMicroUsdPerHour: microUsd(100_000n),
      });
      await updateComputePoolObservation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: hostSvc.result.principalId,
        idempotencyKey: 'rc-obs-stale',
        poolId: stalePool.result.poolId,
        expectedVersion: 1,
        observedVramMb: 16_384,
        observedSlots: 4,
        observedTempCelsius: 55,
        capacityEvidenceRef: 'nvidia-smi://stale/old',
      });
      await pool.query(
        `UPDATE opc.compute_pool
         SET observed_at = clock_timestamp() - interval '120 seconds'
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, stalePool.result.poolId],
      );
      await expectOpcErrorCode(
        acquireComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'rc-stale-denied',
          poolId: stalePool.result.poolId,
          holderPrincipalId: agent.result.principalId,
          requiredVramMb: 1_024,
          requiredSlots: 1,
          isEmergency: false,
          requiredResidency: 'LOCAL_ONLY',
          allowRemoteFallback: false,
        }),
        'QUOTA_EXCEEDED',
      );

      // Cross-tenant task/step/pool rejected
      await expectOpcErrorCode(
        acquireComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'rc-cross-step',
          poolId: remoteGatewayPool.result.poolId,
          holderPrincipalId: agent.result.principalId,
          taskId: tId,
          stepId: stepId(otherTask.result.steps[0]!.stepId),
          requiredVramMb: 1_024,
          requiredSlots: 1,
          isEmergency: false,
          requiredResidency: 'PRIVATE_VPC',
          allowRemoteFallback: false,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        acquireComputeLease(bus, {
          companyId: otherCompany.companyId,
          actorPrincipalId: otherCompany.founderPrincipalId,
          idempotencyKey: 'rc-cross-pool',
          poolId: computePoolId(remoteGatewayPool.result.poolId),
          holderPrincipalId: otherCompany.founderPrincipalId,
          requiredVramMb: 1_024,
          requiredSlots: 1,
          isEmergency: false,
          requiredResidency: 'PRIVATE_VPC',
          allowRemoteFallback: false,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Read-only QueryAuthorizedView listings + cross-tenant isolation
      const listedPools = await listComputePools(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        placement: 'REMOTE_GATEWAY',
      });
      expect(listedPools.result).toHaveLength(1);
      expect(listedPools.result[0]!.poolId).toBe(remoteGatewayPool.result.poolId);

      const otherPools = await listComputePools(bus, {
        companyId: otherCompany.companyId,
        actorPrincipalId: otherCompany.founderPrincipalId,
      });
      expect(otherPools.result).toHaveLength(0);

      const listedLeases = await listComputeLeases(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        state: 'ACTIVE',
      });
      expect(listedLeases.result.some((l) => l.leaseId === fallbackAdmitted.result.lease.leaseId)).toBe(
        true,
      );

      // Verify BigInt-safe QueryAuthorizedView with random unknown pool filter fails cleanly
      await expectOpcErrorCode(
        listComputeLeases(bus, {
          companyId: otherCompany.companyId,
          actorPrincipalId: otherCompany.founderPrincipalId,
          poolId: remoteGatewayPool.result.poolId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Verify release of fallback lease frees remoteGatewayPool holds
      const relFallback = await releaseComputeLease(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: hostSvc.result.principalId,
        idempotencyKey: 'rc-rel-fallback',
        leaseId: fallbackAdmitted.result.lease.leaseId,
        releaseEvidenceRef: `gateway://eu-central/session-closed/${randomUUID()}`,
        durationMsOverride: 3_600_000,
      });
      expect(relFallback.result.pool.vramReservedMb).toBe(0);
      expect(relFallback.result.pool.slotsReserved).toBe(0);
      expect(relFallback.result.amortization.totalMicroUsd).toBe(microUsd(5_000_000n));

      // Fallback target pool unhealthy (OFFLINE) or residency mismatch fails closed
      const usRemotePool = await registerComputePool(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rc-pool-us-remote',
        poolKey: 'remote-us-gateway',
        placement: 'REMOTE_GATEWAY',
        region: 'us-east',
        dataResidencyPolicy: 'US',
        isolationLevel: 'TLS_MTLS_GATEWAY',
        vramCapacityMb: 32_768,
        slotCapacity: 8,
        emergencyReserveSlots: 0,
        maxTempCelsius: 100,
        maxObservationAgeSec: 60,
        hwAmortizationMicroUsdPerHour: microUsd(2_000_000n),
        energyMicroUsdPerHour: microUsd(0n),
      });
      await updateComputePoolObservation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: hostSvc.result.principalId,
        idempotencyKey: 'rc-obs-us-remote',
        poolId: usRemotePool.result.poolId,
        expectedVersion: 1,
        observedVramMb: 32_768,
        observedSlots: 8,
        observedTempCelsius: null,
        capacityEvidenceRef: 'gateway://us-east/health',
      });
      // Residency mismatch (US vs PRIVATE_VPC) -> FORBIDDEN
      await expectOpcErrorCode(
        acquireComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'rc-fb-residency-mismatch',
          poolId: vpcLocalPool.result.poolId,
          holderPrincipalId: agent.result.principalId,
          requiredVramMb: 2_048,
          requiredSlots: 1,
          isEmergency: false,
          requiredResidency: 'PRIVATE_VPC',
          allowRemoteFallback: true,
          remoteResidencyAllowed: true,
          fallback: {
            targetPoolId: usRemotePool.result.poolId,
            contextRebuilt: true,
            tokenizerRecalculated: true,
            qualityFloorVerified: true,
            remoteResidencyAllowed: true,
          },
        }),
        'FORBIDDEN',
      );
      // Target pool OFFLINE -> QUOTA_EXCEEDED
      const offlineTargetPool = await registerComputePool(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rc-pool-offline-target',
        poolKey: 'remote-vpc-offline',
        placement: 'REMOTE_GATEWAY',
        region: 'eu-central',
        dataResidencyPolicy: 'PRIVATE_VPC',
        isolationLevel: 'TLS_MTLS_GATEWAY',
        vramCapacityMb: 32_768,
        slotCapacity: 8,
        emergencyReserveSlots: 0,
        maxTempCelsius: 100,
        maxObservationAgeSec: 60,
        hwAmortizationMicroUsdPerHour: microUsd(2_000_000n),
        energyMicroUsdPerHour: microUsd(0n),
        status: 'OFFLINE',
      });
      await expectOpcErrorCode(
        acquireComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'rc-fb-target-offline',
          poolId: vpcLocalPool.result.poolId,
          holderPrincipalId: agent.result.principalId,
          requiredVramMb: 2_048,
          requiredSlots: 1,
          isEmergency: false,
          requiredResidency: 'PRIVATE_VPC',
          allowRemoteFallback: true,
          remoteResidencyAllowed: true,
          fallback: {
            targetPoolId: offlineTargetPool.result.poolId,
            contextRebuilt: true,
            tokenizerRecalculated: true,
            qualityFloorVerified: true,
            remoteResidencyAllowed: true,
          },
        }),
        'QUOTA_EXCEEDED',
      );

      // Fallback target pool MUST have placement REMOTE_GATEWAY (rejects LOCAL_CPU / LOCAL_GPU target)
      const localVpcSecondaryPool = await registerComputePool(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rc-pool-vpc-local-2',
        poolKey: 'cpu-vpc-secondary',
        placement: 'LOCAL_CPU',
        region: 'eu-central',
        dataResidencyPolicy: 'PRIVATE_VPC',
        isolationLevel: 'VM_SANDBOX',
        vramCapacityMb: 16_384,
        slotCapacity: 8,
        emergencyReserveSlots: 0,
        maxTempCelsius: 90,
        maxObservationAgeSec: 60,
        hwAmortizationMicroUsdPerHour: microUsd(500_000n),
        energyMicroUsdPerHour: microUsd(50_000n),
      });
      await updateComputePoolObservation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: hostSvc.result.principalId,
        idempotencyKey: 'rc-obs-vpc-local-2',
        poolId: localVpcSecondaryPool.result.poolId,
        expectedVersion: 1,
        observedVramMb: 16_384,
        observedSlots: 8,
        observedTempCelsius: 48,
        capacityEvidenceRef: 'host://cpu-vpc-secondary/health',
      });
      const deniesBeforeNonRemoteFb = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        acquireComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'rc-fb-non-remote-placement',
          poolId: vpcLocalPool.result.poolId,
          holderPrincipalId: agent.result.principalId,
          requiredVramMb: 2_048,
          requiredSlots: 1,
          isEmergency: false,
          requiredResidency: 'PRIVATE_VPC',
          allowRemoteFallback: true,
          remoteResidencyAllowed: true,
          fallback: {
            targetPoolId: localVpcSecondaryPool.result.poolId,
            contextRebuilt: true,
            tokenizerRecalculated: true,
            qualityFloorVerified: true,
            remoteResidencyAllowed: true,
          },
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeNonRemoteFb + 1);

      // Case-insensitive self-fallback (uppercase UUID equal to poolId) rejected with VALIDATION_ERROR
      await expectOpcErrorCode(
        acquireComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'rc-fb-self-upper',
          poolId: vpcLocalPool.result.poolId,
          holderPrincipalId: agent.result.principalId,
          requiredVramMb: 2_048,
          requiredSlots: 1,
          isEmergency: false,
          requiredResidency: 'PRIVATE_VPC',
          allowRemoteFallback: true,
          remoteResidencyAllowed: true,
          fallback: {
            targetPoolId: computePoolId(vpcLocalPool.result.poolId.toUpperCase()),
            contextRebuilt: true,
            tokenizerRecalculated: true,
            qualityFloorVerified: true,
            remoteResidencyAllowed: true,
          },
        }),
        'VALIDATION_ERROR',
      );

      // Stale primary pool that triggers FALLBACK_REMOTE freezes primary to DEGRADED without losing holds!
      await pool.query(
        `UPDATE opc.compute_pool
         SET observed_at = clock_timestamp() - interval '300 seconds'
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, vpcLocalPool.result.poolId],
      );
      const staleFallbackAdmit = await acquireComputeLease(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'rc-fb-from-stale',
        poolId: computePoolId(vpcLocalPool.result.poolId.toUpperCase()),
        holderPrincipalId: agent.result.principalId,
        requiredVramMb: 4_096,
        requiredSlots: 0, // VRAM-only reservation also works!
        isEmergency: false,
        requiredResidency: 'PRIVATE_VPC',
        allowRemoteFallback: true,
        remoteResidencyAllowed: true,
        fallback: {
          targetPoolId: remoteGatewayPool.result.poolId,
          contextRebuilt: true,
          tokenizerRecalculated: true,
          qualityFloorVerified: true,
          remoteResidencyAllowed: true,
        },
      });
      expect(staleFallbackAdmit.result.placementDecision.decision).toBe('FALLBACK_REMOTE');
      expect(staleFallbackAdmit.result.placementDecision.freezePool).toBe(true);
      expect(staleFallbackAdmit.result.placementDecision.primaryRejectionReasons).toContain(
        'stale_pool_observation',
      );
      expect(staleFallbackAdmit.result.lease.vramReservedMb).toBe(4_096);
      expect(staleFallbackAdmit.result.lease.slotsReserved).toBe(0);
      expect(staleFallbackAdmit.result.admittedPool.vramReservedMb).toBe(4_096);
      expect(staleFallbackAdmit.result.admittedPool.slotsReserved).toBe(0);

      const poolsAfterStaleFb = await listComputePools(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
      });
      const vpcLocalAfterStaleFb = poolsAfterStaleFb.result.find(
        (p) => p.poolId === vpcLocalPool.result.poolId,
      )!;
      expect(vpcLocalAfterStaleFb.status).toBe('DEGRADED');
      expect(vpcLocalAfterStaleFb.vramReservedMb).toBe(8_192);
      expect(vpcLocalAfterStaleFb.slotsReserved).toBe(1);

      // Unrelated agent cannot release another principal's lease (FORBIDDEN),
      // and holder agent cannot supply durationMsOverride (FORBIDDEN + DENY audit),
      // while holder agent releasing without durationMsOverride succeeds!
      const otherAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-rc-other-agent',
        kind: 'agent',
        name: 'Unrelated Agent',
        permissions: ['org.request.route'],
      });
      await expectOpcErrorCode(
        releaseComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: otherAgent.result.principalId,
          idempotencyKey: 'rc-unrelated-agent-release',
          leaseId: staleFallbackAdmit.result.lease.leaseId,
          releaseEvidenceRef: 'spoof://agent-release',
        }),
        'FORBIDDEN',
      );
      const deniesBeforeOverride = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        releaseComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'rc-agent-duration-override-denied',
          leaseId: staleFallbackAdmit.result.lease.leaseId,
          releaseEvidenceRef: 'gateway://eu-central/agent-spoof-zero-duration',
          durationMsOverride: 0,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeOverride + 1);

      const holderRelease = await releaseComputeLease(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'rc-holder-agent-release',
        leaseId: staleFallbackAdmit.result.lease.leaseId,
        releaseEvidenceRef: 'gateway://eu-central/vram-only-released',
      });
      expect(holderRelease.result.lease.state).toBe('RELEASED');
      expect(holderRelease.result.pool.vramReservedMb).toBe(0);
    });
  });
});
