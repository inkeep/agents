import { OpenAPIHono, z } from '@hono/zod-openapi';
import {
  ConversationDetailSchema,
  commonGetErrorResponses,
  createApiError,
  errorSchemaFactory,
  formatMessagesForLLMContext,
  getConversation,
  getConversationHistory,
  listConversations,
  type MessageContent,
  PaginationQueryParamsSchema,
  TenantProjectIdParamsSchema,
  TenantProjectParamsSchema,
  toISODateString,
} from '@inkeep/agents-core';
import {
  ALLOWED_IMAGE_MIME_TYPES,
  ALLOWED_TEXT_DOCUMENT_MIME_TYPES,
  canonicalizeMimeType,
  normalizeMimeType,
} from '@inkeep/agents-core/constants/allowed-file-formats';
import { createProtectedRoute } from '@inkeep/agents-core/middleware';
import runDbClient from '../../../data/db/runDbClient';
import { getLogger } from '../../../logger';
import { requireProjectPermission } from '../../../middleware/projectAccess';
import { formatConversationDetail } from '../../../utils/conversationFormatter';
import { toVercelMessage, VercelMessageSchema } from '../../../utils/vercel-message-formatter';
import { createReplayHydrationContext } from '../../run/artifacts/replay-hydration';
import { getBlobStorageProvider } from '../../run/services/blob-storage';
import { resolveMessagesListBlobUris } from '../../run/services/blob-storage/resolve-blob-uris';
import { buildMediaStorageKeyPrefix } from '../../run/services/blob-storage/storage-keys';

const logger = getLogger('conversations-media');

const app = new OpenAPIHono();

function isMediaNotFoundError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const normalized = message.toLowerCase();
  return (
    normalized.includes('enoent') ||
    normalized.includes('nosuchkey') ||
    normalized.includes('statuscode: 404') ||
    normalized.includes(' 404') ||
    normalized.includes(' not found')
  );
}

const SAFE_IMAGE_PASSTHROUGH_MIME_TYPES = new Set(
  [...ALLOWED_IMAGE_MIME_TYPES].filter((t) => t !== 'image/svg+xml')
);

const TEXT_DOCUMENT_DOWNLOAD_MIME_TYPES = new Set(ALLOWED_TEXT_DOCUMENT_MIME_TYPES);

function getSafeMediaResponseHeaders({
  contentType,
  contentLength,
}: {
  contentType: string;
  contentLength: number;
}): Record<string, string> {
  const normalizedContentType = normalizeMimeType(contentType);
  const canonicalContentType = canonicalizeMimeType(normalizedContentType);

  if (SAFE_IMAGE_PASSTHROUGH_MIME_TYPES.has(normalizedContentType)) {
    return {
      'Content-Type': contentType,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=31536000, immutable',
      'Content-Length': contentLength.toString(),
    };
  }

  if (normalizedContentType === 'application/pdf') {
    return {
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=31536000, immutable',
      'Content-Length': contentLength.toString(),
    };
  }

  if (TEXT_DOCUMENT_DOWNLOAD_MIME_TYPES.has(canonicalContentType)) {
    return {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': 'attachment',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=31536000, immutable',
      'Content-Length': contentLength.toString(),
    };
  }

  return {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': 'attachment',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=31536000, immutable',
    'Content-Length': contentLength.toString(),
  };
}

const ConversationListQuerySchema = z.object({
  page: PaginationQueryParamsSchema.shape.page,
  limit: z.coerce.number().int().min(1).max(200).default(20),
  userId: z.string().optional(),
});

