import { useCallback, useEffect, useRef, useState } from 'react';
import {
  fetchMemories,
  fetchMemoryConflicts,
  fetchOrgTree,
  OpcApiError,
  promoteMemoryApi,
  proposeMemoryApi,
  queryHybridRagApi,
  resolveMemoryConflictApi,
  revokeMemoryOrSourceApi,
  verifyMemoryApi,
  type MemoryConflictDto,
  type MemoryListEntryDto,
  type OrgTreeSnapshotDto,
  type QueryHybridRagResponseDto,
  type RevokeMemoryResponseDto,
} from '../../api';
import { isUnauthorizedApiError, useAuth } from '../../app/providers/AuthProvider';
import { useWorkspaceData } from '../../app/providers/WorkspaceDataProvider';
import { MemoryRagTab } from '../../components/MemoryRagTab';
import { Badge, Button, ErrorState, LoadingState } from '../../design-system/components';
import { useOpsRefresh } from '../../layouts/OperationsLayout';
import './ops-shared.css';

interface InlineErrorNotice {
  readonly title: string;
  readonly message: string;
  readonly isForbidden?: boolean;
}

function isAbortException(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError';
}

function isForbiddenApiError(err: unknown): boolean {
  return (
    err instanceof OpcApiError &&
    (err.status === 403 ||
      err.code === 'FORBIDDEN' ||
      err.code === 'SEPARATION_OF_DUTIES_VIOLATION' ||
      err.code === 'NOT_FOUND_OR_FORBIDDEN')
  );
}

function isConflictOrStoppedError(err: unknown): boolean {
  return (
    err instanceof OpcApiError &&
    (err.status === 409 || err.code === 'CONFLICT_CAS' || err.code === 'COMPANY_STOPPED')
  );
}

function formatApiErrorNotice(label: string, err: unknown): InlineErrorNotice {
  if (err instanceof OpcApiError) {
    if (isForbiddenApiError(err)) {
      return {
        title: `${label}: Access Denied (${err.code})`,
        message: err.message,
        isForbidden: true,
      };
    }
    return {
      title: `${label}: ${err.code} (HTTP ${err.status})`,
      message: err.message,
    };
  }
  return {
    title: `${label}: Request Failed`,
    message: err instanceof Error ? err.message : 'Unable to complete request. Please retry.',
  };
}

