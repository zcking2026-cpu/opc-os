import { describe, expect, it } from 'vitest';
import {
  createProductionServerDepsFromEnv,
  type ProductionServerEnvOverrides,
} from '../../apps/server/src/index.js';
import { HttpModelGateway } from '../../packages/gateway/src/index.js';
import { selectStaticExecutionProfile } from '../../packages/runtime/src/index.js';
import { microUsd, nonNegativeMicroUsd } from '../../packages/shared/src/index.js';

describe('server magpie-codex multi-model wiring', () => {
  it('loads all 10 Magpie Codex models from OPC_MODEL_CATALOG_PRESET and routes T1-T5 to cost-tiered Codex models', () => {
    const dummyPool = {} as NonNullable<ProductionServerEnvOverrides['pool']>;
    const deps = createProductionServerDepsFromEnv(
      {
        OPC_MODEL_BASE_URL: 'http://127.0.0.1:3425/v1',
        OPC_MODEL_API_KEY: 'magpie',
        OPC_MODEL_CATALOG_PRESET: 'magpie-codex',
        OPC_DISABLE_DOCKER: '1',
      },
      {
        pool: dummyPool,
        autoStartWorkers: false,
      },
    );

    expect(deps.modelGateway).toBeInstanceOf(HttpModelGateway);
    const gateway = deps.modelGateway as HttpModelGateway;
    expect(gateway.describe().providerId).toBe('magpie');
    expect(gateway.describe().modelId).toBe('codex/gpt-6.2-sol');
    expect(gateway.getCatalog()).toHaveLength(10);
    expect(gateway.listModels()).toHaveLength(10);

    const candidates = gateway.getCatalog().map((entry) => ({
      profileId: `model-${entry.providerId}-${entry.modelId}`,
      supportedTiers: [...entry.supportedTiers],
      modelId: entry.modelId,
      providerId: entry.providerId,
      dataRegions: ['global'],
      capabilities: ['streaming', 'json_mode', 'tool_calls'],
      maxSensitivity: 'confidential' as const,
      qualityScore: entry.qualityScore,
      expectedLatencyMs: entry.expectedLatencyMs,
      expectedModelCostMicroUsd: nonNegativeMicroUsd(entry.expectedModelCostMicroUsd),
    }));

    const pickFor = (tier: 'T1' | 'T2' | 'T3' | 'T4' | 'T5') =>
      selectStaticExecutionProfile({
        requiredTier: tier,
        candidates,
        allowedDataRegions: ['global'],
        dataSensitivity: 'internal',
        minQualityScore: 70,
        remainingBudgetMicroUsd: microUsd(1_000_000n),
      }).profile.modelId;

    expect(pickFor('T1')).toBe('codex/gpt-6-luna');
    expect(pickFor('T2')).toBe('codex/gpt-6.1-terra');
    expect(pickFor('T3')).toBe('codex/gpt-6.2-sol');
    expect(pickFor('T4')).toBe('codex/gpt-5.6-sol');
    expect(pickFor('T5')).toBe('codex/gpt-6.2-astra');
  });
});
