import type { ActorKind } from './shared';
import type { DispatchEvent } from './services/eventBus';

export interface Env {
  DB: D1Database;
  FILES: R2Bucket;
  ASSETS: Fetcher;
  /** Durable Object LiveHub: request changes pushed to open pages over SSE (RT-0366, ADR 0062); unset = live updates off. */
  LIVE?: DurableObjectNamespace;
  /** Queue `rt-events` (RT-0522, ADR 0097): approvals, answers and new incidents pushed to dispatch; unset = cron only. */
  EVENTS?: Queue<DispatchEvent>;
  /** Durable Object DispatchCoordinator (RT-0522, ADR 0097): serialises dispatch steps, wakes waiting sessions. */
  DISPATCH?: DurableObjectNamespace;
  /** Workflow HubCodeDrive (RT-1687, ADR 0175): runs the hub code lane in durable steps; unset = the cron runs it. */
  HUB_DRIVE?: Workflow<{ startedAt: number }>;
  /** 'production' or 'dev'. DEV_USER_EMAIL is honoured only in 'dev'. */
  ENVIRONMENT: string;
  PUBLIC_URL: string;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  /**
   * Access service-token gate on the hub's own MCP doors (RT-0781, ADR 0111). Audience of the Access application that
   * covers /mcp, /mcp/cloud, /mcp/inspect and /mcp/partner; unset = the gate cannot enforce (fails closed for enforced doors).
   */
  MCP_ACCESS_AUD?: string;
  /** Doors (comma list of mcp, cloud, inspect, partner) that refuse a call without a valid Access service-token JWT. */
  MCP_ACCESS_ENFORCE?: string;
  /** Doors that only log (console warning) a call without a valid JWT: the dry run before enforcing. */
  MCP_ACCESS_LOG?: string;
  /** Cloudflare account of the Access team; with ACCESS_REVOKE_TOKEN the hub can cut a person's console sessions (ADR 0040). */
  CF_ACCOUNT_ID?: string;
  /** API token limited to "Access: Organizations Revoke". */
  ACCESS_REVOKE_TOKEN?: string;
  /** API token limited to "Access: Users Read" and "Access: Apps and Policies Read": devices, sessions, consoles (RT-0228). */
  ACCESS_READ_TOKEN?: string;
  /** Domain whose Access destinations are the console links handed out (RT-0238), e.g. example.com; unset = app domain. */
  ACCESS_CONSOLE_DOMAIN?: string;
  /** The hub as OIDC provider for the consoles' Access apps (RT-0255, ADR 0047): client id (var), secret and private RS256 JWK (secrets). */
  OIDC_CLIENT_ID?: string;
  OIDC_CLIENT_SECRET?: string;
  OIDC_SIGNING_KEY?: string;
  /** Ed25519 private JWK that signs evidence bundles (RT-0517, ADR 0075); unset = bundles are not made. */
  EVIDENCE_SIGNING_KEY?: string;
  /** Comma-separated e-mails that are owners from the first sign-in. */
  OWNER_EMAILS?: string;
  DEV_USER_EMAIL?: string;
  RT_MCP_TOKEN?: string;
  /** Key of the read-only inspection console (/mcp/inspect) handed to the hub's own AI assistants. */
  RT_INSPECT_TOKEN?: string;
  RT_INGEST_TOKEN?: string;
  /** Cloudflare Browser Rendering, for the per-role page screenshots of the inspection console; unset = tool off. */
  BROWSER?: Fetcher;
  /** Workers AI: speech-to-text fallback of the voice intake (RT-0270); unset = the browser's own recognition only. */
  AI?: {
    run: (model: string, input: Record<string, unknown>) => Promise<unknown>;
    /** Workers AI document conversion (PDF text, picture description) to Markdown (RT-0439). */
    toMarkdown?: (files: Array<{ name: string; blob: Blob }>) => Promise<Array<{ name: string; format?: string; data?: string; error?: string }>>;
  };
  /** Vectorize index of the requests (RT-1688, ADR 0174); unset = semantic search off, keywords only. */
  REQUEST_VECTORS?: {
    upsert: (vectors: Array<{ id: string; values: number[]; metadata?: Record<string, string> }>) => Promise<unknown>;
    query: (vector: number[], options: { topK?: number; returnMetadata?: 'none' | 'indexed' | 'all'; filter?: Record<string, unknown> }) => Promise<{ matches: Array<{ id: string; score: number }> }>;
    deleteByIds: (ids: string[]) => Promise<unknown>;
  };
  /** Cloudflare Email Sending; without it (tests, local dev) nothing is e-mailed. */
  EMAIL?: SendEmail;
  /** Sender address on a domain onboarded to Email Sending. */
  EMAIL_FROM?: string;
  /** One in this many self-closed requests is drawn for a cross-check by a person; '0' turns it off. Default 5. */
  AUDIT_ONE_IN?: string;
  /** Discord is used only for decision cards (RT-0864, ADR 0116). Verifies the signed button presses. */
  DISCORD_PUBLIC_KEY?: string;
  /** "off" silences the decision cards and their owner re-pings; anything else (default) lets them post. */
  DISCORD_DECISIONS?: string;
  DISCORD_BOT_TOKEN?: string;
  /** Fallback channel for decision cards when DISCORD_OWNER_CHANNEL_ID is unset. */
  DISCORD_CHANNEL_ID?: string;
  /** The owner's private channel that carries decision cards and their re-pings. */
  DISCORD_OWNER_CHANNEL_ID?: string;
  /** Comma-separated Discord user ids of the owner: they are mentioned on a card and may answer it. */
  DISCORD_OWNER_IDS?: string;
  /** JSON {fly org slug: read-only token} for the daily infrastructure review (ADR 0026); unset = review off. */
  FLY_METRICS_TOKENS?: string;
  /** Claude platform key for the AI pre-review of new requests; without it the pre-review is off. */
  ANTHROPIC_API_KEY?: string;
  /** Second API key (RT-0575): the background lane starts on it; either key takes over when the other is refused. */
  ANTHROPIC_API_KEY_2?: string;
  /** Third API key (RT-0575, "Kiro" credit); optional, may sit behind a gateway named by ANTHROPIC_BASE_URL_3. */
  ANTHROPIC_API_KEY_3?: string;
  /** Anthropic-compatible base URL for key 3 (no trailing /v1); unset = api.anthropic.com. */
  ANTHROPIC_BASE_URL_3?: string;
  /** The OPS_* Workers VPC bindings that are ops channels, comma-separated (opsTransport.ts vpcOpsBindings). */
  OPS_VPC_BINDINGS?: string;
  /** Workers VPC binding to the private Kiro proxy (RT-0575); when bound, key 3 is sent through it and nowhere else. */
  KIRO_PROXY?: Fetcher;
  /** The hub's code runner (RT-1523, ADR 0163): Fly app rt-code-runner's URL (wrangler var) and its bearer (secret). Unset = off. */
  CODE_RUNNER_URL?: string;
  CODE_RUNNER_TOKEN?: string;
  /** Monthly credit (USD) of each key slot for the hub AI budget (RT-0575, RT-0701); defaults 200 / 100 / 200. */
  AI_KEY_USD_1?: string;
  AI_KEY_USD_2?: string;
  AI_KEY_USD_3?: string;
  /** Day of the month (1–28, Vietnam time) each key's credit cycle restarts (RT-0701); defaults 12 / 1 / 1. */
  AI_KEY_RESET_DAY_1?: string;
  AI_KEY_RESET_DAY_2?: string;
  AI_KEY_RESET_DAY_3?: string;
  /** '1': deliveries are never accepted automatically (ADR 0015). Default on. */
  AUTO_ACCEPT_OFF?: string;
  /** Signs the Worker's public links: request pictures (/f), upload links and cloud passes; unset = those are off. */
  FILE_LINK_SECRET?: string;
  /** Bearer of the standby cloud routine at /mcp/dispatch (ADR 0045); unset = standby dispatch off. */
  CLOUD_DISPATCH_TOKEN?: string;
  /** Dispatch bearer of the second Claude account's routine; tells the hub its sessions belong to account 2. */
  CLOUD_DISPATCH_TOKEN_2?: string;
  /** Dispatch bearer of the third Claude account's routine (RT-0659, Pro overflow account): its sessions are account 3. */
  CLOUD_DISPATCH_TOKEN_3?: string;
  /** Dispatch bearer of the fourth Claude account's routine (RT-0659, Pro, Request Tracking only). */
  CLOUD_DISPATCH_TOKEN_4?: string;
  /** API-trigger endpoint and token of the standby routine; the cron wakes it while the machines are silent. */
  ROUTINE_FIRE_URL?: string;
  ROUTINE_FIRE_TOKEN?: string;
  /** Same routine on the owner's second Claude account (2026-11-21); set = the hub wakes both accounts in turn. */
  ROUTINE_FIRE_URL_2?: string;
  ROUTINE_FIRE_TOKEN_2?: string;
  /** Same routine on the third Claude account (RT-0659); woken only when both are set. */
  ROUTINE_FIRE_URL_3?: string;
  ROUTINE_FIRE_TOKEN_3?: string;
  ROUTINE_FIRE_URL_4?: string;
  ROUTINE_FIRE_TOKEN_4?: string;
  // RT-0667 (ADR 0108): routines per toolchain are read by name, not declared here: ROUTINE_FIRE_URL_<TC>[_<n>] and
  // ROUTINE_FIRE_TOKEN_<TC>[_<n>] with TC one of WEB, DOTNET, FLUTTER, GO (routineFor in src/services/toolchains.ts).
  /** API trigger of the cloud routine that writes the roadmap artifact (RT-0567); unset = the hub never wakes it. */
  ROADMAP_FIRE_URL?: string;
  ROADMAP_FIRE_TOKEN?: string;
  /** Bearer of the cloud roadmap sync routine for /cloud/roadmap only (RT-0567); opens nothing else. */
  ROADMAP_SYNC_TOKEN?: string;
  /**
   * Claude plan of each account ('pro' | 'max' | 'ultra'): sets its share of cloud work (PLAN_CAPACITY). Default 'max'
   * for accounts 1 and 2, 'pro' for accounts 3 and 4.
   */
  ROUTINE_PLAN?: string;
  ROUTINE_PLAN_2?: string;
  ROUTINE_PLAN_3?: string;
  ROUTINE_PLAN_4?: string;
  /**
   * Organisations each account works while another lane account is ready (comma list; default none, so the account
   * works every organisation).
   */
  ROUTINE_ORGS?: string;
  ROUTINE_ORGS_2?: string;
  ROUTINE_ORGS_3?: string;
  ROUTINE_ORGS_4?: string;
  /**
   * Projects an account is dedicated to (comma list of project ids, RT-0659): it takes only these, and the other
   * accounts leave them to it while it is ready. Default account 3 'store-pos', account 4 'request-tracking'.
   */
  /** Models account n runs (sonnet, opus, fable; haiku implied). Default: sonnet on Pro, sonnet+opus otherwise (RT-0793). */
  ROUTINE_MODELS?: string;
  ROUTINE_MODELS_2?: string;
  ROUTINE_MODELS_3?: string;
  ROUTINE_MODELS_4?: string;
  ROUTINE_PROJECTS?: string;
  ROUTINE_PROJECTS_2?: string;
  ROUTINE_PROJECTS_3?: string;
  ROUTINE_PROJECTS_4?: string;
  ROUTINE_PREFER?: string;
  ROUTINE_PREFER_2?: string;
  ROUTINE_PREFER_3?: string;
  ROUTINE_PREFER_4?: string;
  /**
   * Hub-wide AI spend, all features together (ADR 0035): at most this many USD per Vietnam day. Default 10. Optional
   * work (acceptance check, self-improvement, condensing) leaves a quarter of it to the pre-review, intake and ops agent.
   */
  AI_DAILY_USD?: string;
  /**
   * '1' = no AI work is ever refused for cost (owner 2026-11-21: autonomy before thrift). Spend is still measured
   * and reported, so the caps below stay meaningful as a signal; they just stop blocking.
   */
  AI_BUDGET_OFF?: string;
  /**
   * RT-0600 (ADR 0092): at most this many USD per Vietnam day for side jobs cloud sessions hand to the hub AI
   * (ai_assist on /mcp/cloud). Default 3; 0 switches the tool off. Checked before each call, on top of the hub-wide caps; unlike those it
   * still refuses with AI_BUDGET_OFF, because a refused side job only means the session does it itself.
   */
  AI_ASSIST_DAILY_USD?: string;
  /** Hub-wide AI spend per Vietnam week (Monday to Sunday), shared freely by its days. Default 50. */
  AI_WEEKLY_USD?: string;
  /** Hub-wide AI spend per Vietnam month. Default 150. */
  AI_MONTHLY_USD?: string;
  /** Model the pre-review runs on first. Default claude-haiku-5-5 (ADR 0035). */
  TRIAGE_MODEL?: string;
  /** Model a complex request is read again on (hard tier, urgent, critical/blocker, compliance doubt). Default claude-opus-5-5; 'off' = never. */
  TRIAGE_ESCALATE_MODEL?: string;
  /** Thinking effort of the pre-review: low, medium (default), high, xhigh or max. */
  TRIAGE_EFFORT?: string;
  /** The pre-review stops for the month once it has spent this many USD. Default 20. */
  TRIAGE_MONTHLY_USD?: string;
  /** '0': the pre-review never asks the requester itself, it only advises the owner. Default on. */
  TRIAGE_AUTO_ASK?: string;
  /** '0' keeps the pre-review advisory: it no longer sets type, priority, severity and estimate itself. */
  TRIAGE_AUTO_APPLY?: string;
  /** '0': an emergency the pre-review confirms still waits for the owner's approval (ADR 0019). Default on. */
  TRIAGE_FAST_TRACK?: string;
  /** '0' stops the pre-review from merging duplicates on its own (ADR 0020). */
  TRIAGE_AUTO_MERGE?: string;
  /** '0' stops the AI turning requests down by itself (RT-0234); TRIAGE_AUTO_APPROVE='0' stops it too. */
  TRIAGE_AUTO_REJECT?: string;
  /**
   * '0': kill switch for the AI approving routine requests on the owner's behalf (ADR 0028), whatever each project's
   * approval policy says. Default on, but every project starts with its policy off.
   */
  TRIAGE_AUTO_APPROVE?: string;
  /** Hours of work the scheduler plans per working day across all projects (default 6). */
  PLAN_HOURS_PER_DAY?: string;
  // Model routing (ADR 0064, src/ai/models.ts): each *_MODEL here overrides the routed model of its feature's jobs;
  // unset, a job runs on its tier's model (cheap claude-haiku-5-5, strong claude-sonnet-5-5, top claude-opus-5-5).
  /** Model of the intake assistant that drafts requests from a conversation, and of the document splitter. Unset: routed (src/ai/models.ts). */
  INTAKE_MODEL?: string;
  /** Assistant turns one person may use per day. Default 60. */
  /** Model for the customer web lookup (RT-0321). Default claude-haiku-5-5 (cheap tier, ADR 0064). */
  CUSTOMER_MODEL?: string;
  /**
   * Secret, base64 of 32 random bytes: AES-GCM key of the ops vault that holds each project's admin console key
   * (ADR 0027). Unset = handovers are refused and the ops agent is off.
   */
  OPS_VAULT_KEY?: string;
  /**
   * dl-vault (OpenBao) for project kits (RT-0653, ADR 0101): base URL, and the read-only AppRole `hub-ai` ids (Worker
   * secrets). All three unset = kits are read from D1 only, as before.
   */
  VAULT_ADDR?: string;
  VAULT_HUB_AI_ROLE_ID?: string;
  VAULT_HUB_AI_SECRET_ID?: string;
  /**
   * AppRole `hub-kit-writer` ids (RT-0653 slice 2, ADR 0101 amendment): create/update `kv/data/projects/*` and delete
   * `kv/metadata/projects/*`, no read. Both set (with the three above) = kit changes are written to Vault, D1 keeps the index.
   */
  VAULT_KIT_WRITER_ROLE_ID?: string;
  VAULT_KIT_WRITER_SECRET_ID?: string;
  /**
   * Model of the hub's ops agent for every job. Unset: routed by job (ADR 0064): look-up claude-haiku-5-5, change and
   * investigation claude-sonnet-5-5, each capped in calls and USD (src/ai/opsAgent.ts OPS_LIMITS).
   */
  OPS_MODEL?: string;
  /** The ops agent stops for the month once it has spent this many USD. Default 20. */
  OPS_MONTHLY_USD?: string;
  /** Model an AI acceptance check escalates to when a criterion is ambiguous (ADR 0068). Default claude-sonnet-5-5. */
  ACCEPT_MODEL?: string;
  /** Model of the first, cheap round of every AI acceptance check (ADR 0068). Default claude-haiku-5-5. */
  ACCEPT_CHEAP_MODEL?: string;
  /** Model of the half-hourly self-check and of its escalation (RT-0357). */
  HEALTH_MODEL?: string;
  HEALTH_ESCALATE_MODEL?: string;
  /**
   * Monthly USD cap shared by the AI acceptance check and the weekly self-improvement loop (ADR 0029). Default 10.
   * Over it both skip silently until the next month.
   */
  ACCEPT_MONTHLY_USD?: string;
  /** '1': deliveries are not checked by AI. Default on whenever ANTHROPIC_API_KEY is set. */
  ACCEPT_CHECK_OFF?: string;
  /** RT-1473: '1' stops the acceptance sweep cron (setting acceptance_sweep = off does the same). */
  ACCEPT_SWEEP_OFF?: string;
  /**
   * Hours after the reminder before a partner's delivery that passed the AI acceptance check is accepted on its own,
   * instead of AUTO_ACCEPT_DAYS. Default 24.
   */
  AUTO_ACCEPT_PASS_HOURS?: string;
  /** Model of the weekly self-improvement proposals (ADR 0029). Default claude-sonnet-5-5. */
  IMPROVE_MODEL?: string;
  /** Model of the weekly goal planner (RT-0520, ADR 0100). Unset: routed (strong tier, claude-sonnet-5-5). */
  GOAL_MODEL?: string;
  /** '1': the hub's AI proposes no upgrades of itself or of the projects. Default on whenever ANTHROPIC_API_KEY is set. */
  IMPROVE_OFF?: string;
  /** "1" stops the weekly prompt-injection suite (RT-0515). */
  INJECTION_SUITE_OFF?: string;
  /**
   * Web Push (RT-0366 L4): VAPID P-256 key pair. Public key = base64url of the 65-byte uncompressed point; private key
   * (secret) = JWK JSON or base64url of the scalar d; subject = mailto: or https: contact. Any unset = push off.
   */
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  // RT-1541: what names one deployment, read through src/deployment.ts (docs/DEPLOY-CONFIG.md lists them with defaults).
  /** Organisation billed for the hub's costs (cost pages, monthly invoice, shared cloud lines). Empty: no partner sees billing. */
  BILLED_ORG?: string;
  /** The partner's name in user-facing text. Default "đối tác" (vi) / "partner" (en). */
  PARTNER_NAME?: string;
  /** E-mail domain of the AI screenshot test accounts. Default test.<host of PUBLIC_URL>. */
  TEST_EMAIL_DOMAIN?: string;
  /** Comma list of domains (with subdomains) a verifier may never call; the PUBLIC_URL host is always added. */
  INTERNAL_DOMAINS?: string;
  /** JSON {"billed_fly_org": string, "app_projects": [[regexSource, projectId], ...]}. Invalid: logged and read as empty. */
  CLOUD_COST_CONFIG?: string;
  /** Comma list of projects of the weekly UI review and customer guide while their settings are unset. Default none. */
  UI_REVIEW_PROJECTS?: string;
  /** Comma list of projects the log sweep watches while setting log_sweep_projects is unset. Default none. */
  LOG_SWEEP_PROJECTS?: string;
  /** Project the nightly compatibility reports are filed on (POST /api/ingest/compat-report). Unset: reports are refused. */
  COMPAT_PROJECT?: string;
  /** Fallback title, first line and rerun hint of a compatibility alert. Defaults are neutral. */
  COMPAT_ALERT_TITLE?: string;
  COMPAT_ALERT_INTRO?: string;
  COMPAT_RERUN_HINT?: string;
  /** claude.ai link of the shared roadmap artifact (RT-0567). Empty: the roadmap sync and its wake are off. */
  ROADMAP_ARTIFACT_URL?: string;
  /** Deployment notes in the cloud brief (test databases, the scratch Docker host); {hub} = PUBLIC_URL. Default: a neutral Docker line. */
  CLOUD_BRIEF_SITE_NOTES?: string;
  /** The same for the lean brief, after the win-run line. Default none. */
  CLOUD_BRIEF_LEAN_NOTES?: string;
  /** Step 2 of the weekly backup drill: which kit keys to load. Default: the read-only keys scripts/backup-drill.targets.json names. */
  BACKUP_DRILL_KEYS?: string;
  /** Extra line of the drill's hand-over step (e.g. a target not drilled yet). Default none. */
  BACKUP_DRILL_NOTES?: string;
  /** Comma list of legacy system names a partner_check reconciles against (partner group 5). Default none. */
  LEGACY_SYSTEM_NAMES?: string;
}

