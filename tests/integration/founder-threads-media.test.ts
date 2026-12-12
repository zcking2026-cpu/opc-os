import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createOpcServer } from '../../apps/server/src/app.js';
import { OpcServerBackgroundRuntime } from '../../apps/server/src/background-runtime.js';
import {
  DockerSandboxRunner,
  HttpModelGateway,
  LocalArtifactStore,
  MAGPIE_CODEX_MODELS,
  ManagedMcpGateway,
  buildPricingMapFromCatalog,
  type ModelGatewayPort,
  type ModelInvokeRequest,
  type ModelStreamEvent,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  createPrincipal,
  createTask,
  openEnvelope,
  runMigrations,
  transitionTask,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  createEphemeralPgRestoreTarget,
  createVerifiedBackupSnapshot,
  executeDisasterRecoveryDrill,
  FileExternalEpochAnchor,
} from '../../packages/operations/src/index.js';
import { microUsd, nonNegativeMicroUsd } from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

// Valid minimal 1x1 PNG (67 bytes)
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

function makeSseResponse(
  chunks: readonly string[],
  usage: { prompt_tokens: number; completion_tokens: number } = {
    prompt_tokens: 120,
    completion_tokens: 60,
  },
): Response {
  const encoder = new TextEncoder();
  const lines: string[] = chunks.map(
    (delta) => `data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`,
  );
  lines.push(
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage,
    })}\n\n`,
  );
  lines.push('data: [DONE]\n\n');
  const payload = lines.join('');
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(payload));
        controller.close();
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );
}

describe('Phase A: Per-Task Persistent Threads, Multimodal Media Upload/Playback, and FFmpeg Media Sandbox', () => {
  let tempRoot = '';

  beforeAll(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'opc-phase-a-int-'));
  });

  afterAll(async () => {
    if (tempRoot.length > 0) {
      await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('enforces migration 0009 idempotency, unified auth, immediate ticket revocation, XSS neutralization, Range 206 streaming, multimodal replay/fallback, Bind-Before-READY saga, and COMPLETED task follow-up', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      // Prove 0009 DDL idempotency
      const sql0009 = await readFile(
        join(REPO_MIGRATIONS_DIR, '0009_founder_threads_and_media.sql'),
        'utf8',
      );
      expect(sql0009).not.toMatch(/ROW\s+LEVEL\s+SECURITY/i);
      await pool.query(sql0009);
      const rerun = await runMigrations(pool, REPO_MIGRATIONS_DIR);
      expect(rerun.applied).toEqual([]);

      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `store-${randomUUID()}`));

      const coA = await bootstrapCompany(pool, {
        companyName: 'Phase A Alpha Co',
        founderName: 'Alice Founder',
        capMicroUsd: microUsd(200_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 6, maxQueued: 16, maxWaitMs: 10_000 },
        idempotencyKey: `boot-a:${randomUUID()}`,
      });
      const coB = await bootstrapCompany(pool, {
        companyName: 'Phase A Beta Co',
        founderName: 'Bob Other',
        capMicroUsd: microUsd(200_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 6, maxQueued: 16, maxWaitMs: 10_000 },
        idempotencyKey: `boot-b:${randomUUID()}`,
      });

      const workerSvc = await createPrincipal(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `worker:${randomUUID()}`,
        kind: 'service',
        name: 'Alpha Worker',
        permissions: ['org.request.route', 'usage.settle', 'action.reconcile', 'step.claim'],
        issueApiToken: true,
      });
      const secondHuman = await createPrincipal(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `human2:${randomUUID()}`,
        kind: 'human',
        name: 'Charlie CoFounder',
        permissions: ['view.query', 'task.create', 'task.transition', 'step.verify'],
        issueApiToken: true,
      });
      await openEnvelope(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `env:${randomUUID()}`,
        accountId: coA.budgetAccountId,
        label: 'Operating Desk Envelope',
        capMicroUsd: microUsd(50_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'magpie', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [coA.companyId, randomUUID(), `magpie:${coA.companyId}`],
      );

      const capturedPayloads: Array<Record<string, unknown>> = [];
      let callCounter = 0;

      const modelGateway = new HttpModelGateway({
        baseUrl: 'http://mock-magpie.local/v1',
        apiKey: 'mock-key',
        defaultModel: 'codex/gpt-6.2-sol',
        models: MAGPIE_CODEX_MODELS,
        pricingByModel: buildPricingMapFromCatalog(MAGPIE_CODEX_MODELS),
        fetchFn: async (_input, init) => {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          capturedPayloads.push(parsed);
          callCounter += 1;

          // Call 1: multimodal image chat -> returns proposal
          if (callCounter === 1) {
            return makeSseResponse([
              JSON.stringify({
                mode: 'proposal',
                reply: '已收到你的封面图素材，建议按以下两步完成处理。',
                taskProposal: {
                  title: '封面图视觉优化与视频剪辑',
                  goal: '基于用户上传的素材完成封面优化并输出成片',
                  acceptanceCriteria: ['输出清晰的优化方案与成片'],
                  intensity: 'light',
                  steps: [{ title: '处理上传素材并输出成品', intensity: 'light' }],
                },
              }),
            ]);
          }

          // Call 2: deterministic pre-effect 4xx image rejection -> triggers text-only fallback on call 3
          if (callCounter === 2) {
            return new Response(
              JSON.stringify({ error: { message: 'image_url input is not supported for this request' } }),
              { status: 400, headers: { 'Content-Type': 'application/json' } },
            );
          }

          // Call 3: fallback text-only succeeds
          if (callCounter === 3) {
            return makeSseResponse([
              JSON.stringify({
                mode: 'clarify',
                reply: '已切换到纯文本模式收到你的图片说明，请告诉我目标比例。',
                followUpQuestions: ['需要 16:9 还是 9:16？'],
              }),
            ]);
          }

          // Call 4+: follow-up on COMPLETED legacy task
          return makeSseResponse([
            JSON.stringify({
              mode: 'status_answer',
              reply: '这个已完成任务的结论可以继续沿用，如需二期迭代我可以马上起新方案。',
            }),
          ]);
        },
      });

      const app = createOpcServer({
        pool,
        bus,
        artifactStore,
        modelGateway,
        mcpGateway: new ManagedMcpGateway(),
      });

      try {
        // 1. Service principal blocked (403) from Founder Desk threads
        const svcRes = await app.inject({
          method: 'GET',
          url: '/api/founder-desk/threads',
          headers: { authorization: `Bearer ${workerSvc.result.apiToken!}` },
        });
        expect(svcRes.statusCode).toBe(403);

        // 2. Founder lists threads -> auto-creates active inbox thread
        const listRes = await app.inject({
          method: 'GET',
          url: '/api/founder-desk/threads',
          headers: { authorization: `Bearer ${coA.founderToken}` },
        });
        expect(listRes.statusCode).toBe(200);
        const listJson = listRes.json() as {
          inboxThread: { threadId: string; kind: string };
          taskThreads: unknown[];
        };
        expect(listJson.inboxThread.kind).toBe('inbox');
        const inboxThreadId = listJson.inboxThread.threadId;

        // 3. Same-company other human cannot read Alice's inbox thread
        const otherHumanInbox = await app.inject({
          method: 'GET',
          url: `/api/founder-desk/threads/${inboxThreadId}/messages`,
          headers: { authorization: `Bearer ${secondHuman.result.apiToken!}` },
        });
        expect(otherHumanInbox.statusCode).toBe(404);

        // 4. Upload real PNG image via streaming endpoint
        const uploadPng = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/attachments',
          headers: {
            authorization: `Bearer ${coA.founderToken}`,
            'content-type': 'application/octet-stream',
            'x-opc-filename': encodeURIComponent('封面素材.png'),
            'x-opc-mime-type': 'image/png',
            'x-opc-thread-id': inboxThreadId,
          },
          payload: TINY_PNG_BYTES,
        });
        expect(uploadPng.statusCode).toBe(201);
        const pngAtt = (uploadPng.json() as { attachment: Record<string, unknown> }).attachment;
        expect(pngAtt['mediaKind']).toBe('image');
        expect(pngAtt['mimeType']).toBe('image/png');
        expect(pngAtt['storageRef']).toBeUndefined();
        expect(pngAtt['contentHash']).toBeUndefined();
        const pngId = String(pngAtt['attachmentId']);

        // 5. Upload malicious SVG -> neutralized to application/octet-stream + attachment disposition
        const uploadSvg = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/attachments',
          headers: {
            authorization: `Bearer ${coA.founderToken}`,
            'content-type': 'application/octet-stream',
            'x-opc-filename': encodeURIComponent('evil.svg'),
            'x-opc-mime-type': 'image/svg+xml',
            'x-opc-thread-id': inboxThreadId,
          },
          payload: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
        });
        expect(uploadSvg.statusCode).toBe(201);
        const svgAtt = (uploadSvg.json() as { attachment: Record<string, unknown> }).attachment;
        expect(svgAtt['mediaKind']).toBe('other');
        expect(svgAtt['mimeType']).toBe('application/octet-stream');
        const svgId = String(svgAtt['attachmentId']);

        // 6. Stream ticket issuance, HTTP Range 206, security headers, cross-tenant denial, & immediate revocation
        const ticketRes = await app.inject({
          method: 'POST',
          url: `/api/media/${pngId}/stream-ticket`,
          headers: { authorization: `Bearer ${coA.founderToken}` },
        });
        expect(ticketRes.statusCode).toBe(200);
        const ticketBody = ticketRes.json() as { url: string; downloadUrl: string };
        expect(ticketBody.url).not.toContain(coA.founderToken);

        const rangeRes = await app.inject({
          method: 'GET',
          url: ticketBody.url,
          headers: { range: 'bytes=0-15' },
        });
        expect(rangeRes.statusCode).toBe(206);
        expect(rangeRes.headers['cache-control']).toBe('no-store');
        expect(rangeRes.headers['x-content-type-options']).toBe('nosniff');
        expect(String(rangeRes.headers['content-security-policy'])).toContain('sandbox');
        expect(rangeRes.headers['content-range']).toBe(
          `bytes 0-15/${TINY_PNG_BYTES.byteLength}`,
        );
        expect(rangeRes.rawPayload.byteLength).toBe(16);

        // Unsatisfiable & malformed Range headers return 416 with Content-Range: bytes */<totalSize>
        const unsatisfiableRangeRes = await app.inject({
          method: 'GET',
          url: ticketBody.url,
          headers: {
            range: `bytes=${TINY_PNG_BYTES.byteLength + 10}-${TINY_PNG_BYTES.byteLength + 20}`,
          },
        });
        expect(unsatisfiableRangeRes.statusCode).toBe(416);
        expect(unsatisfiableRangeRes.headers['content-range']).toBe(
          `bytes */${TINY_PNG_BYTES.byteLength}`,
        );

        const malformedRangeRes = await app.inject({
          method: 'GET',
          url: ticketBody.url,
          headers: { range: 'bytes=abc-def' },
        });
        expect(malformedRangeRes.statusCode).toBe(416);
        expect(malformedRangeRes.headers['content-range']).toBe(
          `bytes */${TINY_PNG_BYTES.byteLength}`,
        );

        // SVG content forces Content-Disposition: attachment
        const svgDownloadRes = await app.inject({
          method: 'GET',
          url: `/api/media/${svgId}/content`,
          headers: { authorization: `Bearer ${coA.founderToken}` },
        });
        expect(svgDownloadRes.statusCode).toBe(200);
        expect(String(svgDownloadRes.headers['content-disposition'])).toContain('attachment');
        expect(svgDownloadRes.headers['content-type']).toBe('application/octet-stream');

        // Company B denied from reading Company A media
        const crossTenantMedia = await app.inject({
          method: 'GET',
          url: `/api/media/${pngId}/content`,
          headers: { authorization: `Bearer ${coB.founderToken}` },
        });
        expect(crossTenantMedia.statusCode).toBe(404);

        // Upload & ticket by Charlie CoFounder, then deactivate Charlie -> existing ticket immediately rejected!
        const charlieInboxRes = await app.inject({
          method: 'GET',
          url: '/api/founder-desk/threads',
          headers: { authorization: `Bearer ${secondHuman.result.apiToken!}` },
        });
        const charlieInboxId = (charlieInboxRes.json() as { inboxThread: { threadId: string } })
          .inboxThread.threadId;
        const charlieUp = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/attachments',
          headers: {
            authorization: `Bearer ${secondHuman.result.apiToken!}`,
            'content-type': 'application/octet-stream',
            'x-opc-filename': 'charlie.png',
            'x-opc-mime-type': 'image/png',
            'x-opc-thread-id': charlieInboxId,
          },
          payload: TINY_PNG_BYTES,
        });
        const charlieAttId = (charlieUp.json() as { attachment: { attachmentId: string } })
          .attachment.attachmentId;
        const charlieTicket = (
          await app.inject({
            method: 'POST',
            url: `/api/media/${charlieAttId}/stream-ticket`,
            headers: { authorization: `Bearer ${secondHuman.result.apiToken!}` },
          })
        ).json() as { url: string };
        expect(
          (await app.inject({ method: 'GET', url: charlieTicket.url })).statusCode,
        ).toBe(200);

        await pool.query('UPDATE opc.principal SET active = false WHERE id = $1', [
          secondHuman.result.principalId,
        ]);
        const revokedTicketRes = await app.inject({ method: 'GET', url: charlieTicket.url });
        expect(revokedTicketRes.statusCode).toBe(401);

        // Expired stream-ticket is rejected with 401 UNAUTHORIZED
        const expiredTicketTargetMs = Date.now() + 6 * 60 * 1000;
        const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(expiredTicketTargetMs);
        let expiredTicketRes;
        try {
          expiredTicketRes = await app.inject({ method: 'GET', url: ticketBody.url });
        } finally {
          dateNowSpy.mockRestore();
        }
        expect(expiredTicketRes.statusCode).toBe(401);
        expect(expiredTicketRes.json()).toMatchObject({
          error: {
            code: 'UNAUTHORIZED',
            message: expect.stringMatching(/expired/i),
          },
        });

        // 7. Threaded multimodal chat -> passes image_url contentParts, persists turns, replays idempotently, rejects digest conflict
        const chatReqId = randomUUID();
        const chat1 = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${coA.founderToken}` },
          payload: {
            requestId: chatReqId,
            threadId: inboxThreadId,
            attachmentIds: [pngId],
            messages: [{ role: 'user', content: '请帮我根据这张图做封面优化' }],
          },
        });
        expect(chat1.statusCode).toBe(200);
        const chat1Json = chat1.json() as {
          mode: string;
          assistantMessageId: string;
          proposalId: string;
          publicProposal: Record<string, unknown>;
        };
        expect(chat1Json.mode).toBe('proposal');
        expect(capturedPayloads.length).toBe(1);
        const sentMessages = capturedPayloads[0]!['messages'] as Array<Record<string, unknown>>;
        const lastUserMsg = sentMessages[sentMessages.length - 1]!;
        expect(Array.isArray(lastUserMsg['content'])).toBe(true);

        // Idempotent replay -> ZERO extra model call!
        const chat1Replay = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${coA.founderToken}` },
          payload: {
            requestId: chatReqId,
            threadId: inboxThreadId,
            attachmentIds: [pngId],
            messages: [{ role: 'user', content: '请帮我根据这张图做封面优化' }],
          },
        });
        expect(chat1Replay.statusCode).toBe(200);
        expect(capturedPayloads.length).toBe(1);

        // Conflicting digest on same requestId -> 409 IDEMPOTENCY_CONFLICT
        const chat1Conflict = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${coA.founderToken}` },
          payload: {
            requestId: chatReqId,
            threadId: inboxThreadId,
            attachmentIds: [pngId],
            messages: [{ role: 'user', content: '完全不同的篡改请求' }],
          },
        });
        expect(chat1Conflict.statusCode).toBe(409);

        // Deterministic pre-effect 4xx vision fallback -> transparently falls back to text-only
        const png2Up = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/attachments',
          headers: {
            authorization: `Bearer ${coA.founderToken}`,
            'content-type': 'application/octet-stream',
            'x-opc-filename': 'fallback.png',
            'x-opc-mime-type': 'image/png',
            'x-opc-thread-id': inboxThreadId,
          },
          payload: TINY_PNG_BYTES,
        });
        const png2Id = (png2Up.json() as { attachment: { attachmentId: string } }).attachment
          .attachmentId;
        const fallbackChat = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${coA.founderToken}` },
          payload: {
            requestId: randomUUID(),
            threadId: inboxThreadId,
            attachmentIds: [png2Id],
            messages: [{ role: 'user', content: '再看下这张图' }],
          },
        });
        expect(fallbackChat.statusCode).toBe(200);
        expect((fallbackChat.json() as { mode: string }).mode).toBe('clarify');
        expect(callCounter).toBe(3);

        // 8. Bind-Before-READY guard rejects direct READY transition on unbound proposal-managed draft
        const unboundTask = await createTask(bus, {
          companyId: coA.companyId,
          actorPrincipalId: coA.founderPrincipalId,
          idempotencyKey: `unbound:${randomUUID()}`,
          title: 'Unbound Proposal Draft',
          metadata: { founderProposalDispatchId: randomUUID() },
          steps: [{ stepKey: 's1', title: 'Step 1', executionTier: 'T1' }],
        });
        const guardRes = await app.inject({
          method: 'POST',
          url: `/api/tasks/${unboundTask.result.taskId}/transition`,
          headers: { authorization: `Bearer ${coA.founderToken}` },
          payload: {
            targetStatus: 'READY',
            expectedVersion: 1,
            idempotencyKey: `guard-ready:${randomUUID()}`,
          },
        });
        expect(guardRes.statusCode).toBe(409);

        // 9. Server-orchestrated dispatch-proposal -> creates task, seeds task thread, binds attachments, transitions READY
        const dispatchRes = await app.inject({
          method: 'POST',
          url: `/api/founder-desk/threads/${inboxThreadId}/dispatch-proposal`,
          headers: { authorization: `Bearer ${coA.founderToken}` },
          payload: {
            sourceMessageId: chat1Json.assistantMessageId,
            proposalId: chat1Json.proposalId,
            draft: chat1Json.publicProposal,
            attachmentIds: [pngId],
          },
        });
        expect(dispatchRes.statusCode).toBe(200);
        const dispatchBody = dispatchRes.json() as {
          taskId: string;
          taskThreadId: string;
          taskStatus: string;
          dispatch: Record<string, unknown>;
        };
        expect(dispatchBody.taskStatus).toBe('READY');
        expect(dispatchBody.taskThreadId).toBeTruthy();

        // Task deliverables already expose bound input attachment with zero internal fields
        const delivRes = await app.inject({
          method: 'GET',
          url: `/api/tasks/${dispatchBody.taskId}/deliverables?audience=user`,
          headers: { authorization: `Bearer ${coA.founderToken}` },
        });
        expect(delivRes.statusCode).toBe(200);
        const delivJson = delivRes.json() as {
          inputAttachments: Array<Record<string, unknown>>;
        };
        expect(delivJson.inputAttachments.length).toBe(1);
        expect(delivJson.inputAttachments[0]!['filename']).toBe('封面素材.png');
        expect(delivJson.inputAttachments[0]!['storageRef']).toBeUndefined();
        expect(delivJson.inputAttachments[0]!['contentHash']).toBeUndefined();

        // 10. Legacy COMPLETED task discoverable via search, opens dedicated thread, supports post-COMPLETED follow-up chat
        const legacyTask = await createTask(bus, {
          companyId: coA.companyId,
          actorPrincipalId: coA.founderPrincipalId,
          idempotencyKey: `legacy:${randomUUID()}`,
          title: '2025年度品牌复盘（历史已完成任务）',
          goal: '沉淀年度品牌增长复盘',
          steps: [{ stepKey: 's1', title: '输出复盘', executionTier: 'T1' }],
        });
        await pool.query(
          `UPDATE opc.task SET status = 'COMPLETED', completed_at = clock_timestamp() WHERE id = $1`,
          [legacyTask.result.taskId],
        );

        const searchThreads = await app.inject({
          method: 'GET',
          url: `/api/founder-desk/threads?q=${encodeURIComponent('历史已完成')}&limit=10`,
          headers: { authorization: `Bearer ${coA.founderToken}` },
        });
        expect(searchThreads.statusCode).toBe(200);
        const searchBody = searchThreads.json() as {
          taskThreads: Array<{ taskId: string; threadId: string | null; status: string }>;
        };
        expect(searchBody.taskThreads.some((t) => t.taskId === legacyTask.result.taskId)).toBe(true);

        const openLegacy = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/threads',
          headers: { authorization: `Bearer ${coA.founderToken}` },
          payload: { kind: 'task', taskId: legacyTask.result.taskId },
        });
        expect(openLegacy.statusCode).toBe(200);
        const legacyThreadId = (openLegacy.json() as { thread: { threadId: string } }).thread
          .threadId;

        const followUpChat = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${coA.founderToken}` },
          payload: {
            requestId: randomUUID(),
            threadId: legacyThreadId,
            messages: [{ role: 'user', content: '这份已完成复盘还能沿用到明年吗？' }],
          },
        });
        expect(followUpChat.statusCode).toBe(200);
        expect((followUpChat.json() as { mode: string }).mode).toBe('status_answer');

        // Verify persisted messages reload cleanly without internal field leakage
        const legacyHistory = await app.inject({
          method: 'GET',
          url: `/api/founder-desk/threads/${legacyThreadId}/messages`,
          headers: { authorization: `Bearer ${coA.founderToken}` },
        });
        expect(legacyHistory.statusCode).toBe(200);
        const legacyHistJson = legacyHistory.json() as {
          taskStatus: string;
          messages: Array<Record<string, unknown>>;
        };
        expect(legacyHistJson.taskStatus).toBe('COMPLETED');
        expect(legacyHistJson.messages.length).toBe(2);
      } finally {
        await app.close();
      }
    });
  }, 60_000);

  it('executes real Docker FFmpeg video trimming via worker media.process_files tool, surfaces playable MP4 deliverable in User View, and preserves media across M5 DR restore', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `media-store-${randomUUID()}`));
      const sandboxRunner = new DockerSandboxRunner();

      // Generate a tiny real 2-second MP4 video clip using opc-media-sandbox:local
      let generatedMp4Bytes: Uint8Array | null = null;
      const genRes = await sandboxRunner.run({
        runId: `gen_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        image: 'opc-media-sandbox:local',
        command: [
          'ffmpeg',
          '-y',
          '-f',
          'lavfi',
          '-i',
          'color=c=blue:s=160x120:d=2',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-movflags',
          '+faststart',
          '/output/source.mp4',
        ],
        networkMode: 'none',
        timeoutMs: 60_000,
        memoryMb: 512,
        tmpfsSizeMb: 128,
        binaryOutputFilePaths: ['source.mp4'],
        onBinaryOutput: async (_relPath, verifiedHostPath) => {
          generatedMp4Bytes = new Uint8Array(await readFile(verifiedHostPath));
        },
      });
      expect(genRes.exitCode).toBe(0);
      expect(generatedMp4Bytes).not.toBeNull();
      expect(generatedMp4Bytes!.byteLength).toBeGreaterThan(500);

      const co = await bootstrapCompany(pool, {
        companyName: 'Video Studio Co',
        founderName: 'Video Founder',
        capMicroUsd: microUsd(200_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 6, maxQueued: 16, maxWaitMs: 10_000 },
        idempotencyKey: `vboot:${randomUUID()}`,
      });
      await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `vworker:${randomUUID()}`,
        kind: 'service',
        name: 'Video Worker',
        permissions: ['org.request.route', 'usage.settle', 'action.reconcile', 'step.claim'],
      });
      await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `venv:${randomUUID()}`,
        accountId: co.budgetAccountId,
        label: 'Video Envelope',
        capMicroUsd: microUsd(50_000_000n),
      });

      let workerTurn = 0;
      let uploadedVideoId = '';
      let uploadedSafeFilename = '';

      const workerModelGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'mock-video',
          modelId: 'codex/gpt-6-luna',
          supportsStreaming: true,
          supportsToolCalls: true,
          supportsJsonMode: true,
          supportsVision: true,
          maxContextTokens: 128_000,
          maxOutputTokens: 4_096,
        }),
        async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
          workerTurn += 1;
          const allText = req.messages.map((m) => m.content).join('\n');
          let responseJson: string;
          if (workerTurn === 1) {
            expect(allText).toContain('[TASK_MEDIA_ATTACHMENTS]');
            expect(allText).toContain('media.process_files');
            expect(allText).toContain(uploadedVideoId);
            responseJson = JSON.stringify({
              type: 'call_tool',
              toolName: 'media.process_files',
              args: {
                inputAttachmentIds: [uploadedVideoId],
                command: [
                  'ffmpeg',
                  '-y',
                  '-i',
                  `/input/${uploadedSafeFilename}`,
                  '-t',
                  '1',
                  '-c',
                  'copy',
                  '-movflags',
                  '+faststart',
                  '/output/clipped_1s.mp4',
                ],
                outputFiles: [
                  {
                    path: 'clipped_1s.mp4',
                    mimeType: 'video/mp4',
                    filename: '前1秒精选成片.mp4',
                    summary: '已截取原视频前 1 秒并保持无损画质',
                  },
                ],
                timeoutMs: 60_000,
              },
            });
          } else {
            expect(allText).toContain('producedAttachments');
            responseJson = JSON.stringify({
              type: 'complete',
              summary: '已完成视频前 1 秒剪辑并导出可播放成片。',
              outputText: '### 视频剪辑完成\n\n已将上传的原视频精准裁剪为前 **1 秒** 成片，可直接在线播放或下载。',
            });
          }
          yield { type: 'chunk', delta: responseJson, index: 0 };
          yield {
            type: 'done',
            finishReason: 'stop',
            fullText: responseJson,
            usage: {
              inputTokens: 300,
              outputTokens: 120,
              costMicroUsd: nonNegativeMicroUsd(100n),
            },
            usageReported: true,
          };
        },
      };

      const app = createOpcServer({
        pool,
        bus,
        artifactStore,
        sandboxRunner,
        modelGateway: workerModelGateway,
        mcpGateway: new ManagedMcpGateway(),
      });

      const runtime = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        sandboxRunner,
        modelGateway: workerModelGateway,
        mcpGateway: new ManagedMcpGateway(),
        options: {
          enabled: true,
          autoStart: false,
          mediaSandboxImage: 'opc-media-sandbox:local',
        },
      });

      try {
        // Create task in DRAFT, open its thread, upload the real MP4 video, then transition READY
        const taskRes = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `vtask:${randomUUID()}`,
          title: '剪辑宣传视频前1秒',
          goal: '把上传的视频裁剪成前 1 秒的精华片段',
          steps: [{ stepKey: 'edit_video', title: '裁剪视频并导出成片', executionTier: 'T1' }],
        });
        const vTaskId = taskRes.result.taskId;

        const threadRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/threads',
          headers: { authorization: `Bearer ${co.founderToken}` },
          payload: { kind: 'task', taskId: vTaskId },
        });
        expect(threadRes.statusCode).toBe(200);
        const vThreadId = (threadRes.json() as { thread: { threadId: string } }).thread.threadId;

        const uploadVid = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/attachments',
          headers: {
            authorization: `Bearer ${co.founderToken}`,
            'content-type': 'application/octet-stream',
            'x-opc-filename': encodeURIComponent('原始素材.mp4'),
            'x-opc-mime-type': 'video/mp4',
            'x-opc-thread-id': vThreadId,
            'x-opc-task-id': vTaskId,
          },
          payload: Buffer.from(generatedMp4Bytes!),
        });
        expect(uploadVid.statusCode).toBe(201);
        const vidJson = (uploadVid.json() as { attachment: { attachmentId: string; mediaKind: string; mimeType: string } })
          .attachment;
        expect(vidJson.mediaKind).toBe('video');
        expect(vidJson.mimeType).toBe('video/mp4');
        uploadedVideoId = vidJson.attachmentId;

        const safeRow = await pool.query<{ safe_filename: string }>(
          'SELECT safe_filename FROM opc.media_attachment WHERE id = $1',
          [uploadedVideoId],
        );
        uploadedSafeFilename = safeRow.rows[0]!.safe_filename;

        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          taskId: vTaskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `vready:${randomUUID()}`,
        });

        // Tick background runtime once -> claims step, runs real Docker ffmpeg, publishes output MP4, submits step result!
        const tick = await runtime.tick();
        expect(tick.errors).toEqual([]);
        expect(tick.executedSteps).toBe(1);

        // Fetch User View deliverables -> verify playable MP4 deliverable & zero leaked internals!
        const deliv = await app.inject({
          method: 'GET',
          url: `/api/tasks/${vTaskId}/deliverables?audience=user`,
          headers: { authorization: `Bearer ${co.founderToken}` },
        });
        expect(deliv.statusCode).toBe(200);
        const delivBody = deliv.json() as {
          inputAttachments: Array<{ attachmentId: string; filename: string; mediaKind: string }>;
          steps: Array<{
            reviewStatus: string;
            mediaDeliverables: Array<Record<string, unknown>>;
          }>;
        };
        expect(delivBody.inputAttachments.length).toBe(1);
        expect(delivBody.steps[0]!.reviewStatus).toBe('PENDING_REVIEW');
        expect(delivBody.steps[0]!.mediaDeliverables.length).toBe(1);
        const outMedia = delivBody.steps[0]!.mediaDeliverables[0]!;
        expect(outMedia['filename']).toBe('前1秒精选成片.mp4');
        expect(outMedia['mediaKind']).toBe('video');
        expect(outMedia['mimeType']).toBe('video/mp4');
        expect(outMedia['storageRef']).toBeUndefined();
        expect(outMedia['contentHash']).toBeUndefined();

        // Stream the produced MP4 via short-lived ticket with HTTP Range 206!
        const outId = String(outMedia['attachmentId']);
        const outTicket = (
          await app.inject({
            method: 'POST',
            url: `/api/media/${outId}/stream-ticket`,
            headers: { authorization: `Bearer ${co.founderToken}` },
          })
        ).json() as { url: string };
        const outRange = await app.inject({
          method: 'GET',
          url: outTicket.url,
          headers: { range: 'bytes=0-31' },
        });
        expect(outRange.statusCode).toBe(206);
        expect(outRange.headers['content-type']).toBe('video/mp4');
        expect(outRange.headers['cache-control']).toBe('no-store');
        expect(outRange.rawPayload.subarray(4, 8).toString('ascii')).toBe('ftyp');

        // Verify M5 DR backup + independent restore preserves BOTH input & output media blobs!
        const anchorDir = join(tempRoot, `anchor-${randomUUID()}`);
        const epochAnchor = new FileExternalEpochAnchor(anchorDir);
        const backup = await createVerifiedBackupSnapshot(bus, artifactStore, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `vbackup:${randomUUID()}`,
        });
        const drill = await executeDisasterRecoveryDrill(
          bus,
          artifactStore,
          {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            backupSnapshotId: backup.result.snapshotId,
            externalAnchorEpoch: 2,
            reconciliationInventoryRef: 'dr:phase-a-media',
            approvalRef: 'appr:phase-a-dr',
            idempotencyKey: `vdrill:${randomUUID()}`,
          },
          {
            epochAnchor,
            createRestoreTarget: async ({ drillId }) =>
              await createEphemeralPgRestoreTarget({
                sourcePool: pool,
                migrationsDir: REPO_MIGRATIONS_DIR,
                label: `pa_${drillId.slice(0, 6)}`,
              }),
          },
        );
        expect(drill.result.verdict).toBe('REARM_CANDIDATE');
        expect(drill.result.blockingReasons).toEqual([]);
      } finally {
        await app.close();
      }
    });
  }, 120_000);
});
