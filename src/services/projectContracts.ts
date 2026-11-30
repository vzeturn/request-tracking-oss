import { ID, KEY } from './libraryOnboarding';

/**
 * Cross-project contract checks (RT-1171, ADR 0144).
 *
 * The hub reads every project's ops MCP through the library tools (ADR 0039/0042). The hub's own parsers are lenient on
 * purpose (a missing field becomes '' so one odd row never breaks a page), which also means a project that renames a
 * field breaks the hub silently. This module is the strict side: it lists what each answer MUST carry, so a contract
 * file (contracts/ops-library/<project>.json) that stops matching fails before the change is merged or released.
 *
 * Pure functions, no I/O: the test suite feeds them the contract files.
 */

export const CONTRACT_TOOLS = [
  'library_overview', 'library_tenants', 'library_accounts', 'library_onboarding_schema', 'library_onboarding_state',
] as const;
export type ContractTool = (typeof CONTRACT_TOOLS)[number];

export interface ProjectContract {
  /** Project id in the hub (projects.id). */
  project: string;
  /** What the pair is: the hub consumes, the project provides. */
  provider: string;
  consumer: 'hub';
  /** How the answers were obtained: a sample shaped by the contract, or a recording of the project's test deploy. */
  source: 'contract-sample' | 'test-recording';
  /** Tools the project's ops channel must expose (read list of its tool policy). */
  tools: string[];
  /** One recorded or sample answer per tool, exactly as the project's tools/call returns it. */
  answers: Partial<Record<ContractTool, Record<string, unknown>>>;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const FIELD_TYPES = ['text', 'email', 'phone', 'url', 'number', 'date', 'select', 'textarea', 'checkbox', 'secret'];
const STATUSES = ['ok', 'degraded', 'down'];

function need(out: string[], where: string, o: Obj, key: string, type: 'string' | 'boolean' | 'number' | 'array' | 'object'): void {
  const v = o[key];
  const ok = type === 'array' ? Array.isArray(v) : type === 'object' ? isObj(v) : typeof v === type && (type !== 'number' || Number.isFinite(v));
  if (!ok) out.push(`${where}.${key}: expected ${type}, got ${v === undefined ? 'missing' : Array.isArray(v) ? 'array' : typeof v}`);
}

function rows(out: string[], where: string, v: unknown): Obj[] {
  if (!Array.isArray(v)) return [];
  const bad = v.findIndex((x) => !isObj(x));
  if (bad >= 0) out.push(`${where}[${bad}]: expected object`);
  return v.filter(isObj);
}

const VALIDATORS: Record<ContractTool, (a: Obj, out: string[]) => void> = {
  library_overview(a, out) {
    for (const k of ['console_url', 'environment', 'version', 'status']) need(out, 'overview', a, k, 'string');
    if (typeof a.status === 'string' && !STATUSES.includes(a.status)) out.push(`overview.status: ${a.status} is not one of ${STATUSES.join('|')}`);
    if (typeof a.console_url === 'string' && a.console_url && !a.console_url.startsWith('https://')) out.push('overview.console_url: must be https');
    if (a.deployments !== undefined) {
      need(out, 'overview', a, 'deployments', 'array');
      rows(out, 'overview.deployments', a.deployments).forEach((d, i) => {
        for (const k of ['name', 'url', 'environment', 'version', 'status']) need(out, `overview.deployments[${i}]`, d, k, 'string');
      });
    }
  },
  library_tenants(a, out) {
    need(out, 'tenants', a, 'tenants', 'array');
    rows(out, 'tenants.tenants', a.tenants).forEach((t, i) => {
      for (const k of ['tenant_id', 'name', 'status']) need(out, `tenants.tenants[${i}]`, t, k, 'string');
      need(out, `tenants.tenants[${i}]`, t, 'hosts', 'array');
    });
    if (a.next_cursor !== undefined && a.next_cursor !== null && typeof a.next_cursor !== 'string') out.push('tenants.next_cursor: expected string or null');
  },
  library_accounts(a, out) {
    need(out, 'accounts', a, 'accounts', 'array');
    rows(out, 'accounts.accounts', a.accounts).forEach((x, i) => {
      const w = `accounts.accounts[${i}]`;
      for (const k of ['account_id', 'login', 'role']) need(out, w, x, k, 'string');
      for (const k of ['active', 'locked', 'mfa_enabled']) need(out, w, x, k, 'boolean');
      need(out, w, x, 'passkeys', 'number');
    });
  },
  library_onboarding_schema(a, out) {
    need(out, 'schema', a, 'steps', 'array');
    if (Array.isArray(a.steps) && a.steps.length === 0) out.push('schema.steps: at least one step is required');
    rows(out, 'schema.steps', a.steps).forEach((s, i) => {
      const w = `schema.steps[${i}]`;
      for (const k of ['id', 'title']) need(out, w, s, k, 'string');
      if (typeof s.id === 'string' && !KEY.test(s.id)) out.push(`${w}.id: ${JSON.stringify(s.id)} is not a plain key`);
      need(out, w, s, 'fields', 'array');
      rows(out, `${w}.fields`, s.fields).forEach((f, j) => {
        const fw = `${w}.fields[${j}]`;
        for (const k of ['id', 'label', 'type']) need(out, fw, f, k, 'string');
        if (typeof f.id === 'string' && !KEY.test(f.id)) out.push(`${fw}.id: ${JSON.stringify(f.id)} is not a plain key`);
        need(out, fw, f, 'required', 'boolean');
        if (typeof f.type === 'string' && !FIELD_TYPES.includes(f.type)) out.push(`${fw}.type: ${f.type} is not a field type the hub draws`);
      });
    });
  },
  library_onboarding_state(a, out) {
    if (a.onboardings !== undefined) {
      // The list form (called without onboarding_id).
      need(out, 'state', a, 'onboardings', 'array');
      rows(out, 'state.onboardings', a.onboardings).forEach((o, i) => {
        for (const k of ['onboarding_id', 'name', 'current_step']) need(out, `state.onboardings[${i}]`, o, k, 'string');
        if (typeof o.onboarding_id === 'string' && !ID.test(o.onboarding_id)) out.push(`state.onboardings[${i}].onboarding_id: ${JSON.stringify(o.onboarding_id)} is not a valid id`);
      });
      return;
    }
    for (const k of ['onboarding_id', 'name', 'current_step']) need(out, 'state', a, k, 'string');
    if (typeof a.onboarding_id === 'string' && !ID.test(a.onboarding_id)) out.push(`state.onboarding_id: ${JSON.stringify(a.onboarding_id)} is not a valid id`);
    need(out, 'state', a, 'completed_steps', 'array');
    need(out, 'state', a, 'values', 'object');
    need(out, 'state', a, 'readiness', 'array');
    need(out, 'state', a, 'ready', 'boolean');
    rows(out, 'state.readiness', a.readiness).forEach((r, i) => {
      for (const k of ['id', 'label']) need(out, `state.readiness[${i}]`, r, k, 'string');
      need(out, `state.readiness[${i}]`, r, 'ok', 'boolean');
    });
  },
};

/** Every way one answer breaks the contract; empty when it holds. */
export function answerViolations(tool: ContractTool, answer: unknown): string[] {
  if (!isObj(answer)) return [`${tool}: answer is not a JSON object`];
  const out: string[] = [];
  VALIDATORS[tool](answer, out);
  return out;
}

/** Every way a project's contract file breaks the contract; empty when it holds. */
export function contractViolations(c: ProjectContract): string[] {
  const out: string[] = [];
  for (const tool of CONTRACT_TOOLS) {
    if (!c.tools.includes(tool)) out.push(`tools: ${tool} is not exposed by ${c.project}`);
    if (c.answers[tool] === undefined) out.push(`answers: no answer for ${tool}`);
    else out.push(...answerViolations(tool, c.answers[tool]).map((v) => `${tool}: ${v}`));
  }
  return out;
}
