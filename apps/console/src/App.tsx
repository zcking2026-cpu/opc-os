import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import {
  OpcApiError,
  acceptFulfillmentApi,
  acceptHandoffApi,
  ackMailboxMessageApi,
  activateManifestApi,
  approvePendingAction,
  authorizeCommitmentApi,
  bindInitiativeTaskApi,
  commitHandoffApi,
  compileManifestApi,
  connectExternalMcpServerApi,
  createBackupSnapshotApi,
  createOrgNodeApi,
  createProductApi,
  createProjectApi,
  createTaskApi,
  decideChangeProposalApi,
  deprecateManifestApi,
  disconnectExternalMcpServerApi,
  enqueueAttentionItemApi,
  evaluateArtifactGcPlanApi,
  evaluateManifestApi,
  evaluatePerformanceAttributionApi,
  executeDrDrillApi,
  fetchAttentionInbox,
  fetchBackupSnapshots,
  fetchBlueprints,
  fetchCapabilities,
  fetchChangeProposals,
  fetchCommercialFacts,
  fetchCommitments,
  fetchExperimentReport,
  fetchExperiments,
  fetchExternalMcpServers,
  fetchHandoffs,
  fetchMailboxMessages,
  fetchManifests,
  fetchMemories,
  fetchMemoryConflicts,
  fetchModelCatalog,
  fetchOrgRoutes,
  fetchOrgTree,
  fetchOverview,
  fetchPendingApprovals,
  fetchProactiveMissions,
  fetchProducts,
  fetchProjects,
  fetchRecentEvents,
  fetchRecoveryDrills,
  fetchRetirementReadiness,
  fetchRevenueSummary,
  fetchServiceContracts,
  fetchSessionIdentity,
  fetchSupportCases,
  fetchTaskDeliverablesOps,
  formatMicroUsdString,
  formatUserFacingError,
  getExperimentApi,
  installOrgBlueprintApi,
  markAttentionItemStateApi,
  observeOrderRefApi,
  openBrowserMcpLoginApi,
  openSupportCaseApi,
  processMailboxMessageApi,
  promoteMemoryApi,
  proposeBlueprintApi,
  proposeChangeApi,
  proposeEstimatedRevenueApi,
  proposeMemoryApi,
  publishCapabilityApi,
  publishInitiativePolicyApi,
  publishProductVersionApi,
  quarantineCapabilityApi,
  queryHybridRagApi,
  rearmCompanyApi,
  reconcileCommercialFactApi,
  recomputeOrgRouteApi,
  recordCommercialFactApi,
  recordFulfillmentApi,
  registerCustomerRefApi,
  registerServiceContractApi,
  rejectHandoffApi,
  reparentOrgNodeApi,
  resolveMemoryConflictApi,
  retireManifestApi,
  reviewBlueprintApi,
  revokeManifestApi,
  revokeMemoryOrSourceApi,
  routeOrgRequestApi,
  runOfflineReplayDebugApi,
  scanProactiveUtcSlotApi,
  startManifestTrialApi,
  stopCompanyApi,
  toggleInitiativeHeadApi,
  transitionAgentLifecycleApi,
  transitionCommitmentApi,
  transitionProductApi,
  transitionProjectApi,
  transitionSupportCaseApi,
  transitionTaskApi,
  updateAttentionSilencePolicyApi,
  updateQuotaPolicy,
  verifyMemoryApi,
  captureSloSnapshotApi,
  evaluateAssetRetirementApi,
  executeAssetRetirementApi,
  executeContinuityDrillApi,
  fetchAssetInventoryHealth,
  fetchAssetRetirements,
  fetchCalibrationSnapshots,
  fetchCognitiveStrategies,
  fetchComputeLeases,
  fetchComputeNodes,
  fetchComputePools,
  fetchContinuityDrills,
  fetchContinuityPlans,
  fetchDegradationState,
  fetchDiagnosisFindings,
  fetchDistillationCheckpoints,
  fetchDistillationJobs,
  fetchOperationWindows,
  fetchReleaseDecisions,
  fetchRetrospectives,
  fetchRollbackLogs,
  fetchSloSnapshots,
  fetchSpeculativeRuns,
  fetchSystemChangeProposals,
  fetchTechDebtItems,
  fetchTrainingDatasets,
  fetchWeightPolicies,
  fetchBuildAttestations,
  fetchCanaryRollouts,
  fetchCanaryTelemetry,
  freezeOrRollbackWeightPolicyApi,
  markComputeLeaseUnknownApi,
  recordRetrospectiveApi,
  registerContinuityPlanApi,
  registerOperationWindowApi,
  registerTechDebtItemApi,
  releaseComputeLeaseApi,
  revokeTrainingSourceApi,
  runSelfDiagnosisScanApi,
  executeManualSystemRollbackApi,
  transitionDegradationTierApi,
  transitionOperationWindowApi,
  transitionTechDebtItemApi,
  verifyStepApi,
  type AgentBlueprintDto,
  type AgentManifestDto,
  type AgentRetirementReadinessDto,
  type ArtifactGcPlanResultDto,
  type AssetInventoryHealthDto,
  type AssetRetirementReadinessDto,
  type AssetRetirementRecordDto,
  type AttentionInboxDto,
  type BackupSnapshotDto,
  type BuildAttestationDto,
  type CalibrationSnapshotDto,
  type CanaryRolloutStateDto,
  type CanaryTelemetryObservationDto,
  type CapabilityListEntryDto,
  type ChangeProposalDto,
  type CognitiveStrategyDto,
  type CommercialFactListEntryDto,
  type ComputeLeaseDto,
  type ComputeNodeDto,
  type ComputePoolDto,
  type ContinuityDrillRecordDto,
  type ContinuityPlanDto,
  type CurrentDegradationStateDto,
  type CustomerCommitmentListEntryDto,
  type DistillationCheckpointDto,
  type DistillationJobDto,
  type ExperimentListEntryDto,
  type ExperimentReportDto,
  type ExternalMcpServerDto,
  type GetExperimentResponseDto,
  type HandoffRecordDto,
  type InitiativeMissionListEntryDto,
  type MailboxMessageDto,
  type MemoryConflictDto,
  type MemoryListEntryDto,
  type ModelCatalogDto,
  type OfflineReplayDebugResultDto,
  type OperationWindowDto,
  type OperationalRetrospectiveDto,
  type OrgRouteRecordDto,
  type OrgTreeSnapshotDto,
  type OutboxEventDto,
  type OverviewDto,
  type PendingApprovalDto,
  type PerformanceAttributionViewDto,
  type ProductListEntryDto,
  type ProjectDto,
  type QueryHybridRagResponseDto,
  type RecoveryDrillDto,
  type RevenueFiveStateSummaryDto,
  type RevokeMemoryResponseDto,
  type RevokeTrainingSourceResultDto,
  type RollbackExecutionLogDto,
  type RoutingWeightPolicyDto,
  type RunSelfDiagnosisScanResultDto,
  type ScanProactiveUtcSlotResultDto,
  type SelfDiagnosisFindingDto,
  type ServiceContractDto,
  type SessionIdentityDto,
  type SloSnapshotDto,
  type SpeculativeExecutionRunDto,
  type SupportCaseDto,
  type SystemChangeProposalDto,
  type SystemReleaseDecisionDto,
  type TaskDeliverablesOpsDto,
  type TechDebtItemDto,
  type TrainingDatasetDto,
} from './api';
import { BusinessRevenueTab } from './components/BusinessRevenueTab';
import { CapabilitiesTab } from './components/CapabilitiesTab';
import { EvolutionLabTab } from './components/EvolutionLabTab';
import { FounderWorkspace } from './components/FounderWorkspace';
import { HrLifecycleTab } from './components/HrLifecycleTab';
import { MarkdownView } from './components/MarkdownView';
import { MaturityContinuityTab } from './components/MaturityContinuityTab';
import { MemoryRagTab } from './components/MemoryRagTab';
import { OrgServicesTab } from './components/OrgServicesTab';
import { ProactiveAttentionTab } from './components/ProactiveAttentionTab';
import { ReplayDrTab } from './components/ReplayDrTab';
import { ResourceOptimizationTab } from './components/ResourceOptimizationTab';
import { RoutesHandoffsTab } from './components/RoutesHandoffsTab';
import { SelfRdTab } from './components/SelfRdTab';

const TOKEN_STORAGE_KEY = 'opc_founder_token';
const VIEW_MODE_STORAGE_KEY = 'opc_console_view_mode';

type ConsoleViewMode = 'user' | 'ops';
type ConnectionStatus = 'disconnected' | 'loading' | 'connected' | 'unauthorized' | 'error';

function loadInitialViewMode(): ConsoleViewMode {
  try {
    const stored = window.sessionStorage.getItem(VIEW_MODE_STORAGE_KEY);
    return stored === 'ops' ? 'ops' : 'user';
  } catch {
    return 'user';
  }
}

function getUserConnectionStatusLabel(status: ConnectionStatus): string {
  switch (status) {
    case 'connected':
      return '已连接';
    case 'loading':
      return '连接中';
    case 'unauthorized':
      return '凭据失效';
    case 'error':
      return '连接异常';
    case 'disconnected':
    default:
      return '未连接';
  }
}
type ConsoleTabId =
  | 'overview'
  | 'org'
  | 'routes'
  | 'hr'
  | 'memory'
  | 'capabilities'
  | 'evolution'
  | 'business'
  | 'proactive'
  | 'reliability'
  | 'maturity'
  | 'optimize'
  | 'self-rd';

const CONSOLE_TABS: readonly { readonly id: ConsoleTabId; readonly label: string }[] = [
  { id: 'overview', label: 'Control Overview' },
  { id: 'org', label: 'Organization & Services' },
  { id: 'routes', label: 'Routes & Handoffs' },
  { id: 'hr', label: 'HR & Lifecycle' },
  { id: 'memory', label: 'Memory & RAG' },
  { id: 'capabilities', label: 'Capabilities & Skills' },
  { id: 'evolution', label: 'Evolution & A/B/C Lab' },
  { id: 'business', label: 'Business & Revenue' },
  { id: 'proactive', label: 'Proactive & Attention' },
  { id: 'reliability', label: 'Replay & DR Reliability' },
  { id: 'maturity', label: 'Maturity & Continuity' },
  { id: 'optimize', label: 'Resource Optimization' },
  { id: 'self-rd', label: 'Self-R&D & Canary' },
];

type OpsT0ToolName = 'text.dedupe_lines' | 'text.analyze_sources';

const OPS_T0_TOOL_DEFAULT_ARGS: Readonly<Record<OpsT0ToolName, string>> = {
  'text.dedupe_lines': JSON.stringify({ text: 'line1\nline1\nline2' }, null, 2),
  'text.analyze_sources': JSON.stringify(
    {
      sources: [
        {
          id: 'src-1',
          title: 'Source A',
          text: 'Pricing: $99/mo\nSLA: 99.9%',
        },
        {
          id: 'src-2',
          title: 'Source B',
          text: 'Pricing: $129/mo\nSLA: 99.95%',
        },
      ],
      dimensions: ['Pricing', 'SLA'],
    },
    null,
    2,
  ),
};

const OPS_ANALYZE_SOURCES_MAX_SOURCES = 20;
const OPS_ANALYZE_SOURCES_MAX_DIMENSIONS = 12;
const OPS_ANALYZE_SOURCES_MIN_EXCERPT_CHARS = 40;
const OPS_ANALYZE_SOURCES_MAX_EXCERPT_CHARS = 600;
const OPS_ANALYZE_SOURCES_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'sources',
  'dimensions',
  'maxExcerptChars',
]);
const OPS_ANALYZE_SOURCE_ENTRY_KEYS: ReadonlySet<string> = new Set(['id', 'title', 'text']);

function validateOpsT0ToolArgs(
  capabilityRef: string,
  args: Record<string, unknown>,
): string | null {
  switch (capabilityRef) {
    case 'text.analyze_sources': {
      if (
        Object.prototype.hasOwnProperty.call(args, 'attachmentIds') &&
        args['attachmentIds'] !== undefined
      ) {
        return '运维快捷创建不会绑定已上传附件，text.analyze_sources 不支持在此填写 "attachmentIds"；请直接提供内联 "sources" 数组，或前往「用户工作台」上传材料后再派发。';
      }
      for (const key of Object.keys(args)) {
        if (!OPS_ANALYZE_SOURCES_ALLOWED_KEYS.has(key) && args[key] !== undefined) {
          return `text.analyze_sources 包含不支持的参数字段 "${key}"（仅允许 sources、dimensions、maxExcerptChars）。`;
        }
      }

      const rawSources = args['sources'];
      if (
        !Array.isArray(rawSources) ||
        rawSources.length < 1 ||
        rawSources.length > OPS_ANALYZE_SOURCES_MAX_SOURCES
      ) {
        return `text.analyze_sources 在运维快捷创建中必须提供内联非空 "sources" 数组（1–${OPS_ANALYZE_SOURCES_MAX_SOURCES} 条，每条包含非空 id、title 和 text）。`;
      }
      for (let i = 0; i < rawSources.length; i += 1) {
        const item = rawSources[i];
        if (typeof item !== 'object' || item === null || Array.isArray(item)) {
          return `text.analyze_sources "sources[${i}]" 必须是包含非空 id、title 和 text 的对象。`;
        }
        const rec = item as Record<string, unknown>;
        for (const key of Object.keys(rec)) {
          if (!OPS_ANALYZE_SOURCE_ENTRY_KEYS.has(key) && rec[key] !== undefined) {
            return `text.analyze_sources "sources[${i}]" 包含不支持的字段 "${key}"（仅允许 id、title、text）。`;
          }
        }
        if (
          typeof rec['id'] !== 'string' ||
          rec['id'].trim().length === 0 ||
          typeof rec['title'] !== 'string' ||
          rec['title'].trim().length === 0 ||
          typeof rec['text'] !== 'string' ||
          rec['text'].trim().length === 0
        ) {
          return `text.analyze_sources "sources[${i}]" 需要非空字符串字段：id、title 和 text。`;
        }
      }

      const rawDims = args['dimensions'];
      if (
        !Array.isArray(rawDims) ||
        rawDims.length < 1 ||
        rawDims.length > OPS_ANALYZE_SOURCES_MAX_DIMENSIONS ||
        !rawDims.every((d) => typeof d === 'string' && d.trim().length > 0)
      ) {
        return `text.analyze_sources 需要非空字符串数组 "dimensions"（1–${OPS_ANALYZE_SOURCES_MAX_DIMENSIONS} 项，每项均不可为空）。`;
      }

      if (args['maxExcerptChars'] !== undefined) {
        const maxExcerptChars = args['maxExcerptChars'];
        if (
          typeof maxExcerptChars !== 'number' ||
          !Number.isInteger(maxExcerptChars) ||
          maxExcerptChars < OPS_ANALYZE_SOURCES_MIN_EXCERPT_CHARS ||
          maxExcerptChars > OPS_ANALYZE_SOURCES_MAX_EXCERPT_CHARS
        ) {
          return `text.analyze_sources "maxExcerptChars" 必须为 ${OPS_ANALYZE_SOURCES_MIN_EXCERPT_CHARS}–${OPS_ANALYZE_SOURCES_MAX_EXCERPT_CHARS} 之间的整数。`;
        }
      }
      return null;
    }
    case 'text.dedupe_lines':
    case 'text.word_count': {
      for (const key of Object.keys(args)) {
        if (key !== 'text' && args[key] !== undefined) {
          return `${capabilityRef} 包含不支持的参数字段 "${key}"（仅允许 text）。`;
        }
      }
      if (typeof args['text'] !== 'string' || args['text'].trim().length === 0) {
        return `${capabilityRef} requires a non-empty string "text" argument.`;
      }
      return null;
    }
    case 'math.sum': {
      for (const key of Object.keys(args)) {
        if (key !== 'numbers' && args[key] !== undefined) {
          return `math.sum 包含不支持的参数字段 "${key}"（仅允许 numbers）。`;
        }
      }
      const rawNumbers = args['numbers'];
      if (
        !Array.isArray(rawNumbers) ||
        rawNumbers.length === 0 ||
        !rawNumbers.every((n) => typeof n === 'number' && Number.isFinite(n))
      ) {
        return 'math.sum requires a non-empty numeric array "numbers".';
      }
      return null;
    }
    case 'json.pretty': {
      for (const key of Object.keys(args)) {
        if (key !== 'value' && args[key] !== undefined) {
          return `json.pretty 包含不支持的参数字段 "${key}"（仅允许 value）。`;
        }
      }
      if (!Object.prototype.hasOwnProperty.call(args, 'value') || args['value'] === undefined) {
        return 'json.pretty requires a "value" argument.';
      }
      return null;
    }
    default:
      return null;
  }
}

