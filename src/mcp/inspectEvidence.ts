import type { Env } from '../env';
import { redact } from '../services/evidence';
import { readTestReport } from '../services/testReport';
import { IMAGE_TYPES, MAX_IMAGE_BYTES, base64 } from '../services/triageImages';
import { SHOT_ROLES, browserCapture, isShotRole, isViewport, roleShot, type Capture } from '../services/roleShot';
import { VOICE_STATES, browserVoiceCapture, isVoiceState, voiceShot, type VoiceCapture } from '../services/voiceShot';

/**
 * Evidence tools of the read-only inspection console (RT-0193, ADR 0037): the files and the test report of one
 * request's delivery, so the hub's AI sees screenshots and real test results instead of their names. Read only,
 * scoped to the request asked for (a file of another request reads exactly like a missing one), never draft files or
 * files of internal comments, and every call is written to inspect_reads (no timeline event: partners see none).
 */

type Row = Record<string, unknown>;
export interface McpResult { content: Array<Record<string, unknown>>; isError?: boolean }

const TEXT_MAX = 60_000;
/** Bytes read from storage for a text file: enough for TEXT_MAX characters of UTF-8. */
const TEXT_BYTES = TEXT_MAX * 4;
const FILES_MAX = 100;
const TEXT_EXT = /\.(log|md|txt|csv)$/i;

const idArg = { id: { type: 'string', description: 'Request code or number, e.g. "RT-0159" or "159".' } };
export const EVIDENCE_TOOLS = [
  {
    name: 'delivery_files',
    description: 'Files attached to one request (its own and those of public comments; never drafts or internal comments): attachment id, filename, content type, size, who uploaded it, when, and the comment it belongs to. Read only, logged.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: idArg },
  },
  {
    name: 'read_file',
    description: 'Reads one file of that request: a picture (png, jpeg, gif, webp up to 3.5 MB) comes back as an image plus a written description of what it shows; a PDF (up to 10 MB) as its text in Markdown, clipped to 60 KB with secrets masked; a text file (text, JSON, .log, .md, .txt, .csv) as text clipped to 60 KB with secrets masked; anything else as its details only. Read only, logged.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id', 'attachment_id'],
      properties: { ...idArg, attachment_id: { type: 'string', description: 'Attachment id from delivery_files.' } },
    },
  },
  {
    name: 'test_results',
    description: 'The automated test report stored with the request\'s latest delivery (command, passed, failed, skipped, failures, time) and the team\'s own verification text. Read only, logged.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: idArg },
  },
  {
    name: 'delivery_checks',
    description: 'The checks behind one request\'s latest delivery in one call (RT-0389): the structured test report (as test_results), plus a scan of the request\'s files for (a) a Playwright JSON report (reporter json: counts expected / unexpected / flaky / skipped, duration and the titles of failing tests) and (b) plain-text typecheck or test output (file names containing typecheck, tsc, vitest, jest, lint or test: the last lines and a pass/fail guess). Says which evidence is missing. Files are read like read_file (secrets masked); never drafts or internal comments. Read only, logged.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: idArg },
  },
  {
    name: 'role_screenshot',
    description: 'Screenshot of the request\'s page on Request Tracking as a partner or as the owner sees it, taken by the hub in a headless browser signed in as a dedicated test account of that role. The test session sees only this request and its own files, cannot change anything, lasts a few minutes and is revoked right after. Never anyone\'s real screen or session. Logged.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id', 'role'],
      properties: {
        ...idArg,
        role: { type: 'string', enum: SHOT_ROLES, description: 'Whose view: "partner" (the requester\'s organisation) or "owner".' },
        viewport: { type: 'string', enum: ['desktop', 'mobile'], description: 'Screen size, default desktop (1280 wide); mobile is 390 wide.' },
      },
    },
  },
  {
    name: 'voice_screenshot',
    description: 'Screenshot of the running "Nói để tạo yêu cầu" page (/voice) as a partner or the owner sees it, in one state, with a synthetic microphone (an oscillator with speech-like bursts, never anyone\'s voice). States: "idle" waiting to talk; "listening" mic on, level meter and clock moving; "transcribe" one full spoken turn: the bursts stop, the page stops by itself after the silence and sends the recording to the real server transcription (a tone has no words, so expect the "not heard clearly" answer); "confirm" a typed description (text, default a complete sample) goes through the real assistant until it answers, showing the confirmation card when ready. Returns the picture plus what the page showed (status line, live words, last messages, confirmation card present, errors) and the intake calls with their HTTP status. Test account, capture session scoped to the request id given and revoked right after; the card is never pressed, so no request is created. Logged.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id', 'role', 'state'],
      properties: {
        ...idArg,
        role: { type: 'string', enum: SHOT_ROLES, description: 'Whose view: "partner" or "owner".' },
        state: { type: 'string', enum: VOICE_STATES, description: 'Which moment to capture.' },
        viewport: { type: 'string', enum: ['desktop', 'mobile'], description: 'Screen size, default desktop.' },
        text: { type: 'string', description: 'For state "confirm": what to type to the assistant (max 1500 characters).' },
      },
    },
  },
] as const;

