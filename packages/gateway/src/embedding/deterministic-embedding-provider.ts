import { OpcError } from '@opc/shared';
import type {
  EmbeddingProviderDescriptor,
  EmbeddingProviderPort,
} from '../ports/embedding-port.js';

export const EMBEDDING_DIMENSIONS = 64 as const;
export const DEFAULT_DETERMINISTIC_INDEX_VERSION = 'det-v1-64d' as const;

const SAFE_LEXEME_PATTERN = /^[a-z0-9_\u4e00-\u9fff]+$/;
const HAS_ALNUM_OR_CJK_PATTERN = /[a-z0-9\u4e00-\u9fff]/;
const BILINGUAL_RUN_PATTERN = /[a-z0-9_]+|[\u4e00-\u9fff]+/g;
const ASCII_TOKEN_START_PATTERN = /^[a-z0-9_]/;
const MAX_TSQUERY_LEXEMES = 256;
const ZERO_EPSILON = 1e-12;

export interface DeterministicEmbeddingProviderOptions {
  readonly indexVersion?: string;
}

interface BilingualConceptRule {
  readonly key: string;
  readonly englishPattern: RegExp;
  readonly chineseTerms: readonly string[];
}

const BILINGUAL_CONCEPT_RULES: readonly BilingualConceptRule[] = [
  {
    key: 'news',
    englishPattern: /\b(news|headline|headlines|wire|press|article|articles|media|journal)\b/,
    chineseTerms: ['新闻', '资讯', '快讯', '报道'],
  },
  {
    key: 'dedupe',
    englishPattern:
      /\b(dedup|dedupe|deduped|deduplicate|deduplication|deduper|duplicate|duplicates)\b/,
    chineseTerms: ['去重', '重复', '消重'],
  },
  {
    key: 'policy',
    englishPattern: /\b(policy|policies|rule|rules|governance)\b/,
    chineseTerms: ['策略', '规则', '治理', '政策'],
  },
  {
    key: 'budget',
    englishPattern: /\b(budget|budgets|cost|costs|microusd|spend|spending|pricing)\b/,
    chineseTerms: ['预算', '成本', '开销', '费用'],
  },
  {
    key: 'audit',
    englishPattern: /\b(audit|audits|auditing|verify|verification|compliance)\b/,
    chineseTerms: ['审计', '核验', '校验', '合规'],
  },
  {
    key: 'revoke',
    englishPattern: /\b(revoke|revoked|revocation|invalidate|invalidated|quarantine|tombstone)\b/,
    chineseTerms: ['撤销', '吊销', '作废', '隔离'],
  },
  {
    key: 'memory',
    englishPattern: /\b(memory|memories|knowledge|fact|facts|recall)\b/,
    chineseTerms: ['记忆', '知识', '事实', '回忆'],
  },
  {
    key: 'compiler',
    englishPattern: /\b(compiler|compilers|compile|compiled|llvm|rvv|risc)\b/,
    chineseTerms: ['编译器', '编译'],
  },
  {
    key: 'agent',
    englishPattern: /\b(agent|agents|worker|workers|autonomous)\b/,
    chineseTerms: ['智能体', '代理'],
  },
  {
    key: 'sandbox',
    englishPattern: /\b(sandbox|sandboxes|sandboxed|docker|container|isolated)\b/,
    chineseTerms: ['沙箱', '隔离环境', '容器'],
  },
  {
    key: 'experiment',
    englishPattern: /\b(experiment|experiments|baseline|variant|abtest)\b/,
    chineseTerms: ['实验', '基线', '对照'],
  },
  {
    key: 'security',
    englishPattern: /\b(security|acl|permission|permissions|firewall|auth|authorization)\b/,
    chineseTerms: ['安全', '权限', '防火墙', '授权'],
  },
];

function fnv1a32(input: string, seed = 2166136261): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

function addWeightedFeature(vector: number[], feature: string, weight: number): void {
  const h1 = fnv1a32(`a:${feature}`, 2166136261);
  const h2 = fnv1a32(`b:${feature}`, 2654435761);
  const idx1 = h1 % EMBEDDING_DIMENSIONS;
  const idx2 = h2 % EMBEDDING_DIMENSIONS;
  const sign1 = ((h1 >>> 16) & 1) === 0 ? 1 : -1;
  const sign2 = ((h2 >>> 16) & 1) === 0 ? 1 : -1;

  vector[idx1] = (vector[idx1] ?? 0) + sign1 * weight;
  vector[idx2] = (vector[idx2] ?? 0) + sign2 * (weight * 0.7);
}

function createUnitFallbackVector(): readonly number[] {
  const fallback = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  fallback[0] = 1;
  return Object.freeze(fallback);
}

function normalizeVector(raw: number[]): readonly number[] {
  let sumSq = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const v = raw[i] ?? 0;
    sumSq += v * v;
  }

  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm <= ZERO_EPSILON) {
    return createUnitFallbackVector();
  }

  const normalized = new Array<number>(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
    const val = (raw[i] ?? 0) / norm;
    normalized[i] = Object.is(val, -0) ? 0 : val;
  }
  return Object.freeze(normalized);
}

/**
 * Normalizes English and Chinese text into space-separated safe lexemes for PostgreSQL `'simple'` FTS:
 * - Lowercased Latin/ASCII/numeric tokens (`/[a-z0-9_]+/g`)
 * - CJK Unicode runs (`[\u4e00-\u9fff]+`) segmented into overlapping bigrams + unigrams.
 */
