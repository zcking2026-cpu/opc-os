import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  acceptHandoffApi,
  ackMailboxMessageApi,
  activateManifestApi,
  commitHandoffApi,
  compileManifestApi,
  createOrgNodeApi,
  deprecateManifestApi,
  evaluateManifestApi,
  fetchBlueprints,
  fetchHandoffs,
  fetchMailboxMessages,
  fetchManifests,
  fetchOrgRoutes,
  fetchOrgTree,
  fetchRetirementReadiness,
  fetchServiceContracts,
  installOrgBlueprintApi,
  OpcApiError,
  processMailboxMessageApi,
  proposeBlueprintApi,
  recomputeOrgRouteApi,
  registerServiceContractApi,
  rejectHandoffApi,
  reparentOrgNodeApi,
  retireManifestApi,
  reviewBlueprintApi,
  revokeManifestApi,
  routeOrgRequestApi,
  startManifestTrialApi,
  transitionAgentLifecycleApi,
  type AgentBlueprintDto,
  type AgentManifestDto,
  type AgentRetirementReadinessDto,
  type HandoffRecordDto,
  type MailboxMessageDto,
  type OrgRouteRecordDto,
  type OrgTreeSnapshotDto,
  type ServiceContractDto,
} from '../../api';
import { isUnauthorizedApiError, useAuth } from '../../app/providers/AuthProvider';
import { useWorkspaceData } from '../../app/providers/WorkspaceDataProvider';
import { useRouter } from '../../app/router';
import { HrLifecycleTab } from '../../components/HrLifecycleTab';
import { OrgServicesTab } from '../../components/OrgServicesTab';
import { RoutesHandoffsTab } from '../../components/RoutesHandoffsTab';
import {
  Badge,
  Button,
  ErrorState,
  LoadingState,
  Tabs,
  type TabItem,
} from '../../design-system/components';
import { useOpsRefresh } from '../../layouts/OperationsLayout';
import './ops-shared.css';

type AgentsOrgSubTab = 'org' | 'hr' | 'routes';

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

function normalizeAgentsSubTab(raw: string | undefined): AgentsOrgSubTab {
  if (raw === 'hr') {
    return 'hr';
  }
  if (raw === 'routes') {
    return 'routes';
  }
  return 'org';
}

