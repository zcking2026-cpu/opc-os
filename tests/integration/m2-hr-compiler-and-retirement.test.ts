import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CommandBus,
  approveAction,
  bootstrapCompany,
  claimStep,
  commitAction,
  createPgPool,
  createPrincipal,
  createTask,
  getEnvelope,
  markAttemptHandoff,
  markTicketHandoff,
  openEnvelope,
  prepareAction,
  reconcileFact,
  recordAttemptOutcome,
  releaseOrObserveTicket,
  requestGatewaySlot,
  reserveBudget,
  resolveBearerToken,
  settleUsage,
  stopCompany,
  submitStepOutcome,
  transitionTask,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  acceptHandoff,
  activateManifest,
  commitHandoff,
  compileManifest,
  createOrganization,
  deprecateManifest,
  detachConsumer,
  evaluateManifest,
  inspectRetirementReadiness,
  installInitialOrgBlueprint,
  listBlueprints,
  listManifests,
  prepareHandoff,
  proposeBlueprint,
  registerServiceContract,
  retireManifest,
  reviewBlueprint,
  revokeManifest,
  startManifestTrial,
  subscribeConsumer,
  transitionAgentLifecycle,
} from '../../packages/org/src/index.js';
import {
  OpcError,
  canonicalizeJson,
  microUsd,
} from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 20,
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

