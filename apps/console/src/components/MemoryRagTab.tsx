import { useRef, useState, type FormEvent } from 'react';
import {
  EPISTEMIC_TYPES_LIST,
  MEMORY_KINDS_LIST,
  type EpistemicTypeDto,
  type MemoryConflictDto,
  type MemoryKindDto,
  type MemoryListEntryDto,
  type OrgTreeSnapshotDto,
  type QueryHybridRagResponseDto,
  type RevokeMemoryResponseDto,
} from '../api';
import { parseOptionalUuidInput, parsePositiveSafeIntInput } from '../form-utils';
import { ConfirmDialog } from '../design-system/components';

export interface MemoryRagTabProps {
  readonly orgTree: OrgTreeSnapshotDto | null;
  readonly memories: readonly MemoryListEntryDto[];
  readonly conflicts: readonly MemoryConflictDto[];
  readonly ragResult: QueryHybridRagResponseDto | null;
  readonly lastRevocation: RevokeMemoryResponseDto | null;
  readonly busyAction: boolean;
  readonly guardBlocked?: boolean | undefined;
  readonly onValidationError: (message: string) => void;
  readonly onProposeMemory: (input: {
    readonly orgId?: string | null;
    readonly scopeRef: string;
    readonly factKey?: string | null;
    readonly purpose: string;
    readonly rightsRef: string;
    readonly kind: MemoryKindDto;
    readonly epistemicType: EpistemicTypeDto;
    readonly title: string;
    readonly contentText: string;
    readonly sourceRef: string;
  }) => Promise<boolean>;
  readonly onVerifyMemory: (
    memoryId: string,
    verdict: 'PASS' | 'FAIL' | 'UNKNOWN',
  ) => Promise<boolean>;
  readonly onPromoteMemory: (memoryId: string) => Promise<boolean>;
  readonly onResolveConflict: (
    conflictId: string,
    winningMemoryId: string,
  ) => Promise<boolean>;
  readonly onRunHybridRag: (input: {
    readonly queryText: string;
    readonly scopeRef?: string;
    readonly purpose?: string;
    readonly limit?: number;
  }) => Promise<boolean>;
  readonly onRevokeMemoryOrSource: (input: {
    readonly memoryId?: string;
    readonly sourceRef?: string;
    readonly reason: string;
  }) => Promise<boolean>;
}

