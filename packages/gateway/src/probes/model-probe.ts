import type { ModelProbeResult } from './types.js';

interface OpenAiStreamError {
  readonly message?: string;
  readonly type?: string;
  readonly code?: string | number;
}

interface OpenAiStreamChunk {
  readonly error?: OpenAiStreamError | null;
  readonly choices?: readonly {
    readonly delta?: { readonly content?: string };
  }[];
  readonly usage?: {
    readonly prompt_tokens?: number;
    readonly completion_tokens?: number;
  };
}

interface ParsedSseResult {
  readonly content: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly errorMessage?: string;
}

function formatStreamError(err: OpenAiStreamError): string {
  if (typeof err === 'object' && err !== null) {
    if (typeof err.message === 'string' && err.message.trim().length > 0) {
      return err.message.trim();
    }
    if (typeof err.type === 'string' && err.type.trim().length > 0) {
      return err.type.trim();
    }
  }
  return JSON.stringify(err);
}

async function readResponseText(response: Response): Promise<string> {
  if (!response.body || typeof response.body.getReader !== 'function') {
    return await response.text();
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    parts.push(decoder.decode(value, { stream: true }));
  }
  parts.push(decoder.decode());
  return parts.join('');
}

function parseSseStreamBody(textBody: string): ParsedSseResult {
  let content = '';
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let sawSseDataLine = false;

  for (const rawLine of textBody.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) {
      continue;
    }
    sawSseDataLine = true;
    const payload = line.slice(5).trim();
    if (payload === '' || payload === '[DONE]') {
      continue;
    }

    const parsed = JSON.parse(payload) as OpenAiStreamChunk;
    if (parsed.error !== undefined && parsed.error !== null) {
      return {
        content,
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        errorMessage: `Model stream returned error chunk: ${formatStreamError(parsed.error)}`,
      };
    }

    const delta = parsed.choices?.[0]?.delta?.content;
    if (typeof delta === 'string') {
      content += delta;
    }
    if (parsed.usage) {
      if (
        typeof parsed.usage.prompt_tokens === 'number' &&
        Number.isFinite(parsed.usage.prompt_tokens)
      ) {
        inputTokens = parsed.usage.prompt_tokens;
      }
      if (
        typeof parsed.usage.completion_tokens === 'number' &&
        Number.isFinite(parsed.usage.completion_tokens)
      ) {
        outputTokens = parsed.usage.completion_tokens;
      }
    }
  }

  if (!sawSseDataLine) {
    const trimmed = textBody.trim();
    if (trimmed.startsWith('{')) {
      const parsed = JSON.parse(trimmed) as OpenAiStreamChunk;
      if (parsed.error !== undefined && parsed.error !== null) {
        return {
          content: '',
          errorMessage: `Model endpoint returned JSON error: ${formatStreamError(parsed.error)}`,
        };
      }
    }
  }

  return {
    content,
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  };
}

function firstNonEmptyEnv(...names: readonly string[]): string {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value && value.length > 0) {
      return value;
    }
  }
  return '';
}

/**
 * Probes live LLM streaming & usage reporting ONLY when explicitly opted in via
 * `OPC_PROBE_ALLOW_LIVE_MODEL=1` and valid API credentials; otherwise returns
 * `SKIPPED_NO_LIVE_AUTH` with zero outbound requests.
 */