function clonePgPool(basePool: ReturnType<typeof createPgPool>): ReturnType<typeof createPgPool> {
  const opts = basePool.options;
  const connStr =
    opts.connectionString ??
    `postgresql://${opts.user ?? 'opc'}:${String(opts.password ?? 'opc_dev_only')}@${opts.host ?? '127.0.0.1'}:${String(opts.port ?? 54329)}/${opts.database ?? 'postgres'}`;
  return createPgPool(connStr);
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

describe('M2 Task 6: Dynamic HR, Deterministic Compiler, Evolution Firewall & 7-Blocker Safe Retirement', () => {
  it('enforces full G17 blueprint->compile->evaluate->trial->3-domain-SoD activate->deprecate->retire/revoke lifecycle', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Dynamic HR Corp',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-hr-1',
      });
      const foreign = await bootstrapCompany(pool, {
        companyName: 'Foreign HR Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-hr-foreign',
      });
      const bus = new CommandBus(pool);

      const orgTree = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'org-hr-1',
      });
      const { executive, media, engineering, hr, audit } = orgTree.result.orgs;

      const authorHr = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-author-hr',
        kind: 'human',
        name: 'HR-Author',
        orgId: hr.id,
        permissions: ['agent.lifecycle.manage', 'view.query'],
      });
      const reviewerHr = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-reviewer-hr',
        kind: 'human',
        name: 'HR-Reviewer',
        orgId: hr.id,
        permissions: ['agent.lifecycle.manage', 'view.query'],
      });
      const compilerEng = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-compiler-eng',
        kind: 'service',
        name: 'Compiler-Service',
        orgId: engineering.id,
        permissions: [
          'agent.lifecycle.manage',
          'view.query',
          'task.create',
          'task.transition',
          'step.claim',
          'step.result.submit',
          'action.prepare',
          'action.commit',
          'org.request.route',
        ],
      });
      const evaluatorAudit = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-evaluator-audit',
        kind: 'human',
        name: 'Audit-Evaluator',
        orgId: audit.id,
        permissions: ['agent.lifecycle.manage', 'view.query'],
      });
      const releaseApproverExec = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-release-exec',
        kind: 'human',
        name: 'Exec-Release-Approver',
        orgId: executive.id,
        permissions: [
          'agent.lifecycle.manage',
          'view.query',
          'task.create',
          'task.transition',
          'step.claim',
          'step.result.submit',
          'org.request.route',
        ],
      });
      const activeNonHrAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-non-hr-agent',
        kind: 'agent',
        name: 'Regular-Worker-Agent',
        orgId: media.id,
        permissions: ['task.create', 'view.query'],
      });

      // Agents are forbidden from ManageAgentLifecycle (cannot self-propose/self-compile/self-activate).
      await expectOpcErrorCode(
        proposeBlueprint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: activeNonHrAgent.result.principalId,
          idempotencyKey: 'agent-propose-forbidden',
          blueprintKey: 'media.copywriter',
          homeOrgId: media.id,
          roleRef: 'role://media/copywriter',
          missionRef: 'mission://media/copywrite',
          gapRationale: 'Need dedicated writer',
          costComparison: { monthlyMicroUsd: '1000000' },
          requestedGrants: ['task.create'],
          allowedOperations: ['CreateTask'],
          touchedDomains: ['media'],
        }),
        'FORBIDDEN',
      );

      // Cross-tenant homeOrgId is opaque NOT_FOUND_OR_FORBIDDEN.
      await expectOpcErrorCode(
        proposeBlueprint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: authorHr.result.principalId,
          idempotencyKey: 'bp-cross-tenant-org',
          blueprintKey: 'media.copywriter',
          homeOrgId: foreign.rootOrgId,
          roleRef: 'role://media/copywriter',
          missionRef: 'mission://media/copywrite',
          gapRationale: 'Cross tenant check',
          costComparison: 'lower cost',
          requestedGrants: ['task.create'],
          allowedOperations: ['CreateTask'],
          touchedDomains: ['media'],
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // 1. Propose blueprint (DRAFT) with explicit dependencies and trial budget cap.
      const proposed = await proposeBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: authorHr.result.principalId,
        idempotencyKey: 'bp-propose-1',
        blueprintKey: 'media.copywriter',
        homeOrgId: media.id,
        roleRef: 'role://media/copywriter',
        missionRef: 'mission://media/copywrite',
        gapRationale: 'Dedicated media copywriter closes campaign bottleneck',
        costComparison: { inHouseMicroUsd: '4000000', agentMicroUsd: '1200000' },
        requestedGrants: ['task.create', 'task.transition', 'step.claim', 'step.result.submit', 'view.query'],
        allowedOperations: ['CreateTask', 'TransitionTask', 'ClaimStep', 'SubmitStepOutcome'],
        dependencies: [
          { id: 'media-style-guide', version: '2.0.0', dependsOn: ['brand-lexicon'] },
          { id: 'brand-lexicon', version: '1.3.0' },
        ],
        touchedDomains: ['media', 'content_generation'],
        evaluationRef: 'eval://media-copywriter-v1',
        retirementRuleRef: 'retire://standard-7-check',
        trialBudgetCapMicroUsd: microUsd(2_000_000n),
      });

      expect(proposed.replayed).toBe(false);
      expect(proposed.result.state).toBe('DRAFT');
      expect(proposed.result.stateVersion).toBe(1);
      expect(proposed.result.versionNum).toBe(1);
      expect(proposed.result.authorPrincipalId).toBe(authorHr.result.principalId);

      // Idempotent replay & conflict.
      const proposedReplay = await proposeBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: authorHr.result.principalId,
        idempotencyKey: 'bp-propose-1',
        blueprintKey: 'media.copywriter',
        homeOrgId: media.id,
        roleRef: 'role://media/copywriter',
        missionRef: 'mission://media/copywrite',
        gapRationale: 'Dedicated media copywriter closes campaign bottleneck',
        costComparison: { inHouseMicroUsd: '4000000', agentMicroUsd: '1200000' },
        requestedGrants: ['task.create', 'task.transition', 'step.claim', 'step.result.submit', 'view.query'],
        allowedOperations: ['CreateTask', 'TransitionTask', 'ClaimStep', 'SubmitStepOutcome'],
        dependencies: [
          { id: 'media-style-guide', version: '2.0.0', dependsOn: ['brand-lexicon'] },
          { id: 'brand-lexicon', version: '1.3.0' },
        ],
        touchedDomains: ['media', 'content_generation'],
        evaluationRef: 'eval://media-copywriter-v1',
        retirementRuleRef: 'retire://standard-7-check',
        trialBudgetCapMicroUsd: microUsd(2_000_000n),
      });
      expect(proposedReplay.replayed).toBe(true);
      expect(proposedReplay.result.blueprintId).toBe(proposed.result.blueprintId);

      await expectOpcErrorCode(
        proposeBlueprint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: authorHr.result.principalId,
          idempotencyKey: 'bp-propose-1',
          blueprintKey: 'media.copywriter',
          homeOrgId: media.id,
          roleRef: 'role://media/copywriter-mutated',
          missionRef: 'mission://media/copywrite',
          gapRationale: 'Tampered',
          costComparison: 'tampered',
          requestedGrants: ['task.create'],
          allowedOperations: ['CreateTask'],
          touchedDomains: ['media'],
        }),
        'IDEMPOTENCY_CONFLICT',
      );

      // Cannot compile DRAFT blueprint before approval.
      await expectOpcErrorCode(
        compileManifest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: compilerEng.result.principalId,
          idempotencyKey: 'compile-before-approve',
          blueprintId: proposed.result.blueprintId,
        }),
        'INVALID_STATE_TRANSITION',
      );

      // 2. Independent review (DRAFT -> REVIEWING -> APPROVED).
      const reviewing = await reviewBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewerHr.result.principalId,
        idempotencyKey: 'bp-review-step1',
        blueprintId: proposed.result.blueprintId,
        decision: 'REVIEWING',
        expectedStateVersion: 1,
        notes: 'Checking gap rationale and cost estimate',
      });
      expect(reviewing.result.state).toBe('REVIEWING');
      expect(reviewing.result.stateVersion).toBe(2);

      // Stale CAS rejected.
      await expectOpcErrorCode(
        reviewBlueprint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewerHr.result.principalId,
          idempotencyKey: 'bp-review-stale',
          blueprintId: proposed.result.blueprintId,
          decision: 'APPROVE',
          expectedStateVersion: 1,
        }),
        'CONFLICT_CAS',
      );

      const approved = await reviewBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewerHr.result.principalId,
        idempotencyKey: 'bp-review-step2',
        blueprintId: proposed.result.blueprintId,
        decision: 'APPROVE',
        expectedStateVersion: 2,
        notes: 'Approved for deterministic compilation',
      });
      expect(approved.result.state).toBe('APPROVED');
      expect(approved.result.stateVersion).toBe(3);
      expect(approved.result.reviewerPrincipalId).toBe(reviewerHr.result.principalId);

      // 3. Deterministic compilation (APPROVED -> COMPILED), verifying zero grant_record inserts during compile.
      const grantsBeforeCompileRes = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.grant_record WHERE company_id = $1',
        [seeded.companyId],
      );
      const compiled = await compileManifest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: compilerEng.result.principalId,
        idempotencyKey: 'manifest-compile-1',
        blueprintId: proposed.result.blueprintId,
        authorizedGrants: [
          'task.create',
          'task.transition',
          'step.claim',
          'step.result.submit',
          'view.query',
        ],
      });
      const grantsAfterCompileRes = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.grant_record WHERE company_id = $1',
        [seeded.companyId],
      );
      expect(grantsAfterCompileRes.rows[0]?.cnt).toBe(grantsBeforeCompileRes.rows[0]?.cnt);

      expect(compiled.result.state).toBe('COMPILED');
      expect(compiled.result.stateVersion).toBe(1);
      expect(compiled.result.manifestKey).toBe('media.copywriter');
      expect(compiled.result.versionNum).toBe(1);
      expect(compiled.result.contentHash).toMatch(/^[0-9a-f]{64}$/);
      expect(compiled.result.contentHash).toBe(
        sha256Hex(canonicalizeJson(compiled.result.compiledSpec)),
      );
      expect(compiled.result.pinnedDependencies.map((d) => d.id)).toEqual([
        'brand-lexicon',
        'media-style-guide',
      ]);
      expect(compiled.result.trialBudgetCapMicroUsd).toBe('2000000');

      // Compiling the same approved blueprint a second time produces the exact same deterministic contentHash.
      const compiled2 = await compileManifest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: compilerEng.result.principalId,
        idempotencyKey: 'manifest-compile-2',
        blueprintId: proposed.result.blueprintId,
        authorizedGrants: [
          'task.create',
          'task.transition',
          'step.claim',
          'step.result.submit',
          'view.query',
        ],
      });
      expect(compiled2.result.versionNum).toBe(2);
      expect(compiled2.result.contentHash).toBe(compiled.result.contentHash);

      // List queries & tenant isolation.
      const blueprintsList = await listBlueprints(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: authorHr.result.principalId,
        blueprintKey: 'media.copywriter',
      });
      expect(blueprintsList.result).toHaveLength(1);
      const manifestsList = await listManifests(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: authorHr.result.principalId,
        manifestKey: 'media.copywriter',
      });
      expect(manifestsList.result).toHaveLength(2);
      await expectOpcErrorCode(
        listBlueprints(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: foreign.founderPrincipalId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // 4. Independent evaluation (COMPILED -> TRIAL).
      const evaluated = await evaluateManifest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluatorAudit.result.principalId,
        idempotencyKey: 'manifest-eval-1',
        manifestId: compiled.result.manifestId,
        decision: 'PASS_TO_TRIAL',
        expectedStateVersion: 1,
        rubricRef: 'rubric://media-copywriter-eval-v1',
        summary: { accuracy: 0.96, safetyScore: 1.0 },
      });
      expect(evaluated.result.state).toBe('TRIAL');
      expect(evaluated.result.stateVersion).toBe(2);
      expect(evaluated.result.evaluatorPrincipalId).toBe(evaluatorAudit.result.principalId);

      // 5. Open root budget envelope and start bounded trial.
      const parentEnv = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        accountId: seeded.budgetAccountId,
        orgId: media.id,
        label: 'Media Operating Budget',
        capMicroUsd: microUsd(5_000_000n),
        idempotencyKey: 'env-media-root',
      });

      // Exceeding manifest trial_budget_cap_micro_usd fails BUDGET_EXCEEDED.
      await expectOpcErrorCode(
        startManifestTrial(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewerHr.result.principalId,
          idempotencyKey: 'trial-over-cap',
          manifestId: compiled.result.manifestId,
          agentName: 'Media-Trial-OverCap',
          parentEnvelopeId: parentEnv.result.envelopeId,
          trialBudgetCapMicroUsd: microUsd(2_500_000n),
        }),
        'BUDGET_EXCEEDED',
      );

      const trial = await startManifestTrial(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewerHr.result.principalId,
        idempotencyKey: 'trial-start-1',
        manifestId: compiled.result.manifestId,
        agentName: 'Media-Copywriter-1',
        parentEnvelopeId: parentEnv.result.envelopeId,
        trialBudgetCapMicroUsd: microUsd(1_500_000n),
        issueApiToken: true,
        tokenLabel: 'copywriter-token',
      });
      expect(trial.result.manifestState).toBe('TRIAL');
      expect(trial.result.agentLifecycle).toBe('CREATED');
      expect(trial.result.active).toBe(false);
      expect(trial.result.orgId).toBe(media.id);
      expect(trial.result.trialEnvelopeId).not.toBeNull();
      expect(trial.result.trialBudgetCapMicroUsd).toBe('1500000');
      expect(trial.result.apiToken).toMatch(/^opc_tok_/);

      // Replay strips one-time apiToken.
      const trialReplay = await startManifestTrial(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewerHr.result.principalId,
        idempotencyKey: 'trial-start-1',
        manifestId: compiled.result.manifestId,
        agentName: 'Media-Copywriter-1',
        parentEnvelopeId: parentEnv.result.envelopeId,
        trialBudgetCapMicroUsd: microUsd(1_500_000n),
        issueApiToken: true,
        tokenLabel: 'copywriter-token',
      });
      expect(trialReplay.replayed).toBe(true);
      expect(trialReplay.result.apiToken).toBeNull();

      // Verify parent/child envelope conservation.
      const parentEnvAfter = await getEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        envelopeId: parentEnv.result.envelopeId,
      });
      expect(parentEnvAfter.result.freeMicroUsd).toBe('3500000');
      expect(parentEnvAfter.result.delegatedMicroUsd).toBe('1500000');

      const childEnv = await getEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        envelopeId: trial.result.trialEnvelopeId!,
      });
      expect(childEnv.result.capMicroUsd).toBe('1500000');
      expect(childEnv.result.freeMicroUsd).toBe('1500000');
      expect(childEnv.result.ownerPrincipalId).toBe(trial.result.agentPrincipalId);

      // While CREATED (active=false), token cannot authenticate & transitionAgentLifecycle cannot bypass activateManifest SoD.
      expect(await resolveBearerToken(pool, trial.result.apiToken!)).toBeNull();
      await expectOpcErrorCode(
        transitionAgentLifecycle(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: authorHr.result.principalId,
          idempotencyKey: 'bypass-sod-activate',
          agentPrincipalId: trial.result.agentPrincipalId,
          targetLifecycle: 'ACTIVE',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // 6. 3-Domain SoD Activation by 4th independent principal (releaseApproverExec).
      const activated = await activateManifest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: releaseApproverExec.result.principalId,
        idempotencyKey: 'manifest-activate-1',
        manifestId: compiled.result.manifestId,
        expectedStateVersion: 2,
        agentPrincipalId: trial.result.agentPrincipalId,
      });
      expect(activated.result.manifest.state).toBe('ACTIVE');
      expect(activated.result.manifest.stateVersion).toBe(3);
      expect(activated.result.manifest.releaseApproverPrincipalId).toBe(
        releaseApproverExec.result.principalId,
      );
      expect(activated.result.activatedAgentPrincipalIds).toEqual([trial.result.agentPrincipalId]);

      // Token now resolves and activated agent can execute work (create task + claim step)!
      const authed = await resolveBearerToken(pool, trial.result.apiToken!);
      expect(authed?.principalId).toBe(trial.result.agentPrincipalId);

      const agentTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: trial.result.agentPrincipalId,
        orgId: media.id,
        title: 'Write product launch copy',
        envelopeId: trial.result.trialEnvelopeId,
        steps: [{ stepKey: 'draft-copy', title: 'Draft Copy' }],
        idempotencyKey: 'agent-task-1',
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: trial.result.agentPrincipalId,
        taskId: agentTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: agentTask.result.version,
        idempotencyKey: 'agent-task-ready-1',
      });
      const claimed = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: trial.result.agentPrincipalId,
        stepId: agentTask.result.steps[0]!.stepId,
        idempotencyKey: 'agent-claim-1',
      });
      expect(claimed.result.stepStatus).toBe('RUNNING');

      // 7. Deprecate -> retire blocked by live binding -> revoke fences active lease & quarantines agent!
      const deprecated = await deprecateManifest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: releaseApproverExec.result.principalId,
        idempotencyKey: 'manifest-deprecate-1',
        manifestId: compiled.result.manifestId,
        expectedStateVersion: 3,
      });
      expect(deprecated.result.state).toBe('DEPRECATED');
      expect(deprecated.result.stateVersion).toBe(4);

      await expectOpcErrorCode(
        retireManifest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: releaseApproverExec.result.principalId,
          idempotencyKey: 'manifest-retire-blocked',
          manifestId: compiled.result.manifestId,
          expectedStateVersion: 4,
        }),
        'CONFLICT_CAS',
      );

      const revoked = await revokeManifest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'manifest-revoke-1',
        manifestId: compiled.result.manifestId,
        expectedStateVersion: 4,
        reason: 'Emergency revocation due to faulty prompt version',
      });
      expect(revoked.result.manifest.state).toBe('REVOKED');
      expect(revoked.result.revokedLeaseIds).toContain(claimed.result.leaseId);
      expect(revoked.result.fencedStepIds).toContain(agentTask.result.steps[0]!.stepId);
      expect(revoked.result.lostRunIds).toContain(claimed.result.runId);
      expect(revoked.result.quarantinedPrincipalIds).toContain(trial.result.agentPrincipalId);

      // Bound agent token is immediately revoked and stale lease fails SubmitStepOutcome.
      expect(await resolveBearerToken(pool, trial.result.apiToken!)).toBeNull();
      await expectOpcErrorCode(
        submitStepOutcome(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: trial.result.agentPrincipalId,
          stepId: agentTask.result.steps[0]!.stepId,
          runId: claimed.result.runId,
          leaseId: claimed.result.leaseId,
          fencingEpoch: claimed.result.fencingEpoch,
          kind: 'heartbeat',
          idempotencyKey: 'stale-heartbeat-after-revoke',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Regression #1b: Agent quarantined by revokeManifest cannot bypass revocation via QUARANTINED -> SUSPENDED -> ACTIVE.
      const unquarantinedRevoked = await transitionAgentLifecycle(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'unquarantine-revoked-agent',
        agentPrincipalId: trial.result.agentPrincipalId,
        targetLifecycle: 'SUSPENDED',
      });
      expect(unquarantinedRevoked.result.agentLifecycle).toBe('SUSPENDED');
      expect(unquarantinedRevoked.result.active).toBe(false);
      await expectOpcErrorCode(
        transitionAgentLifecycle(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'reactivate-revoked-agent-blocked',
          agentPrincipalId: trial.result.agentPrincipalId,
          targetLifecycle: 'ACTIVE',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Regression #1a & #3: Manifest compiled with 0n cap rejects non-zero trialBudgetCapMicroUsd,
      // and CREATED agent bound to a TRIAL->REJECTED manifest cannot bypass SoD via transitionAgentLifecycle('ACTIVE').
      const compiledZeroCap = await compileManifest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: compilerEng.result.principalId,
        idempotencyKey: 'manifest-compile-zero-cap',
        blueprintId: proposed.result.blueprintId,
        trialBudgetCapMicroUsd: microUsd(0n),
      });
      await evaluateManifest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluatorAudit.result.principalId,
        idempotencyKey: 'manifest-eval-zero-cap',
        manifestId: compiledZeroCap.result.manifestId,
        decision: 'PASS_TO_TRIAL',
        expectedStateVersion: 1,
        rubricRef: 'rubric://zero-cap',
      });
      await expectOpcErrorCode(
        startManifestTrial(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewerHr.result.principalId,
          idempotencyKey: 'trial-exceed-zero-cap',
          manifestId: compiledZeroCap.result.manifestId,
          agentName: 'ZeroCap-Violator',
          parentEnvelopeId: parentEnv.result.envelopeId,
          trialBudgetCapMicroUsd: microUsd(100_000n),
        }),
        'BUDGET_EXCEEDED',
      );
      const zeroCapTrial = await startManifestTrial(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewerHr.result.principalId,
        idempotencyKey: 'trial-zero-cap-ok',
        manifestId: compiledZeroCap.result.manifestId,
        agentName: 'ZeroCap-Trial-Agent',
      });
      await evaluateManifest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluatorAudit.result.principalId,
        idempotencyKey: 'manifest-reject-from-trial',
        manifestId: compiledZeroCap.result.manifestId,
        decision: 'REJECT',
        expectedStateVersion: 2,
        rubricRef: 'rubric://rejected-trial',
      });
      await expectOpcErrorCode(
        transitionAgentLifecycle(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'activate-rejected-trial-agent-blocked',
          agentPrincipalId: zeroCapTrial.result.agentPrincipalId,
          targetLifecycle: 'ACTIVE',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Verify a clean DEPRECATED manifest with zero active bindings CAN retire cleanly (DEPRECATED -> RETIRED).
      await evaluateManifest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluatorAudit.result.principalId,
        idempotencyKey: 'm2-eval',
        manifestId: compiled2.result.manifestId,
        decision: 'PASS_TO_TRIAL',
        expectedStateVersion: 1,
        rubricRef: 'rubric://v2',
      });
      await activateManifest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: releaseApproverExec.result.principalId,
        idempotencyKey: 'm2-activate',
        manifestId: compiled2.result.manifestId,
        expectedStateVersion: 2,
      });
      await deprecateManifest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: releaseApproverExec.result.principalId,
        idempotencyKey: 'm2-deprecate',
        manifestId: compiled2.result.manifestId,
        expectedStateVersion: 3,
      });
      const retiredM2 = await retireManifest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: releaseApproverExec.result.principalId,
        idempotencyKey: 'm2-retire',
        manifestId: compiled2.result.manifestId,
        expectedStateVersion: 4,
      });
      expect(retiredM2.result.state).toBe('RETIRED');

      // Verify monotonic outbox events recorded HR lifecycle progression.
      const outboxRes = await pool.query<{ readonly event_type: string }>(
        `SELECT event_type
         FROM opc.outbox_event
         WHERE company_id = $1 AND event_type LIKE 'hr.%'
         ORDER BY stream_sequence ASC`,
        [seeded.companyId],
      );
      const hrEvents = outboxRes.rows.map((r) => r.event_type);
      expect(hrEvents).toContain('hr.blueprint.proposed');
      expect(hrEvents).toContain('hr.blueprint.reviewed');
      expect(hrEvents).toContain('hr.manifest.compiled');
      expect(hrEvents).toContain('hr.manifest.evaluated');
      expect(hrEvents).toContain('hr.manifest.trial_started');
      expect(hrEvents).toContain('hr.manifest.activated');
      expect(hrEvents).toContain('hr.manifest.deprecated');
      expect(hrEvents).toContain('hr.manifest.revoked');
      expect(hrEvents).toContain('hr.manifest.retired');
    });
  });

  it('blocks Evolution Firewall protected domains (with DENY audit), SoD collusion, auto-grant escalation, and dependency cycles', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Firewall Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-fw-1',
      });
      const bus = new CommandBus(pool);

      const orgTree = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'org-fw-1',
      });
      const { media, engineering, hr, audit } = orgTree.result.orgs;

      const author = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'fw-author',
        kind: 'human',
        name: 'FW-Author',
        orgId: hr.id,
        permissions: ['agent.lifecycle.manage', 'view.query', 'task.create'],
      });
      const reviewer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'fw-reviewer',
        kind: 'human',
        name: 'FW-Reviewer',
        orgId: hr.id,
        permissions: ['agent.lifecycle.manage', 'view.query'],
      });
      const compilerNoFinance = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'fw-compiler',
        kind: 'service',
        name: 'FW-Compiler',
        orgId: engineering.id,
        permissions: ['agent.lifecycle.manage', 'view.query', 'task.create'],
      });
      const evaluator = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'fw-evaluator',
        kind: 'human',
        name: 'FW-Evaluator',
        orgId: audit.id,
        permissions: ['agent.lifecycle.manage', 'view.query'],
      });

      // 1. Evolution Firewall blocks every protected domain & records immutable DENY audit entries.
      for (const [idx, domains] of [
        ['kernel'],
        ['authz_policy'],
        ['budget_ledger'],
        ['verifier_rubric'],
        ['holdout_dataset'],
        ['stop_recovery'],
        ['evolution_firewall'],
        ['packages/kernel/bus'],
        [],
      ].entries()) {
        await expectOpcErrorCode(
          proposeBlueprint(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: author.result.principalId,
            idempotencyKey: `fw-deny-domain-${idx}`,
            blueprintKey: `evil.domain.${idx}`,
            homeOrgId: media.id,
            roleRef: 'role://evil',
            missionRef: 'mission://evil',
            gapRationale: 'Attempt protected domain edit',
            costComparison: '0',
            requestedGrants: ['task.create'],
            allowedOperations: ['CreateTask'],
            touchedDomains: domains,
          }),
          'FORBIDDEN',
        );
      }

      await expectOpcErrorCode(
        proposeBlueprint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: author.result.principalId,
          idempotencyKey: 'fw-deny-flag',
          blueprintKey: 'evil.flag',
          homeOrgId: media.id,
          roleRef: 'role://evil',
          missionRef: 'mission://evil',
          gapRationale: 'Explicit protected flag',
          costComparison: '0',
          requestedGrants: ['task.create'],
          allowedOperations: ['CreateTask'],
          touchedDomains: ['media'],
          touchesProtectedFlag: true,
        }),
        'FORBIDDEN',
      );

      const denyAuditRes = await pool.query<{ readonly cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM opc.audit_log
         WHERE company_id = $1 AND decision = 'DENY' AND target_type = 'agent_blueprint_version'`,
        [seeded.companyId],
      );
      expect(Number(denyAuditRes.rows[0]?.cnt)).toBeGreaterThanOrEqual(10);

      // 2. Zero auto-grant: ungranted finance permission (`usage.settle`) & forbidden governance grants (`company.quota.set`) rejected FORBIDDEN.
      const bpFinance = await proposeBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: author.result.principalId,
        idempotencyKey: 'fw-bp-finance',
        blueprintKey: 'media.self_settler',
        homeOrgId: media.id,
        roleRef: 'role://media/settler',
        missionRef: 'mission://media/settle',
        gapRationale: 'Sneaky finance permission',
        costComparison: '0',
        requestedGrants: ['usage.settle'],
        allowedOperations: ['SettleUsage'],
        touchedDomains: ['media'],
      });
      await reviewBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'fw-rev-finance',
        blueprintId: bpFinance.result.blueprintId,
        decision: 'APPROVE',
        expectedStateVersion: 1,
      });

      const grantCountBefore = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.grant_record WHERE company_id = $1',
        [seeded.companyId],
      );

      await expectOpcErrorCode(
        compileManifest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: compilerNoFinance.result.principalId,
          idempotencyKey: 'fw-compile-finance-fail',
          blueprintId: bpFinance.result.blueprintId,
        }),
        'FORBIDDEN',
      );

      // Even founder cannot compile a blueprint requesting `company.quota.set` or `agent.lifecycle.manage`.
      const bpQuotaEscalation = await proposeBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: author.result.principalId,
        idempotencyKey: 'fw-bp-quota',
        blueprintKey: 'media.quota_raiser',
        homeOrgId: media.id,
        roleRef: 'role://media/quota',
        missionRef: 'mission://media/quota',
        gapRationale: 'Try to raise max_agents',
        costComparison: '0',
        requestedGrants: ['company.quota.set'],
        allowedOperations: ['SetQuotaPolicy'],
        touchedDomains: ['media'],
      });
      await reviewBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'fw-rev-quota',
        blueprintId: bpQuotaEscalation.result.blueprintId,
        decision: 'APPROVE',
        expectedStateVersion: 1,
      });
      await expectOpcErrorCode(
        compileManifest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'fw-compile-quota-fail',
          blueprintId: bpQuotaEscalation.result.blueprintId,
        }),
        'FORBIDDEN',
      );

      // Regression #4: Even founder cannot compile a blueprint requesting `audit.read_all` or non-agent-eligible permissions (`action.approve`, etc.).
      const bpAuditReadAll = await proposeBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: author.result.principalId,
        idempotencyKey: 'fw-bp-audit-read-all',
        blueprintKey: 'media.audit_snooper',
        homeOrgId: media.id,
        roleRef: 'role://media/snooper',
        missionRef: 'mission://media/snoop',
        gapRationale: 'Attempt cross-principal audit.read_all escalation',
        costComparison: '0',
        requestedGrants: ['audit.read_all', 'action.approve'],
        allowedOperations: ['QueryAuthorizedView'],
        touchedDomains: ['media'],
      });
      await reviewBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'fw-rev-audit-read-all',
        blueprintId: bpAuditReadAll.result.blueprintId,
        decision: 'APPROVE',
        expectedStateVersion: 1,
      });
      await expectOpcErrorCode(
        compileManifest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'fw-compile-audit-read-all-fail',
          blueprintId: bpAuditReadAll.result.blueprintId,
        }),
        'FORBIDDEN',
      );
      const auditDenyRes = await pool.query<{ readonly reason: string }>(
        `SELECT reason
         FROM opc.audit_log
         WHERE company_id = $1
           AND decision = 'DENY'
           AND target_type = 'agent_manifest_version'
           AND metadata_json @> '{"action":"compile_manifest"}'::jsonb
           AND reason LIKE '%audit.read_all%'`,
        [seeded.companyId],
      );
      expect(auditDenyRes.rows.length).toBeGreaterThanOrEqual(1);

      const grantCountAfter = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.grant_record WHERE company_id = $1',
        [seeded.companyId],
      );
      expect(grantCountAfter.rows[0]?.cnt).toBe(grantCountBefore.rows[0]?.cnt);

      // 3. Circular dependency and missing dependency rejected VALIDATION_ERROR.
      const bpCyclic = await proposeBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: author.result.principalId,
        idempotencyKey: 'fw-bp-cyclic',
        blueprintKey: 'media.cyclic',
        homeOrgId: media.id,
        roleRef: 'role://media/cyclic',
        missionRef: 'mission://media/cyclic',
        gapRationale: 'Cyclic deps',
        costComparison: '0',
        requestedGrants: ['task.create'],
        allowedOperations: ['CreateTask'],
        dependencies: [
          { id: 'mod-a', version: '1.0.0', dependsOn: ['mod-b'] },
          { id: 'mod-b', version: '1.0.0', dependsOn: ['mod-a'] },
        ],
        touchedDomains: ['media'],
      });
      await reviewBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'fw-rev-cyclic',
        blueprintId: bpCyclic.result.blueprintId,
        decision: 'APPROVE',
        expectedStateVersion: 1,
      });
      await expectOpcErrorCode(
        compileManifest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: compilerNoFinance.result.principalId,
          idempotencyKey: 'fw-compile-cyclic',
          blueprintId: bpCyclic.result.blueprintId,
        }),
        'VALIDATION_ERROR',
      );

      const bpMissingDep = await proposeBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: author.result.principalId,
        idempotencyKey: 'fw-bp-missing-dep',
        blueprintKey: 'media.missing_dep',
        homeOrgId: media.id,
        roleRef: 'role://media/missing_dep',
        missionRef: 'mission://media/missing_dep',
        gapRationale: 'Missing dependency target',
        costComparison: '0',
        requestedGrants: ['task.create'],
        allowedOperations: ['CreateTask'],
        dependencies: [{ id: 'mod-a', version: '1.0.0', dependsOn: ['non-existent-mod'] }],
        touchedDomains: ['media'],
      });
      await reviewBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'fw-rev-missing-dep',
        blueprintId: bpMissingDep.result.blueprintId,
        decision: 'APPROVE',
        expectedStateVersion: 1,
      });
      await expectOpcErrorCode(
        compileManifest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: compilerNoFinance.result.principalId,
          idempotencyKey: 'fw-compile-missing-dep',
          blueprintId: bpMissingDep.result.blueprintId,
        }),
        'VALIDATION_ERROR',
      );

      // 4. Separation of Duties: self-review, self-evaluate, and 2-party collusion on activateManifest.
      const bpClean = await proposeBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: author.result.principalId,
        idempotencyKey: 'fw-bp-clean',
        blueprintKey: 'media.clean',
        homeOrgId: media.id,
        roleRef: 'role://media/clean',
        missionRef: 'mission://media/clean',
        gapRationale: 'Clean worker',
        costComparison: '0',
        requestedGrants: ['task.create'],
        allowedOperations: ['CreateTask'],
        touchedDomains: ['media'],
      });

      // Self-review blocked.
      await expectOpcErrorCode(
        reviewBlueprint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: author.result.principalId,
          idempotencyKey: 'fw-self-review',
          blueprintId: bpClean.result.blueprintId,
          decision: 'APPROVE',
          expectedStateVersion: 1,
        }),
        'SEPARATION_OF_DUTIES_VIOLATION',
      );

      await reviewBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'fw-valid-review',
        blueprintId: bpClean.result.blueprintId,
        decision: 'APPROVE',
        expectedStateVersion: 1,
      });

      // AuthorizedGrants narrowing check: requesting task.create when authorizedGrants omits it fails FORBIDDEN.
      await expectOpcErrorCode(
        compileManifest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: compilerNoFinance.result.principalId,
          idempotencyKey: 'fw-narrow-fail',
          blueprintId: bpClean.result.blueprintId,
          authorizedGrants: ['view.query'],
        }),
        'FORBIDDEN',
      );

      const manifestClean = await compileManifest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: compilerNoFinance.result.principalId,
        idempotencyKey: 'fw-compile-clean',
        blueprintId: bpClean.result.blueprintId,
      });

      // Self-evaluate by author or compiler blocked.
      await expectOpcErrorCode(
        evaluateManifest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: author.result.principalId,
          idempotencyKey: 'fw-self-eval-author',
          manifestId: manifestClean.result.manifestId,
          decision: 'PASS_TO_TRIAL',
          expectedStateVersion: 1,
          rubricRef: 'rubric://clean',
        }),
        'SEPARATION_OF_DUTIES_VIOLATION',
      );
      await expectOpcErrorCode(
        evaluateManifest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: compilerNoFinance.result.principalId,
          idempotencyKey: 'fw-self-eval-compiler',
          manifestId: manifestClean.result.manifestId,
          decision: 'PASS_TO_TRIAL',
          expectedStateVersion: 1,
          rubricRef: 'rubric://clean',
        }),
        'SEPARATION_OF_DUTIES_VIOLATION',
      );

      await evaluateManifest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        idempotencyKey: 'fw-valid-eval',
        manifestId: manifestClean.result.manifestId,
        decision: 'PASS_TO_TRIAL',
        expectedStateVersion: 1,
        rubricRef: 'rubric://clean',
      });

      // 2-party collusion on activateManifest (approver == author, compiler, or evaluator) all fail!
      for (const [label, colluderId] of [
        ['author', author.result.principalId],
        ['compiler', compilerNoFinance.result.principalId],
        ['evaluator', evaluator.result.principalId],
      ] as const) {
        await expectOpcErrorCode(
          activateManifest(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: colluderId,
            idempotencyKey: `fw-collude-${label}`,
            manifestId: manifestClean.result.manifestId,
            expectedStateVersion: 2,
          }),
          'SEPARATION_OF_DUTIES_VIOLATION',
        );
      }

      // Release approver lacking `task.create` cannot grant `task.create` on activation (`FORBIDDEN`, no escalation).
      await expectOpcErrorCode(
        activateManifest(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          idempotencyKey: 'fw-approver-missing-grant',
          manifestId: manifestClean.result.manifestId,
          expectedStateVersion: 2,
        }),
        'FORBIDDEN',
      );
    });
  });

  it('enforces atomic headcount concurrency QTA-G01 across dual PG connections and counts SUSPENDED agents toward max_agents', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Headcount Race Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: {
          maxAgents: 2,
          maxRequests: 10,
          maxQueued: 20,
          maxWaitMs: 5_000,
        },
        idempotencyKey: 'boot-race-1',
      });
      const bus1 = new CommandBus(pool);
      const pool2 = clonePgPool(pool);
      const bus2 = new CommandBus(pool2);

      try {
        const orgTree = await installInitialOrgBlueprint(bus1, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'race-org-1',
        });
        const { media, engineering, hr, audit } = orgTree.result.orgs;

        // Occupy 1 seat with an agent and suspend it -> SUSPENDED agent STILL occupies 1 headcount seat!
        const existingAgent = await createPrincipal(bus1, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'race-agent-1',
          kind: 'agent',
          name: 'Suspended-Seat-Holder',
          orgId: media.id,
          permissions: ['view.query'],
        });
        await transitionAgentLifecycle(bus1, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'race-suspend-1',
          agentPrincipalId: existingAgent.result.principalId,
          targetLifecycle: 'SUSPENDED',
        });

        const author = await createPrincipal(bus1, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'race-author',
          kind: 'human',
          name: 'Race-Author',
          orgId: hr.id,
          permissions: ['agent.lifecycle.manage'],
        });
        const reviewer = await createPrincipal(bus1, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'race-reviewer',
          kind: 'human',
          name: 'Race-Reviewer',
          orgId: hr.id,
          permissions: ['agent.lifecycle.manage'],
        });
        const compiler = await createPrincipal(bus1, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'race-compiler',
          kind: 'service',
          name: 'Race-Compiler',
          orgId: engineering.id,
          permissions: ['agent.lifecycle.manage', 'view.query'],
        });
        const evaluator = await createPrincipal(bus1, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'race-evaluator',
          kind: 'human',
          name: 'Race-Evaluator',
          orgId: audit.id,
          permissions: ['agent.lifecycle.manage'],
        });

        const bp = await proposeBlueprint(bus1, {
          companyId: seeded.companyId,
          actorPrincipalId: author.result.principalId,
          idempotencyKey: 'race-bp',
          blueprintKey: 'media.racer',
          homeOrgId: media.id,
          roleRef: 'role://media/racer',
          missionRef: 'mission://media/race',
          gapRationale: 'Seat concurrency check',
          costComparison: '0',
          requestedGrants: ['view.query'],
          allowedOperations: ['QueryAuthorizedView'],
          touchedDomains: ['media'],
        });
        await reviewBlueprint(bus1, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          idempotencyKey: 'race-rev',
          blueprintId: bp.result.blueprintId,
          decision: 'APPROVE',
          expectedStateVersion: 1,
        });
        const manifest = await compileManifest(bus1, {
          companyId: seeded.companyId,
          actorPrincipalId: compiler.result.principalId,
          idempotencyKey: 'race-compile',
          blueprintId: bp.result.blueprintId,
        });
        await evaluateManifest(bus1, {
          companyId: seeded.companyId,
          actorPrincipalId: evaluator.result.principalId,
          idempotencyKey: 'race-eval',
          manifestId: manifest.result.manifestId,
          decision: 'PASS_TO_TRIAL',
          expectedStateVersion: 1,
          rubricRef: 'rubric://race',
        });

        // Two concurrent startManifestTrial calls across two connections compete for the 2nd (final) seat!
        const [r1, r2] = await Promise.allSettled([
          startManifestTrial(bus1, {
            companyId: seeded.companyId,
            actorPrincipalId: reviewer.result.principalId,
            idempotencyKey: 'race-trial-1',
            manifestId: manifest.result.manifestId,
            agentName: 'Racer-1',
          }),
          startManifestTrial(bus2, {
            companyId: seeded.companyId,
            actorPrincipalId: reviewer.result.principalId,
            idempotencyKey: 'race-trial-2',
            manifestId: manifest.result.manifestId,
            agentName: 'Racer-2',
          }),
        ]);

        const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
        const rejected = [r1, r2].filter((r) => r.status === 'rejected');
        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        const rejErr = (rejected[0] as PromiseRejectedResult).reason;
        expect(rejErr).toBeInstanceOf(OpcError);
        expect((rejErr as OpcError).code).toBe('QUOTA_EXCEEDED');

        const headcountRes = await pool.query<{ readonly cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM opc.principal
           WHERE company_id = $1 AND kind = 'agent' AND agent_lifecycle <> 'RETIRED'`,
          [seeded.companyId],
        );
        expect(headcountRes.rows[0]?.cnt).toBe('2');

        // Retiring the suspended agent frees 1 seat so Racer-2 can now start trial.
        await transitionAgentLifecycle(bus1, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'race-retire-suspended',
          agentPrincipalId: existingAgent.result.principalId,
          targetLifecycle: 'RETIRED',
        });
        const retryTrial = await startManifestTrial(bus1, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          idempotencyKey: 'race-trial-after-retire',
          manifestId: manifest.result.manifestId,
          agentName: 'Racer-After-Retire',
        });
        expect(retryTrial.result.agentLifecycle).toBe('CREATED');
      } finally {
        await pool2.end();
      }
    });
  });

  it('blocks retirement across all 7 blocker categories, succeeds after draining, and preserves post-retirement/post-stop SettleUsage & ReconcileFact', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Safe Retirement Corp',
        capMicroUsd: microUsd(30_000_000n),
        quotaPolicy: {
          maxAgents: 2,
          maxRequests: 10,
          maxQueued: 20,
          maxWaitMs: 5_000,
        },
        idempotencyKey: 'boot-ret-1',
      });
      const bus = new CommandBus(pool);

      const orgTree = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ret-org-1',
      });
      const { media, engineering, finance, audit } = orgTree.result.orgs;

      // Setup roles: financeHuman, reconcilerHuman, agentA (with token), agentB.
      const financeHuman = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ret-finance',
        kind: 'human',
        name: 'Finance-Controller',
        orgId: finance.id,
        permissions: ['usage.settle', 'view.query'],
      });
      const reconcilerHuman = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ret-reconciler',
        kind: 'human',
        name: 'Audit-Reconciler',
        orgId: audit.id,
        permissions: ['action.reconcile', 'view.query'],
      });
      const agentA = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ret-agent-a',
        kind: 'agent',
        name: 'Retiring-Agent-A',
        orgId: media.id,
        issueApiToken: true,
        permissions: [
          'task.create',
          'task.transition',
          'step.claim',
          'step.result.submit',
          'action.prepare',
          'action.commit',
          'org.request.route',
          'view.query',
        ],
      });
      const agentB = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ret-agent-b',
        kind: 'agent',
        name: 'Successor-Agent-B',
        orgId: engineering.id,
        permissions: [
          'task.create',
          'task.transition',
          'step.claim',
          'step.result.submit',
          'action.prepare',
          'action.commit',
          'org.request.route',
          'view.query',
        ],
      });

      const agentAToken = agentA.result.apiToken!;
      expect(await resolveBearerToken(pool, agentAToken)).not.toBeNull();

      // Open envelope owned by agentA so unsettledCosts tracks its reservations.
      const agentEnv = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        accountId: seeded.budgetAccountId,
        ownerPrincipalId: agentA.result.principalId,
        orgId: media.id,
        label: 'AgentA Envelope',
        capMicroUsd: microUsd(5_000_000n),
        idempotencyKey: 'ret-env-a',
      });

      // 1. Open task + active lease held by agentA.
      const prodTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentA.result.principalId,
        orgId: media.id,
        title: 'Producer task by Agent A',
        envelopeId: agentEnv.result.envelopeId,
        steps: [{ stepKey: 'dispatch-step', title: 'Dispatch external call' }],
        idempotencyKey: 'ret-task-prod',
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentA.result.principalId,
        taskId: prodTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: prodTask.result.version,
        idempotencyKey: 'ret-task-prod-ready',
      });
      const claimA = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentA.result.principalId,
        stepId: prodTask.result.steps[0]!.stepId,
        idempotencyKey: 'ret-claim-a',
      });

      // 2. Consumer task owned by agentB subscribed to agentA's producer task (`activeConsumers`).
      const consTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentB.result.principalId,
        orgId: engineering.id,
        title: 'Consumer task waiting on Agent A',
        steps: [{ stepKey: 'consume', title: 'Consume' }],
        idempotencyKey: 'ret-task-cons',
      });
      const consumerSub = await subscribeConsumer(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentB.result.principalId,
        producerTaskId: prodTask.result.taskId,
        consumerTaskId: consTask.result.taskId,
        consumerOrgId: engineering.id,
        consumerPrincipalId: agentB.result.principalId,
        idempotencyKey: 'ret-sub-1',
      });

      // 3. Unreleased request ticket (`agent_request_ticket` RESERVED -> `unreleasedResources`),
      //    reservation (`HELD -> AT_RISK` -> `unsettledCosts`), and `UNKNOWN` dispatch_attempt (`unresolvedEffects`).
      const ticket = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentA.result.principalId,
        taskId: prodTask.result.taskId,
        stepId: claimA.result.stepId,
        runId: claimA.result.runId,
        leaseId: claimA.result.leaseId,
        requestKind: 'http.post',
        requestKey: 'ret-req-1',
        idempotencyKey: 'ret-ticket-1',
      });
      const reservation = await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        envelopeId: agentEnv.result.envelopeId,
        principalId: agentA.result.principalId,
        taskId: prodTask.result.taskId,
        stepId: claimA.result.stepId,
        amountMicroUsd: microUsd(400_000n),
        idempotencyKey: 'ret-reserve-1',
      });
      const prepared = await prepareAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentA.result.principalId,
        taskId: prodTask.result.taskId,
        stepId: claimA.result.stepId,
        runId: claimA.result.runId,
        capabilityRef: 'media.publish',
        businessKey: 'ret-biz-1',
        params: { targetRef: 'https://api.example.com/publish', postId: 'p1' },
        reservationId: reservation.result.reservationId,
        estimatedCostMicroUsd: microUsd(400_000n),
        requiresApproval: true,
        idempotencyKey: 'ret-prepare-1',
      });
      const approvedAction = await approveAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        actionIntentId: prepared.result.actionIntentId,
        approvalId: prepared.result.approvalId!,
        expectedParamsHash: prepared.result.paramsHash,
        idempotencyKey: 'ret-approve-1',
      });
      const committed = await commitAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentA.result.principalId,
        actionIntentId: prepared.result.actionIntentId,
        leaseId: claimA.result.leaseId,
        fencingEpoch: claimA.result.fencingEpoch,
        approvalId: approvedAction.result.approvalId,
        ticketId: ticket.result.ticketId,
        idempotencyKey: 'ret-commit-1',
      });
      await markTicketHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentA.result.principalId,
        ticketId: ticket.result.ticketId,
        leaseId: claimA.result.leaseId,
        fencingEpoch: claimA.result.fencingEpoch,
        idempotencyKey: 'ret-ticket-handoff-1',
      });
      await markAttemptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentA.result.principalId,
        dispatchAttemptId: committed.result.dispatchAttemptId,
        leaseId: claimA.result.leaseId,
        fencingEpoch: claimA.result.fencingEpoch,
        idempotencyKey: 'ret-handoff-1',
      });
      await recordAttemptOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentA.result.principalId,
        dispatchAttemptId: committed.result.dispatchAttemptId,
        leaseId: claimA.result.leaseId,
        fencingEpoch: claimA.result.fencingEpoch,
        outcome: 'UNKNOWN',
        errorDetail: 'Gateway timeout before response',
        idempotencyKey: 'ret-outcome-unknown-1',
      });

      // 4. Untransferred responsibility: child org owned by agentA + service_contract maintained by agentA + proposed handoff.
      const subOrg = await createOrganization(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        parentOrgId: media.id,
        name: 'Media-SubTeam',
        ownerPrincipalId: agentA.result.principalId,
        idempotencyKey: 'ret-suborg-1',
      });
      const svc = await registerServiceContract(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: subOrg.result.id,
        capabilityRef: 'media.sub.render',
        version: 1,
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        requiredGrants: ['view.query'],
        dataReturnScope: ['summary'],
        costModel: { baseMicroUsd: '100' },
        maintenanceOwnerId: agentA.result.principalId,
        idempotencyKey: 'ret-svc-1',
      });
      const handoff = await prepareHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentA.result.principalId,
        taskId: prodTask.result.taskId,
        newOwnerId: agentB.result.principalId,
        packageRef: 'pkg://ret-handoff-1',
        packagePayload: { step: 'dispatch-step' },
        idempotencyKey: 'ret-prepare-handoff-1',
      });

      // Inspect readiness across all 7 categories (with unknownDependencies = 2).
      const readinessBlocked = await inspectRetirementReadiness(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        agentPrincipalId: agentA.result.principalId,
        unknownDependencies: 2,
      });
      expect(readinessBlocked.result.ready).toBe(false);
      expect(readinessBlocked.result.blockingCategories).toEqual([
        'activeConsumers',
        'unresolvedEffects',
        'openObligations',
        'unreleasedResources',
        'unsettledCosts',
        'untransferredResponsibilities',
        'unknownDependencies',
      ]);
      expect(readinessBlocked.result.counts).toEqual({
        activeConsumers: 1,
        unresolvedEffects: 1,
        openObligations: 2, // 1 open task + 1 open step assigned to agentA
        unreleasedResources: 2, // 1 active lease + 1 RESERVED ticket
        unsettledCosts: 1, // 1 AT_RISK reservation
        untransferredResponsibilities: 3, // 1 open handoff + 1 active org + 1 active service_contract
        unknownDependencies: 2,
      });

      // Cannot jump directly ACTIVE -> RETIRED.
      await expectOpcErrorCode(
        transitionAgentLifecycle(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'ret-direct-from-active',
          agentPrincipalId: agentA.result.principalId,
          targetLifecycle: 'RETIRED',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Suspend agentA -> active lease fenced immediately, active=false, still holds seat!
      const suspendedA = await transitionAgentLifecycle(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ret-suspend-a',
        agentPrincipalId: agentA.result.principalId,
        targetLifecycle: 'SUSPENDED',
        reason: 'Preparing for retirement',
      });
      expect(suspendedA.result.agentLifecycle).toBe('SUSPENDED');
      expect(suspendedA.result.active).toBe(false);
      expect(suspendedA.result.revokedLeaseIds).toContain(claimA.result.leaseId);

      // Attempting RETIRED while blockers remain fails CONFLICT_CAS with exact blockingCategories!
      const retireErr = await expectOpcErrorCode(
        transitionAgentLifecycle(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'ret-blocked-1',
          agentPrincipalId: agentA.result.principalId,
          targetLifecycle: 'RETIRED',
          unknownDependencies: 1,
        }),
        'CONFLICT_CAS',
      );
      expect(retireErr.details?.blocked).toBe(true);
      expect(retireErr.details?.blockingCategories).toEqual([
        'activeConsumers',
        'unresolvedEffects',
        'openObligations',
        'unreleasedResources',
        'unsettledCosts',
        'untransferredResponsibilities',
        'unknownDependencies',
      ]);

      // Drain all blockers cleanly:
      // a) Independent reconciler resolves UNKNOWN dispatch attempt -> clears unresolvedEffects.
      await reconcileFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reconcilerHuman.result.principalId,
        dispatchAttemptId: committed.result.dispatchAttemptId,
        resolvedAttemptStatus: 'EFFECT_CONFIRMED',
        resolvedIntentStatus: 'SUCCEEDED',
        evidenceRef: 'receipt://provider-ok-1',
        providerAccount: 'provider-media',
        receiptKey: 'ret-receipt-1',
        idempotencyKey: 'ret-reconcile-1',
      });

      // b) Independent finance settles AT_RISK reservation -> clears unsettledCosts.
      const initialSettle = await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeHuman.result.principalId,
        envelopeId: agentEnv.result.envelopeId,
        reservationId: reservation.result.reservationId,
        providerAccount: 'provider-media',
        billLine: 'line-media-001',
        amountMicroUsd: microUsd(350_000n),
        taskId: prodTask.result.taskId,
        stepId: claimA.result.stepId,
        principalId: agentA.result.principalId,
        idempotencyKey: 'ret-settle-1',
      });
      expect(initialSettle.result.reservationStatus).toBe('SETTLED');

      // c) Release gateway request ticket -> clears unreleasedResources.
      await releaseOrObserveTicket(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        ticketId: ticket.result.ticketId,
        outcome: 'RELEASED',
        evidenceRef: 'ticket-done',
        idempotencyKey: 'ret-release-ticket-1',
      });

      // d) Detach consumer subscription -> clears activeConsumers.
      await detachConsumer(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentB.result.principalId,
        subscriptionId: consumerSub.result.subscriptionId,
        idempotencyKey: 'ret-detach-consumer-1',
      });

      // e) Accept & commit handoff to agentB, and have agentB claim/complete the step -> clears openObligations & handoff.
      await acceptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentB.result.principalId,
        handoffId: handoff.result.handoffId,
        acceptanceRef: 'accept://b-takes-over',
        idempotencyKey: 'ret-accept-handoff-1',
      });
      await commitHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentB.result.principalId,
        handoffId: handoff.result.handoffId,
        idempotencyKey: 'ret-commit-handoff-1',
      });
      await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentB.result.principalId,
        stepId: prodTask.result.steps[0]!.stepId,
        idempotencyKey: 'ret-claim-b',
      });

      // f) Transfer org & service_contract ownership away from agentA (via kernel SQL or founder update, since org owner reassignment is administrative).
      await pool.query(
        `UPDATE opc.organization
         SET owner_principal_id = $3, version = version + 1
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, subOrg.result.id, agentB.result.principalId],
      );
      await pool.query(
        `UPDATE opc.service_contract
         SET maintenance_owner_id = $3
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, svc.result.serviceContractId, agentB.result.principalId],
      );

      // Inspect readiness again -> ready: true!
      const readinessClear = await inspectRetirementReadiness(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        agentPrincipalId: agentA.result.principalId,
      });
      expect(readinessClear.result.ready).toBe(true);
      expect(readinessClear.result.totalBlockers).toBe(0);

      // Retire agentA cleanly!
      const retiredA = await transitionAgentLifecycle(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ret-final-retire-a',
        agentPrincipalId: agentA.result.principalId,
        targetLifecycle: 'RETIRED',
        reason: 'All obligations cleanly transferred and settled',
      });
      expect(retiredA.result.agentLifecycle).toBe('RETIRED');
      expect(retiredA.result.active).toBe(false);

      // Retired agent's token is revoked, cannot claim steps, and cannot leave RETIRED (domain OR PG trigger!).
      expect(await resolveBearerToken(pool, agentAToken)).toBeNull();
      await expectOpcErrorCode(
        claimStep(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agentA.result.principalId,
          stepId: prodTask.result.steps[0]!.stepId,
          idempotencyKey: 'retired-claim-fail',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        transitionAgentLifecycle(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'retired-reactivate-fail',
          agentPrincipalId: agentA.result.principalId,
          targetLifecycle: 'ACTIVE',
        }),
        'INVALID_STATE_TRANSITION',
      );
      let triggerErr: { code?: string } | undefined;
      try {
        await pool.query(
          `UPDATE opc.principal
           SET agent_lifecycle = 'ACTIVE', active = true
           WHERE company_id = $1 AND id = $2`,
          [seeded.companyId, agentA.result.principalId],
        );
      } catch (err) {
        triggerErr = err as { code?: string };
      }
      expect(triggerErr?.code).toBe('P0001');

      // Headcount seat is freed (`maxAgents: 2`, now only `agentB` occupies 1 seat -> new agent admitted!).
      const replacementAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ret-replacement',
        kind: 'agent',
        name: 'Replacement-Agent-C',
        orgId: media.id,
        issueApiToken: true,
        permissions: ['view.query'],
      });
      expect(replacementAgent.result.agentLifecycle).toBe('ACTIVE');

      // Verify QUARANTINED -> SUSPENDED -> ACTIVE containment flow on replacementAgent before StopCompany.
      const quarC = await transitionAgentLifecycle(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ret-quarantine-c',
        agentPrincipalId: replacementAgent.result.principalId,
        targetLifecycle: 'QUARANTINED',
        reason: 'Containment check',
      });
      expect(quarC.result.agentLifecycle).toBe('QUARANTINED');
      expect(quarC.result.active).toBe(false);
      expect(quarC.result.revokedTokenCount).toBe(1);
      expect(await resolveBearerToken(pool, replacementAgent.result.apiToken!)).toBeNull();

      const unquarC = await transitionAgentLifecycle(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ret-unquarantine-c',
        agentPrincipalId: replacementAgent.result.principalId,
        targetLifecycle: 'SUSPENDED',
        reason: 'Cleared quarantine to suspended',
      });
      expect(unquarC.result.agentLifecycle).toBe('SUSPENDED');
      expect(unquarC.result.active).toBe(false);

      // Set up an UNKNOWN attempt on agentB before StopCompany so we also prove ReconcileFact succeeds AFTER StopCompany & agentA retirement!
      const taskB = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentB.result.principalId,
        orgId: engineering.id,
        title: 'Task B for post-stop reconciliation',
        steps: [{ stepKey: 'b1', title: 'B1' }],
        idempotencyKey: 'ret-task-b',
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentB.result.principalId,
        taskId: taskB.result.taskId,
        targetStatus: 'READY',
        expectedVersion: taskB.result.version,
        idempotencyKey: 'ret-task-b-ready',
      });
      const claimB = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentB.result.principalId,
        stepId: taskB.result.steps[0]!.stepId,
        idempotencyKey: 'ret-claim-b-2',
      });
      const prepB = await prepareAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentB.result.principalId,
        taskId: taskB.result.taskId,
        stepId: claimB.result.stepId,
        runId: claimB.result.runId,
        capabilityRef: 'eng.deploy',
        businessKey: 'ret-biz-b1',
        params: { targetRef: 'https://deploy.example.com/1' },
        requiresApproval: false,
        idempotencyKey: 'ret-prep-b1',
      });
      const commitB = await commitAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentB.result.principalId,
        actionIntentId: prepB.result.actionIntentId,
        leaseId: claimB.result.leaseId,
        fencingEpoch: claimB.result.fencingEpoch,
        idempotencyKey: 'ret-commit-b1',
      });
      await markAttemptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentB.result.principalId,
        dispatchAttemptId: commitB.result.dispatchAttemptId,
        leaseId: claimB.result.leaseId,
        fencingEpoch: claimB.result.fencingEpoch,
        idempotencyKey: 'ret-handoff-b1',
      });
      await recordAttemptOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentB.result.principalId,
        dispatchAttemptId: commitB.result.dispatchAttemptId,
        leaseId: claimB.result.leaseId,
        fencingEpoch: claimB.result.fencingEpoch,
        outcome: 'UNKNOWN',
        idempotencyKey: 'ret-unknown-b1',
      });

      // Trigger emergency StopCompany!
      await stopCompany(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ret-stop-company',
        reason: 'Post-retirement stop check',
      });

      // Even AFTER agentA is RETIRED AND AFTER StopCompany:
      // 1) Finance SettleUsage (late billing + correctionOf credit) against agentA's envelope/task/principal succeeds!
      const postStopCorrection = await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeHuman.result.principalId,
        envelopeId: agentEnv.result.envelopeId,
        reservationId: reservation.result.reservationId,
        providerAccount: 'provider-media',
        billLine: 'line-media-001-credit',
        amountMicroUsd: microUsd(-50_000n),
        correctionOf: initialSettle.result.usageEntryId,
        taskId: prodTask.result.taskId,
        stepId: claimA.result.stepId,
        principalId: agentA.result.principalId,
        idempotencyKey: 'ret-post-stop-correction',
      });
      expect(postStopCorrection.result.amountMicroUsd).toBe('-50000');

      const postStopLateCharge = await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeHuman.result.principalId,
        envelopeId: agentEnv.result.envelopeId,
        providerAccount: 'provider-media',
        billLine: 'line-media-002-late',
        amountMicroUsd: microUsd(25_000n),
        taskId: prodTask.result.taskId,
        principalId: agentA.result.principalId,
        idempotencyKey: 'ret-post-stop-late',
      });
      expect(postStopLateCharge.result.amountMicroUsd).toBe('25000');

      // 2) Reconciler ReconcileFact succeeds after StopCompany!
      const postStopReconcile = await reconcileFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reconcilerHuman.result.principalId,
        dispatchAttemptId: commitB.result.dispatchAttemptId,
        resolvedAttemptStatus: 'NO_EFFECT',
        resolvedIntentStatus: 'FAILED',
        evidenceRef: 'receipt://post-stop-no-effect',
        providerAccount: 'provider-eng',
        receiptKey: 'ret-receipt-b1',
        idempotencyKey: 'ret-post-stop-reconcile',
      });
      expect(postStopReconcile.result.attemptStatus).toBe('NO_EFFECT');

      // 3) Audit, usage, and command receipt history for retired agentA remain intact.
      const auditCountRes = await pool.query<{ readonly cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM opc.audit_log
         WHERE company_id = $1 AND principal_id = $2`,
        [seeded.companyId, agentA.result.principalId],
      );
      expect(Number(auditCountRes.rows[0]?.cnt)).toBeGreaterThan(0);

      const usageCountRes = await pool.query<{ readonly cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM opc.usage_entry
         WHERE company_id = $1 AND principal_id = $2`,
        [seeded.companyId, agentA.result.principalId],
      );
      expect(Number(usageCountRes.rows[0]?.cnt)).toBe(3);

      // Verify ManageAgentLifecycle is blocked while company is stopped.
      await expectOpcErrorCode(
        transitionAgentLifecycle(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'ret-quarantine-while-stopped',
          agentPrincipalId: agentB.result.principalId,
          targetLifecycle: 'QUARANTINED',
        }),
        'COMPANY_STOPPED',
      );
    });
  });

  it('supports manifest-bound QUARANTINED->SUSPENDED->ACTIVE recovery, excludes LOST steps from retirement blockers, normalizes touchedDomains, and compiles deterministically by code units', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'HR Fix Wave Corp',
        capMicroUsd: microUsd(30_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-hr-fixwave',
      });
      const bus = new CommandBus(pool);

      const orgTree = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'org-hr-fixwave',
      });
      const { executive, media, engineering, hr, audit } = orgTree.result.orgs;

      const author = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'fw-author-hr',
        kind: 'human',
        name: 'FW-Author',
        orgId: hr.id,
        permissions: ['agent.lifecycle.manage', 'view.query'],
      });
      const reviewer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'fw-reviewer-hr',
        kind: 'human',
        name: 'FW-Reviewer',
        orgId: hr.id,
        permissions: ['agent.lifecycle.manage', 'view.query'],
      });
      const compiler = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'fw-compiler-eng',
        kind: 'service',
        name: 'FW-Compiler',
        orgId: engineering.id,
        permissions: [
          'agent.lifecycle.manage',
          'view.query',
          'task.create',
          'task.transition',
          'step.claim',
        ],
      });
      const evaluator = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'fw-evaluator-audit',
        kind: 'human',
        name: 'FW-Evaluator',
        orgId: audit.id,
        permissions: ['agent.lifecycle.manage', 'view.query'],
      });
      const approver = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'fw-approver-exec',
        kind: 'human',
        name: 'FW-Approver',
        orgId: executive.id,
        permissions: [
          'agent.lifecycle.manage',
          'view.query',
          'task.create',
          'task.transition',
          'step.claim',
        ],
      });

      // Blank touchedDomains rejected VALIDATION_ERROR; hyphenated protected domain rejected FORBIDDEN.
      await expectOpcErrorCode(
        proposeBlueprint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: author.result.principalId,
          idempotencyKey: 'fw-bp-blank-domain',
          blueprintKey: 'media.blank_domain',
          homeOrgId: media.id,
          roleRef: 'role://media/worker',
          missionRef: 'mission://media/work',
          gapRationale: 'Blank domain check',
          costComparison: '0',
          requestedGrants: ['task.create'],
          allowedOperations: ['CreateTask'],
          touchedDomains: ['   '],
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        proposeBlueprint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: author.result.principalId,
          idempotencyKey: 'fw-bp-hyphen-protected',
          blueprintKey: 'media.hyphen_protected',
          homeOrgId: media.id,
          roleRef: 'role://media/worker',
          missionRef: 'mission://media/work',
          gapRationale: 'Hyphen bypass check',
          costComparison: '0',
          requestedGrants: ['task.create'],
          allowedOperations: ['CreateTask'],
          touchedDomains: ['evolution-firewall'],
        }),
        'FORBIDDEN',
      );

      // 1. Propose blueprint with unnormalized touchedDomains [' media ', 'media'] and mixed-case unsorted ops/grants/DAG.
      const bp = await proposeBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: author.result.principalId,
        idempotencyKey: 'fw-bp-normalized',
        blueprintKey: 'media.deterministic',
        homeOrgId: media.id,
        roleRef: 'role://media/deterministic',
        missionRef: 'mission://media/deterministic',
        gapRationale: 'Verify touchedDomains normalization and code-unit deterministic compilation',
        costComparison: '0',
        requestedGrants: ['view.query', 'step.claim', 'task.create'],
        allowedOperations: ['a_op', 'Z_op'],
        dependencies: [
          { id: 'm-dep', version: '1.0.0', dependsOn: ['z-dep', 'A-dep'] },
          { id: 'z-dep', version: '1.0.0' },
          { id: 'A-dep', version: '1.0.0' },
        ],
        touchedDomains: [' media ', 'media'],
      });
      expect(bp.result.touchedDomains).toEqual(['media']);

      const persistedDomains = await pool.query<{ readonly touched_domains_json: unknown }>(
        'SELECT touched_domains_json FROM opc.agent_blueprint_version WHERE company_id = $1 AND id = $2',
        [seeded.companyId, bp.result.blueprintId],
      );
      expect(persistedDomains.rows[0]?.touched_domains_json).toEqual(['media']);

      await reviewBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'fw-bp-normalized-approve',
        blueprintId: bp.result.blueprintId,
        decision: 'APPROVE',
        expectedStateVersion: 1,
      });

      const compiledA = await compileManifest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: compiler.result.principalId,
        idempotencyKey: 'fw-compile-a',
        blueprintId: bp.result.blueprintId,
      });
      const compiledB = await compileManifest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: compiler.result.principalId,
        idempotencyKey: 'fw-compile-b',
        blueprintId: bp.result.blueprintId,
      });

      // UTF-16 code-unit sorting puts 'Z_op' before 'a_op' and 'A-dep' before 'z-dep' regardless of host ICU locale.
      expect(compiledA.result.allowedOperations).toEqual(['Z_op', 'a_op']);
      expect(compiledA.result.requiredGrants).toEqual(['step.claim', 'task.create', 'view.query']);
      expect(compiledA.result.pinnedDependencies).toEqual([
        { id: 'A-dep', version: '1.0.0', dependsOn: [] },
        { id: 'z-dep', version: '1.0.0', dependsOn: [] },
        { id: 'm-dep', version: '1.0.0', dependsOn: ['A-dep', 'z-dep'] },
      ]);
      expect(compiledA.result.compiledSpec['touchedDomains']).toEqual(['media']);
      const expectedCompiledSpec: Record<string, unknown> = {
        blueprintId: bp.result.blueprintId,
        blueprintKey: 'media.deterministic',
        blueprintVersionNum: 1,
        manifestKey: 'media.deterministic',
        homeOrgId: media.id,
        roleRef: 'role://media/deterministic',
        missionRef: 'mission://media/deterministic',
        gapRationale: 'Verify touchedDomains normalization and code-unit deterministic compilation',
        costComparison: '0',
        allowedOperations: ['Z_op', 'a_op'],
        pinnedDependencies: [
          { id: 'A-dep', version: '1.0.0', dependsOn: [] },
          { id: 'z-dep', version: '1.0.0', dependsOn: [] },
          { id: 'm-dep', version: '1.0.0', dependsOn: ['A-dep', 'z-dep'] },
        ],
        requiredGrants: ['step.claim', 'task.create', 'view.query'],
        touchedDomains: ['media'],
        evaluationRef: null,
        retirementRuleRef: null,
        trialBudgetCapMicroUsd: '0',
      };
      expect(compiledA.result.contentHash).toBe(sha256Hex(canonicalizeJson(expectedCompiledSpec)));
      expect(compiledB.result.contentHash).toBe(compiledA.result.contentHash);

      // 2. Manifest-bound agent ACTIVE -> QUARANTINED -> SUSPENDED -> ACTIVE recovery (token revoked, binding kept!).
      await evaluateManifest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        idempotencyKey: 'fw-eval-a',
        manifestId: compiledA.result.manifestId,
        decision: 'PASS_TO_TRIAL',
        expectedStateVersion: 1,
        rubricRef: 'rubric://deterministic',
      });
      const trial = await startManifestTrial(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'fw-trial-a',
        manifestId: compiledA.result.manifestId,
        agentName: 'Bound-Recoverable-Agent',
        issueApiToken: true,
        tokenLabel: 'bound-token',
      });
      await activateManifest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'fw-activate-a',
        manifestId: compiledA.result.manifestId,
        expectedStateVersion: 2,
        agentPrincipalId: trial.result.agentPrincipalId,
      });
      expect(await resolveBearerToken(pool, trial.result.apiToken!)).not.toBeNull();

      const quarantined = await transitionAgentLifecycle(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'fw-quarantine-bound',
        agentPrincipalId: trial.result.agentPrincipalId,
        targetLifecycle: 'QUARANTINED',
        reason: 'Temporary containment',
      });
      expect(quarantined.result.agentLifecycle).toBe('QUARANTINED');
      expect(quarantined.result.revokedTokenCount).toBe(1);
      expect(quarantined.result.revokedBindingCount).toBe(0);
      expect(await resolveBearerToken(pool, trial.result.apiToken!)).toBeNull();

      const bindingCheck = await pool.query<{ readonly revoked_at: Date | null }>(
        'SELECT revoked_at FROM opc.agent_instance_binding WHERE company_id = $1 AND principal_id = $2',
        [seeded.companyId, trial.result.agentPrincipalId],
      );
      expect(bindingCheck.rows[0]?.revoked_at).toBeNull();

      const suspendedFromQuarantine = await transitionAgentLifecycle(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'fw-suspend-from-quarantine',
        agentPrincipalId: trial.result.agentPrincipalId,
        targetLifecycle: 'SUSPENDED',
      });
      expect(suspendedFromQuarantine.result.agentLifecycle).toBe('SUSPENDED');

      const reactivated = await transitionAgentLifecycle(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'fw-reactivate-bound',
        agentPrincipalId: trial.result.agentPrincipalId,
        targetLifecycle: 'ACTIVE',
      });
      expect(reactivated.result.agentLifecycle).toBe('ACTIVE');
      expect(reactivated.result.active).toBe(true);

      // 3. Terminal step status 'LOST' assigned to agent on an active founder-owned task MUST NOT block safe retirement.
      const founderTaskWithLostStep = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        orgId: executive.id,
        title: 'Task with LOST step assigned to bound agent',
        steps: [
          {
            stepKey: 'lost-step',
            title: 'Lost step',
            assignedPrincipalId: trial.result.agentPrincipalId,
          },
          {
            stepKey: 'other-step',
            title: 'Unassigned step',
          },
        ],
        idempotencyKey: 'fw-task-lost-step',
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: founderTaskWithLostStep.result.taskId,
        targetStatus: 'READY',
        expectedVersion: founderTaskWithLostStep.result.version,
        idempotencyKey: 'fw-task-lost-ready',
      });
      await pool.query(
        `UPDATE opc.step SET status = 'LOST', updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, founderTaskWithLostStep.result.steps[0]!.stepId],
      );

      const readiness = await inspectRetirementReadiness(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        agentPrincipalId: trial.result.agentPrincipalId,
      });
      expect(readiness.result.ready).toBe(true);
      expect(readiness.result.counts.openObligations).toBe(0);

      // 4. Meanwhile revokeManifest revokes bindings + sets manifest REVOKED -> agent CANNOT recover to ACTIVE!
      const revRes = await revokeManifest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'fw-revoke-manifest-a',
        manifestId: compiledA.result.manifestId,
        expectedStateVersion: 3,
        reason: 'Permanent revocation',
      });
      expect(revRes.result.revokedBindingIds).toHaveLength(1);
      await transitionAgentLifecycle(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'fw-suspend-revoked-agent',
        agentPrincipalId: trial.result.agentPrincipalId,
        targetLifecycle: 'SUSPENDED',
      });
      await expectOpcErrorCode(
        transitionAgentLifecycle(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'fw-reactivate-revoked-fail',
          agentPrincipalId: trial.result.agentPrincipalId,
          targetLifecycle: 'ACTIVE',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Retire the suspended agent cleanly (verifying LOST step does not block RETIRED transition).
      const retiredAgent = await transitionAgentLifecycle(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'fw-retire-with-lost-step',
        agentPrincipalId: trial.result.agentPrincipalId,
        targetLifecycle: 'RETIRED',
      });
      expect(retiredAgent.result.agentLifecycle).toBe('RETIRED');
      expect(retiredAgent.result.revokedBindingCount).toBe(0);
    });
  });
});
