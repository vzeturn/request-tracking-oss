import { invalid } from '../env';
import type { Ctx } from '../services/context';
import { MAX_FILE_BYTES, readAttachment } from '../services/files';

/**
 * `get_attachment` (RT-0621): every file of a request reaches an MCP client, not only images and text. A binary file
 * (zip, pdf, docx…) comes back as an embedded resource with its bytes in base64, in parts of PART_BYTES: the answer
 * names the next `offset` until the last part. Images up to INLINE_IMAGE_BYTES stay an image block, text files a text
 * block (a text file over TEXT_CHARS characters goes out in parts too), as before.
 */

export type ToolContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'resource'; resource: { uri: string; mimeType: string; blob: string } };

/** Raw bytes per binary part (about 4 MB once in base64), small enough for one JSON-RPC answer. */
export const PART_BYTES = 3 * 1024 * 1024;
export const INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
const TEXT_CHARS = 60_000;

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function offsetOf(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return 0;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw invalid('offset must be a whole number of bytes, 0 or more.');
  return value;
}

export async function getAttachmentTool(ctx: Ctx, args: Record<string, unknown>): Promise<ToolContent[]> {
  const id = String(args.attachment_id ?? '');
  const offset = offsetOf(args.offset);
  const file = await readAttachment(ctx, id, MAX_FILE_BYTES);
  if (!file.bytes) return [{ type: 'text', text: `${file.filename} is ${file.size} bytes, over the ${MAX_FILE_BYTES}-byte file limit.` }];
  const bytes = new Uint8Array(file.bytes);
  const type = file.content_type || 'application/octet-stream';
  if (offset === 0 && type.startsWith('image/') && bytes.length <= INLINE_IMAGE_BYTES) {
    return [{ type: 'text', text: file.filename }, { type: 'image', data: toBase64(bytes), mimeType: type }];
  }
  if (offset === 0 && /^text\/|json/.test(type)) {
    const decoded = new TextDecoder().decode(bytes);
    // A longer text file goes the part path below, so nothing is cut off silently.
    if (decoded.length <= TEXT_CHARS) return [{ type: 'text', text: `${file.filename}\n\n${decoded}` }];
  }
  if (offset > 0 && offset >= bytes.length) throw invalid(`offset ${offset} is past the end of ${file.filename} (${bytes.length} bytes).`);
  const end = Math.min(bytes.length, offset + PART_BYTES);
  const next = end < bytes.length
    ? ` More remains: call get_attachment again with offset ${end}.`
    : ' This is the last part.';
  return [
    {
      type: 'text',
      text: `${file.filename} (${type}, ${bytes.length} bytes): bytes ${offset} to ${end - 1} as base64 in the resource below; `
        + `decode it and write the parts in order to rebuild the file.${next}`,
    },
    { type: 'resource', resource: { uri: `attachment://${id}`, mimeType: type, blob: toBase64(bytes.subarray(offset, end)) } },
  ];
}
