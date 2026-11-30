import { useMemo, useState } from 'react';
import {
  CAPABILITY_KINDS_LIST,
  formatMicroUsdString,
  type CapabilityKindDto,
  type CapabilityListEntryDto,
} from '../api';
import { formatBpsPercent } from '../form-utils';

export interface CapabilitiesTabProps {
  readonly capabilities: readonly CapabilityListEntryDto[];
  readonly busyAction: boolean;
  readonly onValidationError: (message: string) => void;
  readonly onPublishCapability: (
    capabilityId: string,
    capabilityVersionId: string,
    targetStatus: 'CANARY' | 'ACTIVE',
  ) => Promise<boolean>;
  readonly onQuarantineCapability: (
    capabilityId: string,
    action: 'QUARANTINE' | 'REVOKE',
    reason: string,
    versionId?: string,
  ) => Promise<boolean>;
}

export function CapabilitiesTab(props: CapabilitiesTabProps) {
  const {
    capabilities,
    busyAction,
    onValidationError,
    onPublishCapability,
    onQuarantineCapability,
  } = props;

  const [kindFilter, setKindFilter] = useState<'ALL' | CapabilityKindDto>('ALL');
  const [enabledOnly, setEnabledOnly] = useState<boolean>(false);
  const [selectedVersionByCap, setSelectedVersionByCap] = useState<Record<string, string>>({});
  const [reasonInput, setReasonInput] = useState<string>('Operator governance action via Console v0.3');

  const filteredCapabilities = useMemo(
    () =>
      capabilities.filter((entry) => {
        if (kindFilter !== 'ALL' && entry.capability.kind !== kindFilter) {
          return false;
        }
        if (enabledOnly && (!entry.head.enabled || entry.head.quarantined)) {
          return false;
        }
        return true;
      }),
    [capabilities, kindFilter, enabledOnly],
  );

  return (
    <div className="stack-col">
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">Unified 8-Kind Capability &amp; Skill Registry</h2>
          <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
            <label className="field" style={{ flexDirection: 'row', alignItems: 'center', gap: '6px' }}>
              <span>Kind</span>
              <select
                value={kindFilter}
                onChange={(e) => setKindFilter(e.target.value as 'ALL' | CapabilityKindDto)}
              >
                <option value="ALL">All (8 kinds)</option>
                {CAPABILITY_KINDS_LIST.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </select>
            </label>
            <label
              style={{
                fontSize: '12px',
                color: 'var(--muted)',
                display: 'flex',
                gap: '4px',
                alignItems: 'center',
              }}
            >
              <input
                type="checkbox"
                checked={enabledOnly}
                onChange={(e) => setEnabledOnly(e.target.checked)}
              />
              Enabled Only
            </label>
            <label className="field field-wide" style={{ flexDirection: 'row', alignItems: 'center', gap: '6px' }}>
              <span>Governance Reason</span>
              <input
                type="text"
                value={reasonInput}
                onChange={(e) => setReasonInput(e.target.value)}
                style={{ width: '240px' }}
              />
            </label>
            <span className="pill pill-muted">{filteredCapabilities.length} capabilities</span>
          </div>
        </div>

        {filteredCapabilities.length === 0 ? (
          <div className="empty-state">No matching capabilities registered yet.</div>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Capability &amp; Kind</th>
                  <th>Head Status</th>
                  <th>Active / Latest Version</th>
                  <th>Profile Metrics</th>
                  <th>Governance Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredCapabilities.map((entry) => {
                  const capId = entry.capability.capabilityId;
                  const defaultVerId =
                    entry.latestVersion?.versionId ??
                    entry.activeVersion?.versionId ??
                    entry.versions[0]?.versionId ??
                    '';
                  const storedVerId = selectedVersionByCap[capId];
                  const selectedVersionId =
                    storedVerId !== undefined &&
                    entry.versions.some((v) => v.versionId === storedVerId)
                      ? storedVerId
                      : defaultVerId;
                  const selectedVersion = entry.versions.find(
                    (v) => v.versionId === selectedVersionId,
                  );
                  const metric = entry.latestProfileMetric;

                  return (
                    <tr key={capId}>
                      <td>
                        <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                          <strong className="mono">{entry.capability.slug}</strong>
                          <span className="pill pill-violet">{entry.capability.kind}</span>
                        </div>
                        <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                          {capId.slice(0, 8)} · {entry.versions.length} version(s)
                        </div>
                        {entry.capability.description && (
                          <div style={{ fontSize: '12px', color: 'var(--muted)', marginTop: '2px' }}>
                            {entry.capability.description}
                          </div>
                        )}
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                          <span
                            className={`pill ${
                              entry.head.enabled && !entry.head.quarantined
                                ? 'pill-emerald'
                                : 'pill-muted'
                            }`}
                          >
                            {entry.head.enabled ? 'ENABLED' : 'DISABLED'}
                          </span>
                          {entry.head.quarantined && (
                            <span className="pill pill-crimson">QUARANTINED</span>
                          )}
                        </div>
                        <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)', marginTop: '4px' }}>
                          headCAS v{entry.head.headCasVersion}
                        </div>
                      </td>
                      <td className="mono" style={{ fontSize: '12px' }}>
                        <div>
                          Active:{' '}
                          {entry.activeVersion !== null
                            ? `v${entry.activeVersion.version} (${entry.activeVersion.status})`
                            : '—'}
                        </div>
                        <div style={{ color: 'var(--muted)' }}>
                          Latest:{' '}
                          {entry.latestVersion !== null
                            ? `v${entry.latestVersion.version} (${entry.latestVersion.status})`
                            : '—'}
                        </div>
                      </td>
                      <td className="mono" style={{ fontSize: '12px' }}>
                        {metric === null ? (
                          <span style={{ color: 'var(--muted)' }}>No eval metrics</span>
                        ) : (
                          <>
                            <div>
                              Pass: {formatBpsPercent(metric.passRateBps)} ({metric.observedPasses}/
                              {metric.sampleSize}, unk {metric.unknownCount})
                            </div>
                            <div style={{ color: 'var(--muted)' }}>
                              Avg: {formatMicroUsdString(metric.avgCostMicroUsd)} · p95:{' '}
                              {metric.p95LatencyMs}ms
                            </div>
                          </>
                        )}
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                          {entry.versions.length > 0 && (
                            <select
                              aria-label={`Select version for ${entry.capability.slug}`}
                              value={selectedVersionId}
                              onChange={(e) =>
                                setSelectedVersionByCap((prev) => ({
                                  ...prev,
                                  [capId]: e.target.value,
                                }))
                              }
                            >
                              {entry.versions.map((v) => (
                                <option key={v.versionId} value={v.versionId}>
                                  v{v.version} ({v.status})
                                </option>
                              ))}
                            </select>
                          )}
                          {selectedVersion !== undefined && (
                            <>
                              <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                disabled={busyAction}
                                onClick={() =>
                                  void onPublishCapability(
                                    capId,
                                    selectedVersion.versionId,
                                    'CANARY',
                                  )
                                }
                              >
                                Canary
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-emerald"
                                disabled={busyAction}
                                onClick={() =>
                                  void onPublishCapability(
                                    capId,
                                    selectedVersion.versionId,
                                    'ACTIVE',
                                  )
                                }
                              >
                                Publish ACTIVE
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={busyAction}
                            onClick={() => {
                              if (reasonInput.trim().length === 0) {
                                onValidationError('Governance reason is required for quarantine.');
                                return;
                              }
                              void onQuarantineCapability(
                                capId,
                                'QUARANTINE',
                                reasonInput.trim(),
                                selectedVersion?.versionId,
                              );
                            }}
                          >
                            Quarantine
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={busyAction}
                            onClick={() => {
                              if (reasonInput.trim().length === 0) {
                                onValidationError('Governance reason is required for revoke.');
                                return;
                              }
                              void onQuarantineCapability(
                                capId,
                                'REVOKE',
                                reasonInput.trim(),
                                selectedVersion?.versionId,
                              );
                            }}
                          >
                            Revoke
                          </button>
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
    </div>
  );
}
