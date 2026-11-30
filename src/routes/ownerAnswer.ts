import { Hono, type Context } from 'hono';
import { invalid, type Env } from '../env';
import { answerByLink } from '../services/ownerAnswer';
import { readAnswerLink } from '../services/ownerAnswerLink';

/**
 * One-tap owner answer links (F3, RT-1537), mounted at /a outside the signed-in API: the signed token in the path is
 * the authorisation (checked in readAnswerLink). GET never changes state, so a link preview or prefetch cannot answer;
 * only POST /a/:token {optionIndex} does. Nothing here is cached and no page sends the token on as a referrer.
 */

type App = { Bindings: Env };
export const ownerAnswer = new Hono<App>();

const PRIVATE = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' } as const;

const privately = (response: Response): Response => {
  const out = new Response(response.body, response);
  for (const [name, value] of Object.entries(PRIVATE)) out.headers.set(name, value);
  return out;
};

async function optionIndexOf(c: Context<App>): Promise<unknown> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw invalid('Nội dung gửi lên không phải JSON hợp lệ.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('Nội dung gửi lên không phải JSON hợp lệ.');
  return (body as { optionIndex?: unknown }).optionIndex;
}

// The question and its options for the answer page; read only.
ownerAnswer.get('/:token/ask', async (c) => privately(c.json(await readAnswerLink(c.env, c.req.param('token')))));

// The answer: one option index; the link is spent with it.
ownerAnswer.post('/:token', async (c) => privately(c.json(await answerByLink(
  c.env, c.req.param('token'), await optionIndexOf(c), (work) => c.executionCtx.waitUntil(work),
))));

// The page itself is the SPA shell (web/src/pages/OwnerAnswer.tsx), served from static assets with private headers.
ownerAnswer.get('/:token', async (c) => privately(await c.env.ASSETS.fetch(new Request(new URL('/', c.req.url)))));
