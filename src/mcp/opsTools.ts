import type { Ctx } from '../services/context';
import { saveApprovalPolicy } from '../services/approvalPolicy';
import { setAccountConfig } from '../services/accountConfig';
import { buildScorecard, listScorecards } from '../services/dispatchScorecard';
import { activeExperiments, recentExperiments, tuningLog } from '../services/tuningExperiments';
import { autotuneEnabled, proposeTuning, SETTING_AUTOTUNE, TARGETS } from '../services/tuningProposer';
import { TUNABLE } from '../services/tuningKnobs';
import { reportWeek } from '../services/weeklyReport';
import { setSetting } from '../services/settings';
import { setDispatchTuning } from '../services/dispatchTuning';
import { allModes, setAccountMode } from '../services/accountModes';
import { setAutonomyPause } from '../services/autonomyPause';
import { getProjectOps, handoverProject } from '../services/opsChannel';
import { forbidden, invalid } from '../env';
import { deployLog, signalSweepLog } from '../services/hubLogs';
import { runtimeStatus } from '../services/sessionRuntime';
import { routineMetrics } from '../services/routineMetrics';
import { banditReport, setBanditSettings } from '../services/banditRouter';
import { setFableRouting } from '../services/fableRouting';
import { setCloudDispatch } from '../services/cloudOff';
import { pinRequest } from '../services/accountPins';
import { outcomeLedger } from '../services/outcomeLedger';
import { projectRiskReport } from '../services/projectRisk';
import { decisionSummary, wakeDecisions } from '../services/wakeDecisionLog';
import { failureSummary } from '../services/sessionFailures';
import { recordSessionLog, sessionLogSummary } from '../services/sessionLogs';
import { isAccountId, type AccountName } from '../services/accountLanes';
import { canaryStatus, startCanary } from '../services/accountCanary';
import { performanceReport } from '../services/performance';
import { projectCostTable, setProjectCostCap } from '../services/projectCostCap';

/** MCP tools of the project handover (ADR 0027) and the approval policy (ADR 0028); merged into TOOLS in tools.ts. */

type Args = Record<string, unknown>;
interface OpsTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (ctx: Ctx, args: Args) => Promise<unknown>;
}

/** The hub logs are for the owner and AI agents only, never partners. */
function requireStaff(ctx: Ctx): void {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
}

const str = (description: string) => ({ type: 'string', description });
const names = (description: string) => ({ type: 'array', items: { type: 'string' }, description });

