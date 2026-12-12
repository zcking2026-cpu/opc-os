import { OpcError } from '@opc/shared';

export const DEFAULT_HTTP_GATEWAY_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MIN_HTTP_GATEWAY_MAX_RESPONSE_BYTES = 256;
export const MAX_HTTP_GATEWAY_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

export function validateMaxResponseBytes(
  raw: number | undefined,
  defaultValue: number,
  label: string,
): number {
  const effective = raw ?? defaultValue;
  if (
    typeof effective !== 'number' ||
    !Number.isInteger(effective) ||
    effective < MIN_HTTP_GATEWAY_MAX_RESPONSE_BYTES ||
    effective > MAX_HTTP_GATEWAY_MAX_RESPONSE_BYTES
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `${label} must be an integer between ${MIN_HTTP_GATEWAY_MAX_RESPONSE_BYTES} and ${MAX_HTTP_GATEWAY_MAX_RESPONSE_BYTES}`,
      { maxResponseBytes: raw },
    );
  }
  return effective;
}

/**
 * Options for `readBoundedResponseText`.
 */
export interface ReadBoundedResponseTextOptions {
  readonly maxBytes: number;
  readonly limitErrorMessage: string;
  readonly errorDetails?: Record<string, unknown>;
  readonly truncateOnLimit?: boolean;
}

/**
 * Reads an HTTP `Response` body as UTF-8 text while enforcing a strict `Content-Length` pre-check
 * and streaming byte cap to prevent unbounded memory growth.
 */
export async function readBoundedResponseText(
  response: Response,
  options: ReadBoundedResponseTextOptions,
): Promise<string> {
  const { maxBytes, limitErrorMessage, errorDetails, truncateOnLimit = false } = options;

  if (!truncateOnLimit) {
    const rawContentLength = response.headers?.get?.('content-length')?.trim();
    if (rawContentLength !== undefined && /^\d+$/.test(rawContentLength)) {
      const declaredLength = Number(rawContentLength);
      if (!Number.isSafeInteger(declaredLength) || declaredLength > maxBytes) {
        await response.body?.cancel?.().catch(() => undefined);
        throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', limitErrorMessage, {
          ...errorDetails,
          maxResponseBytes: maxBytes,
        });
      }
    }
  }

  if (
    response.body !== null &&
    response.body !== undefined &&
    typeof response.body.getReader === 'function'
  ) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let exceeded = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value !== undefined) {
          const chunk =
            value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBufferLike);
          if (totalBytes + chunk.byteLength > maxBytes) {
            exceeded = true;
            if (truncateOnLimit) {
              const remaining = maxBytes - totalBytes;
              if (remaining > 0) {
                chunks.push(chunk.subarray(0, remaining));
                totalBytes += remaining;
              }
            }
            await reader.cancel().catch(() => undefined);
            break;
          }
          totalBytes += chunk.byteLength;
          chunks.push(chunk);
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore if stream lock was already released or cancelled.
      }
    }

    if (exceeded && !truncateOnLimit) {
      throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', limitErrorMessage, {
        ...errorDetails,
        maxResponseBytes: maxBytes,
      });
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8');
  }

  if (typeof response.text === 'function') {
    const rawText = await response.text();
    const byteLen = Buffer.byteLength(rawText, 'utf8');
    if (byteLen > maxBytes) {
      if (!truncateOnLimit) {
        throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', limitErrorMessage, {
          ...errorDetails,
          maxResponseBytes: maxBytes,
        });
      }
      return Buffer.from(rawText, 'utf8').subarray(0, maxBytes).toString('utf8');
    }
    return rawText;
  }

  if (typeof response.json === 'function') {
    const jsonVal = await response.json();
    const rawText = JSON.stringify(jsonVal) ?? '';
    const byteLen = Buffer.byteLength(rawText, 'utf8');
    if (byteLen > maxBytes) {
      if (!truncateOnLimit) {
        throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', limitErrorMessage, {
          ...errorDetails,
          maxResponseBytes: maxBytes,
        });
      }
      return Buffer.from(rawText, 'utf8').subarray(0, maxBytes).toString('utf8');
    }
    return rawText;
  }

  return '';
}
