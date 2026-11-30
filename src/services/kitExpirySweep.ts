import type { Env } from '../env';
import { TERMINAL_STATUSES } from '../shared';
import { fileProposal } from './aiLoop';
import { mergeKitSecrets, openKit, setCloudKit } from './cloudPass';
import { systemCtx } from './aiLoop';
import { appNumericId, flyAppOf, mintDeployToken, type Fetcher } from './flyMint';
import {
  decide, kindOf, loadPolicy, longEnough, renewStrategyOf, statusOf,
  type ExpiryPolicy, type KeyAction, type KeyKind, type KeyStatus, type ProbeResult, type RenewStrategy,
} from './kitExpiry';
import { createCloudflareReplacement, deleteCloudflareToken, flyExpiryMs, probeCloudflare, probeFlyApp, probeAws, probeFlyOrg, probeGitHub, probeProviderKey, probeSentry } from './kitProbes';
import { getSetting, setSetting } from './settings';
import { checkVaultSecretIds, KIT_SECRET_NAMES } from './vaultRotation';
import { isSharedKit, SHARED_KIT_HOME_PROJECT } from './sharedKits';

/**
 * The daily kit-expiry sweep (RT-1083, ADR 0134). For every key of every project kit: classify, probe where a probe
 * exists (Fly, Cloudflare, Vault), store the result in `kit_key_meta`, then act: renew a Fly/Cloudflare key that is
 * revoked or expiring (the new key proven before the old one goes), drop a Fly token of an app that no longer exists,
 * and file one request (to be worked with request_capability) for a key nobody renews that fails or expires within
 * alert_before_days. Never throws for one key; names only in logs, never a value.
 */

export const SWEEP_ACTOR = 'hub:kit-expiry';
const SWEEP_AGENT = { kind: 'agent', id: SWEEP_ACTOR, name: 'Hub (hạn khoá kit)', source: 'mcp' } as const;
/** The keyring project: its FLY_ORG_TOKEN is tried first when a Fly token is cut. */
const KEYRING_PROJECT = 'request-tracking';

interface KitNames { project_id: string; names: string[] }

async function allKitNames(env: Env): Promise<KitNames[]> {
  const { results } = await env.DB.prepare('SELECT project_id, names FROM cloud_kits ORDER BY project_id').all<{ project_id: string; names: string }>();
  const kits = results.map((row) => ({ project_id: row.project_id, names: JSON.parse(row.names) as string[] }));
  return [...kits.filter((kit) => kit.project_id === KEYRING_PROJECT), ...kits.filter((kit) => kit.project_id !== KEYRING_PROJECT)];
}

/** Distinct FLY_ORG_TOKEN values: the project's own kit first, then every other kit in `kits` order. */
async function orgTokensFor(env: Env, kits: KitNames[], project: string): Promise<string[]> {
  const order = [project, ...kits.map((kit) => kit.project_id).filter((id) => id !== project)];
  const tokens: string[] = [];
  for (const id of order) {
    const names = kits.find((k) => k.project_id === id)?.names.filter((n) => /^FLY_ORG_TOKEN(_[A-Z0-9_]+)?$/.test(n)) ?? [];
    if (names.length === 0) continue;
    const kit = await openKit(env, id);
    for (const name of names) {
      const token = kit[name];
      if (token && !tokens.includes(token)) tokens.push(token);
    }
  }
  return tokens;
}
const DAY_KEY = 'kit_expiry_day';
const DAY_MS = 86_400_000;
const vnDay = (ms: number): string => new Date(ms + 7 * 3_600_000).toISOString().slice(0, 10);

export interface KeyRow {
  project_id: string; name: string; kind: KeyKind; expires_at: string; last_checked_at: string;
  last_status: KeyStatus; renew_strategy: RenewStrategy; note: string;
}
export interface SweepReport {
  skipped?: 'not_due';
  checked: number;
  renewed: string[];
  removed: string[];
  alerted: Array<{ key: string; request: number | null }>;
  failed: string[];
}
export interface SweepDeps { fetcher?: Fetcher; file?: typeof fileProposal; vaultDays?: Record<string, number | null> }

const iso = (ms: number | null): string => (ms === null ? '' : new Date(ms).toISOString());
const keyOf = (project: string, name: string): string => `${project}/${name}`;

