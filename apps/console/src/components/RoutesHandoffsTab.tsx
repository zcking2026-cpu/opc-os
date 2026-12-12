import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type {
  HandoffRecordDto,
  MailboxMessageDto,
  OrgRouteRecordDto,
  OrgTreeSnapshotDto,
  ServiceContractDto,
  TaskDto,
} from '../api';
import { resolveInitialCapabilityRef } from '../form-utils';
import { ConfirmDialog } from '../design-system/components';

export interface RoutesHandoffsTabProps {
  readonly orgTree: OrgTreeSnapshotDto | null;
  readonly services: readonly ServiceContractDto[];
  readonly tasks: readonly TaskDto[];
  readonly routes: readonly OrgRouteRecordDto[];
  readonly handoffs: readonly HandoffRecordDto[];
  readonly mailbox: readonly MailboxMessageDto[];
  readonly busyAction: boolean;
  readonly guardBlocked?: boolean | undefined;
  readonly onRouteRequest: (input: {
    readonly taskId: string;
    readonly sourceOrgId: string;
    readonly capabilityRef: string;
    readonly purpose: string;
    readonly returnToOrgId: string;
    readonly dataReturnScope: readonly string[];
  }) => Promise<boolean>;
  readonly onRecomputeRoute: (orgRouteId: string) => Promise<boolean>;
  readonly onAckMailbox: (receiptId: string, expectedVersion: number) => Promise<boolean>;
  readonly onProcessMailbox: (
    receiptId: string,
    decision: 'PROCESSED' | 'REJECTED',
    resultRef: string,
    expectedVersion: number,
  ) => Promise<boolean>;
  readonly onAcceptHandoff: (handoffId: string, acceptanceRef: string) => Promise<boolean>;
  readonly onCommitHandoff: (handoffId: string) => Promise<boolean>;
  readonly onRejectHandoff: (handoffId: string, reason: string) => Promise<boolean>;
}

