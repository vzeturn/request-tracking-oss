import { COUNTED_KINDS, isEmergency, isInfraItem, RATE_DEFAULTS, requestCode, type WaiveReason, type WorkLogDto } from '../shared';

export interface StatementLineIn {
  item: string; basis?: string; amount_vnd: number; charged?: boolean; project?: string; usd?: number;
  /** Set by buildCostModel on a line it does not bill: the rule that waives it (RT-1596). */
  waive_reason?: WaiveReason;
}
export interface StatementIn {
  usd_vnd?: number; closed?: boolean; generated_at?: string;
  projects: { id: string; name: string; note?: string; bill_by_request?: boolean; lines: StatementLineIn[] }[];
  cloud?: { source?: string; lines: StatementLineIn[] };
  services?: { lines: StatementLineIn[] };
  assumptions?: StatementAssumptions;
}
/** Rates a month's stored statement carries; the promotion fields are empty when none applies. */
export interface StatementAssumptions {
  owner_hourly_vnd?: number; owner_hourly_standard_vnd?: number;
  owner_hourly_promo_label?: string; owner_hourly_promo_until?: string;
  design_hourly_vnd?: number; ai_plan?: string;
}
export const DEFAULT_HOURLY_VND = 500_000;
export { RATE_DEFAULTS };

/**
 * Hourly labor and design rates for work logged in `month`. `statement` is that month's statement, or the latest one
 * when the month has none yet: its promotion only holds up to `owner_hourly_promo_until`, after which the standard rate
 * applies without anyone editing the calculator. The billed partner gets the statement's rate; other organisations
 * always pay the standard rate.
 */
export function laborRates(
  statement: { month?: string; assumptions?: StatementAssumptions } | null, month: string, billed: boolean,
): { labor: number; design: number } {
  const a = statement?.assumptions ?? {};
  const pos = (n: number | undefined, fallback: number): number => (n && n > 0 ? n : fallback);
  const standard = pos(a.owner_hourly_standard_vnd, RATE_DEFAULTS.standard);
  const effective = pos(a.owner_hourly_vnd, RATE_DEFAULTS.promo);
  const promoUntil = a.owner_hourly_promo_until ?? RATE_DEFAULTS.promoUntil;
  const labor = billed && month <= promoUntil ? effective : standard;
  const design = pos(a.design_hourly_vnd, RATE_DEFAULTS.design);
  return { labor, design };
}
export type CostLog = WorkLogDto & {
  request_title: string | null; project_name: string; request_type?: string | null;
  /** The request's priority and severity: an emergency request's hours carry the urgent surcharge (RT-1595). */
  request_priority?: string | null; request_severity?: string | null;
};
/** Hours logged at one unit price on a request: unit_vnd = base_vnd × factor, factor > 1 only for the urgent surcharge. */
export interface CostUnit { kind: 'labor' | 'design'; hours: number; unit_vnd: number; base_vnd: number; factor: number; amount_vnd: number }

export interface RequestCost {
  request_id: number; code: string; title: string;
  /** Request type (bug, feature, ...), kept so our own regressions (isPdaRegression) can be waived. */
  type?: string;
  ai_vnd: number; labor_vnd: number; labor_hours: number; design_vnd: number; design_hours: number; other_vnd: number;
  /** On a package project billed by request: true when the work is not for the package, so it is charged. */
  billable: boolean;
  /** True when ai_vnd is the request's share of the project's AI line (not measured or logged on it). */
  ai_allocated: boolean;
  /** The rule that waives the request (RT-1596); null when it is billed in full. */
  waive_reason: WaiveReason | null;
  /** What the request adds to its project's value, and the part of it that is billed (value - charged is waived). */
  value_vnd: number;
  charged_vnd: number;
  /** An emergency request (urgent priority, critical/blocker bug): its hours may carry the urgent surcharge. */
  urgent: boolean;
  /** Labor and design hours grouped by unit price, for "hours × unit price" (display only). */
  units: CostUnit[];
  rows: { id: number; kind: string; description: string; hours: number | null; amount_vnd: number; day: string }[];
}
export interface ProjectCost {
  name: string; note: string;
  lines: StatementLineIn[];
  /** Labor and design logged per request: part of the project's cost, listed under it. */
  logged_vnd: number;
  /** What the project is billed this month. */
  charged_vnd: number;
  /** The value of what a project on the development package used; shown struck through, billed as 0. */
  waived_vnd: number;
  on_package: boolean;
  /** Package project whose non-package requests are billed one by one. */
  by_request: boolean;
  /** A rule that waives the whole project's work (SR internal project, development package); null otherwise. */
  waive_reason: WaiveReason | null;
  requests: RequestCost[];
}
export interface CostModel {
  projects: ProjectCost[];
  cloud: { source: string; lines: StatementLineIn[]; charged_vnd: number; waived_vnd: number };
  services: { lines: StatementLineIn[]; charged_vnd: number };
  total_vnd: number;
  /** Value of everything before the package discount, and the discount itself (total_vnd = gross_vnd - waived_vnd). */
  gross_vnd: number;
  waived_vnd: number;
}

