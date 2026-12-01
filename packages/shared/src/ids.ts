import { z } from 'zod';
import { OpcError } from './errors.js';

/**
 * Nominal string brand helper for strongly typed UUID identifiers.
 */
export type BrandId<T extends string> = string & { readonly __brand: T };

function createBrandIdSchema<T extends string>(
  label: T,
): z.ZodType<BrandId<T>, z.ZodTypeDef, string> {
  return z
    .string()
    .uuid({ message: `${label} must be a valid UUID` })
    .transform((value) => value as BrandId<T>);
}

function parseBrandId<T extends string>(
  schema: z.ZodType<BrandId<T>, z.ZodTypeDef, string>,
  value: string,
  label: T,
): BrandId<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new OpcError('VALIDATION_ERROR', `Invalid ${label}: expected UUID`, {
      label,
      value,
      issues: parsed.error.issues,
    });
  }
  return parsed.data;
}

export type CompanyId = BrandId<'CompanyId'>;
export type PrincipalId = BrandId<'PrincipalId'>;
export type OrgId = BrandId<'OrgId'>;
export type TaskId = BrandId<'TaskId'>;
export type RunId = BrandId<'RunId'>;
export type StepId = BrandId<'StepId'>;
export type LeaseId = BrandId<'LeaseId'>;
export type ActionId = BrandId<'ActionId'>;
export type ApprovalId = BrandId<'ApprovalId'>;
export type EnvelopeId = BrandId<'EnvelopeId'>;
export type TicketId = BrandId<'TicketId'>;
export type ServiceContractId = BrandId<'ServiceContractId'>;
export type OrgRouteId = BrandId<'OrgRouteId'>;
export type MessageId = BrandId<'MessageId'>;
export type HandoffId = BrandId<'HandoffId'>;
export type BlueprintId = BrandId<'BlueprintId'>;
export type ManifestId = BrandId<'ManifestId'>;
export type GoalVersionId = BrandId<'GoalVersionId'>;
export type PlanVersionId = BrandId<'PlanVersionId'>;
export type SubscriptionId = BrandId<'SubscriptionId'>;
export type MemoryId = BrandId<'MemoryId'>;
export type MemoryVerificationId = BrandId<'MemoryVerificationId'>;
export type MemoryRevocationId = BrandId<'MemoryRevocationId'>;
export type MemoryConflictId = BrandId<'MemoryConflictId'>;
export type LineageEdgeId = BrandId<'LineageEdgeId'>;
export type CapabilityId = BrandId<'CapabilityId'>;
export type CapabilityReleaseId = BrandId<'CapabilityReleaseId'>;
export type EvaluationId = BrandId<'EvaluationId'>;
export type ChangeProposalId = BrandId<'ChangeProposalId'>;
export type ChangeDecisionId = BrandId<'ChangeDecisionId'>;
export type ExperimentId = BrandId<'ExperimentId'>;
export type VariantId = BrandId<'VariantId'>;
export type ExecutionExperienceId = BrandId<'ExecutionExperienceId'>;
export type ProjectId = BrandId<'ProjectId'>;
export type ProductId = BrandId<'ProductId'>;
export type CustomerRefId = BrandId<'CustomerRefId'>;
export type OrderRefId = BrandId<'OrderRefId'>;
export type CommitmentId = BrandId<'CommitmentId'>;
export type FulfillmentId = BrandId<'FulfillmentId'>;
export type FulfillmentAcceptanceId = BrandId<'FulfillmentAcceptanceId'>;
export type SupportCaseId = BrandId<'SupportCaseId'>;
export type CommercialFactId = BrandId<'CommercialFactId'>;
export type CommercialReconciliationId = BrandId<'CommercialReconciliationId'>;
export type MissionId = BrandId<'MissionId'>;
export type AttentionItemId = BrandId<'AttentionItemId'>;
export type RecoveryDrillId = BrandId<'RecoveryDrillId'>;
export type BackupSnapshotId = BrandId<'BackupSnapshotId'>;
export type OperationWindowId = BrandId<'OperationWindowId'>;
export type SloSnapshotId = BrandId<'SloSnapshotId'>;
export type RetrospectiveId = BrandId<'RetrospectiveId'>;
export type TechDebtId = BrandId<'TechDebtId'>;
export type AssetRetirementId = BrandId<'AssetRetirementId'>;
export type ContinuityPlanId = BrandId<'ContinuityPlanId'>;
export type ContinuityDrillId = BrandId<'ContinuityDrillId'>;
export type DegradationEventId = BrandId<'DegradationEventId'>;
export type WeightPolicyId = BrandId<'WeightPolicyId'>;
export type CalibrationSnapshotId = BrandId<'CalibrationSnapshotId'>;
export type CognitiveStrategyId = BrandId<'CognitiveStrategyId'>;
export type SpeculativeRunId = BrandId<'SpeculativeRunId'>;
export type ComputePoolId = BrandId<'ComputePoolId'>;
export type ComputeNodeId = BrandId<'ComputeNodeId'>;
export type ComputeLeaseId = BrandId<'ComputeLeaseId'>;
export type TrainingDatasetId = BrandId<'TrainingDatasetId'>;
export type DistillationJobId = BrandId<'DistillationJobId'>;
export type DistillationCheckpointId = BrandId<'DistillationCheckpointId'>;
export type DiagnosisFindingId = BrandId<'DiagnosisFindingId'>;
export type SystemChangeProposalId = BrandId<'SystemChangeProposalId'>;
export type BuildAttestationId = BrandId<'BuildAttestationId'>;
export type ReleaseDecisionId = BrandId<'ReleaseDecisionId'>;
export type CanaryRolloutId = BrandId<'CanaryRolloutId'>;
export type RollbackLogId = BrandId<'RollbackLogId'>;

