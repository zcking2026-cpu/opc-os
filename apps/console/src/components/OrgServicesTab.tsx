import { useMemo, useState, type FormEvent } from 'react';
import type { OrgTreeNodeDto, OrgTreeSnapshotDto, ServiceContractDto } from '../api';
import { parsePositiveSafeIntInput, resolveReparentTarget } from '../form-utils';

export interface OrgServicesTabProps {
  readonly orgTree: OrgTreeSnapshotDto | null;
  readonly services: readonly ServiceContractDto[];
  readonly busyAction: boolean;
  readonly guardBlocked?: boolean | undefined;
  readonly onValidationError: (message: string) => void;
  readonly onInstallBlueprint: () => Promise<boolean>;
  readonly onCreateOrgNode: (input: {
    readonly parentOrgId: string;
    readonly name: string;
    readonly mandate?: string;
  }) => Promise<boolean>;
  readonly onReparentOrgNode: (
    targetOrgId: string,
    newParentOrgId: string,
    expectedVersion: number,
  ) => Promise<boolean>;
  readonly onRegisterService: (input: {
    readonly orgId: string;
    readonly capabilityRef: string;
    readonly version: number;
    readonly requiredGrants: readonly string[];
    readonly dataReturnScope: readonly string[];
  }) => Promise<boolean>;
}

function orderOrgTreeDfs(nodes: readonly OrgTreeNodeDto[]): readonly OrgTreeNodeDto[] {
  const byParent = new Map<string | null, OrgTreeNodeDto[]>();
  for (const node of nodes) {
    const list = byParent.get(node.parentOrgId) ?? [];
    list.push(node);
    byParent.set(node.parentOrgId, list);
  }
  for (const list of byParent.values()) {
    list.sort((a, b) => a.name.localeCompare(b.name));
  }

  const ordered: OrgTreeNodeDto[] = [];
  const visit = (parentId: string | null): void => {
    const children = byParent.get(parentId) ?? [];
    for (const child of children) {
      ordered.push(child);
      visit(child.id);
    }
  };
  visit(null);
  return ordered;
}

