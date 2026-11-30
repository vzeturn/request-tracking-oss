import { forbidden, invalid } from '../env';
import { parseRequestCode } from '../shared';
import type { Ctx } from '../services/context';
import { setAlertHook } from '../services/alertHooks';
import { createMute, endMute, listMutes } from '../services/signalMutes';
import { issueKitKey, listKitKeys, revokeKitKey } from '../services/kitKeys';
import { importKitsToVault, stripD1Kits } from '../services/kitVault';
import { parseRotationRole, vaultRotationStatus } from '../services/vaultRotation';
import { kitExpiryTable, rotateKey, setKeyExpiry, sweepKits } from '../services/kitExpirySweep';
import { trustedKitActor } from '../services/kitVault';
import { dropKeyMeta, findKey, saveCloudflareAccounts, saveKeyMeta, undescribed, validateMeta } from '../services/kitRegistry';
import { cloudKitLog, cloudPassState, issueCloudPass, pullCloudKit, revokeCloudPass, setCloudKit } from '../services/cloudPass';

/** Watcher-side tools of the cloud lane (RT-0253, ADR 0044); merged into TOOLS in tools.ts. */

type Args = Record<string, unknown>;
interface CloudTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (ctx: Ctx, args: Args) => Promise<unknown>;
}

function requestId(args: Args): number {
  const id = parseRequestCode(String(args.id ?? ''));
  if (id === null) throw invalid('id must be a request code such as RT-0012.');
  return id;
}

