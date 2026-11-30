import { SPAN_KEYS } from '@/constants/signoz';

/** Raw span attribute bag as returned by `/api/traces/spans/[spanId]` (attribute name -> value). */
export type SpanData = Record<string, unknown> | undefined;

/** Read a numeric span attribute. Returns undefined when absent, empty, or non-numeric. */
function readSpanNumber(spanData: SpanData, key: string): number | undefined {
  const v = spanData?.[key];
  if (v == null || v === '') return undefined;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** Read a non-empty string span attribute, or undefined. */
function readSpanString(spanData: SpanData, key: string): string | undefined {
  const v = spanData?.[key];
  return typeof v === 'string' && v !== '' ? v : undefined;
}

/** Cost formatter shared across the timeline panel, timeline rows, and any cost surface. */
export function formatCostUsd(costUsd: number): string {
  return costUsd < 0.01 ? `$${costUsd.toFixed(6)}` : `$${costUsd.toFixed(4)}`;
}

/** Compact token-count formatter (1.2K / 3.4M) for aggregate stat surfaces. */
export function formatTokenCount(count: number): string {
  if (count >= 1_000_000) {
    return `${(count / 1_000_000).toFixed(2)}M`;
  }
  if (count >= 1_000) {
    return `${(count / 1_000).toFixed(1)}K`;
  }
  return count.toLocaleString();
}

/**
 * The subset of a timeline activity item the cache/usage resolver reads. Kept structural (rather
 * than importing the full ActivityItem) so this util stays decoupled and reusable from any caller.
 */
export interface CacheUsageItemFields {
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheMarkerCount?: number;
  cachePrefixSignature?: string;
}

export interface ResolvedCacheUsage {
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  costUsd: number | undefined;
  cacheRead: number | undefined;
  cacheWrite: number | undefined;
  markerCount: number | undefined;
  prefixSignature: string | undefined;
}

export function resolveCacheUsage({
  item,
  spanData,
}: {
  item: CacheUsageItemFields;
  spanData: SpanData;
}): ResolvedCacheUsage {
  const inputTokens =
    readSpanNumber(spanData, SPAN_KEYS.GEN_AI_USAGE_INPUT_TOKENS) ?? item.inputTokens;
  const outputTokens =
    readSpanNumber(spanData, SPAN_KEYS.GEN_AI_USAGE_OUTPUT_TOKENS) ?? item.outputTokens;
  const costUsd = readSpanNumber(spanData, SPAN_KEYS.GEN_AI_COST_ESTIMATED_USD) ?? item.costUsd;
  const cacheRead =
    readSpanNumber(spanData, SPAN_KEYS.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS) ??
    item.cacheReadTokens;
  const cacheWrite =
    readSpanNumber(spanData, SPAN_KEYS.GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS) ??
    item.cacheCreationTokens;
  const markerCount =
    readSpanNumber(spanData, SPAN_KEYS.CACHE_INTENT_MARKER_COUNT) ?? item.cacheMarkerCount;
  const prefixSignature =
    readSpanString(spanData, SPAN_KEYS.CACHE_INTENT_PREFIX_SIGNATURE) ?? item.cachePrefixSignature;

  return {
    inputTokens,
    outputTokens,
    costUsd,
    cacheRead,
    cacheWrite,
    markerCount,
    prefixSignature,
  };
}