export const OPS_TOOLS: OpsTool[] = [
  {
    name: 'handover_project',
    description:
      'Hand the project over to the Request Tracking hub after you finish a feature or a fix (call it before or right after deliver). ' +
      'It refreshes the project brief (summary, as update_project_knowledge) and gives the hub\'s ops agent the project\'s admin console: ' +
      'mcp_url (https) and mcp_token (the CURRENT root key; stored encrypted, never shown again), which console tools it may call ' +
      '(read_tools: look-ups; write_tools: safe data operations; blocked_tools: anything touching money, deploys, deleting customer ' +
      'data, secrets or user permissions), and a runbook (how to check and act for common requests, <= 8000 chars). With that the hub ' +
      'settles requests that need no code (checks, look-ups, console operations) itself. First handover needs mcp_url and mcp_token; ' +
      'later ones may omit what did not change (lists given replace the old ones). changes = what was just finished. No secrets in summary, runbook or changes.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project_id'],
      properties: {
        project_id: str('Project id from list_projects.'),
        summary: str('Refreshed project brief (<= 8000 chars), as for update_project_knowledge.'),
        mcp_url: str('https URL of the project\'s admin MCP server.'),
        mcp_token: str('Current root key / bearer token for that server.'),
        read_tools: names('Console tool names that only read.'),
        write_tools: names('Console tool names that change data and are safe for the hub to use with a stated reason.'),
        blocked_tools: names('Console tool names the hub must never call.'),
        runbook: str('How to check and act on common requests with these tools.'),
        changes: str('What was just finished (feature or fix), one or two lines.'),
      },
    },
    run: (ctx, args) => handoverProject(ctx, args),
  },
  {
    name: 'get_project_ops',
    description: 'What the hub holds of a project\'s handover: console URL, tool policy, runbook, version and a key fingerprint (never the key). Without project_id: one line per project.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { project_id: str('Project id; omit for the overview.') } },
    run: (ctx, args) => getProjectOps(ctx, typeof args.project_id === 'string' ? args.project_id : ''),
  },
  {
    name: 'set_approval_policy',
    description:
      'Configure (or, with only project_id, read) whether the hub\'s AI may approve routine requests of a project on the owner\'s ' +
      'behalf (ADR 0028). Only on the owner\'s instruction. It approves only when the pre-review recommends approval, the request is ' +
      'complete, compliant, not a duplicate, has no open questions, its tier is in tiers, its estimate is > 0 and <= max_hours, its ' +
      'type is not in exclude_types, and nothing touches money, security, permissions, releases, customer data, legal or strategy. ' +
      'Fields left out keep their value. Off by default; TRIAGE_AUTO_APPROVE=0 turns it off everywhere.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project_id'],
      properties: {
        project_id: str('Project id from list_projects.'),
        enabled: { type: 'boolean', description: 'Turn auto-approval on or off for the project.' },
        tiers: { type: 'array', items: { type: 'string', enum: ['simple', 'standard', 'hard'] }, description: 'Tiers that may be auto-approved (default simple, standard).' },
        max_hours: { type: 'number', description: 'Largest estimate in hours that may be auto-approved (default 8, at most 40).' },
        exclude_types: names('Request types never auto-approved (bug, change, feature, ui, report, integration, data, question).'),
      },
    },
    run: (ctx, args) => {
      const { project_id: projectId, ...input } = args;
      return saveApprovalPolicy(ctx, typeof projectId === 'string' ? projectId : '', input);
    },
  },
  {
    name: 'set_autonomy_pause',
    description:
      'Emergency stop of the hub\'s autonomous work (RT-0503), only on the owner\'s word; with no arguments, read the state. ' +
      'paused=true: no cloud dispatch, every cloud pass refused (running sessions stop at their next call), and the cron skips ' +
      'AI pre-review/auto-approval, ops agent, acceptance check, auto-accept, standby wake and self-improvement. Measurement, ' +
      'alerts and the health check keep running. paused=false resumes. Not open to cloud sessions.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        paused: { type: 'boolean', description: 'true to stop, false to resume; omit to read.' },
        reason: str('Why (required when pausing), Vietnamese.'),
      },
    },
    run: (ctx, args) => setAutonomyPause(ctx, args),
  },
  {
    name: 'set_account_config',
    description:
      'Assignment of one Claude account (RT-0793), only on the owner\'s word; with no account, read every account\'s stored and effective configuration. ' +
      'models: which models it runs (sonnet, opus, fable; haiku always): it is handed only requests whose route needs nothing else. ' +
      'projects / orgs: dedicate it to these projects or organisations ("" or [] = none). plan: pro, max, ultra. ' +
      'lean (RT-0858): true = compact brief + context capsule + lean bootstrap for its cloud sessions. ' +
      'sessions / fires (RT-0898): its cloud sessions at once and wakes per 5-minute round, until cap_until (ISO instant with zone; none = no end); ' +
      'after cap_until it falls back to its plan\'s share in set_dispatch_tuning. null clears a field back to the environment value. Takes effect on the next round, no deploy.',
    inputSchema: {
      type: 'object', additionalProperties: true,
      properties: {
        account: { type: 'string', enum: ['1', '2', '3', '4'] },
        models: { description: 'Array or comma list.' }, projects: { description: 'Array or comma list, or null.' }, prefer: { description: 'Projects this account works first among ordinary work (it still takes others when idle); array, comma list or null.' },
        orgs: { description: 'Array or comma list, or null.' }, plan: { description: 'pro | max | ultra | null' },
        lean: { description: 'true | false | null' },
        sessions: { description: 'integer 0-50 | null' }, fires: { description: 'integer 0-50 | null' },
        cap_until: { description: 'ISO 8601 instant with zone, e.g. 2026-11-29T23:59:59+07:00 | null' },
      },
    },
    run: (ctx, args) => setAccountConfig(ctx, args),
  },
  {
    name: 'set_dispatch_tuning',
    description:
      'Knobs of cloud dispatch (RT-0898), only on the owner\'s word; with no field, read stored, effective and default values. ' +
      'sessions_per_project (1-50): cloud sessions working one project at once. aged_minutes: work in progress longer than this goes first and past the project cap. ' +
      'batch_silent_minutes (10-1440, RT-0894): a lead session silent this long loses its batch; its requests are released and not handed to another session before. ' +
      'batch_dirty_hold_minutes (10-4320, default 360, RT-0882): a silent batch whose session reported unsaved changes is kept and reported this long (never less than batch_silent_minutes). ' +
      'self_deferral_guard (bool) + self_deferral_due_minutes: an AI schedule that only postpones its own work falls due after this many minutes. ' +
      'plan_capacity {pro|max|ultra: {sessions, fires}}: share of an account with no cap of its own (merged per plan). ' +
      'fires_per_hour (1-200, default 25): wakes of one account in any 60 minutes, under the routine limit (~30/h). ' +
      'release_on_handoff (bool) + handoff_quiet_minutes: a cloud session whose last call was save_handoff loses its claim this many minutes later. ' +
      'no_progress_wakes (0 = off) + no_progress_backoff_minutes: a request released that many times in a row with no progress is not woken for that long. ' +
      'owner_wait_auto_answer (bool, default true, RT-0937): an AI owner wait on a decision within its authority is answered by the hub with the recommended option (money, legal, customer-data deletion, passwords, physical on-site steps and acceptance stay with the owner). ' +
      'review_rounds_before_owner (1-10, default 3): failed review rounds before record_review answers escalate (change approach); twice that many park it on the owner (never fewer than its gate rounds). ' +
      'session_max_batches (1-20, default 4) and session_max_minutes (15-240, default 120): a cloud session takes batches in turn until either is reached, then ends; session_idle_minutes (0-60, default 15): how long a session that has worked a batch keeps asking for new work before it ends (RT-0938). ' +
      'min_queue_to_wake (1-20, default 2, RT-1044): an account is woken only when the queue of its lane holds at least this many requests, or one is urgent/critical/blocker, an incident, an unblocker (Gỡ chặn) or has waited past aged_minutes; a lone ordinary request waits for company. ' +
      'reset_soon_minutes (5-300, default 45) and week_reset_soon_hours (1-48, default 6): with dispatch_policy "scored", an account whose 5-hour / weekly window resets that soon with quota left scores higher, so expiring quota is spent first. ' +
      'reserve_pct (0-50, default 10): "scored" gives ordinary work no account whose projected usage reaches 100 minus this; urgent work may use the reserve. ' +
      'decision_log_keep (10-500, default 200): wake decisions kept for the wake_decisions tool. ' +
      'priority_age_boost_minutes (0 = off, default 240, RT-1047): every this many minutes since approval a request rises one priority step (max 4), so old ordinary work overtakes new urgent work. ' +
      'batch_effort_minutes (10-1440, default 90) and batch_default_effort_minutes (default 30): a batch of several requests adds up their estimates to at most the first, and joins by shared toolchain/module. ' +
      'risk_threshold_pct (1-100, default 15, RT-1046): a project whose 14-day quality risk score reaches it gets Opus reviewers, a mandatory live check before deliver and smaller batches; risk_clear_pct (1-99, default 5, never above the threshold): it returns to normal under that; risk_min_deliveries (1-50, default 3): deliveries needed before a score moves the level; risk_batch_size (1-5, default 1) and risk_session_batches (1-20, default 2): the caps for an elevated project. Read the scores with project_quality_risk. ' +
      'dev_phase_until (ISO instant, "" = off, RT-1065): until then the cloud/hub AI create temporary keys themselves (no iMac hand-off), a cloud pass may read another project\'s kit (logged) and cloud step-ups run at once. ' +
      'late_due_alert_minutes (10-1440, default 60), late_incident_alert_minutes (5-1440, default 30), machine_idle_release_minutes (20-1440, default 60) and late_alert_until (ISO instant, "" = no end) (RT-1437): with cloud off, a due scheduled request nobody holds that long past due, an approved incident nobody started that long, and a machine claim on work in motion with no write that long (released once) raise one high owner alert; past late_alert_until the three revert to their defaults. ' +
      'hub_easy_classes (RT-1512, default grant, alert_quiet, accept_rerun; add "code" to switch on RT-1523\'s code runner lane (docs only) or "code_full" (RT-1584: code edits with tests, bug/change/feature of simple and medium tier, merges its own PR when tests pass; setting hub_code_merge=off stops the merge; RT-1621: settings hub_code_budget {steps,minutes,usd} default 60/45/10, ceilings 120/90/25, and hub_code_jobs_per_run default 4, 1-8; setting lane_fit {min_confidence:{hub_code,hub_code_risky,hub_plan},max_misses,until} (ADR 0173, defaults 0.6/0.55/0.55 and 2) tunes which readings the hub lanes take; with "code_full", "code_risky" (RT-1624, ADR 0165) also takes money, data_migration and integration work under a destructive-SQL guard and an independent review), [] = off), hub_easy_until (ISO instant; past it the hub_easy_* and hub_code_projects values revert to defaults) and hub_code_projects (projects whose simple docs requests the hub edits itself on the code runner and opens a pull request for, default ["request-tracking"]), imac_only_projects (owner 2026-11-29, ADR 0169: projects only the iMac works, default ["request-tracking"]). ' +
      'RT-1049: a change of batch_effort_minutes, batch_silent_minutes, fires_per_hour, min_queue_to_wake, session_idle_minutes, session_max_batches, reserve_pct, priority_age_boost_minutes or risk_threshold_pct runs as an experiment (old value, bounds, expiry experiment_hours 1-168 default 24, baseline); the cron puts the old value back when the target metrics get worse (see get_tuning_experiments). ' +
      'null resets a field to its default. Takes effect on the next dispatch round, no deploy.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        experiment_hours: { type: 'integer', minimum: 1, maximum: 168, description: 'Expiry of the experiment a tunable knob change starts (default 24).' },
        sessions_per_project: { type: ['integer', 'null'] }, aged_minutes: { type: ['integer', 'null'] },
        batch_silent_minutes: { type: ['integer', 'null'], minimum: 10, maximum: 1440, description: 'Minutes of silence after which a lead session loses its batch (default 60).' },
        batch_dirty_hold_minutes: { type: ['integer', 'null'], minimum: 10, maximum: 4320, description: 'Hold of a silent batch that reported unsaved changes (default 360).' },
        self_deferral_guard: { type: ['boolean', 'null'] }, self_deferral_due_minutes: { type: ['integer', 'null'] },
        plan_capacity: { type: ['object', 'null'], description: '{"max": {"sessions": 6, "fires": 6}}' },
        fires_per_hour: { type: ['integer', 'null'] }, release_on_handoff: { type: ['boolean', 'null'] },
        handoff_quiet_minutes: { type: ['integer', 'null'] }, no_progress_wakes: { type: ['integer', 'null'] },
        no_progress_backoff_minutes: { type: ['integer', 'null'] },
        owner_wait_auto_answer: { type: ['boolean', 'null'], description: 'Hub answers AI owner waits within its authority (default true).' },
        review_rounds_before_owner: { type: ['integer', 'null'], minimum: 1, maximum: 10, description: 'Failed review rounds before escalate; double parks on the owner (default 3).' },
        session_max_batches: { type: ['integer', 'null'], minimum: 1, maximum: 20, description: 'Batches one cloud session takes before it ends (default 4).' },
        session_max_minutes: { type: ['integer', 'null'], minimum: 15, maximum: 240, description: 'Minutes after which a cloud session takes no new batch (default 120).' },
        session_idle_minutes: { type: ['integer', 'null'], minimum: 0, maximum: 60, description: 'Minutes a session keeps asking for new work before it ends (default 15, 0 = at once).' },
        min_queue_to_wake: { type: ['integer', 'null'], minimum: 1, maximum: 20, description: 'Waiting requests a lane needs before an account is woken, unless one is urgent, an unblocker or aged (default 2).' },
        reset_soon_minutes: { type: ['integer', 'null'], minimum: 5, maximum: 300, description: 'A 5-hour window resetting within this many minutes, with quota left, scores higher (default 45).' },
        week_reset_soon_hours: { type: ['integer', 'null'], minimum: 1, maximum: 48, description: 'A weekly window resetting within this many hours, with quota left, scores higher (default 6).' },
        reserve_pct: { type: ['integer', 'null'], minimum: 0, maximum: 50, description: 'Percent of a window kept for urgent work by the "scored" policy (default 10).' },
        decision_log_keep: { type: ['integer', 'null'], minimum: 10, maximum: 500, description: 'Wake decisions kept for wake_decisions (default 200).' },
        priority_age_boost_minutes: { type: ['integer', 'null'], minimum: 0, maximum: 43200, description: 'Minutes of waiting per priority step gained (default 240, 0 = off).' },
        batch_effort_minutes: { type: ['integer', 'null'], minimum: 10, maximum: 1440, description: 'Estimated effort one session batch may add up to (default 90).' },
        batch_default_effort_minutes: { type: ['integer', 'null'], minimum: 1, maximum: 1440, description: 'Effort counted for a request with no estimate (default 30).' },
        risk_threshold_pct: { type: ['integer', 'null'], minimum: 1, maximum: 100, description: 'Quality risk percent that elevates a project (default 15).' },
        risk_clear_pct: { type: ['integer', 'null'], minimum: 1, maximum: 99, description: 'Quality risk percent under which an elevated project returns to normal (default 5).' },
        risk_min_deliveries: { type: ['integer', 'null'], minimum: 1, maximum: 50, description: 'Deliveries in 14 days needed before a score moves the level (default 3).' },
        risk_batch_size: { type: ['integer', 'null'], minimum: 1, maximum: 5, description: 'Largest batch of an elevated project (default 1).' },
        risk_session_batches: { type: ['integer', 'null'], minimum: 1, maximum: 20, description: 'Batches a session takes from an elevated project (default 2).' },
        dev_phase_until: { type: ['string', 'null'], description: 'ISO instant until which the development phase runs (RT-1065, ADR 0128); "" or null = off.' },
        late_due_alert_minutes: { type: ['integer', 'null'], minimum: 10, maximum: 1440, description: 'Cloud off: minutes past due before an unheld scheduled request raises a high alert (default 60, RT-1437).' },
        late_incident_alert_minutes: { type: ['integer', 'null'], minimum: 5, maximum: 1440, description: 'Minutes an approved incident may wait unstarted before a high alert (default 30, RT-1437).' },
        machine_idle_release_minutes: { type: ['integer', 'null'], minimum: 20, maximum: 1440, description: 'Minutes a machine may hold work in motion with no write before its claim is released once and alerted (default 60, RT-1437).' },
        late_alert_until: { type: ['string', 'null'], description: 'ISO instant until which the three values above apply; then their defaults (RT-1437); "" or null = no end.' },
        hub_easy_classes: { type: ['array', 'null'], items: { type: 'string' }, description: 'Easy classes the hub settles itself (RT-1512): grant, alert_quiet, accept_rerun, and opt-in code (RT-1523).' },
        hub_easy_hold_minutes: { type: ['integer', 'null'], minimum: 0, maximum: 120, description: 'Minutes a fresh easy request is kept from the watchers so the hub tries first (default 15).' },
        hub_easy_until: { type: ['string', 'null'], description: 'ISO instant until which the hub_easy_* and hub_code_projects values apply; "" or null = no end.' },
        hub_code_projects: { type: ['array', 'null'], items: { type: 'string' }, description: 'Projects of the code class (RT-1523, default ["request-tracking"]).' },
        imac_only_projects: { type: ['array', 'null'], items: { type: 'string' }, description: 'Projects only the iMac works: their open requests are marked bắt buộc iMac (imac_pref 6), cloud and hub never take them (owner 2026-11-29, ADR 0169, default ["request-tracking"]; [] = none).' },
      },
    },
    run: (ctx, args) => setDispatchTuning(ctx, args),
  },
  {
    name: 'account_canary',
    description:
      'Canary of the routine doors and keys (RT-1165 E). action "start" wakes one probe session per Claude account (it only checks the ' +
      'dispatch door, the cloud door and GitHub, takes no work); "status" (default) shows the latest run per account. ' +
      'enforce_allowed is true only when every account the hub can wake passed in the last 6 hours: turn a door or key to mandatory only then. ' +
      'Run "start" after every door/key change. Names only, never a value.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['start', 'status'] },
        reason: { type: 'string', maxLength: 120, description: 'What changed (door or key), for the log.' },
      },
    },
    run: async (ctx, args) => {
      requireStaff(ctx);
      const a = args as { action?: string; reason?: string };
      return a.action === 'start' ? startCanary(ctx.env, a.reason ?? '') : canaryStatus(ctx.env);
    },
  },
  {
    name: 'routine_metrics',
    description:
      'Cost of the cloud routine sessions per Claude account (RT-0858), read only: sessions, requests handed, requests delivered, ' +
      'list cost (USD), tokens, cost per session and per delivered request over the last `days` days (default 7); for an account ' +
      'with lean switched on, also the same-length window before the switch and the window since. session_failures (RT-1165): why sessions could ' +
      'not work (key_missing, key_expired, access_denied, auto_mode_block, tool_forbidden) per account and day, the most named keys/tools and the preflight pass rate. session_logs (RT-1304): digests of what happened inside sessions (outcome per account, signals per kind: ' +
      'auto_mode_block, tool_error, api_error, hub_error, no_callback, and the most named subjects). Use it to judge the lean pilot.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { days: { type: 'integer', minimum: 1, maximum: 60, description: 'Window length in days (default 7).' } },
    },
    run: async (ctx, args) => {
      requireStaff(ctx);
      // RT-1044: a short summary of the wake decision log rides along (full entries: wake_decisions).
      return { ...(await routineMetrics(ctx.env, args as { days?: number })), wake_decisions: await decisionSummary(ctx.env), session_failures: await failureSummary(ctx.env, (args as { days?: number }).days ?? 7), session_logs: await sessionLogSummary(ctx.env, (args as { days?: number }).days ?? 7), canary: await canaryStatus(ctx.env) };
    },
  },
  {
    name: 'ingest_session_log',
    description:
      'RT-1304 (ADR 0149): push one digest of a routine session collected outside the session (the iMac reads the routine run logs of its account). ' +
      'Names only: each signal is {kind: auto_mode_block | tool_error | api_error | hub_error | no_callback, subject: the NAME (classifier reason such as ' +
      '"Undermining Oversight", tool name, HTTP status, door), detail: a short line}; never a token, key value, tool output or request text (long tokens and ' +
      'VAR=value values are cut). At most 20 signals, summary up to 2000 chars. An auto_mode_block also counts toward the account\'s safe mode. Owner or iMac AI only.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['account', 'outcome'],
      properties: {
        account: { type: 'string', enum: ['account-1', 'account-2', 'account-3', 'account-4'], description: 'The Claude account whose session this was.' },
        session_ref: str('A short reference of the session or run (no token).'),
        request_code: str('The request the session worked, like RT-1304 (optional).'),
        outcome: { type: 'string', enum: ['ok', 'denied', 'error', 'silent'], description: 'How the session ended.' },
        signals: {
          type: 'array', maxItems: 20, description: 'What went wrong, names only.',
          items: {
            type: 'object', additionalProperties: false, required: ['kind', 'subject'],
            properties: {
              kind: { type: 'string', enum: ['auto_mode_block', 'tool_error', 'api_error', 'hub_error', 'no_callback'] },
              subject: str('The NAME: classifier reason, tool name, HTTP status or door.'),
              detail: str('A short cleaned line (no values).'),
            },
          },
        },
        summary: str('A short summary of the session (up to 2000 chars).'),
      },
    },
    run: (ctx, args) => {
      if (ctx.actor.kind !== 'owner' && ctx.actor.id !== 'agent:imac') throw forbidden('Chỉ chủ dự án hoặc AI iMac gửi nhật ký phiên.');
      const id = String(args.account ?? '').replace(/^account-/, '');
      if (!isAccountId(id)) throw invalid('account: account-1 to account-4.');
      return recordSessionLog(ctx.env, `account-${id}` as AccountName, { ...args, source: 'collector' });
    },
  },
  {
    name: 'project_quality_risk',
    description:
      'Quality risk score of each project over the last 14 days (RT-1046), read only: delivered requests, how many came back (reopened after a delivery or ' +
      'failed a review round), the score in percent, the level (normal | elevated), the effects of the level (Opus reviewer, live check before deliver, ' +
      'batch caps) and the latest level changes with their reasons. Thresholds are the risk_* fields of set_dispatch_tuning. Pass project_id for one project.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { project_id: str('Limit to one project.') } },
    run: (ctx, args) => { requireStaff(ctx); return projectRiskReport(ctx.env, args as { project_id?: string }); },
  },
  {
    name: 'get_outcome_ledger',
    description:
      'Outcome ledger of the dispatch (RT-1043; closes stale rows and refreshes cost before reading): every hand-over of a request to a cloud session with the route (tier, model, effort, reviewer), ' +
      'the account, how it ended (delivered | waiting_owner | parked | empty = the session never touched it | returned = lost after work | open), minutes, ' +
      'review rounds, measured list cost in USD and whether the delivery was reopened (rework). Grouped by model, account, tier and project with delivered, ' +
      'empty and rework rates and cost per delivery, so the router can learn from results. days (default 14, max 90), project_id, limit of recent rows (default 20).',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { days: { type: 'integer', minimum: 1, maximum: 90, description: 'Window in days (default 14).' }, project_id: str('Limit to one project.'), limit: { type: 'integer', minimum: 0, maximum: 100, description: 'Recent rows to list (default 20).' } },
    },
    run: (ctx, args) => { requireStaff(ctx); return outcomeLedger(ctx.env, args as { days?: number; project_id?: string; limit?: number }); },
  },
  {
    name: 'get_bandit_report',
    description:
      'Bandit routing report (RT-1045, ADR 0135): cost per first-accepted request (USD) by model. `before` = hand-overs granted before the bandit started (setting bandit.started_at, ' +
      'stamped the first time it was on); `after` counts only hand-overs the bandit itself chose (thompson or explore), not rule-route, locked or bandit-off ones. The report settles the ledger first. Over the last `days` (default 30, max 90). First-accepted = delivered, no failed review round, not reopened; cost is the measured ledger cost of decided ' +
      'hand-overs, failures included. Also the switch (enabled), the exploration rate and how many decisions were thompson, explore or rule. Lower is better.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { days: { type: 'integer', minimum: 1, maximum: 90, description: 'Window in days (default 30).' } } },
    run: (ctx, args) => { requireStaff(ctx); return banditReport(ctx.env, args as { days?: number }); },
  },
  {
    name: 'set_bandit_routing',
    description:
      'Owner only (RT-1045): switch bandit routing on or off (settings bandit.enabled; off = exactly the rule route of routeWork) and set the exploration rate bandit.explore (0 to 1, default 0.1). ' +
      'The rule route stays the floor for money/security/legal and hard/critical/frontier work whatever these say. Takes effect on the next dispatch. Returns the settings now in force.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { enabled: { type: 'boolean', description: 'true = the bandit picks model and effort above the floor; false = the rule route.' }, explore: { type: 'number', minimum: 0, maximum: 1, description: 'Share of decisions that try a random allowed arm.' } },
    },
    run: (ctx, args) => setBanditSettings(ctx, args as { enabled?: unknown; explore?: unknown }),
  },
  {
    name: 'set_fable_routing',
    description:
      'RT-1301: only critical work must use Fable, and Fable runs on the iMac only: while the iMac is online the hub marks such work "bắt buộc iMac" and the watcher opens a Fable session; the cloud never runs Fable ' +
      '(iMac offline: the cloud works it on Opus). Runtime setting route.fable_tiers, default critical. Writes only on the owner\'s word. off=true turns it off for hours (default 72, at most 336), then the default is back; ' +
      'tiers=["critical"] turns it on again. No field: returns the setting in force. Takes effect on the next dispatch.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        tiers: { type: 'array', items: { type: 'string', enum: ['critical'] }, description: 'Tiers that must use Fable: critical only.' },
        hours: { type: 'number', minimum: 1, maximum: 336, description: 'Hours the written value stays in force (default 72).' },
        off: { type: 'boolean', description: 'true = no Fable routing for these hours (rule route, cloud).' },
      },
    },
    run: (ctx, args) => { requireStaff(ctx); return setFableRouting(ctx, args as { tiers?: unknown; hours?: unknown; off?: unknown }); },
  },
  {
    name: 'set_cloud_dispatch',
    description:
      'RT-1312 (ADR 0150): switch cloud dispatch off or back on. While off the hub wakes no cloud routine (standby, event wakes, roadmap sync, canary), ' +
      'a cloud session asking for work gets a gated idle and ends after its batch, and every request is claimable by the iMac watcher (no cloud-first). ' +
      'Runtime setting cloud_dispatch_off; writes only on the owner\'s word. off=true needs a reason; hours is an optional expiry (none = off until turned back on). ' +
      'off=false turns the cloud back on. No field: returns the state in force.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        off: { type: 'boolean', description: 'true = the cloud takes no RT work; false = back on.' },
        hours: { type: 'number', exclusiveMinimum: 0, maximum: 2160, description: 'Optional: hours the switch stays off, then the cloud is back on by itself.' },
        reason: { type: 'string', maxLength: 200, description: 'Why (required with off=true).' },
      },
    },
    run: (ctx, args) => { requireStaff(ctx); return setCloudDispatch(ctx, args as { off?: unknown; hours?: unknown; reason?: unknown }); },
  },
  {
    name: 'assign_cloud_account',
    description:
      'Hands one request to one cloud account on purpose (owner 2026-11-29): the pinned request is offered first to a session of that account and to no other account, ' +
      'so you can measure an account or keep its lane busy. The lane, claim, risk and iMac-only rules still apply (a request outside the account\'s lane is not offered). ' +
      'id + account sets the pin, id without account clears it, no field lists the pins in force (setting cloud_account_pins, at most 50).',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        id: { type: 'integer', minimum: 1, description: 'Request id.' },
        account: { type: 'string', enum: ['account-1', 'account-2', 'account-3', 'account-4'], description: 'The account to hand it to; omit to clear the pin.' },
      },
    },
    run: (ctx, args) => { requireStaff(ctx); return pinRequest(ctx, args as { id?: unknown; account?: unknown }); },
  },
  {
    name: 'wake_decisions',
    description:
      'Why the hub woke a cloud session or did not (RT-1044), read only: the newest `limit` wake decisions (default 20, at most 200) of the standby ' +
      'round and of event wakes, each with the queue it saw (requests waiting, urgent, unblockers), the outcome and reason (woke, below_threshold, ' +
      'no_room, too_soon_single, all_accounts_cooling, ...) and per account its score and the reason it was left out (paused, cooldown, silent, ' +
      'limit_hold, reserve_mode, reserve, lane_mismatch, below_threshold, cap_full, fires_spent, no_slots, fire_failed), plus a summary over the whole log. ' +
      'Use it to see why work sat unwoken or why sessions woke for nothing.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Decisions to return, newest first (default 20).' } },
    },
    run: (ctx, args) => { requireStaff(ctx); return wakeDecisions(ctx.env, args); },
  },
  {
    name: 'get_project_costs',
    description:
      'AI cost per project (RT-1176), read only: list-price cost of the last 7 days and the calendar month for every project, ' +
      'its week/month cap, the percentage used and the level (ok, warn at 70%, critical at 90%, capped at 100% = soft cap, new work routes one model tier down).',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    run: async (ctx) => { requireStaff(ctx); return projectCostTable(ctx.env, Date.now()); },
  },
  {
    name: 'set_project_cost_cap',
    description:
      'Sets the AI cost caps in USD (RT-1176), only on the owner\'s word. project omitted = the global caps. The setting expires at "until" ' +
      '(ISO, at most 92 days ahead), then the defaults apply again.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['until'],
      properties: {
        project: str('Project id (optional).'),
        week_usd: { type: 'number', description: 'Weekly cap in USD.' },
        month_usd: { type: 'number', description: 'Monthly cap in USD.' },
        until: str('ISO 8601 time the setting expires.'),
      },
    },
    run: async (ctx, args) => { requireStaff(ctx); return setProjectCostCap(ctx.env, args, Date.now()); },
  },
  {
    name: 'get_performance',
    description:
      'Delivery performance, read only (RT-1047): lead time (median, p90), on-time rate and waiting time by kind over a range, the same report as ' +
      'the Performance page. Waiting splits "scheduled" (a real resume time) from "session" (held by a cloud session), so measured delays are real ones. ' +
      'from/to are YYYY-MM-DD dates in GMT+7 (default the last 12 weeks), project narrows to one project.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        from: { type: 'string', description: 'YYYY-MM-DD, start of range.' },
        to: { type: 'string', description: 'YYYY-MM-DD, end of range.' },
        project: { type: 'string', description: 'Project id.' },
      },
    },
    run: (ctx, args) => {
      requireStaff(ctx);
      const a = args as { from?: string; to?: string; project?: string };
      return performanceReport(ctx, { from: a.from, to: a.to, project: a.project });
    },
  },
  {
    name: 'set_account_mode',
    description:
      'Dispatch mode of one Claude account (RT-0678), only on the owner\'s word; with no mode, read every account\'s mode. ' +
      'paused: no new wake and no new batch for the account (the batch a session is working finishes, then it ends), until ' +
      '"until" (ISO time, optional) or until set active. active: takes work again. Logged with who and why.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        account: { type: 'string', enum: ['1', '2', '3', '4'], description: 'Account id.' },
        mode: { type: 'string', enum: ['active', 'paused', 'drain', 'reserve'] },
        until: str('ISO 8601 time the pause ends by itself (optional).'),
        reason: str('Why (required when pausing), Vietnamese.'),
      },
    },
    run: (ctx, args) => (args.mode === undefined ? allModes(ctx.env, Date.now()) : setAccountMode(ctx, args)),
  },
  {
    name: 'deploy_log',
    description:
      'Which version of the hub Worker is live and when it was deployed (RT-0795): current version id, tag and upload ' +
      'time, plus the last 20 versions the hub has seen with when each first ran. Use it to confirm a fix is running. Read only.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    run: (ctx) => { requireStaff(ctx); return deployLog(ctx.env); },
  },
  {
    name: 'signal_sweep_log',
    description:
      'What the hub\'s signal sweep did lately (RT-0795): per 30-minute sweep which projects were read, which consoles were ' +
      'unreachable, whether the judge ran, and each alert it filed or muted ("muted by #id"); plus the mutes with state, hits and ' +
      'last_hit_at. Use it to confirm an alert stopped repeating after a deploy. Read only.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { project_id: str('Limit to one project.'), limit: { type: 'number', description: 'Sweeps to return (1-24, default 10).' } } },
    run: (ctx, args) => { requireStaff(ctx); return signalSweepLog(ctx.env, args as { project_id?: string; limit?: number }); },
  },
  {
    name: 'get_tuning_experiments',
    description:
      'Closed-loop tuning (RT-1049, ADR 0136), read only: the running experiments (knob, old and new value, bounds, expiry, baseline metrics), the recent ones with their verdict (kept | reverted | superseded | cancelled), ' +
      'the journal of the loop (proposed, started, reverted, kept) and the tunable knobs with their hard range and the safe band the cron proposes inside.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Recent experiments and log rows (default 20).' } } },
    run: async (ctx, args) => {
      requireStaff(ctx);
      const limit = Number(args.limit) || 20;
      return {
        autotune: await autotuneEnabled(ctx.env), targets: TARGETS, active: await activeExperiments(ctx.env), recent: await recentExperiments(ctx.env, limit), log: await tuningLog(ctx.env, limit),
        knobs: TUNABLE.map((k) => ({ name: k.name, range: [k.min, k.max], safe_band: [k.safeMin, k.safeMax], step: k.step })),
      };
    },
  },
  {
    name: 'set_autotune',
    description:
      'Switch the cron that proposes and tries new dispatch knobs inside their safe band (RT-1049), only on the owner\'s word. enabled=false stops new proposals (running experiments are still judged and reverted); ' +
      'propose=true asks for one proposal now (only when no experiment is running). With no field, read the state.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { enabled: { type: 'boolean' }, propose: { type: 'boolean' } } },
    run: async (ctx, args) => {
      if (ctx.actor.kind !== 'owner' && ctx.actor.id !== 'agent:imac') throw forbidden('Chỉ chủ dự án (hoặc AI iMac theo lời chủ dự án) đổi autotune.');
      if (typeof args.enabled === 'boolean') await setSetting(ctx.env, SETTING_AUTOTUNE, args.enabled ? 'on' : 'off', new Date().toISOString());
      const proposal = args.propose === true ? await proposeTuning(ctx.env) : undefined;
      return { autotune: await autotuneEnabled(ctx.env), proposal: proposal && ('started' in proposal ? { started: proposal.started.knob, value: proposal.started.new_value } : proposal) };
    },
  },
  {
    name: 'get_dispatch_scorecard',
    description:
      'Weekly self-assessment of the dispatch against nine 5-star criteria (RT-1049): empty sessions < 10%, cost < $1 per first-accepted request, rework < 4%, self-acceptance >= 95%, owner touches <= 10/week, p90 lead time < 8 h, first-time acceptance >= 80%, lost hand-overs < 5%, no overdue experiment. ' +
      'Returns the stored weekly cards (newest first) and `live`, the last complete week measured now.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer', minimum: 1, maximum: 52, description: 'Stored weeks (default 8).' } } },
    run: async (ctx, args) => {
      requireStaff(ctx);
      const week = reportWeek(Date.now());
      return { live: await buildScorecard(ctx.env, week.from, week.to, week.label, Date.now()), weeks: await listScorecards(ctx.env, Number(args.limit) || 8) };
    },
  },
  {
    name: 'runtime_status',
    description:
      'Which runtime runs AI work sessions now (RT-0508): "routine" (Claude Code routine, primary) or "machine" (watcher ' +
      'sessions, the fallback the hub switches to by itself when the routine fails), its health, the last 7 days of session ' +
      'starts and success rate per runtime, the weekly fallback drills and the measured price of machine sessions. Read only.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    run: (ctx) => runtimeStatus(ctx.env),
  },
];
