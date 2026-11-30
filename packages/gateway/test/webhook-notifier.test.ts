import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  WebhookNotificationAdapter,
  type NotificationPayload,
  type WebhookChannel,
} from '../src/index.js';

interface ReceivedWebhook {
  readonly headers: IncomingMessage['headers'];
  readonly rawBody: string;
  readonly jsonBody: Record<string, unknown>;
}

async function startWebhookReceiver(
  handler: (req: IncomingMessage, res: ServerResponse, rawBody: string) => void | Promise<void>,
): Promise<{
  readonly url: string;
  readonly received: ReceivedWebhook[];
  readonly close: () => Promise<void>;
}> {
  const received: ReceivedWebhook[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      received.push({
        headers: req.headers,
        rawBody,
        jsonBody: JSON.parse(rawBody) as Record<string, unknown>,
      });
      void Promise.resolve(handler(req, res, rawBody)).catch(() => {
        if (!res.destroyed) {
          res.destroy();
        }
      });
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}/webhook`,
    received,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err !== undefined) {
            reject(err);
            return;
          }
          resolve();
        });
      });
    },
  };
}

const SAMPLE_PAYLOAD: NotificationPayload = {
  eventKind: 'approval_requested',
  companyId: 'cmp_123',
  title: 'Spend Approval Needed',
  summary: 'Task T-42 requests $12.50 budget increase.',
  details: { taskId: 'T-42', amountMicroUsd: '12500000' },
  occurredAt: '2026-11-30T06:00:00.000Z',
};

describe('WebhookNotificationAdapter', () => {
  let activeClose: (() => Promise<void>) | undefined;

  afterEach(async () => {
    if (activeClose !== undefined) {
      await activeClose();
      activeClose = undefined;
    }
  });

  it.each<WebhookChannel>(['generic', 'feishu', 'telegram', 'slack'])(
    'formats and delivers %s channel payload with HMAC-SHA256 signature',
    async (channel) => {
      const secret = 'whsec_test_signing_key';
      const receiver = await startWebhookReceiver((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      activeClose = receiver.close;

      const notifier = new WebhookNotificationAdapter({
        url: receiver.url,
        channel,
        secret,
        ...(channel === 'telegram' ? { telegramChatId: '-100123456' } : {}),
      });

      const receipt = await notifier.notify(SAMPLE_PAYLOAD);
      expect(receipt).toEqual({
        delivered: true,
        statusCode: 200,
      });

      expect(receiver.received).toHaveLength(1);
      const item = receiver.received[0];
      expect(item).toBeDefined();

      const expectedSig = `sha256=${createHmac('sha256', secret)
        .update(item?.rawBody ?? '', 'utf8')
        .digest('hex')}`;
      expect(item?.headers['x-opc-signature']).toBe(expectedSig);
      expect(item?.headers['content-type']).toContain('application/json');

      const body = item?.jsonBody ?? {};
      if (channel === 'generic') {
        expect(body['eventKind']).toBe('approval_requested');
        expect(body['companyId']).toBe('cmp_123');
        expect(body['title']).toBe('Spend Approval Needed');
      } else if (channel === 'feishu') {
        expect(body['msg_type']).toBe('text');
        const content = body['content'] as Record<string, unknown>;
        expect(String(content['text'])).toContain('Spend Approval Needed');
      } else if (channel === 'telegram') {
        expect(body['chat_id']).toBe('-100123456');
        expect(String(body['text'])).toContain('Spend Approval Needed');
      } else if (channel === 'slack') {
        expect(String(body['text'])).toContain('Spend Approval Needed');
        expect(Array.isArray(body['blocks'])).toBe(true);
      }
    },
  );

  it('omits X-OPC-Signature header when secret is not configured', async () => {
    const receiver = await startWebhookReceiver((_req, res) => {
      res.writeHead(204);
      res.end();
    });
    activeClose = receiver.close;

    const notifier = new WebhookNotificationAdapter({
      url: receiver.url,
      channel: 'generic',
    });

    const receipt = await notifier.notify({
      ...SAMPLE_PAYLOAD,
      eventKind: 'budget_frozen',
    });
    expect(receipt).toEqual({
      delivered: true,
      statusCode: 204,
    });
    expect(receiver.received[0]?.headers['x-opc-signature']).toBeUndefined();
  });

  it('returns non-throwing failure receipt on timeout and non-2xx responses without leaking secret', async () => {
    const secret = 'whsec_hidden_secret_123';
    const slowReceiver = await startWebhookReceiver((_req, res) => {
      // Never respond within 40ms
      setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(200);
          res.end();
        }
      }, 200);
    });
    activeClose = slowReceiver.close;

    const timeoutNotifier = new WebhookNotificationAdapter({
      url: slowReceiver.url,
      secret,
      timeoutMs: 40,
    });

    const timeoutReceipt = await timeoutNotifier.notify({
      ...SAMPLE_PAYLOAD,
      eventKind: 'company_stopped',
    });
    expect(timeoutReceipt.delivered).toBe(false);
    expect(timeoutReceipt.statusCode).toBeUndefined();
    expect(timeoutReceipt.error).toBeDefined();
    expect(timeoutReceipt.error).not.toContain(secret);

    await slowReceiver.close();
    activeClose = undefined;

    const errorReceiver = await startWebhookReceiver((_req, res) => {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('Bad Gateway');
    });
    activeClose = errorReceiver.close;

    const errorNotifier = new WebhookNotificationAdapter({
      url: errorReceiver.url,
      secret,
      timeoutMs: 1_000,
    });

    const errorReceipt = await errorNotifier.notify({
      ...SAMPLE_PAYLOAD,
      eventKind: 'alert_summary',
    });
    expect(errorReceipt.delivered).toBe(false);
    expect(errorReceipt.statusCode).toBe(502);
    expect(errorReceipt.error).toBeDefined();
    expect(errorReceipt.error).not.toContain(secret);
  });

  it('cancels response.body on both 2xx and non-2xx responses to release sockets deterministically', async () => {
    const cancelCalls: number[] = [];
    let nextStatus = 200;

    const notifier = new WebhookNotificationAdapter({
      url: 'http://127.0.0.1:9999/webhook',
      fetchFn: async () => {
        const status = nextStatus;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([123, 125]));
          },
          cancel() {
            cancelCalls.push(status);
          },
        });
        return new Response(body, { status });
      },
    });

    const okReceipt = await notifier.notify(SAMPLE_PAYLOAD);
    expect(okReceipt).toEqual({ delivered: true, statusCode: 200 });

    nextStatus = 500;
    const errReceipt = await notifier.notify(SAMPLE_PAYLOAD);
    expect(errReceipt).toEqual({
      delivered: false,
      statusCode: 500,
      error: 'Webhook endpoint returned HTTP 500',
    });

    expect(cancelCalls).toEqual([200, 500]);
  });
});