/** Vault secret-id names -> days left, from one dry-run check (renewal stays with vaultRotation). */
async function vaultDays(env: Env, now: number): Promise<Record<string, number | null>> {
  const out: Record<string, number | null> = {};
  try {
    const report = await checkVaultSecretIds(env, now, { dryRun: true });
    for (const check of report.checked) out[KIT_SECRET_NAMES[check.role]] = check.days_left;
  } catch (error) {
    console.warn(JSON.stringify({ event: 'kit_expiry_vault_probe_failed', error: error instanceof Error ? error.name : 'Error' }));
  }
  return out;
}

interface Ctx2 { env: Env; now: number; policy: ExpiryPolicy; deps: SweepDeps; report: SweepReport; kits: KitNames[] }

async function probeKey(c: Ctx2, project: string, name: string, kind: KeyKind, value: string | undefined, app: string | null, kit: Record<string, string> = {}): Promise<{ probe: ProbeResult; note: string }> {
  if (!value) return { probe: { status: 'unknown', expiresMs: null }, note: 'khoá không đọc được từ kit' };
  const fetcher = c.deps.fetcher;
  if (kind === 'fly_app') {
    if (!app) {
      const expiresMs = flyExpiryMs(value);
      return { probe: { status: expiresMs === null ? 'unknown' : 'ok', expiresMs }, note: 'khoá Fly không gắn app: chỉ đọc hạn trong token' };
    }
    return { probe: await probeFlyApp(value, app, fetcher), note: `app ${app}` };
  }
  if (kind === 'fly_org') return { probe: await probeFlyOrg(value, fetcher), note: '' };
  if (kind === 'cloudflare_api') {
    const result = await probeCloudflare(value, fetcher);
    return { probe: { status: result.status, expiresMs: result.expiresMs }, note: result.expiresMs === null && result.status === 'ok' ? 'token Cloudflare không đặt hạn' : '' };
  }
  if (kind === 'github_token') return { probe: await probeGitHub(value, fetcher), note: '' };
  if (kind === 'sentry_token') return { probe: await probeSentry(value, fetcher), note: '' };
  if (kind === 'provider_key') return { probe: await probeProviderKey(name, value, fetcher), note: 'kiểm bằng một lệnh đọc của nhà cung cấp' };
  if (kind === 'config') return { probe: { status: 'ok', expiresMs: null }, note: 'cấu hình, không phải bí mật: không hết hạn' };
  if (kind === 'third_party' || kind === 'cf_access_service' || kind === 'kit_key') {
    return { probe: { status: 'static', expiresMs: null }, note: 'bí mật không có trình kiểm tự động; hạn ghi tay bằng set_expiry' };
  }
  if (kind === 'aws_key') {
    const suffix = name.replace(/^AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY)/, '');
    const id = kit[`AWS_ACCESS_KEY_ID${suffix}`];
    const secret = kit[`AWS_SECRET_ACCESS_KEY${suffix}`];
    if (!id || !secret) return { probe: { status: 'unknown', expiresMs: null }, note: 'thiếu nửa còn lại của cặp khoá AWS' };
    return { probe: await probeAws(id, secret, fetcher), note: 'cặp khoá AWS, kiểm bằng STS GetCallerIdentity' };
  }
  if (kind === 'vault') {
    if (!(name in KIT_NAMES_BY_VALUE)) return { probe: { status: 'ok', expiresMs: null }, note: 'role id, không hết hạn' };
    const days = c.deps.vaultDays?.[name];
    if (days === undefined) return { probe: { status: 'unknown', expiresMs: null }, note: 'chưa kiểm được Vault' };
    return { probe: { status: 'ok', expiresMs: days === null ? null : c.now + days * DAY_MS }, note: 'xoay vòng bởi vaultRotation' };
  }
  return { probe: { status: 'unknown', expiresMs: null }, note: 'không có cách kiểm' };
}
const KIT_NAMES_BY_VALUE: Record<string, true> = Object.fromEntries(Object.values(KIT_SECRET_NAMES).map((n) => [n, true]));

