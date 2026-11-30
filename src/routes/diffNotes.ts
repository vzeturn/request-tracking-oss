import { Hono } from 'hono';
import { invalid, type Actor, type Env } from '../env';
import type { Ctx } from '../services/context';
import { addNote, attachDiff, listDiffNotes, resolveNote, sendNotes } from '../services/diffNotes';

/**
 * Line notes on a delivered diff (RT-1535, Orca F1). Mounted under /api/requests, so the actor and the origin check are
 * done; the service checks the flag (orca_f1_enabled), who may write, and that the request is visible.
 */

type App = { Bindings: Env; Variables: { actor: Actor } };
export const diffNotes = new Hono<App>();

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

const idOf = (value: string | undefined, what = 'yêu cầu'): number => {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw invalid(`Mã ${what} không hợp lệ.`);
  return id;
};

const NO_STORE = { 'Cache-Control': 'private, no-store' };

diffNotes.get('/:id/diff-notes', async (c) => c.json(await listDiffNotes(ctxOf(c), idOf(c.req.param('id'))), 200, NO_STORE));
diffNotes.post('/:id/diff-notes', async (c) => {
  const input = await body(c);
  return c.json(await addNote(ctxOf(c), {
    requestId: idOf(c.req.param('id')), deliveryId: Number(input.delivery_id),
    file: input.file, line: input.line, side: input.side, body: input.body,
  }), 201);
});
diffNotes.put('/:id/diff-notes/diff', async (c) => c.json(await attachDiff(ctxOf(c), idOf(c.req.param('id')), (await body(c)).diff)));
diffNotes.post('/:id/diff-notes/send', async (c) => c.json(await sendNotes(ctxOf(c), idOf(c.req.param('id')))));
diffNotes.post('/:id/diff-notes/:note/resolve', async (c) =>
  c.json(await resolveNote(ctxOf(c), idOf(c.req.param('id')), idOf(c.req.param('note'), 'ghi chú'))));
