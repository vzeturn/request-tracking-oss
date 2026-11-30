/**
 * RT-1625: one command to apply the routine allow list (docs/CLOUD_ROUTINE_PERMISSIONS.md).
 *
 *   RT_PUBLIC_URL=https://<hub-host> pnpm tsx scripts/routine-rules.ts body < get.json    prints the RemoteTrigger `update` body (whole ccr, allowed_tools replaced)
 *   RT_PUBLIC_URL=https://<hub-host> pnpm tsx scripts/routine-rules.ts check < get.json   exit 0 when the routine's list equals the list in code, 1 with the diff
 *
 * get.json is the answer of RemoteTrigger `get` for the account's lead routine.
 */
import { readFileSync } from 'node:fs';
import { promptUsesCurlLead, routineAllowedTools, routineUpdateBody } from '../src/services/routineRules';

const mode = process.argv[2];
const hub = (process.env.RT_PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
if (!hub) {
  console.error('usage: RT_PUBLIC_URL=https://<hub-host> routine-rules.ts body|check < get.json (the hub URL the routines call)');
  process.exit(2);
}
const got = JSON.parse(readFileSync(0, 'utf8'));
if (mode === 'body') {
  process.stdout.write(`${JSON.stringify(routineUpdateBody(got, hub))}\n`);
} else if (mode === 'check') {
  const trigger = got.trigger ?? got;
  const have: string[] = trigger.job_config?.ccr?.session_context?.allowed_tools ?? [];
  const want = routineAllowedTools(hub, promptUsesCurlLead(trigger.derived_state?.prompt ?? ''));
  const missing = want.filter((rule) => !have.includes(rule));
  const extra = have.filter((rule) => !want.includes(rule));
  if (missing.length || extra.length) {
    console.error(JSON.stringify({ ok: false, missing, extra }));
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, entries: have.length }));
} else {
  console.error('usage: routine-rules.ts body|check < get.json');
  process.exit(2);
}