export const CompanyIdSchema = createBrandIdSchema('CompanyId');
export const PrincipalIdSchema = createBrandIdSchema('PrincipalId');
export const OrgIdSchema = createBrandIdSchema('OrgId');
export const TaskIdSchema = createBrandIdSchema('TaskId');
export const RunIdSchema = createBrandIdSchema('RunId');
export const StepIdSchema = createBrandIdSchema('StepId');
export const LeaseIdSchema = createBrandIdSchema('LeaseId');
export const ActionIdSchema = createBrandIdSchema('ActionId');
export const ApprovalIdSchema = createBrandIdSchema('ApprovalId');
export const EnvelopeIdSchema = createBrandIdSchema('EnvelopeId');
export const TicketIdSchema = createBrandIdSchema('TicketId');
export const ServiceContractIdSchema = createBrandIdSchema('ServiceContractId');
export const OrgRouteIdSchema = createBrandIdSchema('OrgRouteId');
export const MessageIdSchema = createBrandIdSchema('MessageId');
export const HandoffIdSchema = createBrandIdSchema('HandoffId');
export const BlueprintIdSchema = createBrandIdSchema('BlueprintId');
export const ManifestIdSchema = createBrandIdSchema('ManifestId');
export const GoalVersionIdSchema = createBrandIdSchema('GoalVersionId');
export const PlanVersionIdSchema = createBrandIdSchema('PlanVersionId');
export const SubscriptionIdSchema = createBrandIdSchema('SubscriptionId');
export const MemoryIdSchema = createBrandIdSchema('MemoryId');
export const MemoryVerificationIdSchema = createBrandIdSchema('MemoryVerificationId');
export const MemoryRevocationIdSchema = createBrandIdSchema('MemoryRevocationId');
export const MemoryConflictIdSchema = createBrandIdSchema('MemoryConflictId');
export const LineageEdgeIdSchema = createBrandIdSchema('LineageEdgeId');
export const CapabilityIdSchema = createBrandIdSchema('CapabilityId');
export const CapabilityReleaseIdSchema = createBrandIdSchema('CapabilityReleaseId');
export const EvaluationIdSchema = createBrandIdSchema('EvaluationId');
export const ChangeProposalIdSchema = createBrandIdSchema('ChangeProposalId');
export const ChangeDecisionIdSchema = createBrandIdSchema('ChangeDecisionId');
export const ExperimentIdSchema = createBrandIdSchema('ExperimentId');
export const VariantIdSchema = createBrandIdSchema('VariantId');
export const ExecutionExperienceIdSchema = createBrandIdSchema('ExecutionExperienceId');
export const ProjectIdSchema = createBrandIdSchema('ProjectId');
export const ProductIdSchema = createBrandIdSchema('ProductId');
export const CustomerRefIdSchema = createBrandIdSchema('CustomerRefId');
export const OrderRefIdSchema = createBrandIdSchema('OrderRefId');
export const CommitmentIdSchema = createBrandIdSchema('CommitmentId');
export const FulfillmentIdSchema = createBrandIdSchema('FulfillmentId');
export const FulfillmentAcceptanceIdSchema = createBrandIdSchema('FulfillmentAcceptanceId');
export const SupportCaseIdSchema = createBrandIdSchema('SupportCaseId');
export const CommercialFactIdSchema = createBrandIdSchema('CommercialFactId');
export const CommercialReconciliationIdSchema = createBrandIdSchema('CommercialReconciliationId');
export const MissionIdSchema = createBrandIdSchema('MissionId');
export const AttentionItemIdSchema = createBrandIdSchema('AttentionItemId');
export const RecoveryDrillIdSchema = createBrandIdSchema('RecoveryDrillId');
export const BackupSnapshotIdSchema = createBrandIdSchema('BackupSnapshotId');
export const OperationWindowIdSchema = createBrandIdSchema('OperationWindowId');
export const SloSnapshotIdSchema = createBrandIdSchema('SloSnapshotId');
export const RetrospectiveIdSchema = createBrandIdSchema('RetrospectiveId');
export const TechDebtIdSchema = createBrandIdSchema('TechDebtId');
export const AssetRetirementIdSchema = createBrandIdSchema('AssetRetirementId');
export const ContinuityPlanIdSchema = createBrandIdSchema('ContinuityPlanId');
export const ContinuityDrillIdSchema = createBrandIdSchema('ContinuityDrillId');
export const DegradationEventIdSchema = createBrandIdSchema('DegradationEventId');
export const WeightPolicyIdSchema = createBrandIdSchema('WeightPolicyId');
export const CalibrationSnapshotIdSchema = createBrandIdSchema('CalibrationSnapshotId');
export const CognitiveStrategyIdSchema = createBrandIdSchema('CognitiveStrategyId');
export const SpeculativeRunIdSchema = createBrandIdSchema('SpeculativeRunId');
export const ComputePoolIdSchema = createBrandIdSchema('ComputePoolId');
export const ComputeNodeIdSchema = createBrandIdSchema('ComputeNodeId');
export const ComputeLeaseIdSchema = createBrandIdSchema('ComputeLeaseId');
export const TrainingDatasetIdSchema = createBrandIdSchema('TrainingDatasetId');
export const DistillationJobIdSchema = createBrandIdSchema('DistillationJobId');
export const DistillationCheckpointIdSchema = createBrandIdSchema('DistillationCheckpointId');
export const DiagnosisFindingIdSchema = createBrandIdSchema('DiagnosisFindingId');
export const SystemChangeProposalIdSchema = createBrandIdSchema('SystemChangeProposalId');
export const BuildAttestationIdSchema = createBrandIdSchema('BuildAttestationId');
export const ReleaseDecisionIdSchema = createBrandIdSchema('ReleaseDecisionId');
export const CanaryRolloutIdSchema = createBrandIdSchema('CanaryRolloutId');
export const RollbackLogIdSchema = createBrandIdSchema('RollbackLogId');

