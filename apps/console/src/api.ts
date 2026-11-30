export interface ApiErrorBody {
  readonly error?: {
    readonly code?: string;
    readonly message?: string;
    readonly details?: unknown;
  };
}

export class OpcApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'OpcApiError';
    this.status = status;
    this.code = code;
  }
}

export interface OverviewQuotaDto {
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

export interface BudgetAccountDto {
  readonly accountId: string;
  readonly companyId: string;
  readonly name: string;
  readonly currency: string;
  readonly totalCapMicroUsd: string;
  readonly allocatedMicroUsd: string;
  readonly totalNetOverspendMicroUsd: string;
  readonly availableMicroUsd: string;
  readonly frozen: boolean;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface EnvelopeDto {
  readonly envelopeId: string;
  readonly companyId: string;
  readonly accountId: string;
  readonly parentEnvelopeId: string | null;
  readonly ownerPrincipalId: string | null;
  readonly orgId: string | null;
  readonly label: string | null;
  readonly capMicroUsd: string;
  readonly freeMicroUsd: string;
  readonly delegatedMicroUsd: string;
  readonly heldMicroUsd: string;
  readonly riskMicroUsd: string;
  readonly actualMicroUsd: string;
  readonly netOverspendMicroUsd: string;
  readonly frozen: boolean;
  readonly closed: boolean;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface TaskStepDto {
  readonly stepId: string;
  readonly stepKey: string;
  readonly title: string;
  readonly executionTier: string;
  readonly capabilityRef: string | null;
  readonly status: string;
  readonly epoch: number;
  readonly maxRetries: number;
  readonly retryCount: number;
  readonly assignedPrincipalId: string | null;
  readonly envelopeId: string | null;
  readonly version: number;
}

export interface TaskDto {
  readonly taskId: string;
  readonly companyId: string;
  readonly createdByPrincipalId: string;
  readonly title: string;
  readonly goal: string;
  readonly status: string;
  readonly priority: number;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly steps: readonly TaskStepDto[];
}

export interface OverviewDto {
  readonly company: {
    readonly companyId: string;
    readonly name: string;
    readonly status: string;
    readonly createdAtIso: string;
    readonly updatedAtIso: string;
  };
  readonly guard: {
    readonly companyId: string;
    readonly stopped: boolean;
    readonly stopEpoch: number;
    readonly recoveryEpoch: number;
    readonly eventSeq: string;
    readonly updatedAtIso: string;
  };
  readonly quota: OverviewQuotaDto;
  readonly budgets: {
    readonly accounts: readonly BudgetAccountDto[];
    readonly envelopes: readonly EnvelopeDto[];
  };
  readonly tasks: readonly TaskDto[];
  readonly pendingApprovalsCount: number;
}

export interface PendingApprovalDto {
  readonly approvalId: string;
  readonly companyId: string;
  readonly actionIntentId: string;
  readonly taskId: string;
  readonly stepId: string;
  readonly runId: string;
  readonly capabilityRef: string;
  readonly businessKey: string;
  readonly targetRef: string;
  readonly params: Record<string, unknown>;
  readonly paramsHash: string;
  readonly requesterPrincipalId: string;
  readonly remaining: number;
  readonly estimatedCostMicroUsd: string;
  readonly status: 'PENDING';
  readonly expiresAt: string;
  readonly createdAt: string;
}

export interface OutboxEventDto {
  readonly eventId: string;
  readonly companyId: string;
  readonly streamSequence: string;
  readonly eventType: string;
  readonly correlationKey: string | null;
  readonly aggregateType: string;
  readonly aggregateId: string | null;
  readonly causationCommandId: string | null;
  readonly actorPrincipalId: string | null;
  readonly payload: Record<string, unknown>;
  readonly createdAtIso: string;
}

const MICRO_USD_PER_USD = 1_000_000n;

/**
 * Formats an integer micro-USD string using exact `BigInt` math (no float rounding).
 */
export function formatMicroUsdString(rawMicroUsd: string): string {
  try {
    const val = BigInt(rawMicroUsd);
    const negative = val < 0n;
    const abs = negative ? -val : val;
    const whole = abs / MICRO_USD_PER_USD;
    const frac = (abs % MICRO_USD_PER_USD).toString().padStart(6, '0');
    return `${negative ? '-' : ''}$${whole.toString()}.${frac}`;
  } catch {
    return rawMicroUsd;
  }
}

export function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `opc-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function throwApiError(response: Response, fallbackMessage: string): Promise<never> {
  let code = `HTTP_${response.status}`;
  let message = response.statusText || fallbackMessage;
  try {
    const parsed = (await response.json()) as ApiErrorBody;
    if (parsed.error?.code !== undefined) {
      code = parsed.error.code;
    }
    if (parsed.error?.message !== undefined) {
      message = parsed.error.message;
    }
  } catch {
    // keep fallback status text
  }
  throw new OpcApiError(response.status, code, message);
}

async function requestJson<T>(
  path: string,
  token: string,
  init?: RequestInit,
): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(path, {
    ...init,
    headers,
  });

  if (!response.ok) {
    await throwApiError(response, 'Request failed');
  }

  return (await response.json()) as T;
}

export async function fetchOverview(token: string, signal?: AbortSignal): Promise<OverviewDto> {
  return await requestJson<OverviewDto>('/api/overview', token, {
    method: 'GET',
    ...(signal !== undefined ? { signal } : {}),
  });
}

export async function fetchPendingApprovals(
  token: string,
  signal?: AbortSignal,
): Promise<readonly PendingApprovalDto[]> {
  const data = await requestJson<{ readonly approvals: readonly PendingApprovalDto[] }>(
    '/api/approvals/pending',
    token,
    {
      method: 'GET',
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  return data.approvals;
}

export function parseSseFrames(rawText: string): OutboxEventDto[] {
  const events: OutboxEventDto[] = [];
  const blocks = rawText.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    if (block.trim().length === 0) {
      continue;
    }
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith(':')) {
        continue;
      }
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) {
      continue;
    }
    try {
      const parsed = JSON.parse(dataLines.join('\n')) as OutboxEventDto;
      if (typeof parsed.eventId === 'string' && typeof parsed.eventType === 'string') {
        events.push(parsed);
      }
    } catch {
      // ignore non-JSON SSE control frames
    }
  }
  return events;
}

export async function fetchRecentEvents(
  token: string,
  limit = 50,
  afterSeq = '0',
  signal?: AbortSignal,
): Promise<readonly OutboxEventDto[]> {
  const params = new URLSearchParams({
    once: '1',
    afterSeq,
    limit: String(limit),
  });
  const response = await fetch(`/api/events/stream?${params.toString()}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
    },
    ...(signal !== undefined ? { signal } : {}),
  });

  if (!response.ok) {
    await throwApiError(response, 'Failed to stream events');
  }

  const text = await response.text();
  return parseSseFrames(text);
}

