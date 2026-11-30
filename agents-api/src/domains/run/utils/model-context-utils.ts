import type { ModelSettings } from '@inkeep/agents-core';
import { getLogger } from '../../../logger';
import {
  COMPRESSION_HARD_LIMIT,
  COMPRESSION_SAFETY_BUFFER,
  executionLimitsDefaults,
} from '../constants/execution-limits';
import modelInputLimits from '../constants/model-input-limits.json' with { type: 'json' };

const logger = getLogger('ModelContextUtils');
const MAX_COMPRESSION_TOKEN_BUDGET = 300_000;

function getUnqualifiedModelId(model: string): string {
  return model.slice(model.lastIndexOf('/') + 1);
}

const inputTokenLimitsByModelId = new Map(
  Object.entries(modelInputLimits).map(([model, limit]) => [getUnqualifiedModelId(model), limit])
);

export interface ModelContextInfo {
  contextWindow: number | null;
  hasValidContextWindow: boolean;
  modelId: string;
  source: 'model-input-limit' | 'fallback' | 'provider-options';
}

export function getModelContextWindow(modelSettings?: ModelSettings): ModelContextInfo {
  const contextWindowSize = modelSettings?.providerOptions?.contextWindowSize;
  if (typeof contextWindowSize === 'number' && contextWindowSize > 0) {
    return {
      contextWindow: contextWindowSize,
      hasValidContextWindow: true,
      modelId: modelSettings?.model || 'custom',
      source: 'provider-options',
    };
  }

  const model = modelSettings?.model;
  const modelId = getUnqualifiedModelId(model?.trim() ?? '');
  const inputTokenLimit = inputTokenLimitsByModelId.get(modelId);
  if (inputTokenLimit !== undefined) {
    return {
      contextWindow: inputTokenLimit,
      hasValidContextWindow: true,
      modelId,
      source: 'model-input-limit',
    };
  }

  return {
    contextWindow: 120_000,
    hasValidContextWindow: false,
    modelId: modelId || model || 'unknown',
    source: 'fallback',
  };
}

function getMidGenerationThresholds(compressionTokenBudget: number) {
  return compressionTokenBudget < 100_000
    ? { threshold: 0.85, bufferPct: 0.1 }
    : { threshold: 0.9, bufferPct: 0.07 };
}

export function getCompressionConfigForModel(
  modelSettings?: ModelSettings,
  targetPercentage?: number
): {
  hardLimit: number;
  safetyBuffer: number;
  enabled: boolean;
  source: string;
  modelContextInfo: ModelContextInfo;
} {
  const modelContextInfo = getModelContextWindow(modelSettings);

  // Default values from environment or fallback
  const envHardLimit = parseInt(
    process.env.AGENTS_COMPRESSION_HARD_LIMIT || COMPRESSION_HARD_LIMIT.toString(),
    10
  );
  const envSafetyBuffer = parseInt(
    process.env.AGENTS_COMPRESSION_SAFETY_BUFFER || COMPRESSION_SAFETY_BUFFER.toString(),
    10
  );
  const envEnabledValue = process.env.AGENTS_COMPRESSION_ENABLED;
  const enabled =
    envEnabledValue !== undefined
      ? envEnabledValue !== 'false'
      : executionLimitsDefaults.COMPRESSION_ENABLED;

  if (modelContextInfo.hasValidContextWindow && modelContextInfo.contextWindow) {
    const compressionTokenBudget = Math.min(
      modelContextInfo.contextWindow,
      MAX_COMPRESSION_TOKEN_BUDGET
    );
    const { threshold, bufferPct } =
      targetPercentage !== undefined
        ? { threshold: targetPercentage, bufferPct: 0.05 }
        : getMidGenerationThresholds(compressionTokenBudget);
    const hardLimit = Math.floor(compressionTokenBudget * threshold);
    const safetyBuffer = Math.floor(compressionTokenBudget * bufferPct);
    logger.info(
      {
        modelId: modelContextInfo.modelId,
        contextWindow: modelContextInfo.contextWindow,
        compressionTokenBudget,
        hardLimit,
        safetyBuffer,
        triggerPoint: hardLimit - safetyBuffer,
      },
      'Using model-specific compression configuration'
    );

    return {
      hardLimit,
      safetyBuffer,
      enabled,
      source: 'model-specific',
      modelContextInfo,
    };
  }
  // Use environment variables or defaults
  const source = process.env.AGENTS_COMPRESSION_HARD_LIMIT ? 'environment' : 'default';

  logger.debug(
    {
      modelId: modelContextInfo.modelId,
      hardLimit: envHardLimit,
      safetyBuffer: envSafetyBuffer,
      source,
    },
    'Using fallback compression configuration'
  );

  return {
    hardLimit: envHardLimit,
    safetyBuffer: envSafetyBuffer,
    enabled,
    source,
    modelContextInfo,
  };
}
