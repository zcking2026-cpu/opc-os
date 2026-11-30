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