/** Whoever performs an action, whatever door they came through (web, Discord, MCP). */
export interface Actor {
  kind: ActorKind;
  /** E-mail for people, 'agent:imac' for the coding agent, 'discord:<id>' for the owner on Discord. */
  id: string;
  name: string;
  source: 'web' | 'discord' | 'mcp';
  /** The organisation of a signed-in person; partners and viewers see only that organisation's projects. */
  org?: string;
  /** A capture session of a test account (RT-0193): the one request it may read; the session is read only. */
  scope?: number;
  /** RT-0284: that capture session may also read the request list and a project's customers (page shots). */
  scopePages?: boolean;
  /** A capture session for a library shot (RT-0228): may read the project library of its organisation. */
  scopeLibrary?: boolean;
  /** RT-0399: that capture session may also save and delete the test account's own saved views (viewCheck). */
  scopeViews?: boolean;
}

export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly fields?: Record<string, string>,
  ) {
    super(message);
  }
}

export const notFound = (what = 'Không tìm thấy yêu cầu') => new AppError(404, 'NOT_FOUND', what);
export const forbidden = (message = 'Bạn không có quyền thực hiện thao tác này') =>
  new AppError(403, 'FORBIDDEN', message);
export const invalid = (message: string, fields?: Record<string, string>) =>
  new AppError(400, 'INVALID', message, fields);

export const nowIso = (): string => new Date().toISOString();

/** Month a piece of work belongs to, in Vietnam time (UTC+7) — the statement is monthly in local time. */
export function monthOf(iso: string): string {
  return new Date(Date.parse(iso) + 7 * 3600_000).toISOString().slice(0, 7);
}

export function csv(value: string | undefined): string[] {
  return (value ?? '').split(',').map((part) => part.trim()).filter(Boolean);
}

/** Constant-time comparison of two secrets. */
export function safeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let diff = left.length ^ right.length;
  for (let i = 0; i < left.length; i++) diff |= left[i]! ^ (right[i % Math.max(right.length, 1)] ?? 0);
  return diff === 0;
}
