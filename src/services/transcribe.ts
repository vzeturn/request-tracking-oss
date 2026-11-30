import { AppError, forbidden, invalid } from '../env';
import type { Ctx } from './context';

/**
 * Speech-to-text for the voice intake (RT-0270) when the browser cannot recognise speech itself or heard nothing it
 * could finalise: the page records the turn and posts the audio here; Workers AI Whisper returns the Vietnamese text.
 * Nothing is stored.
 */

export const MAX_AUDIO = 6 * 1024 * 1024;

/**
 * Whisper fills silence, hum or music with the outro of a Vietnamese video (seen live in RT-0282 on a synthetic tone:
 * "Hãy subscribe cho kênh La La School…"). Such a line is never a request: it is treated as "heard nothing".
 */
const HALLUCINATIONS = [
  /\bsubscribe\b/i, /la la school/i, /ghiền mì gõ/i, /đăng k[ýí] kênh/i, /theo dõi kênh/i, /bấm chuông/i,
  /cảm ơn các bạn đã (theo dõi|xem)/i, /hẹn gặp lại các bạn trong (những|các) video/i, /không bỏ lỡ những video/i,
];
export const isHallucination = (text: string): boolean => HALLUCINATIONS.some((pattern) => pattern.test(text));
const MODEL = '@cf/openai/whisper-large-v3-turbo';

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export async function transcribe(ctx: Ctx, audio: ArrayBuffer): Promise<{ text: string }> {
  if (ctx.actor.kind !== 'owner' && ctx.actor.kind !== 'partner') throw forbidden();
  if (!ctx.env.AI) throw new AppError(503, 'STT_OFF', 'Máy chủ chưa bật chuyển giọng nói thành chữ. Hãy gõ chữ hoặc dùng Chrome/Edge/Safari.');
  if (audio.byteLength < 1000) throw invalid('Bản ghi quá ngắn, không nghe được gì.');
  if (audio.byteLength > MAX_AUDIO) throw invalid('Bản ghi quá dài. Hãy nói từng ý ngắn hơn (dưới 2 phút).');
  let out: unknown;
  try {
    out = await ctx.env.AI.run(MODEL, { audio: base64(new Uint8Array(audio)), language: 'vi', vad_filter: true });
  } catch (error) {
    console.error(JSON.stringify({ event: 'transcribe_failed', error: String(error) }));
    throw new AppError(502, 'STT_FAILED', 'Chưa chuyển được giọng nói thành chữ. Hãy thử nói lại hoặc gõ chữ.');
  }
  const text = typeof (out as { text?: unknown })?.text === 'string' ? (out as { text: string }).text.trim() : '';
  if (text && isHallucination(text)) {
    console.warn(JSON.stringify({ event: 'transcribe_hallucination_dropped', length: text.length }));
    return { text: '' };
  }
  return { text };
}
