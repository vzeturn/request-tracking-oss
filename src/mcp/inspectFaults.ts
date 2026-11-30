import type { Env } from '../env';
import { FAULT_SCENARIOS, browserFaultCapture, faultShot, isFaultScenario, type FaultCapture } from '../services/faultShot';
import { SHOT_ROLES, isShotRole, isViewport } from '../services/roleShot';
import { browserViewCapture, viewCheck, type ViewCapture } from '../services/viewCheck';
import { base64 } from '../services/triageImages';
import type { McpResult } from './inspectEvidence';

/**
 * Fault and saved-view tools of the inspection console (RT-0399, for RT-0366). Faults are simulated only inside the
 * tool's own headless browser (request interception): nothing reaches or changes the real server or a project machine.
 * saved_view_check writes the test account's own saved view and always deletes it. Every call, invalid ones included,
 * is written to inspect_reads; the owner revokes a tool by removing its name from the project's tool policy.
 */

const PROJECT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const idArg = { id: { type: 'string', description: 'The request being checked, e.g. "RT-0366" (the session is scoped to it).' } };
const roleArg = { role: { type: 'string', enum: SHOT_ROLES, description: 'Whose view: "partner" or "owner" test account.' } };
const viewportArg = { viewport: { type: 'string', enum: ['desktop', 'mobile'], description: 'Screen size, default desktop.' } };

export const FAULT_TOOLS = [
  {
    name: 'saved_view_check',
    description: 'WRITE tool (it saves then deletes one saved view of the test account itself). Opens the request list in a headless browser as the role\'s test account, types a fixed search ("RT-0") into "Tìm yêu cầu", turns "Nhóm theo trạng thái" off, saves the filters as the view "AI kiểm tra <time>", reloads, chooses the view again under "Chế độ xem đã lưu" and reads back the search box value, the group toggle, the row count and the URL (restored = the view brought the filters back). The view is deleted at the end whatever happens; `cleanup` says deleted, deleted_by_server, none or failed. Capture session of the test account scoped to the request, allowed to save and delete saved views and nothing else, revoked right after. Returns the observation as JSON and the picture. Logged.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id', 'role'], properties: { ...idArg, ...roleArg, ...viewportArg } },
  },
  {
    name: 'fault_screenshot',
    description: 'Screenshot plus observation of a page under a simulated fault. The fault exists ONLY in this tool\'s own headless browser (request interception): the live server and the project machines are never touched, never put to sleep. Scenarios: "asleep_retry" opens the edit form of request `id` (/r/<id>/edit, shown as editable in this browser only; the request must belong to a SaaS project), answers its customer list as unreachable twice, then lets it through: reports whether "Máy dự án đang ngủ, đang thử lại" showed, whether the customers loaded after, the options and the calls with the status served; "server_error_rollback" opens the page of request `id`, answers the priority, comment and action writes with 500, changes the priority and sends a comment: reports the error toasts and whether the UI rolled back (priority and comment restored); "undo_approve" opens the page of request `id` shown as still waiting for approval (patched in this browser only), presses "Duyệt", then "Hoàn tác" within 5 seconds: reports the status shown at once, after the undo and after the window, the undo button text, how many approvals were sent after the undo (must be 0), then approves again and measures after how many ms the page sends it (about 5000), every approval answered inside the browser so the real status never changes; "form_grow" opens the edit form of request `id` (same conditions), opens "Thêm chi tiết" and types 8 lines into its text box: reports the height before and after in px, the growth, the CSS max-height and whether field-sizing is native; nothing is submitted. Read only: the capture session is read only (a write that escaped the interception would be refused 403) and revoked right after. Logged.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id', 'role', 'scenario'],
      properties: {
        ...idArg, ...roleArg, ...viewportArg,
        scenario: { type: 'string', enum: FAULT_SCENARIOS, description: 'Which fault to simulate.' },
        project: { type: 'string', description: 'asleep_retry and form_grow only, optional: the SaaS project the request must belong to (list_projects shows which are SaaS); the form opened is always that of request `id`.' },
      },
    },
  },
] as const;

export interface FaultPorts { view?: ViewCapture; fault?: FaultCapture }

const json = (value: unknown, isError = false): McpResult =>
  ({ content: [{ type: 'text', text: JSON.stringify(value, null, 1) }], ...(isError ? { isError } : {}) });