export function RoutesHandoffsTab(props: RoutesHandoffsTabProps) {
  const {
    orgTree,
    services,
    tasks,
    routes,
    handoffs,
    mailbox,
    busyAction,
    guardBlocked = false,
    onRouteRequest,
    onRecomputeRoute,
    onAckMailbox,
    onProcessMailbox,
    onAcceptHandoff,
    onCommitHandoff,
    onRejectHandoff,
  } = props;

  const ordinaryMutationDisabled = Boolean(busyAction) || Boolean(guardBlocked);

  const nodes = orgTree?.nodes ?? [];
  const activeNodes = useMemo(() => nodes.filter((n) => n.status === 'ACTIVE'), [nodes]);
  const orgNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of nodes) {
      map.set(node.id, node.name);
    }
    return map;
  }, [nodes]);
  const uniqueCapabilities = useMemo(
    () => [...new Set(services.map((s) => s.capabilityRef))],
    [services],
  );

  const formatOrgLabel = (id: string | null): string => {
    if (id === null) {
      return '—';
    }
    const name = orgNameById.get(id);
    return name !== undefined ? `${name} (${id.slice(0, 8)})` : id.slice(0, 8);
  };

  const [routeTaskId, setRouteTaskId] = useState<string>('');
  const [sourceOrgId, setSourceOrgId] = useState<string>('');
  const [returnToOrgId, setReturnToOrgId] = useState<string>('');
  const [capabilityRef, setCapabilityRef] = useState<string>('');
  const [capabilityRefTouched, setCapabilityRefTouched] = useState<boolean>(false);
  const [purpose, setPurpose] = useState<string>('');
  const [scopeCsv, setScopeCsv] = useState<string>('summary');
  const [resultRefByReceipt, setResultRefByReceipt] = useState<Record<string, string>>({});
  const [acceptRefByHandoff, setAcceptRefByHandoff] = useState<Record<string, string>>({});
  const [pendingRejectHandoff, setPendingRejectHandoff] = useState<{
    readonly handoffId: string;
    readonly taskId: string;
    readonly oldOwnerId: string;
    readonly newOwnerId: string;
  } | null>(null);

  useEffect(() => {
    const initial = resolveInitialCapabilityRef(
      capabilityRef,
      capabilityRefTouched,
      uniqueCapabilities,
    );
    if (initial !== capabilityRef) {
      setCapabilityRef(initial);
    }
  }, [capabilityRef, capabilityRefTouched, uniqueCapabilities]);

  const resolvedTaskId =
    routeTaskId.length > 0 && tasks.some((t) => t.taskId === routeTaskId)
      ? routeTaskId
      : (tasks[0]?.taskId ?? '');
  const resolvedSourceOrgId =
    sourceOrgId.length > 0 && activeNodes.some((o) => o.id === sourceOrgId)
      ? sourceOrgId
      : (activeNodes[0]?.id ?? '');
  const resolvedReturnOrgId =
    returnToOrgId.length > 0 && activeNodes.some((o) => o.id === returnToOrgId)
      ? returnToOrgId
      : resolvedSourceOrgId;

  const handleRouteSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (
      ordinaryMutationDisabled ||
      resolvedTaskId.length === 0 ||
      resolvedSourceOrgId.length === 0 ||
      capabilityRef.trim().length === 0 ||
      purpose.trim().length === 0
    ) {
      return;
    }
    const scopes = scopeCsv
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const ok = await onRouteRequest({
      taskId: resolvedTaskId,
      sourceOrgId: resolvedSourceOrgId,
      capabilityRef: capabilityRef.trim(),
      purpose: purpose.trim(),
      returnToOrgId: resolvedReturnOrgId,
      dataReturnScope: scopes,
    });
    if (ok) {
      setPurpose('');
    }
  };

  return (
    <div className="stack-col">
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">Cross-Org LCA Routes</h2>
          <span className="pill pill-muted">{routes.length} routes</span>
        </div>

        <form
          className="inline-form"
          style={{ borderTop: 'none', paddingTop: 0, marginBottom: '14px' }}
          onSubmit={(e) => void handleRouteSubmit(e)}
        >
          <label className="field field-wide">
            <span>Task</span>
            <select value={resolvedTaskId} onChange={(e) => setRouteTaskId(e.target.value)}>
              {tasks.map((t) => (
                <option key={t.taskId} value={t.taskId}>
                  {t.title} ({t.status})
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Source Org</span>
            <select value={resolvedSourceOrgId} onChange={(e) => setSourceOrgId(e.target.value)}>
              {activeNodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Return-To Org</span>
            <select value={resolvedReturnOrgId} onChange={(e) => setReturnToOrgId(e.target.value)}>
              {activeNodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field field-wide">
            <span>capabilityRef</span>
            <input
              type="text"
              list="opc-service-capabilities"
              placeholder={uniqueCapabilities[0] ?? 'e.g. text.dedupe_lines'}
              value={capabilityRef}
              onChange={(e) => {
                setCapabilityRefTouched(true);
                setCapabilityRef(e.target.value);
              }}
            />
            <datalist id="opc-service-capabilities">
              {uniqueCapabilities.map((cap) => (
                <option key={cap} value={cap} />
              ))}
            </datalist>
          </label>
          <label className="field field-wide">
            <span>Purpose</span>
            <input
              type="text"
              placeholder="e.g. render_brief"
              value={purpose}
              onChange={(e) => setPurpose(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Scope (CSV)</span>
            <input
              type="text"
              value={scopeCsv}
              onChange={(e) => setScopeCsv(e.target.value)}
            />
          </label>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={
              ordinaryMutationDisabled ||
              resolvedTaskId.length === 0 ||
              resolvedSourceOrgId.length === 0 ||
              capabilityRef.trim().length === 0 ||
              purpose.trim().length === 0
            }
          >
            Route Request
          </button>
        </form>

        {uniqueCapabilities.length > 0 && (
          <div className="chip-row" style={{ marginTop: '-6px', marginBottom: '12px' }}>
            <span style={{ fontSize: '11px', color: 'var(--muted)', alignSelf: 'center' }}>
              Registered Capabilities:
            </span>
            {uniqueCapabilities.map((cap) => (
              <button
                key={cap}
                type="button"
                className="chip-btn"
                onClick={() => {
                  setCapabilityRefTouched(true);
                  setCapabilityRef(cap);
                }}
              >
                {cap}
              </button>
            ))}
          </div>
        )}

        {routes.length === 0 ? (
          <div className="empty-state">No cross-org routes recorded yet.</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Route</th>
                <th>Source → LCA → Target → ReturnTo</th>
                <th>Hops &amp; Depth</th>
                <th>Data Return Scope</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {routes.map((route) => {
                const statusClass =
                  route.status === 'RELEASED'
                    ? 'pill-emerald'
                    : route.status === 'BLOCKED'
                      ? 'pill-crimson'
                      : 'pill-sky';
                return (
                  <tr key={route.orgRouteId}>
                    <td>
                      <strong className="mono">v{route.routeVersion}</strong>
                      <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        {route.orgRouteId.slice(0, 8)} · task {route.taskId.slice(0, 8)}
                      </div>
                      <div style={{ fontSize: '12px', color: 'var(--muted)' }}>
                        purpose: <span className="mono">{route.purpose}</span>
                      </div>
                    </td>
                    <td className="mono" style={{ fontSize: '12px' }}>
                      {formatOrgLabel(route.sourceOrgId)} → {formatOrgLabel(route.lcaOrgId)} →{' '}
                      {formatOrgLabel(route.targetOrgId)} → {formatOrgLabel(route.returnToOrgId)}
                    </td>
                    <td className="mono" style={{ fontSize: '12px' }}>
                      <div>
                        hops: {route.hops.length} (count {route.hopCount}/{route.maxHops})
                      </div>
                      <div>
                        depth: {route.depth}/{route.maxDepth} ·{' '}
                        {route.directCallUsed ? 'direct' : 'lca'}
                      </div>
                    </td>
                    <td className="mono" style={{ fontSize: '12px' }}>
                      {route.dataReturnScope.length > 0 ? route.dataReturnScope.join(', ') : '[]'}
                    </td>
                    <td>
                      <span className={`pill ${statusClass}`}>{route.status}</span>
                    </td>
                    <td>
                      {(route.status === 'ROUTED' || route.status === 'RECOMPUTED') && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={ordinaryMutationDisabled}
                          onClick={() => void onRecomputeRoute(route.orgRouteId)}
                        >
                          Recompute
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      <div className="two-col">
        <section className="panel">
          <div className="section-header">
            <h2 className="section-title">Two-Party Handoffs</h2>
            <span className="pill pill-muted">{handoffs.length} handoffs</span>
          </div>

          {handoffs.length === 0 ? (
            <div className="empty-state">No handoffs recorded yet.</div>
          ) : (
            <div className="ledger-list">
              {handoffs.map((hoff) => {
                const acceptVal = acceptRefByHandoff[hoff.handoffId] ?? 'accept://console-review';
                const stateClass =
                  hoff.state === 'TRANSFERRED'
                    ? 'pill-emerald'
                    : hoff.state === 'REJECTED' || hoff.state === 'EXPIRED'
                      ? 'pill-crimson'
                      : 'pill-amber';
                return (
                  <div key={hoff.handoffId} className="ledger-card">
                    <div className="ledger-top">
                      <div>
                        <strong className="mono">{hoff.handoffId.slice(0, 8)}</strong> ·{' '}
                        <span className={`pill ${stateClass}`}>{hoff.state}</span>
                      </div>
                      <span className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        task {hoff.taskId.slice(0, 8)} (v{hoff.taskVersion})
                      </span>
                    </div>
                    <div className="meta-row">
                      <span>
                        Owner: <span className="mono">{hoff.oldOwnerId.slice(0, 8)}</span> →{' '}
                        <span className="mono">{hoff.newOwnerId.slice(0, 8)}</span>
                      </span>
                      <span>
                        Expires: <span className="mono">{hoff.expiresAtIso}</span>
                      </span>
                      <span>
                        Acceptance: <span className="mono">{hoff.acceptanceRef ?? '—'}</span>
                      </span>
                    </div>
                    {(hoff.state === 'PROPOSED' || hoff.state === 'ACCEPTED') && (
                      <div
                        style={{ display: 'flex', gap: '8px', marginTop: '8px', flexWrap: 'wrap' }}
                      >
                        {hoff.state === 'PROPOSED' && (
                          <>
                            <input
                              type="text"
                              value={acceptVal}
                              onChange={(e) =>
                                setAcceptRefByHandoff((prev) => ({
                                  ...prev,
                                  [hoff.handoffId]: e.target.value,
                                }))
                              }
                              aria-label={`Acceptance ref for ${hoff.handoffId}`}
                            />
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={ordinaryMutationDisabled || acceptVal.trim().length === 0}
                              onClick={() =>
                                void onAcceptHandoff(hoff.handoffId, acceptVal.trim())
                              }
                            >
                              Accept
                            </button>
                          </>
                        )}
                        {hoff.state === 'ACCEPTED' && (
                          <button
                            type="button"
                            className="btn btn-sm btn-emerald"
                            disabled={ordinaryMutationDisabled}
                            onClick={() => void onCommitHandoff(hoff.handoffId)}
                          >
                            Commit Handoff
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          disabled={ordinaryMutationDisabled}
                          onClick={() =>
                            setPendingRejectHandoff({
                              handoffId: hoff.handoffId,
                              taskId: hoff.taskId,
                              oldOwnerId: hoff.oldOwnerId,
                              newOwnerId: hoff.newOwnerId,
                            })
                          }
                        >
                          Reject
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="panel">
          <div className="section-header">
            <h2 className="section-title">Persistent Mailbox Inbox</h2>
            <span className="pill pill-muted">{mailbox.length} messages</span>
          </div>

          {mailbox.length === 0 ? (
            <div className="empty-state">No mailbox messages for current principal.</div>
          ) : (
            <div className="ledger-list">
              {mailbox.map((msg) => {
                const resRefVal = resultRefByReceipt[msg.receiptId] ?? 'result://console-ack';
                const stateClass =
                  msg.state === 'PROCESSED'
                    ? 'pill-emerald'
                    : msg.state === 'REJECTED' || msg.state === 'EXPIRED'
                      ? 'pill-crimson'
                      : 'pill-sky';
                return (
                  <div key={msg.receiptId} className="ledger-card">
                    <div className="ledger-top">
                      <div>
                        <strong className="mono">{msg.messageType}</strong>{' '}
                        <span className={`pill ${stateClass}`}>{msg.state}</span>
                      </div>
                      <span className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        receipt {msg.receiptId.slice(0, 8)} · v{msg.version}
                      </span>
                    </div>
                    <div className="meta-row">
                      <span>
                        From: <span className="mono">{msg.senderId.slice(0, 8)}</span> →{' '}
                        <span className="mono">{msg.recipientId.slice(0, 8)}</span>
                      </span>
                      <span>
                        Expires: <span className="mono">{msg.expiresAtIso}</span>
                      </span>
                      {msg.resultRef !== null && (
                        <span>
                          resultRef: <span className="mono">{msg.resultRef}</span>
                        </span>
                      )}
                    </div>
                    {(msg.state === 'PENDING' || msg.state === 'ACKNOWLEDGED') && (
                      <div
                        style={{ display: 'flex', gap: '8px', marginTop: '8px', flexWrap: 'wrap' }}
                      >
                        {msg.state === 'PENDING' && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={ordinaryMutationDisabled}
                            onClick={() => void onAckMailbox(msg.receiptId, msg.version)}
                          >
                            Ack
                          </button>
                        )}
                        <input
                          type="text"
                          value={resRefVal}
                          onChange={(e) =>
                            setResultRefByReceipt((prev) => ({
                              ...prev,
                              [msg.receiptId]: e.target.value,
                            }))
                          }
                          aria-label={`Result ref for ${msg.receiptId}`}
                        />
                        <button
                          type="button"
                          className="btn btn-sm btn-emerald"
                          disabled={ordinaryMutationDisabled || resRefVal.trim().length === 0}
                          onClick={() =>
                            void onProcessMailbox(
                              msg.receiptId,
                              'PROCESSED',
                              resRefVal.trim(),
                              msg.version,
                            )
                          }
                        >
                          Process
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      <ConfirmDialog
        open={pendingRejectHandoff !== null}
        onClose={() => setPendingRejectHandoff(null)}
        onConfirm={() => {
          if (pendingRejectHandoff === null) {
            return;
          }
          const target = pendingRejectHandoff;
          setPendingRejectHandoff(null);
          void onRejectHandoff(target.handoffId, 'Rejected via Founder Console v1.3');
        }}
        title="确认拒绝跨组织任务交接（Reject Handoff）？"
        description={
          pendingRejectHandoff !== null
            ? `即将拒绝交接 ${pendingRejectHandoff.handoffId.slice(0, 8)}（任务 ${pendingRejectHandoff.taskId.slice(0, 8)}，${pendingRejectHandoff.oldOwnerId.slice(0, 8)} → ${pendingRejectHandoff.newOwnerId.slice(0, 8)}）。拒绝后本次交接将不可逆终止。`
            : ''
        }
        confirmLabel="确认拒绝交接"
        cancelLabel="取消"
        tone="danger"
        busy={busyAction}
      />
    </div>
  );
}