/** Renews one Fly or Cloudflare key; returns the new expiry (null = none known) and a note, or null when it could not. */
async function renew(c: Ctx2, project: string, name: string, kind: KeyKind, value: string, app: string | null): Promise<{ expiresMs: number | null; note: string } | null> {
  const fetcher = c.deps.fetcher;
  if (kind === 'fly_app' && app) {
    const orgTokens = await orgTokensFor(c.env, c.kits, project);
    const token = orgTokens.length ? await mintDeployToken(orgTokens, app, fetcher) : null;
    if (!token) return null;
    const proof = await probeFlyApp(token, app, fetcher);
    if (proof.status !== 'ok' || !longEnough(proof.expiresMs, c.policy, c.now)) return null;
    await mergeKitSecrets(c.env, project, { [name]: token }, SWEEP_ACTOR, c.now);
    return { expiresMs: proof.expiresMs, note: `cấp lại từ FLY_ORG_TOKEN; token cũ cùng gốc, thu hồi khi đổi token org` };
  }
  if (kind === 'cloudflare_api') {
    const fresh = await createCloudflareReplacement(value, c.now, c.policy.min_valid_days + 10, fetcher);
    if (!fresh || !longEnough(fresh.expiresMs, c.policy, c.now)) return null;
    await mergeKitSecrets(c.env, project, { [name]: fresh.token }, SWEEP_ACTOR, c.now);
    const revoked = await deleteCloudflareToken(value, fresh.oldId, fetcher);
    return { expiresMs: fresh.expiresMs, note: revoked ? 'cấp lại, token cũ đã thu hồi' : 'cấp lại; thu hồi token cũ lỗi, cần xoá tay' };
  }
  return null;
}

async function appConfirmedGone(c: Ctx2, project: string, name: string): Promise<boolean> {
  const app = flyAppOf(name);
  const orgTokens = app ? await orgTokensFor(c.env, c.kits, project) : [];
  if (!app || orgTokens.length === 0) return false;
  for (const token of orgTokens) {
    if ((await appNumericId(token, app, c.deps.fetcher)) !== null) return false;
  }
  return true;
}

async function hasOpenAlert(env: Env, project: string, name: string): Promise<boolean> {
  const id = Number(await getSetting(env, `kit_expiry_request:${keyOf(project, name)}`));
  if (!id) return false;
  const status = await env.DB.prepare('SELECT status FROM requests WHERE id = ?').bind(id).first<string>('status');
  return status !== null && !TERMINAL_STATUSES.includes(status as (typeof TERMINAL_STATUSES)[number]);
}

/**
 * One request per key until it is finished. A key the hub renews with a root key (a Fly app token from the org token, a
 * Cloudflare token) that failed to renew goes to a session. A key nobody here can renew (third-party, GitHub, Sentry,
 * AWS, a Fly org token: `capability`) is asked of the owner (RT-1304): the request is held for the owner and says
 * exactly which new key to hand over.
 */
async function raiseAlert(c: Ctx2, row: KeyRow, why: string): Promise<number | null> {
  if (await hasOpenAlert(c.env, row.project_id, row.name)) return null;
  const expiry = row.expires_at ? `hết hạn ${row.expires_at.slice(0, 10)}` : 'không dùng được';
  const shared = isSharedKit(row.project_id);
  const where = shared ? `kit dùng chung ${row.project_id}` : `kit của ${row.project_id}`;
  const fromOwner = row.renew_strategy === 'capability' || row.renew_strategy === 'none';
  const state = row.last_status === 'revoked' ? 'bị thu hồi' : row.last_status === 'app_gone' ? 'app không còn' : 'sắp hết hạn hoặc lỗi';
  const filed = await (c.deps.file ?? fileProposal)(c.env, {
    project_id: shared ? SHARED_KIT_HOME_PROJECT : row.project_id,
    title: fromOwner ? `Cần chủ dự án cấp khoá mới: ${row.name} (${row.project_id}) ${state}` : `Khoá ${row.name} của ${row.project_id}: ${state}`,
    description: [
      `Bộ quét hạn khoá hằng ngày (RT-1083): khoá \`${row.name}\` (${row.kind}) trong ${where} ${expiry}. ${why}`,
      fromOwner
        ? `Khoá này hub không tự xoay được (không có khoá gốc nào cấp lại được nó). Chủ dự án tạo khoá mới ở nhà cung cấp, hạn từ ${c.policy.min_valid_days} ngày, rồi đưa vào ${where} (trang Khoá của dự án hoặc set_cloud_kit merge); không dán giá trị vào yêu cầu này.`
        : 'Hub xoay khoá này bằng khoá gốc nhưng lần này thất bại. Phiên nhận việc kiểm khoá gốc (FLY_ORG_TOKEN, token Cloudflare) rồi chạy kit_expiry_status rotate; không ghi giá trị vào đâu.',
    ].join('\n\n'),
    business_reason: 'Khoá hết hạn giữa lúc đang dùng làm dịch vụ hoặc phiên cloud dừng bất ngờ.',
    acceptance_criteria: `${shared ? 'Kit dùng chung' : 'Kit'} ${row.project_id} có ${row.name} mới, hạn từ ${c.policy.min_valid_days} ngày; kit_expiry_status báo ok`,
    owner_provides: fromOwner ? `Khoá ${row.name} mới (hạn từ ${c.policy.min_valid_days} ngày) cho ${where}` : '',
    grant: true, ownerHold: fromOwner,
    ...(fromOwner ? { footer: '_Bộ quét hạn khoá hằng ngày lập: chờ chủ dự án cấp khoá mới; AI không tự duyệt, không tự làm thay._' } : {}),
    priority: row.last_status === 'revoked' ? 'high' : 'normal',
  });
  const id = filed.id ?? filed.duplicateOf;
  if (id !== null) await setSetting(c.env, `kit_expiry_request:${keyOf(row.project_id, row.name)}`, String(id), new Date(c.now).toISOString());
  return id;
}

