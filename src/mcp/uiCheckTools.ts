import type { Ctx } from '../services/context';
import { SCHEMES, VIEWPORTS } from '../services/uiCheck';
import { getUiBaseline, listUiChecks, recordUiCheck, setUiBaseline } from '../services/uiCheckStore';

/**
 * UI check tools (RT-1050 slice E, ADR 0137), merged into TOOLS in tools.ts. record_ui_check is open to a cloud pass (the
 * capture runner posts with the pass). set_ui_baseline is denied to a cloud pass (cloud.ts DENIED): a session that changes
 * the UI must not also reset the baseline it is judged against, so only the owner or the iMac set baselines, each with a
 * reason. Both need an owner or agent actor.
 */

type Args = Record<string, unknown>;
interface UiCheckTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (ctx: Ctx, args: Args) => Promise<unknown>;
}

const viewport = { type: 'string', enum: Object.keys(VIEWPORTS) };
const scheme = { type: 'string', enum: [...SCHEMES] };
const name = { type: 'string', maxLength: 64, description: 'Page name: letters, digits, dot, underscore, hyphen.' };

export const UI_CHECK_TOOLS: UiCheckTool[] = [
  {
    name: 'record_ui_check',
    description:
      'Record one UI check run posted by scripts/ui-check/run.mjs: up to 6 shots (viewport mobile 390x844, tablet 820x1180, ' +
      'desktop 1440x900 x scheme light|dark), each with its PNG (png_base64, at most 3 MB), the pixel diff the runner made against ' +
      'the baseline (diff_ratio + baseline_sha256), axe violations and Web Vitals (lcp ms, cls, inp ms). The hub scores each PNG with ' +
      'AI vision against the rubric, applies the verdict rules and answers pass | fail | incomplete. Fail = pixel ratio over the ' +
      'limit AND vision below the pass score, or a serious/critical axe violation, or a poor vital. Pass needs all 6 shots and all four ' +
      'parts run; a part that did not run (no AI key, no baseline) is never a pass. Owner/agent only; costs are recorded.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project', 'name', 'url', 'shots'],
      properties: {
        project: { type: 'string' }, name, url: { type: 'string', description: 'Page URL; only origin and path are stored.' },
        request: { type: 'string', description: 'Request code the check belongs to, e.g. "RT-0012" (optional).' },
        rubric: {
          type: 'object', description: 'Optional {criteria:[{id,label,weight,min?}], pass_score?}; default rubric: layout, legibility, consistency, state.',
        },
        pixel_max_ratio: { type: 'number', minimum: 0, maximum: 1, description: 'Allowed changed-pixel ratio, default 0.01.' },
        baseline_updated: { type: 'boolean', description: 'The runner replaced baselines in this run (informational).' },
        shots: {
          type: 'array', minItems: 1, maxItems: 6,
          items: {
            type: 'object', additionalProperties: false, required: ['viewport', 'scheme'],
            properties: {
              viewport, scheme, png_base64: { type: 'string' }, diff_ratio: { type: 'number', minimum: 0, maximum: 1 },
              baseline_sha256: { type: 'string', description: 'sha256 of the baseline PNG the runner diffed against.' },
              axe: { type: 'object', properties: { violations: { type: 'array', maxItems: 300, items: { type: 'object' } } } },
              vitals: { type: 'object', properties: { lcp: { type: 'number' }, cls: { type: 'number' }, inp: { type: 'number' } } },
              error: { type: 'string', description: 'Why part of this shot could not be measured.' },
            },
          },
        },
      },
    },
    run: (ctx, args) => recordUiCheck(ctx, args),
  },
  {
    name: 'list_ui_checks',
    description: 'UI check runs: the latest of a project (project, limit 1-100, default 20) or one run with its full per-shot report (id). Give exactly one of project or id.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { project: { type: 'string' }, id: { type: 'integer', minimum: 1 }, limit: { type: 'integer', minimum: 1, maximum: 100 } },
    },
    run: (ctx, args) => listUiChecks(ctx, args),
  },
  {
    name: 'get_ui_baseline',
    description:
      'The stored baseline screenshot of a page: with viewport and scheme its sha256 and size (and the PNG as png_base64 with ' +
      'include_image true; exists false when none), without them every baseline of the page (metadata only).',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project', 'page'],
      properties: { project: { type: 'string' }, page: name, viewport, scheme, include_image: { type: 'boolean' } },
    },
    run: (ctx, args) => getUiBaseline(ctx, args),
  },
  {
    name: 'set_ui_baseline',
    description:
      'Replace the baseline screenshot of one page x viewport x scheme (owner/agent only). Only an explicit call changes a baseline, ' +
      'never a run: call it when the new look is intended, with the reason. png_base64 is the PNG (at most 3 MB); the hub computes its sha256.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project', 'page', 'viewport', 'scheme', 'png_base64', 'reason'],
      properties: {
        project: { type: 'string' }, page: name, viewport, scheme, png_base64: { type: 'string' },
        reason: { type: 'string', minLength: 5, maxLength: 300, description: 'Why the baseline changes (the intended UI change).' },
      },
    },
    run: (ctx, args) => setUiBaseline(ctx, args),
  },
];
