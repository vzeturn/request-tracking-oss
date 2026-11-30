import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { errorText } from '../components/ui';
import { micErrorText } from './micError';
import { toWav16k } from './wav';


/**
 * One spoken turn for the voice intake (RT-0270). The microphone is always offered when the browser has one: the turn
 * is always recorded (MediaRecorder) and, where the browser can, also dictated live (Web Speech, vi-VN). On stop the
 * live text is used — the final words or, as Safari often only gives, the last interim ones; when nothing was
 * recognised but someone spoke, the recording goes to the server (Workers AI Whisper). An AnalyserNode drives the level
 * meter and the silence auto-stop.
 */

export type VoicePhase = 'idle' | 'listening' | 'transcribing';

interface Recognition {
  lang: string; interimResults: boolean; continuous: boolean;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void; stop: () => void; abort: () => void;
}
type RecognitionCtor = new () => Recognition;
const recognizer = (): RecognitionCtor | null => {
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
};

/** Silence after speech that ends the turn, silence before any speech that gives up, longest turn. */
export const SILENCE_MS = 1500;
export const NO_SPEECH_MS = 7000;
export const MAX_MS = 90_000;
/** RMS level (0..1) counted as speech. */
const SPEECH_LEVEL = 0.04;

export interface Voice {
  /** A microphone API exists (the button is shown); false only on very old browsers or insecure pages. */
  available: boolean;
  phase: VoicePhase;
  /** Words recognised live in this turn. */
  heard: string;
  /** Milliseconds since the turn started. */
  elapsed: number;
  error: string;
  /** Latest input level 0..1, read every frame by the meter (no re-render per frame). */
  levelRef: React.MutableRefObject<number>;
  start: (onText: (text: string) => void) => Promise<void>;
  /** Ends the turn and sends what was said. */
  finish: () => void;
  /** Ends the turn and drops it. */
  cancel: () => void;
}

interface Turn {
  stream: MediaStream; audio: AudioContext; recorder: MediaRecorder | null; chunks: Blob[];
  recognition: Recognition | null; finals: string; interim: string; spoke: boolean;
  startedAt: number; lastVoiceAt: number; frame: number; timer: number; cancelled: boolean; ending: boolean;
  onText: (text: string) => void;
}

export function useVoice(): Voice {
  const [phase, setPhase] = useState<VoicePhase>('idle');
  const [heard, setHeard] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState('');
  const levelRef = useRef(0);
  const turn = useRef<Turn | null>(null);
  const available = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;

  const release = (t: Turn) => {
    cancelAnimationFrame(t.frame);
    window.clearInterval(t.timer);
    t.stream.getTracks().forEach((track) => track.stop());
    void t.audio.close().catch(() => undefined);
    levelRef.current = 0;
  };

  const end = useCallback((cancel: boolean) => {
    const t = turn.current;
    if (!t || t.ending) return;
    t.ending = true;
    t.cancelled = cancel;
    try { if (cancel) t.recognition?.abort(); else t.recognition?.stop(); } catch { /* recognition already ended */ }
    if (t.recorder && t.recorder.state !== 'inactive') t.recorder.stop();
    else void settle(t);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Runs once the recorder has flushed: picks the text or asks the server for it. */
  const settle = async (t: Turn) => {
    release(t);
    if (turn.current === t) turn.current = null;
    if (t.cancelled) { setPhase('idle'); setHeard(''); return; }
    const live = (t.finals.trim() || t.interim.trim()).replace(/\s+/g, ' ');
    if (live) { setPhase('idle'); setHeard(''); t.onText(live); return; }
    if (!t.spoke || t.chunks.length === 0) {
      setPhase('idle');
      setHeard('');
      setError('Không nghe thấy tiếng nói. Hãy nói gần micro hơn rồi bấm micro lại.');
      return;
    }
    setPhase('transcribing');
    try {
      const wav = await toWav16k(new Blob(t.chunks, { type: t.recorder?.mimeType || 'audio/webm' }));
      const { text } = await api.transcribe(wav);
      if (text.trim()) t.onText(text.trim());
      else setError('Chưa nghe rõ nội dung. Hãy nói lại chậm và rõ hơn, hoặc gõ chữ.');
    } catch (e) {
      setError(errorText(e));
    } finally { setPhase('idle'); setHeard(''); }
  };

  const start = useCallback(async (onText: (text: string) => void) => {
    if (turn.current) return;
    setError('');
    setHeard('');
    setElapsed(0);
    if (!available) { setError('Trình duyệt này không cho dùng micro. Hãy mở trang bằng Chrome, Edge, Safari hoặc Firefox bản mới.'); return; }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (e) { setError(micErrorText(e)); return; }
    const AudioCtor = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const audio = new AudioCtor();
    const analyser = audio.createAnalyser();
    analyser.fftSize = 1024;
    audio.createMediaStreamSource(stream).connect(analyser);
    const now = performance.now();
    let recorder: MediaRecorder | null = null;
    try { recorder = typeof MediaRecorder !== 'undefined' ? new MediaRecorder(stream) : null; } catch { recorder = null; }
    const t: Turn = {
      stream, audio, recorder, chunks: [], recognition: null, finals: '', interim: '', spoke: false,
      startedAt: now, lastVoiceAt: now, frame: 0, timer: 0, cancelled: false, ending: false, onText,
    };
    turn.current = t;
    if (recorder) {
      recorder.ondataavailable = (event) => { if (event.data.size > 0) t.chunks.push(event.data); };
      recorder.onstop = () => { void settle(t); };
      recorder.start(250);
    }
    const Recognizer = recognizer();
    if (Recognizer) {
      const r = new Recognizer();
      r.lang = 'vi-VN';
      r.interimResults = true;
      r.continuous = true;
      r.onresult = (event) => {
        let finals = '';
        let interim = '';
        for (let i = 0; i < event.results.length; i++) {
          const piece = event.results[i]![0]!.transcript;
          if (event.results[i]!.isFinal) finals += `${piece} `; else interim += `${piece} `;
        }
        t.finals = finals;
        t.interim = interim;
        t.spoke = true;
        t.lastVoiceAt = performance.now();
        setHeard(`${finals}${interim}`.trim());
      };
      // Live dictation is a bonus: when it fails the recording still goes to the server.
      r.onerror = () => { t.recognition = null; };
      r.onend = () => { t.recognition = null; };
      t.recognition = r;
      try { r.start(); } catch { t.recognition = null; }
    }
    const samples = new Float32Array(analyser.fftSize);
    const tick = () => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const s of samples) sum += s * s;
      const level = Math.min(1, Math.sqrt(sum / samples.length) * 4);
      levelRef.current = level;
      const at = performance.now();
      if (level > SPEECH_LEVEL) { t.spoke = true; t.lastVoiceAt = at; }
      if (t.spoke && at - t.lastVoiceAt > SILENCE_MS) { end(false); return; }
      if (!t.spoke && at - t.startedAt > NO_SPEECH_MS) { end(false); return; }
      if (at - t.startedAt > MAX_MS) { end(false); return; }
      t.frame = requestAnimationFrame(tick);
    };
    t.frame = requestAnimationFrame(tick);
    t.timer = window.setInterval(() => setElapsed(performance.now() - t.startedAt), 250);
    setPhase('listening');
  }, [available, end]);

  useEffect(() => () => { const t = turn.current; if (t) { t.cancelled = true; t.recognition?.abort(); release(t); turn.current = null; } }, []);

  return { available, phase, heard, elapsed, error, levelRef, start, finish: () => end(false), cancel: () => end(true) };
}
