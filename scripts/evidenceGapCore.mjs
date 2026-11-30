// Pure parts of the acceptance evidence-gap audit (RT-1442). scripts/evidence-gap.mjs fetches the requests; this module
// decides which requests count, why each unmet acceptance row lacks evidence, and prints the result. No I/O here.
// docs/ACCEPTANCE-CAPABILITIES.md maps every class below to the self-serve capability that removes the blocker.

/** Blocker classes, in the order a row is tested (first match is the primary class). */
export const CLASSES = Object.freeze({
  dependent_rt: {
    title: 'A dependent RT must run again',
    capability: 'Re-run the dependent request with the same read tool and attach the result (the audit prints the RT codes to re-run).',
  },
  owner_legal: {
    title: 'Owner or legal filing',
    capability: 'Not self-serve: file the exact owner question with options on the request (set_waiting owner); the AI only prepares the dossier.',
  },
  rollout_pending: {
    title: 'Rollout has not reached the site yet',
    capability: 'Poll the read channel until the new agent/proc version reports (agent_install_state, heartbeat, runtime_status), then re-check; schedule the resume instead of waiting.',
  },
  real_site: {
    title: 'Only a real site can show it',
    capability: 'Reproduce on the SR demo with the nearest synthetic fixture and say what the real site must still confirm; ask the partner with one-tap options.',
  },
  sample_data: {
    title: 'No sample record on the demo',
    capability: 'Seed idempotent synthetic fixtures (booking, folio, bill, extra bed, signed bill) on the SR demo tenant, run the check on them, reset afterwards.',
  },
  ui_screens: {
    title: 'UI never exercised',
    capability: 'Scripted Playwright journey on the SR demo that saves screenshots, a trace and a pass/fail summary, uploaded to the request as evidence.',
  },
  reread_live: {
    title: 'Live read must be repeated',
    capability: 'Re-run the read tool (coverage matrix, booking_evidence, order_residue, sync_commands) on the running system and attach the output.',
  },
  test_log: {
    title: 'Test, PR or gate log missing',
    capability: 'Attach the test run, PR and gate output automatically at deliver (RT-1440 auto evidence) instead of describing it.',
  },
  partner_confirm: {
    title: 'Partner statement needed',
    capability: 'Ask the partner one yes/no question with set_waiting options; record the answer as the evidence.',
  },
  unclassified: {
    title: 'Not classified',
    capability: 'Read the row by hand, then add a rule to scripts/evidenceGapCore.mjs so the next one is classified.',
  },
});

const has = (text, re) => re.test(text);
const OTHER_RT = /RT-\d{3,5}/g;
const RERUN_WORDS = /xử lý tiếp|tiếp tục|chạy lại|đã chạy lại|rerun|re-run|resume|unblock|không còn bị chặn/i;
const OWNER_LEGAL = /DPA|hồ sơ đánh giá|cơ quan|App Store|Play Console|Nghị định|biên nhận|thư uỷ quyền|văn bản pháp lý/i;
const ROLLOUT = /(sau khi|khi) .{0,40}(agent|triển khai|deploy|cập nhật|nâng cấp)|agent .{0,30}(cập nhật|nâng cấp|báo bản|heartbeat)|heartbeat|release-agent|đã triển khai|(lên|triển khai) production|proc .{0,20}(cài|mới)|agentVersion|đăng ký trên Hub|Authenticode/i;
const SAMPLE = /dữ liệu (thật|thử|mẫu)|giường phụ|một folio|đặt phòng (có|thử)|không có đặt phòng|reaches_flows|trên một tenant|tenant có|booker/i;
const UI = /ảnh|video|screenshot|giao diện|màn hình|chụp|PDF/i;
const REREAD = /đọc lại|hệ thống đang chạy|chạy lại|ma trận|tenant_data|booking_evidence|pms_audit|order_residue|sync_commands|GET \/api|không còn (lệnh|cảnh báo|báo)|ACKED|công cụ/i;
const TEST_LOG = /đoạn mã|mã PR|cấu hình trong PR|test|kiểm thử|nhật ký chạy|gate|PR #|commit|diff|curl|báo cáo/i;
const REAL_SITE = /thật|cửa hàng|khách sạn|tại [A-Z]|iPad|máy in|POS/;
const CONFIRM = /xác nhận|confirm/i;

