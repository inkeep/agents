import { z } from '@hono/zod-openapi';
import {
  type DataPart,
  type FilePart,
  GENERATION_TYPES,
  type Part,
  SESSION_EVENT_AGENT_GENERATE,
  SPAN_KEYS,
  TRANSFER_TOOL_PREFIX,
} from '@inkeep/agents-core';
import type { Span } from '@opentelemetry/api';
import { SpanStatusCode } from '@opentelemetry/api';
import type { StepResult, ToolSet } from 'ai';
import { generateText, streamText } from 'ai';
import { getLogger } from '../../../../logger';
import type { StreamPart } from '../../artifacts/ArtifactParser';
import { isInternalToolResultArtifactData } from '../../artifacts/internal-artifacts';
import type { MidGenerationCompressor } from '../../compression/MidGenerationCompressor';
import { emitWebhookEventFireAndForget } from '../../services/WebhookDeliveryService';
import { agentSessionManager } from '../../session/AgentSession';
import { getStreamHelper } from '../../stream/stream-registry';
import { extractTextFromParts } from '../../utils/message-parts';
import {
  buildStrippedPartsNote,
  stripIncompatibleOfficeParts,
} from '../../utils/model-file-support';
import { setSpanWithError, tracer } from '../../utils/tracer';
import type { AgentRunContext, ResolvedGenerationResponse } from '../agent-types';
import { hasToolCallWithPrefix, resolveGenerationResponse } from '../agent-types';
import { enforceOutputContract, resolveContractToolChoice } from '../output-contract';
import { handleStreamGeneration } from '../streaming/stream-handler';
import { V1_BREAKDOWN_SCHEMA } from '../versions/v1/PromptConfig';
import { handlePrepareStepCompression, handleStopWhenConditions } from './ai-sdk-callbacks';
import { attachPromptCaching } from './caching-actuator';
import { setupCompression } from './compression';
import { buildConversationHistory, buildInitialMessages } from './conversation-history';
import { configureModelSettings } from './model-config';
import { formatFinalResponse } from './response-formatting';
import { buildDataComponentsSchema } from './schema-builder';
import { configureStructuredOutput } from './structured-output';
import { getClientCurrentTime } from './system-prompt';
import { loadToolsAndPrompts } from './tool-loading';

const logger = getLogger('Agent');

export function setupGenerationContext(
  ctx: AgentRunContext,
  runtimeContext?: {
    contextId: string;
    metadata: {
      conversationId: string;
      threadId: string;
      taskId: string;
      streamRequestId: string;
      apiKey?: string;
    };
  }
): { contextId: string; taskId: string; streamRequestId: string; sessionId: string } {
  const contextId = runtimeContext?.contextId || 'default';
  const taskId = runtimeContext?.metadata?.taskId || 'unknown';
  const streamRequestId = runtimeContext?.metadata?.streamRequestId;
  const sessionId = streamRequestId || 'fallback-session';

  ctx.streamRequestId = streamRequestId;
  ctx.streamHelper = streamRequestId ? getStreamHelper(streamRequestId) : undefined;

  if (streamRequestId && ctx.artifactComponents.length > 0) {
    agentSessionManager.updateArtifactComponents(streamRequestId, ctx.artifactComponents);
  }

  const conversationId = runtimeContext?.metadata?.conversationId;
  if (conversationId) {
    ctx.conversationId = conversationId;
  }

  return { contextId, taskId, streamRequestId: streamRequestId ?? '', sessionId };
}

export function buildBaseGenerationConfig(
  ctx: AgentRunContext,
  modelSettings: Record<string, unknown>,
  messages: unknown[],
  sanitizedTools: ToolSet,
  compressor: MidGenerationCompressor | null,
  originalMessageCount: number,
  timeoutMs: number,
  toolChoice: 'auto' | 'required' = 'auto',
  phase?: string
): Record<string, unknown> {
  return {
    ...modelSettings,
    toolChoice,
    messages,
    tools: sanitizedTools,
    prepareStep: async ({
      messages: stepMessages,
      steps,
    }: {
      messages: unknown[];
      steps: Array<{ usage: { inputTokens?: number; outputTokens?: number } }>;
    }) => {
      return await handlePrepareStepCompression(
        stepMessages,
        steps,
        compressor,
        originalMessageCount
      );
    },
    stopWhen: async ({ steps }: { steps: unknown[] }) => {
      return await handleStopWhenConditions(ctx, steps);
    },
    experimental_telemetry: buildTelemetryConfig(ctx, phase),
    abortSignal: AbortSignal.timeout(timeoutMs),
  };
}

