import { isInfraItem, publicBasis, unitText, usdText, dong } from '@shared';
import type { CostModel, ProjectCost, RequestCost, StatementLine } from '../../api';

/** Billing status of one statement row (RT-1596): what the badge says. 'none' is a row with nothing to bill (AI shown only). */
export type RowStatus = 'charged' | 'free' | 'partial' | 'none';

export const lineStatus = (line: StatementLine): RowStatus => (line.waive_reason ? 'free' : 'charged');

export function requestStatus(request: RequestCost): RowStatus {
  if (request.value_vnd <= 0) return 'none';
  if (request.charged_vnd <= 0) return 'free';
  return request.charged_vnd < request.value_vnd ? 'partial' : 'charged';
}

/** A statement line's quantity × unit price, when it has one (a USD line at the month's exchange rate). */
export const lineQty = (line: StatementLine, usdVnd: number | undefined): string =>
  (line.usd && usdVnd ? usdText(line.usd, usdVnd) : '');

/** The basis a viewer may read: partners never see internal derivations such as the AI price factor. */
export const lineBasis = (line: StatementLine, partner: boolean): string => (partner ? publicBasis(line.basis ?? '') : line.basis ?? '');

export const isInfraLine = (line: StatementLine): boolean => isInfraItem(line.item);

/** Hours × unit price of a request, plus any amount logged without hours. */
export function requestQty(request: RequestCost): string[] {
  const parts = request.units.map((u) => `${u.kind === 'design' ? 'Thiết kế' : 'Nhân công'} ${unitText(u)}`);
  const priced = request.units.reduce((t, u) => t + u.amount_vnd, 0);
  const fixed = request.labor_vnd + request.design_vnd - priced;
  if (fixed > 0) parts.push(`+ ${dong(fixed)}`);
  return parts;
}

/** On a project billed per request the request's own logged AI is part of its amount; elsewhere AI is display only. */
export const aiInAmount = (project: ProjectCost, request: RequestCost): number =>
  (project.by_request ? Math.max(0, request.value_vnd - request.labor_vnd - request.design_vnd - request.other_vnd) : 0);

/** A project's statement rows added up, to check them against the project's own value and charge. */
export function projectRows(project: ProjectCost): { value: number; charged: number } {
  const lines = project.lines.reduce((t, l) => t + l.amount_vnd, 0);
  const chargedLines = project.lines.filter((l) => !l.waive_reason).reduce((t, l) => t + l.amount_vnd, 0);
  return {
    value: lines + project.requests.reduce((t, r) => t + r.value_vnd, 0),
    charged: chargedLines + project.requests.reduce((t, r) => t + r.charged_vnd, 0),
  };
}

export interface Group { key: 'projects' | 'cloud' | 'services'; value: number; waived: number; pay: number }
/** The summary split: projects, cloud and third-party services; the three add up to the month's value, waiver and total. */
export function groups(model: CostModel): Group[] {
  const projects = model.projects.reduce((g, p) => ({ value: g.value + p.charged_vnd + p.waived_vnd, waived: g.waived + p.waived_vnd, pay: g.pay + p.charged_vnd }), { value: 0, waived: 0, pay: 0 });
  return [
    { key: 'projects', ...projects },
    { key: 'cloud', value: model.cloud.charged_vnd + model.cloud.waived_vnd, waived: model.cloud.waived_vnd, pay: model.cloud.charged_vnd },
    { key: 'services', value: model.services.charged_vnd, waived: 0, pay: model.services.charged_vnd },
  ];
}

export interface Reconciliation {
  projects: number; cloud: number; services: number; sum: number; total: number; ok: boolean;
  /** Projects whose rows do not add up to their own value or charge. */
  mismatches: { name: string; rows: number; total: number }[];
}

/** Σ projects + cloud + services = total, and each project's rows = its total; anything else is flagged, never hidden. */
export function reconcile(model: CostModel): Reconciliation {
  const [projects, cloud, services] = groups(model);
  const sum = projects!.pay + cloud!.pay + services!.pay;
  const mismatches: Reconciliation['mismatches'] = [];
  for (const project of model.projects) {
    const rows = projectRows(project);
    if (rows.charged !== project.charged_vnd) mismatches.push({ name: project.name, rows: rows.charged, total: project.charged_vnd });
    else if (rows.value !== project.charged_vnd + project.waived_vnd) mismatches.push({ name: project.name, rows: rows.value, total: project.charged_vnd + project.waived_vnd });
  }
  const grossOk = projects!.value + cloud!.value + services!.value === model.gross_vnd && model.gross_vnd - model.waived_vnd === model.total_vnd;
  return {
    projects: projects!.pay, cloud: cloud!.pay, services: services!.pay, sum, total: model.total_vnd,
    ok: sum === model.total_vnd && grossOk && mismatches.length === 0, mismatches,
  };
}