export function OpsMemoryKnowledgePage() {
  const { token, authStatus, sessionGen, handleUnauthorized, getLiveSessionGen } = useAuth();
  const { guardState, guardStale, markGuardStale } = useWorkspaceData();
  const { opsRefreshSeq } = useOpsRefresh();

  const [orgTree, setOrgTree] = useState<OrgTreeSnapshotDto | null>(null);
  const [memories, setMemories] = useState<readonly MemoryListEntryDto[]>([]);
  const [conflicts, setConflicts] = useState<readonly MemoryConflictDto[]>([]);
  const [ragResult, setRagResult] = useState<QueryHybridRagResponseDto | null>(null);
  const [lastRevocation, setLastRevocation] = useState<RevokeMemoryResponseDto | null>(null);

  const [loading, setLoading] = useState<boolean>(true);
  const [hasLoadedOnce, setHasLoadedOnce] = useState<boolean>(false);
  const [loadErrors, setLoadErrors] = useState<readonly InlineErrorNotice[]>([]);
  const [actionError, setActionError] = useState<InlineErrorNotice | null>(null);
  const [busyAction, setBusyAction] = useState<boolean>(false);

  const tokenRef = useRef<string>(token);
  tokenRef.current = token;

  const loadSeqRef = useRef<number>(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const ragSeqRef = useRef<number>(0);
  const ragAbortRef = useRef<AbortController | null>(null);

  const isGuardActive = guardState === 'active' && !guardStale;
  const mutationsBlocked = !isGuardActive;

  useEffect(() => {
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    ragAbortRef.current?.abort();
    ragAbortRef.current = null;
    loadSeqRef.current += 1;
    ragSeqRef.current += 1;

    setOrgTree(null);
    setMemories([]);
    setConflicts([]);
    setRagResult(null);
    setLastRevocation(null);
    setLoadErrors([]);
    setActionError(null);
    setBusyAction(false);
    setHasLoadedOnce(false);
    setLoading(true);
  }, [sessionGen]);

  const loadCategoryData = useCallback(async (): Promise<void> => {
    const reqToken = tokenRef.current;
    const reqGen = getLiveSessionGen();
    if (authStatus !== 'authenticated' || reqToken.length === 0) {
      setLoading(false);
      return;
    }

    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const reqSeq = ++loadSeqRef.current;

    setLoading(true);

    try {
      const [treeRes, memoriesRes, conflictsRes] = await Promise.allSettled([
        fetchOrgTree(reqToken, controller.signal),
        fetchMemories(reqToken, controller.signal),
        fetchMemoryConflicts(reqToken, controller.signal),
      ]);

      if (
        controller.signal.aborted ||
        getLiveSessionGen() !== reqGen ||
        loadSeqRef.current !== reqSeq
      ) {
        return;
      }

      if (
        (treeRes.status === 'rejected' && isUnauthorizedApiError(treeRes.reason)) ||
        (memoriesRes.status === 'rejected' && isUnauthorizedApiError(memoriesRes.reason)) ||
        (conflictsRes.status === 'rejected' && isUnauthorizedApiError(conflictsRes.reason))
      ) {
        handleUnauthorized(undefined, reqGen);
        return;
      }

      const nextErrors: InlineErrorNotice[] = [];

      if (treeRes.status === 'fulfilled') {
        setOrgTree(treeRes.value);
      } else if (!isAbortException(treeRes.reason)) {
        if (isForbiddenApiError(treeRes.reason)) {
          setOrgTree(null);
        }
        nextErrors.push(formatApiErrorNotice('Org Tree', treeRes.reason));
      }

      if (memoriesRes.status === 'fulfilled') {
        setMemories(memoriesRes.value);
      } else if (!isAbortException(memoriesRes.reason)) {
        if (isForbiddenApiError(memoriesRes.reason)) {
          setMemories([]);
        }
        nextErrors.push(formatApiErrorNotice('Memory Revisions', memoriesRes.reason));
      }

      if (conflictsRes.status === 'fulfilled') {
        setConflicts(conflictsRes.value);
      } else if (!isAbortException(conflictsRes.reason)) {
        if (isForbiddenApiError(conflictsRes.reason)) {
          setConflicts([]);
        }
        nextErrors.push(formatApiErrorNotice('Memory Conflicts', conflictsRes.reason));
      }

      setLoadErrors(nextErrors);
      setHasLoadedOnce(true);
    } finally {
      if (loadAbortRef.current === controller) {
        loadAbortRef.current = null;
      }
      if (getLiveSessionGen() === reqGen && loadSeqRef.current === reqSeq) {
        setLoading(false);
      }
    }
  }, [authStatus, getLiveSessionGen, handleUnauthorized]);

  useEffect(() => {
    void loadCategoryData();
    return () => {
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
      ragAbortRef.current?.abort();
      ragAbortRef.current = null;
    };
  }, [loadCategoryData, sessionGen, opsRefreshSeq]);

  const reportValidationError = useCallback((message: string) => {
    setActionError({ title: 'Validation Error', message });
  }, []);

  const runMutation = useCallback(
    async (actionLabel: string, fn: (reqToken: string) => Promise<void>): Promise<boolean> => {
      if (mutationsBlocked) {
        setActionError({
          title: 'Mutation Blocked by Guard State',
          message:
            guardState === 'stopped'
              ? 'Company is STOPPED. Rearm before proposing, verifying, promoting, resolving, or revoking memories. Read-only Hybrid RAG search remains available.'
              : 'Guard state is syncing or unavailable. Wait for sync to complete before mutating.',
        });
        return false;
      }

      const reqToken = tokenRef.current;
      const reqGen = getLiveSessionGen();
      if (reqToken.length === 0) {
        return false;
      }

      setBusyAction(true);
      setActionError(null);

      try {
        await fn(reqToken);
        if (getLiveSessionGen() !== reqGen) {
          return false;
        }
        await loadCategoryData();
        return true;
      } catch (err: unknown) {
        if (getLiveSessionGen() !== reqGen || isAbortException(err)) {
          return false;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return false;
        }
        if (isConflictOrStoppedError(err)) {
          markGuardStale(reqGen);
          void loadCategoryData();
        }
        setActionError(formatApiErrorNotice(actionLabel, err));
        return false;
      } finally {
        if (getLiveSessionGen() === reqGen) {
          setBusyAction(false);
        }
      }
    },
    [
      getLiveSessionGen,
      guardState,
      handleUnauthorized,
      loadCategoryData,
      markGuardStale,
      mutationsBlocked,
    ],
  );

  const handleRunHybridRag = useCallback(
    async (input: {
      readonly queryText: string;
      readonly scopeRef?: string;
      readonly purpose?: string;
      readonly limit?: number;
    }): Promise<boolean> => {
      const reqToken = tokenRef.current;
      const reqGen = getLiveSessionGen();
      if (reqToken.length === 0) {
        return false;
      }

      ragAbortRef.current?.abort();
      const controller = new AbortController();
      ragAbortRef.current = controller;
      const reqSeq = ++ragSeqRef.current;

      setBusyAction(true);
      setActionError(null);

      try {
        const res = await queryHybridRagApi(reqToken, input, controller.signal);
        if (
          controller.signal.aborted ||
          getLiveSessionGen() !== reqGen ||
          ragSeqRef.current !== reqSeq
        ) {
          return false;
        }
        setRagResult(res);
        return true;
      } catch (err: unknown) {
        if (
          controller.signal.aborted ||
          getLiveSessionGen() !== reqGen ||
          ragSeqRef.current !== reqSeq ||
          isAbortException(err)
        ) {
          return false;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return false;
        }
        if (isForbiddenApiError(err)) {
          setRagResult(null);
        }
        setActionError(formatApiErrorNotice('Hybrid RAG Query', err));
        return false;
      } finally {
        if (ragAbortRef.current === controller) {
          ragAbortRef.current = null;
        }
        if (getLiveSessionGen() === reqGen && ragSeqRef.current === reqSeq) {
          setBusyAction(false);
        }
      }
    },
    [getLiveSessionGen, handleUnauthorized],
  );

  const openConflictCount = conflicts.filter((c) => c.status === 'OPEN').length;

  return (
    <div className="ops-page">
      <div className="ops-page-header">
        <div className="ops-page-heading">
          <div className="ops-page-title-row">
            <h2 className="ops-page-title">Memory &amp; RAG</h2>
            <Badge tone="info" size="sm">
              {memories.length} Memories
            </Badge>
            {openConflictCount > 0 ? (
              <Badge tone="warning" size="sm">
                {openConflictCount} Open Conflicts
              </Badge>
            ) : null}
          </div>
          <p className="ops-page-subtitle">
            Inspect bi-temporal memory revisions, execute bilingual Hybrid RAG retrieval, resolve
            fact conflicts, and trigger two-phase source revocation.
          </p>
        </div>
        <div className="ops-page-actions">
          <Button
            variant="secondary"
            size="sm"
            loading={loading}
            onClick={() => void loadCategoryData()}
          >
            Reload Category
          </Button>
        </div>
      </div>

      <div className="ops-page-banners">
        {mutationsBlocked ? (
          <div className="ops-guard-notice" role="status">
            {guardState === 'stopped'
              ? 'Company is STOPPED: memory proposals, verification, promotion, conflict resolution, and revocation are blocked. Read-only Hybrid RAG search remains available.'
              : 'Company guard state is syncing or unavailable: memory mutations are temporarily blocked.'}
          </div>
        ) : null}

        {actionError !== null ? (
          <ErrorState
            compact
            title={actionError.title}
            message={actionError.message}
            onDismiss={() => setActionError(null)}
          />
        ) : null}

        {loadErrors.map((err, idx) => (
          <ErrorState
            key={`${err.title}-${idx}`}
            compact
            title={err.title}
            message={err.message}
            {...(err.isForbidden !== true ? { onRetry: () => void loadCategoryData() } : {})}
          />
        ))}
      </div>

      {loading && !hasLoadedOnce ? (
        <LoadingState label="Loading bi-temporal memories and conflict ledger..." rows={4} />
      ) : (
        <div className="ops-section-stack">
          <MemoryRagTab
            orgTree={orgTree}
            memories={memories}
            conflicts={conflicts}
            ragResult={ragResult}
            lastRevocation={lastRevocation}
            busyAction={busyAction}
            guardBlocked={!isGuardActive}
            onValidationError={reportValidationError}
            onProposeMemory={async (input) =>
              await runMutation('Propose Memory', async (reqToken) => {
                await proposeMemoryApi(reqToken, input);
              })
            }
            onVerifyMemory={async (memId, verdict) =>
              await runMutation('Verify Memory', async (reqToken) => {
                await verifyMemoryApi(
                  reqToken,
                  memId,
                  verdict,
                  'Verified via Founder Console v1.3',
                );
              })
            }
            onPromoteMemory={async (memId) =>
              await runMutation('Promote Memory', async (reqToken) => {
                await promoteMemoryApi(reqToken, memId);
              })
            }
            onResolveConflict={async (conflictId, winningMemoryId) =>
              await runMutation('Resolve Memory Conflict', async (reqToken) => {
                await resolveMemoryConflictApi(
                  reqToken,
                  conflictId,
                  winningMemoryId,
                  true,
                  'Resolved via Founder Console v1.3',
                );
              })
            }
            onRunHybridRag={handleRunHybridRag}
            onRevokeMemoryOrSource={async (input) =>
              await runMutation('Revoke Memory / Source', async (reqToken) => {
                const reqGen = getLiveSessionGen();
                const res = await revokeMemoryOrSourceApi(reqToken, input);
                if (getLiveSessionGen() === reqGen) {
                  setLastRevocation(res);
                  setRagResult(null);
                }
              })
            }
          />
        </div>
      )}
    </div>
  );
}
