import { ModelFactory, type ModelSettings } from '@inkeep/agents-core';
import { getLogger } from '../../../../logger';
import { isPromptCachingEnabled } from './caching-config';

const logger = getLogger('caching-actuator');

type ProviderOptionsBag = Record<string, unknown>;

type CacheableMessage = {
  role?: unknown;
  providerOptions?: ProviderOptionsBag;
  [key: string]: unknown;
};

type CacheableConfig = {
  providerOptions?: ProviderOptionsBag;
  messages?: CacheableMessage[];
  [key: string]: unknown;
};

/**
 * Internal, non-wire property set by buildInitialMessages on the most-recent conversation-history
 * content block. The actuator turns it into an Anthropic cacheControl marker (BP2) and strips it,
 * so it never reaches the provider. Kept here as the single source of truth shared with the prompt
 * builder.
 */
export const INKEEP_CACHE_BOUNDARY_PROP = '_inkeepCacheBoundary';

/**
 * Internal sentinel inserted into the assembled system prompt at the per-agent / per-conversation
 * boundary (R3). buildInitialMessages splits on it to emit the system as two consecutive system
 * messages — Sub-block A (per-agent stable, BP1) and Sub-block B+C (app context + agent/sub-agent
 * prompts) — so the stable prefix caches across an agent's conversations. The sentinel is removed
 * by the split and never reaches the wire.
 */
export const SYSTEM_CACHE_BOUNDARY_SENTINEL = '<<<INKEEP_SYSTEM_CACHE_BOUNDARY>>>';

const CACHE_MARKERS = {
  anthropic: { option: 'cacheControl', value: { type: 'ephemeral' } },
  openai: { option: 'promptCacheBreakpoint', value: { mode: 'explicit' } },
} as const;

type CacheMarkerProvider = keyof typeof CACHE_MARKERS;

const GPT_6_MODEL = /^gpt-6(?:[.-]|$)/;

function hasOlderOpenAIFallback(models: unknown): boolean {
  if (!Array.isArray(models)) return false;
  return models.some((model: unknown) => {
    if (typeof model !== 'string') return false;
    const modelId = model
      .trim()
      .toLowerCase()
      .replace(/^gateway\//, '');
    return (
      /^(?:openai\/|gpt-|o[1-9](?:[.-]|$))/.test(modelId) &&
      !GPT_6_MODEL.test(modelId.replace(/^openai\//, ''))
    );
  });
}

function withCacheMarker<T extends { providerOptions?: ProviderOptionsBag }>(
  obj: T,
  provider: CacheMarkerProvider
): T {
  const { option, value } = CACHE_MARKERS[provider];
  const providerOptions = obj.providerOptions ?? {};
  const options = (providerOptions[provider] as ProviderOptionsBag | undefined) ?? {};
  return {
    ...obj,
    providerOptions: {
      ...providerOptions,
      [provider]: { ...options, [option]: options[option] ?? value },
    },
  };
}

function processMessages(
  messages: CacheableMessage[],
  markDirectAnthropic: boolean,
  stableSystemProvider: CacheMarkerProvider | undefined
): { messages: CacheableMessage[]; changed: boolean } {
  let changed = false;
  const out = messages.map((msg, index) => {
    if (msg.role === 'system') {
      const provider = markDirectAnthropic ? 'anthropic' : stableSystemProvider;
      if (provider && (markDirectAnthropic || index === 0)) {
        changed = true;
        return withCacheMarker(msg, provider);
      }
      return msg;
    }
    if (Array.isArray(msg.content)) {
      let msgChanged = false;
      const content = (msg.content as unknown[]).map((part) => {
        if (part && typeof part === 'object' && INKEEP_CACHE_BOUNDARY_PROP in part) {
          msgChanged = true;
          const { [INKEEP_CACHE_BOUNDARY_PROP]: _drop, ...rest } = part as Record<string, unknown>;
          return markDirectAnthropic
            ? withCacheMarker(rest as { providerOptions?: ProviderOptionsBag }, 'anthropic')
            : rest;
        }
        return part;
      });
      if (msgChanged) {
        changed = true;
        return { ...msg, content };
      }
      return msg;
    }
    return msg;
  });
  return changed ? { messages: out, changed: true } : { messages, changed: false };
}

function mergeLeadingSystemMessages(messages: CacheableMessage[]): CacheableMessage[] {
  let count = 0;
  while (count < messages.length && messages[count]?.role === 'system') count++;
  if (count <= 1) return messages;
  const mergedContent = messages
    .slice(0, count)
    .map((m) => (typeof m.content === 'string' ? m.content : ''))
    .join('');
  return [{ role: 'system', content: mergedContent }, ...messages.slice(count)];
}

export function attachPromptCaching<T extends CacheableConfig>(
  config: T,
  modelSettings: ModelSettings
): T {
  const enabled = isPromptCachingEnabled();
  let routesViaGateway = ModelFactory.shouldRouteViaGateway(modelSettings);

  const modelString = modelSettings.model?.trim();
  let provider = '';
  let modelName = '';
  if (modelString) {
    try {
      const parsed = ModelFactory.parseModelString(modelString);
      provider = parsed.provider;
      modelName = parsed.modelName;
      if (provider === 'gateway') {
        routesViaGateway = true;
        [provider = '', modelName = ''] = modelName.split('/', 2);
      }
    } catch (error) {
      // An unparseable model string (e.g. missing the `provider/` prefix) silently opts the call out
      // of prompt caching (provider !== 'anthropic'). Log it so a misconfigured model is visible
      // rather than a mysterious cache miss.
      provider = '';
      logger.warn(
        { modelString, error },
        'parseModelString failed; prompt caching disabled for this call'
      );
    }
  }

  const markDirectAnthropic = enabled && !routesViaGateway && provider === 'anthropic';
  const gateway = config.providerOptions?.gateway as ProviderOptionsBag | undefined;
  const canMarkStableSystem =
    enabled && config.messages?.[0]?.role === 'system' && config.messages[1]?.role === 'system';

  let stableSystemProvider: CacheMarkerProvider | undefined;
  if (canMarkStableSystem) {
    if (routesViaGateway && provider === 'anthropic') {
      stableSystemProvider = 'anthropic';
    } else if (provider === 'openai' && GPT_6_MODEL.test(modelName)) {
      const openai = config.providerOptions?.openai as
        | { promptCacheOptions?: { mode?: string } }
        | undefined;
      if (
        !modelSettings.providerOptions?.baseUrl &&
        !modelSettings.providerOptions?.baseURL &&
        openai?.promptCacheOptions?.mode !== 'explicit' &&
        (!routesViaGateway || !hasOlderOpenAIFallback(gateway?.models))
      ) {
        stableSystemProvider = 'openai';
      }
    }
  }

  const baseMessages =
    !markDirectAnthropic && !stableSystemProvider && config.messages?.length
      ? mergeLeadingSystemMessages(config.messages)
      : config.messages;
  const mergedSystem = baseMessages !== config.messages;

  let result: T = config;
  if (baseMessages?.length) {
    const processed = processMessages(baseMessages, markDirectAnthropic, stableSystemProvider);
    if (processed.changed || mergedSystem) {
      result = { ...config, messages: processed.messages };
    }
  }

  if (enabled && routesViaGateway) {
    const providerOptions = result.providerOptions ?? {};
    result = {
      ...result,
      providerOptions: {
        ...providerOptions,
        gateway: {
          ...gateway,
          caching: gateway?.caching ?? 'auto',
        },
      },
    };
  }

  return result;
}