function parseCsvInput(raw: string): readonly string[] {
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function OrgServicesTab(props: OrgServicesTabProps) {
  const {
    orgTree,
    services,
    busyAction,
    guardBlocked = false,
    onValidationError,
    onInstallBlueprint,
    onCreateOrgNode,
    onReparentOrgNode,
    onRegisterService,
  } = props;

  const ordinaryMutationDisabled = Boolean(busyAction) || Boolean(guardBlocked);

  const nodes = orgTree?.nodes ?? [];
  const orderedNodes = useMemo(() => orderOrgTreeDfs(nodes), [nodes]);
  const activeNodes = useMemo(
    () => orderedNodes.filter((node) => node.status === 'ACTIVE'),
    [orderedNodes],
  );
  const orgNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of nodes) {
      map.set(node.id, node.name);
    }
    return map;
  }, [nodes]);

  const [parentOrgId, setParentOrgId] = useState<string>('');
  const [newOrgName, setNewOrgName] = useState<string>('');
  const [newOrgMandate, setNewOrgMandate] = useState<string>('');
  const [reparentTargets, setReparentTargets] = useState<Record<string, string>>({});

  const [svcOrgId, setSvcOrgId] = useState<string>('');
  const [svcCapRef, setSvcCapRef] = useState<string>('');
  const [svcVersion, setSvcVersion] = useState<string>('1');
  const [svcGrants, setSvcGrants] = useState<string>('org.request.route');
  const [svcScopes, setSvcScopes] = useState<string>('summary');

  const resolvedParentId =
    parentOrgId.length > 0 && activeNodes.some((n) => n.id === parentOrgId)
      ? parentOrgId
      : (activeNodes[0]?.id ?? '');

  const resolvedSvcOrgId =
    svcOrgId.length > 0 && activeNodes.some((n) => n.id === svcOrgId)
      ? svcOrgId
      : (activeNodes[0]?.id ?? '');

  const handleCreateSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (ordinaryMutationDisabled || resolvedParentId.length === 0 || newOrgName.trim().length === 0) {
      return;
    }
    const ok = await onCreateOrgNode({
      parentOrgId: resolvedParentId,
      name: newOrgName.trim(),
      ...(newOrgMandate.trim().length > 0 ? { mandate: newOrgMandate.trim() } : {}),
    });
    if (ok) {
      setNewOrgName('');
      setNewOrgMandate('');
    }
  };

  const handleServiceSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (ordinaryMutationDisabled || resolvedSvcOrgId.length === 0 || svcCapRef.trim().length === 0) {
      return;
    }
    const parsedVersion = parsePositiveSafeIntInput(svcVersion, 'Service version');
    if (!parsedVersion.ok) {
      onValidationError(parsedVersion.message);
      return;
    }
    const ok = await onRegisterService({
      orgId: resolvedSvcOrgId,
      capabilityRef: svcCapRef.trim(),
      version: parsedVersion.value,
      requiredGrants: parseCsvInput(svcGrants),
      dataReturnScope: parseCsvInput(svcScopes),
    });
    if (ok) {
      setSvcCapRef('');
    }
  };

  const handleReparent = async (
    targetOrgId: string,
    newParentOrgId: string,
    expectedVersion: number,
  ): Promise<void> => {
    const ok = await onReparentOrgNode(targetOrgId, newParentOrgId, expectedVersion);
    if (ok) {
      setReparentTargets((prev) => {
        if (!(targetOrgId in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[targetOrgId];
        return next;
      });
    }
  };

  return (
    <div className="stack-col">
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">Organization Tree &amp; Hierarchy</h2>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <span className="pill pill-muted">{orderedNodes.length} orgs</span>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={ordinaryMutationDisabled}
              onClick={() => void onInstallBlueprint()}
            >
              Install M2 6-Dept Blueprint
            </button>
          </div>
        </div>

        {orderedNodes.length === 0 ? (
          <div className="empty-state">No organization nodes loaded.</div>
        ) : (
          <div className="tree-list">
            {orderedNodes.map((node) => {
              const candidateParents = activeNodes.filter(
                (other) => other.id !== node.id && other.id !== node.parentOrgId,
              );
              const selectedTarget = resolveReparentTarget(
                reparentTargets[node.id],
                candidateParents.map((p) => p.id),
              );
              const statusClass =
                node.status === 'ACTIVE'
                  ? 'pill-emerald'
                  : node.status === 'SUSPENDED'
                    ? 'pill-amber'
                    : 'pill-muted';
              return (
                <div
                  key={node.id}
                  className="tree-node-row"
                  style={{ marginLeft: `${Math.min(node.depth, 6) * 24}px` }}
                >
                  <div>
                    <div
                      style={{
                        display: 'flex',
                        gap: '8px',
                        alignItems: 'center',
                        flexWrap: 'wrap',
                      }}
                    >
                      <strong>{node.name}</strong>
                      <span className={`pill ${statusClass}`}>{node.status}</span>
                      <span className="pill pill-sky">depth {node.depth}</span>
                      <span className="pill pill-muted">v{node.version}</span>
                      {node.parentOrgId === null && (
                        <span className="pill pill-emerald">ROOT</span>
                      )}
                    </div>
                    <div className="meta-row" style={{ marginTop: '4px' }}>
                      <span className="mono">{node.id}</span>
                      <span>Mandate: {node.mandate || '—'}</span>
                    </div>
                  </div>

                  {node.parentOrgId !== null &&
                    node.status === 'ACTIVE' &&
                    candidateParents.length > 0 && (
                      <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                        <select
                          aria-label={`Reparent ${node.name} under`}
                          value={selectedTarget}
                          onChange={(e) =>
                            setReparentTargets((prev) => ({
                              ...prev,
                              [node.id]: e.target.value,
                            }))
                          }
                        >
                          {candidateParents.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={ordinaryMutationDisabled || selectedTarget.length === 0}
                          onClick={() =>
                            void handleReparent(node.id, selectedTarget, node.version)
                          }
                        >
                          Reparent
                        </button>
                      </div>
                    )}
                </div>
              );
            })}
          </div>
        )}

        <form
          className="inline-form"
          onSubmit={(e) => void handleCreateSubmit(e)}
          style={{ marginTop: '14px' }}
        >
          <label className="field field-wide">
            <span>Parent Organization</span>
            <select
              value={resolvedParentId}
              onChange={(e) => setParentOrgId(e.target.value)}
            >
              {activeNodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name} (depth {n.depth})
                </option>
              ))}
            </select>
          </label>
          <label className="field field-wide">
            <span>Department Name</span>
            <input
              type="text"
              placeholder="e.g. Media-Video"
              value={newOrgName}
              onChange={(e) => setNewOrgName(e.target.value)}
            />
          </label>
          <label className="field field-wide">
            <span>Mandate</span>
            <input
              type="text"
              placeholder="Department responsibility..."
              value={newOrgMandate}
              onChange={(e) => setNewOrgMandate(e.target.value)}
            />
          </label>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={
              ordinaryMutationDisabled ||
              resolvedParentId.length === 0 ||
              newOrgName.trim().length === 0
            }
          >
            Create Department
          </button>
        </form>
      </section>

      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">Service Directory</h2>
          <span className="pill pill-muted">{services.length} contracts</span>
        </div>

        <form
          className="inline-form"
          style={{ borderTop: 'none', paddingTop: 0, marginBottom: '14px' }}
          onSubmit={(e) => void handleServiceSubmit(e)}
        >
          <label className="field field-wide">
            <span>Owning Organization</span>
            <select
              value={resolvedSvcOrgId}
              onChange={(e) => setSvcOrgId(e.target.value)}
            >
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
              placeholder="e.g. video.transcode"
              value={svcCapRef}
              onChange={(e) => setSvcCapRef(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Version</span>
            <input
              type="number"
              min={1}
              value={svcVersion}
              onChange={(e) => setSvcVersion(e.target.value)}
            />
          </label>
          <label className="field field-wide">
            <span>requiredGrants (CSV)</span>
            <input
              type="text"
              value={svcGrants}
              onChange={(e) => setSvcGrants(e.target.value)}
            />
          </label>
          <label className="field field-wide">
            <span>dataReturnScope (CSV)</span>
            <input
              type="text"
              value={svcScopes}
              onChange={(e) => setSvcScopes(e.target.value)}
            />
          </label>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={
              ordinaryMutationDisabled ||
              resolvedSvcOrgId.length === 0 ||
              svcCapRef.trim().length === 0
            }
          >
            Register Service
          </button>
        </form>

        {services.length === 0 ? (
          <div className="empty-state">No service contracts registered yet.</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Capability</th>
                <th>Organization</th>
                <th>Data Return Scope</th>
                <th>Required Grants</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {services.map((svc) => (
                <tr key={svc.serviceContractId}>
                  <td>
                    <strong className="mono">
                      {svc.capabilityRef}@v{svc.version}
                    </strong>
                    <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                      {svc.serviceContractId}
                    </div>
                  </td>
                  <td>
                    <div>{orgNameById.get(svc.orgId) ?? 'Org'}</div>
                    <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                      {svc.orgId}
                    </div>
                  </td>
                  <td className="mono">
                    {svc.dataReturnScope.length > 0 ? svc.dataReturnScope.join(', ') : '[]'}
                  </td>
                  <td className="mono">
                    {svc.requiredGrants.length > 0 ? svc.requiredGrants.join(', ') : '[]'}
                  </td>
                  <td>
                    <span
                      className={`pill ${
                        svc.status === 'ACTIVE'
                          ? 'pill-emerald'
                          : svc.status === 'DEPRECATED'
                            ? 'pill-amber'
                            : 'pill-muted'
                      }`}
                    >
                      {svc.status}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
