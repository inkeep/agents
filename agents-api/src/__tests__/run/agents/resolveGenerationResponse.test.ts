import { type FinishReason, Output } from 'ai';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { resolveGenerationResponse } from '../../../domains/run/agents/Agent';

/**
 * The AI SDK's `DefaultGenerateTextResult` and `DefaultStreamTextResult` classes
 * expose key properties (`text`, `steps`, `finishReason`, `output`) as prototype
 * getters — NOT as own enumerable properties. The JavaScript spread operator
 * (`{ ...obj }`) only copies own enumerable properties, silently dropping prototype
 * getters. This caused a production bug where `response.text` became `undefined`
 * after spreading, leading to empty response artifacts and infinite retry loops
 * in the execution handler.
 *
 * `resolveGenerationResponse` fixes this by explicitly resolving all needed getters
 * (which may return Promises for StreamTextResult) before spreading them as own
 * properties on the resulting plain object.
 */
describe('resolveGenerationResponse', () => {
  describe('with generateText-style response (prototype getters returning direct values)', () => {
    class MockGenerateTextResult {
      private _steps: Array<{ text: string; toolCalls: any[] }>;
      private _output: any;
      totalUsage: { promptTokens: number; completionTokens: number };

      constructor() {
        this._steps = [
          { text: 'Step 1 text', toolCalls: [] },
          { text: 'Final step text', toolCalls: [] },
        ];
        this._output = undefined;
        this.totalUsage = { promptTokens: 100, completionTokens: 50 };
      }

      get steps() {
        return this._steps;
      }

      get finalStep() {
        return this._steps[this._steps.length - 1];
      }

      get text() {
        return this.finalStep.text;
      }

      get finishReason() {
        return 'stop' as const;
      }

      get output() {
        return this._output;
      }
    }

    it('should demonstrate that spreading loses prototype getters', () => {
      const result = new MockGenerateTextResult();

      expect(result.text).toBe('Final step text');
      expect(result.finishReason).toBe('stop');

      const spread: Record<string, unknown> = { ...result };

      expect(spread.text).toBeUndefined();
      expect(spread.finishReason).toBeUndefined();
      expect(spread.steps).toBeUndefined();
    });

    it('should preserve text after resolution', async () => {
      const result = new MockGenerateTextResult();
      const resolved = await resolveGenerationResponse(result as any);

      expect(resolved.text).toBe('Final step text');
    });

    it('should preserve finishReason after resolution', async () => {
      const result = new MockGenerateTextResult();
      const resolved = await resolveGenerationResponse(result as any);

      expect(resolved.finishReason).toBe('stop');
    });

    it('should preserve steps after resolution', async () => {
      const result = new MockGenerateTextResult();
      const resolved = await resolveGenerationResponse(result as any);

      expect(resolved.steps).toHaveLength(2);
      expect(resolved.steps[1].text).toBe('Final step text');
    });

    it('should produce a plain object safe for further spreading', async () => {
      const result = new MockGenerateTextResult();
      const resolved = await resolveGenerationResponse(result as any);

      const reSpread = { ...resolved, extraProp: true };

      expect(reSpread.text).toBe('Final step text');
      expect(reSpread.finishReason).toBe('stop');
      expect(reSpread.steps).toHaveLength(2);
      expect(reSpread.extraProp).toBe(true);
    });

    it('should preserve own properties like totalUsage', async () => {
      const result = new MockGenerateTextResult();
      const resolved = await resolveGenerationResponse(result as any);

      expect((resolved as any).totalUsage).toEqual({
        promptTokens: 100,
        completionTokens: 50,
      });
    });
  });

  describe('with streamText-style response (prototype getters returning Promises)', () => {
    class MockStreamTextResult {
      private _steps: Promise<Array<{ text: string; toolCalls: any[] }>>;

      constructor() {
        this._steps = Promise.resolve([
          { text: 'Streamed step 1', toolCalls: [] },
          { text: 'Streamed final', toolCalls: [] },
        ]);
      }

      get steps() {
        return this._steps;
      }

      get finalStep() {
        return this._steps.then((steps) => steps[steps.length - 1]);
      }

      get text() {
        return this.finalStep.then((step) => step.text);
      }

      get finishReason() {
        return this.finalStep.then(() => 'stop' as const);
      }

      get output() {
        return this.finalStep.then(() => undefined);
      }
    }

    it('should demonstrate that spreading loses Promise-based getters', () => {
      const result = new MockStreamTextResult();

      expect(result.text).toBeInstanceOf(Promise);

      const spread: Record<string, unknown> = { ...result };

      expect(spread.text).toBeUndefined();
      expect(spread.finishReason).toBeUndefined();
      expect(spread.steps).toBeUndefined();
    });

    it('should resolve Promise-based text', async () => {
      const result = new MockStreamTextResult();
      const resolved = await resolveGenerationResponse(result as any);

      expect(resolved.text).toBe('Streamed final');
    });

    it('should resolve Promise-based finishReason', async () => {
      const result = new MockStreamTextResult();
      const resolved = await resolveGenerationResponse(result as any);

      expect(resolved.finishReason).toBe('stop');
    });

    it('should resolve Promise-based steps', async () => {
      const result = new MockStreamTextResult();
      const resolved = await resolveGenerationResponse(result as any);

      expect(resolved.steps).toHaveLength(2);
      expect(resolved.steps[1].text).toBe('Streamed final');
    });

    it('should produce a plain object safe for further spreading', async () => {
      const result = new MockStreamTextResult();
      const resolved = await resolveGenerationResponse(result as any);

      const reSpread = { ...resolved, formattedContent: { parts: [] } };

      expect(reSpread.text).toBe('Streamed final');
      expect(reSpread.finishReason).toBe('stop');
      expect(reSpread.steps).toHaveLength(2);
      expect(reSpread.formattedContent).toEqual({ parts: [] });
    });
  });

  describe('with formattedContent (streaming with collected parts)', () => {
    class MockStreamResultWithFormattedContent {
      private _steps: Promise<Array<{ text: string; toolCalls: any[] }>>;
      formattedContent: { parts: Array<{ kind: string; text?: string }> };

      constructor() {
        this._steps = Promise.resolve([{ text: 'Text with artifacts', toolCalls: [] }]);
        this.formattedContent = {
          parts: [{ kind: 'text', text: 'Parsed text content' }],
        };
      }

      get steps() {
        return this._steps;
      }

      get text() {
        return this._steps.then((steps) => steps[steps.length - 1].text);
      }

      get finishReason() {
        return Promise.resolve('stop' as const);
      }

      get output() {
        return Promise.resolve(undefined);
      }
    }

    it('should preserve formattedContent as own property through resolution', async () => {
      const result = new MockStreamResultWithFormattedContent();
      const resolved = await resolveGenerationResponse(result as any);

      expect(resolved.formattedContent).toEqual({
        parts: [{ kind: 'text', text: 'Parsed text content' }],
      });
    });

    it('should preserve formattedContent through a second spread', async () => {
      const result = new MockStreamResultWithFormattedContent();
      const resolved = await resolveGenerationResponse(result as any);

      const reSpread = { ...resolved, extra: true };

      expect(reSpread.formattedContent).toEqual({
        parts: [{ kind: 'text', text: 'Parsed text content' }],
      });
      expect(reSpread.text).toBe('Text with artifacts');
    });
  });

  describe('edge cases', () => {
    it('should handle response without steps (passthrough)', async () => {
      const plainResponse = { someField: 'value' };
      const resolved = await resolveGenerationResponse(plainResponse as any);

      expect(resolved).toBe(plainResponse);
    });

    it('should handle structured output in output field', async () => {
      class MockWithOutput {
        private _steps = [{ text: '', toolCalls: [] }];

        get steps() {
          return this._steps;
        }

        get text() {
          return '';
        }

        get finishReason() {
          return 'stop' as const;
        }

        get output() {
          return {
            dataComponents: [{ id: 'comp-1', name: 'FAQ', props: { title: 'Test' } }],
          };
        }
      }

      const result = new MockWithOutput();
      const resolved = await resolveGenerationResponse(result as any);

      expect(resolved.output).toEqual({
        dataComponents: [{ id: 'comp-1', name: 'FAQ', props: { title: 'Test' } }],
      });

      expect(resolved.output?.dataComponents).toHaveLength(1);
    });

    it('should throw with field name and original error when a non-output getter rejects', async () => {
      class MockRejectingGetter {
        get steps() {
          return Promise.reject(new Error('Stream terminated unexpectedly'));
        }

        get text() {
          return Promise.resolve('some text');
        }

        get finishReason() {
          return Promise.resolve('stop' as const);
        }

        get output() {
          return Promise.resolve(undefined);
        }
      }

      const result = new MockRejectingGetter();
      await expect(resolveGenerationResponse(result as any)).rejects.toThrow(
        /field=steps.*cause=Error: Stream terminated unexpectedly/
      );
    });

    it('tolerates NoObjectGeneratedError when the model transferred', async () => {
      class NoObjectGeneratedError extends Error {
        constructor() {
          super('could not parse the response.');
          this.name = 'AI_NoObjectGeneratedError';
        }
      }
      const result = {
        steps: [{ toolCalls: [{ toolName: 'transfer_to_qa' }] }],
        text: '',
        finishReason: 'tool-calls' as const,
        output: Promise.reject(new NoObjectGeneratedError()),
        usage: {},
        totalUsage: {},
        response: {},
      };

      const resolved = await resolveGenerationResponse(result as any);
      expect(resolved.output).toBeUndefined();
      expect(resolved.finishReason).toBe('tool-calls');
    });

    it('tolerates NoObjectGeneratedError when the model delegated', async () => {
      class NoObjectGeneratedError extends Error {
        constructor() {
          super('could not parse the response.');
          this.name = 'AI_NoObjectGeneratedError';
        }
      }
      const result = {
        steps: [{ toolCalls: [{ toolName: 'delegate_to_research' }] }],
        text: '',
        finishReason: 'tool-calls' as const,
        output: Promise.reject(new NoObjectGeneratedError()),
        usage: {},
        totalUsage: {},
        response: {},
      };

      const resolved = await resolveGenerationResponse(result as any);
      expect(resolved.output).toBeUndefined();
    });

    function parseStructuredResponse(text: string, finishReason: FinishReason) {
      return Output.object({ schema: z.object({ count: z.number() }) }).parseCompleteOutput(
        { text },
        {
          response: { id: 'fixture', modelId: 'fixture', timestamp: new Date(0) },
          usage: {
            inputTokens: 10,
            inputTokenDetails: {
              noCacheTokens: undefined,
              cacheReadTokens: undefined,
              cacheWriteTokens: undefined,
            },
            outputTokens: 5,
            outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
            totalTokens: 15,
          },
          finishReason,
        }
      );
    }

    it('identifies a prose reply without valid structured output', async () => {
      const text = 'The weather is sunny today.';
      const result = {
        steps: [{ toolCalls: [] }],
        text,
        finishReason: 'stop',
        output: parseStructuredResponse(text, 'stop'),
        usage: {},
        totalUsage: {},
        response: {},
      };

      await expect(resolveGenerationResponse(result)).rejects.toMatchObject({
        name: 'GenerationResponseError',
        message: expect.stringMatching(
          /valid structured response.*outputContract\.requireComponent.*field=output finishReason=stop toolCalls=\[\]/
        ),
        cause: {
          name: 'AI_NoObjectGeneratedError',
          cause: { name: 'AI_JSONParseError' },
        },
      });
    });

    it('identifies a non-routing tool call without a structured answer', async () => {
      const result = {
        steps: [{ toolCalls: [{ toolName: 'search_database' }] }],
        text: '',
        finishReason: 'tool-calls',
        output: parseStructuredResponse('', 'tool-calls'),
        usage: {},
        totalUsage: {},
        response: {},
      };

      await expect(resolveGenerationResponse(result)).rejects.toMatchObject({
        name: 'GenerationResponseError',
        message: expect.stringMatching(
          /called tool\(s\) \[search_database\].*transfer\/delegate.*toolCalls=\[search_database\]/
        ),
        cause: {
          name: 'AI_NoObjectGeneratedError',
          cause: { name: 'AI_JSONParseError' },
        },
      });
    });

    it.each([
      {
        name: 'truncated JSON',
        text: '  {"count":',
        finishReason: 'length' as const,
        hint: /structured JSON response was truncated.*providerOptions\.maxOutputTokens/,
      },
      {
        name: 'malformed JSON',
        text: '{"count": }',
        finishReason: 'stop' as const,
        hint: /returned malformed structured JSON/,
      },
      {
        name: 'fenced JSON',
        text: '```json\n{"count": 1}\n```',
        finishReason: 'stop' as const,
        hint: /returned malformed structured JSON/,
      },
    ])('reports $name even after an earlier tool call', async ({ text, finishReason, hint }) => {
      const result = {
        steps: [{ toolCalls: [{ toolName: 'search_database' }] }, { toolCalls: [] }],
        text,
        finishReason,
        output: parseStructuredResponse(text, finishReason),
        usage: {},
        totalUsage: {},
        response: {},
      };

      const resolution = resolveGenerationResponse(result);
      await expect(resolution).rejects.toMatchObject({
        name: 'GenerationResponseError',
        message: expect.stringMatching(hint),
        cause: {
          name: 'AI_NoObjectGeneratedError',
          finishReason,
          text,
          cause: { name: 'AI_JSONParseError' },
        },
      });
      await expect(resolution).rejects.toThrow(
        `field=output finishReason=${finishReason} toolCalls=[search_database]`
      );
    });

    it.each([
      { wrapped: false, causeName: 'AI_TypeValidationError' },
      { wrapped: true, causeName: 'AI_NoObjectGeneratedError' },
    ])('reports schema mismatches from $causeName', async ({ wrapped, causeName }) => {
      class TypeValidationError extends Error {
        constructor() {
          super('Expected number, got string at dataComponents[0].props.count');
          this.name = 'AI_TypeValidationError';
        }
      }
      const validationError = new TypeValidationError();
      const cause = wrapped
        ? Object.assign(new Error('response did not match schema', { cause: validationError }), {
            name: 'AI_NoObjectGeneratedError',
          })
        : validationError;
      const result = {
        steps: [{ toolCalls: [] }],
        text: '',
        finishReason: 'stop' as const,
        output: Promise.reject(cause),
        usage: {},
        totalUsage: {},
        response: {},
      };

      try {
        await resolveGenerationResponse(result as any);
        expect.fail('expected resolveGenerationResponse to throw');
      } catch (err) {
        const wrapped = err as Error;
        expect(wrapped.message).toContain('did not match the expected Output.object() schema');
        expect(wrapped.message).toContain(causeName);
      }
    });

    it('routes unrecognized output errors to the generic fallback hint', async () => {
      class NetworkTimeoutError extends Error {
        constructor() {
          super('timeout while reading model stream');
          this.name = 'NetworkTimeoutError';
        }
      }
      const result = {
        steps: [{ toolCalls: [] }],
        text: '',
        finishReason: 'stop' as const,
        output: Promise.reject(new NetworkTimeoutError()),
        usage: {},
        totalUsage: {},
        response: {},
      };

      try {
        await resolveGenerationResponse(result as any);
        expect.fail('expected resolveGenerationResponse to throw');
      } catch (err) {
        const wrapped = err as Error;
        expect(wrapped.name).toBe('GenerationResponseError');
        expect(wrapped.message).toContain('NetworkTimeoutError');
        expect(wrapped.message).toContain('See the cause for details');
      }
    });

    it('tolerates the bare NoObjectGeneratedError name (no AI_ prefix) when transfer happened', async () => {
      class NoObjectGeneratedError extends Error {
        constructor() {
          super('could not parse the response.');
          this.name = 'NoObjectGeneratedError';
        }
      }
      const result = {
        steps: [{ toolCalls: [{ toolName: 'transfer_to_qa' }] }],
        text: '',
        finishReason: 'tool-calls' as const,
        output: Promise.reject(new NoObjectGeneratedError()),
        usage: {},
        totalUsage: {},
        response: {},
      };

      const resolved = await resolveGenerationResponse(result as any);
      expect(resolved.output).toBeUndefined();
    });

    it('should not lose text when it is an empty string', async () => {
      class MockEmptyText {
        private _steps = [{ text: '', toolCalls: [{ toolName: 'lookup' }] }];

        get steps() {
          return this._steps;
        }

        get text() {
          return '';
        }

        get finishReason() {
          return 'tool-calls' as const;
        }

        get output() {
          return undefined;
        }
      }

      const result = new MockEmptyText();
      const resolved = await resolveGenerationResponse(result as any);

      expect(resolved.text).toBe('');
      expect(typeof resolved.text).toBe('string');
    });
  });
});