const json = (value: unknown, isError = false): McpResult =>
  ({ content: [{ type: 'text', text: JSON.stringify(value, null, 1) }], ...(isError ? { isError } : {}) });

/** One audit row per read, plus a structured log line; a failed write is logged and fails the read (no silent gap). */
async function logRead(env: Env, requestId: number, tool: string, attachmentId: string | null, found: boolean): Promise<void> {
  await env.DB.prepare('INSERT INTO inspect_reads (request_id, tool, attachment_id, actor, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(requestId, tool, attachmentId, 'inspect', new Date().toISOString()).run();
  console.log(JSON.stringify({ event: 'inspect_read', request: requestId, tool, attachment: attachmentId, found }));
}

const VISIBLE = 'a.request_id = ? AND a.draft = 0 AND (a.comment_id IS NULL OR c.internal = 0)';

async function deliveryFiles(env: Env, id: number): Promise<McpResult> {
  const request = await env.DB.prepare('SELECT id FROM requests WHERE id = ?').bind(id).first<Row>();
  await logRead(env, id, 'delivery_files', null, request !== null);
  if (!request) return json({ code: 'NOT_FOUND', message: `No request ${id}.` }, true);
  const files = await env.DB.prepare(
    `SELECT a.id AS attachment_id, a.filename, a.content_type, a.size, a.uploaded_by, a.created_at, a.comment_id
       FROM attachments a LEFT JOIN comments c ON c.id = a.comment_id
      WHERE ${VISIBLE} ORDER BY a.created_at, a.id LIMIT ${FILES_MAX}`,
  ).bind(id).all<Row>();
  return json({ request: id, files: files.results ?? [] });
}

const isImage = (type: string): boolean => (IMAGE_TYPES as readonly string[]).includes(type);
const isPdf = (type: string, name: string): boolean => type === 'application/pdf' || /\.pdf$/i.test(name);
/** Larger PDFs are details only: conversion time and memory stay bounded. */
const MAX_PDF_BYTES = 10_000_000;

/** Markdown of a PDF or a picture through Workers AI; null with the reason when it is not available or fails. */
async function toMarkdown(env: Env, name: string, type: string, bytes: Uint8Array): Promise<{ text: string } | { error: string }> {
  if (!env.AI?.toMarkdown) return { error: 'document conversion is not configured on this hub' };
  try {
    const [out] = await env.AI.toMarkdown([{ name, blob: new Blob([bytes], { type }) }]);
    if (!out || out.error || typeof out.data !== 'string') return { error: out?.error ?? 'no text came back' };
    return { text: out.data };
  } catch (error) {
    const reason = error instanceof Error ? error.message.slice(0, 200) : 'unknown error';
    console.error(JSON.stringify({ event: 'inspect_to_markdown_failed', file: name, error: reason }));
    return { error: reason };
  }
}

const isText = (type: string, name: string): boolean => type.startsWith('text/') || type === 'application/json' || TEXT_EXT.test(name);

async function readFile(env: Env, id: number, attachmentId: string): Promise<McpResult> {
  const file = attachmentId
    ? await env.DB.prepare(
      `SELECT a.id AS attachment_id, a.filename, a.content_type, a.size, a.uploaded_by, a.created_at, a.comment_id, a.r2_key
         FROM attachments a LEFT JOIN comments c ON c.id = a.comment_id WHERE a.id = ? AND ${VISIBLE}`,
    ).bind(attachmentId, id).first<Row>()
    : null;
  await logRead(env, id, 'read_file', attachmentId || null, file !== null);
  // Same answer for another request's file, a draft, an internal one or none at all: nothing to probe.
  const missing = json({ code: 'NOT_FOUND', message: `No file ${attachmentId} on request ${id}.` }, true);
  if (!file) return missing;
  const { r2_key: key, ...meta } = file;
  const type = String(meta.content_type);
  const size = Number(meta.size);
  const image = isImage(type);
  const pdf = !image && isPdf(type, String(meta.filename));
  if (image && size > MAX_IMAGE_BYTES) return json({ ...meta, note: 'Picture larger than 3.5 MB: details only.' });
  if (pdf && size > MAX_PDF_BYTES) return json({ ...meta, note: 'PDF larger than 10 MB: details only.' });
  if (!image && !pdf && !isText(type, String(meta.filename))) return json({ ...meta, note: 'Not a picture, PDF or text file: details only.' });
  const object = await env.FILES.get(String(key), image || pdf ? undefined : { range: { offset: 0, length: TEXT_BYTES } });
  if (!object) {
    console.warn(JSON.stringify({ event: 'inspect_file_missing', request: id, attachment: attachmentId }));
    return missing;
  }
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (image) {
    // The MCP connector passes only text on to the model, so the picture also comes with a written description.
    const described = await toMarkdown(env, String(meta.filename), type, bytes);
    const description = 'text' in described ? redact(described.text.slice(0, TEXT_MAX)) : `(no description: ${described.error})`;
    return {
      content: [
        { type: 'text', text: JSON.stringify(meta, null, 1) },
        { type: 'text', text: `Picture description (Workers AI):\n${description}` },
        { type: 'image', data: base64(bytes), mimeType: type },
      ],
    };
  }
  if (pdf) {
    const converted = await toMarkdown(env, String(meta.filename), 'application/pdf', bytes);
    if ('error' in converted) return json({ ...meta, note: `PDF text could not be read: ${converted.error}.` });
    const clipped = converted.text.length > TEXT_MAX;
    const body = redact(converted.text.slice(0, TEXT_MAX));
    return {
      content: [
        { type: 'text', text: JSON.stringify({ ...meta, clipped, format: 'markdown from PDF' }, null, 1) },
        { type: 'text', text: clipped ? `${body}\n… [clipped at ${TEXT_MAX} characters]` : body },
      ],
    };
  }
  const decoded = new TextDecoder().decode(bytes);
  const clipped = decoded.length > TEXT_MAX || size > TEXT_BYTES;
  const body = redact(decoded.slice(0, TEXT_MAX));
  return {
    content: [
      { type: 'text', text: JSON.stringify({ ...meta, clipped }, null, 1) },
      { type: 'text', text: clipped ? `${body}\n… [clipped at ${TEXT_MAX} characters]` : body },
    ],
  };
}

async function testResults(env: Env, id: number): Promise<McpResult> {
  const row = await env.DB.prepare('SELECT id, status, delivered_at, verification, partner_check, test_report FROM requests WHERE id = ?')
    .bind(id).first<Row>();
  await logRead(env, id, 'test_results', null, row !== null);
  if (!row) return json({ code: 'NOT_FOUND', message: `No request ${id}.` }, true);
  return json({
    request: id, status: row.status, delivered_at: row.delivered_at ?? null,
    verification: redact(String(row.verification ?? '')), partner_check: String(row.partner_check ?? ''),
    tests: readTestReport(row.test_report),
  });
}

async function screenshot(env: Env, id: number, args: Record<string, unknown>, capture?: Capture): Promise<McpResult> {
  const role = args.role;
  const viewport = args.viewport ?? 'desktop';
  if (!isShotRole(role) || !isViewport(viewport)) {
    return json({ code: 'INVALID', message: 'role must be "partner" or "owner"; viewport "desktop" or "mobile".' }, true);
  }
  const shooter = capture ?? (env.BROWSER ? browserCapture(env.BROWSER) : null);
  if (!shooter) {
    await logRead(env, id, 'role_screenshot', role, false);
    return json({ code: 'UNAVAILABLE', message: 'Browser rendering is not configured on this hub.' }, true);
  }
  let shot;
  try {
    shot = await roleShot(env, shooter, id, role, viewport);
  } catch (error) {
    await logRead(env, id, 'role_screenshot', role, false);
    console.error(JSON.stringify({ event: 'role_screenshot_failed', request: id, role, error: error instanceof Error ? error.message : String(error) }));
    return json({ code: 'CAPTURE_FAILED', message: 'The page could not be captured; try again shortly.' }, true);
  }
  await logRead(env, id, 'role_screenshot', role, shot !== null);
  if (!shot) return json({ code: 'NOT_FOUND', message: `No request ${id}.` }, true);
  const meta = { request: id, role: shot.role, test_account: shot.account, page: shot.url, viewport: shot.viewport, taken_at: new Date().toISOString() };
  return { content: [{ type: 'text', text: JSON.stringify(meta, null, 1) }, { type: 'image', data: base64(shot.png), mimeType: 'image/png' }] };
}

async function voiceScreenshot(env: Env, id: number, args: Record<string, unknown>, capture?: VoiceCapture): Promise<McpResult> {
  const { role, state } = args;
  const viewport = args.viewport ?? 'desktop';
  if (!isShotRole(role) || !isViewport(viewport) || !isVoiceState(state)) {
    return json({ code: 'INVALID', message: `role must be "partner" or "owner"; state one of ${VOICE_STATES.join(', ')}; viewport "desktop" or "mobile".` }, true);
  }
  const text = typeof args.text === 'string' && args.text.trim() ? args.text.trim() : undefined;
  const shooter = capture ?? (env.BROWSER ? browserVoiceCapture(env.BROWSER) : null);
  if (!shooter) {
    await logRead(env, id, 'voice_screenshot', `${role}:${state}`, false);
    return json({ code: 'UNAVAILABLE', message: 'Browser rendering is not configured on this hub.' }, true);
  }
  let shot;
  try {
    shot = await voiceShot(env, shooter, id, role, viewport, state, text);
  } catch (error) {
    await logRead(env, id, 'voice_screenshot', `${role}:${state}`, false);
    console.error(JSON.stringify({ event: 'voice_screenshot_failed', request: id, role, state, error: error instanceof Error ? error.message : String(error) }));
    return json({ code: 'CAPTURE_FAILED', message: `The page could not be captured in state ${state}: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown error'}.` }, true);
  }
  await logRead(env, id, 'voice_screenshot', `${role}:${state}`, shot !== null);
  if (!shot) return json({ code: 'NOT_FOUND', message: `No request ${id}.` }, true);
  const meta = { request: id, role: shot.role, test_account: shot.account, page: shot.url, viewport: shot.viewport, state: shot.state, seen: shot.seen, taken_at: new Date().toISOString() };
  return { content: [{ type: 'text', text: JSON.stringify(meta, null, 1) }, { type: 'image', data: base64(shot.png), mimeType: 'image/png' }] };
}

const JSON_BYTES_MAX = 4_000_000;
const SCAN_JSON_MAX = 3;
const SCAN_TEXT_MAX = 5;
const FAIL_TITLES_MAX = 20;
const TAIL_LINES = 15;
const CHECK_NAME = /typecheck|tsc|vitest|jest|lint|test/i;
const FAIL_WORDS = /\berror TS\d+|\bfail(?:ed|ures?)?\b|✗|✘|[1-9]\d* errors?\b/gi;
const PASS_WORDS = /\b(\d+ passed|all tests passed|0 errors?|no errors|found 0 errors|tests? passed)\b|✓/i;

interface PwSpec { title?: string; ok?: boolean; file?: string; tests?: Array<{ status?: string }> }
interface PwSuite { title?: string; specs?: PwSpec[]; suites?: PwSuite[] }

/** Titles of the specs that did not pass, "suite > spec", from a Playwright JSON report. */
function failingTitles(suites: PwSuite[] | undefined, trail: string[] = [], out: string[] = []): string[] {
  for (const suite of suites ?? []) {
    const path = suite.title ? [...trail, suite.title] : trail;
    for (const spec of suite.specs ?? []) {
      const bad = spec.ok === false || (spec.tests ?? []).some((t) => t.status === 'unexpected');
      if (bad && out.length < FAIL_TITLES_MAX) out.push(redact([...path, spec.title ?? ''].filter(Boolean).join(' > ')).slice(0, 200));
    }
    failingTitles(suite.suites, path, out);
  }
  return out;
}

/** Summary of a Playwright JSON report, or null when the text is not one. */
export function summarizePlaywright(text: string): Record<string, unknown> | null {
  let report: { stats?: Record<string, unknown>; suites?: PwSuite[] };
  try {
    report = JSON.parse(text) as typeof report;
  } catch {
    // Any other JSON attachment (not a Playwright report) simply is not one; the caller leaves it out.
    return null;
  }
  if (!report || typeof report !== 'object' || !report.stats || typeof report.stats !== 'object' || !Array.isArray(report.suites)) return null;
  const { expected = 0, unexpected = 0, flaky = 0, skipped = 0, duration = 0 } = report.stats as Record<string, number>;
  return {
    kind: 'playwright', passed: expected, failed: unexpected, flaky, skipped, duration_ms: Math.round(Number(duration)),
    verdict: Number(unexpected) === 0 && Number(expected) > 0 ? 'pass' : Number(unexpected) > 0 ? 'fail' : 'no tests ran',
    failing: failingTitles(report.suites),
  };
}

/** Last lines and a pass/fail guess of a typecheck or test log. */
export function summarizeLog(text: string): Record<string, unknown> {
  const lines = redact(text).split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
  const tail = lines.slice(-TAIL_LINES);
  // Each match stands alone: "0 failed" is no failure, but "0 errors, 1 failed" still is.
  const failed = tail.some((l) => [...l.matchAll(FAIL_WORDS)].some((m) => !/\b0 $/.test(l.slice(0, m.index))));
  const passed = tail.some((l) => PASS_WORDS.test(l));
  return { kind: 'log', verdict: failed ? 'fail' : passed ? 'pass' : 'unknown', last_lines: tail.map((l) => l.slice(0, 300)) };
}

async function deliveryChecks(env: Env, id: number): Promise<McpResult> {
  const row = await env.DB.prepare('SELECT id, status, delivered_at, verification, test_report FROM requests WHERE id = ?').bind(id).first<Row>();
  await logRead(env, id, 'delivery_checks', null, row !== null);
  if (!row) return json({ code: 'NOT_FOUND', message: `No request ${id}.` }, true);
  const files = await env.DB.prepare(
    `SELECT a.id AS attachment_id, a.filename, a.content_type, a.size, a.created_at, a.r2_key
       FROM attachments a LEFT JOIN comments c ON c.id = a.comment_id
      WHERE ${VISIBLE} ORDER BY a.created_at DESC, a.id LIMIT ${FILES_MAX}`,
  ).bind(id).all<Row>();
  const delivered = String(row.delivered_at ?? '');
  const playwright: Array<Record<string, unknown>> = [];
  const logs: Array<Record<string, unknown>> = [];
  const skipped: Array<Record<string, unknown>> = [];
  let jsonTried = 0;
  for (const file of files.results ?? []) {
    const name = String(file.filename);
    const type = String(file.content_type);
    const size = Number(file.size);
    const meta = { attachment_id: file.attachment_id, filename: name, size, uploaded_at: file.created_at, after_delivery: delivered !== '' && String(file.created_at) >= delivered };
    const asJson = type === 'application/json' || /\.json$/i.test(name);
    const asLog = !asJson && CHECK_NAME.test(name) && isText(type, name);
    if (asJson && jsonTried >= SCAN_JSON_MAX) {
      skipped.push({ ...meta, reason: `Not scanned: only the newest ${SCAN_JSON_MAX} JSON files are read; use read_file.` });
    } else if (asJson) {
      jsonTried += 1;
      if (size > JSON_BYTES_MAX) { skipped.push({ ...meta, reason: 'JSON larger than 4 MB: read it with read_file (clipped) instead.' }); continue; }
      const object = await env.FILES.get(String(file.r2_key));
      if (!object) { console.warn(JSON.stringify({ event: 'inspect_file_missing', request: id, attachment: meta.attachment_id })); continue; }
      const summary = summarizePlaywright(new TextDecoder().decode(await object.arrayBuffer()));
      if (summary) playwright.push({ ...meta, ...summary });
      else skipped.push({ ...meta, reason: 'not a Playwright JSON report (invalid JSON or no stats/suites)' });
    } else if (asLog && logs.length < SCAN_TEXT_MAX) {
      const object = await env.FILES.get(String(file.r2_key), { range: { offset: Math.max(0, size - TEXT_BYTES), length: TEXT_BYTES } });
      if (!object) { console.warn(JSON.stringify({ event: 'inspect_file_missing', request: id, attachment: meta.attachment_id })); continue; }
      logs.push({ ...meta, ...summarizeLog(new TextDecoder().decode(await object.arrayBuffer()).slice(-TEXT_MAX)) });
    }
  }
  const tests = readTestReport(row.test_report);
  const missing = [
    ...(tests ? [] : ['test_report: the delivery carries no structured test report']),
    ...(playwright.length ? [] : [skipped.length ? 'playwright: no readable Playwright JSON report (see skipped for the JSON files that were not one)' : 'playwright: no Playwright JSON report (reporter json) is attached']),
    ...(logs.some((l) => /typecheck|tsc/i.test(String(l.filename))) ? [] : ['typecheck: no typecheck/tsc output file is attached']),
    ...(logs.some((l) => !/typecheck|tsc/i.test(String(l.filename))) ? [] : ['test log: no plain-text test output file is attached']),
  ];
  return json({
    request: id, status: row.status, delivered_at: row.delivered_at ?? null, verification: redact(String(row.verification ?? '')),
    tests, playwright_reports: playwright, logs, skipped, missing_evidence: missing,
  });
}

/** Runs one evidence tool; undefined when `name` is not one of them. `capture`/`voiceCapture` replace the browser in tests. */
export async function callEvidenceTool(
  env: Env, name: string, id: number, args: Record<string, unknown>, capture?: Capture, voiceCapture?: VoiceCapture,
): Promise<McpResult | undefined> {
  if (name === 'role_screenshot') return screenshot(env, id, args, capture);
  if (name === 'voice_screenshot') return voiceScreenshot(env, id, args, voiceCapture);
  if (name === 'delivery_files') return deliveryFiles(env, id);
  if (name === 'read_file') return readFile(env, id, typeof args.attachment_id === 'string' ? args.attachment_id.trim().slice(0, 64) : '');
  if (name === 'test_results') return testResults(env, id);
  if (name === 'delivery_checks') return deliveryChecks(env, id);
  return undefined;
}
