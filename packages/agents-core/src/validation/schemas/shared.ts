import { z } from '@hono/zod-openapi';

const MIN_ID_LENGTH = 1;
const MAX_ID_LENGTH = 255;
const URL_SAFE_ID_PATTERN = /^[a-zA-Z0-9\-_.]+$/;
const PROJECT_ID_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;

const ResourceIdSchema = z
  .string()
  .trim()
  .nonempty('Id is required')
  .max(MAX_ID_LENGTH)
  .regex(URL_SAFE_ID_PATTERN, {
    message: 'ID must contain only letters, numbers, hyphens, underscores, and dots',
  })
  .refine((value) => value !== 'new', 'Must not use a reserved name "new"')
  .openapi('ResourceId', {
    description: 'Resource identifier',
    example: 'resource_789',
  });

const ProjectResourceIdSchema = z
  .string()
  .trim()
  .nonempty('Id is required')
  .max(MAX_ID_LENGTH)
  .regex(PROJECT_ID_PATTERN, {
    message:
      'Project ID must start and end with lowercase alphanumeric characters, and may contain hyphens',
  })
  .openapi('ProjectResourceId', {
    description: 'Project identifier (lowercase alphanumeric and hyphens only)',
    example: 'my-project-123',
  });

const StringRecordSchema = z
  .record(z.string(), z.string('All object values must be strings'), 'Must be valid JSON object')
  .openapi('StringRecord');

const pageNumber = z.coerce.number().int().min(1).default(1).openapi('PaginationPageQueryParam');

const limitNumber = z.coerce
  .number()
  .int()
  .min(1)
  .max(100)
  .default(10)
  .openapi('PaginationLimitQueryParam');

const PaginationSchema = z
  .object({
    page: pageNumber,
    limit: limitNumber,
    total: z.number(),
    pages: z.number(),
    completedCount: z.number().optional(),
  })
  .openapi('Pagination');

const PaginationQueryParamsSchema = z
  .object({
    page: pageNumber,
    limit: limitNumber,
  })
  .openapi('PaginationQueryParams');

// Helper functions for creating API schemas by omitting internal scope fields.
// Zod's .omit() type signature requires exact key matching which doesn't work with generics.
// We use type assertions with explicit return types to maintain type safety at call sites.
type OmitProjectScope<T> = Omit<T, 'tenantId' | 'projectId'>;
type OmitAgentScope<T> = Omit<T, 'tenantId' | 'projectId' | 'agentId'>;
type OmitTenantScope<T> = Omit<T, 'tenantId'>;
type OmitTimestamps<T> = Omit<T, 'createdAt' | 'updatedAt'>;
type OmitGeneratedFields<T> = Omit<T, 'id' | 'createdAt' | 'updatedAt'>;

const omitPresentKeys = (schema: z.ZodObject<z.ZodRawShape>, keys: readonly string[]) =>
  schema.omit(
    Object.fromEntries(keys.filter((key) => key in schema.shape).map((key) => [key, true]))
  );

// Generic helper for tenant-scoped entities (omits only tenantId, not projectId)
const omitTenantScope = <T extends z.ZodRawShape>(
  schema: z.ZodObject<T>
): z.ZodObject<OmitTenantScope<T>> =>
  omitPresentKeys(schema as z.ZodObject<z.ZodRawShape>, ['tenantId']) as z.ZodObject<
    OmitTenantScope<T>
  >;

// Generic helper for omitting timestamp fields
const omitTimestamps = <T extends z.ZodRawShape>(
  schema: z.ZodObject<T>
): z.ZodObject<OmitTimestamps<T>> =>
  omitPresentKeys(schema as z.ZodObject<z.ZodRawShape>, ['createdAt', 'updatedAt']) as z.ZodObject<
    OmitTimestamps<T>
  >;

// Generic helper for omitting auto-generated fields (common for API insert schemas)
const omitGeneratedFields = <T extends z.ZodRawShape>(
  schema: z.ZodObject<T>
): z.ZodObject<OmitGeneratedFields<T>> =>
  omitPresentKeys(schema as z.ZodObject<z.ZodRawShape>, [
    'id',
    'createdAt',
    'updatedAt',
  ]) as z.ZodObject<OmitGeneratedFields<T>>;

const createApiSchema = <T extends z.ZodRawShape>(
  schema: z.ZodObject<T>
): z.ZodObject<OmitProjectScope<T>> =>
  omitPresentKeys(schema as z.ZodObject<z.ZodRawShape>, ['tenantId', 'projectId']) as z.ZodObject<
    OmitProjectScope<T>
  >;

const createApiInsertSchema = <T extends z.ZodRawShape>(
  schema: z.ZodObject<T>
): z.ZodObject<OmitProjectScope<T>> =>
  omitPresentKeys(schema as z.ZodObject<z.ZodRawShape>, ['tenantId', 'projectId']) as z.ZodObject<
    OmitProjectScope<T>
  >;

const createApiUpdateSchema = <T extends z.ZodRawShape>(schema: z.ZodObject<T>) =>
  (
    omitPresentKeys(schema as z.ZodObject<z.ZodRawShape>, ['tenantId', 'projectId']) as z.ZodObject<
      OmitProjectScope<T>
    >
  ).partial();

const createAgentScopedApiSchema = <T extends z.ZodRawShape>(
  schema: z.ZodObject<T>
): z.ZodObject<OmitAgentScope<T>> =>
  omitPresentKeys(schema as z.ZodObject<z.ZodRawShape>, [
    'tenantId',
    'projectId',
    'agentId',
  ]) as z.ZodObject<OmitAgentScope<T>>;

const createAgentScopedApiInsertSchema = <T extends z.ZodRawShape>(
  schema: z.ZodObject<T>
): z.ZodObject<OmitAgentScope<T>> =>
  omitPresentKeys(schema as z.ZodObject<z.ZodRawShape>, [
    'tenantId',
    'projectId',
    'agentId',
  ]) as z.ZodObject<OmitAgentScope<T>>;

const createAgentScopedApiUpdateSchema = <T extends z.ZodRawShape>(schema: z.ZodObject<T>) =>
  (
    omitPresentKeys(schema as z.ZodObject<z.ZodRawShape>, [
      'tenantId',
      'projectId',
      'agentId',
    ]) as z.ZodObject<OmitAgentScope<T>>
  ).partial();

export {
  createApiSchema,
  createApiUpdateSchema,
  createApiInsertSchema,
  createAgentScopedApiUpdateSchema,
  createAgentScopedApiSchema,
  omitGeneratedFields,
  omitTimestamps,
  omitTenantScope,
  PaginationQueryParamsSchema,
  PaginationSchema,
  StringRecordSchema,
  ResourceIdSchema,
  ProjectResourceIdSchema,
  createAgentScopedApiInsertSchema,
  URL_SAFE_ID_PATTERN,
  PROJECT_ID_PATTERN,
  MIN_ID_LENGTH,
  MAX_ID_LENGTH,
};