export function companyId(value: string): CompanyId {
  return parseBrandId(CompanyIdSchema, value, 'CompanyId');
}

export function principalId(value: string): PrincipalId {
  return parseBrandId(PrincipalIdSchema, value, 'PrincipalId');
}

export function orgId(value: string): OrgId {
  return parseBrandId(OrgIdSchema, value, 'OrgId');
}

export function taskId(value: string): TaskId {
  return parseBrandId(TaskIdSchema, value, 'TaskId');
}

export function runId(value: string): RunId {
  return parseBrandId(RunIdSchema, value, 'RunId');
}

export function stepId(value: string): StepId {
  return parseBrandId(StepIdSchema, value, 'StepId');
}

export function leaseId(value: string): LeaseId {
  return parseBrandId(LeaseIdSchema, value, 'LeaseId');
}

export function actionId(value: string): ActionId {
  return parseBrandId(ActionIdSchema, value, 'ActionId');
}

export function approvalId(value: string): ApprovalId {
  return parseBrandId(ApprovalIdSchema, value, 'ApprovalId');
}

export function envelopeId(value: string): EnvelopeId {
  return parseBrandId(EnvelopeIdSchema, value, 'EnvelopeId');
}

export function ticketId(value: string): TicketId {
  return parseBrandId(TicketIdSchema, value, 'TicketId');
}

export function serviceContractId(value: string): ServiceContractId {
  return parseBrandId(ServiceContractIdSchema, value, 'ServiceContractId');
}

export function orgRouteId(value: string): OrgRouteId {
  return parseBrandId(OrgRouteIdSchema, value, 'OrgRouteId');
}

