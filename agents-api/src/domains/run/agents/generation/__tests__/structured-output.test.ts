import { ModelFactory } from '@inkeep/agents-core';
import { generateText } from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { configureStructuredOutput } from '../structured-output';

const openSchema = z.object({ markers: z.record(z.string(), z.string()) });

function withCardProps(props: z.ZodType) {
  return z.object({
    dataComponents: z.array(
      z.union([
        z.object({
          id: z.string(),
          name: z.literal('Text'),
          props: z.object({ text: z.string() }),
        }),
        z.object({ id: z.string(), name: z.literal('Card'), props }),
      ])
    ),
  });
}

async function configure(model: string) {
  return configureStructuredOutput(
    model,
    openSchema,
    ModelFactory.prepareGenerationConfig({ model })
  );
}

describe('structured output options', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each([
    ['anthropic/claude-sonnet-4-5', 'jsonTool'],
    ['anthropic/claude-sonnet-5-5', 'auto'],
    ['anthropic/claude-opus-5-5', 'auto'],
    ['gateway/anthropic/claude-haiku-5.5', 'auto'],
  ])('sets the Claude output format for %s', async (model, mode) => {
    const result = await configure(model);
    expect(result.providerOptions.anthropic.structuredOutputMode).toBe(mode);
    expect(result.finalAnswerInstruction).toBeUndefined();
  });

  it.each([
    ['claude-opus-5-5', 'auto'],
    ['claude-sonnet-5-5', 'auto'],
    ['claude-haiku-5-5', 'any'],
  ])('keeps dynamic component keys through the direct %s adapter', async (modelName, toolChoice) => {
    vi.stubEnv('AI_GATEWAY_API_KEY', undefined);
    vi.stubEnv('ANTHROPIC_API_KEY', 'synthetic-anthropic-key');
    const model = `anthropic/${modelName}`;
    const card = { id: 'card', name: 'Card', props: { markers: { cedar: 'spring' } } };
    const fetchAnthropic = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      expect(request.url).toBe('https://api.anthropic.com/v1/messages');
      const body = await request.json();
      expect(body).toMatchObject({
        model: modelName,
        tool_choice: { type: toolChoice },
        tools: [{ name: 'json' }],
      });
      expect(body).toHaveProperty(
        'tools.0.input_schema.properties.dataComponents.items.anyOf.1.properties.props.properties.markers.additionalProperties',
        { type: 'string' }
      );
      return Response.json({
        type: 'message',
        model: modelName,
        content: [
          { type: 'tool_use', name: 'json', id: 'tool', input: { dataComponents: [card] } },
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 20, output_tokens: 12 },
      });
    });
    vi.stubGlobal('fetch', fetchAnthropic);
    const settings = ModelFactory.prepareGenerationConfig({ model });
    const configured = await configureStructuredOutput(model, withCardProps(openSchema), settings);
    const response = await generateText({
      ...settings,
      output: configured.output,
      providerOptions: configured.providerOptions,
      maxRetries: 0,
      prompt: 'Return the Card with key cedar and value spring.',
    });

    expect(fetchAnthropic).toHaveBeenCalledOnce();
    expect(response.output).toEqual({ dataComponents: [card] });
  });

  it.each([
    'openai/gpt-4.1',
    'openai/gpt-6.2-sol',
  ])('keeps the SDK strict default for a compatible schema on %s', async (model) => {
    const result = await configureStructuredOutput(
      model,
      withCardProps(
        z.object({
          url: z.string().nullable(),
          email: z.email(),
          date: z.iso.date(),
          id: z.uuid(),
          prefix: z.string().regex(/^[(?=]+$/),
        })
      ),
      ModelFactory.prepareGenerationConfig({ model, providerOptions: { openai: { store: false } } })
    );
    expect(result.providerOptions.openai).toEqual({ store: false });
    expect(result.streamMode).toBe(true);
  });

  it.each([
    ['a loose object', z.looseObject({ count: z.number() })],
    ['dynamic keys', openSchema],
    ['an optional field', z.object({ note: z.string().optional() })],
    ['URI format', z.object({ link: z.url() })],
    ['a regex lookaround', z.object({ email: z.email({ pattern: /^(?!\.)[^@]+@[^@]+$/ }) })],
    [
      'oneOf',
      z.fromJSONSchema({
        type: 'object',
        additionalProperties: false,
        required: ['choice'],
        properties: { choice: { oneOf: [{ type: 'string' }, { type: 'number' }] } },
      }),
    ],
  ])('uses OpenAI best-effort output for a schema with %s', async (_name, props) => {
    const model = 'openai/gpt-6.2-sol';
    const result = await configureStructuredOutput(
      model,
      withCardProps(props),
      ModelFactory.prepareGenerationConfig({ model })
    );
    expect(result.providerOptions.openai?.strictJsonSchema).toBe(false);
    expect(await result.output.responseFormat).toHaveProperty('schema');
  });

  it.each([true, false])('preserves an explicit OpenAI strict setting of %s', async (strict) => {
    const model = 'openai/gpt-6.2-sol';
    const result = await configureStructuredOutput(
      model,
      withCardProps(strict ? openSchema : z.object({ count: z.number() })),
      ModelFactory.prepareGenerationConfig({
        model,
        providerOptions: { openai: { strictJsonSchema: strict } },
      })
    );
    expect(result.providerOptions.openai?.strictJsonSchema).toBe(strict);
  });

  it('keeps the schema when a Claude request has an OpenAI fallback', async () => {
    vi.stubEnv('AI_GATEWAY_API_KEY', 'synthetic-gateway-key');
    const model = 'anthropic/claude-sonnet-4-6';
    const result = await configureStructuredOutput(
      model,
      openSchema,
      ModelFactory.prepareGenerationConfig({
        model,
        fallbackModels: ['openai/gpt-6-luna'],
        providerOptions: { openai: { store: false } },
      })
    );

    expect(await result.output.responseFormat).toMatchObject({
      type: 'json',
      schema: { properties: { markers: { additionalProperties: { type: 'string' } } } },
    });
    expect(result.providerOptions).toMatchObject({
      openai: { strictJsonSchema: false, store: false },
      anthropic: { structuredOutputMode: 'jsonTool' },
      gateway: { models: ['openai/gpt-6-luna'] },
    });
    expect(result.streamMode).toBe(true);
    expect(result.finalAnswerInstruction).toBeUndefined();
  });

  it.each([
    'google/gemini-3.1-flash-lite',
    'Google/gemini-4-hydrogen',
  ])('sends the complete schema to %s as an instruction when Gemini cannot encode an open object', async (model) => {
    const result = await configure(model);
    expect(result.providerOptions.google).toEqual({ structuredOutputs: false });
    expect(result.streamMode).toBe('validated');
    expect(result.finalAnswerInstruction).toContain('"additionalProperties":{"type":"string"}');

    const context = {
      response: { id: 'fixture', timestamp: new Date(0), modelId: model },
      usage: {
        inputTokens: 20,
        inputTokenDetails: {
          noCacheTokens: undefined,
          cacheReadTokens: undefined,
          cacheWriteTokens: undefined,
        },
        outputTokens: 12,
        outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
        totalTokens: 32,
      },
      finishReason: 'stop' as const,
    };
    await expect(
      result.output.parseCompleteOutput({ text: '{"markers":{"cedar":"tag"}}' }, context)
    ).resolves.toEqual({ markers: { cedar: 'tag' } });
    await expect(
      result.output.parseCompleteOutput({ text: '{"markers":{"cedar":17}}' }, context)
    ).rejects.toThrow('response did not match schema');
  });

  it('keeps native structured output for a closed Gemini schema', async () => {
    const model = 'google/gemini-4-hydrogen';
    const result = await configureStructuredOutput(
      model,
      z.object({ name: z.string().optional() }),
      ModelFactory.prepareGenerationConfig({ model })
    );
    expect(result.providerOptions.google).toBeUndefined();
    expect(result.finalAnswerInstruction).toBeUndefined();
  });

  it('uses Gemini JSON mode only for the Gemini provider when it is a Gateway fallback', async () => {
    vi.stubEnv('AI_GATEWAY_API_KEY', 'synthetic-gateway-key');
    const model = 'anthropic/claude-sonnet-5-5';
    const result = await configureStructuredOutput(
      model,
      openSchema,
      ModelFactory.prepareGenerationConfig({
        model,
        fallbackModels: ['google/gemini-3.1-flash-lite'],
      })
    );
    expect(result.providerOptions.google).toEqual({ structuredOutputs: false });
    expect(await result.output.responseFormat).toHaveProperty('schema');
  });
});
