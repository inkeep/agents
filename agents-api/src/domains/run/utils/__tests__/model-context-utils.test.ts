import { createMockLoggerModule } from '@inkeep/agents-core/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCompressionConfigForModel, getModelContextWindow } from '../model-context-utils';

vi.mock('../../constants/execution-limits', async () => {
  const { executionLimitsDefaults } = await import('../../constants/execution-limits/defaults');
  return { ...executionLimitsDefaults, executionLimitsDefaults };
});

vi.mock('../../../../logger', () => createMockLoggerModule().module);

describe('getModelContextWindow', () => {
  it.each([
    ['openai/gpt-6.2-sol', 'gpt-6.2-sol', 922_000],
    ['gateway/openai/gpt-6.2-sol', 'gpt-6.2-sol', 922_000],
    ['openai/gpt-6.1-terra', 'gpt-6.1-terra', 922_000],
    ['gateway/openai/gpt-6-luna', 'gpt-6-luna', 922_000],
    ['anthropic/claude-opus-5-5', 'claude-opus-5-5', 1_000_000],
    ['anthropic/claude-sonnet-4-6', 'claude-sonnet-4-6', 1_000_000],
    ['anthropic/claude-sonnet-5-5', 'claude-sonnet-5-5', 1_000_000],
    ['anthropic/claude-haiku-5-5', 'claude-haiku-5-5', 1_000_000],
    ['gateway/anthropic/claude-opus-5.5', 'claude-opus-5.5', 1_000_000],
    ['gateway/anthropic/claude-sonnet-4.6', 'claude-sonnet-4.6', 1_000_000],
    ['gateway/anthropic/claude-sonnet-5.5', 'claude-sonnet-5.5', 1_000_000],
    ['gateway/anthropic/claude-haiku-5.5', 'claude-haiku-5.5', 1_000_000],
    ['  google/gemini-2.5-pro  ', 'gemini-2.5-pro', 1_048_576],
    ['gemini-2.5-flash', 'gemini-2.5-flash', 1_048_576],
    ['google/gemini-3.1-pro-preview', 'gemini-3.1-pro-preview', 1_048_576],
    ['google/gemini-3.5-flash-lite', 'gemini-3.5-flash-lite', 1_048_576],
    ['gateway/google/gemini-4-hydrogen', 'gemini-4-hydrogen', 1_048_576],
    ['google/gemini-4-neon', 'gemini-4-neon', 1_048_576],
    ['openai/gpt-5', 'gpt-5', 272_000],
    ['openai/gpt-5.2-pro', 'gpt-5.2-pro', 272_000],
    ['openai/gpt-4', 'gpt-4', 8_192],
    ['openai/gpt-5-2025-08-07', 'gpt-5-2025-08-07', 272_000],
    ['openai/gpt-4o', 'gpt-4o', 128_000],
    ['gpt-4o', 'gpt-4o', 128_000],
    ['anthropic/claude-opus-4-5', 'claude-opus-4-5', 200_000],
    ['anthropic/claude-opus-4-5-20251101', 'claude-opus-4-5-20251101', 200_000],
    ['openrouter/anthropic/claude-haiku-4-5', 'claude-haiku-4-5', 200_000],
  ])('uses the registered input limit for %s', (model, modelId, contextWindow) => {
    expect(getModelContextWindow({ model })).toEqual({
      modelId,
      contextWindow,
      hasValidContextWindow: true,
      source: 'model-input-limit',
    });
  });

  it.each([
    ['unknown-model-xyz', 'unknown-model-xyz'],
    ['provider/subprovider/model-name', 'model-name'],
    ['openai/gpt-6.2-sol-preview', 'gpt-6.2-sol-preview'],
    ['anthropic/claude-opus-4-', 'claude-opus-4-'],
    ['openai/GPT-4o', 'GPT-4o'],
  ])('falls back for the unregistered ID %s', (model, modelId) => {
    expect(getModelContextWindow({ model })).toEqual({
      modelId,
      contextWindow: 120_000,
      hasValidContextWindow: false,
      source: 'fallback',
    });
  });

  it.each([
    undefined,
    { model: '' },
    { model: '   ' },
  ])('falls back when the model ID is missing or blank (%j)', (modelSettings) => {
    expect(getModelContextWindow(modelSettings)).toMatchObject({
      contextWindow: 120_000,
      hasValidContextWindow: false,
      source: 'fallback',
    });
  });

  it.each([
    'openai/gpt-6.2-sol',
    'custom/my-model',
  ])('uses the configured override for %s', (model) => {
    expect(
      getModelContextWindow({
        model,
        providerOptions: { contextWindowSize: 150_000, temperature: 0.7 },
      })
    ).toEqual({
      modelId: model,
      contextWindow: 150_000,
      hasValidContextWindow: true,
      source: 'provider-options',
    });
  });

  it.each([
    0,
    -1_000,
    '100000',
  ])('uses the registered limit when the override is invalid (%j)', (contextWindowSize) => {
    expect(
      getModelContextWindow({ model: 'gpt-4o', providerOptions: { contextWindowSize } })
    ).toEqual({
      modelId: 'gpt-4o',
      contextWindow: 128_000,
      hasValidContextWindow: true,
      source: 'model-input-limit',
    });
  });
});