const ManageConversationListItemSchema = z.object({
  id: z.string(),
  agentId: z.string().nullable(),
  userId: z.string().nullable(),
  title: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const ManageConversationListResponseSchema = z
  .object({
    data: z.object({
      conversations: z.array(ManageConversationListItemSchema),
      pagination: z.object({
        page: z.number(),
        limit: z.number(),
        total: z.number(),
        hasMore: z.boolean(),
      }),
    }),
  })
  .openapi('ManageConversationListResponse');

app.openapi(
  createProtectedRoute({
    method: 'get',
    path: '/',
    summary: 'List Conversations',
    description:
      "List conversations in a project. Supports optional userId filter for viewing a specific end-user's conversations.",
    operationId: 'list-conversations',
    tags: ['Conversations'],
    permission: requireProjectPermission('view'),
    request: {
      params: TenantProjectParamsSchema,
      query: ConversationListQuerySchema,
    },
    responses: {
      200: {
        description: 'List of conversations',
        content: {
          'application/json': {
            schema: ManageConversationListResponseSchema,
          },
        },
      },
      ...commonGetErrorResponses,
    },
  }),
  async (c) => {
    const { tenantId, projectId } = c.req.valid('param');
    const { page, limit, userId } = c.req.valid('query');

    const result = await listConversations(runDbClient)({
      scopes: { tenantId, projectId },
      userId,
      pagination: { page, limit },
    });

    return c.json({
      data: {
        conversations: result.conversations.map((conv) => ({
          id: conv.id,
          agentId: conv.agentId,
          userId: conv.userId,
          title: conv.title,
          createdAt: conv.createdAt,
          updatedAt: conv.updatedAt,
        })),
        pagination: {
          page,
          limit,
          total: result.total,
          hasMore: page * limit < result.total,
        },
      },
    });
  }
);

const ConversationQueryParamsSchema = z.object({
  limit: ConversationListQuerySchema.shape.limit,
  includeInternal: z.preprocess((value) => {
    if (value === 'true') return true;
    if (value === 'false' || value === '' || value === null) return false;
    return value;
  }, z.boolean().default(false)),
  format: z.enum(['default', 'vercel']).default('default'),
});

const ConversationWithFormattedMessagesResponse = z
  .object({
    data: z.object({
      conversation: ConversationDetailSchema,
      formatted: z.object({
        llmContext: z.string(),
      }),
    }),
  })
  .openapi('ConversationWithFormattedMessagesResponse');

const ConversationVercelFormatResponse = z
  .object({
    data: z.object({
      id: z.string(),
      agentId: z.string().nullable(),
      title: z.string().nullable(),
      createdAt: z.string(),
      updatedAt: z.string(),
      messages: z.array(VercelMessageSchema),
    }),
  })
  .openapi('ConversationVercelFormatResponse');

app.openapi(
  createProtectedRoute({
    method: 'get',
    path: '/{id}',
    summary: 'Get Conversation',
    operationId: 'get-conversation',
    tags: ['Conversations'],
    permission: requireProjectPermission('view'),
    request: {
      params: TenantProjectIdParamsSchema,
      query: ConversationQueryParamsSchema,
    },
    responses: {
      200: {
        description:
          'Conversation found. Shape depends on format query param: default returns { conversation, formatted }, vercel returns { id, agentId, title, messages[] }',
        content: {
          'application/json': {
            schema: z.union([
              ConversationWithFormattedMessagesResponse,
              ConversationVercelFormatResponse,
            ]),
          },
        },
      },
      ...commonGetErrorResponses,
    },
  }),
  async (c) => {
    const { tenantId, projectId, id } = c.req.valid('param');
    const { limit, includeInternal, format } = c.req.valid('query');
    const scopes = { tenantId, projectId };

    if (format === 'vercel') {
      const [conversation, messages] = await Promise.all([
        getConversation(runDbClient)({ scopes, conversationId: id }),
        getConversationHistory(runDbClient)({
          scopes,
          conversationId: id,
          options: { limit, includeInternal },
        }),
      ]);

      if (!conversation) {
        throw createApiError({
          code: 'not_found',
          message: 'Conversation not found',
        });
      }

      const resolvedMessages = await resolveMessagesListBlobUris(messages);

      const hydration = await createReplayHydrationContext(
        { tenantId, projectId },
        resolvedMessages
      );

      const formattedMessages = await Promise.all(
        resolvedMessages.map((msg) =>
          toVercelMessage(
            {
              id: msg.id,
              role: msg.role,
              content: msg.content as MessageContent,
              createdAt: msg.createdAt,
            },
            hydration
          )
        )
      );

      return c.json({
        data: {
          id: conversation.id,
          agentId: conversation.agentId,
          title: conversation.title,
          createdAt: toISODateString(conversation.createdAt),
          updatedAt: toISODateString(conversation.updatedAt),
          messages: formattedMessages,
        },
      });
    }

    const [conversation, messages] = await Promise.all([
      getConversation(runDbClient)({ scopes, conversationId: id }),
      getConversationHistory(runDbClient)({
        scopes,
        conversationId: id,
        options: { limit, includeInternal },
      }),
    ]);

    if (!conversation || !messages || messages.length === 0) {
      throw createApiError({
        code: 'not_found',
        message: 'Conversation not found',
      });
    }

    const llmContext = formatMessagesForLLMContext(messages);
    const resolvedMessages = await resolveMessagesListBlobUris(messages);

    return c.json({
      data: {
        conversation: formatConversationDetail(conversation, resolvedMessages),
        formatted: {
          llmContext,
        },
      },
    });
  }
);

const ConversationBoundsResponse = z
  .object({
    data: z.object({
      createdAt: z.string(),
      updatedAt: z.string(),
    }),
  })
  .openapi('ConversationBoundsResponse');

app.openapi(
  createProtectedRoute({
    method: 'get',
    path: '/{id}/bounds',
    summary: 'Get conversation time bounds',
    operationId: 'get-conversation-bounds',
    tags: ['Conversations'],
    permission: requireProjectPermission('view'),
    request: {
      params: TenantProjectIdParamsSchema,
    },
    responses: {
      200: {
        description: 'Conversation time bounds for trace queries',
        content: {
          'application/json': {
            schema: ConversationBoundsResponse,
          },
        },
      },
      ...commonGetErrorResponses,
    },
  }),
  async (c) => {
    const { tenantId, projectId, id } = c.req.valid('param');
    const conversation = await getConversation(runDbClient)({
      scopes: { tenantId, projectId },
      conversationId: id,
    });
    if (!conversation) {
      throw createApiError({
        code: 'not_found',
        message: 'Conversation not found',
      });
    }
    return c.json({
      data: {
        createdAt: conversation.createdAt,
        updatedAt: conversation.updatedAt,
      },
    });
  }
);

const ConversationMediaParamsSchema = TenantProjectIdParamsSchema.extend({
  mediaKey: z.string().min(1).openapi({
    description: 'URL-encoded path segment(s) for the blob (e.g. message key or path)',
  }),
});

app.openapi(
  createProtectedRoute({
    method: 'get',
    path: '/{id}/media/{mediaKey}',
    summary: 'Get conversation media',
    operationId: 'get-conversation-media',
    tags: ['Conversations'],
    permission: requireProjectPermission('view'),
    request: {
      params: ConversationMediaParamsSchema,
    },
    responses: {
      200: {
        description: 'Media file (content type varies by blob)',
        content: {
          'application/octet-stream': {
            schema: z.string().openapi({ format: 'binary' }),
          },
        },
      },
      // commonGetErrorResponses already provides the RFC-7807 400/404 envelopes the
      // handler now throws via createApiError. 502 (blob storage failure) is added here.
      ...commonGetErrorResponses,
      502: errorSchemaFactory('bad_gateway', 'Failed to retrieve media from storage'),
    },
  }),
  async (c) => {
    const params = c.req.valid('param') as z.infer<typeof ConversationMediaParamsSchema>;
    const { tenantId, projectId, id: conversationId, mediaKey: pathAfterMedia } = params;

    let decodedForValidation: string;
    try {
      decodedForValidation = decodeURIComponent(pathAfterMedia);
    } catch {
      throw createApiError({ code: 'bad_request', message: 'Invalid media key' });
    }

    if (
      !decodedForValidation ||
      decodedForValidation.includes('\0') ||
      decodedForValidation.includes('\\') ||
      decodedForValidation.split('/').some((segment) => segment === '..')
    ) {
      throw createApiError({ code: 'bad_request', message: 'Invalid media key' });
    }

    const key = `${buildMediaStorageKeyPrefix({ tenantId, projectId, conversationId })}/${pathAfterMedia}`;

    try {
      const storage = getBlobStorageProvider();
      const result = await storage.download(key);

      return new Response(result.data as Uint8Array<ArrayBuffer>, {
        status: 200,
        headers: getSafeMediaResponseHeaders({
          contentType: result.contentType,
          contentLength: result.data.length,
        }),
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(
        { error: errorMessage, key, requestId: c.get('requestId'), conversationId },
        'Failed to serve media'
      );
      if (isMediaNotFoundError(error)) {
        throw createApiError({ code: 'not_found', message: 'Media not found' });
      }
      throw createApiError({ code: 'bad_gateway', message: 'Failed to retrieve media' });
    }
  }
);

export default app;
