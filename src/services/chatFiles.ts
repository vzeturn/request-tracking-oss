import { clipText, docxText, pptxText, toBase64, xlsxText } from '../ai/docs/extract';
import type { ChatMedia } from '../ai/chat';
import { invalid } from '../env';
import { fileBlock, safeLabel } from './chatDrive';
import { MAX_FILE_BYTES } from './files';

/**
 * Files a person attaches to a chat turn (RT-1690, ADR 0063 revision 2026-11-30): the server reads them and hands their
 * content to the model as untrusted data for that turn. Nothing is stored: the assistant puts what matters into the
 * drafts. Same types and size limits as the documents page this replaces.
 */
export const CHAT_FILE_LIMITS = { maxFiles: 5, maxTotalBytes: 20 * 1024 * 1024, maxFileBytes: MAX_FILE_BYTES } as const;

const IMAGES: Record<string, 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
};
const LEGACY: Record<string, string> = {
  doc: 'Word cũ (.doc)', xls: 'Excel cũ (.xls)', ppt: 'PowerPoint cũ (.ppt)',
};
/** What the assistant can read; the SPA gets the list through /api/me (upload.analyze_extensions). */
export const ANALYZE_EXTENSIONS = ['pdf', 'docx', 'xlsx', 'pptx', 'txt', 'csv', 'json', 'log', 'md', ...Object.keys(IMAGES)];

const extensionOf = (name: string): string => (name.includes('.') ? name.split('.').pop()!.toLowerCase() : '');

type FileSource = { kind: 'text'; name: string; text: string } | ChatMedia;

/** One file as what the model can read; throws an Error whose message tells the person why it could not be read. */
async function fileSource(file: File): Promise<FileSource> {
  const extension = extensionOf(file.name);
  if (LEGACY[extension]) throw new Error(`${LEGACY[extension]} chưa đọc được. Hãy lưu lại thành .${extension === 'doc' ? 'docx' : extension === 'xls' ? 'xlsx' : 'pptx'} hoặc .pdf rồi gửi lại.`);
  if (!ANALYZE_EXTENSIONS.includes(extension)) throw new Error(`Loại tệp .${extension || '?'} chưa được hỗ trợ. Dùng PDF, Word (.docx), Excel (.xlsx), PowerPoint (.pptx), văn bản hoặc ảnh.`);
  if (file.size === 0) throw new Error('Tệp rỗng.');
  if (file.size > CHAT_FILE_LIMITS.maxFileBytes) throw new Error('Tệp vượt quá 15 MB.');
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
    console.error(JSON.stringify({ event: 'chat_file_extract_failed', name, error: String(error) }));
    throw new Error('Không đọc được nội dung tệp (tệp hỏng hoặc có mật khẩu).');
  }
  if (!text.trim()) throw new Error('Tệp không có chữ để đọc.');
  return { kind: 'text', name, text: clipText(text) };
}

export interface ChatFileView { name: string; size: number; read: boolean; reason?: string }
export interface ChatFiles {
  /** <file_content> data blocks of the text files ('' when none). */
  blocks: string;
  /** PDFs and pictures the model reads itself. */
  media: ChatMedia[];
  views: ChatFileView[];
}

/** The File parts of a multipart turn (anything else in the field is ignored). */
export const uploadedFiles = (raw: unknown): File[] => (Array.isArray(raw) ? raw.filter((part): part is File => part instanceof File) : []);

/** Reads the attached files; a file that cannot be read is reported in its view, the others are still used. */
export async function readChatFiles(files: File[]): Promise<ChatFiles> {
  if (files.length > CHAT_FILE_LIMITS.maxFiles) throw invalid(`Mỗi lượt tối đa ${CHAT_FILE_LIMITS.maxFiles} tệp.`, { file: 'Quá nhiều tệp.' });
  if (files.reduce((sum, file) => sum + file.size, 0) > CHAT_FILE_LIMITS.maxTotalBytes) throw invalid('Tổng dung lượng tệp vượt quá 20 MB.', { file: 'Quá lớn.' });
  const blocks: string[] = [];
  const media: ChatMedia[] = [];
  const views: ChatFileView[] = [];
  for (const file of files) {
    const name = safeLabel(file.name);
    try {
      const source = await fileSource(file);
      if (source.kind === 'text') blocks.push(fileBlock(source.name, source.text));
      else media.push(source);
      views.push({ name, size: file.size, read: true });
    } catch (error) {
      views.push({ name, size: file.size, read: false, reason: error instanceof Error ? error.message : 'Không đọc được.' });
    }
  }
  return { blocks: blocks.join('\n\n'), media, views };
}
