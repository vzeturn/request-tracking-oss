import type { Ctx } from '../services/context';
import { GOAL_METRICS, METRIC_LABELS } from '../services/goalMetrics';
import { GOAL_STATUSES, MAX_BUDGET_USD, MIN_BUDGET_USD, closeGoal, createGoal, listGoals, updateGoal } from '../services/goals';

/** MCP tools over goals (RT-0520, ADR 0100); merged into TOOLS in tools.ts. Owner and agent only (the service checks). */

type Args = Record<string, unknown>;
interface GoalTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (ctx: Ctx, args: Args) => Promise<unknown>;
}

const str = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'string', description, ...extra });
const num = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'number', description, ...extra });
const text = (args: Args, key: string): string => (typeof args[key] === 'string' ? (args[key] as string) : '');
const idOf = (args: Args): number => Number(args.id);

const METRIC = str(`Metric, one of: ${GOAL_METRICS.map((m) => `${m} (${METRIC_LABELS[m]})`).join(', ')}.`, { enum: [...GOAL_METRICS] });
const FIELDS = {
  title: str('What the goal is, in Vietnamese, e.g. "Giảm một nửa lỗi đồng bộ trong 30 ngày".'),
  direction: str('"down" when a lower value is better (counts, hours, cost), "up" when higher is better (rates).', { enum: ['up', 'down'] }),
  target: num('The value that counts as reached (rates are 0..1, e.g. 0.1 for 10%).', { minimum: 0 }),
  deadline: str('Last day, YYYY-MM-DD (Vietnam time), after today.'),
  budget_usd: num(`AI budget of the goal's weekly planner, USD (${MIN_BUDGET_USD}-${MAX_BUDGET_USD}). The goal stops when it is spent.`, { minimum: MIN_BUDGET_USD, maximum: MAX_BUDGET_USD }),
  approval: str('"owner": child requests wait for the owner (default). "policy": they go through the project\'s auto-approval policy.', { enum: ['owner', 'policy'] }),
};

export const GOAL_TOOLS: GoalTool[] = [
  {
    name: 'list_goals',
    description:
      'Goals with their metric, target, deadline, AI budget spent/total, status, daily samples and the child requests the ' +
      'weekly planner filed (each with its reason). Owner and AI only.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { project_id: str('Only goals of this project.'), status: str('Only goals in this status.', { enum: [...GOAL_STATUSES] }) },
    },
    run: (ctx, args) => listGoals(ctx, { project: text(args, 'project_id'), status: text(args, 'status') }),
  },
  {
    name: 'create_goal',
    description:
      'Set a measurable goal on one project (the owner asked for it). The hub measures the metric every day, a weekly ' +
      'planner proposes up to 3 child requests with a reason, and the goal stops itself when reached, past its deadline or ' +
      'out of budget, telling the owner. Metrics are a fixed list, no free SQL.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project_id', 'title', 'metric', 'direction', 'target', 'deadline', 'budget_usd'],
      properties: { project_id: str('Project id.'), metric: METRIC, ...FIELDS },
    },
    run: (ctx, args) => createGoal(ctx, args),
  },
  {
    name: 'update_goal',
    description:
      'Change a goal\'s title, direction, target, deadline, budget or approval. A goal stopped for its budget or deadline ' +
      'opens again when the change removes that reason. A reached or closed goal cannot change.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id'],
      properties: { id: num('Goal id.'), ...FIELDS },
    },
    run: (ctx, args) => {
      const { id: _goal, ...patch } = args;
      return updateGoal(ctx, idOf(args), patch);
    },
  },
  {
    name: 'close_goal',
    description: 'Close a goal by hand (no more measuring or planning). Its child requests stay as they are.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id'],
      properties: { id: num('Goal id.'), note: str('Why it is closed (optional).') },
    },
    run: (ctx, args) => closeGoal(ctx, idOf(args), { note: text(args, 'note') }),
  },
];