describe('getCompressionConfigForModel', () => {
  beforeEach(() => {
    vi.stubEnv('AGENTS_COMPRESSION_HARD_LIMIT', undefined);
    vi.stubEnv('AGENTS_COMPRESSION_SAFETY_BUFFER', undefined);
    vi.stubEnv('AGENTS_COMPRESSION_ENABLED', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ['openai/gpt-5', 244_800, 19_040],
    ['anthropic/claude-opus-4-5', 180_000, 14_000],
    ['gpt-4o', 115_200, 8_960],
  ])('sets model-specific compression thresholds for %s', (model, hardLimit, safetyBuffer) => {
    expect(getCompressionConfigForModel({ model })).toMatchObject({
      hardLimit,
      safetyBuffer,
      enabled: true,
      source: 'model-specific',
    });
  });

  describe.each([
    {
      modelSettings: { model: 'openai/gpt-6.2-sol' },
      modelContextInfo: {
        modelId: 'gpt-6.2-sol',
        contextWindow: 922_000,
        source: 'model-input-limit',
      },
    },
    {
      modelSettings: { model: 'google/gemini-2.5-pro' },
      modelContextInfo: {
        modelId: 'gemini-2.5-pro',
        contextWindow: 1_048_576,
        source: 'model-input-limit',
      },
    },
    {
      modelSettings: {
        model: 'custom/my-model',
        providerOptions: { contextWindowSize: 600_000 },
      },
      modelContextInfo: {
        modelId: 'custom/my-model',
        contextWindow: 600_000,
        source: 'provider-options',
      },
    },
  ])('compression for $modelSettings.model with a limit over 300,000 tokens', ({
    modelSettings,
    modelContextInfo,
  }) => {
    it.each([
      {
        mode: 'mid-generation',
        targetPercentage: undefined,
        hardLimit: 270_000,
        safetyBuffer: 21_000,
      },
      { mode: 'conversation', targetPercentage: 0.5, hardLimit: 150_000, safetyBuffer: 15_000 },
    ])('uses the capped $mode thresholds', ({ targetPercentage, hardLimit, safetyBuffer }) => {
      expect(getCompressionConfigForModel(modelSettings, targetPercentage)).toMatchObject({
        hardLimit,
        safetyBuffer,
        enabled: true,
        source: 'model-specific',
        modelContextInfo: { ...modelContextInfo, hasValidContextWindow: true },
      });
    });
  });

  it.each([
    [299_999, 269_999, 20_999],
    [300_000, 270_000, 21_000],
  ])('uses the configured budget for a limit of %i tokens', (contextWindowSize, hardLimit, safetyBuffer) => {
    expect(
      getCompressionConfigForModel({
        model: 'custom/my-model',
        providerOptions: { contextWindowSize },
      })
    ).toMatchObject({
      hardLimit,
      safetyBuffer,
      source: 'model-specific',
      modelContextInfo: { contextWindow: contextWindowSize },
    });
  });

  it('uses small-model compression thresholds for a configured limit of 50,000 tokens', () => {
    expect(
      getCompressionConfigForModel({
        model: 'custom/my-model',
        providerOptions: { contextWindowSize: 50_000 },
      })
    ).toMatchObject({
      hardLimit: 42_500,
      safetyBuffer: 5_000,
      source: 'model-specific',
    });
  });

  it('uses the requested target fraction for conversation compression below the cap', () => {
    expect(getCompressionConfigForModel({ model: 'openai/gpt-5' }, 0.5)).toMatchObject({
      hardLimit: 136_000,
      safetyBuffer: 13_600,
      source: 'model-specific',
    });
  });

  it('uses environment values for models without a registered input limit', () => {
    vi.stubEnv('AGENTS_COMPRESSION_HARD_LIMIT', '350000');
    vi.stubEnv('AGENTS_COMPRESSION_SAFETY_BUFFER', '25000');
    vi.stubEnv('AGENTS_COMPRESSION_ENABLED', 'true');

    expect(getCompressionConfigForModel({ model: 'unknown-model' })).toMatchObject({
      hardLimit: 350_000,
      safetyBuffer: 25_000,
      enabled: true,
      source: 'environment',
      modelContextInfo: { hasValidContextWindow: false, source: 'fallback' },
    });
  });

  it.each([
    undefined,
    { model: 'unknown-model' },
  ])('uses default compression thresholds without a known model (%j)', (modelSettings) => {
    expect(getCompressionConfigForModel(modelSettings)).toMatchObject({
      hardLimit: 120_000,
      safetyBuffer: 20_000,
      enabled: true,
      source: 'default',
      modelContextInfo: { hasValidContextWindow: false, source: 'fallback' },
    });
  });

  it('honors the compression enable flag for registered models', () => {
    vi.stubEnv('AGENTS_COMPRESSION_ENABLED', 'false');

    expect(getCompressionConfigForModel({ model: 'gpt-4o' }).enabled).toBe(false);
  });
});