async function save(env: Env, row: KeyRow): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO kit_key_meta (project_id, name, kind, expires_at, last_checked_at, last_status, renew_strategy, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, name) DO UPDATE SET kind = excluded.kind, expires_at = excluded.expires_at,
       last_checked_at = excluded.last_checked_at, last_status = excluded.last_status, renew_strategy = excluded.renew_strategy, note = excluded.note`,
  ).bind(row.project_id, row.name, row.kind, row.expires_at, row.last_checked_at, row.last_status, row.renew_strategy, row.note).run();
}

async function sweepKey(c: Ctx2, project: string, name: string, kit: Record<string, string>, previous: KeyRow | undefined): Promise<void> {
  const kind = kindOf(name);
  const app = kind === 'fly_app' ? flyAppOf(name) : null;
  const strategy = renewStrategyOf(kind, app);
  const { probe: raw, note } = await probeKey(c, project, name, kind, kit[name], app, kit);
  // A key with no probe keeps the expiry somebody recorded by hand (kit_expiry_status set_expiry).
  const manual = raw.expiresMs === null && previous?.expires_at && (strategy === 'capability' || strategy === 'none') ? Date.parse(previous.expires_at) : NaN;
  const probe: ProbeResult = Number.isFinite(manual) ? { status: raw.status === 'unknown' || raw.status === 'static' ? 'ok' : raw.status, expiresMs: manual } : raw;
  const row: KeyRow = {
    project_id: project, name, kind, expires_at: iso(probe.expiresMs), last_checked_at: new Date(c.now).toISOString(),
    last_status: statusOf(probe, c.policy, c.now), renew_strategy: strategy, note,
  };
  let action: KeyAction = decide(kind, strategy, probe, c.policy, c.now);
  try {
    // One 404 may be a wrong guess of the app from the key name: remove only after two sweeps in a row agree, and never empty a kit.
    if (action === 'remove' && previous?.last_status !== 'app_gone') action = 'none';
    // The app name is a guess from the key name: delete only when every org token we hold also says the app does not exist.
    if (action === 'remove' && !(await appConfirmedGone(c, project, name))) {
      row.note = 'app có vẻ không còn nhưng chưa xác nhận bằng token org; giữ khoá';
      action = 'none';
    }
    if (action === 'remove' && Object.keys(kit).length <= 1) action = 'alert';
    if (action === 'remove') {
      await setCloudKit(systemCtx(c.env, SWEEP_AGENT), project, {}, c.now, true, [name]);
      delete kit[name]; // the count above must see the kit as it is now
      await c.env.DB.prepare('DELETE FROM kit_key_meta WHERE project_id = ? AND name = ?').bind(project, name).run();
      c.report.removed.push(keyOf(project, name));
      return;
    }
    if (action === 'renew') {
      const renewed = await renew(c, project, name, kind, kit[name] ?? '', app);
      if (renewed) {
        Object.assign(row, { last_status: 'ok', expires_at: iso(renewed.expiresMs), note: renewed.note });
        c.report.renewed.push(keyOf(project, name));
        action = 'none';
      } else {
        row.note = 'cấp lại thất bại';
        action = 'alert';
      }
    }
    if (action === 'alert') {
      const request = await raiseAlert(c, row, note);
      c.report.alerted.push({ key: keyOf(project, name), request });
    }
  } catch (error) {
    console.error(JSON.stringify({ event: 'kit_expiry_key_failed', key: keyOf(project, name), action, error: error instanceof Error ? error.name : 'Error' }));
    c.report.failed.push(keyOf(project, name));
    row.note = `lỗi khi ${action}`;
    if (action === 'renew' || action === 'remove') {
      try {
        c.report.alerted.push({ key: keyOf(project, name), request: await raiseAlert(c, row, row.note) });
      } catch (alertError) {
        console.error(JSON.stringify({ event: 'kit_expiry_alert_failed', key: keyOf(project, name), error: alertError instanceof Error ? alertError.name : 'Error' }));
      }
    }
  }
  await save(c.env, row);
}

async function loadRows(env: Env): Promise<Map<string, KeyRow>> {
  const { results } = await env.DB.prepare('SELECT * FROM kit_key_meta').all<KeyRow>();
  return new Map(results.map((row) => [keyOf(row.project_id, row.name), row]));
}

/** One sweep over every kit; `force` ignores the once-a-day gate (the MCP tool). */
export async function sweepKits(env: Env, now = Date.now(), deps: SweepDeps = {}, force = false): Promise<SweepReport> {
  const report: SweepReport = { checked: 0, renewed: [], removed: [], alerted: [], failed: [] };
  if (!force && !(await setSetting(env, DAY_KEY, vnDay(now), new Date(now).toISOString()))) return { ...report, skipped: 'not_due' };
  const kits = await allKitNames(env);
  const policy = await loadPolicy(env);
  const needsVault = kits.some((kit) => kit.names.some((n) => n in KIT_NAMES_BY_VALUE));
  const c: Ctx2 = { env, now, policy, report, kits, deps: { ...deps, vaultDays: deps.vaultDays ?? (needsVault ? await vaultDays(env, now) : {}) } };
  const known = await loadRows(env);
  for (const kit of kits) {
    let values: Record<string, string>;
    try {
      values = await openKit(env, kit.project_id);
    } catch (error) {
      console.error(JSON.stringify({ event: 'kit_expiry_kit_unreadable', project: kit.project_id, error: error instanceof Error ? error.name : 'Error' }));
      report.failed.push(`${kit.project_id}/*`);
      continue;
    }
    for (const name of kit.names) {
      report.checked += 1;
      await sweepKey(c, kit.project_id, name, values, known.get(keyOf(kit.project_id, name)));
    }
    await dropGone(env, kit);
  }
  await dropUnkitted(env, kits);
  console.info(JSON.stringify({ event: 'kit_expiry_sweep', checked: report.checked, renewed: report.renewed, removed: report.removed, alerted: report.alerted.map((a) => a.key), failed: report.failed }));
  return report;
}

export interface RotateResult { rotated: boolean; key: string; expires_at: string; note: string }

/**
 * Renews one key on demand (a Fly app token or a Cloudflare token), as the sweep would when it expires: the replacement is
 * proven before it is stored, the ledger row is updated, no value is returned. Other kinds are refused with a note.
 */
