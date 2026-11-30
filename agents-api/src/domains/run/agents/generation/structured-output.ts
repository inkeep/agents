import type { ModelFactory } from '@inkeep/agents-core';
import { Output } from 'ai';
import type { z } from 'zod';

const OPENAI_STRICT_STRING_FORMATS = new Set([
  'date-time',
  'time',
  'date',
  'duration',
  'email',
  'hostname',
  'ipv4',
  'ipv6',
  'uuid',
]);

const OPENAI_UNSUPPORTED_STRICT_KEYWORDS = [
  'default',
  'propertyNames',
  'oneOf',
  'not',
  'if',
  'then',
  'else',
  'dependentRequired',
  'dependentSchemas',
];

type SchemaNode = Record<string, unknown>;

function schemaContains(schema: unknown, matches: (node: SchemaNode) => boolean): boolean {
  if (schema === null || typeof schema !== 'object') return false;
  if (Array.isArray(schema)) return schema.some((child) => schemaContains(child, matches));

  const node = schema as SchemaNode;
  if (matches(node)) return true;

  const children = [node.items, node.anyOf, node.oneOf, node.allOf, node.contains];
  for (const entries of [node.properties, node.definitions, node.$defs]) {
    if (entries && typeof entries === 'object') children.push(...Object.values(entries));
  }
  return children.some((child) => schemaContains(child, matches));
}

function isOpenObject({ type, additionalProperties }: SchemaNode): boolean {
  const isObject = type === 'object' || (Array.isArray(type) && type.includes('object'));
  return isObject && additionalProperties !== false;
}

function requiresOpenAiBestEffort(node: SchemaNode): boolean {
  if (isOpenObject(node)) return true;
  if (typeof node.format === 'string' && !OPENAI_STRICT_STRING_FORMATS.has(node.format))
    return true;
  if (typeof node.pattern === 'string') {
    const patternOperators = node.pattern.replace(/\\.|\[(?:\\.|[^\]\\])*\]/g, ' ');
    if (/\(\?(?:[=!]|<[=!])/.test(patternOperators)) return true;
  }
  if (OPENAI_UNSUPPORTED_STRICT_KEYWORDS.some((keyword) => Object.hasOwn(node, keyword))) {
    return true;
  }

  if (Array.isArray(node.allOf)) {
    const [branch] = node.allOf;
    if (
      node.allOf.length !== 1 ||
      !branch ||
      typeof branch !== 'object' ||
      Object.keys(branch).length !== 1 ||
      typeof branch.$ref !== 'string'
    ) {
      return true;
    }
  }

  if (node.properties && typeof node.properties === 'object') {
    const required = new Set(Array.isArray(node.required) ? node.required : []);
    return Object.keys(node.properties).some((property) => !required.has(property));
  }

  return false;
}

export async function configureStructuredOutput(
  modelId: string,
  schema: z.ZodType,
  { model, providerOptions }: ReturnType<typeof ModelFactory.prepareGenerationConfig>
) {
  const output = Output.object({ schema });
  const fallbacks =
    typeof model === 'object' && model.provider === 'gateway'
      ? providerOptions?.gateway?.models
      : undefined;
  const modelIds = [modelId, ...(Array.isArray(fallbacks) ? fallbacks : [])];
  const usesGemini = modelIds.some(
    (id) => typeof id === 'string' && /^(?:gateway\/)?google\/gemini-/i.test(id.trim())
  );
  const canRelaxOpenAi =
    providerOptions?.openai?.strictJsonSchema == null &&
    modelIds.some((id) => typeof id === 'string' && /^(?:gateway\/)?openai\//i.test(id.trim()));
  const format = usesGemini || canRelaxOpenAi ? await output.responseFormat : undefined;
  const responseSchema = format?.type === 'json' ? format.schema : undefined;
  const openSchema =
    usesGemini && schemaContains(responseSchema, isOpenObject) ? responseSchema : undefined;
  const relaxOpenAi = canRelaxOpenAi && schemaContains(responseSchema, requiresOpenAiBestEffort);

  return {
    output,
    streamMode: openSchema ? ('validated' as const) : true,
    providerOptions: {
      ...providerOptions,
      ...(relaxOpenAi && { openai: { ...providerOptions?.openai, strictJsonSchema: false } }),
      anthropic: {
        ...providerOptions?.anthropic,
        structuredOutputMode:
          /^(?:gateway\/)?anthropic\/claude-(?:opus|sonnet|haiku)-5[.-]5(?:-\d{8})?$/i.test(modelId)
            ? 'auto'
            : 'jsonTool',
      },
      ...(openSchema && { google: { ...providerOptions?.google, structuredOutputs: false } }),
    },
    finalAnswerInstruction: openSchema
      ? `Reuse successful tool results you already have. When ready to answer directly, return one JSON object matching this schema. Preserve the original keys for data you include in objects that allow extra properties.\n${JSON.stringify(openSchema)}`
      : undefined,
  };
}
