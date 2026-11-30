import type { Env } from '../env';
import { runAcceptModel, type AcceptVerdict } from '../ai/acceptCheck';
import { composeShipVerify, pageText, type ShipVerifySource } from '../ai/hubVerify';
import type { OpsClient } from '../ai/opsAgent';
import { readAcceptRepoChanges } from './acceptRepoEvidence';
import { dailyBudget, recordUsage, routeModel } from './aiusage';
import { publicShaForms } from './hubShipPlan';
import { isFullAccess } from './fullAccess';
import { loadOpsChannel, type OpsChannel } from './opsChannel';
import { vaultReady } from './opsVault';

/**
 * RT-1621 (ADR 0168): the verify pass of a ship job on the strong tier. It reads the request's criteria, the public
 * pages the project declares (GET only, fetched here) and, through the project's ops channel, its read tools; it never
 * writes. Cost goes to the 'accept' budget like every acceptance reading.
 */

export interface ShipVerifyRun { verdict: AcceptVerdict | null; stop: string; model: string; calls: number; costUsd: number; secrets: string[] }

const PAGE_MS = 10_000;

/** GET of each declared page; a page that fails is shown to the model as such (it then cannot mark the criterion met). */
async function readPages(urls: readonly string[], fetcher: typeof fetch): Promise<ShipVerifySource['pages']> {
  const pages: ShipVerifySource['pages'][number][] = [];
  for (const url of urls) {
    try {
      const res = await fetcher(url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(PAGE_MS) });
      pages.push({ url, status: res.status, text: pageText(await res.text()) });
    } catch (error) {
      console.warn(JSON.stringify({ event: 'hub_ship_page_failed', url, error: String(error).slice(0, 200) }));
      pages.push({ url, status: 0, text: `(không đọc được trang: ${String(error).slice(0, 200)})` });
    }
  }
  return pages;
}

export async function runShipVerify(
  env: Env, client: OpsClient, source: Omit<ShipVerifySource, 'pages'> & { page_urls: readonly string[]; project_id: string },
  fetcher: typeof fetch, now: number,
): Promise<ShipVerifyRun> {
  // Same daily AI budget as every acceptance reading: over it, no call (the ship hands off, a session verifies).
  if (!(await dailyBudget(env, 'accept', now)).ok) return { verdict: null, stop: 'budget', model: '', calls: 0, costUsd: 0, secrets: [] };
  const pages = await readPages(source.page_urls, fetcher);
  const { system, prefix, prompt } = composeShipVerify({ ...source, pages });
  const channel: OpsChannel | null = vaultReady(env) ? await loadOpsChannel(env, source.project_id) : null;
  const fullAccess = channel ? await isFullAccess(env) : false;
  const route = await routeModel(env, 'acceptCheck.complex', 'accept', now);
  const run = await runAcceptModel(client, route.model, {
    system, prefix, prompt,
    // Merged PRs, commits and deployments of the same repository, same quota and read log as the acceptance check.
    readRepoChanges: (input) => readAcceptRepoChanges(env, source.request.id, input),
    console: channel && (fullAccess || channel.policy.read_tools.length)
      ? { url: channel.mcpUrl, token: channel.token, readTools: channel.policy.read_tools, transport: channel.transport,
        policy: { ...channel.policy, full_access: fullAccess },
        // The merge SHA is public in this job: the model must see it in the console's answers to compare the commit.
        publicValues: publicShaForms(source.merge_sha) } : undefined,
  }, true);
  for (const usage of run.usage) await recordUsage(env, 'accept', usage, route);
  return { verdict: run.verdict, stop: run.stop, model: run.model, calls: run.calls, costUsd: run.costUsd, secrets: channel ? [channel.token] : [] };
}
