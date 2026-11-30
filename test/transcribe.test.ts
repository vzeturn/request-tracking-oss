import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { transcribe } from '../src/services/transcribe';
import { encodeWav } from '../web/src/voice/wav';
import { OWNER, PARTNER, VIEWER, ctxOf, testEnv } from './d1';

/** RT-0270: server speech-to-text fallback for browsers without live dictation. */

const audio = (bytes: number) => new Uint8Array(bytes).fill(7).buffer;

describe('voice transcription', () => {
  it('sends Vietnamese audio to Whisper and returns trimmed text', async () => {
    const calls: Array<{ model: string; input: Record<string, unknown> }> = [];
    const env = testEnv({ AI: { run: async (model, input) => { calls.push({ model, input }); return { text: '  bếp in thiếu món  ' }; } } } as Partial<Env>);
    expect(await transcribe(ctxOf(env, PARTNER), audio(4000))).toEqual({ text: 'bếp in thiếu món' });
    expect(calls[0]!.model).toBe('@cf/openai/whisper-large-v3-turbo');
    expect(calls[0]!.input).toMatchObject({ language: 'vi' });
    expect(typeof calls[0]!.input.audio).toBe('string');
  });

  it('refuses viewers, tiny and oversize audio, and explains a missing or failing model', async () => {
    const ok = testEnv({ AI: { run: async () => ({ text: 'x' }) } } as Partial<Env>);
    await expect(transcribe(ctxOf(ok, VIEWER), audio(4000))).rejects.toMatchObject({ status: 403 });
    await expect(transcribe(ctxOf(ok, OWNER), audio(10))).rejects.toMatchObject({ code: 'INVALID' });
    await expect(transcribe(ctxOf(ok, OWNER), audio(7 * 1024 * 1024))).rejects.toMatchObject({ code: 'INVALID' });
    await expect(transcribe(ctxOf(testEnv(), OWNER), audio(4000))).rejects.toMatchObject({ code: 'STT_OFF' });
    const down = testEnv({ AI: { run: async () => { throw new Error('boom'); } } } as Partial<Env>);
    await expect(transcribe(ctxOf(down, OWNER), audio(4000))).rejects.toMatchObject({ code: 'STT_FAILED' });
  });

  it('encodes 16 kHz mono 16-bit WAV', async () => {
    const wav = new DataView(await encodeWav(new Float32Array([0, 1, -1, 0.5])).arrayBuffer());
    const tag = (at: number) => String.fromCharCode(...[0, 1, 2, 3].map((i) => wav.getUint8(at + i)));
    expect([tag(0), tag(8), tag(36)]).toEqual(['RIFF', 'WAVE', 'data']);
    expect([wav.getUint16(22, true), wav.getUint32(24, true), wav.getUint16(34, true), wav.getUint32(40, true)]).toEqual([1, 16000, 16, 8]);
    expect([wav.getInt16(46, true), wav.getInt16(48, true)]).toEqual([32767, -32768]);
  });
});

describe('Whisper hallucinations (RT-0282)', () => {
  it('drops a video outro heard in silence and keeps real speech', async () => {
    const said = (text: string) => testEnv({ AI: { run: async () => ({ text }) } } as Partial<Env>);
    const outro = 'Hãy subscribe cho kênh La La School Để không bỏ lỡ những video hấp dẫn';
    expect(await transcribe(ctxOf(said(outro), PARTNER), audio(4000))).toEqual({ text: '' });
    expect(await transcribe(ctxOf(said('Cảm ơn các bạn đã theo dõi'), PARTNER), audio(4000))).toEqual({ text: '' });
    expect(await transcribe(ctxOf(said('Bộ lọc dự án không giữ lựa chọn sau khi tải lại trang'), PARTNER), audio(4000)))
      .toEqual({ text: 'Bộ lọc dự án không giữ lựa chọn sau khi tải lại trang' });
  });
});
