import { createHmac } from 'node:crypto';
import { OpcError } from '@opc/shared';
import type { FetchLike } from '../model/http-model-gateway.js';

const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000;

/**
 * Supported OPC OS notification event kinds.
 */
export type NotificationEventKind =
  | 'approval_requested'
  | 'company_stopped'
  | 'budget_frozen'
  | 'alert_summary';

/**
 * Supported outbound webhook target formats.
 */
export type WebhookChannel = 'generic' | 'feishu' | 'telegram' | 'slack';

/**
 * Structured notification payload delivered by `WebhookNotificationAdapter`.
 */
export interface NotificationPayload {
  readonly eventId?: string;
  readonly eventKind: NotificationEventKind;
  readonly companyId: string;
  readonly title: string;
  readonly summary: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly occurredAt: string;
}

/**
 * Non-throwing delivery receipt returned by `WebhookNotificationAdapter.notify`.
 */
export interface WebhookDeliveryResult {
  readonly delivered: boolean;
  readonly statusCode?: number;
  readonly error?: string;
}

/**
 * Configuration options for `WebhookNotificationAdapter`.
 */
export interface WebhookNotificationAdapterOptions {
  readonly url: string;
  readonly channel?: WebhookChannel;
  readonly secret?: string;
  readonly timeoutMs?: number;
  readonly telegramChatId?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetchFn?: FetchLike;
}

function validateWebhookUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new OpcError('VALIDATION_ERROR', 'WebhookNotificationAdapter url must be a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new OpcError(
      'VALIDATION_ERROR',
      'WebhookNotificationAdapter url must use http or https',
    );
  }
  return rawUrl;
}

function sanitizeSecretText(text: string, secret: string | undefined): string {
  if (secret === undefined || secret.length === 0) {
    return text;
  }
  return text.split(secret).join('[REDACTED]');
}

function buildHumanText(payload: NotificationPayload): string {
  const lines = [
    `[OPC:${payload.eventKind}] ${payload.title}`,
    `Company: ${payload.companyId}`,
    `Time: ${payload.occurredAt}`,
    payload.summary,
  ];
  if (payload.details !== undefined && Object.keys(payload.details).length > 0) {
    lines.push(`Details: ${JSON.stringify(payload.details)}`);
  }
  return lines.join('\n');
}

/**
 * Formats a `NotificationPayload` for the requested webhook channel.
 */
export function formatWebhookPayload(
  channel: WebhookChannel,
  payload: NotificationPayload,
  options?: { readonly telegramChatId?: string },
): Readonly<Record<string, unknown>> {
  switch (channel) {
    case 'generic': {
      return {
        eventKind: payload.eventKind,
        companyId: payload.companyId,
        title: payload.title,
        summary: payload.summary,
        ...(payload.details !== undefined ? { details: payload.details } : {}),
        occurredAt: payload.occurredAt,
      };
    }
    case 'feishu': {
      return {
        msg_type: 'text',
        content: {
          text: buildHumanText(payload),
        },
      };
    }
    case 'telegram': {
      return {
        ...(options?.telegramChatId !== undefined ? { chat_id: options.telegramChatId } : {}),
        text: buildHumanText(payload),
      };
    }
    case 'slack': {
      const headerText = `[OPC:${payload.eventKind}] ${payload.title}`;
      const bodyLines = [
        `*Company:* \`${payload.companyId}\``,
        `*Time:* ${payload.occurredAt}`,
        payload.summary,
      ];
      if (payload.details !== undefined && Object.keys(payload.details).length > 0) {
        bodyLines.push(`\`\`\`${JSON.stringify(payload.details)}\`\`\``);
      }
      return {
        text: `${headerText} — ${payload.summary}`,
        blocks: [
          {
            type: 'header',
            text: {
              type: 'plain_text',
              text: headerText.slice(0, 150),
            },
          },
          {
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: bodyLines.join('\n'),
            },
          },
        ],
      };
    }
  }
}

/**
 * Computes the `X-OPC-Signature` HMAC-SHA256 header value over an exact UTF-8 JSON body.
 */
export function signWebhookBody(bodyJson: string, secret: string): string {
  const digest = createHmac('sha256', secret).update(bodyJson, 'utf8').digest('hex');
  return `sha256=${digest}`;
}

/**
 * Bounded-timeout, optionally HMAC-SHA256-signed webhook notification adapter.
 */
export class WebhookNotificationAdapter {
  readonly #url: string;
  readonly #channel: WebhookChannel;
  readonly #secret: string | undefined;
  readonly #timeoutMs: number;
  readonly #telegramChatId: string | undefined;
  readonly #extraHeaders: Readonly<Record<string, string>>;
  readonly #fetchFn: FetchLike;

  constructor(options: WebhookNotificationAdapterOptions) {
    this.#url = validateWebhookUrl(options.url);
    const timeoutMs = options.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'WebhookNotificationAdapter timeoutMs must be a positive number',
      );
    }

    this.#channel = options.channel ?? 'generic';
    this.#secret = options.secret;
    this.#timeoutMs = timeoutMs;
    this.#telegramChatId = options.telegramChatId;
    this.#extraHeaders = { ...options.headers };
    this.#fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  }

  /**
   * Formats and POSTs a notification payload. Never throws on remote delivery failures.
   */
  async notify(
    payload: NotificationPayload,
    signal?: AbortSignal,
  ): Promise<WebhookDeliveryResult> {
    if (signal?.aborted) {
      return {
        delivered: false,
        error: 'Notification delivery aborted before send',
      };
    }

    const formatted = formatWebhookPayload(
      this.#channel,
      payload,
      this.#telegramChatId !== undefined ? { telegramChatId: this.#telegramChatId } : undefined,
    );
    const bodyJson = JSON.stringify(formatted);

    const headers: Record<string, string> = {
      ...this.#extraHeaders,
      'Content-Type': 'application/json; charset=utf-8',
    };
    if (payload.eventId !== undefined && payload.eventId.trim().length > 0) {
      headers['X-OPC-Event-Id'] = payload.eventId.trim();
    }
    if (this.#secret !== undefined && this.#secret.length > 0) {
      headers['X-OPC-Signature'] = signWebhookBody(bodyJson, this.#secret);
    }

    const controller = new AbortController();
    let timedOut = false;

    const onAbort = (): void => {
      controller.abort(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Webhook delivery timed out after ${this.#timeoutMs}ms`));
    }, this.#timeoutMs);

    let response: Response | undefined;
    try {
      response = await this.#fetchFn(this.#url, {
        method: 'POST',
        headers,
        body: bodyJson,
        signal: controller.signal,
      });

      if (response.ok) {
        return {
          delivered: true,
          statusCode: response.status,
        };
      }

      return {
        delivered: false,
        statusCode: response.status,
        error: `Webhook endpoint returned HTTP ${response.status}`,
      };
    } catch (err: unknown) {
      if (timedOut) {
        return {
          delivered: false,
          error: `Webhook delivery timed out after ${this.#timeoutMs}ms`,
        };
      }
      if (signal?.aborted) {
        return {
          delivered: false,
          error: 'Webhook delivery aborted',
        };
      }
      const message =
        err instanceof Error
          ? sanitizeSecretText(err.message, this.#secret)
          : 'Webhook delivery failed';
      return {
        delivered: false,
        error: message,
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (response !== undefined) {
        await response.body?.cancel().catch(() => {});
      }
    }
  }
}