export function buildTelemetryConfig(ctx: AgentRunContext, phase?: string): object {
  return {
    isEnabled: true,
    functionId: ctx.config.id,
    recordInputs: true,
    recordOutputs: true,
    metadata: {
      ...(phase && { phase }),
      tenantId: ctx.config.tenantId,
      projectId: ctx.config.projectId,
      agentId: ctx.config.agentId,
      subAgentId: ctx.config.id,
      subAgentName: ctx.config.name,
      generationType: GENERATION_TYPES.SUB_AGENT_GENERATION,
      ...(ctx.conversationId && { conversationId: ctx.conversationId }),
    },
  };
}

export function computeGenerationType(
  parts: Array<{ kind?: string }> | undefined | null,
  hasObject: boolean
): 'text_generation' | 'object_generation' | 'mixed_generation' {
  const hasText = (parts || []).some((p) => p?.kind === 'text');
  if (hasText && hasObject) return 'mixed_generation';
  if (hasObject) return 'object_generation';
  return 'text_generation';
}

export function buildStructuredSuccessText(response: ResolvedGenerationResponse): string {
  const prelude = response.text?.trim();
  const json = JSON.stringify(response.output, null, 2);
  if (!prelude) return json;
  if (preludeEqualsOutput(prelude, response.output)) return json;
  return `${prelude}\n\n${json}`;
}

function preludeEqualsOutput(prelude: string, output: unknown): boolean {
  try {
    const parsed = JSON.parse(prelude);
    // Canonicalise key order before comparing — two objects with identical content but different
    // key order (possible when the model's prelude text and the SDK's parsed output take
    // different serialization paths) would otherwise compare unequal and produce a duplicated
    // prelude in the rendered response.
    return canonicalJsonString(parsed) === canonicalJsonString(output);
  } catch {
    return false;
  }
}

function canonicalJsonString(value: unknown): string {
  return JSON.stringify(sortObjectKeysDeep(value));
}

function sortObjectKeysDeep(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(sortObjectKeysDeep);
  return Object.keys(value as Record<string, unknown>)
    .sort()
    .reduce<Record<string, unknown>>((acc, key) => {
      acc[key] = sortObjectKeysDeep((value as Record<string, unknown>)[key]);
      return acc;
    }, {});
}

export function selectStructuredFallbackText(response: ResolvedGenerationResponse): string {
  if (response.text) return response.text;
  const stepText = response.steps
    ?.map((s: StepResult<ToolSet> | undefined) => s?.text)
    .filter((t): t is string => Boolean(t))
    .join('\n\n');
  return stepText || '';
}

type EventPart = {
  type: 'text' | 'data_component' | 'data_artifact';
  content?: string;
  data?: unknown;
};

export function mapPartsToEventParts(
  parts: Array<{ kind?: string; text?: string; data?: unknown } | StreamPart> | undefined | null
): Array<EventPart> {
  return (parts || []).flatMap((part): EventPart[] => {
    if (part.kind === 'text') {
      return [{ type: 'text' as const, content: (part as StreamPart).text ?? '' }];
    }
    if (part.kind === 'data') {
      const data = (part as StreamPart).data as
        | { artifactId?: unknown; toolCallId?: unknown }
        | undefined;
      // Internal tool_result artifacts are model-facing only — strip from the
      // end-user event stream. They remain in the ledger and model history.
      // See SPEC 2026-05-30-internal-compressed-artifact-suppression (D1–D3).
      if (isInternalToolResultArtifactData(data)) {
        logger.debug(
          { artifactId: data?.artifactId, op: 'mapPartsToEventParts' },
          'Suppressed internal tool_result artifact from end-user event stream'
        );
        return [];
      }
      const isArtifact = Boolean(data?.artifactId && data?.toolCallId);
      return [
        {
          type: isArtifact ? ('data_artifact' as const) : ('data_component' as const),
          data: (part as StreamPart).data,
        },
      ];
    }
    logger.warn(
      { kind: part.kind, op: 'mapPartsToEventParts' },
      'unknown part kind — mapping to empty text part'
    );
    return [{ type: 'text' as const, content: '' }];
  });
}