export function messageId(value: string): MessageId {
  return parseBrandId(MessageIdSchema, value, 'MessageId');
}

export function handoffId(value: string): HandoffId {
  return parseBrandId(HandoffIdSchema, value, 'HandoffId');
}

export function blueprintId(value: string): BlueprintId {
  return parseBrandId(BlueprintIdSchema, value, 'BlueprintId');
}

export function manifestId(value: string): ManifestId {
  return parseBrandId(ManifestIdSchema, value, 'ManifestId');
}

export function goalVersionId(value: string): GoalVersionId {
  return parseBrandId(GoalVersionIdSchema, value, 'GoalVersionId');
}

export function planVersionId(value: string): PlanVersionId {
  return parseBrandId(PlanVersionIdSchema, value, 'PlanVersionId');
}

export function subscriptionId(value: string): SubscriptionId {
  return parseBrandId(SubscriptionIdSchema, value, 'SubscriptionId');
}

export function memoryId(value: string): MemoryId {
  return parseBrandId(MemoryIdSchema, value, 'MemoryId');
}

export function memoryVerificationId(value: string): MemoryVerificationId {
  return parseBrandId(MemoryVerificationIdSchema, value, 'MemoryVerificationId');
}

export function memoryRevocationId(value: string): MemoryRevocationId {
  return parseBrandId(MemoryRevocationIdSchema, value, 'MemoryRevocationId');
}

export function memoryConflictId(value: string): MemoryConflictId {
  return parseBrandId(MemoryConflictIdSchema, value, 'MemoryConflictId');
}

export function lineageEdgeId(value: string): LineageEdgeId {
  return parseBrandId(LineageEdgeIdSchema, value, 'LineageEdgeId');
}

export function capabilityId(value: string): CapabilityId {
  return parseBrandId(CapabilityIdSchema, value, 'CapabilityId');
}

export function capabilityReleaseId(value: string): CapabilityReleaseId {
  return parseBrandId(CapabilityReleaseIdSchema, value, 'CapabilityReleaseId');
}

export function evaluationId(value: string): EvaluationId {
  return parseBrandId(EvaluationIdSchema, value, 'EvaluationId');
}

export function changeProposalId(value: string): ChangeProposalId {
  return parseBrandId(ChangeProposalIdSchema, value, 'ChangeProposalId');
}

export function changeDecisionId(value: string): ChangeDecisionId {
  return parseBrandId(ChangeDecisionIdSchema, value, 'ChangeDecisionId');
}

export function experimentId(value: string): ExperimentId {
  return parseBrandId(ExperimentIdSchema, value, 'ExperimentId');
}

export function variantId(value: string): VariantId {
  return parseBrandId(VariantIdSchema, value, 'VariantId');
}

export function executionExperienceId(value: string): ExecutionExperienceId {
  return parseBrandId(ExecutionExperienceIdSchema, value, 'ExecutionExperienceId');
}

export function projectId(value: string): ProjectId {
  return parseBrandId(ProjectIdSchema, value, 'ProjectId');
}

export function productId(value: string): ProductId {
  return parseBrandId(ProductIdSchema, value, 'ProductId');
}

export function customerRefId(value: string): CustomerRefId {
  return parseBrandId(CustomerRefIdSchema, value, 'CustomerRefId');
}

export function orderRefId(value: string): OrderRefId {
  return parseBrandId(OrderRefIdSchema, value, 'OrderRefId');
}

export function commitmentId(value: string): CommitmentId {
  return parseBrandId(CommitmentIdSchema, value, 'CommitmentId');
}

export function fulfillmentId(value: string): FulfillmentId {
  return parseBrandId(FulfillmentIdSchema, value, 'FulfillmentId');
}

export function fulfillmentAcceptanceId(value: string): FulfillmentAcceptanceId {
  return parseBrandId(FulfillmentAcceptanceIdSchema, value, 'FulfillmentAcceptanceId');
}

export function supportCaseId(value: string): SupportCaseId {
  return parseBrandId(SupportCaseIdSchema, value, 'SupportCaseId');
}

export function commercialFactId(value: string): CommercialFactId {
  return parseBrandId(CommercialFactIdSchema, value, 'CommercialFactId');
}

export function commercialReconciliationId(value: string): CommercialReconciliationId {
  return parseBrandId(CommercialReconciliationIdSchema, value, 'CommercialReconciliationId');
}

