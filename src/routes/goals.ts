import { Hono } from 'hono';
import { invalid, type Actor, type Env } from '../env';
import type { Ctx } from '../services/context';
import { closeGoal, createGoal, getGoal, listGoals, updateGoal } from '../services/goals';

/** Goals (RT-0520, ADR 0100). Mounted under /api, so the actor and the origin check are done; the service gates the owner. */

type App = { Bindings: Env; Variables: { actor: Actor } };
export const goals = new Hono<App>();

type C = { env: Env; get: (key: 'actor') => Actor; executionCtx: { waitUntil: (work: Promise<unknown>) => void } };
const ctxOf = (c: C): Ctx => ({ env: c.env, actor: c.get('actor'), defer: (work) => c.executionCtx.waitUntil(work) });

async function body(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> {
  try {
    const value = await c.req.json();
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Falls through to the same error as a non-object body.
  }
  throw invalid('Nội dung gửi lên không phải JSON hợp lệ.');
}

const idOf = (value: string): number => {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw invalid('Mã mục tiêu không hợp lệ.');
  return id;
};

goals.get('/', async (c) => c.json(await listGoals(ctxOf(c), { project: c.req.query('project'), status: c.req.query('status') })));
goals.post('/', async (c) => c.json(await createGoal(ctxOf(c), await body(c)), 201));
goals.get('/:id', async (c) => c.json(await getGoal(ctxOf(c), idOf(c.req.param('id')))));
goals.patch('/:id', async (c) => c.json(await updateGoal(ctxOf(c), idOf(c.req.param('id')), await body(c))));
goals.post('/:id/close', async (c) => {
  const text = (await c.req.text()).trim();
  let raw: unknown = {};
  if (text) {
    try { raw = JSON.parse(text); } catch { throw invalid('Nội dung gửi lên không phải JSON hợp lệ.'); }
  }
  return c.json(await closeGoal(ctxOf(c), idOf(c.req.param('id')), raw));
});