export function resolveTextResponseAndWarn({
  response,
  hasStructuredOutput,
  hasTransferToolCall,
  logger: log,
  warnContext,
}: {
  response: ResolvedGenerationResponse;
  hasStructuredOutput: boolean;
  hasTransferToolCall: boolean;
  logger: {
    warn: (obj: Record<string, unknown>, msg: string) => void;
  };
  warnContext: Record<string, unknown>;
}): string {
  if (hasStructuredOutput && response.output) {
    return buildStructuredSuccessText(response);
  }
  if (hasTransferToolCall) {
    return response.steps?.[response.steps.length - 1]?.text || '';
  }
  if (hasStructuredOutput) {
    log.warn(warnContext, 'Structured output expected but not produced; surfacing fallback text');
    return selectStructuredFallbackText(response);
  }
  return response.text || '';
}

function emitGenerationError(ctx: AgentRunContext, reason: string): void {
  const resolvedRef = ctx.executionContext?.resolvedRef;
  if (resolvedRef && ctx.conversationId) {
    const prefetchedDestinations = ctx.streamRequestId
      ? agentSessionManager.getPrefetchedDestinations(ctx.streamRequestId)
      : undefined;
    const userProperties = ctx.streamRequestId
      ? (agentSessionManager.getConversationUserProperties(ctx.streamRequestId) ?? null)
      : null;
    const properties = ctx.streamRequestId
      ? (agentSessionManager.getConversationProperties(ctx.streamRequestId) ?? null)
      : null;
    emitWebhookEventFireAndForget(
      {
        tenantId: ctx.executionContext.tenantId,
        projectId: ctx.executionContext.projectId,
        agentId: ctx.config.agentId,
        agentName: ctx.config.agentName,
        resolvedRef,
        eventType: 'conversation.generation.error',
        data: { conversation: { id: ctx.conversationId, userProperties, properties }, reason },
        prefetchedDestinations,
      },
      'generation-error'
    );
  }
}

export function flushDeferredToolErrors(ctx: AgentRunContext): void {
  const deferredToolErrors = ctx.deferredToolErrors;
  const mcpServerSuccesses = ctx.mcpServerSuccesses;
  if (!deferredToolErrors || deferredToolErrors.length === 0) return;

  const resolvedRef = ctx.executionContext?.resolvedRef;
  if (!resolvedRef || !ctx.conversationId) {
    ctx.deferredToolErrors = [];
    ctx.mcpServerSuccesses = new Set();
    return;
  }

  const errorsToEmit = deferredToolErrors.filter((err) => {
    if (!err.mcpServerId) return true;
    return !mcpServerSuccesses.has(err.mcpServerId);
  });

  const suppressedCount = deferredToolErrors.length - errorsToEmit.length;
  if (suppressedCount > 0) {
    logger.info(
      {
        conversationId: ctx.conversationId,
        suppressedCount,
        emittedCount: errorsToEmit.length,
        serversWithSuccess: [...mcpServerSuccesses],
      },
      'Suppressed tool error webhooks for MCP servers that also had successful calls'
    );
  }

  const userProperties = ctx.streamRequestId
    ? (agentSessionManager.getConversationUserProperties(ctx.streamRequestId) ?? null)
    : null;
  const properties = ctx.streamRequestId
    ? (agentSessionManager.getConversationProperties(ctx.streamRequestId) ?? null)
    : null;

  for (const err of errorsToEmit) {
    emitWebhookEventFireAndForget(
      {
        tenantId: ctx.executionContext.tenantId,
        projectId: ctx.executionContext.projectId,
        agentId: ctx.config.agentId,
        agentName: ctx.config.agentName,
        resolvedRef,
        eventType: 'conversation.tool.error',
        data: {
          conversation: { id: ctx.conversationId, userProperties, properties },
          tool: { id: err.relationshipId, name: err.toolName },
          mcpServer: err.mcpServerName
            ? { id: err.mcpServerId, name: err.mcpServerName }
            : undefined,
          reason: err.reason,
        },
        prefetchedDestinations: err.prefetchedDestinations,
      },
      'tool-error'
    );
  }

  ctx.deferredToolErrors = [];
  ctx.mcpServerSuccesses = new Set();
}

