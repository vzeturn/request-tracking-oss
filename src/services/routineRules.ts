/**
 * RT-1625: the allow list of every cloud routine, in one place. docs/CLOUD_ROUTINE_PERMISSIONS.md (rule 5) carries the same
 * JSON block, and test/routineRules.test.ts fails when the doc, the bootstrap rules or the lead.sh commands drift apart.
 * scripts/routine-rules.ts turns the output of RemoteTrigger `get` into the `update` body for the signed-in account.
 * `hub` is the hub URL (PUBLIC_URL; the script reads RT_PUBLIC_URL); the doc writes it as https://<hub-host>.
 */
import { bootstrapRules } from './cloudBrief';

/** lead.sh as the hub at `hub` serves it. */
export const leadUrl = (hub: string): string => `${hub}/cloud/lead.sh`;
export const LEAD_FILE = '/tmp/rt-lead.sh';

/** The tools a routine session may use without a prompt. */
export const ROUTINE_TOOLS: readonly string[] = ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebFetch', 'Agent'];

/** The lead.sh commands of the routine prompt (the `cp` form of the repo copy; the dispatch call with its token). */
export const LEAD_RULES: readonly string[] = [
  'Bash(cp web/public/cloud/lead.sh /tmp/rt-lead.sh)',
  `Bash(RT_DISPATCH_TOKEN=* bash ${LEAD_FILE}*)`,
  `Bash(bash ${LEAD_FILE}*)`,
];

/** Only for a routine whose prompt downloads lead.sh with curl (accounts created before the cp form): without these two the canary is denied. */
export function leadCurlRules(hub: string): string[] {
  return [
    `Bash(curl -fsSL --retry 3 ${leadUrl(hub)} -o ${LEAD_FILE}*)`,
    `Bash(grep -q 'NEXT:' ${LEAD_FILE}*)`,
  ];
}

/** One prefix rule per dev command (owner 2026-11-29: the full supported list until the review after 2026-12-31). */
export const DEV_COMMANDS: readonly string[] = [
  'git', 'gh', 'pnpm', 'npm', 'npx', 'node', 'dotnet', 'go', 'python3', 'rg', 'ls', 'cat', 'sed', 'jq', 'mkdir', 'cp', 'mv',
  'head', 'tail', 'wc', 'find', 'grep', 'chmod', 'tar', 'unzip', 'flyctl', 'wrangler', 'docker', 'psql',
];

export const ROUTINE_EXTRA_TOOLS: readonly string[] = ['WebSearch', 'NotebookEdit'];

/** The routine's `session_context.allowed_tools`; curl = true for a routine whose prompt still uses the curl form of lead.sh. */
export function routineAllowedTools(hub: string, curl = false): string[] {
  return [
    ...ROUTINE_TOOLS,
    ...LEAD_RULES.slice(0, 1),
    ...(curl ? leadCurlRules(hub) : []),
    ...LEAD_RULES.slice(1),
    ...bootstrapRules(hub),
    ...DEV_COMMANDS.map((command) => `Bash(${command} *)`),
    ...ROUTINE_EXTRA_TOOLS,
  ];
}

/** True when the routine prompt downloads lead.sh with curl, so the curl rules must stay on the list. */
export function promptUsesCurlLead(prompt: string): boolean {
  return /curl -fsSL --retry 3 \S+\/cloud\/lead\.sh/.test(prompt);
}

export interface RoutineCcr { environment_id?: string; session_context?: { allowed_tools?: string[] } & Record<string, unknown>; events?: unknown[] }

/** The `update` body for a routine fetched with RemoteTrigger `get`: the whole ccr with only allowed_tools replaced. */
export function routineUpdateBody(
  got: { trigger?: { job_config?: { ccr?: RoutineCcr } }; derived_state?: { prompt?: string } }, hub: string,
): { job_config: { ccr: RoutineCcr } } {
  const trigger = (got.trigger ?? got) as { job_config?: { ccr?: RoutineCcr }; derived_state?: { prompt?: string } };
  const ccr = trigger.job_config?.ccr;
  if (!ccr?.environment_id || !ccr.session_context) throw new Error('routine has no ccr with environment_id and session_context');
  const prompt = trigger.derived_state?.prompt ?? '';
  return { job_config: { ccr: { ...ccr, session_context: { ...ccr.session_context, allowed_tools: routineAllowedTools(hub, promptUsesCurlLead(prompt)) } } } };
}
