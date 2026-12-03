import { useMemo, useState, type FormEvent } from 'react';
import {
  RETIREMENT_BLOCKER_CATEGORIES,
  formatMicroUsdString,
  type AgentBlueprintDto,
  type AgentManifestDto,
  type AgentRetirementReadinessDto,
  type OrgTreeSnapshotDto,
} from '../api';
import { parseOptionalMicroUsdInput, parseOptionalNonNegSafeIntInput } from '../form-utils';

export interface HrLifecycleTabProps {
  readonly orgTree: OrgTreeSnapshotDto | null;
  readonly blueprints: readonly AgentBlueprintDto[];
  readonly manifests: readonly AgentManifestDto[];
  readonly knownAgentIds: readonly string[];
  readonly retirementReadiness: AgentRetirementReadinessDto | null;
  readonly busyAction: boolean;
  readonly guardBlocked?: boolean | undefined;
  readonly onValidationError: (message: string) => void;
  readonly onProposeBlueprint: (input: {
    readonly blueprintKey: string;
    readonly homeOrgId: string;
    readonly roleRef: string;
    readonly missionRef: string;
    readonly gapRationale: string;
    readonly costComparison: string;
    readonly requestedGrants: readonly string[];
    readonly allowedOperations: readonly string[];
    readonly touchedDomains: readonly string[];
    readonly trialBudgetCapMicroUsd?: string;
  }) => Promise<boolean>;
  readonly onReviewBlueprint: (
    blueprintId: string,
    decision: 'APPROVE' | 'REJECT',
    expectedStateVersion: number,
  ) => Promise<boolean>;
  readonly onCompileManifest: (blueprintId: string) => Promise<boolean>;
  readonly onEvaluateManifest: (
    manifestId: string,
    decision: 'PASS_TO_TRIAL' | 'REJECT',
    expectedStateVersion: number,
    rubricRef: string,
  ) => Promise<boolean>;
  readonly onStartTrial: (manifestId: string, agentName: string) => Promise<boolean>;
  readonly onActivateManifest: (
    manifestId: string,
    expectedStateVersion: number,
  ) => Promise<boolean>;
  readonly onDeprecateManifest: (
    manifestId: string,
    expectedStateVersion: number,
  ) => Promise<boolean>;
  readonly onRetireManifest: (
    manifestId: string,
    expectedStateVersion: number,
  ) => Promise<boolean>;
  readonly onRevokeManifest: (
    manifestId: string,
    expectedStateVersion: number,
  ) => Promise<boolean>;
  readonly onInspectRetirement: (
    agentPrincipalId: string,
    unknownDependencies: number,
  ) => Promise<void>;
  readonly onTransitionAgentLifecycle: (
    agentPrincipalId: string,
    targetLifecycle: 'ACTIVE' | 'SUSPENDED' | 'QUARANTINED' | 'RETIRED',
    unknownDependencies: number,
  ) => Promise<boolean>;
}

const BLOCKER_LABELS: Readonly<Record<(typeof RETIREMENT_BLOCKER_CATEGORIES)[number], string>> = {
  activeConsumers: 'Active Consumers',
  unresolvedEffects: 'Unresolved Effects',
  openObligations: 'Open Obligations',
  unreleasedResources: 'Unreleased Resources',
  unsettledCosts: 'Unsettled Costs',
  untransferredResponsibilities: 'Untransferred Resp.',
  unknownDependencies: 'Unknown Dependencies',
};

