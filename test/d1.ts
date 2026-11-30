// A D1 look-alike over node:sqlite, so services run their real SQL against the real migration.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { DatabaseSync as Sqlite } from 'node:sqlite';
import type { Actor, Env } from '../src/env';
import type { Ctx } from '../src/services/context';

// Vite 5 does not know the node:sqlite builtin, so load it through require.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: typeof Sqlite };
type DatabaseSync = Sqlite;

class Stmt {
  constructor(private db: DatabaseSync, private sql: string, private params: unknown[] = []) {}
  bind(...params: unknown[]) { return new Stmt(this.db, this.sql, params); }
  exec() {
    const stmt = this.db.prepare(this.sql);
    const reads = /^\s*(SELECT|WITH)/i.test(this.sql) || /\bRETURNING\b/i.test(this.sql);
    if (reads) {
      const results = stmt.all(...(this.params as never[]));
      return { success: true, results, meta: { changes: 0, last_row_id: 0 } };
    }
    const info = stmt.run(...(this.params as never[]));
    return { success: true, results: [], meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }
  async run() { return this.exec(); }
  async all() { return this.exec(); }
  async first(column?: string) {
    const row = (this.exec().results[0] ?? null) as Record<string, unknown> | null;
    return row && column ? row[column] : row;
  }
}

export function fakeD1() {
  const db = new DatabaseSync(':memory:');
  for (const file of ['0001_init.sql', '0003_sessions.sql', '0004_progress_mail.sql', '0006_self_check.sql', '0007_waiting_until.sql', '0008_audit_settings.sql', '0009_answer_options_handoff.sql', '0010_triage.sql', '0011_intake.sql', '0012_ai_usage_design_kind.sql', '0013_discord_read_cursor.sql', '0014_discord_thread_state.sql', '0015_invoices.sql', '0016_waiting_scheduled.sql', '0018_orgs.sql', '0019_project_knowledge.sql', '0020_merge_compliance.sql', '0021_investigations.sql', '0022_machines.sql', '0023_discord_forum.sql', '0024_discord_links.sql', '0025_intake_clarify.sql', '0026_infra_apps.sql', '0027_ops_vault.sql', '0028_auto_approve.sql', '0029_ai_loop.sql', '0031_triage_content_hash.sql', '0032_waiting_hub.sql', '0033_inspect_reads_and_test_report.sql', '0034_sync_devices.sql', '0035_project_library.sql', '0036_role_screenshots.sql', '0037_ai_decisions.sql', '0038_project_kind.sql', '0039_cloud_lane.sql', '0040_project_github.sql', '0041_project_github_fix.sql', '0042_alert_hooks.sql', '0043_oidc_trust_links.sql', '0044_request_tenant.sql', '0045_project_discord_channel.sql', '0046_capture_pages.sql', '0047_cloud_kit_log.sql', '0048_library_capture.sql', '0049_customers.sql', '0050_ai_usage_customer.sql', '0051_capability_needs.sql', '0052_task_unblocks.sql', '0053_work_scopes.sql', '0054_ai_usage_health.sql', '0055_dispatch_batches.sql', '0056_idempotency.sql', '0057_slo.sql', '0058_privacy_requests.sql', '0059_saved_views.sql', '0060_push_subscriptions.sql', '0061_chat_intake.sql', '0062_claimed_at.sql', '0063_cost_rollup.sql', '0065_claim_renewed_at.sql', '0068_cloud_costs.sql', '0069_accept_check_reuse.sql', '0070_requires_imac.sql', '0071_cloud_effort.sql', '0072_kit_keys.sql', '0066_ai_session_usage.sql', '0074_lessons.sql', '0076_evidence_bundles.sql', '0077_session_runtime.sql', '0078_cloud_stepups.sql', '0079_roadmap.sql', '0080_evidence_items.sql', '0081_unblocker.sql', '0082_partner_agents.sql', '0083_owner_hold.sql', '0085_accept_file_reads.sql', '0086_claude_accounts.sql', '0087_ops_proxy_calls.sql', '0088_ai_assist.sql', '0089_cloud_ai_usage.sql', '0092_trend_scan.sql', '0093_request_value.sql', '0094_goals.sql', '0095_claude_account_3.sql', '0096_claude_account_4.sql', '0097_work_routes.sql', '0098_cloud_kit_vault.sql', '0099_account_mode_log.sql', '0100_vault_secret_ids.sql', '0101_ai_usage_key_slot.sql', '0103_project_toolchain.sql', '0104_signal_mutes.sql', '0105_alert_incident_close.sql', '0106_claim_account.sql', '0107_decision_asks.sql', '0108_owner_alerts.sql', '0109_batch_abandon.sql', '0110_batch_items_close.sql', '0111_log_sweep_apps.sql', '0112_imac_pref.sql', '0113_verifiers.sql', '0114_project_risk.sql', '0119_ops_runs_ptc.sql', '0120_dispatch_outcomes.sql', '0121_kit_key_meta.sql', '0122_bandit_router.sql', '0123_acceptance_checks.sql', '0124_ui_checks.sql', '0123_tuning_experiments.sql', '0125_post_release.sql', '0126_kit_key_registry.sql', '0127_dispatch_skips.sql', '0128_session_failures.sql', '0129_project_maps.sql', '0130_account_canaries.sql', '0131_project_slo.sql', '0132_runbooks.sql', '0135_shared_kits.sql', '0136_session_logs.sql', '0137_project_demos.sql', '0138_scorecard_kind.sql', '0139_auto_evidence.sql', '0140_ai_usage_fallback_reason.sql', '0141_acceptance_waivers.sql', '0142_ai_usage_slot0_label.sql', '0143_hub_easy.sql', '0144_hub_code_jobs.sql', '0145_model_router.sql', '0146_diff_notes.sql', '0147_hub_code_plans.sql', '0148_hub_ship_jobs.sql', '0149_lane_fit.sql', '0150_inspect_read_outcome.sql', '0151_lane_capability.sql', '0152_chat_session_requests.sql', '0153_request_search_fts.sql', '0154_request_embeddings.sql', '0155_hub_code_drive.sql', '0156_doc_read.sql', '0157_ai_batches.sql']) db.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  // Most tests do not care about measurement silence (owner 2026-11-22): off here, on in test/measureGate.test.ts.
  db.exec("INSERT INTO settings (key, value, updated_at) VALUES ('measure_gate', 'off', '2026-01-01T00:00:00Z'), ('deliver_proof_gate', 'off', '2026-01-01T00:00:00Z'), " +
    // RT-1418/1419/1420 acceptance gates: off here, on in test/acceptanceGates.test.ts.
    "('accept_ai_gate', 'off', '2026-01-01T00:00:00Z'), ('partner_check_gate', 'off', '2026-01-01T00:00:00Z'), ('reopen_answer_gate', 'off', '2026-01-01T00:00:00Z')");
  return {
    raw: db,
    prepare: (sql: string) => new Stmt(db, sql),
    async batch(stmts: Stmt[]) {
      db.exec('BEGIN');
      try {
        const out = stmts.map((s) => s.exec());
        db.exec('COMMIT');
        return out;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

function fakeR2() {
  const store = new Map<string, { bytes: ArrayBuffer; type: string }>();
  return {
    store,
    async put(key: string, value: ArrayBuffer | ReadableStream, options?: { httpMetadata?: { contentType?: string } }) {
      const bytes = value instanceof ArrayBuffer ? value : await new Response(value).arrayBuffer();
      store.set(key, { bytes, type: options?.httpMetadata?.contentType ?? '' });
    },
    async get(key: string) {
      const hit = store.get(key);
      return hit ? { body: new Response(hit.bytes).body, arrayBuffer: async () => hit.bytes, size: hit.bytes.byteLength } : null;
    },
    async delete(key: string) { store.delete(key); },
  };
}

export function testEnv(overrides: Partial<Env> = {}): Env {
  const env = {
    DB: fakeD1(), FILES: fakeR2(), ENVIRONMENT: 'test', PUBLIC_URL: 'https://rt.test',
    ACCESS_TEAM_DOMAIN: 'team.example', ACCESS_AUD: 'aud', OWNER_EMAILS: 'owner@example.com',
    RT_MCP_TOKEN: 'mcp-token', RT_INGEST_TOKEN: 'ingest-token', AUDIT_ONE_IN: '0',
    // The deployment these fixtures model (RT-1541: src names none): the billed organisation, the routine lanes, and the
    // domain of the test accounts migrations 0036 and 0048 seed.
    BILLED_ORG: 'acme', ROUTINE_ORGS: 'acme', ROUTINE_ORGS_2: 'sr', TEST_EMAIL_DOMAIN: 'test.rt.hubsite.example',
    ...overrides,
  } as unknown as Env;
  (env.DB as unknown as { raw: DatabaseSync }).raw.exec(
    `INSERT INTO projects (id, name, org, description, repo_path, cost_project_id, active, sort, created_at)
     VALUES ('pad-order', 'Acme PDA Order', 'acme', '', '~/Projects/acme-pad-order', 'pad-order', 1, 1, '2026-11-01T00:00:00.000Z'),
            ('site-backup', 'sitebackup', 'sr', '', '~/Projects/site-backup', NULL, 1, 100, '2026-11-01T00:00:00.000Z')`,
  );
  return env;
}

export const OWNER: Actor = { kind: 'owner', id: 'owner@example.com', name: 'Chủ dự án', source: 'web' };
export const PARTNER: Actor = { kind: 'partner', id: 'an@acme.example', name: 'An (Acme)', source: 'web', org: 'acme' };
export const OTHER_PARTNER: Actor = { kind: 'partner', id: 'binh@acme.example', name: 'Bình (Acme)', source: 'web', org: 'acme' };
export const VIEWER: Actor = { kind: 'viewer', id: 'xem@acme.example', name: 'Xem', source: 'web', org: 'acme' };
export const AGENT: Actor = { kind: 'agent', id: 'agent:imac', name: 'AI (iMac)', source: 'mcp' };

export const ctxOf = (env: Env, actor: Actor): Ctx => ({ env, actor, defer: (work) => { void work.catch(() => undefined); } });

export const FEATURE = {
  project_id: 'pad-order', type: 'feature', priority: 'high',
  title: 'In phiếu chế biến riêng cho từng món',
  description: 'Sau khi in phiếu tổng, bếp cần thêm một phiếu nhỏ cho từng món để dán lên đĩa.',
  business_reason: 'Bếp chia nhiều trạm, phiếu tổng không đủ cho từng trạm.',
  expected_behavior: 'Mỗi món trong order in ra một phiếu riêng sau phiếu tổng.',
  acceptance_criteria: 'Order 3 món in ra 1 phiếu tổng và 3 phiếu món.\nCó công tắc bật tắt theo máy in.',
};

/** Verification lines covering FEATURE's two acceptance criteria (RT-0862: a self-check must cover every criterion). */
export const COVERS = '\n1. Order 3 món in ra 1 phiếu tổng và 3 phiếu món: đạt.\n2. Công tắc bật tắt theo máy in: đạt.';

/** RT-0749: a request the owner files is born approved, a partner's is not: approve only what still waits. */
export async function approveIfPending(ctx: Ctx, id: number): Promise<void> {
  const { act } = await import('../src/services/workflow');
  const row = await ctx.env.DB.prepare('SELECT status FROM requests WHERE id = ?').bind(id).first<{ status: string }>();
  if (row?.status === 'submitted') await act(ctx, id, 'approve');
}
