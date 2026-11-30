#!/usr/bin/env node
// Lists why delivered / partner-check requests cannot be accepted yet, grouped by blocker class (RT-1442).
//   node scripts/evidence-gap.mjs                      read the hub over MCP (RT_MCP_URL, RT_MCP_TOKEN; CF_ACCESS_CLIENT_ID/SECRET when set)
//   node scripts/evidence-gap.mjs --project pad-order  one project only
//   node scripts/evidence-gap.mjs --json               machine-readable { requests, by_class }
//   node scripts/evidence-gap.mjs --input details.json offline: an array of get_request results (no secrets needed)
// Read-only: it only calls list_requests and get_request. Class rules and capabilities live in evidenceGapCore.mjs.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { collectGaps, renderReport, selectCandidates } from './evidenceGapCore.mjs';

const CONCURRENCY = 6;

/** Body of an MCP HTTP reply: plain JSON, or the last "data:" line of an event stream. */
function parseReply(text) {
  try {
    return JSON.parse(text);
  } catch {
    const data = text.split('\n').filter((l) => l.startsWith('data:')).pop();
    if (!data) throw new Error(`unreadable MCP reply: ${text.slice(0, 120)}`);
    return JSON.parse(data.slice(5));
  }
}

function mcpCaller(env) {
  const { RT_MCP_URL, RT_MCP_TOKEN, CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET } = env;
  if (!RT_MCP_URL || !RT_MCP_TOKEN) throw new Error('RT_MCP_URL and RT_MCP_TOKEN are required (or pass --input <file>)');
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${RT_MCP_TOKEN}` };
  if (CF_ACCESS_CLIENT_ID) {
    headers['CF-Access-Client-Id'] = CF_ACCESS_CLIENT_ID;
    headers['CF-Access-Client-Secret'] = CF_ACCESS_CLIENT_SECRET ?? '';
  }
  let id = 0;
  return async (name, args) => {
    const res = await fetch(RT_MCP_URL, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: (id += 1), method: 'tools/call', params: { name, arguments: args } }) });
    if (!res.ok) throw new Error(`${name} HTTP ${res.status}`);
    const json = parseReply(await res.text());
    if (json.error || json.result?.isError) throw new Error(`${name} refused: ${JSON.stringify(json.error ?? json.result).slice(0, 200)}`);
    const text = json.result?.content?.find((c) => c.type === 'text')?.text;
    if (text === undefined) throw new Error(`${name} returned no text content`);
    return JSON.parse(text);
  };
}

async function inBatches(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

async function fetchDetails(call, project) {
  const base = project ? { project } : {};
  const [delivered, working] = await Promise.all([
    call('list_requests', { ...base, status: ['delivered'] }),
    call('list_requests', { ...base, status: ['in_progress'] }),
  ]);
  const rows = (r) => (Array.isArray(r) ? r : (r.requests ?? r.items ?? []));
  const candidates = selectCandidates([...rows(delivered), ...rows(working)]);
  return inBatches(candidates, CONCURRENCY, (r) => call('get_request', { id: r.code }));
}

export async function main(argv, env) {
  const opt = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const details = opt('--input') ? JSON.parse(readFileSync(opt('--input'), 'utf8')) : await fetchDetails(mcpCaller(env), opt('--project'));
  const gaps = collectGaps(details);
  console.log(argv.includes('--json') ? JSON.stringify(gaps, null, 2) : renderReport(gaps));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), process.env).catch((e) => {
    console.error(`evidence-gap: ${e.message}`);
    process.exit(1);
  });
}
