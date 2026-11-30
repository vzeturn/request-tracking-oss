import { clipText, docxText, pptxText, toBase64, xlsxText } from '../ai/docs/extract';
import { fetchLink } from '../ai/docs/link';
import type { IntakeDraftData } from '../ai/intake';
import { MAX_SPLIT_REQUESTS, anthropicSplitter, type Source, type Splitter } from '../ai/splitter';
import { AppError, forbidden, invalid, nowIso } from '../env';
import { MAX_FILE_BYTES } from './files';
import { validateRequestInput } from '../shared';
import { listProjects } from './admin';
import { dailyBudget, recordUsage } from './aiusage';
import type { Ctx } from './context';
import { tenantOf, tenantOptions } from './projectTenants';
import { httpLibraryClient, type LibraryClient } from './libraryClient';

const MAX_FILES = 5;
const MAX_LINKS = 5;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_NOTE = 2000;
/** Customers listed to the AI when none is chosen. */
const MAX_TENANT_HINT = 200;
const DEFAULT_DAILY_TURNS = 60;

const IMAGES: Record<string, 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
};
const PLAIN = new Set(['txt', 'csv', 'json', 'log', 'md']);
const LEGACY: Record<string, string> = {
  doc: 'Word cũ (.doc)', xls: 'Excel cũ (.xls)', ppt: 'PowerPoint cũ (.ppt)',
};
export const ANALYZE_EXTENSIONS = ['pdf', 'docx', 'xlsx', 'pptx', 'txt', 'csv', 'json', 'log', 'md', ...Object.keys(IMAGES)];

export interface SplitItem { draft: IntakeDraftData & { tenant_id: string; tenant_name: string }; ready: boolean; gaps: Record<string, string> }
export interface SplitResult {
  summary: string; notes: string; items: SplitItem[];
  /** Sources the assistant could not read, with the reason; the rest were still analysed. */
  skipped: Array<{ name: string; reason: string }>;
}

const extensionOf = (name: string): string => (name.includes('.') ? name.split('.').pop()!.toLowerCase() : '');