export function OpsAgentsOrgPage() {
  const { token, authStatus, sessionGen, handleUnauthorized, getLiveSessionGen } = useAuth();
  const { overview, guardState, guardStale, markGuardStale } = useWorkspaceData();
  const { route, navigate } = useRouter();
  const { opsRefreshSeq } = useOpsRefresh();

  const activeSubTab: AgentsOrgSubTab =
    route.space === 'ops' && route.category === 'agents'
      ? normalizeAgentsSubTab(route.subTab)
      : 'org';

  // Scoped lazy state for Agent & Organization category
  const [orgTree, setOrgTree] = useState<OrgTreeSnapshotDto | null>(null);
  const [services, setServices] = useState<readonly ServiceContractDto[]>([]);
  const [orgRoutes, setOrgRoutes] = useState<readonly OrgRouteRecordDto[]>([]);
  const [handoffs, setHandoffs] = useState<readonly HandoffRecordDto[]>([]);
  const [mailbox, setMailbox] = useState<readonly MailboxMessageDto[]>([]);
  const [blueprints, setBlueprints] = useState<readonly AgentBlueprintDto[]>([]);
  const [manifests, setManifests] = useState<readonly AgentManifestDto[]>([]);
  const [retirementReadiness, setRetirementReadiness] =
    useState<AgentRetirementReadinessDto | null>(null);

  const [loading, setLoading] = useState<boolean>(true);
  const [hasLoadedOnce, setHasLoadedOnce] = useState<boolean>(false);
  const [loadErrors, setLoadErrors] = useState<readonly InlineErrorNotice[]>([]);
  const [actionError, setActionError] = useState<InlineErrorNotice | null>(null);
  const [busyAction, setBusyAction] = useState<boolean>(false);

  const tokenRef = useRef<string>(token);
  tokenRef.current = token;

  const loadSeqRef = useRef<number>(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const retirementAbortRef = useRef<AbortController | null>(null);

  const isGuardActive = guardState === 'active' && !guardStale;
  const mutationsBlocked = !isGuardActive;

  // Wipe local category state on session switch or disconnect
  useEffect(() => {
    loadAbortRef.current?.abort();
    loadAbortRef.current = null;
    retirementAbortRef.current?.abort();
    retirementAbortRef.current = null;
    loadSeqRef.current += 1;

    setOrgTree(null);
    setServices([]);
    setOrgRoutes([]);
    setHandoffs([]);
    setMailbox([]);
    setBlueprints([]);
    setManifests([]);
    setRetirementReadiness(null);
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
      const [
        treeRes,
        servicesRes,
        routesRes,
        handoffsRes,
        mailboxRes,
        blueprintsRes,
        manifestsRes,
      ] = await Promise.allSettled([
        fetchOrgTree(reqToken, controller.signal),
        fetchServiceContracts(reqToken, controller.signal),
        fetchOrgRoutes(reqToken, controller.signal),
        fetchHandoffs(reqToken, controller.signal),
        fetchMailboxMessages(reqToken, false, controller.signal),
        fetchBlueprints(reqToken, controller.signal),
        fetchManifests(reqToken, controller.signal),
      ]);

      if (
        controller.signal.aborted ||
        getLiveSessionGen() !== reqGen ||
        loadSeqRef.current !== reqSeq
      ) {
        return;
      }

      const settledAll = [
        treeRes,
        servicesRes,
        routesRes,
        handoffsRes,
        mailboxRes,
        blueprintsRes,
        manifestsRes,
      ];
      for (const item of settledAll) {
        if (item.status === 'rejected' && isUnauthorizedApiError(item.reason)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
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

      if (servicesRes.status === 'fulfilled') {
        setServices(servicesRes.value);
      } else if (!isAbortException(servicesRes.reason)) {
        if (isForbiddenApiError(servicesRes.reason)) {
          setServices([]);
        }
        nextErrors.push(formatApiErrorNotice('Service Contracts', servicesRes.reason));
      }

      if (routesRes.status === 'fulfilled') {
        setOrgRoutes(routesRes.value);
      } else if (!isAbortException(routesRes.reason)) {
        if (isForbiddenApiError(routesRes.reason)) {
          setOrgRoutes([]);
        }
        nextErrors.push(formatApiErrorNotice('Org Routes', routesRes.reason));
      }

      if (handoffsRes.status === 'fulfilled') {
        setHandoffs(handoffsRes.value);
      } else if (!isAbortException(handoffsRes.reason)) {
        if (isForbiddenApiError(handoffsRes.reason)) {
          setHandoffs([]);
        }
        nextErrors.push(formatApiErrorNotice('Handoffs', handoffsRes.reason));
      }

      if (mailboxRes.status === 'fulfilled') {
        setMailbox(mailboxRes.value);
      } else if (!isAbortException(mailboxRes.reason)) {
        if (isForbiddenApiError(mailboxRes.reason)) {
          setMailbox([]);
        }
        nextErrors.push(formatApiErrorNotice('Mailbox', mailboxRes.reason));
      }

      if (blueprintsRes.status === 'fulfilled') {
        setBlueprints(blueprintsRes.value);
      } else if (!isAbortException(blueprintsRes.reason)) {
        if (isForbiddenApiError(blueprintsRes.reason)) {
          setBlueprints([]);
        }
        nextErrors.push(formatApiErrorNotice('HR Blueprints', blueprintsRes.reason));
      }

      if (manifestsRes.status === 'fulfilled') {
        setManifests(manifestsRes.value);
      } else if (!isAbortException(manifestsRes.reason)) {
        if (isForbiddenApiError(manifestsRes.reason)) {
          setManifests([]);
        }
        nextErrors.push(formatApiErrorNotice('HR Manifests', manifestsRes.reason));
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
      retirementAbortRef.current?.abort();
      retirementAbortRef.current = null;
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
              ? 'Company is currently STOPPED. Rearm the company before executing mutating operations.'
              : 'Guard state is currently syncing or unavailable. Wait for sync to complete before mutating.',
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

  const handleInspectRetirement = useCallback(
    async (agentPrincipalId: string, unknownDependencies: number): Promise<void> => {
      const reqToken = tokenRef.current;
      const reqGen = getLiveSessionGen();
      if (reqToken.length === 0) {
        return;
      }

      retirementAbortRef.current?.abort();
      const controller = new AbortController();
      retirementAbortRef.current = controller;

      setBusyAction(true);
      setActionError(null);

      try {
        const res = await fetchRetirementReadiness(
          reqToken,
          agentPrincipalId,
          unknownDependencies,
          controller.signal,
        );
        if (controller.signal.aborted || getLiveSessionGen() !== reqGen) {
          return;
        }
        setRetirementReadiness(res);
      } catch (err: unknown) {
        if (
          controller.signal.aborted ||
          getLiveSessionGen() !== reqGen ||
          isAbortException(err)
        ) {
          return;
        }
        if (isUnauthorizedApiError(err)) {
          handleUnauthorized(undefined, reqGen);
          return;
        }
        if (isForbiddenApiError(err)) {
          setRetirementReadiness(null);
        }
        setActionError(formatApiErrorNotice('Retirement Check', err));
      } finally {
        if (retirementAbortRef.current === controller) {
          retirementAbortRef.current = null;
        }
        if (getLiveSessionGen() === reqGen) {
          setBusyAction(false);
        }
      }
    },
    [getLiveSessionGen, handleUnauthorized],
  );

  const knownAgentIds = useMemo(() => {
    const ids = new Set<string>();
    for (const env of overview?.budgets.envelopes ?? []) {
      if (env.ownerPrincipalId !== null) {
        ids.add(env.ownerPrincipalId);
      }
    }
    for (const task of overview?.tasks ?? []) {
      for (const step of task.steps) {
        if (step.assignedPrincipalId !== null) {
          ids.add(step.assignedPrincipalId);
        }
      }
    }
    return [...ids];
  }, [overview]);

  const tabItems = useMemo<readonly TabItem[]>(
    () => [
      {
        id: 'org',
        label: 'Organization & Services',
        count: orgTree?.nodes.length ?? 0,
      },
      {
        id: 'hr',
        label: 'HR & Lifecycle',
        count: blueprints.length + manifests.length,
      },
      {
        id: 'routes',
        label: 'Routes & Handoffs',
        count: orgRoutes.length + handoffs.length + mailbox.length,
      },
    ],
    [blueprints.length, handoffs.length, mailbox.length, manifests.length, orgRoutes.length, orgTree?.nodes.length],
  );

  const handleTabChange = (nextId: string) => {
    const normalized = normalizeAgentsSubTab(nextId);
    navigate({
      space: 'ops',
      category: 'agents',
      subTab: normalized,
    });
  };

  return (
    <div className="ops-page">
      <div className="ops-page-header">
        <div className="ops-page-heading">
          <div className="ops-page-title-row">
            <h2 className="ops-page-title">Agent &amp; Organization</h2>
            <Badge tone="info" size="sm">
              {orgTree?.nodes.length ?? 0} Orgs · {services.length} Services
            </Badge>
          </div>
          <p className="ops-page-subtitle">
            Manage organizational hierarchy, service contracts, agent blueprints &amp; lifecycle
            gates, and inter-organization routes &amp; handoffs.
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

      <div className="ops-page-tabs">
        <Tabs
          items={tabItems}
          activeId={activeSubTab}
          onChange={handleTabChange}
          ariaLabel="Agent and Organization sub-views"
          variant="underline"
        />
      </div>

      <div className="ops-page-banners">
        {mutationsBlocked ? (
          <div className="ops-guard-notice" role="status">
            {guardState === 'stopped'
              ? 'Company is STOPPED: mutating organization, HR, and routing controls are disabled. Read-only inspection and retirement checks remain available.'
              : 'Company guard state is syncing or unavailable: mutating actions are temporarily disabled until fresh epochs load.'}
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
        <LoadingState label="Loading organization, HR, and routing projections..." rows={4} />
      ) : (
        <div className="ops-section-stack">
          {activeSubTab === 'org' ? (
            <OrgServicesTab
              orgTree={orgTree}
              services={services}
              busyAction={busyAction}
              guardBlocked={!isGuardActive}
              onValidationError={reportValidationError}
              onInstallBlueprint={async () =>
                await runMutation('Install Org Blueprint', async (reqToken) => {
                  await installOrgBlueprintApi(reqToken);
                })
              }
              onCreateOrgNode={async (input) =>
                await runMutation('Create Org Node', async (reqToken) => {
                  await createOrgNodeApi(reqToken, input);
                })
              }
              onReparentOrgNode={async (targetOrgId, newParentOrgId, expectedVersion) =>
                await runMutation('Reparent Org Node', async (reqToken) => {
                  await reparentOrgNodeApi(reqToken, targetOrgId, newParentOrgId, expectedVersion);
                })
              }
              onRegisterService={async (input) =>
                await runMutation('Register Service Contract', async (reqToken) => {
                  await registerServiceContractApi(reqToken, input);
                })
              }
            />
          ) : null}

          {activeSubTab === 'hr' ? (
            <HrLifecycleTab
              orgTree={orgTree}
              blueprints={blueprints}
              manifests={manifests}
              knownAgentIds={knownAgentIds}
              retirementReadiness={retirementReadiness}
              busyAction={busyAction}
              guardBlocked={!isGuardActive}
              onValidationError={reportValidationError}
              onProposeBlueprint={async (input) =>
                await runMutation('Propose Blueprint', async (reqToken) => {
                  await proposeBlueprintApi(reqToken, input);
                })
              }
              onReviewBlueprint={async (id, decision, expectedStateVersion) =>
                await runMutation('Review Blueprint', async (reqToken) => {
                  await reviewBlueprintApi(reqToken, id, decision, expectedStateVersion);
                })
              }
              onCompileManifest={async (bpId) =>
                await runMutation('Compile Manifest', async (reqToken) => {
                  await compileManifestApi(reqToken, bpId);
                })
              }
              onEvaluateManifest={async (id, decision, expectedStateVersion, rubricRef) =>
                await runMutation('Evaluate Manifest', async (reqToken) => {
                  await evaluateManifestApi(
                    reqToken,
                    id,
                    decision,
                    expectedStateVersion,
                    rubricRef,
                  );
                })
              }
              onStartTrial={async (id, agentName) =>
                await runMutation('Start Manifest Trial', async (reqToken) => {
                  await startManifestTrialApi(reqToken, id, agentName);
                })
              }
              onActivateManifest={async (id, expectedStateVersion) =>
                await runMutation('Activate Manifest', async (reqToken) => {
                  await activateManifestApi(reqToken, id, expectedStateVersion);
                })
              }
              onDeprecateManifest={async (id, expectedStateVersion) =>
                await runMutation('Deprecate Manifest', async (reqToken) => {
                  await deprecateManifestApi(reqToken, id, expectedStateVersion);
                })
              }
              onRetireManifest={async (id, expectedStateVersion) =>
                await runMutation('Retire Manifest', async (reqToken) => {
                  await retireManifestApi(reqToken, id, expectedStateVersion);
                })
              }
              onRevokeManifest={async (id, expectedStateVersion) =>
                await runMutation('Revoke Manifest', async (reqToken) => {
                  await revokeManifestApi(
                    reqToken,
                    id,
                    expectedStateVersion,
                    'Revoked via Founder Console v1.3',
                  );
                })
              }
              onInspectRetirement={handleInspectRetirement}
              onTransitionAgentLifecycle={async (
                agentPrincipalId,
                targetLifecycle,
                unknownDependencies,
              ) =>
                await runMutation('Transition Agent Lifecycle', async (reqToken) => {
                  const reqGen = getLiveSessionGen();
                  await transitionAgentLifecycleApi(
                    reqToken,
                    agentPrincipalId,
                    targetLifecycle,
                    unknownDependencies,
                    'Lifecycle action via Founder Console v1.3',
                  );
                  if (getLiveSessionGen() === reqGen) {
                    retirementAbortRef.current?.abort();
                    const controller = new AbortController();
                    retirementAbortRef.current = controller;
                    try {
                      const updated = await fetchRetirementReadiness(
                        reqToken,
                        agentPrincipalId,
                        unknownDependencies,
                        controller.signal,
                      );
                      if (!controller.signal.aborted && getLiveSessionGen() === reqGen) {
                        setRetirementReadiness(updated);
                      }
                    } catch (err: unknown) {
                      if (!isAbortException(err)) {
                        throw err;
                      }
                    } finally {
                      if (retirementAbortRef.current === controller) {
                        retirementAbortRef.current = null;
                      }
                    }
                  }
                })
              }
            />
          ) : null}

          {activeSubTab === 'routes' ? (
            <RoutesHandoffsTab
              orgTree={orgTree}
              services={services}
              tasks={overview?.tasks ?? []}
              routes={orgRoutes}
              handoffs={handoffs}
              mailbox={mailbox}
              busyAction={busyAction}
              guardBlocked={!isGuardActive}
              onRouteRequest={async (input) =>
                await runMutation('Route Org Request', async (reqToken) => {
                  await routeOrgRequestApi(reqToken, input);
                })
              }
              onRecomputeRoute={async (id) =>
                await runMutation('Recompute Route', async (reqToken) => {
                  await recomputeOrgRouteApi(reqToken, id);
                })
              }
              onAckMailbox={async (receiptId, expectedVersion) =>
                await runMutation('Acknowledge Mailbox', async (reqToken) => {
                  await ackMailboxMessageApi(reqToken, receiptId, expectedVersion);
                })
              }
              onProcessMailbox={async (receiptId, decision, resultRef, expectedVersion) =>
                await runMutation('Process Mailbox', async (reqToken) => {
                  await processMailboxMessageApi(
                    reqToken,
                    receiptId,
                    decision,
                    resultRef,
                    expectedVersion,
                  );
                })
              }
              onAcceptHandoff={async (id, acceptanceRef) =>
                await runMutation('Accept Handoff', async (reqToken) => {
                  await acceptHandoffApi(reqToken, id, acceptanceRef);
                })
              }
              onCommitHandoff={async (id) =>
                await runMutation('Commit Handoff', async (reqToken) => {
                  await commitHandoffApi(reqToken, id);
                })
              }
              onRejectHandoff={async (id, reason) =>
                await runMutation('Reject Handoff', async (reqToken) => {
                  await rejectHandoffApi(reqToken, id, reason);
                })
              }
            />
          ) : null}
        </div>
      )}
    </div>
  );
}
