import type { Env } from '../env';
import { deployLog, signalSweepLog } from '../services/hubLogs';
import { readToolPolicy } from '../services/opsChannel';
import { readProjectMap } from '../services/projectMap';

type McpResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

/** Hub logs for the AI assistants (RT-0795): the live Worker version and the signal sweep / mute log. Read only. */
export const LOG_TOOLS = [
  {
    name: 'deploy_log',
    description: 'Which version of the hub Worker is live and when it was deployed: current version id, tag and upload time, and the last 20 versions the hub has seen with when each first ran. Use it to confirm a fix is running. Read only.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'signal_sweep_log',
    description: 'What the hub\'s signal sweep did lately: per 30-minute sweep which projects were read, which consoles were unreachable, whether the judge ran and each alert filed or muted ("muted by #id"); plus the alert mutes with state, hits and last_hit_at. Use it to confirm an alert stopped repeating after a deploy. Read only.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { project_id: { type: 'string', description: 'Limit to one project.' }, limit: { type: 'number', description: 'Sweeps to return (1-24, default 10).' } } },
  },
  {
    name: 'get_project_map',
    description: 'RT-1669: the latest structured map of a project (modules, tables, APIs, hosts, key names, links, sensitive areas) with its version, freshness and graded coverage. Without project_id: one status line per active project. Read only.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { project_id: { type: 'string', description: 'Project id; omit for the overview.' } } },
  },
  {
    name: 'tool_policy',
    description: 'RT-1674: the tools granted to the AI assistants for a project: read_tools, write_tools and blocked_tools, with the handover version and time. Never returns the key. Use it to confirm a tool (for example get_project_map) is in read_tools. Read only.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['project_id'], properties: { project_id: { type: 'string', description: 'Project id.' } } },
  },
] as const;

const json = (value: unknown): McpResult => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 1) }] });

export async function callLogTool(env: Env, name: string, args: Record<string, unknown>): Promise<McpResult | undefined> {
  if (name === 'deploy_log') return json(await deployLog(env));
  if (name === 'signal_sweep_log') return json(await signalSweepLog(env, args as { project_id?: string; limit?: number }));
  if (name === 'get_project_map') return json(await readProjectMap(env, typeof args.project_id === 'string' ? args.project_id : ''));
  if (name === 'tool_policy') return json(await readToolPolicy(env, typeof args.project_id === 'string' ? args.project_id : ''));
  return undefined;
}
