/**
 * Static capability/index descriptor exposed by an `EmbeddingProviderPort` adapter.
 */
export interface EmbeddingProviderDescriptor {
  readonly providerId: string;
  readonly indexVersion: string;
  readonly dimensions: 64;
}

/**
 * Hexagonal port contract for deterministic or model-backed text embedding providers.
 */
export interface EmbeddingProviderPort {
  describe(): EmbeddingProviderDescriptor;
  embed(text: string): Promise<readonly number[]>;
}