/** Codes of other requests this row waits on: a code that appears next to a "run it again / continue" phrase. */
function dependencies(text, own) {
  if (!has(text, RERUN_WORDS)) return [];
  return [...new Set(text.match(OTHER_RT) ?? [])].filter((code) => code !== own);
}

/**
 * One unmet row of an accept_review: { primary, all, depends_on }. `all` lists every class whose rule matched, so a row
 * that needs both a rollout and a screenshot shows both; `primary` is the first in CLASSES order.
 */
export function classifyRow(row, ownCode = '') {
  const text = `${row.criterion ?? ''} \n ${row.needed ?? ''}`;
  const depends_on = dependencies(text, ownCode);
  const provider = row.provider ?? 'team';
  const hits = [];
  if (depends_on.length) hits.push('dependent_rt');
  // An owner-provided row that asks for a screenshot, sample or read-back is a demo task, not a filing.
  const demoTask = has(text, UI) || has(text, SAMPLE) || has(text, REREAD) || has(text, TEST_LOG);
  if (has(text, OWNER_LEGAL) || (provider === 'owner' && !demoTask)) hits.push('owner_legal');
  if (has(text, ROLLOUT)) hits.push('rollout_pending');
  if (row.status === 'external') hits.push('real_site');
  if (has(text, SAMPLE)) hits.push('sample_data');
  if (provider !== 'team' && has(text, REAL_SITE)) hits.push('real_site');
  if (has(text, UI)) hits.push('ui_screens');
  if (has(text, REREAD)) hits.push('reread_live');
  if (has(text, TEST_LOG)) hits.push('test_log');
  if (provider !== 'team' && has(text, CONFIRM)) hits.push('partner_confirm');
  const all = hits.length ? [...new Set(hits)] : ['unclassified'];
  return { primary: all[0], all, depends_on };
}

/** Requests worth auditing: every delivered one, and in-progress ones that carry a partner check. */
export function selectCandidates(list) {
  return list.filter((r) => r.status === 'delivered' || (r.status === 'in_progress' && r.partner_check_needed));
}

/**
 * Group the unmet rows of request details (get_request output) by primary class.
 * A delivered request without a review is one pseudo-row built from its verification text.
 */
export function collectGaps(details) {
  const by_class = {};
  const seen = new Set();
  const add = (d, row, state) => {
    const c = classifyRow(row, d.code);
    (by_class[c.primary] ??= []).push({
      code: d.code, project: d.project_id, status: d.status, row_status: state, provider: row.provider ?? 'team',
      criterion: String(row.criterion ?? '').slice(0, 120), classes: c.all, depends_on: c.depends_on,
    });
    seen.add(d.code);
  };
  for (const d of details) {
    const review = d.accept_review;
    if (review?.rows?.length) {
      for (const row of review.rows) if (row.status !== 'met' && row.override?.decision !== 'met' && row.override?.decision !== 'dismissed') add(d, row, row.status);
    } else if (d.status === 'delivered' && d.partner_check && !review) {
      add(d, { status: 'needs_evidence', provider: 'team', criterion: 'no AI review yet', needed: String(d.verification ?? '') }, 'no_review');
    }
  }
  return { requests: seen.size, by_class };
}

/** Plain-text report: one block per class, biggest first. */
export function renderReport(gaps) {
  const ids = Object.keys(gaps.by_class).sort((a, b) => gaps.by_class[b].length - gaps.by_class[a].length);
  const lines = [`Evidence gaps: ${gaps.requests} request(s) with unmet acceptance rows`];
  for (const id of ids) {
    const items = gaps.by_class[id];
    const codes = [...new Set(items.map((i) => i.code))];
    lines.push('', `[${id}] ${CLASSES[id].title}: ${items.length} row(s) in ${codes.length} request(s)`, `  requests: ${codes.join(', ')}`);
    const deps = [...new Set(items.flatMap((i) => i.depends_on))];
    if (deps.length) lines.push(`  re-run first: ${deps.join(', ')}`);
    lines.push(`  capability: ${CLASSES[id].capability}`);
  }
  return lines.join('\n');
}
