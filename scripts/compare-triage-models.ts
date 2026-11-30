/**
 * RT-0965: reads the same requests with two models as the escalated pre-review and prints a comparison table.
 *
 *   ANTHROPIC_API_KEY_EVAL=… pnpm tsx scripts/compare-triage-models.ts requests.json [--a claude-opus-5-5] [--b claude-sonnet-5-5]
 *
 * requests.json: an array of hub request rows (id, project_name, type, priority, title, description, …).
 * Two readings are "equivalent" when recommendation, tier, compliance and owner_only agree (what the hub acts on).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { anthropicTriager } from '../src/ai/triager';
import { composeTriageBrief } from '../src/ai/triagePrompt';
import type { Env } from '../src/env';

const arg = (name: string): string | undefined => {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
};

type Row = Record<string, unknown>;
interface Reading { rec: string; tier: string; compliance: string; owner_only: boolean; type: string; priority: string; costUsd: number }

const agree = (a: Reading, b: Reading): boolean =>
  a.rec === b.rec && a.tier === b.tier && a.compliance === b.compliance && a.owner_only === b.owner_only;

async function read(model: string, request: Row): Promise<Reading> {
  const key = process.env.ANTHROPIC_API_KEY_EVAL ?? process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('set ANTHROPIC_API_KEY_EVAL');
  // The model is read on the escalation route, as in production (same effort and token budget).
  const env = { ANTHROPIC_API_KEY: key, TRIAGE_ESCALATE_MODEL: model } as unknown as Env;
  const triager = anthropicTriager(env, model);
  if (!triager) throw new Error('triager unavailable');
  const { brief } = composeTriageBrief({
    request: { ...request, project_id: request.project_id ?? '' },
    project: { name: String(request.project_name ?? request.project_id ?? ''), description: '' },
    knowledge: { summary: '', snapshot: '' }, others: [], comments: [], files: 0, seen: 0,
  });
  const out = await triager(brief);
  if (!out.verdict) throw new Error(`no verdict from ${model} for ${String(request.code)}`);
  const v = out.verdict;
  return { rec: v.recommendation, tier: v.tier, compliance: v.compliance, owner_only: v.owner_only, type: v.suggested_type, priority: v.suggested_priority, costUsd: out.costUsd };
}

async function main(): Promise<void> {
  const file = process.argv[2];
  if (!file) throw new Error('usage: compare-triage-models.ts requests.json [--a model] [--b model]');
  const a = arg('a') ?? 'claude-opus-5-5';
  const b = arg('b') ?? 'claude-sonnet-5-5';
  const requests = JSON.parse(readFileSync(file, 'utf8')) as Row[];
  const lines = [`| Yêu cầu | Loại/ưu tiên gửi | ${a}: khuyến nghị · tier · tuân thủ · owner_only · loại/ưu tiên | ${b}: như trên | Tương đương |`, '|---|---|---|---|---|'];
  let same = 0;
  const cost = { a: 0, b: 0 };
  for (const request of requests) {
    const [ra, rb] = await Promise.all([read(a, request), read(b, request)]);
    const ok = agree(ra, rb);
    if (ok) same += 1;
    cost.a += ra.costUsd; cost.b += rb.costUsd;
    const cell = (r: Reading): string => `${r.rec} · ${r.tier} · ${r.compliance} · ${r.owner_only ? 'owner' : '-'} · ${r.type}/${r.priority}`;
    lines.push(`| ${String(request.code)} | ${String(request.type)}/${String(request.priority)} | ${cell(ra)} | ${cell(rb)} | ${ok ? 'có' : 'KHÔNG'} |`);
    process.stdout.write(`${lines[lines.length - 1]}\n`);
  }
  lines.push('', `Tương đương: ${same}/${requests.length}. Chi phí: ${a} ${cost.a.toFixed(4)} USD, ${b} ${cost.b.toFixed(4)} USD.`);
  const out = arg('out');
  if (out) writeFileSync(out, `${lines.join('\n')}\n`);
  process.stdout.write(`\n${lines.at(-1)}\n`);
}

main().catch((error) => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exit(1); });
