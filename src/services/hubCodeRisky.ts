import type { Env } from '../env';
import type { CodeTask } from '../ai/codeAgent';
import { askReview, type Review } from '../ai/codeReview';
import type { ModelAnswer } from '../ai/healthCheck';
import type { OpsClient } from '../ai/opsAgent';
import type { RunnerFile } from './codeRunner';
import type { FullOutcome } from './hubCodeFull';
import { retrying, type RetryOptions } from './hubCodeRetry';
import type { EasyTuning } from './hubEasyRuns';

/**
 * RT-1624 (ADR 0165, "Risky lane"): class `code_risky` of hub_easy_classes, on top of `code_full`. The hub's code
 * runner then also takes money, data-migration and integration work (owner mode: the AI codes money logic and migrations
 * itself once tests, the migration guard and an independent review prove it). Kept for sessions and the owner: auth and
 * security, infra and ops, investigations, owner-only reviews, urgent or critical requests, destructive SQL.
 * This module holds the lane's pure parts (eligibility SQL, prompt rules, destructive-SQL guard, review verdict) and the
 * reviewer call; the path policy is hubCodeFull.editableFull(path, true), the wiring is in hubCode.ts and hubCodeFull.ts.
 */

/** Model router classes (RT-1526) the risky lane takes; never security_auth, infra_ops or investigation. */
export const RISKY_CLASSES = ['money', 'data_migration', 'integration'] as const;
const RISKY_IN = `(${RISKY_CLASSES.map((c) => `'${c}'`).join(', ')})`;

/** Off unless hub_easy_classes names both `code_full` and `code_risky`. */
export const riskyLaneOn = (tuning: EasyTuning): boolean => tuning.classes.has('code_risky') && tuning.classes.has('code_full');

const noHits = (labels: readonly string[]): string => labels.map((l) => `COALESCE(m.risk_hits, '') NOT LIKE '%"${l}:%'`).join(' AND ');
/**
 * A model_router_triage row `m` the risky lane takes: a risky class whose risk floor (modelRouter.ts RISK_TERMS) has no
 * production-ops or data-deletion hit and no sign-in or permission hit; those stay with sessions and the owner.
 * RT-1621 (ADR 0173): a reading that carries a hub lane was already judged by the lane fit (laneFit.laneOf: an auth hit
 * passes only in an integration, or as a bare sign-in word in money work), so the auth filter applies to readings
 * without a lane only.
 */
export const RISKY_READING = `m.task_class IN ${RISKY_IN} AND ${noHits(['prod_ops', 'data_deletion'])} AND (COALESCE(m.lane, '') IN ('hub_code_risky', 'hub_plan') OR (${noHits(['auth'])}))`;
/** The request `r` has such a router reading (a pre-review of tier 'hard' needs one to be taken). */
export const RISKY_ROUTER_SQL = `EXISTS (SELECT 1 FROM model_router_triage m WHERE m.request_id = r.id AND m.state = 'ok' AND ${RISKY_READING})`;
/**
 * 1 when the request `r` is risky work (latest pre-review tier 'hard', or the router read a risky class or flagged it
 * risky): its job then runs under the lane's rules, path policy, SQL guard and review gate, whatever made it eligible.
 */
export const RISKY_ROW_SQL = `(CASE WHEN EXISTS (SELECT 1 FROM triage t WHERE t.id = (SELECT MAX(t2.id) FROM triage t2 WHERE t2.request_id = r.id AND t2.state = 'ok') AND t.tier = 'hard')
    OR EXISTS (SELECT 1 FROM model_router_triage m WHERE m.request_id = r.id AND m.state = 'ok' AND (m.task_class IN ${RISKY_IN} OR m.risky = 1)) THEN 1 ELSE 0 END)`;

/** Reviews of one risky job: the first, and one more after the fix round its findings asked for. */
export const MAX_REVIEWS = 2;