export async function rotateKey(env: Env, project: string, name: string, now = Date.now(), deps: SweepDeps = {}): Promise<RotateResult> {
  const key = keyOf(project, name);
  const kind = kindOf(name);
  const app = kind === 'fly_app' ? flyAppOf(name) : null;
  if (!(kind === 'cloudflare_api' || (kind === 'fly_app' && app))) return { rotated: false, key, expires_at: '', note: 'chỉ xoay được token Fly có app hoặc token Cloudflare' };
  const kits = await allKitNames(env);
  if (!kits.find((k) => k.project_id === project)?.names.includes(name)) return { rotated: false, key, expires_at: '', note: 'khoá không có trong kit' };
  const value = (await openKit(env, project))[name];
  if (!value) return { rotated: false, key, expires_at: '', note: 'khoá không đọc được từ kit' };
  const c: Ctx2 = { env, now, policy: await loadPolicy(env), report: { checked: 0, renewed: [], removed: [], alerted: [], failed: [] }, kits, deps };
  const renewed = await renew(c, project, name, kind, value, app);
  if (!renewed) return { rotated: false, key, expires_at: '', note: 'cấp lại thất bại; khoá cũ giữ nguyên' };
  await save(env, {
    project_id: project, name, kind, expires_at: iso(renewed.expiresMs), last_checked_at: new Date(now).toISOString(),
    last_status: 'ok', renew_strategy: renewStrategyOf(kind, app), note: renewed.note,
  });
  console.info(JSON.stringify({ event: 'kit_key_rotated', key, kind }));
  return { rotated: true, key, expires_at: iso(renewed.expiresMs), note: renewed.note };
}

