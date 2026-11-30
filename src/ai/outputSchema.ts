import { z } from 'zod';

type Json = Record<string, unknown>;
const NUMERIC = new Set(['integer', 'number']);
const UNSUPPORTED = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'];

function strip(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strip);
  if (node === null || typeof node !== 'object') return node;
  const source = node as Json;
  const numeric = typeof source.type === 'string' && NUMERIC.has(source.type);
  const out: Json = {};
  for (const [key, value] of Object.entries(source)) {
    if (numeric && UNSUPPORTED.includes(key)) continue;
    out[key] = strip(value);
  }
  return out;
}

/**
 * The JSON Schema of `schema` for `output_config.format` (RT-1621). zod 4 writes the safe-integer range as
 * minimum/maximum on every `.int()`, and the Messages API refuses numeric bounds in a structured-output schema
 * ("For 'integer' type, properties maximum, minimum are not supported"): the bounds are dropped here and stay enforced
 * by the zod parse of the answer.
 */
export function outputSchema(schema: z.ZodType): Json {
  return strip(z.toJSONSchema(schema)) as Json;
}