export function handleGenerationError(ctx: AgentRunContext, error: unknown, span: Span): never {
  if (ctx.currentCompressor) {
    ctx.currentCompressor.fullCleanup();
  }
  ctx.currentCompressor = null;

  const errorToThrow = error instanceof Error ? error : new Error(String(error));
  logger.error(
    {
      errorMessage: errorToThrow.message,
      errorStack: errorToThrow.stack,
      errorName: errorToThrow.name,
    },
    'Generation error in Agent'
  );
  setSpanWithError(span, errorToThrow);
  span.end();

  emitGenerationError(ctx, errorToThrow.message);
  flushDeferredToolErrors(ctx);

  throw errorToThrow;
}

export async function runGenerate(
  ctx: AgentRunContext,
  userParts: Part[],
  runtimeContext?: {
    contextId: string;
    metadata: {
      conversationId: string;
      threadId: string;
      taskId: string;
      streamRequestId: string;
      apiKey?: string;
    };
  },
  options?: { schemaOnlyTools?: boolean }
): Promise<ResolvedGenerationResponse> {
  const textParts = extractTextFromParts(userParts);
  const dataParts = userParts.filter(
    (part): part is DataPart => part.kind === 'data' && part.data != null
  );
  const dataContext =
    dataParts.length > 0
      ? dataParts
          .map((part) => {
            const metadata = part.metadata as Record<string, unknown> | undefined;
            const source = metadata?.source ? ` (source: ${metadata.source})` : '';
            return `\n\n<structured_data${source}>\n${JSON.stringify(part.data, null, 2)}\n</structured_data>`;
          })
          .join('')
      : '';
  const userMessage = `${textParts}${dataContext}`;
  const fileParts = userParts.filter((part): part is FilePart => part.kind === 'file');
  const conversationIdForSpan = runtimeContext?.metadata?.conversationId;

  return tracer.startActiveSpan(
    'agent.generate',
    {
      attributes: {
        'subAgent.id': ctx.config.id,
        'subAgent.name': ctx.config.name,
        'tenant.id': ctx.config.tenantId,
        'project.id': ctx.config.projectId,
        'agent.id': ctx.config.agentId,
        'agent.name': ctx.config.agentName,
        ...(conversationIdForSpan ? { 'conversation.id': conversationIdForSpan } : {}),
      },
    },
    async (span) => {
      const { contextId, taskId, streamRequestId, sessionId } = setupGenerationContext(
        ctx,
        runtimeContext
      );

      try {
        const {
          systemPrompt,
          sanitizedTools,
          contextBreakdown: initialContextBreakdown,
          artifactsMessage,
        } = await loadToolsAndPrompts(ctx, sessionId, streamRequestId || undefined, runtimeContext);

        const { conversationHistory, conversationHistorySegments, contextBreakdown } =
          await buildConversationHistory(
            ctx,
            contextId,
            taskId,
            userMessage,
            streamRequestId || undefined,
            initialContextBreakdown
          );

        const breakdownAttributes: Record<string, number> = {};
        for (const componentDef of V1_BREAKDOWN_SCHEMA) {
          breakdownAttributes[componentDef.spanAttribute] =
            contextBreakdown.components[componentDef.key] ?? 0;
        }
        breakdownAttributes['context.breakdown.total_tokens'] = contextBreakdown.total;
        span.setAttributes(breakdownAttributes);

        const {
          primaryModelSettings,
          modelSettings,
          hasStructuredOutput,
          hasContractEnforcement,
          timeoutMs,
        } = configureModelSettings(ctx);

        const contractToolChoice = resolveContractToolChoice({
          resolvedAllowText: ctx.resolvedAllowText,
          hasStructuredOutput,
          hasArtifactComponents: Boolean(ctx.config.artifactComponents?.length),
        });

        const resolvedModelId = primaryModelSettings.model ?? '';
        const { compatible: compatibleFileParts, stripped } = stripIncompatibleOfficeParts(
          fileParts,
          resolvedModelId
        );

        let effectiveUserMessage = userMessage;
        if (stripped.length > 0) {
          const note = buildStrippedPartsNote(stripped);
          effectiveUserMessage = `${userMessage}\n\n${note}`;
          logger.warn(
            {
              agentId: ctx.config.agentId,
              modelId: primaryModelSettings.model,
              strippedParts: stripped,
            },
            'Stripped incompatible office document parts before generation'
          );
          span.setAttribute('input.stripped_file_count', stripped.length);
        }

        // Inject the per-request client time into the (uncached) current user message rather than
        // the cached system block, so the system prefix stays byte-stable across turns. Call-only:
        // effectiveUserMessage is not persisted, so this never leaks into future conversation history.
        const clientCurrentTime = getClientCurrentTime(ctx);
        if (clientCurrentTime) {
          effectiveUserMessage = `${effectiveUserMessage}\n\n<current_time>\nThe current time for the user is: ${clientCurrentTime}\n</current_time>`;
        }

        const inlinePdfFileCount = compatibleFileParts.filter(
          (part) => part.file.mimeType?.toLowerCase().startsWith('application/pdf') === true
        ).length;
        span.setAttributes({
          'input.file_count': compatibleFileParts.length,
          'input.pdf_file_count': inlinePdfFileCount,
        });
        let response: ResolvedGenerationResponse;

        const toolsForLlm = options?.schemaOnlyTools
          ? Object.fromEntries(
              Object.entries(sanitizedTools).map(([k, v]) => [k, { ...v, execute: undefined }])
            )
          : sanitizedTools;

        let dataComponentsSchema: z.ZodType<any> | null = null;
        if (hasStructuredOutput) {
          try {
            dataComponentsSchema = buildDataComponentsSchema(ctx);
          } catch (err) {
            logger.error(
              { err },
              'Failed to build data components schema — continuing without structured output'
            );
          }
        }

        const structuredOutput = dataComponentsSchema
          ? await configureStructuredOutput(
              resolvedModelId,
              z.object({ dataComponents: z.array(dataComponentsSchema) }),
              modelSettings
            )
          : undefined;
        const generationSystemPrompt = structuredOutput?.finalAnswerInstruction
          ? `${systemPrompt}

${structuredOutput.finalAnswerInstruction}`
          : systemPrompt;
        const messages = await buildInitialMessages(
          generationSystemPrompt,
          conversationHistory,
          effectiveUserMessage,
          compatibleFileParts,
          artifactsMessage,
          conversationHistorySegments
        );

        const { originalMessageCount, compressor } = setupCompression(
          ctx,
          messages,
          sessionId,
          contextId,
          primaryModelSettings
        );

        const streamConfig = {
          ...modelSettings,
          toolChoice: contractToolChoice,
        };

        const shouldStream = ctx.isDelegatedAgent ? undefined : ctx.streamHelper;

        const baseConfig = buildBaseGenerationConfig(
          ctx,
          streamConfig,
          messages,
          toolsForLlm,
          compressor,
          originalMessageCount,
          timeoutMs,
          contractToolChoice,
          structuredOutput ? 'structured_generation' : undefined
        );

        const generationConfig = structuredOutput
          ? {
              ...baseConfig,
              output: structuredOutput.output,
              providerOptions: structuredOutput.providerOptions,
            }
          : baseConfig;

        const cachedGenerationConfig = attachPromptCaching(
          generationConfig as Record<string, unknown>,
          primaryModelSettings
        );

        const structuredStreamMode = structuredOutput?.streamMode ?? false;
        logger.info(
          {
            hasStructuredOutput,
            structuredStreamMode,
            shouldStream,
          },
          'Starting generation'
        );

        let rawResponse: Record<string, unknown> | ResolvedGenerationResponse;
        if (shouldStream) {
          const streamResult = streamText(
            cachedGenerationConfig as Parameters<typeof streamText>[0]
          );
          rawResponse = await handleStreamGeneration(
            ctx,
            streamResult,
            sessionId,
            contextId,
            structuredStreamMode
          );
        } else {
          rawResponse = (await generateText(
            cachedGenerationConfig as Parameters<typeof generateText>[0]
          )) as unknown as Record<string, unknown>;
        }

        logger.info(
          {
            hasOutput: !!rawResponse.output,
            dataComponentsCount:
              (rawResponse.output as { dataComponents?: unknown[] } | undefined)?.dataComponents
                ?.length ?? 0,
            finishReason: rawResponse.finishReason,
          },
          'Generation completed'
        );

        response = await resolveGenerationResponse(rawResponse as Record<string, unknown>);

        if (hasStructuredOutput && response.output) {
          response.object = response.output;

          logger.info(
            {
              dataComponentsCount: response.output?.dataComponents?.length || 0,
              dataComponentNames: response.output?.dataComponents?.map((dc: any) => dc.name) || [],
            },
            'Processing response with data components'
          );
        }

        const hasTransferToolCall = hasToolCallWithPrefix(TRANSFER_TOOL_PREFIX)(response);
        const textResponse = resolveTextResponseAndWarn({
          response,
          hasStructuredOutput,
          hasTransferToolCall,
          logger,
          warnContext: {
            agentId: ctx.config.agentId,
            conversationId: conversationIdForSpan,
            finishReason: response.finishReason,
          },
        });

        enforceOutputContract({
          ctx,
          response,
          hasStructuredOutput,
          hasContractEnforcement,
          textResponse,
          span,
          logger,
        });

        const actualInputTokens = response.totalUsage?.inputTokens ?? response.usage?.inputTokens;
        if (actualInputTokens != null) {
          span.setAttribute(SPAN_KEYS.CONTEXT_BREAKDOWN_ACTUAL_INPUT_TOKENS, actualInputTokens);
        }

        const isTimeoutAbort = response.finishReason === 'other';

        if (isTimeoutAbort) {
          const timeoutError = new Error(`Generation terminated by timeout/abort signal`);

          logger.warn(
            {
              finishReason: response.finishReason,
              conversationId: conversationIdForSpan,
            },
            'Generation terminated by timeout/abort signal'
          );

          span.setAttributes({
            [SPAN_KEYS.GENERATION_TIMEOUT_MS]: timeoutMs,
          });
          setSpanWithError(span, timeoutError);

          emitGenerationError(ctx, 'Generation terminated by timeout/abort signal');
        } else {
          span.setStatus({ code: SpanStatusCode.OK });
        }

        span.end();

        const formattedResponse = await formatFinalResponse(
          ctx,
          response,
          textResponse,
          sessionId,
          contextId
        );

        if (streamRequestId) {
          const generationType = computeGenerationType(
            formattedResponse.formattedContent?.parts,
            !!response.object
          );

          agentSessionManager.recordEvent(
            streamRequestId,
            SESSION_EVENT_AGENT_GENERATE,
            ctx.config.id,
            {
              parts: mapPartsToEventParts(formattedResponse.formattedContent?.parts),
              generationType,
            }
          );
        }

        if (compressor) {
          compressor.fullCleanup();
        }
        ctx.currentCompressor = null;

        flushDeferredToolErrors(ctx);

        return formattedResponse;
      } catch (error) {
        handleGenerationError(ctx, error, span);
      }
    }
  );
}
