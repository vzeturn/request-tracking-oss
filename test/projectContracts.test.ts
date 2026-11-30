import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LIBRARY_TOOLS } from '../src/services/library';
import { cleanSchema, cleanState } from '../src/services/libraryOnboarding';
import { CONTRACT_TOOLS, answerViolations, contractViolations, type ProjectContract } from '../src/services/projectContracts';

/** Cross-project contract tests (RT-1171, ADR 0144): the hub's library-tool contract with each project's ops MCP. */

const DIR = new URL('../contracts/ops-library/', import.meta.url);
const load = (): ProjectContract[] =>
  readdirSync(DIR).filter((f) => f.endsWith('.json')).sort().map((f) => JSON.parse(readFileSync(new URL(f, DIR), 'utf8')) as ProjectContract);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

describe('integration pairs', () => {
  const contracts = load();

  it('covers PMS, PadOrder, dl-agent (DevLibrary), EINV and Check-in', () => {
    expect(contracts.map((c) => c.project)).toEqual(['acme-checkin', 'acme-einvoice', 'dev-library', 'pad-order', 'sea-pms']);
    expect(contracts.every((c) => c.consumer === 'hub')).toBe(true);
  });

  it.each(load().map((c) => [c.project, c] as const))('%s answers every library tool as the hub expects', (_name, c) => {
    expect(contractViolations(c)).toEqual([]);
  });

  it.each(load().map((c) => [c.project, c] as const))('%s: the hub parsers accept the onboarding answers unchanged', (_name, c) => {
    const schema = cleanSchema(c.answers.library_onboarding_schema as Record<string, unknown>);
    const declared = (c.answers.library_onboarding_schema as { steps: Array<{ id: string; fields: unknown[] }> }).steps;
    expect(schema.steps.map((s) => s.id)).toEqual(declared.map((s) => s.id));
    expect(schema.steps.map((s) => s.fields.length)).toEqual(declared.map((s) => s.fields.length));
    const state = cleanState(c.answers.library_onboarding_state as Record<string, unknown>);
    expect(state.onboarding_id).toBe((c.answers.library_onboarding_state as { onboarding_id: string }).onboarding_id);
    expect(state.ready).toBe(true);
  });
});

describe('the hub side of the contract', () => {
  it('still calls exactly the tools the contract files list', () => {
    const hubTools = Object.values(LIBRARY_TOOLS).sort();
    const contractTools = [...CONTRACT_TOOLS, 'library_account_action', 'library_onboarding_step'].sort();
    expect(hubTools).toEqual(contractTools);
    for (const c of load()) expect([...c.tools].sort()).toEqual(contractTools);
  });
});

describe('a breaking change is blocked', () => {
  const base = () => clone(load().find((c) => c.project === 'sea-pms')!);

  it('a project that renames tenant_id (the hub would show an empty id)', () => {
    const c = base();
    const t = (c.answers.library_tenants as { tenants: Array<Record<string, unknown>> }).tenants[0];
    t.id = t.tenant_id;
    delete t.tenant_id;
    expect(contractViolations(c)).toContain('library_tenants: tenants.tenants[0].tenant_id: expected string, got missing');
  });

  it('a project that drops a tool from its ops channel', () => {
    const c = base();
    c.tools = c.tools.filter((t) => t !== 'library_accounts');
    expect(contractViolations(c)).toContain('tools: library_accounts is not exposed by sea-pms');
  });

  it('an answer that changes a type, a status or a field type', () => {
    expect(answerViolations('library_accounts', { accounts: [{ account_id: 'a', login: 'x', role: 'r', active: 'yes', locked: false, mfa_enabled: true, passkeys: 0 }] }))
      .toEqual(['accounts.accounts[0].active: expected boolean, got string']);
    expect(answerViolations('library_overview', { console_url: 'http://x', environment: 'p', version: '1', status: 'fine' }))
      .toEqual(['overview.status: fine is not one of ok|degraded|down', 'overview.console_url: must be https']);
    expect(answerViolations('library_onboarding_schema', { steps: [{ id: 's', title: 't', fields: [{ id: 'f', label: 'l', type: 'color', required: false }] }] }))
      .toEqual(['schema.steps[0].fields[0].type: color is not a field type the hub draws']);
  });

  it('the hub parser alone would let a rename through, which is why the strict check exists', () => {
    const state = clone(base().answers.library_onboarding_state as Record<string, unknown>);
    delete state.ready;
    expect(() => cleanState(state)).not.toThrow();
    expect(answerViolations('library_onboarding_state', state)).toEqual(['state.ready: expected boolean, got missing']);
  });

  it('answers the hub parser would reject or silently drop', () => {
    expect(answerViolations('library_onboarding_state', { onboarding_id: '', name: 'n', current_step: 's', completed_steps: [], values: {}, readiness: [], ready: false }))
      .toEqual(['state.onboarding_id: "" is not a valid id']);
    expect(answerViolations('library_onboarding_schema', { steps: [] })).toEqual(['schema.steps: at least one step is required']);
    expect(answerViolations('library_onboarding_schema', { steps: [{ id: 'bad id!', title: 't', fields: [{ id: 'x y', label: 'l', type: 'text', required: true }] }] }))
      .toEqual(['schema.steps[0].id: "bad id!" is not a plain key', 'schema.steps[0].fields[0].id: "x y" is not a plain key']);
  });

  it('the list form of library_onboarding_state is covered', () => {
    expect(answerViolations('library_onboarding_state', { onboardings: [{ onboarding_id: 'ob-1', name: 'n', current_step: 's' }] })).toEqual([]);
    expect(answerViolations('library_onboarding_state', { onboardings: [{ onboarding_id: 'a b', name: 'n', current_step: 's' }] }))
      .toEqual(['state.onboardings[0].onboarding_id: "a b" is not a valid id']);
  });

  it('a non-object answer is a violation, never a crash', () => {
    expect(answerViolations('library_tenants', [])).toEqual(['library_tenants: answer is not a JSON object']);
  });
});
