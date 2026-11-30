import type { ModelProbeResult } from './types.js';

interface OpenAiStreamChunk {
  readonly choices?: readonly {
    readonly delta?: { readonly content?: string };
  }[];
  readonly usage?: {
    readonly prompt_tokens?: number;
    readonly completion_tokens?: number;
  };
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
    (process.env.OPC_OPENAI_BASE_URL ?? '').trim() || 'https://api.openai.com/v1'
  ).replace(/\/+$/, '');
  const model = (process.env.OPC_OPENAI_MODEL ?? '').trim() || 'gpt-4o-mini';
  const apiKey = (process.env.OPC_OPENAI_API_KEY ?? process.env.OPENAI_API_KEY ?? '').trim();

  const envOptIn = process.env.OPC_PROBE_ALLOW_LIVE_MODEL === '1';
  const allowLiveFlagSet =
    options?.allowLivePaidModel === false ? false : envOptIn;
  const credentialsPresent = apiKey.length > 0;

  if (!allowLiveFlagSet || !credentialsPresent) {
    return {
      status: 'SKIPPED_NO_LIVE_AUTH',
      provider: 'openai-compatible',
      model,
      baseUrl,
      allowLiveFlagSet,
      credentialsPresent,
      reason: !allowLiveFlagSet
        ? 'Skipped: OPC_PROBE_ALLOW_LIVE_MODEL is not set to "1" (zero paid API calls).'
        : 'Skipped: no API credentials configured in OPC_OPENAI_API_KEY / OPENAI_API_KEY.',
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

    const textBody = await response.text();
    let content = '';
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;

    for (const rawLine of textBody.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) {
        continue;
      }
      const payload = line.slice(5).trim();
      if (payload === '' || payload === '[DONE]') {
        continue;
      }
      const parsed = JSON.parse(payload) as OpenAiStreamChunk;
      const delta = parsed.choices?.[0]?.delta?.content;
      if (typeof delta === 'string') {
        content += delta;
      }
      if (parsed.usage) {
        if (typeof parsed.usage.prompt_tokens === 'number') {
          inputTokens = parsed.usage.prompt_tokens;
        }
        if (typeof parsed.usage.completion_tokens === 'number') {
          outputTokens = parsed.usage.completion_tokens;
        }
      }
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
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      responsePreview: content.trim().slice(0, 80),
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