export function normalizeBilingualLexicalText(text: string): string {
  if (typeof text !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'Lexical text input must be a string');
  }

  const lower = text.toLowerCase();
  const matches = lower.match(BILINGUAL_RUN_PATTERN);
  if (matches === null) {
    return '';
  }

  const lexemes: string[] = [];
  for (const run of matches) {
    if (ASCII_TOKEN_START_PATTERN.test(run)) {
      lexemes.push(run);
      continue;
    }
    const chars = [...run];
    for (let i = 0; i < chars.length - 1; i += 1) {
      lexemes.push(`${chars[i]!}${chars[i + 1]!}`);
    }
    for (const ch of chars) {
      lexemes.push(ch);
    }
  }

  return lexemes.join(' ');
}

/**
 * Builds a PostgreSQL `to_tsquery('simple', ...)`-safe OR-joined query string from arbitrary input text,
 * or returns `null` if no valid `[a-z0-9_\u4e00-\u9fff]+` lexemes remain.
 */
export function buildSafeTsQueryString(text: string): string | null {
  const normalized = normalizeBilingualLexicalText(text);
  if (normalized.length === 0) {
    return null;
  }

  const uniqueLexemes = new Set<string>();
  for (const token of normalized.split(/\s+/)) {
    if (SAFE_LEXEME_PATTERN.test(token) && HAS_ALNUM_OR_CJK_PATTERN.test(token)) {
      uniqueLexemes.add(token);
      if (uniqueLexemes.size >= MAX_TSQUERY_LEXEMES) {
        break;
      }
    }
  }

  if (uniqueLexemes.size === 0) {
    return null;
  }

  return [...uniqueLexemes].join('|');
}

/**
 * Validates an embedding vector's length, finiteness, and non-zero L2 norm, and formats it
 * as a PostgreSQL `pgvector` literal (`'[...]'`).
 */
export function formatPgVectorLiteral(
  vector: readonly number[],
  expectedDimensions = EMBEDDING_DIMENSIONS,
): string {
  if (!Number.isInteger(expectedDimensions) || expectedDimensions < 1) {
    throw new OpcError('VALIDATION_ERROR', 'expectedDimensions must be a positive integer', {
      expectedDimensions,
    });
  }
  if (!Array.isArray(vector) || vector.length !== expectedDimensions) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Embedding vector must have exact length ${expectedDimensions}`,
      {
        expectedDimensions,
        actualDimensions: Array.isArray(vector) ? vector.length : null,
      },
    );
  }

  let normSq = 0;
  const formatted = new Array<string>(expectedDimensions);
  for (let i = 0; i < expectedDimensions; i += 1) {
    const val = vector[i];
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      throw new OpcError('VALIDATION_ERROR', `Embedding vector element at index ${i} is not finite`, {
        index: i,
      });
    }
    normSq += val * val;
    formatted[i] = String(Object.is(val, -0) ? 0 : val);
  }

  if (!Number.isFinite(normSq) || Math.sqrt(normSq) <= ZERO_EPSILON) {
    throw new OpcError('VALIDATION_ERROR', 'Embedding vector must have a non-zero L2 norm');
  }

  return `[${formatted.join(',')}]`;
}

/**
 * Offline deterministic 64-d L2-normalized bilingual (EN+ZH) embedding provider.
 * Zero external network calls and guaranteed never to return an all-zero vector.
 */
export class DeterministicEmbeddingProvider implements EmbeddingProviderPort {
  private readonly indexVersion: string;

  constructor(options?: DeterministicEmbeddingProviderOptions) {
    const rawVersion = options?.indexVersion ?? DEFAULT_DETERMINISTIC_INDEX_VERSION;
    if (typeof rawVersion !== 'string' || rawVersion.trim().length === 0) {
      throw new OpcError('VALIDATION_ERROR', 'indexVersion must be a non-empty string');
    }
    this.indexVersion = rawVersion.trim();
  }

  describe(): EmbeddingProviderDescriptor {
    return {
      providerId: 'deterministic-offline',
      indexVersion: this.indexVersion,
      dimensions: EMBEDDING_DIMENSIONS,
      transport: 'local',
    };
  }

  async embed(text: string): Promise<readonly number[]> {
    if (typeof text !== 'string') {
      throw new OpcError('VALIDATION_ERROR', 'Embedding input text must be a string');
    }

    const lower = text.toLowerCase();
    const runs = lower.match(BILINGUAL_RUN_PATTERN);
    if (runs === null) {
      return createUnitFallbackVector();
    }

    const raw = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);

    for (const run of runs) {
      if (ASCII_TOKEN_START_PATTERN.test(run)) {
        addWeightedFeature(raw, `tok:${run}`, 2.0);
        if (run.length >= 2) {
          const padded = `#${run}#`;
          for (let i = 0; i <= padded.length - 3; i += 1) {
            addWeightedFeature(raw, `3g:${padded.slice(i, i + 3)}`, 0.65);
          }
        }
        continue;
      }

      const chars = [...run];
      for (let i = 0; i < chars.length - 1; i += 1) {
        addWeightedFeature(raw, `cjk2:${chars[i]!}${chars[i + 1]!}`, 2.4);
      }
      for (const ch of chars) {
        addWeightedFeature(raw, `cjk1:${ch}`, 1.1);
      }
    }

    for (const rule of BILINGUAL_CONCEPT_RULES) {
      const enHit = rule.englishPattern.test(lower);
      const zhHit = rule.chineseTerms.some((term) => lower.includes(term));
      if (enHit || zhHit) {
        addWeightedFeature(raw, `concept:${rule.key}`, 4.0);
      }
    }

    return normalizeVector(raw);
  }
}
