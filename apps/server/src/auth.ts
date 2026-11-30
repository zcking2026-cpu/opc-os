import { resolveBearerToken, type ResolvedBearerIdentity } from '@opc/kernel';
import { OpcError } from '@opc/shared';
import type { FastifyRequest } from 'fastify';
import type { Pool } from 'pg';

const BEARER_HEADER_REGEX = /^Bearer\s+(\S+)$/i;

/**
 * Extracts a bearer token exclusively from the HTTP `Authorization: Bearer <token>` header.
 * Ignores any client-supplied tenant or principal headers (`x-company-id`, `x-principal-id`).
 */
export function extractBearerToken(authorizationHeader: string | string[] | undefined): string | null {
  if (typeof authorizationHeader !== 'string') {
    return null;
  }
  const trimmed = authorizationHeader.trim();
  const match = BEARER_HEADER_REGEX.exec(trimmed);
  if (match === null) {
    return null;
  }
  const token = match[1];
  if (token === undefined || token.length === 0) {
    return null;
  }
  return token;
}

/**
 * Resolves and validates the caller's trusted `(companyId, principalId, kind)` identity
 * via SHA-256 lookup against `opc.api_token`. Throws `401 UNAUTHORIZED` when missing,
 * malformed, revoked, expired, or inactive.
 */
export async function authenticateBearerRequest(
  pool: Pool,
  request: FastifyRequest,
): Promise<ResolvedBearerIdentity> {
  const rawToken = extractBearerToken(request.headers.authorization);
  if (rawToken === null) {
    throw new OpcError('UNAUTHORIZED', 'Missing or malformed Bearer Authorization header');
  }

  const identity = await resolveBearerToken(pool, rawToken);
  if (identity === null) {
    throw new OpcError('UNAUTHORIZED', 'Invalid, revoked, or expired bearer token');
  }

  return identity;
}
