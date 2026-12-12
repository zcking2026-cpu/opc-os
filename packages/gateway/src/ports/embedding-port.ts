/**
 * Static capability/index descriptor exposed by an `EmbeddingProviderPort` adapter.
 */
export interface EmbeddingProviderDescriptor {
  readonly providerId: string;
  readonly indexVersion: string;
  readonly dimensions: 64;
  /**
   * Transport locality of the embedding provider.
   * Only `'local'` providers (e.g., offline deterministic embedders) are permitted to run
   * during read-only inspection under company stop, continuity `SAFE_STOP`/`READ_ONLY`, or
   * execution-revoked agent sessions; `'external'` or omitted values fail closed as outbound.
   */
  readonly transport?: 'local' | 'external';
}

/**
 * Hexagonal port contract for deterministic or model-backed text embedding providers.
 */
export interface EmbeddingProviderPort {
  describe(): EmbeddingProviderDescriptor;
  embed(text: string): Promise<readonly number[]>;
}