/**
 * Makes every request completed in the month carry an AI figure (display only, never added): its own logged or measured
 * AI, else an equal share of what is left of the project's AI line, so the requests add up to the line.
 */
function allocateAi(project: ProjectCost, done: DoneRequest[], measured: Record<string, number>): void {
  for (const d of done) {
    if (project.requests.some((r) => r.request_id === d.request_id)) continue;
    project.requests.push({
      request_id: d.request_id, code: requestCode(d.request_id), title: d.title, ai_vnd: 0, labor_vnd: 0, labor_hours: 0,
      design_vnd: 0, design_hours: 0, other_vnd: 0, billable: project.by_request && !isFreeWork(d.title, project.name, d.type), ai_allocated: false,
      waive_reason: project.by_request ? freeReason(d.title, project.name, d.type) : project.waive_reason ?? ownReason(d.title, project.name, d.type),
      value_vnd: 0, charged_vnd: 0, urgent: false, units: [], rows: [],
    });
  }
  for (const request of project.requests) request.ai_vnd = Math.max(request.ai_vnd, measured[request.code] ?? 0);
  const line = project.lines.find((l) => l.item.startsWith('Chi phí trí tuệ nhân tạo'));
  if (!line) return;
  const own = project.requests.reduce((t, r) => t + r.ai_vnd, 0);
  const bare = project.requests.filter((r) => r.ai_vnd === 0);
  if (bare.length === 0 || line.amount_vnd <= own) return;
  const share = Math.floor((line.amount_vnd - own) / bare.length);
  for (const request of bare) { request.ai_vnd = share; request.ai_allocated = share > 0; }
}

/** Work for the package (the Spa product) is free; anything else on such a project is billed per request. */
const SPA_WORK = /spa|bông|hội viên/i;
/**
 * Upgrading the DevLibrary agent (dl-agent) is our responsibility when we change the solution (owner 2026-11-28): such a
 * request is never billed to a partner, on any project. Matched on the request title.
 */
const AGENT_WORK = /dl-agent|devlibrary|\bagent\b/i;
/** Project-side work that merely mentions the agent: domain hook-up and sync throughput hardening stay billed. */
const PROJECT_SIDE = /tên miền|custom hostname|throughput|congestion/i;
/** The hub's own tools for its AI assistant (access grants, read-only ops tools): not a partner feature, never billed (owner 2026-11-28). */
const HUB_INTERNAL = /^(cấp cho trợ lý ai|công cụ ops|thêm công cụ ops|nâng cấp năng lực)|ops tool/i;
/**
 * Administration and platform upkeep for the owner (admin console, access/RBAC, monitoring, error tracking, backup, audit) is background cost of running
 * the system, not a feature for the partner's customers: never billed (owner 2026-11-28).
 */
const ADMIN_WORK = /quản trị|\badmin\b|console|phân quyền|\brbac\b|giám sát|monitor|sentry|observab|sao lưu|\bbackup\b|kiểm toán|\baudit\b/i;
const agentReason = (title: string): WaiveReason | null =>
  HUB_INTERNAL.test(title) || ADMIN_WORK.test(title) ? 'admin_internal' : AGENT_WORK.test(title) && !PROJECT_SIDE.test(title) ? 'agent_upgrade' : null;
export const isAgentWork = (title: string): boolean => agentReason(title) !== null;
/**
 * Projects whose id matches /pda|check-?in/ (products rebuilt from an older IIS version): functions that version already had, and defects in them, are our responsibility when we upgrade
 * (owner 2026-11-28): every bug on these projects and every request about IIS parity is never billed to the partner.
 */
const IIS_PARITY = /\biis\b|ngang bản|parity/i;
export const isPdaRegression = (project: string, title: string, type: string | null | undefined): boolean =>
  /pda|check-?in/i.test(project) && (type === 'bug' || IIS_PARITY.test(title));
/** Rules that waive a request on any project: our own agent/admin work and the IIS-rebuild regressions above. */
const ownReason = (title: string, project: string, type: string | null | undefined): WaiveReason | null =>
  agentReason(title) ?? (isPdaRegression(project, title, type) ? 'pda_regression' : null);
/** On a package project billed by request, Spa work is free as well. */
const freeReason = (title: string, project = '', type?: string | null): WaiveReason | null =>
  (SPA_WORK.test(title) ? 'spa_package' : ownReason(title, project, type));
