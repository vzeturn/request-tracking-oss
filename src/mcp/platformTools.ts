import { AREA_LABEL, DESIGN_KNOWLEDGE, KNOWLEDGE_AREAS, knowledgeDigest, staleKnowledge, type KnowledgeArea } from '../platform/designKnowledge';
import { DIMENSIONS } from '../platform/rubric';
import type { Ctx } from '../services/context';
import { latestAssessment, loadLessons } from '../services/platformReview';
import { forbidden } from '../env';
import { autonomyMetrics } from '../services/autonomyMetrics';
import { hubEasyMetrics } from '../services/hubEasy';
import { readGrowthConfig } from '../services/demoGrowthConfig';
import { roadmapView } from '../services/roadmap';
import { ackRoadmapDoc, roadmapDoc, type SnapshotSource } from '../services/roadmapArtifact';

/** MCP tool over the platform self-assessment (RT-0182, ADR 0031); merged into TOOLS in tools.ts. Read-only. */

type Args = Record<string, unknown>;
interface PlatformTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (ctx: Ctx, args: Args) => Promise<unknown>;
}

export async function getPlatformReview(ctx: Ctx, args: Args): Promise<unknown> {
  const area = typeof args.area === 'string' && (KNOWLEDGE_AREAS as readonly string[]).includes(args.area) ? (args.area as KnowledgeArea) : null;
  if (area) return { area: AREA_LABEL[area], knowledge: DESIGN_KNOWLEDGE.filter((k) => k.area === area) };
  const [assessment, lessons, growth] = await Promise.all([latestAssessment(ctx.env), loadLessons(ctx.env), readGrowthConfig(ctx.env)]);
  return {
    assessment: assessment ?? 'No assessment yet: the weekly self-improvement run (Monday 01:00 UTC) writes the first one.',
    rubric: DIMENSIONS,
    lessons,
    knowledge: knowledgeDigest(),
    knowledge_due_for_review: staleKnowledge(new Date(), { industryReviewDays: growth.config.benchmark_review_days }),
  };
}

export const PLATFORM_TOOLS: PlatformTool[] = [
  {
    name: 'get_platform_review',
    description:
      "The hub's self-assessment of its own platform: the latest weekly score per rubric dimension (UI, function, engineering, " +
      'vision) with evidence and gaps, the lessons the AI drew, the rubric, and the design knowledge catalogue (graphic, UX, ' +
      'software, project design, and the industry leaders per demo domain with the features they offer) with entries due for review. With area, only that part of the catalogue. Read it before UI or ' +
      'feature work on Request Tracking and apply the knowledge it lists.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { area: { type: 'string', enum: [...KNOWLEDGE_AREAS], description: 'One knowledge area.' } },
    },
    run: getPlatformReview,
  },
  {
    name: 'get_roadmap',
    description:
      "The hub's living roadmap (RT-0556): stages (horizon, theme, gate) and items with their linked requests and live status " +
      '(done, doing, wait, todo, proposed, new), tags s:<standard> / f:<future axis>, plus open hub requests outside the roadmap. ' +
      'The weekly self-improvement run appends items and opens the next stage when the last one runs low. Read it before ' +
      'planning work on Request Tracking.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    run: (ctx) => roadmapView(ctx),
  },
  {
    name: 'autonomy_metrics',
    description:
      'Autonomy board (RT-0505): per ISO week (Monday, Vietnam time) and per project plus all projects, six numbers from D1: incident ' +
      'MTTR, reopen/send-back rate, waiting hours by owner/partner/hub/scheduled, lead time (median, p90), AI cost per completed ' +
      'request and the share of deliveries the AI acceptance check accepted by itself. Returns {project, weeks[{week,start,end,' +
      'byProject,all}], definitions}; weeks are newest first. Exact definitions are in docs/METRICS.md.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        project: { type: 'string', description: 'Only this project id; omit for every project.' },
        weeks: { type: 'integer', minimum: 1, maximum: 26, description: 'How many weeks back, current week included (default 8, max 26).' },
      },
    },
    run: async (ctx, args) => ({
      ...await autonomyMetrics(ctx, {
        project: typeof args.project === 'string' ? args.project : undefined,
        weeks: typeof args.weeks === 'number' ? args.weeks : undefined,
      }),
      // RT-1512: the share of deliveries the hub made itself over the last 7 days, and its easy lane's runs.
      hub_easy: await hubEasyMetrics(ctx.env, Date.now()),
    }),
  },
  {
    name: 'roadmap_artifact_doc',
    description:
      'The document the shareable roadmap artifact renders (RT-0567): {changed, digest, doc}. changed is false when the ' +
      'artifact already shows this roadmap. Write doc as roadmap/live of the artifact, then call roadmap_artifact_ack with the digest.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { source: { type: 'string', enum: ['imac', 'cloud'], description: 'Who writes it; shown on the artifact.' } },
    },
    run: async (ctx, args) => {
      writerOnly(ctx);
      return roadmapDoc(ctx.env, sourceOf(args.source), Date.now());
    },
  },
  {
    name: 'roadmap_artifact_ack',
    description: 'Reports the write of the roadmap artifact document (RT-0567): ok true moves the written digest, false records the error.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['digest', 'ok'],
      properties: {
        digest: { type: 'string' }, ok: { type: 'boolean' }, error: { type: 'string' },
        source: { type: 'string', enum: ['imac', 'cloud'] },
      },
    },
    run: async (ctx, args) => {
      writerOnly(ctx);
      await ackRoadmapDoc(ctx.env, {
        digest: String(args.digest ?? ''), ok: args.ok === true, by: sourceOf(args.source),
        error: typeof args.error === 'string' ? args.error : undefined,
      }, Date.now());
      return { ok: true };
    },
  },
];

function writerOnly(ctx: Ctx): void {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'agent') throw forbidden();
}
const sourceOf = (value: unknown): SnapshotSource => (value === 'cloud' ? 'cloud' : 'imac');
