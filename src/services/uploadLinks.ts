import { AppError, forbidden, invalid } from '../env';
import type { AttachmentDto } from '../shared';
import type { Ctx } from './context';
import { MAX_FILE_BYTES, uploadAttachment } from './files';
import { signText } from './fileLinks';
import { loadRow } from './requests';

/**
 * Upload links for agent sessions: proof of work (screenshots of a changed screen, before and after) goes to the requester
 * as files on a comment. A session holds no RT credential it could hand to curl, so the MCP tool upload_link gives it a
 * short-lived signed URL for one request; the file lands as the agent's draft and is attached by add_comment or deliver
 * (attachment_ids), exactly like a file a person picks in the web form.
 */
export const UPLOAD_LINK_MINUTES = 60;

export interface UploadLink { upload_url: string; expires_at: string; usage: string }

const message = (requestId: number, expires: number): string => `upload:${requestId}:${expires}`;

export async function uploadLink(ctx: Ctx, requestId: number, now = Date.now()): Promise<UploadLink> {
  const secret = ctx.env.FILE_LINK_SECRET;
  if (!secret) throw new AppError(503, 'UNAVAILABLE', 'Upload links are off: FILE_LINK_SECRET is not set.');
  await loadRow(ctx, requestId); // the request exists and the caller may see it
  const expires = Math.floor(now / 1000) + UPLOAD_LINK_MINUTES * 60;
  const sig = await signText(secret, message(requestId, expires));
  const url = `${ctx.env.PUBLIC_URL}/f/up/${requestId}/${expires}/${sig}`;
  return {
    upload_url: url,
    expires_at: new Date(expires * 1000).toISOString(),
    usage: `curl -sS -F file=@/abs/path/after.png '${url}' -> {"id": ...}; one file per call, ` +
      `then pass the ids as attachment_ids to add_comment (internal false) or deliver.`,
  };
}

/** Takes one file for a valid, unexpired link; anything else is refused without saying which part was wrong. */
export async function receiveUpload(
  ctx: Ctx, requestId: number, expires: number, signature: string, request: Request, now = Date.now(),
): Promise<AttachmentDto> {
  const secret = ctx.env.FILE_LINK_SECRET;
  const valid = !!secret && Number.isInteger(expires) && expires * 1000 > now
    && signature === await signText(secret, message(requestId, expires));
  if (!valid) throw forbidden('Link tải tệp không hợp lệ hoặc đã hết hạn.');
  const length = Number(request.headers.get('Content-Length') ?? 0);
  if (length > MAX_FILE_BYTES + 64 * 1024) throw invalid('Tệp vượt quá 15 MB.');
  const form = await request.formData();
  const file = form.get('file') as unknown;
  if (!(file instanceof File)) throw invalid('Thiếu tệp (trường "file").');
  return uploadAttachment(ctx, requestId, file, true);
}
