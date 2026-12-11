import type { GenerationTask } from '../generation-types';

type GenerationTasks = Record<`./${string}-generator.ts`, GenerationTask<unknown>>;

// @ts-expect-error -- https://vite.dev/guide/features#named-imports
export const generationTasks: GenerationTasks = import.meta.glob('./*-generator.ts', {
  import: 'task',
  eager: true,
});
