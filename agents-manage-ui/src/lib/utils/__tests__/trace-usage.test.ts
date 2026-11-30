import { describe, expect, it } from 'vitest';
import { SPAN_KEYS } from '@/constants/signoz';
import {
  formatCostUsd,
  formatTokenCount,
  resolveCacheUsage,
  type SpanData,
} from '@/lib/utils/trace-usage';

const SK = SPAN_KEYS;

describe('formatCostUsd', () => {
  it('uses 6 decimals below $0.01', () => {
    expect(formatCostUsd(0.000123)).toBe('$0.000123');
  });
  it('uses 4 decimals at or above $0.01', () => {
    expect(formatCostUsd(0.0454)).toBe('$0.0454');
    expect(formatCostUsd(1.5)).toBe('$1.5000');
  });
});

describe('formatTokenCount', () => {
  it('formats millions and thousands compactly, small counts in full', () => {
    expect(formatTokenCount(2_500_000)).toBe('2.50M');
    expect(formatTokenCount(21_508)).toBe('21.5K');
    expect(formatTokenCount(74)).toBe('74');
  });
});

describe('resolveCacheUsage', () => {
  const cacheWriteSpan: SpanData = {
    [SK.GEN_AI_USAGE_INPUT_TOKENS]: 17335,
    [SK.GEN_AI_USAGE_OUTPUT_TOKENS]: 74,
    [SK.GEN_AI_COST_ESTIMATED_USD]: 0.0660795,
    [SK.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS]: 0,
    [SK.GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS]: 17286,
    [SK.CACHE_INTENT_MARKER_COUNT]: 1,
    [SK.CACHE_INTENT_PREFIX_SIGNATURE]: 'e3434e79df',
  };

  it('prefers raw span values over dropped list-query item fields', () => {
    const usage = resolveCacheUsage({
      item: { inputTokens: 0, outputTokens: 0, cacheMarkerCount: 0 },
      spanData: cacheWriteSpan,
    });
    expect(usage.inputTokens).toBe(17335);
    expect(usage.outputTokens).toBe(74);
    expect(usage.costUsd).toBe(0.0660795);
    expect(usage.cacheRead).toBe(0);
    expect(usage.cacheWrite).toBe(17286);
    expect(usage.markerCount).toBe(1);
    expect(usage.prefixSignature).toBe('e3434e79df');
  });

  it('keeps item token counts when raw cache attributes are absent', () => {
    const usage = resolveCacheUsage({
      item: { cacheReadTokens: 500, cacheCreationTokens: 100 },
      spanData: { [SK.GEN_AI_USAGE_INPUT_TOKENS]: 1000 },
    });
    expect(usage.cacheRead).toBe(500);
    expect(usage.cacheWrite).toBe(100);
  });
});