export function MemoryRagTab(props: MemoryRagTabProps) {
  const {
    orgTree,
    memories,
    conflicts,
    ragResult,
    lastRevocation,
    busyAction,
    guardBlocked = false,
    onValidationError,
    onProposeMemory,
    onVerifyMemory,
    onPromoteMemory,
    onResolveConflict,
    onRunHybridRag,
    onRevokeMemoryOrSource,
  } = props;

  const ordinaryMutationDisabled = Boolean(busyAction) || Boolean(guardBlocked);

  // Propose Memory form state (never cleared on error!)
  const [scopeRef, setScopeRef] = useState<string>('company:shared');
  const [factKey, setFactKey] = useState<string>('');
  const [purpose, setPurpose] = useState<string>('ops');
  const [rightsRef, setRightsRef] = useState<string>('internal');
  const [kind, setKind] = useState<MemoryKindDto>('semantic');
  const [epistemicType, setEpistemicType] = useState<EpistemicTypeDto>('Fact');
  const [title, setTitle] = useState<string>('');
  const [contentText, setContentText] = useState<string>('');
  const [sourceRef, setSourceRef] = useState<string>('source://console/manual');
  const [selectedOrgId, setSelectedOrgId] = useState<string>('');
  const titleInputRef = useRef<HTMLInputElement | null>(null);

  // Bilingual Hybrid RAG search state
  const [ragQuery, setRagQuery] = useState<string>('');
  const [ragScope, setRagScope] = useState<string>('');
  const [ragPurpose, setRagPurpose] = useState<string>('');
  const [ragLimit, setRagLimit] = useState<string>('10');

  // Revocation form state
  const [revokeMode, setRevokeMode] = useState<'source' | 'memory'>('source');
  const [revokeTarget, setRevokeTarget] = useState<string>('');
  const [revokeReason, setRevokeReason] = useState<string>('');
  const [pendingRevokeConfirm, setPendingRevokeConfirm] = useState<
    | {
        readonly origin: 'form';
        readonly input: { readonly memoryId?: string; readonly sourceRef?: string; readonly reason: string };
        readonly displayLabel: string;
      }
    | {
        readonly origin: 'row';
        readonly memoryId: string;
        readonly title: string;
        readonly reason: string;
      }
    | null
  >(null);

  const openConflicts = conflicts.filter((c) => c.status === 'OPEN');

  const handleProposeSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (ordinaryMutationDisabled) {
      return;
    }
    if (
      scopeRef.trim().length === 0 ||
      purpose.trim().length === 0 ||
      rightsRef.trim().length === 0 ||
      title.trim().length === 0 ||
      contentText.trim().length === 0 ||
      sourceRef.trim().length === 0
    ) {
      onValidationError(
        'Scope, purpose, rightsRef, title, contentText, and sourceRef are all required.',
      );
      return;
    }

    const ok = await onProposeMemory({
      ...(selectedOrgId.length > 0 ? { orgId: selectedOrgId } : {}),
      scopeRef: scopeRef.trim(),
      ...(factKey.trim().length > 0 ? { factKey: factKey.trim() } : {}),
      purpose: purpose.trim(),
      rightsRef: rightsRef.trim(),
      kind,
      epistemicType,
      title: title.trim(),
      contentText: contentText.trim(),
      sourceRef: sourceRef.trim(),
    });
    if (ok) {
      setTitle('');
      setContentText('');
      setFactKey('');
    }
  };

  const handleRagSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (ragQuery.trim().length === 0) {
      onValidationError('Hybrid RAG queryText must not be empty.');
      return;
    }
    const parsedLimit = parsePositiveSafeIntInput(ragLimit, 'RAG Limit');
    if (!parsedLimit.ok) {
      onValidationError(parsedLimit.message);
      return;
    }
    await onRunHybridRag({
      queryText: ragQuery.trim(),
      ...(ragScope.trim().length > 0 ? { scopeRef: ragScope.trim() } : {}),
      ...(ragPurpose.trim().length > 0 ? { purpose: ragPurpose.trim() } : {}),
      limit: Math.min(100, parsedLimit.value),
    });
  };

  const handleRevokeSubmit = (e: FormEvent): void => {
    e.preventDefault();
    if (ordinaryMutationDisabled) {
      return;
    }
    if (revokeTarget.trim().length === 0 || revokeReason.trim().length === 0) {
      onValidationError('Revocation target and reason are required.');
      return;
    }
    if (revokeMode === 'memory') {
      const parsedUuid = parseOptionalUuidInput(revokeTarget, 'Memory ID');
      if (!parsedUuid.ok || parsedUuid.value === undefined) {
        onValidationError(
          parsedUuid.ok ? 'Memory ID must be a valid UUID.' : parsedUuid.message,
        );
        return;
      }
      setPendingRevokeConfirm({
        origin: 'form',
        input: {
          memoryId: parsedUuid.value,
          reason: revokeReason.trim(),
        },
        displayLabel: `记忆条目 ${parsedUuid.value.slice(0, 8)}`,
      });
      return;
    }

    setPendingRevokeConfirm({
      origin: 'form',
      input: {
        sourceRef: revokeTarget.trim(),
        reason: revokeReason.trim(),
      },
      displayLabel: `数据源 ${revokeTarget.trim()}`,
    });
  };

  const executeConfirmedRevoke = async (
    target: NonNullable<typeof pendingRevokeConfirm>,
  ): Promise<void> => {
    if (target.origin === 'form') {
      const ok = await onRevokeMemoryOrSource(target.input);
      if (ok) {
        setRevokeTarget('');
        setRevokeReason('');
      }
      return;
    }
    await onRevokeMemoryOrSource({
      memoryId: target.memoryId,
      reason: target.reason,
    });
  };

  return (
    <div className="stack-col">
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">Propose Bi-Temporal Memory</h2>
          <span className="pill pill-muted">Append-Only · ACL-First · Zero Policy Promotion</span>
        </div>

        <form
          className="inline-form"
          style={{ borderTop: 'none', paddingTop: 0 }}
          onSubmit={(e) => void handleProposeSubmit(e)}
        >
          <label className="field" style={{ flex: '1 1 220px', minWidth: 'min(100%, 220px)' }}>
            <span>Kind (10)</span>
            <select
              style={{ width: '100%' }}
              value={kind}
              onChange={(e) => setKind(e.target.value as MemoryKindDto)}
            >
              {MEMORY_KINDS_LIST.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </label>
          <label className="field" style={{ flex: '1 1 220px', minWidth: 'min(100%, 220px)' }}>
            <span>Epistemic Type</span>
            <select
              style={{ width: '100%' }}
              value={epistemicType}
              onChange={(e) => setEpistemicType(e.target.value as EpistemicTypeDto)}
            >
              {EPISTEMIC_TYPES_LIST.map((ep) => (
                <option key={ep} value={ep}>
                  {ep}
                </option>
              ))}
            </select>
          </label>
          <label className="field" style={{ flex: '1 1 220px', minWidth: 'min(100%, 220px)' }}>
            <span>Org Scope (Opt)</span>
            <select
              style={{ width: '100%' }}
              value={selectedOrgId}
              onChange={(e) => setSelectedOrgId(e.target.value)}
            >
              <option value="">Actor Default</option>
              {(orgTree?.nodes ?? []).map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name}
                </option>
              ))}
            </select>
          </label>
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '4px',
              flex: '1 1 280px',
              minWidth: 'min(100%, 280px)',
            }}
          >
            <label className="field field-wide" style={{ width: '100%' }}>
              <span>scopeRef</span>
              <input
                type="text"
                style={{ width: '100%' }}
                value={scopeRef}
                onChange={(e) => setScopeRef(e.target.value)}
                placeholder="company:shared or org:engineering"
              />
            </label>
            <span
              data-testid="memory-scope-hint"
              style={{ fontSize: '11px', color: 'var(--ds-text-secondary, #475569)' }}
            >
              记忆作用域，例如 company / team / project
            </span>
          </div>
          <label className="field" style={{ flex: '1 1 220px', minWidth: 'min(100%, 220px)' }}>
            <span>factKey (Opt)</span>
            <input
              type="text"
              style={{ width: '100%' }}
              value={factKey}
              onChange={(e) => setFactKey(e.target.value)}
              placeholder="news.policy"
            />
          </label>
          <label className="field" style={{ flex: '1 1 220px', minWidth: 'min(100%, 220px)' }}>
            <span>purpose</span>
            <input
              type="text"
              style={{ width: '100%' }}
              value={purpose}
              onChange={(e) => setPurpose(e.target.value)}
            />
          </label>
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '4px',
              flex: '1 1 240px',
              minWidth: 'min(100%, 220px)',
            }}
          >
            <label className="field" style={{ width: '100%' }}>
              <span>rightsRef</span>
              <input
                type="text"
                style={{ width: '100%' }}
                value={rightsRef}
                onChange={(e) => setRightsRef(e.target.value)}
              />
            </label>
            <span
              data-testid="memory-rights-hint"
              style={{ fontSize: '11px', color: 'var(--ds-text-secondary, #475569)' }}
            >
              访问权限范围，例如 internal / public
            </span>
          </div>
          <label
            className="field field-wide"
            style={{ flex: '1 1 280px', minWidth: 'min(100%, 280px)' }}
          >
            <span>sourceRef</span>
            <input
              type="text"
              style={{ width: '100%' }}
              value={sourceRef}
              onChange={(e) => setSourceRef(e.target.value)}
            />
          </label>
          <label
            className="field field-wide"
            style={{ flex: '1 1 280px', minWidth: 'min(100%, 280px)' }}
          >
            <span>Title (EN / 中文)</span>
            <input
              ref={titleInputRef}
              type="text"
              style={{ width: '100%' }}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="RISC-V Compiler / 新闻去重策略"
            />
          </label>
          <label className="field" style={{ flex: '2 1 320px', minWidth: 'min(100%, 280px)' }}>
            <span>Content (EN / 中文)</span>
            <input
              type="text"
              style={{ width: '100%' }}
              value={contentText}
              onChange={(e) => setContentText(e.target.value)}
              placeholder="Verified fact content..."
            />
          </label>
          <button type="submit" className="btn btn-primary" disabled={ordinaryMutationDisabled}>
            Propose Memory
          </button>
        </form>
      </section>

      <div className="two-col">
        <section className="panel">
          <div className="section-header">
            <h2 className="section-title">Bilingual Hybrid RAG Search (EN + 中文 RRF)</h2>
            {ragResult !== null && (
              <span className="pill pill-sky">
                {ragResult.hits.length} hits · {ragResult.indexVersion}
              </span>
            )}
          </div>

          <form
            className="inline-form"
            style={{ borderTop: 'none', paddingTop: 0, marginBottom: '12px' }}
            onSubmit={(e) => void handleRagSubmit(e)}
          >
            <label className="field" style={{ flex: '1 1 280px', minWidth: 'min(100%, 220px)' }}>
              <span>Query (EN / 中文)</span>
              <input
                type="text"
                style={{ width: '100%' }}
                value={ragQuery}
                onChange={(e) => setRagQuery(e.target.value)}
                placeholder="RISC-V vector compiler / 新闻去重"
              />
            </label>
            <label className="field" style={{ flex: '1 1 220px', minWidth: 'min(100%, 220px)' }}>
              <span>Scope (Opt)</span>
              <input
                type="text"
                style={{ width: '100%' }}
                value={ragScope}
                onChange={(e) => setRagScope(e.target.value)}
                placeholder="any"
              />
            </label>
            <label className="field" style={{ flex: '1 1 220px', minWidth: 'min(100%, 220px)' }}>
              <span>Purpose (Opt)</span>
              <input
                type="text"
                style={{ width: '100%' }}
                value={ragPurpose}
                onChange={(e) => setRagPurpose(e.target.value)}
                placeholder="any"
              />
            </label>
            <label className="field">
              <span>Limit</span>
              <input
                type="number"
                min={1}
                max={100}
                value={ragLimit}
                onChange={(e) => setRagLimit(e.target.value)}
              />
            </label>
            <button type="submit" className="btn btn-primary" disabled={busyAction}>
              Search Hybrid RAG
            </button>
          </form>

          {ragResult === null ? (
            <div className="empty-state">
              Run a query to inspect exact rational RRF fusion across pgvector cosine distance and
              bilingual FTS rankings.
            </div>
          ) : ragResult.hits.length === 0 ? (
            <div className="empty-state">
              0 authorized promoted hits matched &ldquo;{ragResult.queryText}&rdquo;.
            </div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Rank</th>
                  <th>Dense / Lex</th>
                  <th>Exact RRF</th>
                  <th>Memory &amp; Snippet</th>
                </tr>
              </thead>
              <tbody>
                {ragResult.hits.map((hit) => (
                  <tr key={hit.memory.memoryId}>
                    <td className="mono">#{hit.rank}</td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>dense: {hit.denseRank ?? '—'}</div>
                      <div>lex: {hit.lexicalRank ?? '—'}</div>
                    </td>
                    <td className="mono" style={{ fontSize: '11px' }}>
                      <div>{hit.rrfScore.toFixed(6)}</div>
                      <div style={{ color: 'var(--muted)' }}>
                        {hit.rrfScoreNum}/{hit.rrfScoreDen}
                      </div>
                    </td>
                    <td>
                      <div>
                        <strong>{hit.memory.title}</strong>{' '}
                        <span className="pill pill-emerald">{hit.memory.status}</span>
                      </div>
                      <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        {hit.memory.scopeRef} · {hit.memory.factKey ?? 'no-factKey'} · v
                        {hit.memory.version}
                      </div>
                      <div style={{ fontSize: '12px', marginTop: '4px' }}>
                        {hit.memory.contentText.slice(0, 180)}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        <section className="panel">
          <div className="section-header">
            <h2 className="section-title">Two-Phase Source / Memory Revocation</h2>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span className="pill pill-crimson">Tombstone + Reverse Lineage</span>
              <span
                data-testid="memory-tombstone-hint"
                style={{ fontSize: '12px', color: 'var(--ds-text-secondary, #475569)' }}
              >
                软删除并追溯引用链
              </span>
            </div>
          </div>

          <form
            className="inline-form"
            style={{ borderTop: 'none', paddingTop: 0 }}
            onSubmit={handleRevokeSubmit}
          >
            <label className="field" style={{ flex: '0 1 180px', minWidth: 'min(100%, 160px)' }}>
              <span>Target Type</span>
              <select
                style={{ width: '100%' }}
                value={revokeMode}
                onChange={(e) => setRevokeMode(e.target.value as 'source' | 'memory')}
              >
                <option value="source">sourceRef</option>
                <option value="memory">memoryId</option>
              </select>
            </label>
            <label
              className="field field-wide"
              style={{ flex: '1 1 240px', minWidth: 'min(100%, 220px)' }}
            >
              <span>{revokeMode === 'source' ? 'sourceRef' : 'memoryId (UUID)'}</span>
              <input
                type="text"
                style={{ width: '100%' }}
                value={revokeTarget}
                onChange={(e) => setRevokeTarget(e.target.value)}
                placeholder={revokeMode === 'source' ? 'source://eng/bench' : 'UUID...'}
              />
            </label>
            <label
              className="field field-wide"
              style={{ flex: '1 1 240px', minWidth: 'min(100%, 220px)' }}
            >
              <span>Revocation Reason</span>
              <input
                type="text"
                style={{ width: '100%' }}
                value={revokeReason}
                onChange={(e) => setRevokeReason(e.target.value)}
                placeholder="retracted upstream source"
              />
            </label>
            <button type="submit" className="btn btn-danger" disabled={ordinaryMutationDisabled}>
              Revoke &amp; Invalidate
            </button>
          </form>

          {lastRevocation !== null && (
            <div className="ledger-card" style={{ marginTop: '12px' }}>
              <div className="ledger-top">
                <strong className="mono">{lastRevocation.targetRef}</strong>
                <span className="pill pill-crimson">REVOKED</span>
              </div>
              <div className="meta-row">
                <span>Invalidated Memories: {lastRevocation.invalidatedMemoryIds.length}</span>
                <span>Quarantined Capabilities: {lastRevocation.quarantinedCapabilityIds.length}</span>
                <span>Impacted Refs: {lastRevocation.impactedCount}</span>
              </div>
            </div>
          )}

          <div className="section-header" style={{ marginTop: '18px' }}>
            <h3 className="section-title">Open Memory Conflicts ({openConflicts.length})</h3>
            <span className="pill pill-muted">{conflicts.length} total</span>
          </div>

          {conflicts.length === 0 ? (
            <div className="empty-state">No competing memory conflicts detected.</div>
          ) : (
            <div className="ledger-list">
              {conflicts.map((conflict) => (
                <div key={conflict.conflictId} className="ledger-card">
                  <div className="ledger-top">
                    <span className="mono" style={{ fontSize: '12px' }}>
                      {conflict.scopeRef} · {conflict.factKey}
                    </span>
                    <span
                      className={`pill ${
                        conflict.status === 'OPEN' ? 'pill-amber' : 'pill-emerald'
                      }`}
                    >
                      {conflict.status}
                    </span>
                  </div>
                  <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                    A: {conflict.memoryIdA} · B: {conflict.memoryIdB}
                  </div>
                  {conflict.status === 'OPEN' ? (
                    <div style={{ display: 'flex', gap: '6px', marginTop: '8px' }}>
                      <button
                        type="button"
                        className="btn btn-sm btn-emerald"
                        disabled={ordinaryMutationDisabled}
                        onClick={() =>
                          void onResolveConflict(conflict.conflictId, conflict.memoryIdA)
                        }
                      >
                        Keep A (Archive B)
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-emerald"
                        disabled={ordinaryMutationDisabled}
                        onClick={() =>
                          void onResolveConflict(conflict.conflictId, conflict.memoryIdB)
                        }
                      >
                        Keep B (Archive A)
                      </button>
                    </div>
                  ) : (
                    <div className="mono" style={{ fontSize: '11px', marginTop: '6px' }}>
                      Winner: {conflict.winningMemoryId ?? '—'} ({conflict.resolutionNote ?? 'resolved'})
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">Authorized Memory Catalog</h2>
          <span className="pill pill-muted">{memories.length} memories</span>
        </div>

        {memories.length === 0 ? (
          <div
            className="empty-state"
            data-testid="memory-catalog-empty-state"
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px',
            }}
          >
            <span>暂无已授权记忆条目，可先在上方表单录入第一条结构化记忆。</span>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                titleInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                titleInputRef.current?.focus();
              }}
            >
              去录入第一条记忆
            </button>
          </div>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Title &amp; ID</th>
                  <th>Kind / Epistemic</th>
                  <th>Scope &amp; Fact Key</th>
                  <th>Status</th>
                  <th>Source</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {memories.map(({ memory, head }) => {
                  const statusClass =
                    head.latestStatus === 'PROMOTED'
                      ? 'pill-emerald'
                      : head.latestStatus === 'INVALIDATED' || head.latestStatus === 'DELETED'
                        ? 'pill-crimson'
                        : head.latestStatus === 'VERIFIED'
                          ? 'pill-sky'
                          : 'pill-amber';
                  return (
                    <tr key={memory.memoryId}>
                      <td>
                        <strong>{memory.title}</strong>
                        <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                          {memory.memoryId.slice(0, 8)} · v{head.currentVersion}
                        </div>
                      </td>
                      <td className="mono" style={{ fontSize: '12px' }}>
                        <div>{memory.kind}</div>
                        <div style={{ color: 'var(--muted)' }}>{memory.epistemicType}</div>
                      </td>
                      <td className="mono" style={{ fontSize: '12px' }}>
                        <div>{memory.scopeRef}</div>
                        <div style={{ color: 'var(--muted)' }}>{memory.factKey ?? '—'}</div>
                      </td>
                      <td>
                        <span className={`pill ${statusClass}`}>{head.latestStatus}</span>
                        {head.stale && (
                          <span className="pill pill-crimson" style={{ marginLeft: '4px' }}>
                            STALE
                          </span>
                        )}
                      </td>
                      <td className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        {memory.sourceRef}
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                          {head.latestStatus === 'CANDIDATE' && (
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={ordinaryMutationDisabled}
                              onClick={() => void onVerifyMemory(memory.memoryId, 'PASS')}
                            >
                              Verify PASS
                            </button>
                          )}
                          {head.latestStatus === 'VERIFIED' && (
                            <button
                              type="button"
                              className="btn btn-sm btn-emerald"
                              disabled={ordinaryMutationDisabled}
                              onClick={() => void onPromoteMemory(memory.memoryId)}
                            >
                              Promote
                            </button>
                          )}
                          {head.latestStatus !== 'INVALIDATED' &&
                            head.latestStatus !== 'DELETED' && (
                              <button
                                type="button"
                                className="btn btn-sm btn-danger"
                                disabled={ordinaryMutationDisabled}
                                onClick={() =>
                                  setPendingRevokeConfirm({
                                    origin: 'row',
                                    memoryId: memory.memoryId,
                                    title: memory.title,
                                    reason: 'Revoked via Founder Console v1.3',
                                  })
                                }
                              >
                                Revoke
                              </button>
                            )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <ConfirmDialog
        open={pendingRevokeConfirm !== null}
        onClose={() => setPendingRevokeConfirm(null)}
        onConfirm={() => {
          if (pendingRevokeConfirm === null) {
            return;
          }
          const target = pendingRevokeConfirm;
          setPendingRevokeConfirm(null);
          void executeConfirmedRevoke(target);
        }}
        title="确认撤销并使记忆条目失效（Revoke & Tombstone）？"
        description={
          pendingRevokeConfirm === null
            ? ''
            : pendingRevokeConfirm.origin === 'form'
              ? `即将撤销「${pendingRevokeConfirm.displayLabel}」（原因：${pendingRevokeConfirm.input.reason}）。系统将执行软删除标记并沿反向引用链隔离所有受影响的知识条目与衍生能力（不可逆操作）。`
              : `即将撤销记忆条目「${pendingRevokeConfirm.title}」（${pendingRevokeConfirm.memoryId.slice(0, 8)}）。撤销后将打上失效墓碑并沿反向引用链隔离相关衍生能力。`
        }
        confirmLabel="确认撤销"
        cancelLabel="取消"
        tone="danger"
        busy={busyAction}
      />
    </div>
  );
}
