import {
  AGENT_LIFECYCLES,
  BLUEPRINT_STATUSES,
  CONSUMER_SUBSCRIPTION_STATUSES,
  HANDOFF_STATUSES,
  MAILBOX_RECEIPT_STATUSES,
  MANIFEST_STATUSES,
  ORG_STATUSES,
  TASK_PROTOCOL_MESSAGE_TYPES,
} from '@opc/domain';
import type { CommandBus, CommandExecutionResult } from '@opc/kernel';
import {
  BLUEPRINT_REVIEW_DECISIONS,
  MAILBOX_PROCESS_DECISIONS,
  MANIFEST_EVALUATION_DECISIONS,
  ORG_ROUTE_STATUSES,
  SERVICE_CONTRACT_STATUSES,
  acceptHandoff,
  acknowledgeMailboxMessage,
  activateManifest,
  commitHandoff,
  compileManifest,
  createOrganization,
  deprecateManifest,
  detachConsumer,
  evaluateManifest,
  getOrgTree,
  inspectRetirementReadiness,
  installInitialOrgBlueprint,
  listBlueprints,
  listConsumerSubscriptions,
  listHandoffs,
  listMailboxMessages,
  listManifests,
  listOrgRoutes,
  listServiceContracts,
  prepareHandoff,
  processMailboxMessage,
  proposeBlueprint,
  registerServiceContract,
  rejectHandoff,
  recomputeOrgRoute,
  releaseCrossOrgResult,
  reparentOrganization,
  retireManifest,
  reviewBlueprint,
  revokeManifest,
  routeOrgRequest,
  sendAgentMessage,
  setDirectCallPolicy,
  startManifestTrial,
  subscribeConsumer,
  transitionAgentLifecycle,
  transitionOrganizationStatus,
  type OrgBlueprintDepartmentOverride,
  type TransitionManifestTerminalInput,
} from '@opc/org';
import {
  OpcError,
  blueprintId,
  envelopeId,
  handoffId,
  manifestId,
  messageId,
  nonNegativeMicroUsd,
  orgId,
  orgRouteId,
  principalId,
  serviceContractId,
  subscriptionId,
  taskId,
  type MessageId,
} from '@opc/shared';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { authenticateBearerRequest } from './auth.js';
import {
  BOOLEAN_QUERY_SCHEMA,
  MICRO_USD_STRING_SCHEMA,
  NON_NEG_INT_QUERY_SCHEMA,
  UUID_PARAM_SCHEMA,
  normalizeEmptyBody,
  parseBooleanQuery,
  parseWithZod,
  resolveIdempotencyKey,
  sendCommandResult,
} from './http-utils.js';

export interface RegisterOrgRoutesOptions {
  readonly pool: Pool;
  readonly bus: CommandBus;
}

