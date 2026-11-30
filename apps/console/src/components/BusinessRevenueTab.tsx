import { useState, type FormEvent } from 'react';
import {
  COMMERCIAL_FACT_KINDS_LIST,
  COMMITMENT_STATUSES_LIST,
  NON_CORRECTION_FACT_KINDS_LIST,
  PRODUCT_STATUSES_LIST,
  PROJECT_STATUSES_LIST,
  SUPPORT_CASE_STATUSES_LIST,
  formatMicroUsdString,
  type CommercialFactKindDto,
  type CommercialFactListEntryDto,
  type CommitmentStatusDto,
  type CustomerCommitmentListEntryDto,
  type FulfillmentVerdictDto,
  type NonCorrectionFactKindDto,
  type PerformanceAttributionViewDto,
  type ProductListEntryDto,
  type ProductStatusDto,
  type ProjectDto,
  type ProjectStatusDto,
  type ReconciliationStatusDto,
  type RevenueFiveStateSummaryDto,
  type SupportCaseDto,
  type SupportCaseStatusDto,
} from '../api';
import {
  formatBpsPercent,
  formatMinorUnitAmount,
  parseCurrencyCodeInput,
  parseCurrencyExponentInput,
  parseOptionalSignedMinorUnitInput,
  parseOptionalUuidInput,
  parsePositiveSafeIntInput,
  parseSignedMinorUnitInput,
  splitCsvInput,
} from '../form-utils';

export interface BusinessRevenueTabProps {
  readonly projects: readonly ProjectDto[];
  readonly products: readonly ProductListEntryDto[];
  readonly commitments: readonly CustomerCommitmentListEntryDto[];
  readonly supportCases: readonly SupportCaseDto[];
  readonly revenueSummary: RevenueFiveStateSummaryDto | null;
  readonly commercialFacts: readonly CommercialFactListEntryDto[];
  readonly attributionResult: PerformanceAttributionViewDto | null;
  readonly busyAction: boolean;
  readonly onValidationError: (message: string) => void;
  readonly onCreateProject: (input: {
    readonly name: string;
    readonly goalRef: string;
    readonly acceptanceRef: string;
  }) => Promise<boolean>;
  readonly onTransitionProject: (
    projectId: string,
    targetState: ProjectStatusDto,
    expectedVersion: number,
  ) => Promise<boolean>;
  readonly onCreateProduct: (input: {
    readonly name: string;
    readonly maintenanceRef: string;
  }) => Promise<boolean>;
  readonly onPublishProductVersion: (
    productId: string,
    input: {
      readonly releaseDecisionRef: string;
      readonly verificationRef: string;
    },
  ) => Promise<boolean>;
  readonly onTransitionProduct: (
    productId: string,
    targetState: ProductStatusDto,
    expectedVersion: number,
  ) => Promise<boolean>;
  readonly onAuthorizeCommitment: (input: {
    readonly customerId: string;
    readonly orderId: string;
    readonly productId: string;
    readonly productVersion: number;
    readonly scopeRef: string;
    readonly requiredScopeParts?: readonly string[];
    readonly acceptanceRef: string;
    readonly authorizationRef: string;
  }) => Promise<boolean>;
  readonly onTransitionCommitment: (
    commitmentId: string,
    input: {
      readonly targetState: CommitmentStatusDto;
      readonly expectedVersion: number;
      readonly successorCommitmentId?: string | null;
      readonly transferEvidenceRef?: string | null;
    },
  ) => Promise<boolean>;
  readonly onRecordFulfillment: (
    commitmentId: string,
    input: {
      readonly evidenceRef: string;
      readonly scopePartRef: string;
    },
  ) => Promise<boolean>;
  readonly onAcceptFulfillment: (
    fulfillmentId: string,
    input: {
      readonly commitmentId: string;
      readonly verdict: FulfillmentVerdictDto;
      readonly evidenceRef: string;
    },
  ) => Promise<boolean>;
  readonly onTransitionSupportCase: (
    caseId: string,
    targetState: SupportCaseStatusDto,
    expectedVersion: number,
  ) => Promise<boolean>;
  readonly onProposeEstimate: (input: {
    readonly provider: string;
    readonly providerAccount: string;
    readonly eventKey: string;
    readonly amountMinor: string;
    readonly currency: string;
    readonly currencyExponent: number;
    readonly orderId?: string | null;
    readonly evidenceRef: string;
  }) => Promise<boolean>;
  readonly onRecordCommercialFact: (input: {
    readonly provider: string;
    readonly providerAccount: string;
    readonly eventKey: string;
    readonly kind: CommercialFactKindDto;
    readonly amountMinor: string;
    readonly currency: string;
    readonly currencyExponent: number;
    readonly orderId?: string | null;
    readonly correctsId?: string | null;
    readonly targetKind?: NonCorrectionFactKindDto | null;
    readonly evidenceRef: string;
  }) => Promise<boolean>;
  readonly onReconcileFact: (
    factId: string,
    status: ReconciliationStatusDto,
    evidenceRef: string,
  ) => Promise<boolean>;
  readonly onEvaluateAttribution: (input: {
    readonly currency?: string;
    readonly filterToCurrency?: boolean;
    readonly costToAllocateMinor?: string;
    readonly sharedCostMinor?: string;
    readonly allocationWeights?: readonly {
      readonly consumerId: string;
      readonly weight: string;
    }[];
    readonly humanMinutes?: number;
  }) => Promise<boolean>;
}