/** Ledger rows of names that left the kit. */
async function dropGone(env: Env, kit: KitNames): Promise<void> {
  const { results } = await env.DB.prepare('SELECT name FROM kit_key_meta WHERE project_id = ?').bind(kit.project_id).all<{ name: string }>();
  const gone = results.map((r) => r.name).filter((n) => !kit.names.includes(n));
  if (gone.length) await env.DB.batch(gone.map((n) => env.DB.prepare('DELETE FROM kit_key_meta WHERE project_id = ? AND name = ?').bind(kit.project_id, n)));
}

/** Ledger rows of projects that have no kit any more. */
async function dropUnkitted(env: Env, kits: KitNames[]): Promise<void> {
  const have = new Set(kits.map((k) => k.project_id));
  const { results } = await env.DB.prepare('SELECT DISTINCT project_id FROM kit_key_meta').all<{ project_id: string }>();
  const gone = results.map((r) => r.project_id).filter((p) => !have.has(p));
  if (gone.length) await env.DB.batch(gone.map((p) => env.DB.prepare('DELETE FROM kit_key_meta WHERE project_id = ?').bind(p)));
}

/** Cron job: once per Vietnam day; never throws. */
export async function runKitExpiry(env: Env, now = Date.now(), deps: SweepDeps = {}): Promise<SweepReport> {
  try {
    return await sweepKits(env, now, deps);
  } catch (error) {
    // Give the day back so the next tick retries instead of waiting until tomorrow.
    await setSetting(env, DAY_KEY, '', new Date(now).toISOString()).catch((e: unknown) => console.error(JSON.stringify({ event: 'kit_expiry_day_reset_failed', error: String(e) })));
    console.error(JSON.stringify({ event: 'kit_expiry_sweep_failed', error: error instanceof Error ? error.name : 'Error' }));
    return { checked: 0, renewed: [], removed: [], alerted: [], failed: ['*'] };
  }
}

/** The ledger as the MCP tool shows it: every key (optionally one project), worst status first, with a count per status. */
export async function kitExpiryTable(env: Env, project = ''): Promise<{ policy: ExpiryPolicy; counts: Record<string, number>; keys: KeyRow[] }> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM kit_key_meta WHERE (? = '' OR project_id = ?)
     ORDER BY CASE last_status WHEN 'revoked' THEN 0 WHEN 'app_gone' THEN 1 WHEN 'expiring' THEN 2 WHEN 'unknown' THEN 3 ELSE 4 END,
              CASE WHEN expires_at = '' THEN 1 ELSE 0 END, expires_at, project_id, name`,
  ).bind(project, project).all<KeyRow>();
  const counts: Record<string, number> = {};
  for (const row of results) counts[row.last_status] = (counts[row.last_status] ?? 0) + 1;
  return { policy: await loadPolicy(env), counts, keys: results };
}

/** Records the expiry of a key nobody can probe (a third-party key): the sweep keeps it and files a request near the date. */
export async function setKeyExpiry(env: Env, project: string, name: string, expiresAt: string, now = Date.now()): Promise<void> {
  const ms = Date.parse(expiresAt);
  const kind = kindOf(name);
  await save(env, {
    project_id: project, name, kind, expires_at: Number.isFinite(ms) ? new Date(ms).toISOString() : '', last_checked_at: new Date(now).toISOString(),
    last_status: 'unknown', renew_strategy: renewStrategyOf(kind), note: 'hạn ghi tay',
  });
}
