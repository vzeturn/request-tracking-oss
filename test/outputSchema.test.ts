import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { StepSchema } from '../src/ai/codeLoop';
import { ReviewSchema } from '../src/ai/codeReview';
import { outputSchema } from '../src/ai/outputSchema';

describe('outputSchema (RT-1621)', () => {
  it('drops the numeric bounds the Messages API refuses and keeps the rest', () => {
    const schema = outputSchema(z.object({ n: z.number().int().min(1).max(9), list: z.array(z.number().int()), s: z.string().describe('text') }));
    expect(JSON.stringify(schema)).not.toMatch(/"(minimum|maximum|exclusiveMinimum|exclusiveMaximum|multipleOf)"/);
    expect(schema).toMatchObject({ type: 'object', required: ['n', 'list', 's'], properties: { n: { type: 'integer' }, s: { type: 'string', description: 'text' } } });
  });

  it('keeps a property that is merely named minimum', () => {
    const schema = outputSchema(z.object({ minimum: z.string() }));
    expect(schema).toMatchObject({ properties: { minimum: { type: 'string' } } });
  });

  it('gives the hub code step and review schemas no numeric bounds', () => {
    for (const s of [StepSchema, ReviewSchema]) expect(JSON.stringify(outputSchema(s))).not.toMatch(/"(minimum|maximum)":/);
  });
});