export function missionId(value: string): MissionId {
  return parseBrandId(MissionIdSchema, value, 'MissionId');
}

export function attentionItemId(value: string): AttentionItemId {
  return parseBrandId(AttentionItemIdSchema, value, 'AttentionItemId');
}

export function recoveryDrillId(value: string): RecoveryDrillId {
  return parseBrandId(RecoveryDrillIdSchema, value, 'RecoveryDrillId');
}

export function backupSnapshotId(value: string): BackupSnapshotId {
  return parseBrandId(BackupSnapshotIdSchema, value, 'BackupSnapshotId');
}

export function operationWindowId(value: string): OperationWindowId {
  return parseBrandId(OperationWindowIdSchema, value, 'OperationWindowId');
}

export function sloSnapshotId(value: string): SloSnapshotId {
  return parseBrandId(SloSnapshotIdSchema, value, 'SloSnapshotId');
}

export function retrospectiveId(value: string): RetrospectiveId {
  return parseBrandId(RetrospectiveIdSchema, value, 'RetrospectiveId');
}

export function techDebtId(value: string): TechDebtId {
  return parseBrandId(TechDebtIdSchema, value, 'TechDebtId');
}

export function assetRetirementId(value: string): AssetRetirementId {
  return parseBrandId(AssetRetirementIdSchema, value, 'AssetRetirementId');
}

export function continuityPlanId(value: string): ContinuityPlanId {
  return parseBrandId(ContinuityPlanIdSchema, value, 'ContinuityPlanId');
}

export function continuityDrillId(value: string): ContinuityDrillId {
  return parseBrandId(ContinuityDrillIdSchema, value, 'ContinuityDrillId');
}

export function degradationEventId(value: string): DegradationEventId {
  return parseBrandId(DegradationEventIdSchema, value, 'DegradationEventId');
}

export function weightPolicyId(value: string): WeightPolicyId {
  return parseBrandId(WeightPolicyIdSchema, value, 'WeightPolicyId');
}

export function calibrationSnapshotId(value: string): CalibrationSnapshotId {
  return parseBrandId(CalibrationSnapshotIdSchema, value, 'CalibrationSnapshotId');
}

export function cognitiveStrategyId(value: string): CognitiveStrategyId {
  return parseBrandId(CognitiveStrategyIdSchema, value, 'CognitiveStrategyId');
}

export function speculativeRunId(value: string): SpeculativeRunId {
  return parseBrandId(SpeculativeRunIdSchema, value, 'SpeculativeRunId');
}

export function computePoolId(value: string): ComputePoolId {
  return parseBrandId(ComputePoolIdSchema, value, 'ComputePoolId');
}

export function computeNodeId(value: string): ComputeNodeId {
  return parseBrandId(ComputeNodeIdSchema, value, 'ComputeNodeId');
}

export function computeLeaseId(value: string): ComputeLeaseId {
  return parseBrandId(ComputeLeaseIdSchema, value, 'ComputeLeaseId');
}

export function trainingDatasetId(value: string): TrainingDatasetId {
  return parseBrandId(TrainingDatasetIdSchema, value, 'TrainingDatasetId');
}

export function distillationJobId(value: string): DistillationJobId {
  return parseBrandId(DistillationJobIdSchema, value, 'DistillationJobId');
}

export function distillationCheckpointId(value: string): DistillationCheckpointId {
  return parseBrandId(DistillationCheckpointIdSchema, value, 'DistillationCheckpointId');
}

export function diagnosisFindingId(value: string): DiagnosisFindingId {
  return parseBrandId(DiagnosisFindingIdSchema, value, 'DiagnosisFindingId');
}

export function systemChangeProposalId(value: string): SystemChangeProposalId {
  return parseBrandId(SystemChangeProposalIdSchema, value, 'SystemChangeProposalId');
}

export function buildAttestationId(value: string): BuildAttestationId {
  return parseBrandId(BuildAttestationIdSchema, value, 'BuildAttestationId');
}

export function releaseDecisionId(value: string): ReleaseDecisionId {
  return parseBrandId(ReleaseDecisionIdSchema, value, 'ReleaseDecisionId');
}

export function canaryRolloutId(value: string): CanaryRolloutId {
  return parseBrandId(CanaryRolloutIdSchema, value, 'CanaryRolloutId');
}

export function rollbackLogId(value: string): RollbackLogId {
  return parseBrandId(RollbackLogIdSchema, value, 'RollbackLogId');
}