async function logRead(env: Env, requestId: number, tool: string, detail: string | null, found: boolean): Promise<void> {
  await env.DB.prepare('INSERT INTO inspect_reads (request_id, tool, attachment_id, actor, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(requestId, tool, detail, 'inspect', new Date().toISOString()).run();
  console.log(JSON.stringify({ event: 'inspect_read', request: requestId, tool, detail, found }));
}

const picture = (meta: unknown, png: Uint8Array): McpResult =>
  ({ content: [{ type: 'text', text: JSON.stringify(meta, null, 1) }, { type: 'image', data: base64(png), mimeType: 'image/png' }] });
const failure = (error: unknown) => (error instanceof Error ? error.message.slice(0, 200) : 'unknown error');

async function savedViewCheck(env: Env, id: number, args: Record<string, unknown>, port?: ViewCapture): Promise<McpResult> {
  const viewport = args.viewport === undefined ? 'desktop' : args.viewport;
  if (!isShotRole(args.role) || !isViewport(viewport)) {
    await logRead(env, id, 'saved_view_check', 'invalid', false);
    return json({ code: 'INVALID', message: `role is one of ${SHOT_ROLES.join(', ')}, viewport desktop or mobile.` }, true);
  }
  const role = args.role;
  const shooter = port ?? (env.BROWSER ? browserViewCapture(env.BROWSER) : null);
  if (!shooter) {
    await logRead(env, id, 'saved_view_check', role, false);
    return json({ code: 'UNAVAILABLE', message: 'Browser rendering is not configured on this hub.' }, true);
  }
  let result;
  try {
    result = await viewCheck(env, shooter, id, role, viewport);
  } catch (error) {
    await logRead(env, id, 'saved_view_check', role, false);
    console.error(JSON.stringify({ event: 'saved_view_check_failed', request: id, role, error: failure(error) }));
    return json({ code: 'CAPTURE_FAILED', message: `The saved-view check could not run: ${failure(error)}.` }, true);
  }
  await logRead(env, id, 'saved_view_check', role, result !== null);
  if (!result) return json({ code: 'NOT_FOUND', message: `No request ${id}.` }, true);
  const meta = {
    request: id, role: result.role, test_account: result.account, page: result.url, viewport: result.viewport, view_name: result.view_name,
    cleanup: result.cleanup, seen: result.seen, taken_at: new Date().toISOString(),
  };
  return picture(meta, result.png);
}

async function faultScreenshot(env: Env, id: number, args: Record<string, unknown>, port?: FaultCapture): Promise<McpResult> {
  const viewport = args.viewport === undefined ? 'desktop' : args.viewport;
  const project = typeof args.project === 'string' ? args.project.trim() : '';
  const scenario = args.scenario;
  if (!isShotRole(args.role) || !isViewport(viewport) || !isFaultScenario(scenario) || (project && !PROJECT_RE.test(project))) {
    await logRead(env, id, 'fault_screenshot', 'invalid', false);
    return json({ code: 'INVALID', message: `role is one of ${SHOT_ROLES.join(', ')}, scenario one of ${FAULT_SCENARIOS.join(', ')}, viewport desktop or mobile, project a project id.` }, true);
  }
  const role = args.role;
  const detail = `${scenario}:${role}`;
  const shooter = port ?? (env.BROWSER ? browserFaultCapture(env.BROWSER) : null);
  if (!shooter) {
    await logRead(env, id, 'fault_screenshot', detail, false);
    return json({ code: 'UNAVAILABLE', message: 'Browser rendering is not configured on this hub.' }, true);
  }
  let shot;
  try {
    shot = await faultShot(env, shooter, id, role, viewport, scenario, project || null);
  } catch (error) {
    await logRead(env, id, 'fault_screenshot', detail, false);
    console.error(JSON.stringify({ event: 'fault_screenshot_failed', request: id, role, scenario, error: failure(error) }));
    return json({ code: 'CAPTURE_FAILED', message: `The scenario ${scenario} could not be captured: ${failure(error)}.` }, true);
  }
  await logRead(env, id, 'fault_screenshot', detail, !('missing' in shot));
  if ('missing' in shot) return json({ code: 'NOT_FOUND', message: shot.missing === 'request' ? `No request ${id}.` : project ? `Request ${id} does not belong to the SaaS project ${project}.` : `Request ${id} does not belong to a SaaS project: pick a request of one.` }, true);
  const meta = {
    request: id, role: shot.role, test_account: shot.account, scenario: shot.scenario, project: shot.project, page: shot.url, viewport: shot.viewport,
    simulated_in_test_browser_only: true, seen: shot.seen, taken_at: new Date().toISOString(),
  };
  return picture(meta, shot.png);
}

/** Runs one of the fault tools, or returns undefined when `name` is not one of them. */
export async function callFaultTool(env: Env, name: string, id: number | null, args: Record<string, unknown>, ports?: FaultPorts): Promise<McpResult | undefined> {
  if (name !== 'saved_view_check' && name !== 'fault_screenshot') return undefined;
  if (id === null) {
    await logRead(env, 0, name, 'invalid', false);
    return json({ code: 'INVALID', message: 'id is required, e.g. "RT-0366".' }, true);
  }
  return name === 'saved_view_check' ? savedViewCheck(env, id, args, ports?.view) : faultScreenshot(env, id, args, ports?.fault);
}