const CREATE_ORG_BODY_SCHEMA = z.object({
  orgId: z.string().uuid().optional(),
  parentOrgId: z.string().uuid(),
  name: z.string().trim().min(1),
  mandate: z.string().optional(),
  policyRef: z.string().trim().min(1).nullable().optional(),
  ownerPrincipalId: z.string().uuid().nullable().optional(),
  budgetEnvelopeId: z.string().uuid().nullable().optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const REPARENT_ORG_BODY_SCHEMA = z.object({
  newParentOrgId: z.string().uuid(),
  expectedVersion: z.number().int().positive(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const TRANSITION_ORG_STATUS_BODY_SCHEMA = z.object({
  targetStatus: z.enum(ORG_STATUSES),
  expectedVersion: z.number().int().positive(),
  reason: z.string().trim().min(1).optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const ORG_DEPT_OVERRIDE_SCHEMA = z.object({
  mandate: z.string().optional(),
  policyRef: z.string().trim().min(1).nullable().optional(),
  ownerPrincipalId: z.string().uuid().nullable().optional(),
  budgetEnvelopeId: z.string().uuid().nullable().optional(),
});

const INSTALL_ORG_BLUEPRINT_BODY_SCHEMA = z.object({
  executive: ORG_DEPT_OVERRIDE_SCHEMA.optional(),
  media: ORG_DEPT_OVERRIDE_SCHEMA.optional(),
  engineering: ORG_DEPT_OVERRIDE_SCHEMA.optional(),
  hr: ORG_DEPT_OVERRIDE_SCHEMA.optional(),
  finance: ORG_DEPT_OVERRIDE_SCHEMA.optional(),
  audit: ORG_DEPT_OVERRIDE_SCHEMA.optional(),
  sourceSecrets: z.record(z.unknown()).optional(),
  sourceGrants: z.array(z.unknown()).optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const LIST_SERVICES_QUERY_SCHEMA = z.object({
  orgId: z.string().uuid().optional(),
  capabilityRef: z.string().trim().min(1).optional(),
  status: z.enum(SERVICE_CONTRACT_STATUSES).optional(),
});

const REGISTER_SERVICE_BODY_SCHEMA = z.object({
  serviceContractId: z.string().uuid().optional(),
  orgId: z.string().uuid(),
  capabilityRef: z.string().trim().min(1),
  version: z.number().int().positive().default(1),
  inputSchema: z.record(z.unknown()).default({}),
  outputSchema: z.record(z.unknown()).default({}),
  requiredGrants: z.array(z.string()).default([]),
  dataReturnScope: z.array(z.string()).default([]),
  costModel: z.record(z.unknown()).default({}),
  acceptanceRef: z.string().trim().min(1).nullable().optional(),
  maintenanceOwnerId: z.string().uuid().nullable().optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const SET_DIRECT_CALL_POLICY_BODY_SCHEMA = z.object({
  policyId: z.string().uuid().optional(),
  sourceOrgId: z.string().uuid(),
  targetOrgId: z.string().uuid(),
  capabilityRef: z.string().trim().min(1),
  policyVersion: z.number().int().positive().default(1),
  permitScope: z.string().trim().min(1).optional(),
  maxCostMicroUsd: MICRO_USD_STRING_SCHEMA,
  active: z.boolean().optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const LIST_ROUTES_QUERY_SCHEMA = z.object({
  taskId: z.string().uuid().optional(),
  status: z.enum(ORG_ROUTE_STATUSES).optional(),
  latestOnly: BOOLEAN_QUERY_SCHEMA.optional(),
});

const ROUTE_ORG_REQUEST_BODY_SCHEMA = z.object({
  orgRouteId: z.string().uuid().optional(),
  messageId: z.string().uuid().optional(),
  taskId: z.string().uuid(),
  sourceOrgId: z.string().uuid(),
  returnToOrgId: z.string().uuid().optional(),
  returnToPrincipalId: z.string().uuid().optional(),
  serviceContractId: z.string().uuid().optional(),
  capabilityRef: z.string().trim().min(1).optional(),
  serviceVersion: z.number().int().positive().optional(),
  targetOrgId: z.string().uuid().optional(),
  targetRecipientPrincipalId: z.string().uuid().optional(),
  purpose: z.string().trim().min(1),
  dataReturnScope: z.array(z.string()).optional(),
  maxHops: z.number().int().positive().optional(),
  maxDepth: z.number().int().positive().optional(),
  currentHopCount: z.number().int().nonnegative().optional(),
  currentDepth: z.number().int().nonnegative().optional(),
  previousHopCount: z.number().int().nonnegative().optional(),
  previousDepth: z.number().int().nonnegative().optional(),
  visitedOrgPurposes: z
    .array(
      z.object({
        orgId: z.string().uuid(),
        purpose: z.string().trim().min(1),
      }),
    )
    .optional(),
  requestDirectCall: z.boolean().optional(),
  estimatedCostMicroUsd: MICRO_USD_STRING_SCHEMA.optional(),
  messageTtlMs: z.number().int().positive().optional(),
  payload: z.record(z.unknown()).optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const RECOMPUTE_ROUTE_BODY_SCHEMA = z.object({
  taskId: z.string().uuid().optional(),
  newRouteId: z.string().uuid().optional(),
  estimatedCostMicroUsd: MICRO_USD_STRING_SCHEMA.optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const RELEASE_CROSS_ORG_RESULT_BODY_SCHEMA = z.object({
  returnToOrgId: z.string().uuid(),
  purpose: z.string().trim().min(1),
  requestedScopes: z.array(z.string()),
  resultPayload: z.record(z.unknown()),
  requiredSourcePermissions: z.array(z.string()).optional(),
  expectedGrantEpoch: z.number().int().nonnegative().optional(),
  sourceGrantEpoch: z.number().int().nonnegative().optional(),
  newRouteId: z.string().uuid().optional(),
  messageId: z.string().uuid().optional(),
  messageTtlMs: z.number().int().positive().optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const LIST_MAILBOX_QUERY_SCHEMA = z.object({
  recipientId: z.string().uuid().optional(),
  taskId: z.string().uuid().optional(),
  state: z.enum(MAILBOX_RECEIPT_STATUSES).optional(),
  messageType: z.enum(TASK_PROTOCOL_MESSAGE_TYPES).optional(),
  includeExpired: BOOLEAN_QUERY_SCHEMA.optional(),
});

const SEND_MAILBOX_MESSAGE_BODY_SCHEMA = z.object({
  messageId: z.string().uuid().optional(),
  recipientId: z.string().uuid(),
  taskId: z.string().uuid().nullable().optional(),
  messageType: z.enum(TASK_PROTOCOL_MESSAGE_TYPES),
  correlationId: z.string().trim().min(1).nullable().optional(),
  causationId: z.string().uuid().nullable().optional(),
  routeRef: z.string().trim().min(1).nullable().optional(),
  routeVersion: z.number().int().nonnegative().optional(),
  scopeRef: z.string().trim().min(1).nullable().optional(),
  payloadRef: z.string().trim().min(1).nullable().optional(),
  payload: z.record(z.unknown()).optional(),
  ttlMs: z.number().int().positive().optional(),
  expiresAtIso: z.string().trim().min(1).optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const MAILBOX_ID_LOOKUP_FIELDS = {
  idKind: z.enum(['receiptId', 'messageId']).optional(),
  receiptId: z.string().uuid().optional(),
  messageId: z.string().uuid().optional(),
};

const ACK_MAILBOX_BODY_SCHEMA = z.object({
  ...MAILBOX_ID_LOOKUP_FIELDS,
  expectedVersion: z.number().int().positive().optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const PROCESS_MAILBOX_BODY_SCHEMA = z.object({
  ...MAILBOX_ID_LOOKUP_FIELDS,
  decision: z.enum(MAILBOX_PROCESS_DECISIONS),
  resultRef: z.string().trim().min(1),
  downstreamCommandId: z.string().uuid().nullable().optional(),
  expectedVersion: z.number().int().positive().optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const LIST_HANDOFFS_QUERY_SCHEMA = z.object({
  taskId: z.string().uuid().optional(),
  state: z.enum(HANDOFF_STATUSES).optional(),
});

const PREPARE_HANDOFF_BODY_SCHEMA = z.object({
  handoffId: z.string().uuid().optional(),
  taskId: z.string().uuid(),
  newOwnerId: z.string().uuid(),
  planRef: z.string().trim().min(1).nullable().optional(),
  packageRef: z.string().trim().min(1),
  packagePayload: z.record(z.unknown()).optional(),
  packageHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/i, 'packageHash must be a 64-char hex SHA-256 digest')
    .optional(),
  ttlMs: z.number().int().positive().optional(),
  expiresAtIso: z.string().trim().min(1).optional(),
  forcedTakeover: z.boolean().optional(),
  takeoverReason: z.string().trim().min(1).optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const ACCEPT_HANDOFF_BODY_SCHEMA = z.object({
  acceptanceRef: z.string().trim().min(1),
  expectedVersion: z.number().int().positive().optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const COMMIT_HANDOFF_BODY_SCHEMA = z.object({
  expectedVersion: z.number().int().positive().optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const REJECT_HANDOFF_BODY_SCHEMA = z.object({
  reason: z.string().trim().min(1).optional(),
  expectedVersion: z.number().int().positive().optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const LIST_CONSUMERS_QUERY_SCHEMA = z.object({
  producerTaskId: z.string().uuid().optional(),
  consumerTaskId: z.string().uuid().optional(),
  state: z.enum(CONSUMER_SUBSCRIPTION_STATUSES).optional(),
});

const SUBSCRIBE_CONSUMER_BODY_SCHEMA = z.object({
  subscriptionId: z.string().uuid().optional(),
  producerTaskId: z.string().uuid(),
  consumerTaskId: z.string().uuid(),
  consumerOrgId: z.string().uuid().nullable().optional(),
  consumerPrincipalId: z.string().uuid().optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const DETACH_CONSUMER_BODY_SCHEMA = z.object({
  producerTaskId: z.string().uuid().optional(),
  consumerTaskId: z.string().uuid().optional(),
  expectedVersion: z.number().int().positive().optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const LIST_BLUEPRINTS_QUERY_SCHEMA = z.object({
  blueprintKey: z.string().trim().min(1).optional(),
  state: z.enum(BLUEPRINT_STATUSES).optional(),
  homeOrgId: z.string().uuid().optional(),
});

const PROPOSE_BLUEPRINT_BODY_SCHEMA = z.object({
  blueprintId: z.string().uuid().optional(),
  blueprintKey: z.string().trim().min(1),
  homeOrgId: z.string().uuid(),
  roleRef: z.string().trim().min(1),
  missionRef: z.string().trim().min(1),
  gapRationale: z.string().trim().min(1),
  costComparison: z.union([z.record(z.unknown()), z.string().trim().min(1)]),
  requestedGrants: z.array(z.string()),
  allowedOperations: z.array(z.string()),
  dependencies: z
    .array(
      z.object({
        id: z.string().trim().min(1),
        version: z.string().trim().min(1),
        dependsOn: z.array(z.string().trim().min(1)).optional(),
      }),
    )
    .optional(),
  touchedDomains: z.array(z.string()),
  touchesProtectedFlag: z.boolean().optional(),
  evaluationRef: z.string().trim().min(1).nullable().optional(),
  retirementRuleRef: z.string().trim().min(1).nullable().optional(),
  trialBudgetCapMicroUsd: MICRO_USD_STRING_SCHEMA.optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const REVIEW_BLUEPRINT_BODY_SCHEMA = z.object({
  decision: z.enum(BLUEPRINT_REVIEW_DECISIONS),
  expectedStateVersion: z.number().int().positive(),
  notes: z.string().trim().min(1).optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const COMPILE_MANIFEST_BODY_SCHEMA = z.object({
  manifestId: z.string().uuid().optional(),
  manifestKey: z.string().trim().min(1).optional(),
  authorizedGrants: z.array(z.string()).optional(),
  trialBudgetCapMicroUsd: MICRO_USD_STRING_SCHEMA.optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const LIST_MANIFESTS_QUERY_SCHEMA = z.object({
  manifestKey: z.string().trim().min(1).optional(),
  blueprintId: z.string().uuid().optional(),
  state: z.enum(MANIFEST_STATUSES).optional(),
});

const EVALUATE_MANIFEST_BODY_SCHEMA = z.object({
  decision: z.enum(MANIFEST_EVALUATION_DECISIONS),
  expectedStateVersion: z.number().int().positive(),
  rubricRef: z.string().trim().min(1),
  summary: z.record(z.unknown()).optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const START_MANIFEST_TRIAL_BODY_SCHEMA = z.object({
  agentPrincipalId: z.string().uuid().optional(),
  agentName: z.string().trim().min(1),
  parentEnvelopeId: z.string().uuid().nullable().optional(),
  trialBudgetCapMicroUsd: MICRO_USD_STRING_SCHEMA.optional(),
  issueApiToken: z.boolean().optional(),
  tokenLabel: z.string().trim().min(1).optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const ACTIVATE_MANIFEST_BODY_SCHEMA = z.object({
  expectedStateVersion: z.number().int().positive(),
  agentPrincipalId: z.string().uuid().optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const TERMINAL_MANIFEST_BODY_SCHEMA = z.object({
  expectedStateVersion: z.number().int().positive().optional(),
  reason: z.string().trim().min(1).optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const RETIREMENT_CHECK_QUERY_SCHEMA = z.object({
  unknownDependencies: NON_NEG_INT_QUERY_SCHEMA.optional(),
});

const TRANSITION_AGENT_LIFECYCLE_BODY_SCHEMA = z.object({
  targetLifecycle: z.enum(AGENT_LIFECYCLES),
  expectedVersion: z.number().int().positive().optional(),
  reason: z.string().trim().min(1).optional(),
  unknownDependencies: z.number().int().nonnegative().optional(),
  idempotencyKey: z.string().trim().min(1).optional(),
});

const BLUEPRINT_DEPT_KEYS = [
  'executive',
  'media',
  'engineering',
  'hr',
  'finance',
  'audit',
] as const;

function mapOrgDeptOverride(
  raw: z.output<typeof ORG_DEPT_OVERRIDE_SCHEMA> | undefined,
): OrgBlueprintDepartmentOverride | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return {
    ...(raw.mandate !== undefined ? { mandate: raw.mandate } : {}),
    ...(raw.policyRef !== undefined ? { policyRef: raw.policyRef } : {}),
    ...(raw.ownerPrincipalId !== undefined
      ? {
          ownerPrincipalId:
            raw.ownerPrincipalId !== null ? principalId(raw.ownerPrincipalId) : null,
        }
      : {}),
    ...(raw.budgetEnvelopeId !== undefined
      ? {
          budgetEnvelopeId:
            raw.budgetEnvelopeId !== null ? envelopeId(raw.budgetEnvelopeId) : null,
        }
      : {}),
  };
}

function resolveMailboxTargetIds(
  paramId: string,
  body: {
    readonly idKind?: 'receiptId' | 'messageId' | undefined;
    readonly receiptId?: string | undefined;
    readonly messageId?: string | undefined;
  },
): { readonly receiptId?: string; readonly messageId?: MessageId } {
  if (body.idKind === 'messageId') {
    if (body.messageId !== undefined && body.messageId !== paramId) {
      throw new OpcError('VALIDATION_ERROR', 'Path :id does not match body.messageId');
    }
    return {
      ...(body.receiptId !== undefined ? { receiptId: body.receiptId } : {}),
      messageId: messageId(paramId),
    };
  }
  if (body.idKind === 'receiptId') {
    if (body.receiptId !== undefined && body.receiptId !== paramId) {
      throw new OpcError('VALIDATION_ERROR', 'Path :id does not match body.receiptId');
    }
    return {
      receiptId: paramId,
      ...(body.messageId !== undefined ? { messageId: messageId(body.messageId) } : {}),
    };
  }
  if (body.receiptId !== undefined) {
    if (body.receiptId !== paramId) {
      throw new OpcError('VALIDATION_ERROR', 'Path :id does not match body.receiptId');
    }
    return {
      receiptId: paramId,
      ...(body.messageId !== undefined ? { messageId: messageId(body.messageId) } : {}),
    };
  }
  if (body.messageId === paramId) {
    return { messageId: messageId(paramId) };
  }
  return {
    receiptId: paramId,
    ...(body.messageId !== undefined ? { messageId: messageId(body.messageId) } : {}),
  };
}

/**
 * Registers all Phase 2 M2 HTTP endpoints (`org`, `services`, `routes`, `mailbox`, `handoffs`,
 * `consumers`, and `hr`) backed strictly by `@opc/org` with zero duplicated SQL.
 */
export function registerOrgRoutes(
  app: FastifyInstance,
  options: RegisterOrgRoutesOptions,
): void {
  const { pool, bus } = options;

  // --- Organization Tree & Blueprints ---

  app.get('/api/org/tree', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const execResult = await getOrgTree(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
    });
    return await reply.code(200).send(execResult.result);
  });

  app.post('/api/org/nodes', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(CREATE_ORG_BODY_SCHEMA, request.body, 'create org node body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await createOrganization(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.orgId !== undefined ? { orgId: orgId(body.orgId) } : {}),
      parentOrgId: orgId(body.parentOrgId),
      name: body.name,
      ...(body.mandate !== undefined ? { mandate: body.mandate } : {}),
      ...(body.policyRef !== undefined ? { policyRef: body.policyRef } : {}),
      ...(body.ownerPrincipalId !== undefined
        ? {
            ownerPrincipalId:
              body.ownerPrincipalId !== null ? principalId(body.ownerPrincipalId) : null,
          }
        : {}),
      ...(body.budgetEnvelopeId !== undefined
        ? {
            budgetEnvelopeId:
              body.budgetEnvelopeId !== null ? envelopeId(body.budgetEnvelopeId) : null,
          }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/org/nodes/:id/reparent', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'org id param');
    const body = parseWithZod(REPARENT_ORG_BODY_SCHEMA, request.body, 'reparent org body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await reparentOrganization(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      targetOrgId: orgId(params.id),
      newParentOrgId: orgId(body.newParentOrgId),
      expectedVersion: body.expectedVersion,
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/org/nodes/:id/status', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'org id param');
    const body = parseWithZod(
      TRANSITION_ORG_STATUS_BODY_SCHEMA,
      request.body,
      'transition org status body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await transitionOrganizationStatus(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      orgId: orgId(params.id),
      targetStatus: body.targetStatus,
      expectedVersion: body.expectedVersion,
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/org/blueprint/install', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      INSTALL_ORG_BLUEPRINT_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'install org blueprint body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const deptOverrides: Record<string, OrgBlueprintDepartmentOverride> = {};
    for (const key of BLUEPRINT_DEPT_KEYS) {
      const mapped = mapOrgDeptOverride(body[key]);
      if (mapped !== undefined) {
        deptOverrides[key] = mapped;
      }
    }

    const execResult = await installInitialOrgBlueprint(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...deptOverrides,
      ...(body.sourceSecrets !== undefined ? { sourceSecrets: body.sourceSecrets } : {}),
      ...(body.sourceGrants !== undefined ? { sourceGrants: body.sourceGrants } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  // --- Service Directory & Direct Call Policies ---

  app.get('/api/org/services', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_SERVICES_QUERY_SCHEMA, request.query, 'services query');

    const execResult = await listServiceContracts(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.orgId !== undefined ? { orgId: orgId(query.orgId) } : {}),
      ...(query.capabilityRef !== undefined ? { capabilityRef: query.capabilityRef } : {}),
      ...(query.status !== undefined ? { status: query.status } : {}),
    });

    return await reply.code(200).send({ services: execResult.result });
  });

  app.post('/api/org/services', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      REGISTER_SERVICE_BODY_SCHEMA,
      request.body,
      'register service contract body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await registerServiceContract(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.serviceContractId !== undefined
        ? { serviceContractId: serviceContractId(body.serviceContractId) }
        : {}),
      orgId: orgId(body.orgId),
      capabilityRef: body.capabilityRef,
      version: body.version,
      inputSchema: body.inputSchema,
      outputSchema: body.outputSchema,
      requiredGrants: body.requiredGrants,
      dataReturnScope: body.dataReturnScope,
      costModel: body.costModel,
      ...(body.acceptanceRef !== undefined ? { acceptanceRef: body.acceptanceRef } : {}),
      ...(body.maintenanceOwnerId !== undefined
        ? {
            maintenanceOwnerId:
              body.maintenanceOwnerId !== null ? principalId(body.maintenanceOwnerId) : null,
          }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/org/direct-call-policies', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      SET_DIRECT_CALL_POLICY_BODY_SCHEMA,
      request.body,
      'direct call policy body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await setDirectCallPolicy(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.policyId !== undefined ? { policyId: body.policyId } : {}),
      sourceOrgId: orgId(body.sourceOrgId),
      targetOrgId: orgId(body.targetOrgId),
      capabilityRef: body.capabilityRef,
      policyVersion: body.policyVersion,
      ...(body.permitScope !== undefined ? { permitScope: body.permitScope } : {}),
      maxCostMicroUsd: nonNegativeMicroUsd(BigInt(body.maxCostMicroUsd)),
      ...(body.active !== undefined ? { active: body.active } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  // --- Cross-Org LCA Routing & DataReleaseGate ---

  app.get('/api/org/routes', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_ROUTES_QUERY_SCHEMA, request.query, 'org routes query');

    const execResult = await listOrgRoutes(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.taskId !== undefined ? { taskId: taskId(query.taskId) } : {}),
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.latestOnly !== undefined
        ? { latestOnly: parseBooleanQuery(query.latestOnly) }
        : {}),
    });

    return await reply.code(200).send({ routes: execResult.result });
  });

  app.post('/api/org/route', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(ROUTE_ORG_REQUEST_BODY_SCHEMA, request.body, 'route org request body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await routeOrgRequest(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.orgRouteId !== undefined ? { orgRouteId: orgRouteId(body.orgRouteId) } : {}),
      ...(body.messageId !== undefined ? { messageId: messageId(body.messageId) } : {}),
      taskId: taskId(body.taskId),
      sourceOrgId: orgId(body.sourceOrgId),
      ...(body.returnToOrgId !== undefined ? { returnToOrgId: orgId(body.returnToOrgId) } : {}),
      ...(body.returnToPrincipalId !== undefined
        ? { returnToPrincipalId: principalId(body.returnToPrincipalId) }
        : {}),
      ...(body.serviceContractId !== undefined
        ? { serviceContractId: serviceContractId(body.serviceContractId) }
        : {}),
      ...(body.capabilityRef !== undefined ? { capabilityRef: body.capabilityRef } : {}),
      ...(body.serviceVersion !== undefined ? { serviceVersion: body.serviceVersion } : {}),
      ...(body.targetOrgId !== undefined ? { targetOrgId: orgId(body.targetOrgId) } : {}),
      ...(body.targetRecipientPrincipalId !== undefined
        ? { targetRecipientPrincipalId: principalId(body.targetRecipientPrincipalId) }
        : {}),
      purpose: body.purpose,
      ...(body.dataReturnScope !== undefined ? { dataReturnScope: body.dataReturnScope } : {}),
      ...(body.maxHops !== undefined ? { maxHops: body.maxHops } : {}),
      ...(body.maxDepth !== undefined ? { maxDepth: body.maxDepth } : {}),
      ...(body.currentHopCount !== undefined ? { currentHopCount: body.currentHopCount } : {}),
      ...(body.currentDepth !== undefined ? { currentDepth: body.currentDepth } : {}),
      ...(body.previousHopCount !== undefined ? { previousHopCount: body.previousHopCount } : {}),
      ...(body.previousDepth !== undefined ? { previousDepth: body.previousDepth } : {}),
      ...(body.visitedOrgPurposes !== undefined
        ? {
            visitedOrgPurposes: body.visitedOrgPurposes.map((entry) => ({
              orgId: orgId(entry.orgId),
              purpose: entry.purpose,
            })),
          }
        : {}),
      ...(body.requestDirectCall !== undefined
        ? { requestDirectCall: body.requestDirectCall }
        : {}),
      ...(body.estimatedCostMicroUsd !== undefined
        ? { estimatedCostMicroUsd: nonNegativeMicroUsd(BigInt(body.estimatedCostMicroUsd)) }
        : {}),
      ...(body.messageTtlMs !== undefined ? { messageTtlMs: body.messageTtlMs } : {}),
      ...(body.payload !== undefined ? { payload: body.payload } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/org/routes/:id/recompute', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'org route id param');
    const body = parseWithZod(
      RECOMPUTE_ROUTE_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'recompute route body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await recomputeOrgRoute(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      orgRouteId: orgRouteId(params.id),
      ...(body.taskId !== undefined ? { taskId: taskId(body.taskId) } : {}),
      ...(body.newRouteId !== undefined ? { newRouteId: orgRouteId(body.newRouteId) } : {}),
      ...(body.estimatedCostMicroUsd !== undefined
        ? { estimatedCostMicroUsd: nonNegativeMicroUsd(BigInt(body.estimatedCostMicroUsd)) }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/org/routes/:id/release-result', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'org route id param');
    const body = parseWithZod(
      RELEASE_CROSS_ORG_RESULT_BODY_SCHEMA,
      request.body,
      'release cross-org result body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await releaseCrossOrgResult(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      orgRouteId: orgRouteId(params.id),
      returnToOrgId: orgId(body.returnToOrgId),
      purpose: body.purpose,
      requestedScopes: body.requestedScopes,
      resultPayload: body.resultPayload,
      ...(body.requiredSourcePermissions !== undefined
        ? { requiredSourcePermissions: body.requiredSourcePermissions }
        : {}),
      ...(body.expectedGrantEpoch !== undefined
        ? { expectedGrantEpoch: body.expectedGrantEpoch }
        : {}),
      ...(body.sourceGrantEpoch !== undefined ? { sourceGrantEpoch: body.sourceGrantEpoch } : {}),
      ...(body.newRouteId !== undefined ? { newRouteId: orgRouteId(body.newRouteId) } : {}),
      ...(body.messageId !== undefined ? { messageId: messageId(body.messageId) } : {}),
      ...(body.messageTtlMs !== undefined ? { messageTtlMs: body.messageTtlMs } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  // --- Persistent Mailbox ---

  app.get('/api/mailbox', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_MAILBOX_QUERY_SCHEMA, request.query, 'mailbox query');

    const execResult = await listMailboxMessages(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.recipientId !== undefined ? { recipientId: principalId(query.recipientId) } : {}),
      ...(query.taskId !== undefined ? { taskId: taskId(query.taskId) } : {}),
      ...(query.state !== undefined ? { state: query.state } : {}),
      ...(query.messageType !== undefined ? { messageType: query.messageType } : {}),
      ...(query.includeExpired !== undefined
        ? { includeExpired: parseBooleanQuery(query.includeExpired) }
        : {}),
    });

    return await reply.code(200).send({ messages: execResult.result });
  });

  app.post('/api/mailbox/send', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      SEND_MAILBOX_MESSAGE_BODY_SCHEMA,
      request.body,
      'send mailbox message body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await sendAgentMessage(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.messageId !== undefined ? { messageId: messageId(body.messageId) } : {}),
      recipientId: principalId(body.recipientId),
      ...(body.taskId !== undefined
        ? { taskId: body.taskId !== null ? taskId(body.taskId) : null }
        : {}),
      messageType: body.messageType,
      ...(body.correlationId !== undefined ? { correlationId: body.correlationId } : {}),
      ...(body.causationId !== undefined
        ? { causationId: body.causationId !== null ? messageId(body.causationId) : null }
        : {}),
      ...(body.routeRef !== undefined ? { routeRef: body.routeRef } : {}),
      ...(body.routeVersion !== undefined ? { routeVersion: body.routeVersion } : {}),
      ...(body.scopeRef !== undefined ? { scopeRef: body.scopeRef } : {}),
      ...(body.payloadRef !== undefined ? { payloadRef: body.payloadRef } : {}),
      ...(body.payload !== undefined ? { payload: body.payload } : {}),
      ...(body.ttlMs !== undefined ? { ttlMs: body.ttlMs } : {}),
      ...(body.expiresAtIso !== undefined ? { expiresAtIso: body.expiresAtIso } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/mailbox/:id/ack', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'mailbox target id param');
    const body = parseWithZod(
      ACK_MAILBOX_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'ack mailbox message body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);
    const targetIds = resolveMailboxTargetIds(params.id, body);

    const execResult = await acknowledgeMailboxMessage(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...targetIds,
      ...(body.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/mailbox/:id/process', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'mailbox target id param');
    const body = parseWithZod(
      PROCESS_MAILBOX_BODY_SCHEMA,
      request.body,
      'process mailbox message body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);
    const targetIds = resolveMailboxTargetIds(params.id, body);

    const execResult = await processMailboxMessage(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...targetIds,
      decision: body.decision,
      resultRef: body.resultRef,
      ...(body.downstreamCommandId !== undefined
        ? { downstreamCommandId: body.downstreamCommandId }
        : {}),
      ...(body.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  // --- Two-Party Responsibility Handoffs & Shared Consumer Subscriptions ---

  app.get('/api/handoffs', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_HANDOFFS_QUERY_SCHEMA, request.query, 'handoffs query');

    const execResult = await listHandoffs(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.taskId !== undefined ? { taskId: taskId(query.taskId) } : {}),
      ...(query.state !== undefined ? { state: query.state } : {}),
    });

    return await reply.code(200).send({ handoffs: execResult.result });
  });

  app.post('/api/handoffs/prepare', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(PREPARE_HANDOFF_BODY_SCHEMA, request.body, 'prepare handoff body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await prepareHandoff(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.handoffId !== undefined ? { handoffId: handoffId(body.handoffId) } : {}),
      taskId: taskId(body.taskId),
      newOwnerId: principalId(body.newOwnerId),
      ...(body.planRef !== undefined ? { planRef: body.planRef } : {}),
      packageRef: body.packageRef,
      ...(body.packagePayload !== undefined ? { packagePayload: body.packagePayload } : {}),
      ...(body.packageHash !== undefined ? { packageHash: body.packageHash } : {}),
      ...(body.ttlMs !== undefined ? { ttlMs: body.ttlMs } : {}),
      ...(body.expiresAtIso !== undefined ? { expiresAtIso: body.expiresAtIso } : {}),
      ...(body.forcedTakeover !== undefined ? { forcedTakeover: body.forcedTakeover } : {}),
      ...(body.takeoverReason !== undefined ? { takeoverReason: body.takeoverReason } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/handoffs/:id/accept', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'handoff id param');
    const body = parseWithZod(ACCEPT_HANDOFF_BODY_SCHEMA, request.body, 'accept handoff body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await acceptHandoff(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      handoffId: handoffId(params.id),
      acceptanceRef: body.acceptanceRef,
      ...(body.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/handoffs/:id/commit', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'handoff id param');
    const body = parseWithZod(
      COMMIT_HANDOFF_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'commit handoff body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await commitHandoff(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      handoffId: handoffId(params.id),
      ...(body.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/handoffs/:id/reject', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'handoff id param');
    const body = parseWithZod(
      REJECT_HANDOFF_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'reject handoff body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await rejectHandoff(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      handoffId: handoffId(params.id),
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
      ...(body.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.get('/api/consumers', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_CONSUMERS_QUERY_SCHEMA, request.query, 'consumers query');

    const execResult = await listConsumerSubscriptions(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.producerTaskId !== undefined
        ? { producerTaskId: taskId(query.producerTaskId) }
        : {}),
      ...(query.consumerTaskId !== undefined
        ? { consumerTaskId: taskId(query.consumerTaskId) }
        : {}),
      ...(query.state !== undefined ? { state: query.state } : {}),
    });

    return await reply.code(200).send({ subscriptions: execResult.result });
  });

  app.post('/api/consumers/subscribe', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(
      SUBSCRIBE_CONSUMER_BODY_SCHEMA,
      request.body,
      'subscribe consumer body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await subscribeConsumer(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.subscriptionId !== undefined
        ? { subscriptionId: subscriptionId(body.subscriptionId) }
        : {}),
      producerTaskId: taskId(body.producerTaskId),
      consumerTaskId: taskId(body.consumerTaskId),
      ...(body.consumerOrgId !== undefined
        ? { consumerOrgId: body.consumerOrgId !== null ? orgId(body.consumerOrgId) : null }
        : {}),
      ...(body.consumerPrincipalId !== undefined
        ? { consumerPrincipalId: principalId(body.consumerPrincipalId) }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/consumers/:id/detach', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'subscription id param');
    const body = parseWithZod(
      DETACH_CONSUMER_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'detach consumer body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await detachConsumer(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      subscriptionId: subscriptionId(params.id),
      ...(body.producerTaskId !== undefined
        ? { producerTaskId: taskId(body.producerTaskId) }
        : {}),
      ...(body.consumerTaskId !== undefined
        ? { consumerTaskId: taskId(body.consumerTaskId) }
        : {}),
      ...(body.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  // --- HR Blueprints, Deterministic Manifests & Safe Agent Retirement ---

  app.get('/api/hr/blueprints', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_BLUEPRINTS_QUERY_SCHEMA, request.query, 'blueprints query');

    const execResult = await listBlueprints(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.blueprintKey !== undefined ? { blueprintKey: query.blueprintKey } : {}),
      ...(query.state !== undefined ? { state: query.state } : {}),
      ...(query.homeOrgId !== undefined ? { homeOrgId: orgId(query.homeOrgId) } : {}),
    });

    return await reply.code(200).send({ blueprints: execResult.result });
  });

  app.post('/api/hr/blueprints', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const body = parseWithZod(PROPOSE_BLUEPRINT_BODY_SCHEMA, request.body, 'propose blueprint body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await proposeBlueprint(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      ...(body.blueprintId !== undefined ? { blueprintId: blueprintId(body.blueprintId) } : {}),
      blueprintKey: body.blueprintKey,
      homeOrgId: orgId(body.homeOrgId),
      roleRef: body.roleRef,
      missionRef: body.missionRef,
      gapRationale: body.gapRationale,
      costComparison: body.costComparison,
      requestedGrants: body.requestedGrants,
      allowedOperations: body.allowedOperations,
      ...(body.dependencies !== undefined
        ? {
            dependencies: body.dependencies.map((dep) => ({
              id: dep.id,
              version: dep.version,
              ...(dep.dependsOn !== undefined ? { dependsOn: dep.dependsOn } : {}),
            })),
          }
        : {}),
      touchedDomains: body.touchedDomains,
      ...(body.touchesProtectedFlag !== undefined
        ? { touchesProtectedFlag: body.touchesProtectedFlag }
        : {}),
      ...(body.evaluationRef !== undefined ? { evaluationRef: body.evaluationRef } : {}),
      ...(body.retirementRuleRef !== undefined
        ? { retirementRuleRef: body.retirementRuleRef }
        : {}),
      ...(body.trialBudgetCapMicroUsd !== undefined
        ? { trialBudgetCapMicroUsd: nonNegativeMicroUsd(BigInt(body.trialBudgetCapMicroUsd)) }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/hr/blueprints/:id/review', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'blueprint id param');
    const body = parseWithZod(REVIEW_BLUEPRINT_BODY_SCHEMA, request.body, 'review blueprint body');
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await reviewBlueprint(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      blueprintId: blueprintId(params.id),
      decision: body.decision,
      expectedStateVersion: body.expectedStateVersion,
      ...(body.notes !== undefined ? { notes: body.notes } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/hr/blueprints/:id/compile', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'blueprint id param');
    const body = parseWithZod(
      COMPILE_MANIFEST_BODY_SCHEMA,
      normalizeEmptyBody(request.body),
      'compile manifest body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await compileManifest(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      blueprintId: blueprintId(params.id),
      ...(body.manifestId !== undefined ? { manifestId: manifestId(body.manifestId) } : {}),
      ...(body.manifestKey !== undefined ? { manifestKey: body.manifestKey } : {}),
      ...(body.authorizedGrants !== undefined ? { authorizedGrants: body.authorizedGrants } : {}),
      ...(body.trialBudgetCapMicroUsd !== undefined
        ? { trialBudgetCapMicroUsd: nonNegativeMicroUsd(BigInt(body.trialBudgetCapMicroUsd)) }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.get('/api/hr/manifests', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const query = parseWithZod(LIST_MANIFESTS_QUERY_SCHEMA, request.query, 'manifests query');

    const execResult = await listManifests(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      ...(query.manifestKey !== undefined ? { manifestKey: query.manifestKey } : {}),
      ...(query.blueprintId !== undefined ? { blueprintId: blueprintId(query.blueprintId) } : {}),
      ...(query.state !== undefined ? { state: query.state } : {}),
    });

    return await reply.code(200).send({ manifests: execResult.result });
  });

  app.post('/api/hr/manifests/:id/evaluate', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'manifest id param');
    const body = parseWithZod(
      EVALUATE_MANIFEST_BODY_SCHEMA,
      request.body,
      'evaluate manifest body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await evaluateManifest(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      manifestId: manifestId(params.id),
      decision: body.decision,
      expectedStateVersion: body.expectedStateVersion,
      rubricRef: body.rubricRef,
      ...(body.summary !== undefined ? { summary: body.summary } : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  app.post('/api/hr/manifests/:id/trial', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'manifest id param');
    const body = parseWithZod(
      START_MANIFEST_TRIAL_BODY_SCHEMA,
      request.body,
      'start manifest trial body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await startManifestTrial(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      manifestId: manifestId(params.id),
      ...(body.agentPrincipalId !== undefined
        ? { agentPrincipalId: principalId(body.agentPrincipalId) }
        : {}),
      agentName: body.agentName,
      ...(body.parentEnvelopeId !== undefined
        ? {
            parentEnvelopeId:
              body.parentEnvelopeId !== null ? envelopeId(body.parentEnvelopeId) : null,
          }
        : {}),
      ...(body.trialBudgetCapMicroUsd !== undefined
        ? { trialBudgetCapMicroUsd: nonNegativeMicroUsd(BigInt(body.trialBudgetCapMicroUsd)) }
        : {}),
      ...(body.issueApiToken !== undefined ? { issueApiToken: body.issueApiToken } : {}),
      ...(body.tokenLabel !== undefined ? { tokenLabel: body.tokenLabel } : {}),
    });

    return await sendCommandResult(reply, execResult, 201);
  });

  app.post('/api/hr/manifests/:id/activate', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'manifest id param');
    const body = parseWithZod(
      ACTIVATE_MANIFEST_BODY_SCHEMA,
      request.body,
      'activate manifest body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await activateManifest(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      manifestId: manifestId(params.id),
      expectedStateVersion: body.expectedStateVersion,
      ...(body.agentPrincipalId !== undefined
        ? { agentPrincipalId: principalId(body.agentPrincipalId) }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });

  const terminalManifestRoutes: ReadonlyArray<
    readonly [
      string,
      (
        bus: CommandBus,
        input: TransitionManifestTerminalInput,
      ) => Promise<CommandExecutionResult<object>>,
    ]
  > = [
    ['deprecate', deprecateManifest],
    ['retire', retireManifest],
    ['revoke', revokeManifest],
  ];

  for (const [actionPath, transitionFn] of terminalManifestRoutes) {
    app.post(`/api/hr/manifests/:id/${actionPath}`, async (request, reply) => {
      const auth = await authenticateBearerRequest(pool, request);
      const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'manifest id param');
      const body = parseWithZod(
        TERMINAL_MANIFEST_BODY_SCHEMA,
        normalizeEmptyBody(request.body),
        `${actionPath} manifest body`,
      );
      const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

      const execResult = await transitionFn(bus, {
        companyId: auth.companyId,
        actorPrincipalId: auth.principalId,
        idempotencyKey,
        manifestId: manifestId(params.id),
        ...(body.expectedStateVersion !== undefined
          ? { expectedStateVersion: body.expectedStateVersion }
          : {}),
        ...(body.reason !== undefined ? { reason: body.reason } : {}),
      });

      return await sendCommandResult(reply, execResult, 200);
    });
  }

  app.get('/api/hr/agents/:id/retirement-check', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'agent principal id param');
    const query = parseWithZod(
      RETIREMENT_CHECK_QUERY_SCHEMA,
      request.query,
      'retirement check query',
    );

    const execResult = await inspectRetirementReadiness(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      agentPrincipalId: principalId(params.id),
      ...(query.unknownDependencies !== undefined
        ? { unknownDependencies: query.unknownDependencies }
        : {}),
    });

    return await reply.code(200).send(execResult.result);
  });

  app.post('/api/hr/agents/:id/lifecycle', async (request, reply) => {
    const auth = await authenticateBearerRequest(pool, request);
    const params = parseWithZod(UUID_PARAM_SCHEMA, request.params, 'agent principal id param');
    const body = parseWithZod(
      TRANSITION_AGENT_LIFECYCLE_BODY_SCHEMA,
      request.body,
      'agent lifecycle transition body',
    );
    const idempotencyKey = resolveIdempotencyKey(body.idempotencyKey, request);

    const execResult = await transitionAgentLifecycle(bus, {
      companyId: auth.companyId,
      actorPrincipalId: auth.principalId,
      idempotencyKey,
      agentPrincipalId: principalId(params.id),
      targetLifecycle: body.targetLifecycle,
      ...(body.expectedVersion !== undefined ? { expectedVersion: body.expectedVersion } : {}),
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
      ...(body.unknownDependencies !== undefined
        ? { unknownDependencies: body.unknownDependencies }
        : {}),
    });

    return await sendCommandResult(reply, execResult, 200);
  });
}