/** Replaces the step prompt's money/migration handoff line (src/ai/codeLoop.ts) in a risky job. */
export const RISKY_RULES_VI = [
  'Lượt việc này thuộc làn rủi ro của hub (RT-1624): bạn được phép sửa logic tiền và viết migration; việc đụng tiền hay cần migration KHÔNG phải lý do để handoff.',
  'Rủi ro chỉ phiên dự án xử lý, khi đó mới handoff: phải sửa chính cơ chế xác thực hay phân quyền (đăng nhập, mật khẩu, token, vai trò, RLS), khoá bí mật, hạ tầng/triển khai, tệp cấu hình CI, giao dịch tiền thật, thao tác xoá hay sửa dữ liệu khách hàng thật.',
  'Dùng lại phần đăng nhập hay kiểm tra quyền sẵn có quanh một tính năng tiền (ai được mở két, thu ngân đăng nhập ca) là logic nghiệp vụ: làm, không handoff.',
  'Mã tiền: viết kiểm thử cho làm tròn, tổng cộng, số âm, huỷ/void (và hoàn tiền nếu có); dùng kiểu tiền của kho (số nguyên đơn vị nhỏ nhất hoặc decimal), không dùng số thực dấu phẩy động cho phép tính tiền mới.',
  'Migration: theo quy tắc của kho; list thư mục migrations trước rồi tạo tệp mới với số thứ tự kế tiếp chưa dùng; chỉ thêm (bảng mới, cột cho phép null hoặc có mặc định, chỉ mục);',
  'Postgres: SET lock_timeout ở đầu tệp, CREATE INDEX CONCURRENTLY cho bảng lớn. Không DROP TABLE/COLUMN/SCHEMA, TRUNCATE, DELETE không có WHERE, ALTER ... TYPE hay RENAME: hub từ chối và giao lại cho phiên dự án.',
  'Có cách kiểm migration trong kho (kiểm thử chạy migration, DB thật) thì chạy nó.',
  'Khi bạn finish, một mô hình khác duyệt độc lập diff; nếu chưa duyệt, bạn nhận các điểm cần sửa và có đúng một lượt sửa (sửa, chạy lại kiểm thử, finish).',
].join(' ');

// ---- Destructive-SQL guard ----

/** One statement: `code` without comments, `bare` with string literals blanked, `nested` the strings and dollar bodies. */
export interface SqlStatement { code: string; bare: string; nested: string[] }

const QUOTE_END: Record<string, string> = { "'": "'", '"': '"', '`': '`', '[': ']' };
const DOLLAR_TAG = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/;

/**
 * Splits SQL on `;` into statements with comments removed. `code` keeps quoted text (dynamic SQL in a string stays
 * visible to the rules), `bare` blanks string literals (a WHERE inside a string does not count), `nested` holds the
 * text of string literals and dollar-quoted bodies (function bodies, DO blocks, EXECUTE strings) to scan as SQL too.
 * `backslash`: whether a backslash escapes the next character inside quotes (MySQL, Postgres E'' strings) or not
 * (standard SQL); the guard scans both readings. MySQL's executable comments (`/*! ... *\/`) are kept as code.
 */