function splitCsv(raw: string): readonly string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function HrLifecycleTab(props: HrLifecycleTabProps) {
  const {
    orgTree,
    blueprints,
    manifests,
    knownAgentIds,
    retirementReadiness,
    busyAction,
    guardBlocked = false,
    onValidationError,
    onProposeBlueprint,
    onReviewBlueprint,
    onCompileManifest,
    onEvaluateManifest,
    onStartTrial,
    onActivateManifest,
    onDeprecateManifest,
    onRetireManifest,
    onRevokeManifest,
    onInspectRetirement,
    onTransitionAgentLifecycle,
  } = props;

  const ordinaryMutationDisabled = Boolean(busyAction) || Boolean(guardBlocked);

  const activeOrgs = useMemo(
    () => (orgTree?.nodes ?? []).filter((n) => n.status === 'ACTIVE'),
    [orgTree],
  );
  const orgNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of orgTree?.nodes ?? []) {
      map.set(node.id, node.name);
    }
    return map;
  }, [orgTree]);

  // Propose Blueprint form state
  const [bpKey, setBpKey] = useState<string>('');
  const [bpOrgId, setBpOrgId] = useState<string>('');
  const [bpRoleRef, setBpRoleRef] = useState<string>('role://media/analyst');
  const [bpMissionRef, setBpMissionRef] = useState<string>('mission://media/analysis');
  const [bpRationale, setBpRationale] = useState<string>('Automated specialized capability');
  const [bpDomains, setBpDomains] = useState<string>('media');
  const [bpGrants, setBpGrants] = useState<string>('view.query');
  const [bpOps, setBpOps] = useState<string>('QueryAuthorizedView');
  const [bpTrialCap, setBpTrialCap] = useState<string>('250000');

  // Manifest evaluation & trial inputs
  const [evalRubricRef, setEvalRubricRef] = useState<string>('rubric://founder-console-v02');
  const [trialNameByManifest, setTrialNameByManifest] = useState<Record<string, string>>({});

  // Retirement inspector state
  const [agentIdInput, setAgentIdInput] = useState<string>('');
  const [unknownDepsInput, setUnknownDepsInput] = useState<string>('0');

  const resolvedBpOrgId =
    bpOrgId.length > 0 && activeOrgs.some((o) => o.id === bpOrgId)
      ? bpOrgId
      : (activeOrgs[0]?.id ?? '');

  const handleProposeSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (ordinaryMutationDisabled || resolvedBpOrgId.length === 0 || bpKey.trim().length === 0) {
      return;
    }
    const parsedCap = parseOptionalMicroUsdInput(bpTrialCap);
    if (!parsedCap.ok) {
      onValidationError(parsedCap.message);
      return;
    }

    const ok = await onProposeBlueprint({
      blueprintKey: bpKey.trim(),
      homeOrgId: resolvedBpOrgId,
      roleRef: bpRoleRef.trim(),
      missionRef: bpMissionRef.trim(),
      gapRationale: bpRationale.trim(),
      costComparison: '0',
      requestedGrants: splitCsv(bpGrants),
      allowedOperations: splitCsv(bpOps),
      touchedDomains: splitCsv(bpDomains),
      ...(parsedCap.value !== undefined ? { trialBudgetCapMicroUsd: parsedCap.value } : {}),
    });
    if (ok) {
      setBpKey('');
    }
  };

  const resolveValidatedUnknownDeps = (): number | null => {
    const parsed = parseOptionalNonNegSafeIntInput(unknownDepsInput, 'Unknown Deps');
    if (!parsed.ok) {
      onValidationError(parsed.message);
      return null;
    }
    return parsed.value;
  };

  const handleInspectSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (agentIdInput.trim().length === 0) {
      return;
    }
    const unknownDeps = resolveValidatedUnknownDeps();
    if (unknownDeps === null) {
      return;
    }
    await onInspectRetirement(agentIdInput.trim(), unknownDeps);
  };

  const handleAgentLifecycleClick = async (
    targetLifecycle: 'ACTIVE' | 'SUSPENDED' | 'QUARANTINED' | 'RETIRED',
  ): Promise<void> => {
    if (ordinaryMutationDisabled || agentIdInput.trim().length === 0) {
      return;
    }
    const unknownDeps = resolveValidatedUnknownDeps();
    if (unknownDeps === null) {
      return;
    }
    await onTransitionAgentLifecycle(agentIdInput.trim(), targetLifecycle, unknownDeps);
  };

  return (
    <div className="stack-col">
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">HR Agent Blueprints Pipeline (Evolution Firewall + SoD)</h2>
          <span className="pill pill-muted">{blueprints.length} blueprints</span>
        </div>

        <form
          className="inline-form"
          style={{ borderTop: 'none', paddingTop: 0, marginBottom: '14px' }}
          onSubmit={(e) => void handleProposeSubmit(e)}
        >
          <label className="field">
            <span>blueprintKey</span>
            <input
              type="text"
              placeholder="media.analyst"
              value={bpKey}
              onChange={(e) => setBpKey(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Home Org</span>
            <select value={resolvedBpOrgId} onChange={(e) => setBpOrgId(e.target.value)}>
              {activeOrgs.map((org) => (
                <option key={org.id} value={org.id}>
                  {org.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>touchedDomains</span>
            <input type="text" value={bpDomains} onChange={(e) => setBpDomains(e.target.value)} />
          </label>
          <label className="field">
            <span>requestedGrants</span>
            <input type="text" value={bpGrants} onChange={(e) => setBpGrants(e.target.value)} />
          </label>
          <label className="field">
            <span>allowedOps</span>
            <input type="text" value={bpOps} onChange={(e) => setBpOps(e.target.value)} />
          </label>
          <label className="field">
            <span>Trial Cap (µUSD)</span>
            <input
              type="text"
              value={bpTrialCap}
              onChange={(e) => setBpTrialCap(e.target.value)}
            />
          </label>
          <label className="field field-wide">
            <span>roleRef</span>
            <input type="text" value={bpRoleRef} onChange={(e) => setBpRoleRef(e.target.value)} />
          </label>
          <label className="field field-wide">
            <span>missionRef</span>
            <input
              type="text"
              value={bpMissionRef}
              onChange={(e) => setBpMissionRef(e.target.value)}
            />
          </label>
          <label className="field field-wide">
            <span>gapRationale</span>
            <input
              type="text"
              value={bpRationale}
              onChange={(e) => setBpRationale(e.target.value)}
            />
          </label>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={
              ordinaryMutationDisabled || resolvedBpOrgId.length === 0 || bpKey.trim().length === 0
            }
          >
            Propose Blueprint
          </button>
        </form>

        {blueprints.length === 0 ? (
          <div className="empty-state">No agent blueprints proposed yet.</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Blueprint</th>
                <th>Org &amp; Domains</th>
                <th>Requested Grants</th>
                <th>State</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {blueprints.map((bp) => {
                const stateClass =
                  bp.state === 'APPROVED'
                    ? 'pill-emerald'
                    : bp.state === 'REJECTED'
                      ? 'pill-crimson'
                      : 'pill-amber';
                return (
                  <tr key={bp.blueprintId}>
                    <td>
                      <strong className="mono">
                        {bp.blueprintKey}@v{bp.versionNum}
                      </strong>
                      <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        {bp.blueprintId.slice(0, 8)} · author {bp.authorPrincipalId.slice(0, 8)}
                      </div>
                    </td>
                    <td style={{ fontSize: '12px' }}>
                      <div>{orgNameById.get(bp.homeOrgId) ?? bp.homeOrgId.slice(0, 8)}</div>
                      <div className="mono" style={{ color: 'var(--muted)' }}>
                        domains: {bp.touchedDomains.join(', ')}
                      </div>
                    </td>
                    <td className="mono" style={{ fontSize: '12px' }}>
                      {bp.spec.requestedGrants.join(', ') || '[]'}
                    </td>
                    <td>
                      <span className={`pill ${stateClass}`}>{bp.state}</span>{' '}
                      <span className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        v{bp.stateVersion}
                      </span>
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                        {(bp.state === 'DRAFT' || bp.state === 'REVIEWING') && (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-emerald"
                              disabled={ordinaryMutationDisabled}
                              onClick={() =>
                                void onReviewBlueprint(bp.blueprintId, 'APPROVE', bp.stateVersion)
                              }
                            >
                              Review Approve
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={ordinaryMutationDisabled}
                              onClick={() =>
                                void onReviewBlueprint(bp.blueprintId, 'REJECT', bp.stateVersion)
                              }
                            >
                              Reject
                            </button>
                          </>
                        )}
                        {bp.state === 'APPROVED' && (
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            disabled={ordinaryMutationDisabled}
                            onClick={() => void onCompileManifest(bp.blueprintId)}
                          >
                            Compile Manifest
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">Compiled Manifests Pipeline (3-Domain SoD)</h2>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <label
              style={{
                fontSize: '12px',
                color: 'var(--muted)',
                display: 'flex',
                gap: '6px',
                alignItems: 'center',
              }}
            >
              Eval Rubric:
              <input
                type="text"
                value={evalRubricRef}
                onChange={(e) => setEvalRubricRef(e.target.value)}
                style={{ width: '210px' }}
              />
            </label>
            <span className="pill pill-muted">{manifests.length} manifests</span>
          </div>
        </div>

        {manifests.length === 0 ? (
          <div className="empty-state">No compiled manifests yet.</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Manifest &amp; Hash</th>
                <th>Trial Cap &amp; Grants</th>
                <th>SoD Chain</th>
                <th>State</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {manifests.map((m) => {
                const trialName = trialNameByManifest[m.manifestId] ?? `${m.manifestKey}-trial`;
                const stateClass =
                  m.state === 'ACTIVE'
                    ? 'pill-emerald'
                    : m.state === 'REVOKED' || m.state === 'REJECTED'
                      ? 'pill-crimson'
                      : m.state === 'TRIAL'
                        ? 'pill-sky'
                        : 'pill-amber';
                return (
                  <tr key={m.manifestId}>
                    <td>
                      <strong className="mono">
                        {m.manifestKey}@v{m.versionNum}
                      </strong>
                      <div className="hash-box" style={{ marginTop: '4px' }}>
                        {m.contentHash}
                      </div>
                    </td>
                    <td style={{ fontSize: '12px' }}>
                      <div className="metric-v">
                        {formatMicroUsdString(m.trialBudgetCapMicroUsd)}
                      </div>
                      <div className="mono" style={{ color: 'var(--muted)' }}>
                        grants: {m.requiredGrants.join(', ') || '[]'}
                      </div>
                    </td>
                    <td className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                      <div>auth: {m.authorPrincipalId.slice(0, 8)}</div>
                      <div>comp: {m.compilerPrincipalId.slice(0, 8)}</div>
                      <div>eval: {m.evaluatorPrincipalId?.slice(0, 8) ?? '—'}</div>
                      <div>rel: {m.releaseApproverPrincipalId?.slice(0, 8) ?? '—'}</div>
                    </td>
                    <td>
                      <span className={`pill ${stateClass}`}>{m.state}</span>{' '}
                      <span className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        v{m.stateVersion}
                      </span>
                    </td>
                    <td>
                      <div
                        style={{
                          display: 'flex',
                          gap: '6px',
                          flexWrap: 'wrap',
                          alignItems: 'center',
                        }}
                      >
                        {(m.state === 'COMPILED' || m.state === 'EVALUATING') && (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={
                                ordinaryMutationDisabled || evalRubricRef.trim().length === 0
                              }
                              onClick={() =>
                                void onEvaluateManifest(
                                  m.manifestId,
                                  'PASS_TO_TRIAL',
                                  m.stateVersion,
                                  evalRubricRef.trim(),
                                )
                              }
                            >
                              Evaluate
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={
                                ordinaryMutationDisabled || evalRubricRef.trim().length === 0
                              }
                              onClick={() =>
                                void onEvaluateManifest(
                                  m.manifestId,
                                  'REJECT',
                                  m.stateVersion,
                                  evalRubricRef.trim(),
                                )
                              }
                            >
                              Reject
                            </button>
                          </>
                        )}
                        {m.state === 'TRIAL' && (
                          <>
                            <input
                              type="text"
                              style={{ width: '130px' }}
                              value={trialName}
                              onChange={(e) =>
                                setTrialNameByManifest((prev) => ({
                                  ...prev,
                                  [m.manifestId]: e.target.value,
                                }))
                              }
                              aria-label={`Trial agent name for ${m.manifestKey}`}
                            />
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={ordinaryMutationDisabled || trialName.trim().length === 0}
                              onClick={() => void onStartTrial(m.manifestId, trialName.trim())}
                            >
                              Start Trial
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-emerald"
                              disabled={ordinaryMutationDisabled}
                              onClick={() => void onActivateManifest(m.manifestId, m.stateVersion)}
                            >
                              Activate
                            </button>
                          </>
                        )}
                        {m.state === 'ACTIVE' && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={ordinaryMutationDisabled}
                            onClick={() => void onDeprecateManifest(m.manifestId, m.stateVersion)}
                          >
                            Deprecate
                          </button>
                        )}
                        {m.state === 'DEPRECATED' && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={ordinaryMutationDisabled}
                            onClick={() => void onRetireManifest(m.manifestId, m.stateVersion)}
                          >
                            Retire
                          </button>
                        )}
                        {m.state !== 'RETIRED' &&
                          m.state !== 'REJECTED' &&
                          m.state !== 'REVOKED' && (
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={ordinaryMutationDisabled}
                              onClick={() => void onRevokeManifest(m.manifestId, m.stateVersion)}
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
        )}
      </section>

      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">Agent Retirement Readiness (7 Blocker Categories)</h2>
          {retirementReadiness !== null && (
            <span
              className={`pill ${retirementReadiness.ready ? 'pill-emerald' : 'pill-crimson'}`}
            >
              {retirementReadiness.ready
                ? 'READY TO RETIRE'
                : `BLOCKED (${retirementReadiness.totalBlockers})`}
            </span>
          )}
        </div>

        <form
          className="inline-form"
          style={{ borderTop: 'none', paddingTop: 0 }}
          onSubmit={(e) => void handleInspectSubmit(e)}
        >
          <label className="field field-wide" style={{ flex: 1 }}>
            <span>Agent Principal UUID</span>
            <input
              type="text"
              style={{ width: '100%' }}
              placeholder="UUID of agent principal..."
              value={agentIdInput}
              onChange={(e) => setAgentIdInput(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Unknown Deps</span>
            <input
              type="number"
              min={0}
              value={unknownDepsInput}
              onChange={(e) => setUnknownDepsInput(e.target.value)}
            />
          </label>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busyAction || agentIdInput.trim().length === 0}
          >
            Inspect Readiness
          </button>
          <button
            type="button"
            className="btn"
            disabled={ordinaryMutationDisabled || agentIdInput.trim().length === 0}
            onClick={() => void handleAgentLifecycleClick('SUSPENDED')}
          >
            Suspend Agent
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={ordinaryMutationDisabled || agentIdInput.trim().length === 0}
            onClick={() => void handleAgentLifecycleClick('RETIRED')}
          >
            Retire Agent
          </button>
        </form>

        {knownAgentIds.length > 0 && (
          <div className="chip-row">
            <span style={{ fontSize: '11px', color: 'var(--muted)', alignSelf: 'center' }}>
              Discovered Principals:
            </span>
            {knownAgentIds.map((id) => (
              <button
                key={id}
                type="button"
                className="chip-btn"
                onClick={() => {
                  setAgentIdInput(id);
                  const unknownDeps = resolveValidatedUnknownDeps();
                  if (unknownDeps !== null) {
                    void onInspectRetirement(id, unknownDeps);
                  }
                }}
              >
                {id.slice(0, 8)}
              </button>
            ))}
          </div>
        )}

        {retirementReadiness !== null && (
          <>
            <div className="meta-row" style={{ marginTop: '12px' }}>
              <span>
                Agent: <span className="mono">{retirementReadiness.agentPrincipalId}</span>
              </span>
              <span>
                Lifecycle:{' '}
                <strong className="mono">{retirementReadiness.agentLifecycle}</strong>
              </span>
              <span>
                Active: <strong className="mono">{String(retirementReadiness.active)}</strong>
              </span>
            </div>
            <div className="blocker-grid">
              {RETIREMENT_BLOCKER_CATEGORIES.map((cat) => {
                const count = retirementReadiness.counts[cat];
                return (
                  <div
                    key={cat}
                    className={`blocker-card ${count > 0 ? 'blocker-card-active' : ''}`}
                  >
                    <div className="metric-k">{BLOCKER_LABELS[cat]}</div>
                    <div className="stat-value" style={{ fontSize: '20px' }}>
                      {count}
                    </div>
                    <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                      {cat}
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
