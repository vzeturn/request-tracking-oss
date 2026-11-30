import type { Env } from '../env';

const API = 'https://discord.com/api/v10';

/**
 * Discord carries only decision cards and their owner re-pings (RT-0864, ADR 0116): the owner asked for them there,
 * so they need only the bot token and a channel. DISCORD_DECISIONS=off silences them (docs/DISCORD_SETUP.md).
 */
export const decisionCardsEnabled = (env: Env): boolean =>
  env.DISCORD_DECISIONS !== 'off' && Boolean(env.DISCORD_BOT_TOKEN && (env.DISCORD_OWNER_CHANNEL_ID || env.DISCORD_CHANNEL_ID));

/** Discord's message flag that posts without a push or desktop notification ("@silent"). */
export const SUPPRESS_NOTIFICATIONS = 1 << 12;

/**
 * In Vietnamese "ai" is also "who", and Discord shows "AI đang làm" in the same type as everything else; the robot
 * marks every standalone "AI" as the assistant at a glance (push notifications included, where code spans show raw).
 */
export const markAi = (text: string): string => text.replace(/(?<!🤖 )\bAI\b/g, '🤖 AI');

const VN_OFFSET_MS = 7 * 3600_000;
/** A UTC instant written out in text: ISO with Z or +00:00, or SQLite's "YYYY-MM-DD HH:MM:SS" (always UTC here). */
const UTC_STAMP = /\b(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::\d\d(?:\.\d+)?)?(Z|[+-]00:?00)?(?![\d:])/g;

/**
 * The owner reads Discord in Vietnam time (RT-0504): every UTC instant in a message's text becomes "16:02 21/11/2026"
 * in UTC+7. A time without a zone is converted only in SQLite's space-separated form, which the hub writes in UTC.
 */
export function vnTimes(text: string): string {
  return text.replace(UTC_STAMP, (match, y: string, mo: string, d: string, h: string, mi: string, zone: string | undefined) => {
    if (!zone && match.includes('T')) return match;
    const at = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi));
    if (Number.isNaN(at)) return match;
    const vn = new Date(at + VN_OFFSET_MS).toISOString();
    return `${vn.slice(11, 16)} ${vn.slice(8, 10)}/${vn.slice(5, 7)}/${vn.slice(0, 4)}`;
  });
}

/** What a person reads in an outgoing text: the assistant marked, times in Vietnam time. */
const readable = (text: string): string => markAi(vnTimes(text));

interface EmbedField { name?: string; value?: string; [key: string]: unknown }
interface Embed { title?: string; description?: string; fields?: EmbedField[]; footer?: { text?: string }; [key: string]: unknown }
/** Prepares the readable parts of an outgoing message (text, embed titles, bodies, fields, footers) for a person. */
export function withAiMark<T>(body: T): T {
  if (!body || typeof body !== 'object') return body;
  const message = body as { content?: unknown; embeds?: Embed[] };
  const embed = (e: Embed): Embed => ({
    ...e,
    ...(e.title ? { title: readable(e.title) } : {}),
    ...(e.description ? { description: readable(e.description) } : {}),
    ...(Array.isArray(e.fields) ? { fields: e.fields.map((f) => ({ ...f, ...(f.value ? { value: readable(f.value) } : {}), ...(f.name ? { name: readable(f.name) } : {}) })) } : {}),
    ...(e.footer?.text ? { footer: { ...e.footer, text: readable(e.footer.text) } } : {}),
  });
  return {
    ...body,
    ...(typeof message.content === 'string' ? { content: readable(message.content) } : {}),
    ...(Array.isArray(message.embeds) ? { embeds: message.embeds.map(embed) } : {}),
  };
}

/** Calls the Discord REST API as the bot. Throws with the status and body so the caller's log says why. */
export async function discord<T>(env: Env, method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(withAiMark(body)),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) {
    throw new Error(`Discord ${method} ${path} -> ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }
  return (response.status === 204 ? null : await response.json()) as T;
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

/** Verifies the Ed25519 signature Discord puts on every interaction; anything unsigned is not from Discord. */
export async function verifySignature(publicKeyHex: string, signatureHex: string, timestamp: string, body: string): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/i.test(publicKeyHex) || !/^[0-9a-f]{128}$/i.test(signatureHex)) return false;
  const key = await crypto.subtle.importKey('raw', hexToBytes(publicKeyHex), { name: 'Ed25519' }, false, ['verify']);
  return crypto.subtle.verify('Ed25519', key, hexToBytes(signatureHex), new TextEncoder().encode(timestamp + body));
}