export async function approvePendingAction(
  token: string,
  approvalId: string,
  expectedParamsHash: string,
  reason?: string,
): Promise<void> {
  await requestJson(`/api/approvals/${encodeURIComponent(approvalId)}/approve`, token, {
    method: 'POST',
    body: JSON.stringify({
      expectedParamsHash,
      ...(reason !== undefined && reason.trim().length > 0 ? { reason: reason.trim() } : {}),
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function updateQuotaPolicy(
  token: string,
  input: {
    readonly expectedVersion: number;
    readonly maxAgents: number;
    readonly maxRequests: number;
    readonly maxQueued: number;
    readonly maxWaitMs: number;
  },
): Promise<void> {
  await requestJson('/api/quota', token, {
    method: 'PUT',
    body: JSON.stringify({
      ...input,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function stopCompanyApi(token: string, reason?: string): Promise<void> {
  await requestJson('/api/company/stop', token, {
    method: 'POST',
    body: JSON.stringify({
      ...(reason !== undefined && reason.trim().length > 0 ? { reason: reason.trim() } : {}),
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function rearmCompanyApi(
  token: string,
  expectedStopEpoch: number,
  approvalRef: string,
): Promise<void> {
  await requestJson('/api/company/rearm', token, {
    method: 'POST',
    body: JSON.stringify({
      expectedStopEpoch,
      approvalRef,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function createTaskApi(
  token: string,
  input: {
    readonly title: string;
    readonly goal: string;
    readonly stepKey: string;
    readonly executionTier: 'T0' | 'T1' | 'T2' | 'T3' | 'T4' | 'T5';
  },
): Promise<void> {
  await requestJson('/api/tasks', token, {
    method: 'POST',
    body: JSON.stringify({
      title: input.title,
      goal: input.goal,
      idempotencyKey: newIdempotencyKey(),
      steps: [
        {
          stepKey: input.stepKey,
          title: input.title,
          executionTier: input.executionTier,
        },
      ],
    }),
  });
}

export async function transitionTaskApi(
  token: string,
  taskId: string,
  targetStatus: string,
  expectedVersion: number,
): Promise<void> {
  await requestJson(`/api/tasks/${encodeURIComponent(taskId)}/transition`, token, {
    method: 'POST',
    body: JSON.stringify({
      targetStatus,
      expectedVersion,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}

export async function verifyStepApi(
  token: string,
  stepId: string,
  verdict: 'PASS' | 'RETRY' | 'FAIL',
  evidenceRef: string,
): Promise<void> {
  await requestJson(`/api/steps/${encodeURIComponent(stepId)}/verify`, token, {
    method: 'POST',
    body: JSON.stringify({
      verdict,
      evidenceRef,
      idempotencyKey: newIdempotencyKey(),
    }),
  });
}