function isAbortException(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError';
}

function parseQuotaInput(raw: string): number | null {
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return null;
  }
  return parsed;
}

export function App() {
  const [tokenInput, setTokenInput] = useState<string>(
    () => window.sessionStorage.getItem(TOKEN_STORAGE_KEY) ?? '',
  );
  const [activeToken, setActiveToken] = useState<string>(
    () => window.sessionStorage.getItem(TOKEN_STORAGE_KEY) ?? '',
  );
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>(() =>
    window.sessionStorage.getItem(TOKEN_STORAGE_KEY) ? 'loading' : 'disconnected',
  );
  const [viewMode, setViewMode] = useState<ConsoleViewMode>(loadInitialViewMode);
  const [sessionIdentity, setSessionIdentity] = useState<SessionIdentityDto | null>(null);
  const [activeTab, setActiveTab] = useState<ConsoleTabId>('overview');
  const [autoRefresh, setAutoRefresh] = useState<boolean>(true);
  const [overview, setOverview] = useState<OverviewDto | null>(null);
  const [overviewRefreshSeq, setOverviewRefreshSeq] = useState<number>(0);
  const [modelCatalog, setModelCatalog] = useState<ModelCatalogDto | null>(null);
  const [approvals, setApprovals] = useState<readonly PendingApprovalDto[]>([]);
  const [events, setEvents] = useState<readonly OutboxEventDto[]>([]);

  // AI Ops View expandable deliverable/cost telemetry state
  const [expandedOpsTaskId, setExpandedOpsTaskId] = useState<string | null>(null);
  const [opsDeliverablesByTask, setOpsDeliverablesByTask] = useState<
    Readonly<Record<string, TaskDeliverablesOpsDto>>
  >({});
  const [opsDeliverablesLoadingId, setOpsDeliverablesLoadingId] = useState<string | null>(null);
  const [opsDeliverablesErrorByTask, setOpsDeliverablesErrorByTask] = useState<
    Readonly<Record<string, string>>
  >({});

  // Phase 2 M2 state projections
  const [orgTree, setOrgTree] = useState<OrgTreeSnapshotDto | null>(null);
  const [services, setServices] = useState<readonly ServiceContractDto[]>([]);
  const [orgRoutes, setOrgRoutes] = useState<readonly OrgRouteRecordDto[]>([]);
  const [mailbox, setMailbox] = useState<readonly MailboxMessageDto[]>([]);
  const [handoffs, setHandoffs] = useState<readonly HandoffRecordDto[]>([]);
  const [blueprints, setBlueprints] = useState<readonly AgentBlueprintDto[]>([]);
  const [manifests, setManifests] = useState<readonly AgentManifestDto[]>([]);
  const [retirementReadiness, setRetirementReadiness] =
    useState<AgentRetirementReadinessDto | null>(null);

  // Phase 3 M3 state projections
  const [memories, setMemories] = useState<readonly MemoryListEntryDto[]>([]);
  const [memoryConflicts, setMemoryConflicts] = useState<readonly MemoryConflictDto[]>([]);
  const [ragResult, setRagResult] = useState<QueryHybridRagResponseDto | null>(null);
  const [lastRevocation, setLastRevocation] = useState<RevokeMemoryResponseDto | null>(null);
  const [capabilities, setCapabilities] = useState<readonly CapabilityListEntryDto[]>([]);
  const [mcpServers, setMcpServers] = useState<readonly ExternalMcpServerDto[]>([]);
  const [browserProfilesBaseDir, setBrowserProfilesBaseDir] = useState<string>('');
  const [changeProposals, setChangeProposals] = useState<readonly ChangeProposalDto[]>([]);
  const [experiments, setExperiments] = useState<readonly ExperimentListEntryDto[]>([]);
  const [selectedExperimentId, setSelectedExperimentId] = useState<string>('');
  const [experimentDetail, setExperimentDetail] = useState<GetExperimentResponseDto | null>(null);
  const [experimentReport, setExperimentReport] = useState<ExperimentReportDto | null>(null);

  // Phase 4 M4 state projections
  const [projects, setProjects] = useState<readonly ProjectDto[]>([]);
  const [products, setProducts] = useState<readonly ProductListEntryDto[]>([]);
  const [commitments, setCommitments] = useState<readonly CustomerCommitmentListEntryDto[]>([]);
  const [supportCases, setSupportCases] = useState<readonly SupportCaseDto[]>([]);
  const [revenueSummary, setRevenueSummary] = useState<RevenueFiveStateSummaryDto | null>(null);
  const [commercialFacts, setCommercialFacts] = useState<readonly CommercialFactListEntryDto[]>([]);
  const [attributionResult, setAttributionResult] =
    useState<PerformanceAttributionViewDto | null>(null);
  const [proactiveMissions, setProactiveMissions] = useState<
    readonly InitiativeMissionListEntryDto[]
  >([]);
  const [lastScanResult, setLastScanResult] = useState<ScanProactiveUtcSlotResultDto | null>(null);
  const [attentionInbox, setAttentionInbox] = useState<AttentionInboxDto | null>(null);
  const [replayResult, setReplayResult] = useState<OfflineReplayDebugResultDto | null>(null);
  const [backupSnapshots, setBackupSnapshots] = useState<readonly BackupSnapshotDto[]>([]);
  const [recoveryDrills, setRecoveryDrills] = useState<readonly RecoveryDrillDto[]>([]);
  const [gcPlanResult, setGcPlanResult] = useState<ArtifactGcPlanResultDto | null>(null);

  // Phase 5 M5 state projections
  const [operationWindows, setOperationWindows] = useState<readonly OperationWindowDto[]>([]);
  const [sloSnapshots, setSloSnapshots] = useState<readonly SloSnapshotDto[]>([]);
  const [retrospectives, setRetrospectives] = useState<readonly OperationalRetrospectiveDto[]>([]);
  const [techDebtItems, setTechDebtItems] = useState<readonly TechDebtItemDto[]>([]);
  const [assetInventoryHealth, setAssetInventoryHealth] = useState<AssetInventoryHealthDto | null>(
    null,
  );
  const [retirementEvaluation, setRetirementEvaluation] =
    useState<AssetRetirementReadinessDto | null>(null);
  const [assetRetirements, setAssetRetirements] = useState<readonly AssetRetirementRecordDto[]>(
    [],
  );
  const [continuityPlans, setContinuityPlans] = useState<readonly ContinuityPlanDto[]>([]);
  const [continuityDrills, setContinuityDrills] = useState<readonly ContinuityDrillRecordDto[]>(
    [],
  );
  const [degradationState, setDegradationState] = useState<CurrentDegradationStateDto | null>(null);

  // Phase 6 M6 state projections
  const [weightPolicies, setWeightPolicies] = useState<readonly RoutingWeightPolicyDto[]>([]);
  const [calibrationSnapshots, setCalibrationSnapshots] = useState<
    readonly CalibrationSnapshotDto[]
  >([]);
  const [cognitiveStrategies, setCognitiveStrategies] = useState<
    readonly CognitiveStrategyDto[]
  >([]);
  const [speculativeRuns, setSpeculativeRuns] = useState<readonly SpeculativeExecutionRunDto[]>([]);
  const [computePools, setComputePools] = useState<readonly ComputePoolDto[]>([]);
  const [computeNodes, setComputeNodes] = useState<readonly ComputeNodeDto[]>([]);
  const [computeLeases, setComputeLeases] = useState<readonly ComputeLeaseDto[]>([]);
  const [trainingDatasets, setTrainingDatasets] = useState<readonly TrainingDatasetDto[]>([]);
  const [distillationJobs, setDistillationJobs] = useState<readonly DistillationJobDto[]>([]);
  const [distillationCheckpoints, setDistillationCheckpoints] = useState<
    readonly DistillationCheckpointDto[]
  >([]);
  const [lastDistillRevocation, setLastDistillRevocation] =
    useState<RevokeTrainingSourceResultDto | null>(null);

  // Phase 7 M7 state projections
  const [diagnosisFindings, setDiagnosisFindings] = useState<
    readonly SelfDiagnosisFindingDto[]
  >([]);
  const [lastDiagnosisScan, setLastDiagnosisScan] =
    useState<RunSelfDiagnosisScanResultDto | null>(null);
  const [systemProposals, setSystemProposals] = useState<readonly SystemChangeProposalDto[]>([]);
  const [buildAttestations, setBuildAttestations] = useState<readonly BuildAttestationDto[]>([]);
  const [releaseDecisions, setReleaseDecisions] = useState<readonly SystemReleaseDecisionDto[]>(
    [],
  );
  const [canaryRollouts, setCanaryRollouts] = useState<readonly CanaryRolloutStateDto[]>([]);
  const [canaryTelemetry, setCanaryTelemetry] = useState<
    readonly CanaryTelemetryObservationDto[]
  >([]);
  const [rollbackLogs, setRollbackLogs] = useState<readonly RollbackExecutionLogDto[]>([]);

  const [errorBanner, setErrorBanner] = useState<{
    code: string;
    message: string;
    userMessage: string;
    details?: unknown;
  } | null>(null);
  const [busyAction, setBusyAction] = useState<boolean>(false);

  // Connection generation guard incremented on every Connect, Disconnect, Token change, and 401 (F-014)
  const connectionGenRef = useRef<number>(0);
  const [connectionGen, setConnectionGen] = useState<number>(0);

  // Emergency Stop / Rearm modal state
  const [controlModal, setControlModal] = useState<'stop' | 'rearm' | null>(null);
  const [stopReason, setStopReason] = useState<string>('operator_emergency_stop');
  const [rearmApprovalRef, setRearmApprovalRef] = useState<string>('');
  const [rearmInventoryRef, setRearmInventoryRef] = useState<string>('');

  // Inline Quota form state
  const [maxAgentsInput, setMaxAgentsInput] = useState<string>('');
  const [maxRequestsInput, setMaxRequestsInput] = useState<string>('');
  const [maxQueuedInput, setMaxQueuedInput] = useState<string>('');
  const [maxWaitMsInput, setMaxWaitMsInput] = useState<string>('');
  const [quotaDirty, setQuotaDirty] = useState<boolean>(false);
  const quotaDirtyRef = useRef<boolean>(false);
  const requestSeqRef = useRef<number>(0);
  const ragSeqRef = useRef<number>(0);
  const attributionSeqRef = useRef<number>(0);
  const replaySeqRef = useRef<number>(0);
  const gcSeqRef = useRef<number>(0);
  const retirementEvalSeqRef = useRef<number>(0);
  const opsDeliverablesSeqRef = useRef<number>(0);
  const activeAbortRef = useRef<AbortController | null>(null);
  const retirementAbortRef = useRef<AbortController | null>(null);
  const experimentAbortRef = useRef<AbortController | null>(null);
  const ragAbortRef = useRef<AbortController | null>(null);
  const attributionAbortRef = useRef<AbortController | null>(null);
  const replayAbortRef = useRef<AbortController | null>(null);
  const gcAbortRef = useRef<AbortController | null>(null);
  const retirementEvalAbortRef = useRef<AbortController | null>(null);
  const opsDeliverablesAbortRef = useRef<AbortController | null>(null);
  const selectedExperimentIdRef = useRef<string>(selectedExperimentId);
  const activeTokenRef = useRef<string>(activeToken);

  const handleChangeViewMode = useCallback((nextMode: ConsoleViewMode): void => {
    setViewMode(nextMode);
    try {
      window.sessionStorage.setItem(VIEW_MODE_STORAGE_KEY, nextMode);
    } catch {
      // ignore storage write errors
    }
  }, []);

  const bumpConnectionGen = useCallback((): number => {
    const next = connectionGenRef.current + 1;
    connectionGenRef.current = next;
    setConnectionGen(next);
    return next;
  }, []);

  const abortAllControllers = useCallback((): void => {
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    retirementAbortRef.current?.abort();
    retirementAbortRef.current = null;
    experimentAbortRef.current?.abort();
    experimentAbortRef.current = null;
    ragAbortRef.current?.abort();
    ragAbortRef.current = null;
    attributionAbortRef.current?.abort();
    attributionAbortRef.current = null;
    replayAbortRef.current?.abort();
    replayAbortRef.current = null;
    gcAbortRef.current?.abort();
    gcAbortRef.current = null;
    retirementEvalAbortRef.current?.abort();
    retirementEvalAbortRef.current = null;
    opsDeliverablesAbortRef.current?.abort();
    opsDeliverablesAbortRef.current = null;
  }, []);

  const setQuotaDirtyFlag = useCallback((dirty: boolean): void => {
    quotaDirtyRef.current = dirty;
    setQuotaDirty(dirty);
  }, []);

  // Quick Task Create state
  const [taskTitleInput, setTaskTitleInput] = useState<string>('');
  const [taskGoalInput, setTaskGoalInput] = useState<string>('');
  const [taskStepKeyInput, setTaskStepKeyInput] = useState<string>('step-1');
  const [taskTierInput, setTaskTierInput] = useState<'T0' | 'T1' | 'T2' | 'T3' | 'T4' | 'T5'>('T1');
  const [taskT0CapabilityInput, setTaskT0CapabilityInput] =
    useState<OpsT0ToolName>('text.dedupe_lines');
  const [taskT0ArgsJsonInput, setTaskT0ArgsJsonInput] = useState<string>(
    OPS_T0_TOOL_DEFAULT_ARGS['text.dedupe_lines'],
  );
  const [createTaskError, setCreateTaskError] = useState<string | null>(null);

  const clearM2State = useCallback((): void => {
    ragSeqRef.current += 1;
    attributionSeqRef.current += 1;
    replaySeqRef.current += 1;
    gcSeqRef.current += 1;
    retirementEvalSeqRef.current += 1;
    opsDeliverablesSeqRef.current += 1;
    ragAbortRef.current?.abort();
    ragAbortRef.current = null;
    attributionAbortRef.current?.abort();
    attributionAbortRef.current = null;
    replayAbortRef.current?.abort();
    replayAbortRef.current = null;
    gcAbortRef.current?.abort();
    gcAbortRef.current = null;
    retirementEvalAbortRef.current?.abort();
    retirementEvalAbortRef.current = null;
    opsDeliverablesAbortRef.current?.abort();
    opsDeliverablesAbortRef.current = null;
    setExpandedOpsTaskId(null);
    setOpsDeliverablesByTask({});
    setOpsDeliverablesLoadingId(null);
    setOpsDeliverablesErrorByTask({});
    setOrgTree(null);
    setModelCatalog(null);
    setServices([]);
    setOrgRoutes([]);
    setMailbox([]);
    setHandoffs([]);
    setBlueprints([]);
    setManifests([]);
    setRetirementReadiness(null);
    setMemories([]);
    setMemoryConflicts([]);
    setRagResult(null);
    setLastRevocation(null);
    setCapabilities([]);
    setMcpServers([]);
    setBrowserProfilesBaseDir('');
    setChangeProposals([]);
    setExperiments([]);
    setSelectedExperimentId('');
    selectedExperimentIdRef.current = '';
    setExperimentDetail(null);
    setExperimentReport(null);
    setProjects([]);
    setProducts([]);
    setCommitments([]);
    setSupportCases([]);
    setRevenueSummary(null);
    setCommercialFacts([]);
    setAttributionResult(null);
    setProactiveMissions([]);
    setLastScanResult(null);
    setAttentionInbox(null);
    setReplayResult(null);
    setBackupSnapshots([]);
    setRecoveryDrills([]);
    setGcPlanResult(null);
    setOperationWindows([]);
    setSloSnapshots([]);
    setRetrospectives([]);
    setTechDebtItems([]);
    setAssetInventoryHealth(null);
    setRetirementEvaluation(null);
    setAssetRetirements([]);
    setContinuityPlans([]);
    setContinuityDrills([]);
    setDegradationState(null);
    setWeightPolicies([]);
    setCalibrationSnapshots([]);
    setCognitiveStrategies([]);
    setSpeculativeRuns([]);
    setComputePools([]);
    setComputeNodes([]);
    setComputeLeases([]);
    setTrainingDatasets([]);
    setDistillationJobs([]);
    setDistillationCheckpoints([]);
    setLastDistillRevocation(null);
    setDiagnosisFindings([]);
    setLastDiagnosisScan(null);
    setSystemProposals([]);
    setBuildAttestations([]);
    setReleaseDecisions([]);
    setCanaryRollouts([]);
    setCanaryTelemetry([]);
    setRollbackLogs([]);
    setRearmApprovalRef('');
    setRearmInventoryRef('');
    setStopReason('operator_emergency_stop');
    setCreateTaskError(null);
    setActiveTab('overview');
  }, []);

  const handleUnauthorizedTransition = useCallback(
    (expectedGen: number): void => {
      if (expectedGen !== connectionGenRef.current) {
        return;
      }
      bumpConnectionGen();
      requestSeqRef.current += 1;
      abortAllControllers();
      setBusyAction(false);
      setControlModal(null);
      setSessionIdentity(null);
      setOverview(null);
      setApprovals([]);
      setEvents([]);
      clearM2State();
      setConnectionStatus('unauthorized');
      setErrorBanner({
        code: 'UNAUTHORIZED',
        message: 'Authentication failed or token is no longer valid. Please reconnect.',
        userMessage: '登录凭据已失效或未授权，请重新连接。',
      });
    },
    [abortAllControllers, bumpConnectionGen, clearM2State],
  );

  const handleApiError = useCallback(
    (err: unknown, expectedGen: number): void => {
      if (expectedGen !== connectionGenRef.current) {
        return;
      }
      if (err instanceof OpcApiError) {
        if (err.status === 401) {
          handleUnauthorizedTransition(expectedGen);
          return;
        }
        setErrorBanner({
          code: err.code,
          message: err.message,
          userMessage: formatUserFacingError(err),
          ...(err.details !== undefined ? { details: err.details } : {}),
        });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      setErrorBanner({
        code: 'CLIENT_ERROR',
        message: msg,
        userMessage: formatUserFacingError(err),
      });
    },
    [handleUnauthorizedTransition],
  );

  const refreshAll = useCallback(
    async (tokenToUse: string, expectedGen?: number): Promise<void> => {
      const gen = expectedGen ?? connectionGenRef.current;
      if (gen !== connectionGenRef.current) {
        return;
      }
      const reqId = ++requestSeqRef.current;
      activeAbortRef.current?.abort();
      if (tokenToUse.trim().length === 0) {
        activeAbortRef.current = null;
        setSessionIdentity(null);
        setConnectionStatus('disconnected');
        return;
      }
      const controller = new AbortController();
      activeAbortRef.current = controller;

      setConnectionStatus((prev) => (prev === 'connected' ? 'connected' : 'loading'));
      try {
        const [
          sessionRes,
          ov,
          modelsRes,
          mcpRes,
          pending,
          tree,
          svcList,
          routeList,
          mailboxList,
          handoffList,
          bpList,
          mfList,
          memList,
          conflictList,
          capList,
          propList,
          expList,
          projectList,
          productList,
          commitmentList,
          supportCaseList,
          revSummary,
          factList,
          missionList,
          inboxRes,
          backupList,
          drillList,
          windowList,
          snapshotList,
          retroList,
          debtList,
          inventoryHealth,
          retirementList,
          planList,
          contDrillList,
          degState,
          policyList,
          snapshotM6List,
          strategyList,
          speculativeList,
          poolList,
          nodeList,
          leaseList,
          datasetList,
          distillJobList,
          checkpointList,
          findingList,
          sysProposalList,
          attestationList,
          releaseDecisionList,
          rolloutList,
          canaryTelList,
          rollbackLogList,
        ] = await Promise.all([
          fetchSessionIdentity(tokenToUse, controller.signal),
          fetchOverview(tokenToUse, controller.signal),
          fetchModelCatalog(tokenToUse, controller.signal).catch(() => null),
          fetchExternalMcpServers(tokenToUse, controller.signal).catch(() => null),
          fetchPendingApprovals(tokenToUse, controller.signal),
          fetchOrgTree(tokenToUse, controller.signal),
          fetchServiceContracts(tokenToUse, controller.signal),
          fetchOrgRoutes(tokenToUse, controller.signal),
          fetchMailboxMessages(tokenToUse, false, controller.signal),
          fetchHandoffs(tokenToUse, controller.signal),
          fetchBlueprints(tokenToUse, controller.signal),
          fetchManifests(tokenToUse, controller.signal),
          fetchMemories(tokenToUse, controller.signal),
          fetchMemoryConflicts(tokenToUse, controller.signal),
          fetchCapabilities(tokenToUse, controller.signal),
          fetchChangeProposals(tokenToUse, controller.signal),
          fetchExperiments(tokenToUse, controller.signal),
          fetchProjects(tokenToUse, controller.signal),
          fetchProducts(tokenToUse, controller.signal),
          fetchCommitments(tokenToUse, controller.signal),
          fetchSupportCases(tokenToUse, controller.signal),
          fetchRevenueSummary(tokenToUse, controller.signal),
          fetchCommercialFacts(tokenToUse, controller.signal),
          fetchProactiveMissions(tokenToUse, controller.signal),
          fetchAttentionInbox(tokenToUse, false, controller.signal),
          fetchBackupSnapshots(tokenToUse, controller.signal),
          fetchRecoveryDrills(tokenToUse, controller.signal),
          fetchOperationWindows(tokenToUse, controller.signal),
          fetchSloSnapshots(tokenToUse, undefined, controller.signal),
          fetchRetrospectives(tokenToUse, undefined, controller.signal),
          fetchTechDebtItems(tokenToUse, controller.signal),
          fetchAssetInventoryHealth(tokenToUse, controller.signal),
          fetchAssetRetirements(tokenToUse, controller.signal),
          fetchContinuityPlans(tokenToUse, controller.signal),
          fetchContinuityDrills(tokenToUse, controller.signal),
          fetchDegradationState(tokenToUse, controller.signal),
          fetchWeightPolicies(tokenToUse, controller.signal),
          fetchCalibrationSnapshots(tokenToUse, controller.signal),
          fetchCognitiveStrategies(tokenToUse, controller.signal),
          fetchSpeculativeRuns(tokenToUse, controller.signal),
          fetchComputePools(tokenToUse, controller.signal),
          fetchComputeNodes(tokenToUse, controller.signal),
          fetchComputeLeases(tokenToUse, controller.signal),
          fetchTrainingDatasets(tokenToUse, controller.signal),
          fetchDistillationJobs(tokenToUse, controller.signal),
          fetchDistillationCheckpoints(tokenToUse, controller.signal),
          fetchDiagnosisFindings(tokenToUse, controller.signal),
          fetchSystemChangeProposals(tokenToUse, controller.signal),
          fetchBuildAttestations(tokenToUse, controller.signal),
          fetchReleaseDecisions(tokenToUse, controller.signal),
          fetchCanaryRollouts(tokenToUse, controller.signal),
          fetchCanaryTelemetry(tokenToUse, controller.signal),
          fetchRollbackLogs(tokenToUse, controller.signal),
        ]);
        if (
          gen !== connectionGenRef.current ||
          reqId !== requestSeqRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenToUse
        ) {
          return;
        }
        const latestSeq = BigInt(ov.guard.eventSeq);
        const startSeq = latestSeq > 50n ? (latestSeq - 50n).toString() : '0';
        const recent = await fetchRecentEvents(tokenToUse, 50, startSeq, controller.signal);
        if (
          gen !== connectionGenRef.current ||
          reqId !== requestSeqRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenToUse
        ) {
          return;
        }

        const currentSelectedExpId = selectedExperimentIdRef.current;
        const targetExp =
          (currentSelectedExpId.length > 0
            ? expList.find((e) => e.experimentId === currentSelectedExpId)
            : undefined) ?? expList[0];

        let nextExpDetail: GetExperimentResponseDto | null = null;
        let nextExpReport: ExperimentReportDto | null = null;
        if (targetExp !== undefined) {
          nextExpDetail = await getExperimentApi(
            tokenToUse,
            targetExp.experimentId,
            controller.signal,
          );
          if (targetExp.status !== 'DRAFT' && targetExp.assignmentCount > 0) {
            try {
              nextExpReport = await fetchExperimentReport(
                tokenToUse,
                targetExp.experimentId,
                controller.signal,
              );
            } catch (err: unknown) {
              if (isAbortException(err)) {
                throw err;
              }
              nextExpReport = null;
            }
          }
          if (
            gen !== connectionGenRef.current ||
            reqId !== requestSeqRef.current ||
            controller.signal.aborted ||
            activeTokenRef.current !== tokenToUse
          ) {
            return;
          }
        }

        setSessionIdentity(sessionRes);
        setOverview(ov);
        setOverviewRefreshSeq((prev) => prev + 1);
        setModelCatalog(modelsRes);
        setApprovals(pending);
        setEvents([...recent].reverse());
        setOrgTree(tree);
        setServices(svcList);
        setOrgRoutes(routeList);
        setMailbox(mailboxList);
        setHandoffs(handoffList);
        setBlueprints(bpList);
        setManifests(mfList);
        setMemories(memList);
        setMemoryConflicts(conflictList);
        setCapabilities(capList);
        if (mcpRes !== null) {
          setMcpServers(mcpRes.servers);
          setBrowserProfilesBaseDir(mcpRes.browserProfilesBaseDir);
        }
        setChangeProposals(propList);
        setExperiments(expList);
        setProjects(projectList);
        setProducts(productList);
        setCommitments(commitmentList);
        setSupportCases(supportCaseList);
        setRevenueSummary(revSummary);
        setCommercialFacts(factList);
        setProactiveMissions(missionList);
        setAttentionInbox(inboxRes);
        setBackupSnapshots(backupList);
        setRecoveryDrills(drillList);
        setOperationWindows(windowList);
        setSloSnapshots(snapshotList);
        setRetrospectives(retroList);
        setTechDebtItems(debtList);
        setAssetInventoryHealth(inventoryHealth);
        setAssetRetirements(retirementList);
        setContinuityPlans(planList);
        setContinuityDrills(contDrillList);
        setDegradationState(degState);
        setWeightPolicies(policyList);
        setCalibrationSnapshots(snapshotM6List);
        setCognitiveStrategies(strategyList);
        setSpeculativeRuns(speculativeList);
        setComputePools(poolList);
        setComputeNodes(nodeList);
        setComputeLeases(leaseList);
        setTrainingDatasets(datasetList);
        setDistillationJobs(distillJobList);
        setDistillationCheckpoints(checkpointList);
        setDiagnosisFindings(findingList);
        setSystemProposals(sysProposalList);
        setBuildAttestations(attestationList);
        setReleaseDecisions(releaseDecisionList);
        setCanaryRollouts(rolloutList);
        setCanaryTelemetry(canaryTelList);
        setRollbackLogs(rollbackLogList);
        if (selectedExperimentIdRef.current === currentSelectedExpId) {
          if (targetExp !== undefined) {
            selectedExperimentIdRef.current = targetExp.experimentId;
            setSelectedExperimentId(targetExp.experimentId);
          } else {
            selectedExperimentIdRef.current = '';
            setSelectedExperimentId('');
          }
          setExperimentDetail(nextExpDetail);
          setExperimentReport(nextExpReport);
        }
        if (!quotaDirtyRef.current) {
          setMaxAgentsInput(String(ov.quota.maxAgents));
          setMaxRequestsInput(String(ov.quota.maxRequests));
          setMaxQueuedInput(String(ov.quota.maxQueued));
          setMaxWaitMsInput(String(ov.quota.maxWaitMs));
        }
        setConnectionStatus('connected');
      } catch (err: unknown) {
        if (
          gen !== connectionGenRef.current ||
          reqId !== requestSeqRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenToUse ||
          isAbortException(err)
        ) {
          return;
        }
        handleApiError(err, gen);
        if (
          gen === connectionGenRef.current &&
          !(err instanceof OpcApiError && err.status === 401)
        ) {
          setConnectionStatus('error');
        }
      } finally {
        if (activeAbortRef.current === controller) {
          activeAbortRef.current = null;
        }
      }
    },
    [handleApiError],
  );

  useEffect(() => {
    activeTokenRef.current = activeToken;
    if (activeToken.trim().length > 0) {
      void refreshAll(activeToken, connectionGenRef.current);
    }
    return () => {
      requestSeqRef.current += 1;
      ragSeqRef.current += 1;
      attributionSeqRef.current += 1;
      replaySeqRef.current += 1;
      gcSeqRef.current += 1;
      retirementEvalSeqRef.current += 1;
      opsDeliverablesSeqRef.current += 1;
      abortAllControllers();
    };
  }, [activeToken, refreshAll, abortAllControllers]);

  useEffect(() => {
    if (
      !autoRefresh ||
      activeToken.trim().length === 0 ||
      connectionStatus === 'unauthorized'
    ) {
      return;
    }
    const timer = window.setInterval(() => {
      void refreshAll(activeToken, connectionGenRef.current);
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, activeToken, connectionStatus, refreshAll]);

  const handleConnect = (e: FormEvent): void => {
    e.preventDefault();
    const trimmed = tokenInput.trim();
    if (trimmed.length === 0) {
      return;
    }
    const nextGen = bumpConnectionGen();
    requestSeqRef.current += 1;
    ragSeqRef.current += 1;
    abortAllControllers();
    setErrorBanner(null);
    window.sessionStorage.setItem(TOKEN_STORAGE_KEY, trimmed);
    if (trimmed === activeToken) {
      void refreshAll(trimmed, nextGen);
      return;
    }
    activeTokenRef.current = trimmed;
    setBusyAction(false);
    setControlModal(null);
    setQuotaDirtyFlag(false);
    setSessionIdentity(null);
    setOverview(null);
    setApprovals([]);
    setEvents([]);
    clearM2State();
    setConnectionStatus('loading');
    setActiveToken(trimmed);
  };

  const handleDisconnect = (): void => {
    bumpConnectionGen();
    requestSeqRef.current += 1;
    ragSeqRef.current += 1;
    abortAllControllers();
    activeTokenRef.current = '';
    setBusyAction(false);
    window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    if (sessionIdentity !== null) {
      window.sessionStorage.removeItem(
        `opc_desk_chat::${sessionIdentity.companyId}::${sessionIdentity.principalId}`,
      );
      window.sessionStorage.removeItem(
        `opc_desk_confirm::${sessionIdentity.companyId}::${sessionIdentity.principalId}`,
      );
    }
    setQuotaDirtyFlag(false);
    setMaxAgentsInput('');
    setMaxRequestsInput('');
    setMaxQueuedInput('');
    setMaxWaitMsInput('');
    setControlModal(null);
    setActiveToken('');
    setTokenInput('');
    setSessionIdentity(null);
    setOverview(null);
    setApprovals([]);
    setEvents([]);
    clearM2State();
    setErrorBanner(null);
    setConnectionStatus('disconnected');
  };

  const reportValidationError = useCallback((message: string): void => {
    setErrorBanner({
      code: 'VALIDATION_ERROR',
      message,
      userMessage: '填写的内容格式不完整或存在冲突，请检查后重试。',
    });
  }, []);

  const runMutationWithResult = useCallback(
    async <T,>(
      fn: (token: string) => Promise<T>,
    ): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false }> => {
      const gen = connectionGenRef.current;
      const tokenForRequest = activeTokenRef.current;
      if (tokenForRequest.length === 0) {
        return { ok: false };
      }
      setBusyAction(true);
      setErrorBanner(null);
      try {
        const value = await fn(tokenForRequest);
        if (gen !== connectionGenRef.current || activeTokenRef.current !== tokenForRequest) {
          return { ok: false };
        }
        await refreshAll(tokenForRequest, gen);
        return { ok: true, value };
      } catch (err: unknown) {
        if (gen === connectionGenRef.current && activeTokenRef.current === tokenForRequest) {
          handleApiError(err, gen);
        }
        return { ok: false };
      } finally {
        if (gen === connectionGenRef.current && activeTokenRef.current === tokenForRequest) {
          setBusyAction(false);
        }
      }
    },
    [handleApiError, refreshAll],
  );

  const runMutation = useCallback(
    async (fn: (token: string) => Promise<void>): Promise<boolean> => {
      const res = await runMutationWithResult(fn);
      return res.ok;
    },
    [runMutationWithResult],
  );

  const handleLoadOpsDeliverables = useCallback(
    async (taskId: string): Promise<void> => {
      const gen = connectionGenRef.current;
      const tokenForRequest = activeTokenRef.current;
      if (tokenForRequest.length === 0) {
        return;
      }
      const seq = ++opsDeliverablesSeqRef.current;
      opsDeliverablesAbortRef.current?.abort();
      const controller = new AbortController();
      opsDeliverablesAbortRef.current = controller;
      setOpsDeliverablesLoadingId(taskId);
      setOpsDeliverablesErrorByTask((prev) => {
        if (!(taskId in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[taskId];
        return next;
      });
      try {
        const data = await fetchTaskDeliverablesOps(tokenForRequest, taskId, controller.signal);
        if (
          gen !== connectionGenRef.current ||
          seq !== opsDeliverablesSeqRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenForRequest
        ) {
          return;
        }
        setOpsDeliverablesByTask((prev) => ({
          ...prev,
          [taskId]: data,
        }));
      } catch (err: unknown) {
        if (
          gen !== connectionGenRef.current ||
          seq !== opsDeliverablesSeqRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenForRequest ||
          isAbortException(err)
        ) {
          return;
        }
        if (err instanceof OpcApiError && err.status === 401) {
          handleUnauthorizedTransition(gen);
          return;
        }
        const msg =
          err instanceof OpcApiError
            ? `${err.code}: ${err.message}`
            : err instanceof Error
              ? err.message
              : String(err);
        setOpsDeliverablesErrorByTask((prev) => ({
          ...prev,
          [taskId]: msg,
        }));
      } finally {
        if (opsDeliverablesAbortRef.current === controller) {
          opsDeliverablesAbortRef.current = null;
        }
        if (gen === connectionGenRef.current && seq === opsDeliverablesSeqRef.current) {
          setOpsDeliverablesLoadingId((curr) => (curr === taskId ? null : curr));
        }
      }
    },
    [handleUnauthorizedTransition],
  );

  const handleToggleOpsDeliverables = useCallback(
    (taskId: string): void => {
      if (expandedOpsTaskId === taskId) {
        opsDeliverablesSeqRef.current += 1;
        opsDeliverablesAbortRef.current?.abort();
        opsDeliverablesAbortRef.current = null;
        setExpandedOpsTaskId(null);
        setOpsDeliverablesLoadingId(null);
        return;
      }
      setExpandedOpsTaskId(taskId);
      void handleLoadOpsDeliverables(taskId);
    },
    [expandedOpsTaskId, handleLoadOpsDeliverables],
  );

  const handleInspectRetirement = useCallback(
    async (agentPrincipalId: string, unknownDependencies: number): Promise<void> => {
      const gen = connectionGenRef.current;
      const tokenForRequest = activeTokenRef.current;
      if (tokenForRequest.length === 0) {
        return;
      }
      retirementAbortRef.current?.abort();
      const controller = new AbortController();
      retirementAbortRef.current = controller;
      setBusyAction(true);
      setErrorBanner(null);
      try {
        const result = await fetchRetirementReadiness(
          tokenForRequest,
          agentPrincipalId,
          unknownDependencies,
          controller.signal,
        );
        if (
          gen !== connectionGenRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenForRequest
        ) {
          return;
        }
        setRetirementReadiness(result);
      } catch (err: unknown) {
        if (
          gen !== connectionGenRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenForRequest ||
          isAbortException(err)
        ) {
          return;
        }
        handleApiError(err, gen);
      } finally {
        if (retirementAbortRef.current === controller) {
          retirementAbortRef.current = null;
        }
        if (gen === connectionGenRef.current) {
          setBusyAction(false);
        }
      }
    },
    [handleApiError],
  );

  const handleInspectExperiment = useCallback(
    async (expId: string, includeReport: boolean): Promise<void> => {
      const gen = connectionGenRef.current;
      const tokenForRequest = activeTokenRef.current;
      if (tokenForRequest.length === 0 || expId.length === 0) {
        return;
      }
      experimentAbortRef.current?.abort();
      const controller = new AbortController();
      experimentAbortRef.current = controller;
      setBusyAction(true);
      setErrorBanner(null);
      try {
        const detail = await getExperimentApi(tokenForRequest, expId, controller.signal);
        if (
          gen !== connectionGenRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenForRequest ||
          selectedExperimentIdRef.current !== expId
        ) {
          return;
        }
        setExperimentDetail(detail);
        if (includeReport) {
          const report = await fetchExperimentReport(tokenForRequest, expId, controller.signal);
          if (
            gen !== connectionGenRef.current ||
            controller.signal.aborted ||
            activeTokenRef.current !== tokenForRequest ||
            selectedExperimentIdRef.current !== expId
          ) {
            return;
          }
          setExperimentReport(report);
        } else {
          setExperimentReport(null);
        }
      } catch (err: unknown) {
        if (
          gen !== connectionGenRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenForRequest ||
          isAbortException(err)
        ) {
          return;
        }
        handleApiError(err, gen);
      } finally {
        if (experimentAbortRef.current === controller) {
          experimentAbortRef.current = null;
        }
        if (gen === connectionGenRef.current) {
          setBusyAction(false);
        }
      }
    },
    [handleApiError],
  );

  const handleRunHybridRag = useCallback(
    async (input: {
      readonly queryText: string;
      readonly scopeRef?: string;
      readonly purpose?: string;
      readonly limit?: number;
    }): Promise<boolean> => {
      const gen = connectionGenRef.current;
      const tokenForRequest = activeTokenRef.current;
      if (tokenForRequest.length === 0) {
        return false;
      }
      const seq = ++ragSeqRef.current;
      ragAbortRef.current?.abort();
      const controller = new AbortController();
      ragAbortRef.current = controller;
      setBusyAction(true);
      setErrorBanner(null);
      try {
        const res = await queryHybridRagApi(tokenForRequest, input, controller.signal);
        if (
          gen !== connectionGenRef.current ||
          seq !== ragSeqRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenForRequest
        ) {
          return false;
        }
        setRagResult(res);
        return true;
      } catch (err: unknown) {
        if (
          gen !== connectionGenRef.current ||
          seq !== ragSeqRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenForRequest ||
          isAbortException(err)
        ) {
          return false;
        }
        handleApiError(err, gen);
        return false;
      } finally {
        if (ragAbortRef.current === controller) {
          ragAbortRef.current = null;
        }
        if (gen === connectionGenRef.current && seq === ragSeqRef.current) {
          setBusyAction(false);
        }
      }
    },
    [handleApiError],
  );

  const handleEvaluateAttribution = useCallback(
    async (input: {
      readonly currency?: string;
      readonly filterToCurrency?: boolean;
      readonly costToAllocateMinor?: string;
      readonly sharedCostMinor?: string;
      readonly allocationWeights?: readonly {
        readonly consumerId: string;
        readonly weight: string;
      }[];
      readonly humanMinutes?: number;
    }): Promise<boolean> => {
      const gen = connectionGenRef.current;
      const tokenForRequest = activeTokenRef.current;
      if (tokenForRequest.length === 0) {
        return false;
      }
      const seq = ++attributionSeqRef.current;
      attributionAbortRef.current?.abort();
      const controller = new AbortController();
      attributionAbortRef.current = controller;
      setBusyAction(true);
      setErrorBanner(null);
      try {
        const res = await evaluatePerformanceAttributionApi(
          tokenForRequest,
          input,
          controller.signal,
        );
        if (
          gen !== connectionGenRef.current ||
          seq !== attributionSeqRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenForRequest
        ) {
          return false;
        }
        setAttributionResult(res);
        return true;
      } catch (err: unknown) {
        if (
          gen !== connectionGenRef.current ||
          seq !== attributionSeqRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenForRequest ||
          isAbortException(err)
        ) {
          return false;
        }
        handleApiError(err, gen);
        return false;
      } finally {
        if (attributionAbortRef.current === controller) {
          attributionAbortRef.current = null;
        }
        if (gen === connectionGenRef.current && seq === attributionSeqRef.current) {
          setBusyAction(false);
        }
      }
    },
    [handleApiError],
  );

  const handleRunReplay = useCallback(
    async (input: {
      readonly mode: 'INSPECT' | 'OFFLINE_REPLAY';
      readonly fromIso?: string;
      readonly eventCutoffIso?: string;
      readonly limit?: number;
      readonly breakpoint?: {
        readonly point: 'BEFORE_ADMISSION' | 'AFTER_CHECKPOINT';
        readonly checkpointVerified?: boolean;
      };
      readonly expectedFixtureCalls?: readonly {
        readonly tick: number;
        readonly key: string;
        readonly operation: string;
        readonly target: string;
        readonly requestHash: string;
        readonly outcome: 'OBSERVED' | 'UNKNOWN' | 'REJECTED';
        readonly resultHash?: string;
      }[];
    }): Promise<boolean> => {
      const gen = connectionGenRef.current;
      const tokenForRequest = activeTokenRef.current;
      if (tokenForRequest.length === 0) {
        return false;
      }
      const seq = ++replaySeqRef.current;
      replayAbortRef.current?.abort();
      const controller = new AbortController();
      replayAbortRef.current = controller;
      setBusyAction(true);
      setErrorBanner(null);
      try {
        const res = await runOfflineReplayDebugApi(tokenForRequest, input, controller.signal);
        if (
          gen !== connectionGenRef.current ||
          seq !== replaySeqRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenForRequest
        ) {
          return false;
        }
        setReplayResult(res);
        return true;
      } catch (err: unknown) {
        if (
          gen !== connectionGenRef.current ||
          seq !== replaySeqRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenForRequest ||
          isAbortException(err)
        ) {
          return false;
        }
        handleApiError(err, gen);
        return false;
      } finally {
        if (replayAbortRef.current === controller) {
          replayAbortRef.current = null;
        }
        if (gen === connectionGenRef.current && seq === replaySeqRef.current) {
          setBusyAction(false);
        }
      }
    },
    [handleApiError],
  );

  const handleEvaluateGcPlan = useCallback(
    async (input: {
      readonly policyAllowed?: boolean;
      readonly deleteIdentityFenced?: boolean;
      readonly heldArtifactIds?: readonly string[];
      readonly limit?: number;
    }): Promise<boolean> => {
      const gen = connectionGenRef.current;
      const tokenForRequest = activeTokenRef.current;
      if (tokenForRequest.length === 0) {
        return false;
      }
      const seq = ++gcSeqRef.current;
      gcAbortRef.current?.abort();
      const controller = new AbortController();
      gcAbortRef.current = controller;
      setBusyAction(true);
      setErrorBanner(null);
      try {
        const res = await evaluateArtifactGcPlanApi(tokenForRequest, input, controller.signal);
        if (
          gen !== connectionGenRef.current ||
          seq !== gcSeqRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenForRequest
        ) {
          return false;
        }
        setGcPlanResult(res);
        return true;
      } catch (err: unknown) {
        if (
          gen !== connectionGenRef.current ||
          seq !== gcSeqRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenForRequest ||
          isAbortException(err)
        ) {
          return false;
        }
        handleApiError(err, gen);
        return false;
      } finally {
        if (gcAbortRef.current === controller) {
          gcAbortRef.current = null;
        }
        if (gen === connectionGenRef.current && seq === gcSeqRef.current) {
          setBusyAction(false);
        }
      }
    },
    [handleApiError],
  );

  const handleEvaluateRetirement = useCallback(
    async (input: {
      readonly assetRef: string;
      readonly assetKind: string;
      readonly criticality: 'CRITICAL_GUARD' | 'STANDARD' | 'LOW';
      readonly explicitCriticalOverrideApproval?: boolean;
      readonly criticalOverrideReason?: string | null;
      readonly unknownDependenciesCount?: number;
    }): Promise<boolean> => {
      const gen = connectionGenRef.current;
      const tokenForRequest = activeTokenRef.current;
      if (tokenForRequest.length === 0) {
        return false;
      }
      const seq = ++retirementEvalSeqRef.current;
      retirementEvalAbortRef.current?.abort();
      const controller = new AbortController();
      retirementEvalAbortRef.current = controller;
      setBusyAction(true);
      setErrorBanner(null);
      try {
        const res = await evaluateAssetRetirementApi(tokenForRequest, input, controller.signal);
        if (
          gen !== connectionGenRef.current ||
          seq !== retirementEvalSeqRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenForRequest
        ) {
          return false;
        }
        setRetirementEvaluation(res);
        return true;
      } catch (err: unknown) {
        if (
          gen !== connectionGenRef.current ||
          seq !== retirementEvalSeqRef.current ||
          controller.signal.aborted ||
          activeTokenRef.current !== tokenForRequest ||
          isAbortException(err)
        ) {
          return false;
        }
        handleApiError(err, gen);
        return false;
      } finally {
        if (retirementEvalAbortRef.current === controller) {
          retirementEvalAbortRef.current = null;
        }
        if (gen === connectionGenRef.current && seq === retirementEvalSeqRef.current) {
          setBusyAction(false);
        }
      }
    },
    [handleApiError],
  );

  const handleSelectExperiment = useCallback(
    (expId: string): void => {
      selectedExperimentIdRef.current = expId;
      setSelectedExperimentId(expId);
      const found = experiments.find((e) => e.experimentId === expId);
      const canFetchReport =
        found !== undefined && found.status !== 'DRAFT' && found.assignmentCount > 0;
      void handleInspectExperiment(expId, canFetchReport);
    },
    [experiments, handleInspectExperiment],
  );

  const knownAgentIds = useMemo(() => {
    const ids = new Set<string>();
    for (const env of overview?.budgets.envelopes ?? []) {
      if (env.ownerPrincipalId !== null) {
        ids.add(env.ownerPrincipalId);
      }
    }
    for (const t of overview?.tasks ?? []) {
      for (const s of t.steps) {
        if (s.assignedPrincipalId !== null) {
          ids.add(s.assignedPrincipalId);
        }
      }
    }
    for (const ev of events) {
      const maybeAgent = ev.payload['agentPrincipalId'];
      if (typeof maybeAgent === 'string' && maybeAgent.length > 0) {
        ids.add(maybeAgent);
      }
    }
    return [...ids];
  }, [overview, events]);

  const handleQuotaSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (overview === null || activeToken.length === 0) {
      return;
    }
    const maxAgents = parseQuotaInput(maxAgentsInput);
    const maxRequests = parseQuotaInput(maxRequestsInput);
    const maxQueued = parseQuotaInput(maxQueuedInput);
    const maxWaitMs = parseQuotaInput(maxWaitMsInput);
    if (maxAgents === null || maxRequests === null || maxQueued === null || maxWaitMs === null) {
      setErrorBanner({
        code: 'VALIDATION_ERROR',
        message:
          'All quota fields (maxAgents, maxRequests, maxQueued, maxWaitMs) must be non-empty safe non-negative integers.',
        userMessage: '填写的参数格式有误，请检查后重试。',
      });
      return;
    }

    const expectedVersion = overview.quota.version;
    await runMutation(async (tokenForRequest) => {
      await updateQuotaPolicy(tokenForRequest, {
        expectedVersion,
        maxAgents,
        maxRequests,
        maxQueued,
        maxWaitMs,
      });
      if (activeTokenRef.current === tokenForRequest) {
        setQuotaDirtyFlag(false);
      }
    });
  };

  const handleApprove = async (item: PendingApprovalDto): Promise<void> => {
    await runMutation(async (tokenForRequest) => {
      await approvePendingAction(
        tokenForRequest,
        item.approvalId,
        item.paramsHash,
        'Approved via Founder Console v1.3',
      );
    });
  };

  const handleStopConfirm = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    await runMutation(async (tokenForRequest) => {
      await stopCompanyApi(tokenForRequest, stopReason);
      if (activeTokenRef.current === tokenForRequest) {
        setControlModal(null);
      }
    });
  };

  const handleRearmConfirm = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (overview === null) {
      return;
    }
    const trimmedApproval = rearmApprovalRef.trim();
    if (trimmedApproval.length === 0) {
      reportValidationError('Approval reference is required to rearm the company.');
      return;
    }
    const expectedStopEpoch = overview.guard.stopEpoch;
    const expectedRecoveryEpoch = overview.guard.recoveryEpoch;
    await runMutation(async (tokenForRequest) => {
      await rearmCompanyApi(tokenForRequest, expectedStopEpoch, trimmedApproval, {
        expectedRecoveryEpoch,
        ...(rearmInventoryRef.trim().length > 0
          ? { reconciliationInventoryRef: rearmInventoryRef.trim() }
          : {}),
      });
      if (activeTokenRef.current === tokenForRequest) {
        setControlModal(null);
        setRearmApprovalRef('');
        setRearmInventoryRef('');
      }
    });
  };

  const handleCreateTask = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setCreateTaskError(null);
    if (taskTitleInput.trim().length === 0) {
      return;
    }

    let t0Binding:
      | {
          readonly capabilityRef: string;
          readonly input: Record<string, unknown>;
        }
      | undefined;

    if (taskTierInput === 'T0') {
      const capabilityRef = taskT0CapabilityInput.trim();
      if (capabilityRef.length === 0) {
        const msg = 'T0 steps require a deterministic tool (capabilityRef).';
        setCreateTaskError(msg);
        reportValidationError(msg);
        return;
      }
      let parsedArgs: unknown;
      try {
        parsedArgs = JSON.parse(taskT0ArgsJsonInput);
      } catch {
        const msg = 'T0 Tool Arguments JSON is invalid. Please provide a valid JSON object.';
        setCreateTaskError(msg);
        reportValidationError(msg);
        return;
      }
      if (typeof parsedArgs !== 'object' || parsedArgs === null || Array.isArray(parsedArgs)) {
        const msg = 'T0 Tool Arguments JSON must be a JSON object.';
        setCreateTaskError(msg);
        reportValidationError(msg);
        return;
      }
      const typedArgs = parsedArgs as Record<string, unknown>;
      const schemaError = validateOpsT0ToolArgs(capabilityRef, typedArgs);
      if (schemaError !== null) {
        setCreateTaskError(schemaError);
        reportValidationError(schemaError);
        return;
      }
      t0Binding = {
        capabilityRef,
        input: {
          arguments: typedArgs,
        },
      };
    }

    await runMutation(async (tokenForRequest) => {
      try {
        await createTaskApi(tokenForRequest, {
          title: taskTitleInput.trim(),
          goal: taskGoalInput.trim(),
          stepKey: taskStepKeyInput.trim() || 'step-1',
          executionTier: taskTierInput,
          ...(taskTierInput === 'T0' ? { requireStrictT0: true } : {}),
          ...(t0Binding !== undefined ? t0Binding : {}),
        });
      } catch (err: unknown) {
        if (activeTokenRef.current === tokenForRequest) {
          if (err instanceof OpcApiError) {
            const detailText =
              err.details !== undefined ? ` — ${JSON.stringify(err.details)}` : '';
            setCreateTaskError(`[${err.code} / HTTP ${err.status}] ${err.message}${detailText}`);
          } else {
            setCreateTaskError(err instanceof Error ? err.message : String(err));
          }
        }
        throw err;
      }
      if (activeTokenRef.current === tokenForRequest) {
        setCreateTaskError(null);
        setTaskTitleInput('');
        setTaskGoalInput('');
      }
    });
  };

  const handleTransitionTask = async (
    taskId: string,
    targetStatus: string,
    expectedVersion: number,
  ): Promise<void> => {
    await runMutation(async (tokenForRequest) => {
      await transitionTaskApi(tokenForRequest, taskId, targetStatus, expectedVersion);
    });
  };

  const handleVerifyStep = async (stepId: string, verdict: 'PASS' | 'FAIL'): Promise<void> => {
    await runMutation(async (tokenForRequest) => {
      await verifyStepApi(
        tokenForRequest,
        stepId,
        verdict,
        `console:verify:${verdict.toLowerCase()}`,
      );
    });
  };

  const statusPillClass =
    connectionStatus === 'connected'
      ? 'pill-emerald'
      : connectionStatus === 'unauthorized' || connectionStatus === 'error'
        ? 'pill-crimson'
        : connectionStatus === 'loading'
          ? 'pill-sky'
          : 'pill-muted';

  const renderModeSwitcher = () => (
    <div className="mode-switch" role="tablist" aria-label="视图模式切换">
      <button
        type="button"
        role="tab"
        aria-selected={viewMode === 'user'}
        className={`mode-switch-btn ${viewMode === 'user' ? 'mode-switch-btn-active' : ''}`}
        onClick={() => handleChangeViewMode('user')}
      >
        用户工作台
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={viewMode === 'ops'}
        className={`mode-switch-btn ${viewMode === 'ops' ? 'mode-switch-btn-active' : ''}`}
        onClick={() => handleChangeViewMode('ops')}
      >
        AI 运维控制台
      </button>
    </div>
  );

  const isUserConnectedView = overview !== null && viewMode === 'user';

  return (
    <div className="app-shell">
      {isUserConnectedView ? (
        <header className="panel user-top-bar">
          <div className="user-top-brand">
            <h1 className="user-company-name">{overview.company.name}</h1>
            <span
              className={`pill ${overview.guard.stopped ? 'pill-crimson' : 'pill-emerald'}`}
            >
              {overview.guard.stopped ? '已暂停' : '运行中'}
            </span>
            {sessionIdentity !== null && (
              <span className="user-principal-label">{sessionIdentity.principalName}</span>
            )}
          </div>

          <div className="user-top-actions">
            {renderModeSwitcher()}
            <button
              type="button"
              className="btn"
              onClick={() => void refreshAll(activeToken, connectionGenRef.current)}
              disabled={busyAction}
            >
              刷新
            </button>
            <button type="button" className="btn" onClick={handleDisconnect}>
              断开连接
            </button>
          </div>
        </header>
      ) : (
        <header className="panel auth-bar">
          <div className="brand-group">
            {overview === null && viewMode === 'user' ? (
              <>
                <div>
                  <div className="brand-title">OPC OS — 创始人工作台</div>
                  <div className="brand-sub">连接公司工作台，交办业务需求并验收交付成果</div>
                </div>
                <span className={`pill ${statusPillClass}`}>
                  {getUserConnectionStatusLabel(connectionStatus)}
                </span>
              </>
            ) : (
              <>
                <div>
                  <div className="brand-title">OPC OS — Founder Console v1.3</div>
                  <div className="brand-sub">
                    Deterministic Kernel, Org LCA, Memory/RAG, Evolution Lab, Business/Revenue,
                    Proactive/Attention, DR, Maturity/Continuity, Resource Optimization &amp;
                    Controlled Self-R&amp;D v1.3
                  </div>
                </div>
                <span className={`pill ${statusPillClass}`}>{connectionStatus}</span>
              </>
            )}
          </div>

          <form className="auth-controls" onSubmit={handleConnect}>
            {overview !== null && renderModeSwitcher()}
            <input
              type="password"
              className="token-input"
              placeholder={
                overview === null && viewMode === 'user'
                  ? '输入访问令牌...'
                  : 'Bearer token (opc_tok_...)'
              }
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              aria-label="Bearer token"
            />
            <button type="submit" className="btn btn-primary" disabled={busyAction}>
              {overview === null && viewMode === 'user' ? '连接' : 'Connect'}
            </button>
            {activeToken.length > 0 && (
              <>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void refreshAll(activeToken, connectionGenRef.current)}
                  disabled={busyAction}
                >
                  {overview === null && viewMode === 'user' ? '重试刷新' : 'Refresh'}
                </button>
                {(overview !== null || viewMode === 'ops') && (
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
                      checked={autoRefresh}
                      onChange={(e) => setAutoRefresh(e.target.checked)}
                    />
                    Live (5s)
                  </label>
                )}
                <button type="button" className="btn" onClick={handleDisconnect}>
                  {overview === null && viewMode === 'user' ? '断开连接' : 'Disconnect'}
                </button>
              </>
            )}
          </form>
        </header>
      )}

      {errorBanner !== null && (
        <div className="error-banner" role="alert">
          {viewMode === 'user' ? (
            <div>
              <span>{errorBanner.userMessage}</span>
            </div>
          ) : (
            <div>
              <span className="error-code">{errorBanner.code}</span>
              <span>{errorBanner.message}</span>
              {errorBanner.details !== undefined && (
                <div className="hash-box" style={{ marginTop: '6px' }}>
                  {JSON.stringify(errorBanner.details)}
                </div>
              )}
            </div>
          )}
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setErrorBanner(null)}
          >
            {viewMode === 'user' ? '关闭' : 'Dismiss'}
          </button>
        </div>
      )}

      {overview === null ? (
        <section className="panel">
          {viewMode === 'user' ? (
            <p className="empty-state">
              请输入有效的创始人或管理员访问令牌以进入工作台，通过自然语言交办任务、查看业务进展与验收交付成果。
            </p>
          ) : (
            <p className="empty-state">
              Enter a valid founder or operator bearer token (stored in sessionStorage) to inspect
              company state, quota counters, budget ledger, pending approvals, tasks, organization
              tree, service directory, cross-org LCA routes, mailbox/handoffs, HR manifests, Memory
              &amp; Hybrid RAG, Capabilities &amp; Skills, Autonomous R&amp;D &amp; A/B/C Lab,
              Business &amp; Five-State Revenue, Bounded Proactive Missions &amp; Attention Inbox,
              Offline Replay &amp; recovery_epoch DR Drills, Maturity &amp; Continuity (SLO Windows,
              Tech Debt Retirement &amp; 5-Tier Degradation), Resource Optimization (Routing
              Calibration, Heterogeneous Compute &amp; Model Distillation), and Self-R&amp;D &amp;
              Canary (Self-Diagnosis, Isolated Staging/CI Attestations &amp; XI-15 Rollback Guard).
            </p>
          )}
        </section>
      ) : viewMode === 'user' ? (
        <FounderWorkspace
          token={activeToken}
          connectionGen={connectionGen}
          connectionGenRef={connectionGenRef}
          session={sessionIdentity}
          companyStopped={overview.guard.stopped}
          tasks={overview.tasks}
          approvals={approvals}
          overviewEventSeq={overview.guard.eventSeq}
          overviewRefreshSeq={overviewRefreshSeq}
          onRefreshOverview={async () => {
            await refreshAll(activeTokenRef.current, connectionGenRef.current);
          }}
          onUnauthorized={handleUnauthorizedTransition}
        />
      ) : (
        <>
          <section className="panel company-header">
            <div>
              <h1 className="company-title">
                <span>{overview.company.name}</span>
                <span
                  className={`pill ${
                    overview.guard.stopped ? 'pill-crimson' : 'pill-emerald'
                  }`}
                >
                  {overview.guard.stopped ? 'STOPPED' : 'ACTIVE'}
                </span>
                {overview.quota.overLimit && (
                  <span className="pill pill-amber">OVER LIMIT</span>
                )}
              </h1>
              <div className="meta-row">
                <span>
                  Company: <span className="mono">{overview.company.companyId}</span>
                </span>
                <span>
                  stopEpoch: <strong className="mono tabular">{overview.guard.stopEpoch}</strong>
                </span>
                <span>
                  recoveryEpoch:{' '}
                  <strong className="mono tabular">{overview.guard.recoveryEpoch}</strong>
                </span>
                <span>
                  eventSeq: <strong className="mono tabular">{overview.guard.eventSeq}</strong>
                </span>
                <span>
                  Pending Approvals:{' '}
                  <strong className="mono tabular">{overview.pendingApprovalsCount}</strong>
                </span>
                <span>
                  Orgs: <strong className="mono tabular">{orgTree?.nodes.length ?? 0}</strong>
                </span>
              </div>
            </div>

            <div>
              {overview.guard.stopped ? (
                <button
                  type="button"
                  className="btn btn-emerald"
                  onClick={() => setControlModal('rearm')}
                  disabled={busyAction}
                >
                  REARM COMPANY
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => setControlModal('stop')}
                  disabled={busyAction}
                >
                  EMERGENCY STOP
                </button>
              )}
            </div>
          </section>

          <nav className="panel tab-bar" aria-label="Founder Console Sections">
            {CONSOLE_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                className={`tab-btn ${activeTab === tab.id ? 'tab-btn-active' : ''}`}
                onClick={() => setActiveTab(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </nav>

          {activeTab === 'overview' && (
            <>
              <section className="panel">
                <div className="section-header">
                  <h2 className="section-title">Quota &amp; Concurrency (4 Separated Counters)</h2>
                  <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                    {quotaDirty && <span className="pill pill-amber">Unsaved edits</span>}
                    <span className="pill pill-muted">Policy v{overview.quota.version}</span>
                  </div>
                </div>

                <div className="quota-grid">
                  <div className="stat-card">
                    <div className="stat-label">
                      <span>Agent Headcount</span>
                      {overview.quota.headcountOverLimit && (
                        <span className="pill pill-amber">OVER LIMIT</span>
                      )}
                    </div>
                    <div className="stat-value">
                      {overview.quota.headcount} / {overview.quota.maxAgents}
                    </div>
                    <div className="stat-sub">Non-retired agent principals</div>
                  </div>

                  <div className="stat-card">
                    <div className="stat-label">
                      <span>Distinct Running Agents</span>
                    </div>
                    <div className="stat-value">{overview.quota.runningDistinctAgents}</div>
                    <div className="stat-sub">Active non-fenced step leases</div>
                  </div>

                  <div className="stat-card">
                    <div className="stat-label">
                      <span>Active Gateway Slots</span>
                      {overview.quota.requestsOverLimit && (
                        <span className="pill pill-amber">OVER LIMIT</span>
                      )}
                    </div>
                    <div className="stat-value">
                      {overview.quota.occupiedSlots} / {overview.quota.maxRequests}
                    </div>
                    <div className="stat-sub">RESERVED | HANDOFF_MARKED | UNKNOWN</div>
                  </div>

                  <div className="stat-card">
                    <div className="stat-label">
                      <span>Queued Waiters</span>
                    </div>
                    <div className="stat-value">
                      {overview.quota.queuedCount} / {overview.quota.maxQueued}
                    </div>
                    <div className="stat-sub">maxWaitMs: {overview.quota.maxWaitMs} ms</div>
                  </div>
                </div>

                <form className="inline-form" onSubmit={(e) => void handleQuotaSubmit(e)}>
                  <label className="field">
                    <span>maxAgents</span>
                    <input
                      type="number"
                      min={0}
                      value={maxAgentsInput}
                      onChange={(e) => {
                        setMaxAgentsInput(e.target.value);
                        setQuotaDirtyFlag(true);
                      }}
                    />
                  </label>
                  <label className="field">
                    <span>maxRequests</span>
                    <input
                      type="number"
                      min={0}
                      value={maxRequestsInput}
                      onChange={(e) => {
                        setMaxRequestsInput(e.target.value);
                        setQuotaDirtyFlag(true);
                      }}
                    />
                  </label>
                  <label className="field">
                    <span>maxQueued</span>
                    <input
                      type="number"
                      min={0}
                      value={maxQueuedInput}
                      onChange={(e) => {
                        setMaxQueuedInput(e.target.value);
                        setQuotaDirtyFlag(true);
                      }}
                    />
                  </label>
                  <label className="field">
                    <span>maxWaitMs</span>
                    <input
                      type="number"
                      min={0}
                      value={maxWaitMsInput}
                      onChange={(e) => {
                        setMaxWaitMsInput(e.target.value);
                        setQuotaDirtyFlag(true);
                      }}
                    />
                  </label>
                  <button type="submit" className="btn btn-primary" disabled={busyAction}>
                    Update Quota (CAS v{overview.quota.version})
                  </button>
                </form>
              </section>

              <section className="panel">
                <div className="section-header">
                  <h2 className="section-title">Model Gateway Catalog</h2>
                  <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                    {modelCatalog?.configured ? (
                      <>
                        <span className="pill pill-emerald">
                          {modelCatalog.providerId ?? 'gateway'} · {modelCatalog.models.length}{' '}
                          models
                        </span>
                        {modelCatalog.defaultModelId !== null && (
                          <span className="pill pill-sky">
                            default: {modelCatalog.defaultModelId}
                          </span>
                        )}
                      </>
                    ) : (
                      <span className="pill pill-muted">Not Configured</span>
                    )}
                  </div>
                </div>

                {modelCatalog === null || !modelCatalog.configured || modelCatalog.models.length === 0 ? (
                  <p className="empty-state">
                    No model gateway configured (set OPC_MODEL_BASE_URL / OPC_MODEL_CATALOG_PRESET).
                  </p>
                ) : (
                  <div style={{ overflowX: 'auto' }}>
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Model ID</th>
                          <th>Display Name</th>
                          <th>Tiers</th>
                          <th>Context / Max Out</th>
                          <th>Input / 1M</th>
                          <th>Output / 1M</th>
                          <th>Quality</th>
                        </tr>
                      </thead>
                      <tbody>
                        {modelCatalog.models.map((m) => (
                          <tr key={m.modelId}>
                            <td className="mono">
                              {m.modelId}{' '}
                              {m.isDefault && <span className="pill pill-sky">DEFAULT</span>}
                            </td>
                            <td>{m.displayName}</td>
                            <td className="mono">{m.supportedTiers.join(', ')}</td>
                            <td className="mono tabular">
                              {Math.round(m.maxContextTokens / 1000)}k /{' '}
                              {Math.round(m.maxOutputTokens / 1000)}k
                            </td>
                            <td className="mono tabular">
                              {formatMicroUsdString(m.inputMicroUsdPerMillion)}
                            </td>
                            <td className="mono tabular">
                              {formatMicroUsdString(m.outputMicroUsdPerMillion)}
                            </td>
                            <td className="mono tabular">{m.qualityScore}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              <div className="two-col">
                <section className="panel">
                  <div className="section-header">
                    <h2 className="section-title">Budget Ledger (Exact Micro-USD)</h2>
                    <span className="pill pill-muted">
                      {overview.budgets.accounts.length} acct · {overview.budgets.envelopes.length}{' '}
                      env
                    </span>
                  </div>

                  <div className="ledger-list">
                    {overview.budgets.accounts.map((acct) => (
                      <div key={acct.accountId} className="ledger-card">
                        <div className="ledger-top">
                          <div>
                            <strong>{acct.name}</strong>{' '}
                            <span
                              className="mono"
                              style={{ fontSize: '11px', color: 'var(--muted)' }}
                            >
                              {acct.accountId.slice(0, 8)}
                            </span>
                          </div>
                          {acct.frozen && <span className="pill pill-crimson">FROZEN</span>}
                        </div>
                        <div className="ledger-metrics">
                          <div>
                            <div className="metric-k">Total Cap</div>
                            <div className="metric-v">
                              {formatMicroUsdString(acct.totalCapMicroUsd)}
                            </div>
                          </div>
                          <div>
                            <div className="metric-k">Allocated</div>
                            <div className="metric-v">
                              {formatMicroUsdString(acct.allocatedMicroUsd)}
                            </div>
                          </div>
                          <div>
                            <div className="metric-k">Available</div>
                            <div className="metric-v">
                              {formatMicroUsdString(acct.availableMicroUsd)}
                            </div>
                          </div>
                          <div>
                            <div className="metric-k">Net Overspend</div>
                            <div className="metric-v">
                              {formatMicroUsdString(acct.totalNetOverspendMicroUsd)}
                            </div>
                          </div>
                        </div>
                      </div>
                    ))}

                    {overview.budgets.envelopes.map((env) => (
                      <div key={env.envelopeId} className="ledger-card">
                        <div className="ledger-top">
                          <div>
                            <strong>{env.label ?? 'Envelope'}</strong>{' '}
                            <span
                              className="mono"
                              style={{ fontSize: '11px', color: 'var(--muted)' }}
                            >
                              {env.envelopeId.slice(0, 8)}
                            </span>
                          </div>
                          <div style={{ display: 'flex', gap: '6px' }}>
                            {env.frozen && <span className="pill pill-crimson">FROZEN</span>}
                            {env.closed && <span className="pill pill-muted">CLOSED</span>}
                          </div>
                        </div>
                        <div className="ledger-metrics">
                          <div>
                            <div className="metric-k">Cap</div>
                            <div className="metric-v">
                              {formatMicroUsdString(env.capMicroUsd)}
                            </div>
                          </div>
                          <div>
                            <div className="metric-k">Free</div>
                            <div className="metric-v">
                              {formatMicroUsdString(env.freeMicroUsd)}
                            </div>
                          </div>
                          <div>
                            <div className="metric-k">Delegated</div>
                            <div className="metric-v">
                              {formatMicroUsdString(env.delegatedMicroUsd)}
                            </div>
                          </div>
                          <div>
                            <div className="metric-k">Held</div>
                            <div className="metric-v">
                              {formatMicroUsdString(env.heldMicroUsd)}
                            </div>
                          </div>
                          <div>
                            <div className="metric-k">Risk</div>
                            <div className="metric-v">
                              {formatMicroUsdString(env.riskMicroUsd)}
                            </div>
                          </div>
                          <div>
                            <div className="metric-k">Actual</div>
                            <div className="metric-v">
                              {formatMicroUsdString(env.actualMicroUsd)}
                            </div>
                          </div>
                          <div>
                            <div className="metric-k">Net Overspend</div>
                            <div className="metric-v">
                              {formatMicroUsdString(env.netOverspendMicroUsd)}
                            </div>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>

                <section className="panel">
                  <div className="section-header">
                    <h2 className="section-title">Pending Action Approvals (SoD Enforced)</h2>
                    <span className={`pill ${approvals.length > 0 ? 'pill-amber' : 'pill-muted'}`}>
                      {approvals.length} pending
                    </span>
                  </div>

                  {approvals.length === 0 ? (
                    <div className="empty-state">No pending approvals.</div>
                  ) : (
                    <div className="ledger-list">
                      {approvals.map((item) => (
                        <div key={item.approvalId} className="approval-card">
                          <div className="ledger-top">
                            <div>
                              <strong className="mono">{item.capabilityRef}</strong>{' '}
                              <span className="pill pill-amber">PENDING</span>
                            </div>
                            <button
                              type="button"
                              className="btn btn-emerald btn-sm"
                              disabled={busyAction}
                              onClick={() => void handleApprove(item)}
                            >
                              Approve
                            </button>
                          </div>
                          <div className="meta-row">
                            <span>
                              Target: <strong className="mono">{item.targetRef}</strong>
                            </span>
                            <span>
                              Est. Cost:{' '}
                              <strong className="mono">
                                {formatMicroUsdString(item.estimatedCostMicroUsd)}
                              </strong>
                            </span>
                          </div>
                          <div className="meta-row">
                            <span>
                              Requester: <span className="mono">{item.requesterPrincipalId}</span>
                            </span>
                            <span>
                              Expires: <span className="mono">{item.expiresAt}</span>
                            </span>
                          </div>
                          <div>
                            <div className="metric-k" style={{ marginBottom: '2px' }}>
                              params_hash (RFC 8785 SHA-256)
                            </div>
                            <div className="hash-box">{item.paramsHash}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>

              <section className="panel">
                <div className="section-header">
                  <h2 className="section-title">Tasks &amp; Steps</h2>
                  <span className="pill pill-muted">{overview.tasks.length} tasks</span>
                </div>

                <form
                  className="inline-form"
                  style={{ borderTop: 'none', paddingTop: 0, marginBottom: '14px' }}
                  onSubmit={(e) => void handleCreateTask(e)}
                >
                  <label className="field field-wide">
                    <span>Task Title</span>
                    <input
                      type="text"
                      placeholder="Create task title..."
                      value={taskTitleInput}
                      onChange={(e) => setTaskTitleInput(e.target.value)}
                    />
                  </label>
                  <label className="field field-wide">
                    <span>Goal</span>
                    <input
                      type="text"
                      placeholder="Optional goal..."
                      value={taskGoalInput}
                      onChange={(e) => setTaskGoalInput(e.target.value)}
                    />
                  </label>
                  <label className="field">
                    <span>Step Key</span>
                    <input
                      type="text"
                      value={taskStepKeyInput}
                      onChange={(e) => setTaskStepKeyInput(e.target.value)}
                    />
                  </label>
                  <label className="field">
                    <span>Tier</span>
                    <select
                      value={taskTierInput}
                      onChange={(e) => {
                        setCreateTaskError(null);
                        setTaskTierInput(
                          e.target.value as 'T0' | 'T1' | 'T2' | 'T3' | 'T4' | 'T5',
                        );
                      }}
                    >
                      <option value="T0">T0 (Deterministic Tool)</option>
                      <option value="T1">T1</option>
                      <option value="T2">T2</option>
                      <option value="T3">T3</option>
                      <option value="T4">T4</option>
                      <option value="T5">T5</option>
                    </select>
                  </label>
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={
                      busyAction ||
                      taskTitleInput.trim().length === 0 ||
                      (taskTierInput === 'T0' && taskT0CapabilityInput.trim().length === 0)
                    }
                  >
                    Create Task
                  </button>

                  {taskTierInput === 'T0' && (
                    <div className="ops-t0-config-row">
                      <label className="field">
                        <span>Deterministic Tool (capabilityRef) *</span>
                        <select
                          value={taskT0CapabilityInput}
                          onChange={(e) => {
                            const nextTool = e.target.value as OpsT0ToolName;
                            setCreateTaskError(null);
                            setTaskT0CapabilityInput(nextTool);
                            setTaskT0ArgsJsonInput(OPS_T0_TOOL_DEFAULT_ARGS[nextTool]);
                          }}
                        >
                          <option value="text.dedupe_lines">text.dedupe_lines</option>
                          <option value="text.analyze_sources">text.analyze_sources</option>
                        </select>
                      </label>
                      <label className="field ops-t0-args-field">
                        <span>Tool Arguments JSON *</span>
                        <textarea
                          className="ops-t0-args-textarea mono"
                          rows={4}
                          value={taskT0ArgsJsonInput}
                          onChange={(e) => {
                            setCreateTaskError(null);
                            setTaskT0ArgsJsonInput(e.target.value);
                          }}
                          placeholder='{"text":"line1\nline1\nline2"}'
                        />
                      </label>
                    </div>
                  )}

                  {createTaskError !== null && (
                    <div className="ops-create-task-error" role="alert">
                      <span className="ops-create-task-error-text">{createTaskError}</span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setCreateTaskError(null)}
                      >
                        Dismiss
                      </button>
                    </div>
                  )}
                </form>

                {overview.tasks.length === 0 ? (
                  <div className="empty-state">No tasks created yet.</div>
                ) : (
                  <table>
                    <thead>
                      <tr>
                        <th>Task</th>
                        <th>Status</th>
                        <th>Steps</th>
                        <th>Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview.tasks.map((task) => {
                        const isOpsExpanded = expandedOpsTaskId === task.taskId;
                        const opsDeliverables = opsDeliverablesByTask[task.taskId];
                        const opsLoading = opsDeliverablesLoadingId === task.taskId;
                        const opsError = opsDeliverablesErrorByTask[task.taskId];

                        return (
                          <Fragment key={task.taskId}>
                            <tr>
                              <td>
                                <div>
                                  <strong>{task.title}</strong>
                                </div>
                                <div
                                  className="mono"
                                  style={{ fontSize: '11px', color: 'var(--muted)' }}
                                >
                                  {task.taskId} · v{task.version}
                                </div>
                              </td>
                              <td>
                                <span className="pill pill-sky">{task.status}</span>
                              </td>
                              <td>
                                <div className="steps-sublist">
                                  {task.steps.map((step) => (
                                    <div key={step.stepId} className="step-row">
                                      <div>
                                        <strong className="mono">{step.stepKey}</strong> (
                                        {step.executionTier}) ·{' '}
                                        <span className="pill pill-muted">{step.status}</span> ·
                                        epoch <span className="mono">{step.epoch}</span> · retries{' '}
                                        <span className="mono">
                                          {step.retryCount}/{step.maxRetries}
                                        </span>
                                      </div>
                                      {step.status === 'VERIFYING' && (
                                        <div style={{ display: 'flex', gap: '6px' }}>
                                          <button
                                            type="button"
                                            className="btn btn-emerald btn-sm"
                                            disabled={busyAction}
                                            onClick={() =>
                                              void handleVerifyStep(step.stepId, 'PASS')
                                            }
                                          >
                                            Verify PASS
                                          </button>
                                          <button
                                            type="button"
                                            className="btn btn-danger btn-sm"
                                            disabled={busyAction}
                                            onClick={() =>
                                              void handleVerifyStep(step.stepId, 'FAIL')
                                            }
                                          >
                                            Verify FAIL
                                          </button>
                                        </div>
                                      )}
                                    </div>
                                  ))}
                                </div>
                              </td>
                              <td>
                                <div className="ops-task-actions">
                                  {task.status === 'DRAFT' && (
                                    <button
                                      type="button"
                                      className="btn btn-sm btn-primary"
                                      disabled={busyAction}
                                      onClick={() =>
                                        void handleTransitionTask(
                                          task.taskId,
                                          'READY',
                                          task.version,
                                        )
                                      }
                                    >
                                      Mark READY
                                    </button>
                                  )}
                                  {task.status === 'VERIFYING' && (
                                    <button
                                      type="button"
                                      className="btn btn-sm btn-emerald"
                                      disabled={busyAction}
                                      onClick={() =>
                                        void handleTransitionTask(
                                          task.taskId,
                                          'COMPLETED',
                                          task.version,
                                        )
                                      }
                                    >
                                      Complete Task
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="btn btn-sm"
                                    onClick={() => handleToggleOpsDeliverables(task.taskId)}
                                  >
                                    {isOpsExpanded ? '收起产出 / 耗费' : '查看产出 / 耗费'}
                                  </button>
                                </div>
                              </td>
                            </tr>

                            {isOpsExpanded && (
                              <tr className="ops-deliverables-row">
                                <td colSpan={4}>
                                  <div className="ops-deliverables-panel">
                                    <div className="ops-deliverables-head">
                                      <div className="meta-row">
                                        <strong>Ops Deliverable &amp; Cost Telemetry</strong>
                                        {opsDeliverables !== undefined && (
                                          <>
                                            <span>
                                              Total Cost:{' '}
                                              <strong className="mono tabular">
                                                {formatMicroUsdString(
                                                  opsDeliverables.totalCostMicroUsd,
                                                )}
                                              </strong>
                                            </span>
                                            <span>
                                              Status:{' '}
                                              <span className="mono">
                                                {opsDeliverables.status} (v
                                                {opsDeliverables.version})
                                              </span>
                                            </span>
                                          </>
                                        )}
                                      </div>
                                      <button
                                        type="button"
                                        className="btn btn-sm"
                                        disabled={opsLoading}
                                        onClick={() => void handleLoadOpsDeliverables(task.taskId)}
                                      >
                                        {opsLoading ? 'Loading...' : 'Refresh Telemetry'}
                                      </button>
                                    </div>

                                    {opsError !== undefined && (
                                      <div className="banner-warn">{opsError}</div>
                                    )}

                                    {opsLoading && opsDeliverables === undefined ? (
                                      <div className="empty-state">
                                        Loading deliverable &amp; usage telemetry...
                                      </div>
                                    ) : opsDeliverables !== undefined ? (
                                      <div className="ops-deliverables-steps">
                                        {opsDeliverables.acceptanceCriteria.length > 0 && (
                                          <div className="ops-ac-box">
                                            <div className="metric-k">Acceptance Criteria</div>
                                            <ul className="ops-ac-list">
                                              {opsDeliverables.acceptanceCriteria.map((ac, i) => (
                                                <li key={`${task.taskId}-ops-ac-${i}`}>{ac}</li>
                                              ))}
                                            </ul>
                                          </div>
                                        )}

                                        {opsDeliverables.steps.map((step) => (
                                          <div
                                            key={step.stepId}
                                            className="ops-deliverable-step-card"
                                          >
                                            <div className="ops-step-top">
                                              <div>
                                                <strong className="mono">{step.stepKey}</strong> (
                                                {step.executionTier}) ·{' '}
                                                <strong>{step.title}</strong>
                                              </div>
                                              <div className="ops-step-badges">
                                                <span className="pill pill-muted">
                                                  {step.status}
                                                </span>
                                                <span className="pill pill-sky">
                                                  verdict: {step.verdict ?? 'NONE'}
                                                </span>
                                                <span className="mono ops-meta-mini">
                                                  epoch {step.epoch} · retries {step.retryCount}/
                                                  {step.maxRetries}
                                                </span>
                                              </div>
                                            </div>

                                            <div className="ops-telemetry-grid">
                                              <div>
                                                <div className="metric-k">Model Usage</div>
                                                {step.usageByModel.length === 0 ? (
                                                  <div className="ops-meta-mini">
                                                    No metered model usage recorded.
                                                  </div>
                                                ) : (
                                                  <div className="ops-usage-list">
                                                    {step.usageByModel.map((u, idx) => (
                                                      <div
                                                        key={`${step.stepId}-u-${idx}`}
                                                        className="ops-usage-row mono tabular"
                                                      >
                                                        <span>{u.modelName}</span>
                                                        <span>
                                                          in: {u.inputTokens} / out:{' '}
                                                          {u.outputTokens}
                                                        </span>
                                                        <strong>
                                                          {formatMicroUsdString(u.costMicroUsd)}
                                                        </strong>
                                                      </div>
                                                    ))}
                                                  </div>
                                                )}
                                              </div>

                                              <div>
                                                <div className="metric-k">Artifact Provenance</div>
                                                {step.artifactId !== null ? (
                                                  <div className="ops-artifact-meta mono">
                                                    <div>artifactId: {step.artifactId}</div>
                                                    <div>
                                                      sha256: {step.contentHash ?? 'n/a'}
                                                    </div>
                                                    <div>
                                                      storageRef: {step.storageRef ?? 'n/a'} (
                                                      {step.byteLength ?? 0} B)
                                                    </div>
                                                  </div>
                                                ) : (
                                                  <div className="ops-meta-mini">
                                                    No artifact attached.
                                                  </div>
                                                )}
                                                {step.deliverableUnavailableReason !== null && (
                                                  <div className="pill pill-amber">
                                                    unavailable:{' '}
                                                    {step.deliverableUnavailableReason}
                                                  </div>
                                                )}
                                              </div>
                                            </div>

                                            {step.summary !== null &&
                                              step.summary.trim().length > 0 && (
                                                <div className="ops-summary-line">
                                                  <div className="metric-k">Summary</div>
                                                  <MarkdownView
                                                    content={step.summary}
                                                    className="md-view-compact"
                                                  />
                                                </div>
                                              )}

                                            {step.verificationNotes !== undefined &&
                                              step.verificationNotes !== null &&
                                              step.verificationNotes.trim().length > 0 && (
                                                <div className="ops-summary-line">
                                                  <div className="metric-k">
                                                    Verification Notes
                                                  </div>
                                                  <div className="ops-verification-notes">
                                                    {step.verificationNotes}
                                                  </div>
                                                </div>
                                              )}

                                            {step.deliverableText !== null &&
                                              step.deliverableText.trim().length > 0 && (
                                                <div>
                                                  <div className="metric-k">
                                                    Deliverable Content
                                                    {step.deliverableTruncated
                                                      ? ' (truncated)'
                                                      : ''}
                                                  </div>
                                                  <div className="ops-deliverable-md">
                                                    <MarkdownView content={step.deliverableText} />
                                                  </div>
                                                </div>
                                              )}
                                          </div>
                                        ))}
                                      </div>
                                    ) : null}
                                  </div>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </section>

              <section className="panel">
                <div className="section-header">
                  <h2 className="section-title">Recent Authorized Events (SSE Projection)</h2>
                  <span className="pill pill-muted">{events.length} events</span>
                </div>

                {events.length === 0 ? (
                  <div className="empty-state">No outbox events recorded yet.</div>
                ) : (
                  <div className="events-list">
                    {events.map((ev) => (
                      <div key={ev.eventId} className="event-row">
                        <div className="event-head">
                          <div>
                            <span className="pill pill-sky" style={{ marginRight: '8px' }}>
                              #{ev.streamSequence}
                            </span>
                            <strong className="mono">{ev.eventType}</strong>{' '}
                            <span style={{ color: 'var(--muted)' }}>
                              ({ev.aggregateType}
                              {ev.aggregateId !== null ? `:${ev.aggregateId.slice(0, 8)}` : ''})
                            </span>
                          </div>
                          <span
                            className="mono"
                            style={{ fontSize: '11px', color: 'var(--muted)' }}
                          >
                            {ev.createdAtIso}
                          </span>
                        </div>
                        <div className="hash-box">{JSON.stringify(ev.payload)}</div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </>
          )}

          {activeTab === 'org' && (
            <OrgServicesTab
              orgTree={orgTree}
              services={services}
              busyAction={busyAction}
              onValidationError={reportValidationError}
              onInstallBlueprint={async () =>
                await runMutation(async (token) => {
                  await installOrgBlueprintApi(token);
                })
              }
              onCreateOrgNode={async (input) =>
                await runMutation(async (token) => {
                  await createOrgNodeApi(token, input);
                })
              }
              onReparentOrgNode={async (targetOrgId, newParentOrgId, expectedVersion) =>
                await runMutation(async (token) => {
                  await reparentOrgNodeApi(token, targetOrgId, newParentOrgId, expectedVersion);
                })
              }
              onRegisterService={async (input) =>
                await runMutation(async (token) => {
                  await registerServiceContractApi(token, input);
                })
              }
            />
          )}

          {activeTab === 'routes' && (
            <RoutesHandoffsTab
              orgTree={orgTree}
              services={services}
              tasks={overview.tasks}
              routes={orgRoutes}
              handoffs={handoffs}
              mailbox={mailbox}
              busyAction={busyAction}
              onRouteRequest={async (input) =>
                await runMutation(async (token) => {
                  await routeOrgRequestApi(token, input);
                })
              }
              onRecomputeRoute={async (id) =>
                await runMutation(async (token) => {
                  await recomputeOrgRouteApi(token, id);
                })
              }
              onAckMailbox={async (receiptId, expectedVersion) =>
                await runMutation(async (token) => {
                  await ackMailboxMessageApi(token, receiptId, expectedVersion);
                })
              }
              onProcessMailbox={async (receiptId, decision, resultRef, expectedVersion) =>
                await runMutation(async (token) => {
                  await processMailboxMessageApi(
                    token,
                    receiptId,
                    decision,
                    resultRef,
                    expectedVersion,
                  );
                })
              }
              onAcceptHandoff={async (id, acceptanceRef) =>
                await runMutation(async (token) => {
                  await acceptHandoffApi(token, id, acceptanceRef);
                })
              }
              onCommitHandoff={async (id) =>
                await runMutation(async (token) => {
                  await commitHandoffApi(token, id);
                })
              }
              onRejectHandoff={async (id, reason) =>
                await runMutation(async (token) => {
                  await rejectHandoffApi(token, id, reason);
                })
              }
            />
          )}

          {activeTab === 'hr' && (
            <HrLifecycleTab
              orgTree={orgTree}
              blueprints={blueprints}
              manifests={manifests}
              knownAgentIds={knownAgentIds}
              retirementReadiness={retirementReadiness}
              busyAction={busyAction}
              onValidationError={reportValidationError}
              onProposeBlueprint={async (input) =>
                await runMutation(async (token) => {
                  await proposeBlueprintApi(token, input);
                })
              }
              onReviewBlueprint={async (id, decision, expectedStateVersion) =>
                await runMutation(async (token) => {
                  await reviewBlueprintApi(token, id, decision, expectedStateVersion);
                })
              }
              onCompileManifest={async (bpId) =>
                await runMutation(async (token) => {
                  await compileManifestApi(token, bpId);
                })
              }
              onEvaluateManifest={async (id, decision, expectedStateVersion, rubricRef) =>
                await runMutation(async (token) => {
                  await evaluateManifestApi(token, id, decision, expectedStateVersion, rubricRef);
                })
              }
              onStartTrial={async (id, agentName) =>
                await runMutation(async (token) => {
                  await startManifestTrialApi(token, id, agentName);
                })
              }
              onActivateManifest={async (id, expectedStateVersion) =>
                await runMutation(async (token) => {
                  await activateManifestApi(token, id, expectedStateVersion);
                })
              }
              onDeprecateManifest={async (id, expectedStateVersion) =>
                await runMutation(async (token) => {
                  await deprecateManifestApi(token, id, expectedStateVersion);
                })
              }
              onRetireManifest={async (id, expectedStateVersion) =>
                await runMutation(async (token) => {
                  await retireManifestApi(token, id, expectedStateVersion);
                })
              }
              onRevokeManifest={async (id, expectedStateVersion) =>
                await runMutation(async (token) => {
                  await revokeManifestApi(
                    token,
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
                await runMutation(async (token) => {
                  await transitionAgentLifecycleApi(
                    token,
                    agentPrincipalId,
                    targetLifecycle,
                    unknownDependencies,
                    'Lifecycle action via Founder Console v1.3',
                  );
                  if (activeTokenRef.current === token) {
                    retirementAbortRef.current?.abort();
                    const controller = new AbortController();
                    retirementAbortRef.current = controller;
                    try {
                      const updated = await fetchRetirementReadiness(
                        token,
                        agentPrincipalId,
                        unknownDependencies,
                        controller.signal,
                      );
                      if (!controller.signal.aborted && activeTokenRef.current === token) {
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
          )}

          {activeTab === 'memory' && (
            <MemoryRagTab
              orgTree={orgTree}
              memories={memories}
              conflicts={memoryConflicts}
              ragResult={ragResult}
              lastRevocation={lastRevocation}
              busyAction={busyAction}
              onValidationError={reportValidationError}
              onProposeMemory={async (input) =>
                await runMutation(async (token) => {
                  await proposeMemoryApi(token, input);
                })
              }
              onVerifyMemory={async (memId, verdict) =>
                await runMutation(async (token) => {
                  await verifyMemoryApi(
                    token,
                    memId,
                    verdict,
                    'Verified via Founder Console v1.3',
                  );
                })
              }
              onPromoteMemory={async (memId) =>
                await runMutation(async (token) => {
                  await promoteMemoryApi(token, memId);
                })
              }
              onResolveConflict={async (conflictId, winningMemoryId) =>
                await runMutation(async (token) => {
                  await resolveMemoryConflictApi(
                    token,
                    conflictId,
                    winningMemoryId,
                    true,
                    'Resolved via Founder Console v1.3',
                  );
                })
              }
              onRunHybridRag={handleRunHybridRag}
              onRevokeMemoryOrSource={async (input) =>
                await runMutation(async (token) => {
                  const res = await revokeMemoryOrSourceApi(token, input);
                  if (activeTokenRef.current === token) {
                    setLastRevocation(res);
                    setRagResult(null);
                  }
                })
              }
            />
          )}

          {activeTab === 'capabilities' && (
            <CapabilitiesTab
              capabilities={capabilities}
              mcpServers={mcpServers}
              browserProfilesBaseDir={browserProfilesBaseDir}
              busyAction={busyAction}
              onValidationError={reportValidationError}
              onPublishCapability={async (capId, capVersionId, targetStatus) =>
                await runMutation(async (token) => {
                  await publishCapabilityApi(
                    token,
                    capId,
                    capVersionId,
                    targetStatus,
                    `Published ${targetStatus} via Founder Console v1.3`,
                  );
                })
              }
              onQuarantineCapability={async (capId, action, reason, versionId) =>
                await runMutation(async (token) => {
                  await quarantineCapabilityApi(token, capId, action, reason, versionId);
                })
              }
              onConnectMcpServer={async (input) => {
                const res = await runMutationWithResult(
                  async (token) => await connectExternalMcpServerApi(token, input),
                );
                return res.ok ? res.value : null;
              }}
              onDisconnectMcpServer={async (serverId) =>
                await runMutation(async (token) => {
                  await disconnectExternalMcpServerApi(token, serverId);
                })
              }
              onOpenBrowserLogin={async (serverId, url) => {
                const res = await runMutationWithResult(
                  async (token) => await openBrowserMcpLoginApi(token, serverId, url),
                );
                return res.ok ? res.value : null;
              }}
            />
          )}

          {activeTab === 'evolution' && (
            <EvolutionLabTab
              proposals={changeProposals}
              experiments={experiments}
              selectedExperimentId={selectedExperimentId}
              experimentDetail={experimentDetail}
              experimentReport={experimentReport}
              busyAction={busyAction}
              onValidationError={reportValidationError}
              onSelectExperiment={handleSelectExperiment}
              onRefreshExperimentReport={async (expId) => {
                await handleInspectExperiment(expId, true);
              }}
              onProposeChange={async (input) =>
                await runMutation(async (token) => {
                  await proposeChangeApi(token, input);
                })
              }
              onDecideProposal={async (proposalId, input) =>
                await runMutation(async (token) => {
                  await decideChangeProposalApi(token, proposalId, input);
                })
              }
            />
          )}

          {activeTab === 'business' && (
            <BusinessRevenueTab
              projects={projects}
              products={products}
              commitments={commitments}
              supportCases={supportCases}
              revenueSummary={revenueSummary}
              commercialFacts={commercialFacts}
              attributionResult={attributionResult}
              busyAction={busyAction}
              onValidationError={reportValidationError}
              onCreateProject={async (input) =>
                await runMutation(async (token) => {
                  await createProjectApi(token, input);
                })
              }
              onTransitionProject={async (id, targetState, expectedVersion) =>
                await runMutation(async (token) => {
                  await transitionProjectApi(token, id, targetState, expectedVersion);
                })
              }
              onCreateProduct={async (input) =>
                await runMutation(async (token) => {
                  await createProductApi(token, input);
                })
              }
              onPublishProductVersion={async (id, input) =>
                await runMutation(async (token) => {
                  await publishProductVersionApi(token, id, input);
                })
              }
              onTransitionProduct={async (id, targetState, expectedVersion) =>
                await runMutation(async (token) => {
                  await transitionProductApi(token, id, targetState, expectedVersion);
                })
              }
              onAuthorizeCommitment={async (input) =>
                await runMutation(async (token) => {
                  await authorizeCommitmentApi(token, input);
                })
              }
              onRegisterCustomer={async (input) => {
                const res = await runMutationWithResult(
                  async (token) => await registerCustomerRefApi(token, input),
                );
                return res.ok ? res.value.customerId : null;
              }}
              onObserveOrder={async (input) => {
                const res = await runMutationWithResult(
                  async (token) => await observeOrderRefApi(token, input),
                );
                return res.ok ? res.value.orderId : null;
              }}
              onOpenSupportCase={async (input) =>
                await runMutation(async (token) => {
                  await openSupportCaseApi(token, input);
                })
              }
              onTransitionCommitment={async (id, input) =>
                await runMutation(async (token) => {
                  await transitionCommitmentApi(token, id, input);
                })
              }
              onRecordFulfillment={async (id, input) =>
                await runMutation(async (token) => {
                  await recordFulfillmentApi(token, id, input);
                })
              }
              onAcceptFulfillment={async (id, input) =>
                await runMutation(async (token) => {
                  await acceptFulfillmentApi(token, id, input);
                })
              }
              onTransitionSupportCase={async (id, targetState, expectedVersion) =>
                await runMutation(async (token) => {
                  await transitionSupportCaseApi(token, id, targetState, expectedVersion);
                })
              }
              onProposeEstimate={async (input) =>
                await runMutation(async (token) => {
                  await proposeEstimatedRevenueApi(token, input);
                })
              }
              onRecordCommercialFact={async (input) =>
                await runMutation(async (token) => {
                  await recordCommercialFactApi(token, input);
                })
              }
              onReconcileFact={async (id, status, evidenceRef) =>
                await runMutation(async (token) => {
                  await reconcileCommercialFactApi(token, id, status, evidenceRef);
                })
              }
              onEvaluateAttribution={handleEvaluateAttribution}
            />
          )}

          {activeTab === 'proactive' && (
            <ProactiveAttentionTab
              missions={proactiveMissions}
              lastScanResult={lastScanResult}
              inbox={attentionInbox}
              defaultRecipientPrincipalId={attentionInbox?.recipientPrincipalId ?? ''}
              busyAction={busyAction}
              onValidationError={reportValidationError}
              onPublishPolicy={async (input) =>
                await runMutation(async (token) => {
                  await publishInitiativePolicyApi(token, input);
                })
              }
              onToggleMission={async (id, input) =>
                await runMutation(async (token) => {
                  await toggleInitiativeHeadApi(token, id, input);
                })
              }
              onScanMission={async (id, input) =>
                await runMutation(async (token) => {
                  const res = await scanProactiveUtcSlotApi(token, id, input);
                  if (activeTokenRef.current === token) {
                    setLastScanResult(res);
                  }
                })
              }
              onBindTask={async (id, input) =>
                await runMutation(async (token) => {
                  await bindInitiativeTaskApi(token, id, input);
                })
              }
              onEnqueueAttentionItem={async (input) =>
                await runMutation(async (token) => {
                  await enqueueAttentionItemApi(token, input);
                })
              }
              onUpdateSilencePolicy={async (input) =>
                await runMutation(async (token) => {
                  await updateAttentionSilencePolicyApi(token, input);
                })
              }
              onMarkAttentionItemState={async (id, targetState, expectedVersion) =>
                await runMutation(async (token) => {
                  await markAttentionItemStateApi(token, id, targetState, expectedVersion);
                })
              }
            />
          )}

          {activeTab === 'reliability' && (
            <ReplayDrTab
              replayResult={replayResult}
              backups={backupSnapshots}
              drills={recoveryDrills}
              gcPlanResult={gcPlanResult}
              busyAction={busyAction}
              onValidationError={reportValidationError}
              onRunReplay={handleRunReplay}
              onCreateBackup={async (logicalIdPrefix) =>
                await runMutation(async (token) => {
                  await createBackupSnapshotApi(token, logicalIdPrefix);
                })
              }
              onExecuteDrill={async (input) =>
                await runMutation(async (token) => {
                  await executeDrDrillApi(token, input);
                })
              }
              onEvaluateGcPlan={handleEvaluateGcPlan}
            />
          )}

          {activeTab === 'maturity' && (
            <MaturityContinuityTab
              windows={operationWindows}
              snapshots={sloSnapshots}
              retrospectives={retrospectives}
              techDebtItems={techDebtItems}
              assetInventory={assetInventoryHealth}
              retirementEvaluation={retirementEvaluation}
              assetRetirements={assetRetirements}
              continuityPlans={continuityPlans}
              continuityDrills={continuityDrills}
              degradationState={degradationState}
              busyAction={busyAction}
              onValidationError={reportValidationError}
              onRegisterWindow={async (input) =>
                await runMutation(async (token) => {
                  await registerOperationWindowApi(token, input);
                })
              }
              onTransitionWindow={async (id, expectedVersion, nextStatus) =>
                await runMutation(async (token) => {
                  await transitionOperationWindowApi(token, id, { expectedVersion, nextStatus });
                })
              }
              onCaptureSnapshot={async (id, input) =>
                await runMutation(async (token) => {
                  await captureSloSnapshotApi(token, id, input);
                })
              }
              onRecordRetrospective={async (id, input) =>
                await runMutation(async (token) => {
                  await recordRetrospectiveApi(token, id, input);
                })
              }
              onRegisterTechDebt={async (input) =>
                await runMutation(async (token) => {
                  await registerTechDebtItemApi(token, input);
                })
              }
              onTransitionTechDebt={async (id, expectedVersion, nextStatus) =>
                await runMutation(async (token) => {
                  await transitionTechDebtItemApi(token, id, { expectedVersion, nextStatus });
                })
              }
              onEvaluateRetirement={handleEvaluateRetirement}
              onExecuteRetirement={async (input) =>
                await runMutation(async (token) => {
                  await executeAssetRetirementApi(token, input);
                })
              }
              onRegisterContinuityPlan={async (input) =>
                await runMutation(async (token) => {
                  await registerContinuityPlanApi(token, input);
                })
              }
              onTransitionDegradation={async (id, input) =>
                await runMutation(async (token) => {
                  await transitionDegradationTierApi(token, id, input);
                })
              }
              onExecuteContinuityDrill={async (id, input) =>
                await runMutation(async (token) => {
                  await executeContinuityDrillApi(token, id, input);
                })
              }
            />
          )}

          {activeTab === 'optimize' && (
            <ResourceOptimizationTab
              weightPolicies={weightPolicies}
              calibrationSnapshots={calibrationSnapshots}
              cognitiveStrategies={cognitiveStrategies}
              speculativeRuns={speculativeRuns}
              computePools={computePools}
              computeNodes={computeNodes}
              computeLeases={computeLeases}
              trainingDatasets={trainingDatasets}
              distillationJobs={distillationJobs}
              distillationCheckpoints={distillationCheckpoints}
              lastDistillRevocation={lastDistillRevocation}
              busyAction={busyAction}
              onValidationError={reportValidationError}
              onFreezeOrRollbackPolicy={async (id, input) =>
                await runMutation(async (token) => {
                  await freezeOrRollbackWeightPolicyApi(token, id, input);
                })
              }
              onMarkLeaseUnknown={async (leaseId, reason) =>
                await runMutation(async (token) => {
                  await markComputeLeaseUnknownApi(token, leaseId, { reason });
                })
              }
              onReleaseLease={async (leaseId, input) =>
                await runMutation(async (token) => {
                  await releaseComputeLeaseApi(token, leaseId, input);
                })
              }
              onRevokeTrainingSource={async (input) =>
                await runMutation(async (token) => {
                  const res = await revokeTrainingSourceApi(token, input);
                  if (activeTokenRef.current === token) {
                    setLastDistillRevocation(res);
                  }
                })
              }
            />
          )}

          {activeTab === 'self-rd' && (
            <SelfRdTab
              findings={diagnosisFindings}
              lastDiagnosisScan={lastDiagnosisScan}
              proposals={systemProposals}
              attestations={buildAttestations}
              decisions={releaseDecisions}
              rollouts={canaryRollouts}
              telemetry={canaryTelemetry}
              rollbackLogs={rollbackLogs}
              busyAction={busyAction}
              onValidationError={reportValidationError}
              onRunSelfDiagnosisScan={async (input) =>
                await runMutation(async (token) => {
                  const res = await runSelfDiagnosisScanApi(token, input);
                  if (activeTokenRef.current === token) {
                    setLastDiagnosisScan(res);
                  }
                })
              }
              onExecuteManualRollback={async (rolloutId, input) =>
                await runMutation(async (token) => {
                  await executeManualSystemRollbackApi(token, rolloutId, input);
                })
              }
            />
          )}
        </>
      )}

      {viewMode === 'ops' && controlModal === 'stop' && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Emergency Stop"
        >
          <form className="modal-card" onSubmit={(e) => void handleStopConfirm(e)}>
            <h3 style={{ margin: 0, color: 'var(--crimson)' }}>
              Confirm Emergency Company Stop
            </h3>
            <p style={{ margin: 0, fontSize: '13px', color: 'var(--muted)' }}>
              This atomically sets <code>stopped = true</code>, increments{' '}
              <code>stop_epoch</code>, fences active execution leases, and blocks all normal
              mutations with <code>409 COMPANY_STOPPED</code>.
            </p>
            <label className="field field-wide">
              <span>Stop Reason</span>
              <input
                type="text"
                value={stopReason}
                onChange={(e) => setStopReason(e.target.value)}
                required
              />
            </label>
            <div className="modal-actions">
              <button
                type="button"
                className="btn"
                onClick={() => setControlModal(null)}
                disabled={busyAction}
              >
                Cancel
              </button>
              <button type="submit" className="btn btn-danger" disabled={busyAction}>
                Execute StopCompany
              </button>
            </div>
          </form>
        </div>
      )}

      {viewMode === 'ops' && controlModal === 'rearm' && overview !== null && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Rearm Company"
        >
          <form className="modal-card" onSubmit={(e) => void handleRearmConfirm(e)}>
            <h3 style={{ margin: 0, color: 'var(--emerald)' }}>Rearm Stopped Company</h3>
            <p style={{ margin: 0, fontSize: '13px', color: 'var(--muted)' }}>
              CAS check against <code>expectedStopEpoch = {overview.guard.stopEpoch}</code> and{' '}
              <code>expectedRecoveryEpoch = {overview.guard.recoveryEpoch}</code>. Old fenced leases
              are never revived.
            </p>
            <label className="field field-wide">
              <span>Approval Reference (Required)</span>
              <input
                type="text"
                placeholder="e.g. founder-incident-review-001"
                value={rearmApprovalRef}
                onChange={(e) => setRearmApprovalRef(e.target.value)}
                required
              />
            </label>
            <label className="field field-wide">
              <span>Reconciliation Inventory Ref (Optional)</span>
              <input
                type="text"
                placeholder="e.g. dr:inv-2026-12-01"
                value={rearmInventoryRef}
                onChange={(e) => setRearmInventoryRef(e.target.value)}
              />
            </label>
            <div className="modal-actions">
              <button
                type="button"
                className="btn"
                onClick={() => setControlModal(null)}
                disabled={busyAction}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-emerald"
                disabled={busyAction || rearmApprovalRef.trim().length === 0}
              >
                Execute RearmCompany
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