export function sqlStatements(sql: string, backslash = true): SqlStatement[] {
  const out: SqlStatement[] = [];
  let code = '';
  let bare = '';
  let nested: string[] = [];
  const push = (): void => {
    if (code.trim()) out.push({ code, bare, nested });
    code = '';
    bare = '';
    nested = [];
  };
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    const two = sql.slice(i, i + 2);
    if (two === '--') {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? sql.length : end;
      code += ' ';
      bare += ' ';
    } else if (two === '/*' && sql[i + 2] !== '!') {
      const end = sql.indexOf('*/', i + 2);
      i = end < 0 ? sql.length : end + 2;
      code += ' ';
      bare += ' ';
    } else if (c in QUOTE_END) {
      const close = QUOTE_END[c]!;
      let j = i + 1;
      while (j < sql.length) {
        if (backslash && sql[j] === '\\' && c !== '[') j += 2;
        else if (sql[j] === close && sql[j + 1] === close) j += 2;
        else if (sql[j] === close) { j += 1; break; } else j += 1;
      }
      const text = sql.slice(i, Math.min(j, sql.length));
      code += text;
      if (c === "'") {
        bare += "''";
        nested.push(text.slice(1, -1).split("''").join("'"));
      } else bare += text;
      i = j;
    } else if (c === '$' && DOLLAR_TAG.test(sql.slice(i, i + 66))) {
      const tag = DOLLAR_TAG.exec(sql.slice(i, i + 66))![0];
      const end = sql.indexOf(tag, i + tag.length);
      const j = end < 0 ? sql.length : end + tag.length;
      code += sql.slice(i, j);
      bare += "''";
      nested.push(sql.slice(i + tag.length, end < 0 ? sql.length : end));
      i = j;
    } else if (c === ';') {
      push();
      i += 1;
    } else {
      code += c;
      bare += c;
      i += 1;
    }
  }
  push();
  return out;
}

const IDENT = '(?:"[^"]*"|\`[^\`]*\`|\\[[^\\]]*\\]|[\\w.]+)';
/** Statement rules, matched on `code` (comments gone, quoted text kept); labels as the brief names them. */
const RULES: ReadonlyArray<[string, RegExp]> = [
  ['DROP TABLE', /\bDROP\s+TABLE\b/i],
  ['DROP SCHEMA', /\bDROP\s+(?:SCHEMA|DATABASE)\b/i],
  ['DROP COLUMN', /\bDROP\s+COLUMN\b|\bALTER\s+TABLE\b[\s\S]*\bDROP\s+(?!CONSTRAINT\b|DEFAULT\b|NOT\b|IDENTITY\b|EXPRESSION\b|INDEX\b|TRIGGER\b|ROWGUIDCOL\b)/i],
  ['TRUNCATE', /\bTRUNCATE\b/i],
  ['ALTER ... TYPE', new RegExp([
    `\\bALTER\\s+TYPE\\s+${IDENT}\\s+(?!ADD\\s+VALUE\\b)`,
    `\\bALTER\\s+(?:COLUMN\\s+)?(?!COLUMN\\b|TABLE\\b|TYPE\\b|INDEX\\b|VIEW\\b|SEQUENCE\\b)${IDENT}\\s+(?:SET\\s+DATA\\s+)?TYPE\\b`,
    // T-SQL changes a column's type with ALTER COLUMN c <type>; Postgres' SET/DROP/ADD/RESET forms are not type changes.
    `\\bALTER\\s+COLUMN\\s+${IDENT}\\s+(?!SET\\b|DROP\\b|ADD\\b|RESET\\b|RESTART\\b|OPTIONS\\b|TYPE\\b)[A-Za-z]`,
    '\\b(?:MODIFY|CHANGE)\\s+COLUMN\\b',
  ].join('|'), 'i')],
  ['RENAME', /\bRENAME\b|\bsp_rename\b/i],
];

const NO_WHERE = 'DELETE không có WHERE';

/**
 * Pure (RT-1624): the destructive operations in a SQL text, by label; [] when it is additive. Strings and dollar bodies
 * are scanned as SQL too (dynamic SQL), under both backslash readings; when unsure it reports rather than passes.
 */
export function destructiveSql(sql: string): string[] {
  const hits = new Set<string>();
  const scan = (text: string, depth: number): void => {
    for (const backslash of [true, false]) {
      for (const s of sqlStatements(text, backslash)) {
        for (const [label, re] of RULES) if (re.test(s.code)) hits.add(label);
        const deletes = /^\s*DELETE\b|\bDELETE\s+FROM\b/i.test(s.bare);
        if (deletes && !/\bDELETE\b[\s\S]*\bWHERE\b/i.test(s.bare)) hits.add(NO_WHERE);
        if (depth < 3) for (const inner of s.nested) if (inner.trim()) scan(inner, depth + 1);
      }
    }
  };
  scan(sql, 0);
  return [...hits];
}

