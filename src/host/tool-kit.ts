/**
 * Shared plumbing for this plugin's tool definitions.
 *
 * Both tool files need the same schema constants, the same JSON renderer and the
 * same zod parse wrapper. They were copied into each file; this is the one copy.
 */
import type { JsonSchemaNode } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { toLosslessJson } from '../core/json.ts'

/** Schema for an argument object whose shape the tool validates itself. */
export const anyObject: JsonSchemaNode = { type: 'object' }

/** Output schema for a tool that returns arbitrary JSON. */
export const jsonOutput: JsonSchemaNode = {}

/** Render a tool result as one JSON text block. */
export const renderJson = (_args: unknown, value: unknown) => {
  try {
    const text = JSON.stringify(toLosslessJson(value)) ?? 'null'
    return [{ type: 'text' as const, text }]
  } catch {
    return [{ type: 'text' as const, text: 'null' }]
  }
}

/**
 * Parse tool arguments, throwing a zod error the model can read.
 *
 * @param schema - the shape to enforce.
 * @param args - the raw arguments the model produced.
 * @returns the parsed value.
 */
export const parse = <S extends z.ZodType>(schema: S, args: unknown): z.infer<S> =>
  schema.parse(args) as z.infer<S>