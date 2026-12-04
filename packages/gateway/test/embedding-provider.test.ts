import { describe, expect, it } from 'vitest';
import { OpcError } from '@opc/shared';
import {
  DEFAULT_DETERMINISTIC_INDEX_VERSION,
  DeterministicEmbeddingProvider,
  EMBEDDING_DIMENSIONS,
  buildSafeTsQueryString,
  formatPgVectorLiteral,
  normalizeBilingualLexicalText,
  type EmbeddingProviderPort,
} from '../src/index.js';

function dotProduct(a: readonly number[], b: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    sum += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return sum;
}

function l2Norm(v: readonly number[]): number {
  return Math.sqrt(dotProduct(v, v));
}

describe('DeterministicEmbeddingProvider & Bilingual Lexical Normalization', () => {
  it('exposes EmbeddingProviderPort descriptor with 64 dimensions and configurable indexVersion', () => {
    const defaultProvider = new DeterministicEmbeddingProvider();
    const port: EmbeddingProviderPort = defaultProvider;
    expect(port.describe()).toEqual({
      providerId: 'deterministic-offline',
      indexVersion: DEFAULT_DETERMINISTIC_INDEX_VERSION,
      dimensions: EMBEDDING_DIMENSIONS,
      transport: 'local',
    });
    expect(EMBEDDING_DIMENSIONS).toBe(64);
    expect(DEFAULT_DETERMINISTIC_INDEX_VERSION).toBe('det-v1-64d');

    const v2Provider = new DeterministicEmbeddingProvider({ indexVersion: 'det-v2-64d' });
    expect(v2Provider.describe()).toEqual({
      providerId: 'deterministic-offline',
      indexVersion: 'det-v2-64d',
      dimensions: 64,
      transport: 'local',
    });

    expect(() => new DeterministicEmbeddingProvider({ indexVersion: '   ' })).toThrow(OpcError);
  });

  it('normalizes English and Chinese text into safe lexemes with overlapping CJK bigrams + unigrams', () => {
    const enLex = normalizeBilingualLexicalText(
      "Open-Source RISC-V Vector Compiler: 'v1.0' (Matrix_GEMM)!",
    );
    const enTokens = enLex.split(/\s+/);
    expect(enTokens).toContain('open');
    expect(enTokens).toContain('source');
    expect(enTokens).toContain('risc');
    expect(enTokens).toContain('v');
    expect(enTokens).toContain('vector');
    expect(enTokens).toContain('compiler');
    expect(enTokens).toContain('matrix_gemm');

    const zhLex = normalizeBilingualLexicalText('新闻去重与预算审计策略！');
    const zhTokens = zhLex.split(/\s+/);
    // CJK bigrams
    expect(zhTokens).toContain('新闻');
    expect(zhTokens).toContain('去重');
    expect(zhTokens).toContain('预算');
    expect(zhTokens).toContain('审计');
    expect(zhTokens).toContain('策略');
    // CJK unigrams
    expect(zhTokens).toContain('新');
    expect(zhTokens).toContain('闻');
    expect(zhTokens).toContain('去');
    expect(zhTokens).toContain('重');
    expect(zhTokens).toContain('策');
    expect(zhTokens).toContain('略');
  });

  it('builds safe PG tsquery strings without syntax errors on adversarial punctuation and returns null on empty text', () => {
    expect(buildSafeTsQueryString('')).toBeNull();
    expect(buildSafeTsQueryString('   \t\n  ')).toBeNull();
    expect(buildSafeTsQueryString('___')).toBeNull();
    expect(buildSafeTsQueryString('!!! --- ___')).toBeNull();
    expect(buildSafeTsQueryString('!@#$%^&*()+-=[]{}|;\':",./<>?，。！？（）【】')).toBeNull();

    const manyWords = Array.from({ length: 300 }, (_, i) => `word${i}`).join(' ');
    const capped = buildSafeTsQueryString(manyWords);
    expect(capped).not.toBeNull();
    expect(capped!.split('|')).toHaveLength(256);

    const adversarial = buildSafeTsQueryString(
      "'; DROP TABLE opc.memory_revision; -- & | ! (RISC-V) '新闻去重'",
    );
    expect(adversarial).not.toBeNull();
    for (const part of adversarial!.split('|')) {
      expect(part).toMatch(/^[a-z0-9_\u4e00-\u9fff]+$/);
    }
    expect(adversarial).toContain('risc');
    expect(adversarial).toContain('新闻');
    expect(adversarial).toContain('去重');
  });

  it('produces deterministic 64-d L2-normalized vectors and never returns an all-zero vector', async () => {
    const provider = new DeterministicEmbeddingProvider();
    const samples = [
      '',
      '   ',
      '!@#$%^&*()_+-={}[]|;:\'",.<>?/\\~`',
      'Open-Source RISC-V Vector Compiler Cuts Matrix Kernel Latency by 18 Percent',
      '新闻去重与预算审计策略：使用确定性工具降低成本',
      'Hybrid EN+ZH 新闻 deduplication 策略',
    ];

    for (const sample of samples) {
      const v1 = await provider.embed(sample);
      const v2 = await provider.embed(sample);
      expect(v1).toHaveLength(64);
      expect(v1).toEqual(v2);
      const norm = l2Norm(v1);
      expect(Number.isFinite(norm)).toBe(true);
      expect(norm).toBeCloseTo(1, 5);
      expect(v1.some((x) => Math.abs(x) > 0)).toBe(true);
      const literal = formatPgVectorLiteral(v1);
      expect(literal.startsWith('[')).toBe(true);
      expect(literal.endsWith(']')).toBe(true);
    }
  });

  it('captures English, Chinese, and curated bilingual concept similarity offline', async () => {
    const provider = new DeterministicEmbeddingProvider();

    const enCompilerDoc = await provider.embed(
      'Open-Source RISC-V Vector Compiler Cuts Matrix Kernel Latency by 18 Percent',
    );
    const enCompilerQuery = await provider.embed('RISC-V vector compiler optimization');
    const unrelatedDoc = await provider.embed(
      'Coastal Desalination Pilot Validates Low-Pressure Reverse Osmosis Membranes',
    );

    expect(dotProduct(enCompilerQuery, enCompilerDoc)).toBeGreaterThan(
      dotProduct(enCompilerQuery, unrelatedDoc),
    );

    const zhPolicyDoc = await provider.embed('新闻去重与预算审计策略');
    const zhPolicyQuery = await provider.embed('新闻去重 预算审计');
    expect(dotProduct(zhPolicyQuery, zhPolicyDoc)).toBeGreaterThan(
      dotProduct(zhPolicyQuery, unrelatedDoc),
    );

    const enBilingualQuery = await provider.embed('news deduplication budget audit policy');
    expect(dotProduct(enBilingualQuery, zhPolicyDoc)).toBeGreaterThan(0.2);
    expect(dotProduct(enBilingualQuery, zhPolicyDoc)).toBeGreaterThan(
      dotProduct(enBilingualQuery, unrelatedDoc),
    );
  });

  it('validates dimensions, finite values, and non-zero L2 norm in formatPgVectorLiteral', () => {
    const zeroVec = new Array<number>(64).fill(0);
    expect(() => formatPgVectorLiteral(zeroVec)).toThrow(OpcError);

    const shortVec = new Array<number>(63).fill(0);
    shortVec[0] = 1;
    expect(() => formatPgVectorLiteral(shortVec)).toThrow(OpcError);

    const nanVec = new Array<number>(64).fill(0);
    nanVec[0] = Number.NaN;
    expect(() => formatPgVectorLiteral(nanVec)).toThrow(OpcError);

    const infVec = new Array<number>(64).fill(0);
    infVec[0] = Number.POSITIVE_INFINITY;
    expect(() => formatPgVectorLiteral(infVec)).toThrow(OpcError);
  });
});