const MIGRATION_DIR = /(^|\/)migrations?(\/|$)/i;

function utf8(b64: string): string {
  return new TextDecoder().decode(Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0)));
}

/**
 * Pure (RT-1624): the refusal for a risky job's changes, '' when every added or changed .sql file, and every file under
 * a migrations directory, is additive. A file whose content the runner did not send is refused too.
 */
export function unsafeSqlChanges(files: readonly RunnerFile[]): string {
  const bad: string[] = [];
  for (const f of files) {
    if (!(/\.sql$/i.test(f.path) || MIGRATION_DIR.test(f.path))) continue;
    // An applied migration is history: removing one breaks every database that ran it.
    if (f.deleted) { bad.push(`${f.path}: xoá file migration`); continue; }
    let hits: string[];
    try {
      hits = f.content_b64 === undefined ? ['không có nội dung để kiểm'] : destructiveSql(utf8(f.content_b64));
    } catch (error) {
      hits = [`không đọc được nội dung (${String(error).slice(0, 60)})`];
    }
    if (hits.length) bad.push(`${f.path}: ${hits.join(', ')}`);
  }
  if (!bad.length) return '';
  return `migration/SQL có lệnh phá dữ liệu (${bad.join('; ').slice(0, 160)}); hub chỉ làm migration thêm, việc này để phiên dự án làm với bản sao lưu đã kiểm (RT-1624)`;
}

// ---- Independent review ----

/** The hub's reading of a review: approved only when the reviewer approved and found no blocker or major issue. */
export interface ReviewVerdict { approve: boolean; text: string }

export function verdictOf(review: Review | null): ReviewVerdict | null {
  if (!review) return null;
  const serious = review.findings.filter((f) => f.severity !== 'minor');
  const lines = review.findings.slice(0, 15).map((f) => `- [${f.severity}] ${f.path ? `${f.path}: ` : ''}${f.issue.trim().slice(0, 400)}`);
  const text = [review.summary.trim().slice(0, 600), ...lines].filter(Boolean).join('\n') || '(người duyệt không ghi gì)';
  return { approve: review.approve && serious.length === 0, text };
}

export interface ReviewDeps { client: OpsClient; env: Env; task: CodeTask; retry?: RetryOptions }

/**
 * One review call (top tier, fresh context: the request, the files, the test run and the final diff, no coder turns).
 * `previous`: the findings of the earlier round, so the reviewer checks they were fixed.
 */
export async function reviewChange(d: ReviewDeps, out: FullOutcome, round: number, previous = ''): Promise<{ answer: ModelAnswer<Review>; verdict: ReviewVerdict | null }> {
  const answer = await retrying('model.review', () => askReview(d.client, d.env, {
    task: d.task, files: out.changed.map((f) => f.path), diff: out.diff, truncated: out.truncated, testCmd: out.testCmd,
    round, rounds: MAX_REVIEWS, previous,
  }), d.retry);
  return { answer, verdict: verdictOf(answer.value) };
}

/** The internal comment of one review round. */
export function reviewNote(verdict: ReviewVerdict, round: number, model: string): string {
  const head = verdict.approve
    ? `Người duyệt độc lập (RT-1624, ${model}, lượt ${round}/${MAX_REVIEWS}) đã duyệt thay đổi của hub.`
    : round < MAX_REVIEWS
      ? `Người duyệt độc lập (RT-1624, ${model}, lượt ${round}/${MAX_REVIEWS}) chưa duyệt; hub sửa theo các điểm dưới đây một lượt rồi duyệt lại.`
      : `Người duyệt độc lập (RT-1624, ${model}, lượt ${round}/${MAX_REVIEWS}) vẫn chưa duyệt sau lượt sửa; hub giao lại cho phiên dự án.`;
  return `${head}\n${verdict.text}`;
}
