import { AsyncLocalStorage } from 'node:async_hooks';
import type { MiddlewareHandler } from 'hono';

const store = new AsyncLocalStorage<string>();
const VALID_ID = /^[A-Za-z0-9_.:-]{8,128}$/;
const LEVELS = ['log', 'info', 'warn', 'error'] as const;

/** The id of the request (or cron run) the current code is working for, if any. */
export const currentRequestId = (): string | undefined => store.getStore();

/** Runs work with `id` as the correlation id of every log line it writes. */
export const withRequestId = <T>(id: string, work: () => T): T => store.run(id, work);

/** Adds the id to one log argument: a JSON object string gets the field, anything else a suffix. */
function tag(arg: unknown, id: string): unknown {
  if (typeof arg !== 'string') return arg;
  if (arg.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(arg);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return JSON.stringify({ ...parsed, request_id: id });
    } catch {
      // Not JSON after all: fall through to the plain suffix.
    }
  }
  return `${arg} [request_id=${id}]`;
}

let installed = false;
function installConsoleWrapper(): void {
  if (installed) return;
  installed = true;
  for (const level of LEVELS) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      const id = store.getStore();
      if (!id || args.length === 0) return original(...args);
      return original(tag(args[0], id), ...args.slice(1));
    };
  }
}
installConsoleWrapper();

/** Picks the id: a sane caller-supplied X-Request-Id, else Cloudflare's cf-ray, else a fresh UUID. */
export function pickRequestId(headers: Headers): string {
  const given = headers.get('X-Request-Id');
  if (given && VALID_ID.test(given)) return given;
  return headers.get('cf-ray') || crypto.randomUUID();
}

export const correlationMiddleware: MiddlewareHandler = async (c, next) => {
  const id = pickRequestId(c.req.raw.headers);
  await withRequestId(id, next);
  try {
    c.res.headers.set('X-Request-Id', id);
  } catch (error) {
    // Immutable headers (e.g. a proxied response): keep the response, but say the header is missing.
    console.error(JSON.stringify({ event: 'correlation_header_failed', error: String(error) }));
  }
};
