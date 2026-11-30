import { OpcError } from '@opc/shared';
import type { z } from 'zod';

/**
 * Failure classification passed to the repair callback during `parseStructuredWithRepair`.
 */
export type StructuredRepairKind = 'json_extract' | 'json_parse' | 'schema_validation';

/**
 * Exact structured failure context supplied to the repair callback on each retry.
 */
export interface StructuredRepairContext {
  readonly attempt: number;
  readonly maxRetries: number;
  readonly kind: StructuredRepairKind;
  readonly previousRawText: string;
  readonly errorMessage: string;
  readonly validationIssues: readonly z.ZodIssue[];
}

/**
 * Producer callback invoked initially (`repairContext === null`) and on each bounded repair attempt.
 */
export type StructuredOutputProducer = (
  repairContext: StructuredRepairContext | null,
) => Promise<string> | string;

const FENCED_JSON_BLOCK_REGEX = /```(?:json|JSON)?[ \t]*\r?\n?([\s\S]*?)```/g;

function canParseJson(candidate: string): boolean {
  try {
    JSON.parse(candidate);
    return true;
  } catch {
    return false;
  }
}

function extractBalancedJsonSpan(text: string): string | null {
  let startIndex = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{' || ch === '[') {
      startIndex = i;
      break;
    }
  }
  if (startIndex === -1) {
    return null;
  }

  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (let i = startIndex; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      stack.push('}');
    } else if (ch === '[') {
      stack.push(']');
    } else if (ch === '}' || ch === ']') {
      const expected = stack.pop();
      if (expected !== ch) {
        return null;
      }
      if (stack.length === 0) {
        return text.slice(startIndex, i + 1);
      }
    }
  }

  return null;
}

/**
 * Extracts a JSON object or array payload from raw model text, supporting pure JSON,
 * fenced ```` ```json ... ``` ```` blocks, and JSON embedded inside surrounding prose.
 */
export function extractJsonText(rawText: string): string {
  if (typeof rawText !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'Model output must be a string');
  }

  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'Model output was empty');
  }

  if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && canParseJson(trimmed)) {
    return trimmed;
  }

  const fencedCandidates: string[] = [];
  FENCED_JSON_BLOCK_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null = FENCED_JSON_BLOCK_REGEX.exec(trimmed);
  while (match !== null) {
    const inner = (match[1] ?? '').trim();
    if (inner.length > 0) {
      if (canParseJson(inner)) {
        return inner;
      }
      fencedCandidates.push(inner);
    }
    match = FENCED_JSON_BLOCK_REGEX.exec(trimmed);
  }

  const balanced = extractBalancedJsonSpan(trimmed);
  if (balanced !== null && canParseJson(balanced)) {
    return balanced;
  }

  if (fencedCandidates[0] !== undefined) {
    return fencedCandidates[0];
  }
  if (balanced !== null) {
    return balanced;
  }
  return trimmed;
}

/**
 * Formats a concise, deterministic repair prompt instructing the model how to fix the previous output.
 */
export function formatStructuredRepairPrompt(context: StructuredRepairContext): string {
  const lines = [
    `Your previous JSON response failed ${context.kind} (repair attempt ${context.attempt}/${context.maxRetries}).`,
    `Error: ${context.errorMessage}`,
  ];
  if (context.validationIssues.length > 0) {
    const formattedIssues = context.validationIssues
      .map((issue) => `- path "${issue.path.join('.') || '<root>'}": ${issue.message}`)
      .join('\n');
    lines.push(`Schema validation issues:\n${formattedIssues}`);
  }
  lines.push('Return ONLY a valid JSON object matching the required schema with no extra commentary.');
  return lines.join('\n');
}

/**
 * Extracts JSON from model output, parses with `JSON.parse`, validates with `schema`,
 * and invokes the producer callback with exact structured error feedback up to `maxRetries` times.
 * Fails closed with `OpcError('VALIDATION_ERROR')` once retries are exhausted.
 */
export async function parseStructuredWithRepair<T>(
  schema: z.ZodType<T>,
  invoke: StructuredOutputProducer,
  maxRetries = 2,
): Promise<T> {
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || !Number.isSafeInteger(maxRetries)) {
    throw new OpcError('VALIDATION_ERROR', 'maxRetries must be a finite non-negative integer', {
      maxRetries,
    });
  }

  let repairContext: StructuredRepairContext | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const rawText = await invoke(repairContext);

    let jsonText: string;
    try {
      jsonText = extractJsonText(rawText);
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : 'Unable to extract JSON text';
      repairContext = {
        attempt: attempt + 1,
        maxRetries,
        kind: 'json_extract',
        previousRawText: typeof rawText === 'string' ? rawText : '',
        errorMessage,
        validationIssues: [],
      };
      continue;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(jsonText);
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : 'Invalid JSON syntax';
      repairContext = {
        attempt: attempt + 1,
        maxRetries,
        kind: 'json_parse',
        previousRawText: rawText,
        errorMessage,
        validationIssues: [],
      };
      continue;
    }

    const validated = schema.safeParse(parsedJson);
    if (validated.success) {
      return validated.data;
    }

    repairContext = {
      attempt: attempt + 1,
      maxRetries,
      kind: 'schema_validation',
      previousRawText: rawText,
      errorMessage: validated.error.message,
      validationIssues: validated.error.issues,
    };
  }

  throw new OpcError(
    'VALIDATION_ERROR',
    `Structured output failed validation after ${maxRetries} repair attempt(s): ${repairContext?.errorMessage ?? 'unknown validation error'}`,
    {
      maxRetries,
      kind: repairContext?.kind ?? 'schema_validation',
      lastErrorMessage: repairContext?.errorMessage ?? null,
      validationIssues: repairContext?.validationIssues ?? [],
    },
  );
}