export function BusinessRevenueTab(props: BusinessRevenueTabProps) {
  const {
    projects,
    products,
    commitments,
    supportCases,
    revenueSummary,
    commercialFacts,
    attributionResult,
    busyAction,
    onValidationError,
    onCreateProject,
    onTransitionProject,
    onCreateProduct,
    onPublishProductVersion,
    onTransitionProduct,
    onAuthorizeCommitment,
    onTransitionCommitment,
    onRecordFulfillment,
    onAcceptFulfillment,
    onTransitionSupportCase,
    onProposeEstimate,
    onRecordCommercialFact,
    onReconcileFact,
    onEvaluateAttribution,
  } = props;

  // Revenue Fact / Estimate form
  const [factProvider, setFactProvider] = useState<string>('stripe');
  const [factAccount, setFactAccount] = useState<string>('acct_main');
  const [factEventKey, setFactEventKey] = useState<string>('');
  const [factKind, setFactKind] = useState<CommercialFactKindDto>('REVENUE');
  const [factAmount, setFactAmount] = useState<string>('100000');
  const [factCurrency, setFactCurrency] = useState<string>('USD');
  const [factExponent, setFactExponent] = useState<string>('2');
  const [factOrderId, setFactOrderId] = useState<string>('');
  const [factCorrectsId, setFactCorrectsId] = useState<string>('');
  const [factTargetKind, setFactTargetKind] = useState<NonCorrectionFactKindDto>('REVENUE');
  const [factEvidenceRef, setFactEvidenceRef] = useState<string>('');

  // Reconcile state per fact
  const [reconcileStatusByFact, setReconcileStatusByFact] = useState<
    Record<string, ReconciliationStatusDto>
  >({});

  // Read-only Attribution form
  const [attrCurrency, setAttrCurrency] = useState<string>('');
  const [attrCostToAllocate, setAttrCostToAllocate] = useState<string>('');
  const [attrSharedCost, setAttrSharedCost] = useState<string>('');
  const [attrWeightsCsv, setAttrWeightsCsv] = useState<string>('product-a:2, product-b:1');
  const [attrHumanMinutes, setAttrHumanMinutes] = useState<string>('0');

  // Project form + transition state
  const [projName, setProjName] = useState<string>('');
  const [projGoalRef, setProjGoalRef] = useState<string>('goal:commercial');
  const [projAcceptRef, setProjAcceptRef] = useState<string>('acc:commercial');
  const [projTargetById, setProjTargetById] = useState<Record<string, ProjectStatusDto>>({});

  // Product form + version/transition state
  const [prodName, setProdName] = useState<string>('');
  const [prodMaintRef, setProdMaintRef] = useState<string>('runbook:prod-v1');
  const [prodTargetById, setProdTargetById] = useState<Record<string, ProductStatusDto>>({});
  const [prodRelRefById, setProdRelRefById] = useState<Record<string, string>>({});

  // Commitment form + transition/fulfillment state
  const [commCustId, setCommCustId] = useState<string>('');
  const [commOrderId, setCommOrderId] = useState<string>('');
  const [commProdId, setCommProdId] = useState<string>('');
  const [commProdVer, setCommProdVer] = useState<string>('1');
  const [commScopeRef, setCommScopeRef] = useState<string>('scope:v1');
  const [commScopePartsCsv, setCommScopePartsCsv] = useState<string>('part-1');
  const [commAcceptRef, setCommAcceptRef] = useState<string>('acc:sla');
  const [commAuthRef, setCommAuthRef] = useState<string>('auth:founder-1');
  const [commTargetById, setCommTargetById] = useState<Record<string, CommitmentStatusDto>>({});
  const [fulPartByComm, setFulPartByComm] = useState<Record<string, string>>({});
  const [fulEvidenceByComm, setFulEvidenceByComm] = useState<Record<string, string>>({});

  // Support case target state
  const [caseTargetById, setCaseTargetById] = useState<Record<string, SupportCaseStatusDto>>({});

  const handleFactSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (
      factProvider.trim().length === 0 ||
      factAccount.trim().length === 0 ||
      factEventKey.trim().length === 0 ||
      factEvidenceRef.trim().length === 0
    ) {
      onValidationError('Provider, account, eventKey, and evidenceRef are required.');
      return;
    }
    const parsedAmount = parseSignedMinorUnitInput(factAmount, 'amountMinor');
    if (!parsedAmount.ok) {
      onValidationError(parsedAmount.message);
      return;
    }
    const parsedCurrency = parseCurrencyCodeInput(factCurrency);
    if (!parsedCurrency.ok) {
      onValidationError(parsedCurrency.message);
      return;
    }
    const parsedExp = parseCurrencyExponentInput(factExponent);
    if (!parsedExp.ok) {
      onValidationError(parsedExp.message);
      return;
    }
    const parsedOrderId = parseOptionalUuidInput(factOrderId, 'orderId');
    if (!parsedOrderId.ok) {
      onValidationError(parsedOrderId.message);
      return;
    }
    const parsedCorrectsId = parseOptionalUuidInput(factCorrectsId, 'correctsId');
    if (!parsedCorrectsId.ok) {
      onValidationError(parsedCorrectsId.message);
      return;
    }

    if (factKind === 'ESTIMATED') {
      const ok = await onProposeEstimate({
        provider: factProvider.trim(),
        providerAccount: factAccount.trim(),
        eventKey: factEventKey.trim(),
        amountMinor: parsedAmount.value,
        currency: parsedCurrency.value,
        currencyExponent: parsedExp.value,
        ...(parsedOrderId.value !== undefined ? { orderId: parsedOrderId.value } : {}),
        evidenceRef: factEvidenceRef.trim(),
      });
      if (ok) {
        setFactEventKey('');
        setFactEvidenceRef('');
      }
      return;
    }

    if (factKind === 'CORRECTION' && parsedCorrectsId.value === undefined) {
      onValidationError('correctsId UUID is required when recording a CORRECTION fact.');
      return;
    }

    const ok = await onRecordCommercialFact({
      provider: factProvider.trim(),
      providerAccount: factAccount.trim(),
      eventKey: factEventKey.trim(),
      kind: factKind,
      amountMinor: parsedAmount.value,
      currency: parsedCurrency.value,
      currencyExponent: parsedExp.value,
      ...(parsedOrderId.value !== undefined ? { orderId: parsedOrderId.value } : {}),
      ...(factKind === 'CORRECTION' && parsedCorrectsId.value !== undefined
        ? { correctsId: parsedCorrectsId.value, targetKind: factTargetKind }
        : {}),
      evidenceRef: factEvidenceRef.trim(),
    });
    if (ok) {
      setFactEventKey('');
      setFactEvidenceRef('');
    }
  };

  const handleAttributionSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    let currencyVal: string | undefined;
    if (attrCurrency.trim().length > 0) {
      const parsedCur = parseCurrencyCodeInput(attrCurrency);
      if (!parsedCur.ok) {
        onValidationError(parsedCur.message);
        return;
      }
      currencyVal = parsedCur.value;
    }
    const parsedAlloc = parseOptionalSignedMinorUnitInput(attrCostToAllocate, 'costToAllocateMinor');
    if (!parsedAlloc.ok) {
      onValidationError(parsedAlloc.message);
      return;
    }
    const parsedShared = parseOptionalSignedMinorUnitInput(attrSharedCost, 'sharedCostMinor');
    if (!parsedShared.ok) {
      onValidationError(parsedShared.message);
      return;
    }

    const rawWeights = splitCsvInput(attrWeightsCsv);
    const weights: { readonly consumerId: string; readonly weight: string }[] = [];
    for (const pair of rawWeights) {
      const colonIdx = pair.indexOf(':');
      if (colonIdx <= 0) {
        onValidationError('Allocation weights must use consumerId:integerWeight CSV format.');
        return;
      }
      const consumerId = pair.slice(0, colonIdx).trim();
      const weightRaw = pair.slice(colonIdx + 1).trim();
      if (consumerId.length === 0 || !/^\d+$/.test(weightRaw)) {
        onValidationError(`Invalid weight entry "${pair}". Weight must be a non-negative integer.`);
        return;
      }
      weights.push({ consumerId, weight: weightRaw });
    }

    const minsTrimmed = attrHumanMinutes.trim();
    if (!/^\d+$/.test(minsTrimmed)) {
      onValidationError('humanMinutes must be a non-negative integer.');
      return;
    }

    await onEvaluateAttribution({
      ...(currencyVal !== undefined ? { currency: currencyVal, filterToCurrency: true } : {}),
      ...(parsedAlloc.value !== undefined ? { costToAllocateMinor: parsedAlloc.value } : {}),
      ...(parsedShared.value !== undefined ? { sharedCostMinor: parsedShared.value } : {}),
      allocationWeights: weights,
      humanMinutes: Number(minsTrimmed),
    });
  };

  const handleProjectSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (
      projName.trim().length === 0 ||
      projGoalRef.trim().length === 0 ||
      projAcceptRef.trim().length === 0
    ) {
      onValidationError('Project name, goalRef, and acceptanceRef are required.');
      return;
    }
    const ok = await onCreateProject({
      name: projName.trim(),
      goalRef: projGoalRef.trim(),
      acceptanceRef: projAcceptRef.trim(),
    });
    if (ok) {
      setProjName('');
    }
  };

  const handleProductSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (prodName.trim().length === 0 || prodMaintRef.trim().length === 0) {
      onValidationError('Product name and maintenanceRef are required.');
      return;
    }
    const ok = await onCreateProduct({
      name: prodName.trim(),
      maintenanceRef: prodMaintRef.trim(),
    });
    if (ok) {
      setProdName('');
    }
  };

  const handleCommitmentSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const parsedCust = parseOptionalUuidInput(commCustId, 'customerId');
    if (!parsedCust.ok || parsedCust.value === undefined) {
      onValidationError(parsedCust.ok ? 'customerId UUID is required.' : parsedCust.message);
      return;
    }
    const parsedOrder = parseOptionalUuidInput(commOrderId, 'orderId');
    if (!parsedOrder.ok || parsedOrder.value === undefined) {
      onValidationError(parsedOrder.ok ? 'orderId UUID is required.' : parsedOrder.message);
      return;
    }
    const parsedProd = parseOptionalUuidInput(commProdId, 'productId');
    if (!parsedProd.ok || parsedProd.value === undefined) {
      onValidationError(parsedProd.ok ? 'productId UUID is required.' : parsedProd.message);
      return;
    }
    const parsedVer = parsePositiveSafeIntInput(commProdVer, 'productVersion');
    if (!parsedVer.ok) {
      onValidationError(parsedVer.message);
      return;
    }
    if (
      commScopeRef.trim().length === 0 ||
      commAcceptRef.trim().length === 0 ||
      commAuthRef.trim().length === 0
    ) {
      onValidationError('scopeRef, acceptanceRef, and authorizationRef are required.');
      return;
    }
    const parts = splitCsvInput(commScopePartsCsv);
    const ok = await onAuthorizeCommitment({
      customerId: parsedCust.value,
      orderId: parsedOrder.value,
      productId: parsedProd.value,
      productVersion: parsedVer.value,
      scopeRef: commScopeRef.trim(),
      ...(parts.length > 0 ? { requiredScopeParts: parts } : {}),
      acceptanceRef: commAcceptRef.trim(),
      authorizationRef: commAuthRef.trim(),
    });
    if (ok) {
      setCommScopeRef('scope:v1');
    }
  };

  return (
    <div className="stack-col">
      {/* Five-State Revenue Ledger */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">
            Five-State Revenue Ledger (Estimated / Contracted / Settled / Received / Available Cash)
          </h2>
          {revenueSummary !== null && (
            <span className="pill pill-muted">
              {revenueSummary.totalFactCount} facts · {revenueSummary.reconciliationCounts.matched}{' '}
              matched · {revenueSummary.reconciliationCounts.disputed} disputed
            </span>
          )}
        </div>
        <div className="banner-info" style={{ marginBottom: '12px' }}>
          Anti-Self-Reporting Enforced: Agents may propose <code>ESTIMATED</code> projections only.
          Authoritative commercial stages (<code>ORDER</code>, <code>REVENUE</code>,{' '}
          <code>CASH_IN</code>, <code>REFUND</code>, <code>CORRECTION</code>) require trusted{' '}
          <code>human | service</code> reconciliation and never collapse currencies without FX.
        </div>

        {revenueSummary === null || revenueSummary.currencies.length === 0 ? (
          <div className="empty-state">No commercial revenue facts recorded yet.</div>
        ) : (
          <div className="ledger-list">
            {revenueSummary.currencies.map((bucket) => (
              <div
                key={`${bucket.currency}:${bucket.currencyExponent}`}
                className="ledger-card"
              >
                <div className="ledger-top">
                  <div>
                    <strong className="mono">
                      {bucket.currency} (exp 10⁻{bucket.currencyExponent})
                    </strong>
                  </div>
                  <span className="pill pill-muted">{bucket.factCount} facts</span>
                </div>
                <div className="five-stage-grid">
                  <div className="stat-card">
                    <div className="stat-label">1. Estimated (Projected)</div>
                    <div className="stat-value" style={{ fontSize: '18px' }}>
                      {formatMinorUnitAmount(
                        bucket.estimatedMinor,
                        bucket.currency,
                        bucket.currencyExponent,
                      )}
                    </div>
                    <div className="stat-sub">Non-binding agent/pipeline forecast</div>
                  </div>
                  <div className="stat-card">
                    <div className="stat-label">2. Contracted (Orders)</div>
                    <div className="stat-value" style={{ fontSize: '18px' }}>
                      {formatMinorUnitAmount(
                        bucket.contractedMinor,
                        bucket.currency,
                        bucket.currencyExponent,
                      )}
                    </div>
                    <div className="stat-sub">Verified external order volume</div>
                  </div>
                  <div className="stat-card">
                    <div className="stat-label">3. Settled (Revenue)</div>
                    <div className="stat-value" style={{ fontSize: '18px', color: 'var(--sky)' }}>
                      {formatMinorUnitAmount(
                        bucket.settledMinor,
                        bucket.currency,
                        bucket.currencyExponent,
                      )}
                    </div>
                    <div className="stat-sub">Recognized revenue net of corrections</div>
                  </div>
                  <div className="stat-card">
                    <div className="stat-label">4. Received (Cash In)</div>
                    <div className="stat-value" style={{ fontSize: '18px' }}>
                      {formatMinorUnitAmount(
                        bucket.receivedMinor,
                        bucket.currency,
                        bucket.currencyExponent,
                      )}
                    </div>
                    <div className="stat-sub">Gross cash receipts</div>
                  </div>
                  <div className="stat-card">
                    <div className="stat-label">5. Available Cash</div>
                    <div
                      className="stat-value"
                      style={{ fontSize: '18px', color: 'var(--emerald)' }}
                    >
                      {formatMinorUnitAmount(
                        bucket.availableCashMinor,
                        bucket.currency,
                        bucket.currencyExponent,
                      )}
                    </div>
                    <div className="stat-sub">Received − Cash Out − Refunds</div>
                  </div>
                </div>
                <div className="meta-row">
                  <span>
                    Cash Out:{' '}
                    <strong className="mono">
                      {formatMinorUnitAmount(
                        bucket.cashOutMinor,
                        bucket.currency,
                        bucket.currencyExponent,
                      )}
                    </strong>
                  </span>
                  <span>
                    Refunds:{' '}
                    <strong className="mono">
                      {formatMinorUnitAmount(
                        bucket.refundMinor,
                        bucket.currency,
                        bucket.currencyExponent,
                      )}
                    </strong>
                  </span>
                  <span>
                    Direct Costs:{' '}
                    <strong className="mono">
                      {formatMinorUnitAmount(
                        bucket.costMinor,
                        bucket.currency,
                        bucket.currencyExponent,
                      )}
                    </strong>
                  </span>
                  <span>
                    Receivable:{' '}
                    <strong className="mono">
                      {formatMinorUnitAmount(
                        bucket.receivableMinor,
                        bucket.currency,
                        bucket.currencyExponent,
                      )}
                    </strong>
                  </span>
                  <span>
                    Payable:{' '}
                    <strong className="mono">
                      {formatMinorUnitAmount(
                        bucket.payableMinor,
                        bucket.currency,
                        bucket.currencyExponent,
                      )}
                    </strong>
                  </span>
                  <span>
                    Net Contribution:{' '}
                    <strong className="mono">
                      {formatMinorUnitAmount(
                        bucket.netContributionMinor,
                        bucket.currency,
                        bucket.currencyExponent,
                      )}
                    </strong>
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Record Commercial Fact / Estimate + Table */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">Commercial Facts &amp; Independent SoD Reconciliation</h2>
          <span className="pill pill-muted">{commercialFacts.length} facts</span>
        </div>

        <form
          className="inline-form"
          style={{ borderTop: 'none', paddingTop: 0, marginBottom: '14px' }}
          onSubmit={(e) => void handleFactSubmit(e)}
        >
          <label className="field">
            <span>Kind</span>
            <select
              value={factKind}
              onChange={(e) => setFactKind(e.target.value as CommercialFactKindDto)}
            >
              {COMMERCIAL_FACT_KINDS_LIST.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>Provider</span>
            <input
              type="text"
              value={factProvider}
              onChange={(e) => setFactProvider(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Account</span>
            <input
              type="text"
              value={factAccount}
              onChange={(e) => setFactAccount(e.target.value)}
            />
          </label>
          <label className="field field-wide">
            <span>Event Key</span>
            <input
              type="text"
              placeholder="evt_stripe_001"
              value={factEventKey}
              onChange={(e) => setFactEventKey(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Amount (Minor)</span>
            <input
              type="text"
              value={factAmount}
              onChange={(e) => setFactAmount(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Currency</span>
            <input
              type="text"
              value={factCurrency}
              onChange={(e) => setFactCurrency(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Exp (0-9)</span>
            <input
              type="number"
              min={0}
              max={9}
              value={factExponent}
              onChange={(e) => setFactExponent(e.target.value)}
            />
          </label>
          <label className="field field-wide">
            <span>Evidence Ref</span>
            <input
              type="text"
              placeholder="stripe:ch_..."
              value={factEvidenceRef}
              onChange={(e) => setFactEvidenceRef(e.target.value)}
            />
          </label>
          <label className="field field-wide">
            <span>Order ID (Optional UUID)</span>
            <input
              type="text"
              placeholder="optional order UUID"
              value={factOrderId}
              onChange={(e) => setFactOrderId(e.target.value)}
            />
          </label>
          {factKind === 'CORRECTION' && (
            <>
              <label className="field field-wide">
                <span>Corrects Fact ID (UUID)</span>
                <input
                  type="text"
                  value={factCorrectsId}
                  onChange={(e) => setFactCorrectsId(e.target.value)}
                />
              </label>
              <label className="field">
                <span>Target Kind</span>
                <select
                  value={factTargetKind}
                  onChange={(e) => setFactTargetKind(e.target.value as NonCorrectionFactKindDto)}
                >
                  {NON_CORRECTION_FACT_KINDS_LIST.map((k) => (
                    <option key={k} value={k}>
                      {k}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}
          <button type="submit" className="btn btn-primary" disabled={busyAction}>
            {factKind === 'ESTIMATED' ? 'Propose Estimate' : 'Record Commercial Fact'}
          </button>
        </form>

        {commercialFacts.length === 0 ? (
          <div className="empty-state">No commercial facts recorded yet.</div>
        ) : (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Kind &amp; Event</th>
                  <th>Amount (Exact)</th>
                  <th>Evidence &amp; Recorder</th>
                  <th>Reconciliation Status</th>
                  <th>Independent Reconcile (SoD)</th>
                </tr>
              </thead>
              <tbody>
                {commercialFacts.map((fact) => {
                  const chosenStatus = reconcileStatusByFact[fact.factId] ?? 'MATCHED';
                  return (
                    <tr key={fact.factId}>
                      <td>
                        <span className="pill pill-sky">{fact.kind}</span>{' '}
                        <strong className="mono">{fact.eventKey}</strong>
                        <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                          {fact.provider}/{fact.providerAccount} · {fact.factId.slice(0, 8)}
                        </div>
                      </td>
                      <td className="metric-v">
                        {formatMinorUnitAmount(
                          fact.amountMinor,
                          fact.currency,
                          fact.currencyExponent,
                        )}
                      </td>
                      <td className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        <div>{fact.evidenceRef}</div>
                        <div>by {fact.recordedByPrincipalId.slice(0, 8)}</div>
                      </td>
                      <td>
                        <span
                          className={`pill ${
                            fact.reconciliationStatus === 'MATCHED'
                              ? 'pill-emerald'
                              : fact.reconciliationStatus === 'DISPUTED'
                                ? 'pill-crimson'
                                : 'pill-muted'
                          }`}
                        >
                          {fact.reconciliationStatus ?? 'UNRECONCILED'}
                        </span>
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                          <select
                            aria-label={`Reconciliation status for ${fact.eventKey}`}
                            value={chosenStatus}
                            onChange={(e) =>
                              setReconcileStatusByFact((prev) => ({
                                ...prev,
                                [fact.factId]: e.target.value as ReconciliationStatusDto,
                              }))
                            }
                          >
                            <option value="MATCHED">MATCHED</option>
                            <option value="DISPUTED">DISPUTED</option>
                            <option value="UNMATCHED">UNMATCHED</option>
                          </select>
                          <button
                            type="button"
                            className="btn btn-sm btn-emerald"
                            disabled={busyAction}
                            onClick={() =>
                              void onReconcileFact(
                                fact.factId,
                                chosenStatus,
                                `console:reconcile:${chosenStatus.toLowerCase()}`,
                              )
                            }
                          >
                            Reconcile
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

      {/* Read-Only Performance Attribution */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">
            Read-Only Performance Attribution &amp; Signed Cost Allocation
          </h2>
          <span className="pill pill-emerald">READ-ONLY · ZERO MUTATION AUTHORITY</span>
        </div>

        <form
          className="inline-form"
          style={{ borderTop: 'none', paddingTop: 0, marginBottom: '12px' }}
          onSubmit={(e) => void handleAttributionSubmit(e)}
        >
          <label className="field">
            <span>Currency (Opt)</span>
            <input
              type="text"
              placeholder="USD"
              value={attrCurrency}
              onChange={(e) => setAttrCurrency(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Cost to Allocate</span>
            <input
              type="text"
              placeholder="-10 or 5000"
              value={attrCostToAllocate}
              onChange={(e) => setAttrCostToAllocate(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Shared Cost</span>
            <input
              type="text"
              placeholder="0"
              value={attrSharedCost}
              onChange={(e) => setAttrSharedCost(e.target.value)}
            />
          </label>
          <label className="field field-wide">
            <span>Weights (id:weight CSV)</span>
            <input
              type="text"
              value={attrWeightsCsv}
              onChange={(e) => setAttrWeightsCsv(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Human Minutes</span>
            <input
              type="number"
              min={0}
              value={attrHumanMinutes}
              onChange={(e) => setAttrHumanMinutes(e.target.value)}
            />
          </label>
          <button type="submit" className="btn btn-primary" disabled={busyAction}>
            Evaluate Attribution (Read-Only)
          </button>
        </form>

        {attributionResult !== null && (
          <div className="ledger-card">
            <div className="meta-row" style={{ marginBottom: '8px' }}>
              <span>
                readOnly: <strong className="mono">{String(attributionResult.readOnly)}</strong>
              </span>
              <span>
                canMutateAuthority:{' '}
                <strong className="mono">{String(attributionResult.canMutateAuthority)}</strong>
              </span>
              <span>
                Usage Cost (Separate USD µUSD):{' '}
                <strong className="mono">
                  {formatMicroUsdString(attributionResult.usageEntryCost.confirmedCostMicroUsd)}
                </strong>
              </span>
              <span>
                Slot Utilization:{' '}
                <strong className="mono">
                  {attributionResult.slotUtilization.utilizationBps !== null
                    ? formatBpsPercent(attributionResult.slotUtilization.utilizationBps)
                    : 'N/A'}
                </strong>{' '}
                {attributionResult.slotUtilization.overCapacity && (
                  <span className="pill pill-crimson">OVER CAPACITY</span>
                )}
              </span>
              <span>
                Total Human Minutes:{' '}
                <strong className="mono">{attributionResult.humanMinutes.totalHumanMinutes}</strong>
              </span>
            </div>
            <div className="code-block">
              {JSON.stringify(
                {
                  costAllocation: attributionResult.costAllocation,
                  frozenCohort: attributionResult.frozenCohort,
                  pnlByCurrency: attributionResult.pnlByCurrency,
                },
                null,
                2,
              )}
            </div>
          </div>
        )}
      </section>

      {/* Projects & Products + Safe Exit */}
      <div className="two-col">
        <section className="panel">
          <div className="section-header">
            <h2 className="section-title">Commercial Projects</h2>
            <span className="pill pill-muted">{projects.length} projects</span>
          </div>
          <form
            className="inline-form"
            style={{ borderTop: 'none', paddingTop: 0, marginBottom: '12px' }}
            onSubmit={(e) => void handleProjectSubmit(e)}
          >
            <label className="field">
              <span>Name</span>
              <input
                type="text"
                placeholder="Q1 Launch"
                value={projName}
                onChange={(e) => setProjName(e.target.value)}
              />
            </label>
            <label className="field">
              <span>Goal Ref</span>
              <input
                type="text"
                value={projGoalRef}
                onChange={(e) => setProjGoalRef(e.target.value)}
              />
            </label>
            <label className="field">
              <span>Accept Ref</span>
              <input
                type="text"
                value={projAcceptRef}
                onChange={(e) => setProjAcceptRef(e.target.value)}
              />
            </label>
            <button type="submit" className="btn btn-primary" disabled={busyAction}>
              Create Project
            </button>
          </form>

          {projects.length === 0 ? (
            <div className="empty-state">No projects created yet.</div>
          ) : (
            <div className="scroll-x">
              <table>
                <thead>
                  <tr>
                    <th>Project</th>
                    <th>State</th>
                    <th>Transition</th>
                  </tr>
                </thead>
                <tbody>
                  {projects.map((p) => {
                    const target = projTargetById[p.projectId] ?? 'ACTIVE';
                    return (
                      <tr key={p.projectId}>
                        <td>
                          <strong>{p.name}</strong>
                          <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                            {p.projectId.slice(0, 8)} · v{p.version}
                          </div>
                        </td>
                        <td>
                          <span className="pill pill-sky">{p.state}</span>
                        </td>
                        <td>
                          <div style={{ display: 'flex', gap: '6px' }}>
                            <select
                              aria-label={`Target state for project ${p.name}`}
                              value={target}
                              onChange={(e) =>
                                setProjTargetById((prev) => ({
                                  ...prev,
                                  [p.projectId]: e.target.value as ProjectStatusDto,
                                }))
                              }
                            >
                              {PROJECT_STATUSES_LIST.map((s) => (
                                <option key={s} value={s}>
                                  {s}
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busyAction}
                              onClick={() =>
                                void onTransitionProject(p.projectId, target, p.version)
                              }
                            >
                              Apply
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

        <section className="panel">
          <div className="section-header">
            <h2 className="section-title">Commercial Products &amp; Safe Exit</h2>
            <span className="pill pill-muted">{products.length} products</span>
          </div>
          <form
            className="inline-form"
            style={{ borderTop: 'none', paddingTop: 0, marginBottom: '12px' }}
            onSubmit={(e) => void handleProductSubmit(e)}
          >
            <label className="field">
              <span>Name</span>
              <input
                type="text"
                placeholder="Copilot SaaS"
                value={prodName}
                onChange={(e) => setProdName(e.target.value)}
              />
            </label>
            <label className="field">
              <span>Maintenance Ref</span>
              <input
                type="text"
                value={prodMaintRef}
                onChange={(e) => setProdMaintRef(e.target.value)}
              />
            </label>
            <button type="submit" className="btn btn-primary" disabled={busyAction}>
              Create Product
            </button>
          </form>

          {products.length === 0 ? (
            <div className="empty-state">No products created yet.</div>
          ) : (
            <div className="scroll-x">
              <table>
                <thead>
                  <tr>
                    <th>Product &amp; Version</th>
                    <th>State</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {products.map((prod) => {
                    const target = prodTargetById[prod.productId] ?? 'OPERATING';
                    const relRef = prodRelRefById[prod.productId] ?? 'rel:v1';
                    return (
                      <tr key={prod.productId}>
                        <td>
                          <strong>{prod.name}</strong>
                          <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                            {prod.productId.slice(0, 8)} · v{prod.version} ·{' '}
                            {prod.versions.length} rel
                          </div>
                        </td>
                        <td>
                          <span
                            className={`pill ${
                              prod.state === 'OPERATING'
                                ? 'pill-emerald'
                                : prod.state === 'RETIRED'
                                  ? 'pill-muted'
                                  : 'pill-amber'
                            }`}
                          >
                            {prod.state}
                          </span>
                        </td>
                        <td>
                          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                            <input
                              type="text"
                              style={{ width: '90px' }}
                              value={relRef}
                              onChange={(e) =>
                                setProdRelRefById((prev) => ({
                                  ...prev,
                                  [prod.productId]: e.target.value,
                                }))
                              }
                              aria-label={`Release ref for ${prod.name}`}
                            />
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busyAction}
                              onClick={() =>
                                void onPublishProductVersion(prod.productId, {
                                  releaseDecisionRef: relRef,
                                  verificationRef: `verif:${relRef}`,
                                })
                              }
                            >
                              +Version
                            </button>
                            <select
                              aria-label={`Target state for product ${prod.name}`}
                              value={target}
                              onChange={(e) =>
                                setProdTargetById((prev) => ({
                                  ...prev,
                                  [prod.productId]: e.target.value as ProductStatusDto,
                                }))
                              }
                            >
                              {PRODUCT_STATUSES_LIST.map((s) => (
                                <option key={s} value={s}>
                                  {s}
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              disabled={busyAction}
                              onClick={() =>
                                void onTransitionProduct(prod.productId, target, prod.version)
                              }
                            >
                              Apply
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

      {/* Commitments & Support Cases */}
      <section className="panel">
        <div className="section-header">
          <h2 className="section-title">
            Customer Commitments, Fulfillment SoD &amp; Support Cases
          </h2>
          <span className="pill pill-muted">
            {commitments.length} commitments · {supportCases.length} support cases
          </span>
        </div>

        <form
          className="inline-form"
          style={{ borderTop: 'none', paddingTop: 0, marginBottom: '14px' }}
          onSubmit={(e) => void handleCommitmentSubmit(e)}
        >
          <label className="field field-wide">
            <span>Customer ID (UUID)</span>
            <input
              type="text"
              value={commCustId}
              onChange={(e) => setCommCustId(e.target.value)}
            />
          </label>
          <label className="field field-wide">
            <span>Order ID (UUID)</span>
            <input
              type="text"
              value={commOrderId}
              onChange={(e) => setCommOrderId(e.target.value)}
            />
          </label>
          <label className="field field-wide">
            <span>Product ID (UUID)</span>
            <input
              type="text"
              value={commProdId}
              onChange={(e) => setCommProdId(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Prod Ver</span>
            <input
              type="number"
              min={1}
              value={commProdVer}
              onChange={(e) => setCommProdVer(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Scope Ref</span>
            <input
              type="text"
              value={commScopeRef}
              onChange={(e) => setCommScopeRef(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Scope Parts CSV</span>
            <input
              type="text"
              value={commScopePartsCsv}
              onChange={(e) => setCommScopePartsCsv(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Acceptance Ref</span>
            <input
              type="text"
              value={commAcceptRef}
              onChange={(e) => setCommAcceptRef(e.target.value)}
            />
          </label>
          <label className="field">
            <span>Auth Ref</span>
            <input
              type="text"
              value={commAuthRef}
              onChange={(e) => setCommAuthRef(e.target.value)}
            />
          </label>
          <button type="submit" className="btn btn-primary" disabled={busyAction}>
            Authorize Commitment
          </button>
        </form>

        {commitments.length === 0 ? (
          <div className="empty-state">No customer commitments authorized yet.</div>
        ) : (
          <div className="scroll-x" style={{ marginBottom: '14px' }}>
            <table>
              <thead>
                <tr>
                  <th>Commitment</th>
                  <th>State &amp; Scope Parts</th>
                  <th>Fulfillments &amp; SoD Accept</th>
                  <th>Transition</th>
                </tr>
              </thead>
              <tbody>
                {commitments.map((c) => {
                  const targetState = commTargetById[c.commitmentId] ?? 'FULFILLED';
                  const fulPart = fulPartByComm[c.commitmentId] ?? (c.requiredScopeParts[0] ?? 'part-1');
                  const fulEv = fulEvidenceByComm[c.commitmentId] ?? 'artifact:delivery';
                  return (
                    <tr key={c.commitmentId}>
                      <td>
                        <strong className="mono">{c.scopeRef}</strong>
                        <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                          {c.commitmentId.slice(0, 8)} · v{c.version} · prod v{c.productVersion}
                        </div>
                      </td>
                      <td>
                        <span className="pill pill-sky">{c.state}</span>
                        <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)', marginTop: '4px' }}>
                          parts: {c.requiredScopeParts.join(', ')}
                        </div>
                      </td>
                      <td>
                        <div className="steps-sublist">
                          {c.fulfillments.map((f) => {
                            const acc = c.acceptances.find((a) => a.fulfillmentId === f.fulfillmentId);
                            return (
                              <div key={f.fulfillmentId} className="step-row">
                                <span className="mono">
                                  {f.scopePartRef} ({f.evidenceRef})
                                </span>
                                {acc !== undefined ? (
                                  <span className="pill pill-emerald">{acc.verdict}</span>
                                ) : (
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-emerald"
                                    disabled={busyAction}
                                    onClick={() =>
                                      void onAcceptFulfillment(f.fulfillmentId, {
                                        commitmentId: c.commitmentId,
                                        verdict: 'ACCEPTED',
                                        evidenceRef: 'console:verify-accepted',
                                      })
                                    }
                                  >
                                    Accept (VerifyStep)
                                  </button>
                                )}
                              </div>
                            );
                          })}
                          <div style={{ display: 'flex', gap: '6px', marginTop: '4px' }}>
                            <input
                              type="text"
                              style={{ width: '90px' }}
                              value={fulPart}
                              onChange={(e) =>
                                setFulPartByComm((prev) => ({
                                  ...prev,
                                  [c.commitmentId]: e.target.value,
                                }))
                              }
                            />
                            <input
                              type="text"
                              style={{ width: '120px' }}
                              value={fulEv}
                              onChange={(e) =>
                                setFulEvidenceByComm((prev) => ({
                                  ...prev,
                                  [c.commitmentId]: e.target.value,
                                }))
                              }
                            />
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busyAction}
                              onClick={() =>
                                void onRecordFulfillment(c.commitmentId, {
                                  scopePartRef: fulPart,
                                  evidenceRef: fulEv,
                                })
                              }
                            >
                              +Fulfill
                            </button>
                          </div>
                        </div>
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: '6px' }}>
                          <select
                            aria-label={`Target state for commitment ${c.scopeRef}`}
                            value={targetState}
                            onChange={(e) =>
                              setCommTargetById((prev) => ({
                                ...prev,
                                [c.commitmentId]: e.target.value as CommitmentStatusDto,
                              }))
                            }
                          >
                            {COMMITMENT_STATUSES_LIST.map((s) => (
                              <option key={s} value={s}>
                                {s}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={busyAction}
                            onClick={() =>
                              void onTransitionCommitment(c.commitmentId, {
                                targetState,
                                expectedVersion: c.version,
                              })
                            }
                          >
                            Apply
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

        {supportCases.length > 0 && (
          <div className="scroll-x">
            <table>
              <thead>
                <tr>
                  <th>Support Case</th>
                  <th>State</th>
                  <th>Transition</th>
                </tr>
              </thead>
              <tbody>
                {supportCases.map((sc) => {
                  const target = caseTargetById[sc.caseId] ?? 'CLOSED';
                  return (
                    <tr key={sc.caseId}>
                      <td>
                        <strong>{sc.summary}</strong>
                        <div className="mono" style={{ fontSize: '11px', color: 'var(--muted)' }}>
                          {sc.caseId.slice(0, 8)} · v{sc.version}
                        </div>
                      </td>
                      <td>
                        <span className="pill pill-amber">{sc.state}</span>
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: '6px' }}>
                          <select
                            aria-label={`Target state for support case ${sc.summary}`}
                            value={target}
                            onChange={(e) =>
                              setCaseTargetById((prev) => ({
                                ...prev,
                                [sc.caseId]: e.target.value as SupportCaseStatusDto,
                              }))
                            }
                          >
                            {SUPPORT_CASE_STATUSES_LIST.map((s) => (
                              <option key={s} value={s}>
                                {s}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={busyAction}
                            onClick={() =>
                              void onTransitionSupportCase(sc.caseId, target, sc.version)
                            }
                          >
                            Apply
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
