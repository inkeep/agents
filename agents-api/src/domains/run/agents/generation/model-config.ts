import { ModelFactory, type ModelSettings } from '@inkeep/agents-core';
import { getLogger } from '../../../../logger';
import {
  AGENT_EXECUTION_MAX_GENERATION_STEPS,
  LLM_GENERATION_FIRST_CALL_TIMEOUT_MS_STREAMING,
  LLM_GENERATION_MAX_ALLOWED_TIMEOUT_MS,
} from '../../constants/execution-limits';
import type { AgentConfig, AgentRunContext } from '../agent-types';
import { validateModel } from '../agent-types';
import { deriveContractEnforcement } from '../output-contract';

const logger = getLogger('Agent');

export function getMaxGenerationSteps(config: AgentConfig): number {
  return config.stopWhen?.stepCountIs ?? AGENT_EXECUTION_MAX_GENERATION_STEPS;
}

export function getPrimaryModel(config: AgentConfig): ModelSettings {
  if (!config.models?.base) {
    throw new Error(
      'Base model configuration is required. Please configure models at the project level.'
    );
  }
  return {
    ...config.models.base,
    model: validateModel(config.models.base.model, 'Base'),
  };
}

export function getStructuredOutputModel(config: AgentConfig): ModelSettings {
  if (!config.models) {
    throw new Error(
      'Model configuration is required. Please configure models at the project level.'
    );
  }

  const structuredConfig = config.models.structuredOutput;
  const baseConfig = config.models.base;

  if (structuredConfig) {
    return {
      ...structuredConfig,
      model: validateModel(structuredConfig.model, 'Structured output'),
    };
  }

  if (!baseConfig) {
    throw new Error(
      'Base model configuration is required for structured output fallback. Please configure models at the project level.'
    );
  }
  return {
    ...baseConfig,
    model: validateModel(baseConfig.model, 'Base (fallback for structured output)'),
  };
}

export function getSummarizerModel(config: AgentConfig): ModelSettings {
  if (!config.models) {
    throw new Error(
      'Model configuration is required. Please configure models at the project level.'
    );
  }

  const summarizerConfig = config.models.summarizer;
  const baseConfig = config.models.base;

  if (summarizerConfig) {
    return {
      ...summarizerConfig,
      model: validateModel(summarizerConfig.model, 'Summarizer'),
    };
  }

  if (!baseConfig) {
    throw new Error(
      'Base model configuration is required for summarizer fallback. Please configure models at the project level.'
    );
  }
  return {
    ...baseConfig,
    model: validateModel(baseConfig.model, 'Base (fallback for summarizer)'),
  };
}

/**
 * G1 predicate: structured generation runs when data components are declared OR
 * (resolvedAllowText === false AND artifact components exist) — FR13/D-L. Shared by
 * configureModelSettings and the system-prompt builder so the prompt's artifact
 * representation can't diverge from the generation mode.
 */
export function computeHasStructuredOutput(ctx: AgentRunContext): boolean {
  return Boolean(
    (ctx.config.dataComponents && ctx.config.dataComponents.length > 0) ||
      (ctx.resolvedAllowText === false && ctx.artifactComponents.length > 0)
  );
}

export function configureModelSettings(ctx: AgentRunContext): {
  primaryModelSettings: ModelSettings;
  modelSettings: ReturnType<typeof ModelFactory.prepareGenerationConfig>;
  hasStructuredOutput: boolean;
  hasContractEnforcement: boolean;
  timeoutMs: number;
} {
  const hasStructuredOutput = computeHasStructuredOutput(ctx);

  const hasContractEnforcement = deriveContractEnforcement({
    outputContract: ctx.config.outputContract,
    resolvedAllowText: ctx.resolvedAllowText,
    hasStructuredOutput,
  });

  const primaryModelSettings = hasStructuredOutput
    ? getStructuredOutputModel(ctx.config)
    : getPrimaryModel(ctx.config);
  const modelSettings = ModelFactory.prepareGenerationConfig(primaryModelSettings);

  const configuredTimeout = modelSettings.maxDuration
    ? Math.min(modelSettings.maxDuration * 1000, LLM_GENERATION_MAX_ALLOWED_TIMEOUT_MS)
    : LLM_GENERATION_FIRST_CALL_TIMEOUT_MS_STREAMING;

  const timeoutMs = Math.min(configuredTimeout, LLM_GENERATION_MAX_ALLOWED_TIMEOUT_MS);

  if (
    modelSettings.maxDuration &&
    modelSettings.maxDuration * 1000 > LLM_GENERATION_MAX_ALLOWED_TIMEOUT_MS
  ) {
    logger.warn(
      {
        requestedTimeout: modelSettings.maxDuration * 1000,
        appliedTimeout: timeoutMs,
        maxAllowed: LLM_GENERATION_MAX_ALLOWED_TIMEOUT_MS,
      },
      'Requested timeout exceeded maximum allowed, capping to 10 minutes'
    );
  }

  return {
    primaryModelSettings,
    modelSettings: { ...modelSettings, maxDuration: timeoutMs / 1000 },
    hasStructuredOutput,
    hasContractEnforcement,
    timeoutMs,
  };
}