const isFreeWork = (title: string, project = '', type?: string | null): boolean => freeReason(title, project, type) !== null;

/** Hosting lines (servers, volumes, R2, Workers) are always paid; only AI and labour can be waived by the package. */
const isInfra = (line: StatementLineIn): boolean => isInfraItem(line.item);
const charged = (line: StatementLineIn): boolean => line.charged !== false || isInfra(line);
/** SR's own development projects run on the package too: their AI and labour are counted for checking, never billed. */
const SR_PACKAGE_NAMES = new Set(['DevLibrary', 'Request Tracking']);
const sum = (lines: StatementLineIn[], pick: (l: StatementLineIn) => boolean): number =>
  lines.filter(pick).reduce((total, l) => total + l.amount_vnd, 0);

/**
 * Splits a unit price into the base rate and the urgent factor (RT-1595 stores only the amount): the first known rate
 * that, times a factor of up to two decimals in (1, 3], gives back the amount. Anything else is shown as its own rate.
 */
function splitUnit(unit: CostUnit, bases: number[]): void {
  for (const base of bases) {
    const factor = Math.round((unit.unit_vnd / base) * 100) / 100;
    if (factor > 1 && factor <= 3 && Math.abs(unit.hours * base * factor - unit.amount_vnd) <= 1) {
      unit.base_vnd = base; unit.factor = factor; return;
    }
  }
}

/**
 * Groups a month by project. A project's cost is its statement lines (AI, coordination, equipment) plus the labor and design
 * logged on its requests; the per-request rows are the breakdown of that cost, never an extra charge. AI rows logged on a
 * request show its share of the AI line and are not added. A project that is on the package is billed 0.
 */
export interface DoneRequest { request_id: number; project_name: string; title: string; type?: string | null }