export async function runModelProbe(options?: {
  readonly allowLivePaidModel?: boolean;
}): Promise<ModelProbeResult> {
  const startedAt = Date.now();
  const baseUrl = (
    firstNonEmptyEnv('OPC_MODEL_BASE_URL', 'OPC_OPENAI_BASE_URL') || 'https://api.openai.com/v1'
  ).replace(/\/+$/, '');
  const model = firstNonEmptyEnv('OPC_MODEL_DEFAULT', 'OPC_OPENAI_MODEL') || 'gpt-4o-mini';
  const apiKey = firstNonEmptyEnv('OPC_MODEL_API_KEY', 'OPC_OPENAI_API_KEY', 'OPENAI_API_KEY');

  const envOptIn = process.env.OPC_PROBE_ALLOW_LIVE_MODEL === '1';
  const explicitlyDisabled = options?.allowLivePaidModel === false;
  const allowLiveFlagSet = !explicitlyDisabled && envOptIn;
  const credentialsPresent = apiKey.length > 0;

  if (!allowLiveFlagSet || !credentialsPresent) {
    let reason: string;
    if (explicitlyDisabled) {
      reason = 'Skipped: live paid model probe disabled by caller option (allowLivePaidModel: false).';
    } else if (!envOptIn) {
      reason = 'Skipped: OPC_PROBE_ALLOW_LIVE_MODEL is not set to "1" (zero paid API calls).';
    } else {
      reason =
        'Skipped: no API credentials configured in OPC_MODEL_API_KEY / OPC_OPENAI_API_KEY / OPENAI_API_KEY.';
    }

    return {
      status: 'SKIPPED_NO_LIVE_AUTH',
      provider: 'openai-compatible',
      model,
      baseUrl,
      allowLiveFlagSet,
      credentialsPresent,
      reason,
      durationMs: Date.now() - startedAt,
    };
  }

  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: 16,
        temperature: 0,
        messages: [{ role: 'user', content: 'Reply with the single token OK.' }],
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (!response.ok || !response.body) {
      return {
        status: 'FAILED',
        provider: 'openai-compatible',
        model,
        baseUrl,
        allowLiveFlagSet,
        credentialsPresent,
        reason: `HTTP ${response.status} from ${baseUrl}/chat/completions`,
        durationMs: Date.now() - startedAt,
      };
    }

    const textBody = await readResponseText(response);
    const parsed = parseSseStreamBody(textBody);
    const trimmedContent = parsed.content.trim();
    const usageFields = {
      ...(parsed.inputTokens !== undefined ? { inputTokens: parsed.inputTokens } : {}),
      ...(parsed.outputTokens !== undefined ? { outputTokens: parsed.outputTokens } : {}),
      ...(trimmedContent.length > 0 ? { responsePreview: trimmedContent.slice(0, 80) } : {}),
    };

    if (parsed.errorMessage !== undefined) {
      return {
        status: 'FAILED',
        provider: 'openai-compatible',
        model,
        baseUrl,
        allowLiveFlagSet,
        credentialsPresent,
        reason: parsed.errorMessage,
        durationMs: Date.now() - startedAt,
        ...usageFields,
      };
    }

    if (trimmedContent.length === 0) {
      return {
        status: 'FAILED',
        provider: 'openai-compatible',
        model,
        baseUrl,
        allowLiveFlagSet,
        credentialsPresent,
        reason: 'Live probe failed: stream returned empty assistant content.',
        durationMs: Date.now() - startedAt,
        ...usageFields,
      };
    }

    if (parsed.inputTokens === undefined || parsed.outputTokens === undefined) {
      return {
        status: 'FAILED',
        provider: 'openai-compatible',
        model,
        baseUrl,
        allowLiveFlagSet,
        credentialsPresent,
        reason:
          'Live probe failed: stream did not report both prompt_tokens and completion_tokens usage telemetry.',
        durationMs: Date.now() - startedAt,
        ...usageFields,
      };
    }

    return {
      status: 'PASSED',
      provider: 'openai-compatible',
      model,
      baseUrl,
      allowLiveFlagSet,
      credentialsPresent,
      reason: 'Live streaming and usage telemetry verified',
      durationMs: Date.now() - startedAt,
      inputTokens: parsed.inputTokens,
      outputTokens: parsed.outputTokens,
      responsePreview: trimmedContent.slice(0, 80),
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: 'FAILED',
      provider: 'openai-compatible',
      model,
      baseUrl,
      allowLiveFlagSet,
      credentialsPresent,
      reason: `Live probe failed: ${message}`,
      durationMs: Date.now() - startedAt,
    };
  }
}
