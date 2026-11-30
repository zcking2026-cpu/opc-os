/**
 * Canonical OPC OS error codes used across domain, kernel, and gateway layers.
 */
export const OPC_ERROR_CODES = [
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND_OR_FORBIDDEN',
  'SEPARATION_OF_DUTIES_VIOLATION',
  'INVALID_STATE_TRANSITION',
  'CONFLICT_CAS',
  'IDEMPOTENCY_CONFLICT',
  'BUDGET_EXCEEDED',
  'QUOTA_EXCEEDED',
  'RESOURCE_BUSY',
  'COMPANY_STOPPED',
  'FENCING_EPOCH_STALE',
  'VALIDATION_ERROR',
  'UNKNOWN_EXTERNAL_EFFECT',
] as const;

export type OpcErrorCode = (typeof OPC_ERROR_CODES)[number];

/**
 * Structured domain and infrastructure error carrying a stable `OpcErrorCode`.
 */
export class OpcError extends Error {
  readonly code: OpcErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: OpcErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'OpcError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