export function buildCostModel(
  statement: StatementIn | null, logs: CostLog[], aiByRequest: Record<string, number> = {}, done: DoneRequest[] = [],
): CostModel {
  const rate = statement?.assumptions?.owner_hourly_vnd ?? 500_000;
  const designRate = statement?.assumptions?.design_hourly_vnd ?? rate * 2;
  const projects = new Map<string, ProjectCost>();
  const open = (name: string, note = '', lines: StatementLineIn[] = []): ProjectCost => {
    let project = projects.get(name);
    if (!project) {
      project = { name, note, lines, logged_vnd: 0, charged_vnd: 0, waived_vnd: 0, on_package: false, by_request: false, waive_reason: null, requests: [] };
      projects.set(name, project);
    }
    return project;
  };
  const byRequest = new Set<string>();
  for (const entry of statement?.projects ?? []) {
    open(entry.name, entry.note ?? '', entry.lines);
    if (entry.bill_by_request) byRequest.add(entry.name);
  }
  for (const log of logs) {
    const project = open(log.project_name);
    if (log.request_id === null) continue;
    let request = project.requests.find((r) => r.request_id === log.request_id);
    if (!request) {
      request = {
        request_id: log.request_id, code: requestCode(log.request_id), title: log.request_title ?? '', type: log.request_type ?? undefined,
        ai_vnd: 0, labor_vnd: 0, labor_hours: 0, design_vnd: 0, design_hours: 0, other_vnd: 0, billable: false, ai_allocated: false,
        waive_reason: null, value_vnd: 0, charged_vnd: 0, urgent: isEmergency(log.request_priority, log.request_severity), units: [], rows: [],
      };
      project.requests.push(request);
    }
    const hoursValue = log.hours ?? 0;
    // Hours logged on work the package covers have no amount; their worth is hours × the rate.
    const worth = log.amount_vnd > 0 ? log.amount_vnd : Math.round(hoursValue * (log.kind === 'design' ? designRate : rate));
    if (log.kind === 'labor') { request.labor_vnd += worth; request.labor_hours += hoursValue; }
    else if (log.kind === 'design') { request.design_vnd += worth; request.design_hours += hoursValue; }
    else if (log.kind === 'ai') request.ai_vnd += log.amount_vnd;
    else request.other_vnd += log.amount_vnd;
    if (COUNTED_KINDS.includes(log.kind)) { request.value_vnd += worth; request.charged_vnd += log.amount_vnd; }
    if ((log.kind === 'labor' || log.kind === 'design') && hoursValue > 0) {
      const unitVnd = Math.round(worth / hoursValue);
      const unit = request.units.find((u) => u.kind === log.kind && u.unit_vnd === unitVnd);
      if (unit) { unit.hours += hoursValue; unit.amount_vnd += worth; }
      else request.units.push({ kind: log.kind, hours: hoursValue, unit_vnd: unitVnd, base_vnd: unitVnd, factor: 1, amount_vnd: worth });
    }
    request.rows.push({ id: log.id, kind: log.kind, description: log.description, hours: log.hours, amount_vnd: log.amount_vnd, day: log.created_at.slice(0, 10) });
    if (COUNTED_KINDS.includes(log.kind)) project.logged_vnd += log.amount_vnd;
    if (log.amount_vnd === 0 && COUNTED_KINDS.includes(log.kind)) project.waived_vnd += worth;
  }
  for (const project of projects.values()) {
    // Counted for checking only: every non-hosting line of an SR package project is waived, hosting stays billed.
    if (SR_PACKAGE_NAMES.has(project.name)) project.lines = project.lines.map((l) => (isInfra(l) ? l : { ...l, charged: false }));
    // Agent upgrades are waived wherever they sit; the package/per-request branches below start from the reduced figures.
    if (!byRequest.has(project.name)) {
      for (const request of project.requests) {
        request.waive_reason = ownReason(request.title, project.name, request.type);
        request.billable = request.waive_reason === null;
        if (request.billable) {
          if (request.charged_vnd < request.value_vnd) request.waive_reason = 'logged_free';
          continue;
        }
        const value = request.labor_vnd + request.design_vnd + request.other_vnd;
        request.value_vnd = value;
        request.charged_vnd = 0;
        project.logged_vnd -= value;
        project.waived_vnd += value;
      }
    }
    if (byRequest.has(project.name)) {
      project.by_request = true;
      project.logged_vnd = 0;
      project.waived_vnd = 0;
      for (const request of project.requests) {
        request.waive_reason = freeReason(request.title, project.name, request.type);
        request.billable = request.waive_reason === null;
        const value = request.labor_vnd + request.design_vnd + request.ai_vnd + request.other_vnd;
        request.value_vnd = value;
        request.charged_vnd = request.billable ? value : 0;
        if (request.billable) project.logged_vnd += value; else project.waived_vnd += value;
      }
    } else if (SR_PACKAGE_NAMES.has(project.name) || (project.lines.some((l) => !isInfra(l)) && !project.lines.some((l) => !isInfra(l) && charged(l)))) {
      // The statement waives every line of a package project, so work logged on its requests is free too.
      project.waive_reason = SR_PACKAGE_NAMES.has(project.name) ? 'sr_internal' : 'package_project';
      for (const request of project.requests) {
        request.charged_vnd = 0;
        if (request.waive_reason === null || request.waive_reason === 'logged_free') request.waive_reason = project.waive_reason;
      }
      project.waived_vnd += project.logged_vnd;
      project.logged_vnd = 0;
    }
    const lineReason: WaiveReason = project.by_request ? 'spa_package' : SR_PACKAGE_NAMES.has(project.name) ? 'sr_internal' : 'package_project';
    project.lines = project.lines.map((l) => (charged(l) ? l : { ...l, waive_reason: lineReason }));
    for (const request of project.requests) {
      for (const unit of request.units) {
        if (request.urgent) splitUnit(unit, unit.kind === 'design' ? [designRate, RATE_DEFAULTS.design] : [rate, RATE_DEFAULTS.promo, RATE_DEFAULTS.standard]);
      }
    }
    project.charged_vnd = sum(project.lines, charged) + project.logged_vnd;
    project.waived_vnd += sum(project.lines, (l) => !charged(l));
    project.on_package = project.waived_vnd > 0 && project.charged_vnd === sum(project.lines, (l) => charged(l) && isInfra(l));
    allocateAi(project, done.filter((d) => d.project_name === project.name), aiByRequest);
    project.requests.sort((a, b) => a.request_id - b.request_id);
  }
  const list = [...projects.values()].filter((p) => p.charged_vnd > 0 || p.waived_vnd > 0 || p.lines.length > 0)
    .sort((a, b) => b.charged_vnd - a.charged_vnd || b.waived_vnd - a.waived_vnd);
  // Servers are always paid for: the development package never waives hosting.
  const cloudLines = (statement?.cloud?.lines ?? []).map((l) => ({ ...l, charged: true }));
  const serviceLines = statement?.services?.lines ?? [];
  const cloud = { source: statement?.cloud?.source ?? '', lines: cloudLines, charged_vnd: sum(cloudLines, charged), waived_vnd: sum(cloudLines, (l) => !charged(l)) };
  const services = { lines: serviceLines, charged_vnd: sum(serviceLines, charged) };
  const total = list.reduce((t, p) => t + p.charged_vnd, 0) + cloud.charged_vnd + services.charged_vnd;
  const waived = list.reduce((t, p) => t + p.waived_vnd, 0) + cloud.waived_vnd;
  return { projects: list, cloud, services, total_vnd: total, gross_vnd: total + waived, waived_vnd: waived };
}
