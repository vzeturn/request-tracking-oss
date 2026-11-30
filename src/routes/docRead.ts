import { Hono } from 'hono';
import { AppError, nowIso, type Env } from '../env';
import { DocAuthError, cleanHotel, countDocCall, verifyDocReadKey } from '../services/docReadKeys';
import { EXPECTED_TYPES, MEDIA_TYPES, readDocument, type DocImage, type ModelFn, hubModelCall } from '../ai/docRead';
import { dailyBudget } from '../services/aiusage';
import { validTd3 } from '../eval/mrz';

/**
 * POST /api/ai/document-read (RT-1684, ADR 0176): machine-to-machine, bearer key `drk_...` bound to one project.
 * Body {image_base64, media_type, expected?, hotel?}. Answers with the structured reading; 429 on a quota (the caller falls
 * back to its own reading); 503 when the hub has no key or budget. Nothing from the image or the answer is stored or logged.
 */
type App = { Bindings: Env; Variables: { model?: ModelFn } };
export const docRead = new Hono<App>();
const MAX_BASE64 = 6_500_000;

docRead.onError((error, c) => {
  if (error instanceof AppError) return c.json({ code: error.code, message: error.message }, error.status as 400);
  console.error(JSON.stringify({ event: 'doc_read_unhandled', error: String(error).slice(0, 200) }));
  return c.json({ code: 'INTERNAL', message: 'Lỗi hệ thống.' }, 500);
});

const bad = (message: string): AppError => new AppError(400, 'INVALID', message);

docRead.post('/document-read', async (c) => {
  const token = (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  let key;
  try {
    key = await verifyDocReadKey(c.env, token);
  } catch (error) {
    if (error instanceof DocAuthError) return c.json({ code: 'UNAUTHORIZED', message: 'Unauthorized' }, 401);
    throw error;
  }
  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    throw bad('Body must be JSON.');
  }
  if (!body || typeof body !== 'object') throw bad('Body must be a JSON object.');
  const base64 = typeof body.image_base64 === 'string' ? body.image_base64 : '';
  if (!base64 || base64.length > MAX_BASE64 || !/^[A-Za-z0-9+/=]+$/.test(base64)) throw bad('image_base64 must be base64 of an image up to about 4.8 MB.');
  const mediaType = body.media_type as DocImage['mediaType'];
  if (!(MEDIA_TYPES as readonly string[]).includes(mediaType)) throw bad(`media_type must be one of ${MEDIA_TYPES.join(', ')}.`);
  const expected = body.expected === undefined ? 'any' : String(body.expected);
  if (!(EXPECTED_TYPES as readonly string[]).includes(expected)) throw bad(`expected must be one of ${EXPECTED_TYPES.join(', ')}.`);
  const hotel = cleanHotel(body.hotel);

  const refusal = await countDocCall(c.env, key, hotel);
  if (refusal) {
    return c.json(
      { code: 'RATE_LIMITED', message: `Quota ${refusal.window} reached; read the document with your own method.`, window: refusal.window, limit: refusal.limit, retry_after: refusal.retry_after },
      429, { 'Retry-After': String(refusal.retry_after) },
    );
  }
  if (!(await dailyBudget(c.env, 'customer', Date.now())).ok) {
    return c.json({ code: 'AI_BUDGET', message: 'The hub AI budget is spent; read the document with your own method.' }, 503);
  }
  const model = c.get('model') ?? hubModelCall;
  let outcome;
  try {
    outcome = await readDocument(c.env, { base64, mediaType }, expected, Date.now(), model);
  } catch (error) {
    await record(c.env, key, hotel, null, 'error');
    console.error(JSON.stringify({ event: 'doc_read_failed', key: key.id, project: key.project_id, error: error instanceof Error ? error.message.slice(0, 80) : 'error' }));
    return c.json({ code: 'AI_UNAVAILABLE', message: 'The reader is unavailable; read the document with your own method.' }, 503);
  }
  await record(c.env, key, hotel, outcome, outcome.outcome);
  return c.json({
    ok: outcome.ok, doc_type: outcome.reading.doc_type, expected_match: outcome.expected_match, fields: outcome.reading.fields,
    mrz: outcome.reading.mrz, mrz_valid: outcome.reading.mrz.length === 2 ? validTd3(outcome.reading.mrz) : null, warnings: outcome.reading.warnings, model: outcome.model, escalated: outcome.escalated,
    ai_notice: 'Read by AI (Claude, Anthropic); a person must confirm before use.',
  });
});

async function record(env: Env, key: { id: string; project_id: string }, hotel: string, o: Awaited<ReturnType<typeof readDocument>> | null, result: string): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO doc_read_usage (key_id, project_id, hotel, model, tier, escalated, fresh_tokens, output_tokens, cost_usd, outcome, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(key.id, key.project_id, hotel, o?.model ?? '', o?.tier ?? '', o?.escalated ? 1 : 0, o?.tokens.fresh ?? 0, o?.tokens.output ?? 0, o?.costUsd ?? 0, result, nowIso()).run();
  } catch (error) {
    console.error(JSON.stringify({ event: 'doc_read_usage_failed', error: String(error).slice(0, 120) }));
  }
}