export const CLOUD_TOOLS: CloudTool[] = [
  {
    name: 'vault_import_kits',
    description:
      'Copy every project\'s cloud kit from D1 to dl-vault kv/projects/<project_id>/kit (RT-0653, ADR 0101) with the single-use ' +
      'importer AppRole held in the request-tracking kit, read each back with the hub\'s read-only hub-ai role and compare sha256. ' +
      'Returns names counts, versions, digests and the kv/admin probe (must be 403); never a value. Run once per importer secret id.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    run: (ctx) => importKitsToVault(ctx),
  },
  {
    name: 'vault_rotation_status',
    description:
      'Check the secret ids of the hub\'s own dl-vault AppRoles (RT-0668, ADR 0101): hub-ai, hub-kit-writer and hub-admin, looked ' +
      'up with hub-admin. Returns per role the days left (null = no expiry), whether it is due (expiring within 30 days, or no ' +
      'expiry and older than 180) and the accessor prefix; never an id. dry_run=false rotates what is due now (new id, verified ' +
      'login, stored, old one destroyed), as the daily cron job does; force_role with dry_run=false rotates that role whatever ' +
      'its expiry (first run, tests). One changing run at a time: another one meanwhile answers skipped "busy". Owner, iMac ' +
      'or a cloud session only.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        dry_run: { type: 'boolean', description: 'Report without rotating (default true).' },
        force_role: { type: 'string', enum: ['hub-ai', 'hub-kit-writer', 'hub-admin'], description: 'Rotate this role even when not due (needs dry_run=false).' },
      },
    },
    run: (ctx, args) => vaultRotationStatus(ctx, { dryRun: args.dry_run !== false, forceRole: parseRotationRole(args.force_role) }),
  },
  {
    name: 'kit_expiry_status',
    description:
      'The expiry table of every key in every project kit (RT-1083, ADR 0134): project, name, kind (fly_app, fly_org, ' +
      'cloudflare_api, vault, third_party...), expires_at, last_checked_at, status (ok | expiring | revoked | app_gone | ' +
      'static | unknown), how it is renewed and a note; worst first, with a count per status and the live policy (renew below 30 days, ' +
      'renewed keys last 90+, report 14 days ahead). Names only, never a value. project narrows to one kit. run=true sweeps now ' +
      '(probes Fly, Cloudflare and Vault keys, renews what is revoked or expiring, files a request for a key nobody renews), as the ' +
      'daily cron job does. rotate {project, name} renews one Fly or Cloudflare token now. set_expiry {project, name, expires_at} records the expiry of a third-party key nobody can probe. ' +
      'Owner, iMac or a cloud session only.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        project: { type: 'string', description: 'Only this project\'s kit.' },
        run: { type: 'boolean', description: 'Sweep now before answering (default false).' },
        rotate: {
          type: 'object', additionalProperties: false, required: ['project', 'name'],
          description: 'Renew one Fly app token or Cloudflare token now (proven before it is stored; the value is never returned).',
          properties: { project: { type: 'string' }, name: { type: 'string' } },
        },
        set_expiry: {
          type: 'object', additionalProperties: false, required: ['project', 'name', 'expires_at'],
          properties: { project: { type: 'string' }, name: { type: 'string' }, expires_at: { type: 'string', description: 'ISO date, e.g. 2027-03-01.' } },
        },
      },
    },
    run: async (ctx, args) => {
      if (!trustedKitActor(ctx)) throw forbidden('Only the owner, the iMac or a cloud session may read or sweep the kit expiry table.');
      const set = args.set_expiry as { project?: string; name?: string; expires_at?: string } | undefined;
      if (set) {
        if (!set.project || !set.name || !Number.isFinite(Date.parse(String(set.expires_at)))) throw invalid('set_expiry needs project, name and a valid expires_at date.');
        await setKeyExpiry(ctx.env, set.project, set.name, String(set.expires_at));
      }
      const rot = args.rotate as { project?: string; name?: string } | undefined;
      if (rot && (!rot.project || !rot.name)) throw invalid('rotate needs project and name.');
      const rotation = rot ? await rotateKey(ctx.env, String(rot.project), String(rot.name)) : undefined;
      const sweep = args.run === true ? await sweepKits(ctx.env, Date.now(), {}, true) : undefined;
      return { ...(rotation ? { rotation } : {}), ...(sweep ? { sweep } : {}), ...(await kitExpiryTable(ctx.env, typeof args.project === 'string' ? args.project : '')) };
    },
  },
  {
    name: 'vault_strip_d1_kits',
    description:
      'Remove the D1-sealed copy of the named projects\' cloud kits (RT-0653 slice 2, ADR 0101) once dl-vault holds them: each ' +
      'kit is stripped only when the Vault copy read with hub-ai has the same sha256 as D1; a missing or different copy is ' +
      'skipped, never stripped. D1 keeps the names and the digest, and the kit is served from Vault only from then on. ' +
      'dry_run=true reports without changing anything. Take a D1 backup first. Returns names and digests; never a value.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project_ids'],
      properties: {
        project_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 50, description: 'Project ids from list_projects (1 to 50).' },
        dry_run: { type: 'boolean', description: 'Report what would be stripped without changing D1 (default false).' },
      },
    },
    run: (ctx, args) => stripD1Kits(ctx, Array.isArray(args.project_ids) ? args.project_ids.map(String) : [], args.dry_run === true),
  },
  {
    name: 'cloud_pass',
    description:
      'Cloud lane: action "issue" gives a Claude cloud session a pass for one request (bearer for <hub>/mcp/cloud, 4 hours) and ' +
      'the names in the project\'s cloud kit; "status" shows when that session last called the hub; "revoke" ends the pass when ' +
      'the iMac takes the request back. The watcher calls this, not a working session.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id', 'action'],
      properties: {
        id: { type: 'string', description: 'Request code, e.g. "RT-0012".' },
        action: { type: 'string', enum: ['issue', 'status', 'revoke'] },
        session: { type: 'string', description: 'Cloud session id, with action "issue".' },
      },
    },
    run: (ctx, args) => {
      const id = requestId(args);
      if (args.action === 'issue') return issueCloudPass(ctx, id, String(args.session ?? ''));
      if (args.action === 'revoke') return revokeCloudPass(ctx, id);
      return cloudPassState(ctx, id);
    },
  },
  {
    name: 'set_cloud_kit',
    description:
      'Replace the secrets a cloud session of this project may read ({NAME: value}, upper snake case; {} removes the kit; ' +
      'merge=true adds or replaces only the names given and keeps the rest; remove drops names). The kit is the primary key ' +
      'source (RT-0308): rotate a key by writing it here, then pull it to the iMac with get_cloud_kit. Every change is logged ' +
      'by name. Any key the cloud needs may go in (deploy, ops, root, signing; owner 2026-11-20); at most 64 KB. ' +
      'meta {NAME: {provider, account_id, resource, purpose, scope, used_by, used_where, check_how, issued_by}} describes the keys ' +
      '(never a value; RT-1119); the answer lists missing_meta, the kit names still lacking provider, purpose or used_where. ' +
      'cloudflare_accounts [{account_id, label, roles, note}] records which Cloudflare account does what.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project_id', 'secrets'],
      properties: {
        project_id: { type: 'string', description: 'Project id from list_projects, or a shared scope (RT-1304): "_shared" (every project) or "_org-<org id>" (every project of that organisation). A key every project uses goes in the shared scope once, not in each project kit.' },
        secrets: { type: 'object', additionalProperties: { type: 'string' } },
        merge: { type: 'boolean', description: 'Keep the names not given (default false: replace the whole kit).' },
        remove: { type: 'array', items: { type: 'string' }, description: 'Names to drop; implies merge for the rest.' },
        meta: { type: 'object', additionalProperties: { type: 'object' }, description: 'Registry description per NAME (no values).' },
        cloudflare_accounts: { type: 'array', items: { type: 'object' }, description: 'Cloudflare account id -> label and roles.' },
      },
    },
    run: async (ctx, args) => {
      const project = String(args.project_id ?? '');
      const remove = Array.isArray(args.remove) ? args.remove.map(String) : [];
      validateMeta(args.meta, args.cloudflare_accounts);
      const result = await setCloudKit(ctx, project, (args.secrets ?? {}) as Record<string, unknown>, Date.now(), args.merge === true, remove);
      if (remove.length) await dropKeyMeta(ctx.env, project, remove);
      if (args.meta) await saveKeyMeta(ctx, project, args.meta as Record<string, unknown>);
      const accounts = args.cloudflare_accounts ? await saveCloudflareAccounts(ctx, args.cloudflare_accounts) : undefined;
      for (const name of result.names) {
        await ctx.env.DB.prepare('INSERT OR IGNORE INTO kit_key_meta (project_id, name) VALUES (?, ?)').bind(project, name).run();
      }
      return { ...result, missing_meta: await undescribed(ctx.env, project, result.names), ...(accounts === undefined ? {} : { cloudflare_accounts_saved: accounts }) };
    },
  },
  {
    name: 'find_key',
    description:
      'Look a key up before guessing (RT-1119): term matches a kit name or any registry text (provider, account, resource, ' +
      'purpose, scope, project, where used, how to check, issuer), e.g. "service token" or "HUB_MCP_ACCESS". Returns per key ' +
      'project, name, description, expires_at and the last probe of the daily sweep (last_status, last_checked_at), plus ' +
      'the Cloudflare account list (account -> roles). Never a value. Owner, iMac or cloud session.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['term'],
      properties: {
        term: { type: 'string', description: 'At least 2 characters.' },
        project_id: { type: 'string', description: 'Only this project; default all.' },
      },
    },
    run: (ctx, args) => findKey(ctx, String(args.term ?? ''), String(args.project_id ?? '')),
  },
  {
    name: 'get_cloud_kit',
    description:
      'The hub\'s cloud kit is the primary key source (RT-0308). action "pull" returns the values (all, or the names given) to ' +
      'the owner or the iMac watcher, never to a cloud session or the hub ops agent; write them only to 0600 files outside git. ' +
      'action "log" returns the names in the kit and who changed or read which names when (no values).',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project_id'],
      properties: {
        project_id: { type: 'string', description: 'Project id from list_projects, or a shared scope "_shared" / "_org-<org id>" (RT-1304).' },
        action: { type: 'string', enum: ['pull', 'log'], description: 'Default "log".' },
        own: { type: 'boolean', description: 'With "pull": only the project\'s own kit, without the keys inherited from the shared scopes (default false: inherited keys included, own names win).' },
        names: { type: 'array', items: { type: 'string' }, description: 'With "pull": only these names.' },
        limit: { type: 'number', description: 'With "log": entries, default 50.' },
      },
    },
    run: (ctx, args) => args.action === 'pull'
      ? pullCloudKit(ctx, String(args.project_id ?? ''), Array.isArray(args.names) ? args.names.map(String) : [], Date.now(), args.own === true)
      : cloudKitLog(ctx, String(args.project_id ?? ''), Number(args.limit ?? 50)),
  },
  {
    name: 'set_alert_hook',
    description:
      'Issue (or rotate) the alert hook of a project (RT-0269, RT-0484): the product posts its alerts to the returned URL ' +
      'as JSON {severity: critical|warning|info, title, text, tenant} or in Discord webhook format; the hub opens an incident ' +
      'request per warning/critical alert and a cloud session settles it. Nothing is forwarded to Discord. The URL is shown once.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project_id'],
      properties: { project_id: { type: 'string', description: 'Project id from list_projects.' } },
    },
    run: (ctx, args) => setAlertHook(ctx, String(args.project_id ?? '')),
  },
  {
    name: 'signal_mute',
    description:
      'Time-boxed alert mutes per tenant or branch (RT-0711). "create" mutes a project\'s warning/critical alerts (signal sweep ' +
      'and product hook) whose tenant is, or whose title names, the given tenant/branch code, optionally only one signal key ' +
      '("<tool>/<problem>", as on the incident); it needs a reason and ends by itself after `hours` (default 24) or at `until` ' +
      '(ISO), at most 30 days. A muted alert opens no incident and adds no comment; it is logged (alert_muted) and counted ' +
      'in hits/last_hit_at. "list" shows running mutes (all with include_old), "end" stops one early. Owner or agents only.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['action'],
      properties: {
        action: { type: 'string', enum: ['create', 'list', 'end'] },
        project_id: { type: 'string', description: 'create (required) / list (filter): project id from list_projects.' },
        tenant: { type: 'string', description: 'create: tenant or branch code, e.g. "KHO-CN173" (3+ characters).' },
        signal: { type: 'string', description: 'create: only this signal key; empty mutes every alert of that tenant.' },
        reason: { type: 'string', description: 'create: why (shown in list), e.g. "máy tại quán đang tắt".' },
        hours: { type: 'number', description: 'create: duration in hours, default 24.' },
        until: { type: 'string', description: 'create: ISO end time instead of hours.' },
        include_old: { type: 'boolean', description: 'list: also expired and ended mutes.' },
        mute_id: { type: 'number', description: 'end: the mute id from create or list.' },
      },
    },
    run: (ctx, args) => {
      const action = String(args.action ?? '');
      if (action === 'create') {
        return createMute(ctx, {
          project_id: String(args.project_id ?? ''), tenant: String(args.tenant ?? ''), signal: String(args.signal ?? ''),
          reason: String(args.reason ?? ''), hours: args.hours === undefined ? undefined : Number(args.hours),
          until: args.until === undefined ? undefined : String(args.until),
        });
      }
      if (action === 'end') return endMute(ctx, Number(args.mute_id));
      if (action === 'list') return listMutes(ctx, String(args.project_id ?? ''), args.include_old === true);
      throw invalid('action must be create, list or end.');
    },
  },
  {
    name: 'kit_key',
    description:
      'Kit keys (RT-0479): a long-lived, revocable key that lets one interactive cloud session (not dispatched by the hub, e.g. ' +
      'a shared Claude environment) read one project\'s cloud kit through <hub>/cloud/kit.sh. action "issue" returns the key ' +
      'once (store it as the environment variable RT_KIT_KEY; never print, commit or post it); "list" shows ids, labels and ' +
      'last use; "revoke" ends one. Every read is logged in the kit log as "kitkey:<label>". Owner or iMac only.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['action'],
      properties: {
        action: { type: 'string', enum: ['issue', 'list', 'revoke'] },
        project_id: { type: 'string', description: 'With "issue" (required) or "list" (filter).' },
        label: { type: 'string', description: 'With "issue": who or what holds it, e.g. "design-env".' },
        key_id: { type: 'string', description: 'With "revoke": the 8-character id from "list".' },
      },
    },
    run: (ctx, args) => {
      if (args.action === 'issue') return issueKitKey(ctx, String(args.project_id ?? ''), String(args.label ?? ''));
      if (args.action === 'revoke') return revokeKitKey(ctx, String(args.key_id ?? ''));
      return listKitKeys(ctx, String(args.project_id ?? ''));
    },
  },
];