async function fileSource(file: File): Promise<Source> {
  const extension = extensionOf(file.name);
  if (LEGACY[extension]) throw new Error(`${LEGACY[extension]} chưa đọc được. Hãy lưu lại thành .${extension === 'doc' ? 'docx' : extension === 'xls' ? 'xlsx' : 'pptx'} hoặc .pdf rồi gửi lại.`);
  if (!ANALYZE_EXTENSIONS.includes(extension)) throw new Error(`Loại tệp .${extension || '?'} chưa được hỗ trợ. Dùng PDF, Word (.docx), Excel (.xlsx), PowerPoint (.pptx), văn bản hoặc ảnh.`);
  if (file.size === 0) throw new Error('Tệp rỗng.');
  if (file.size > MAX_FILE_BYTES) throw new Error('Tệp vượt quá 15 MB.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const name = file.name.slice(0, 150);
  if (extension === 'pdf') return { kind: 'pdf', name, base64: toBase64(bytes) };
  const media = IMAGES[extension];
  if (media) return { kind: 'image', name, mediaType: media, base64: toBase64(bytes) };
  let text: string;
  try {
    if (extension === 'docx') text = await docxText(bytes);
    else if (extension === 'xlsx') text = await xlsxText(bytes);
    else if (extension === 'pptx') text = await pptxText(bytes);
    else text = new TextDecoder().decode(bytes);
  } catch (error) {
    console.error(JSON.stringify({ event: 'split_extract_failed', name, error: String(error) }));
    throw new Error('Không đọc được nội dung tệp (tệp hỏng hoặc có mật khẩu).');
  }
  if (!text.trim()) throw new Error('Tệp không có chữ để đọc.');
  return { kind: 'text', name, text: clipText(text) };
}

async function linkSource(url: string): Promise<Source> {
  const link = await fetchLink(url);
  if (link.kind === 'pdf') return { kind: 'pdf', name: link.url, base64: toBase64(link.bytes!) };
  if (!link.text?.trim()) throw new Error('Trang không có chữ để đọc (có thể cần JavaScript hoặc đăng nhập).');
  return { kind: 'text', name: link.url, text: clipText(link.text) };
}

/**
 * Reads the files and links someone hands over and splits them into drafts of separate requests. Nothing is
 * stored except the cost: the person reviews the drafts and creates the ones they want.
 */
export async function analyzeSources(
  ctx: Ctx, form: FormData, splitter: Splitter | null = anthropicSplitter(ctx.env), client: LibraryClient = httpLibraryClient,
): Promise<SplitResult> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'partner') throw forbidden();
  if (!splitter) throw new AppError(503, 'AI_OFF', 'Trợ lý AI chưa được bật. Bạn vẫn tạo yêu cầu bằng biểu mẫu như bình thường.');
  const files = (form.getAll('files') as unknown[]).filter((v): v is File => v instanceof File);
  const links = String(form.get('links') ?? '').split(/\s+/).map((v) => v.trim()).filter(Boolean);
  const note = String(form.get('note') ?? '').trim().slice(0, MAX_NOTE);
  // RT-0271: an optional project and customer chosen on the page; a hint for the AI and stamped on every request.
  const chosenProject = String(form.get('project_id') ?? '').trim();
  const chosenTenant = tenantOf({ tenant_id: String(form.get('tenant_id') ?? ''), tenant_name: String(form.get('tenant_name') ?? '') });
  if (chosenTenant.tenant_id && !chosenProject) throw invalid('Chọn dự án trước khi chọn khách hàng.', { project_id: 'Chọn dự án.' });
  if (files.length === 0 && links.length === 0) throw invalid('Hãy đính kèm tệp hoặc dán liên kết.');
  if (files.length > MAX_FILES) throw invalid(`Mỗi lần tối đa ${MAX_FILES} tệp.`);
  if (links.length > MAX_LINKS) throw invalid(`Mỗi lần tối đa ${MAX_LINKS} liên kết.`);
  if (files.reduce((sum, f) => sum + f.size, 0) > MAX_TOTAL_BYTES) throw invalid('Tổng dung lượng tệp vượt quá 20 MB.');

  const limit = Number(ctx.env.INTAKE_DAILY_TURNS) > 0 ? Number(ctx.env.INTAKE_DAILY_TURNS) : DEFAULT_DAILY_TURNS;
  const used = await ctx.env.DB.prepare('SELECT COUNT(*) AS n FROM intake_turns WHERE actor = ? AND created_at >= ?')
    .bind(ctx.actor.id, nowIso().slice(0, 10)).first<{ n: number }>();
  if ((used?.n ?? 0) >= limit) throw new AppError(429, 'INTAKE_LIMIT', 'Hôm nay bạn đã dùng hết lượt với trợ lý. Hãy thử lại vào ngày mai.');

  if (!(await dailyBudget(ctx.env, 'intake', Date.now())).ok) throw new AppError(503, 'AI_BUDGET', 'Trợ lý AI đã dùng hết hạn mức hôm nay. Bạn vẫn tạo yêu cầu bằng biểu mẫu như bình thường.');

  const sources: Source[] = [];
  const skipped: SplitResult['skipped'] = [];
  const attempts: Array<[string, () => Promise<Source>]> = [
    ...files.map((file): [string, () => Promise<Source>] => [file.name, () => fileSource(file)]),
    ...links.map((url): [string, () => Promise<Source>] => [url, () => linkSource(url)]),
  ];
  for (const [name, read] of attempts) {
    try {
      sources.push(await read());
    } catch (error) {
      skipped.push({ name, reason: error instanceof Error ? error.message : 'Không đọc được.' });
    }
  }
  if (sources.length === 0) {
    throw invalid(`Không đọc được nguồn nào. ${skipped.map((s) => `${s.name}: ${s.reason}`).join(' ')}`);
  }

  const projects = (await listProjects(ctx)).map((p) => ({ id: p.id, name: p.name, description: p.description ?? '' }));
  const project = chosenProject ? projects.find((p) => p.id === chosenProject) : undefined;
  if (chosenProject && !project) throw invalid('Dự án đã chọn không còn trong danh sách của bạn.', { project_id: 'Chọn lại dự án.' });
  // Without a chosen customer, the project's customer list lets the AI recognise one named in the document.
  const known = project && !chosenTenant.tenant_id ? (await tenantOptions(ctx, project.id, client)).tenants.slice(0, MAX_TENANT_HINT) : [];
  const hint = [
    project ? `Người gửi đã chọn dự án ${project.id} (${project.name}): mọi yêu cầu thuộc dự án này.` : '',
    chosenTenant.tenant_id ? `Người gửi đã chọn khách hàng (tenant) ${chosenTenant.tenant_id} (${chosenTenant.tenant_name}): mọi yêu cầu thuộc khách hàng này.` : '',
    known.length ? `Khách hàng của dự án (mã: tên), chỉ điền tenant_id khi tài liệu nói rõ khách hàng:\n${known.map((t) => `- ${t.tenant_id}: ${t.name}`).join('\n')}` : '',
  ].filter(Boolean).join('\n');
  const outcome = await splitter(projects, sources, note, hint);
  await ctx.env.DB.prepare(
    'INSERT INTO intake_turns (actor, model, input_tokens, output_tokens, cost_usd, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(
    ctx.actor.id, outcome.model, outcome.usage.fresh + outcome.usage.cacheRead + outcome.usage.cacheWrite,
    outcome.usage.outputTokens, outcome.usage.costUsd, nowIso(),
  ).run();
  await recordUsage(ctx.env, 'intake', outcome.usage);

  const names = new Map(known.map((t) => [t.tenant_id, t.name]));
  const items = outcome.output.requests.slice(0, MAX_SPLIT_REQUESTS).map(({ tenant_id: aiTenant, ...draft }): SplitItem => {
    if (project) draft.project_id = project.id;
    // A project id the model made up must not reach the form.
    if (!projects.some((p) => p.id === draft.project_id)) draft.project_id = '';
    // Only a customer from the project's own list (or the one chosen) is kept; a made-up id is dropped.
    const tenant = chosenTenant.tenant_id ? chosenTenant
      : draft.project_id === project?.id && names.has(aiTenant) ? { tenant_id: aiTenant, tenant_name: names.get(aiTenant) ?? aiTenant } : { tenant_id: '', tenant_name: '' };
    const { errors } = validateRequestInput({ ...draft, severity: draft.severity ?? '', type: draft.type ?? '' });
    return { draft: { ...draft, ...tenant }, ready: Object.keys(errors).length === 0, gaps: errors };
  });
  const dropped = outcome.output.requests.length - items.length;
  const notes = [outcome.output.notes.trim(), dropped > 0 ? `Còn ${dropped} ý nữa chưa liệt kê; hãy gửi lại phần còn lại.` : ''].filter(Boolean).join(' ');
  return { summary: outcome.output.summary, notes, items, skipped };
}
