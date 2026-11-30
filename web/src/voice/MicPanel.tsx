import { useEffect, useRef } from 'react';
import type { Voice } from './useVoice';
import { Bi } from '../i18n/Bi';
import { both } from '../i18n';

/** mm:ss of a duration in milliseconds. */
export const clock = (ms: number): string => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

const BARS = 24;

/** Bars that follow the real input level; written straight to the DOM every frame, so React does not re-render. */
function Meter({ levelRef, on }: { levelRef: Voice['levelRef']; on: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!on) return undefined;
    const history = new Array<number>(BARS).fill(0);
    let frame = 0;
    const draw = () => {
      history.shift();
      history.push(levelRef.current);
      const bars = box.current?.children;
      if (bars) for (let i = 0; i < bars.length; i++) (bars[i] as HTMLElement).style.transform = `scaleY(${0.08 + history[i]! * 0.92})`;
      box.current?.parentElement?.style.setProperty('--level', String(levelRef.current));
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [on, levelRef]);
  return <div className="voice-meter" ref={box} aria-hidden="true">{Array.from({ length: BARS }, (_, i) => <i key={i} />)}</div>;
}

export type Busy = 'none' | 'thinking' | 'speaking';

/** The big microphone, its state line and the live words; Xong / Huỷ while listening. */
export function MicPanel({ voice, busy, onStart }: { voice: Voice; busy: Busy; onStart: () => void }) {
  const listening = voice.phase === 'listening';
  const status = <Bi k={listening ? 'mic.listening' : voice.phase === 'transcribing' ? 'mic.transcribing'
    : busy === 'thinking' ? 'mic.thinking' : busy === 'speaking' ? 'mic.speaking' : 'mic.idle'} vars={{ clock: clock(voice.elapsed) }} />;
  const blocked = voice.phase === 'transcribing' || busy === 'thinking';
  return (
    <div className={`voice-mic${listening ? ' on' : ''}`}>
      <button type="button" className="mic big" onClick={listening ? voice.finish : onStart} disabled={blocked || !voice.available}
        aria-pressed={listening} aria-label={both(listening ? 'mic.stop' : 'mic.start')}>
        <svg viewBox="0 0 24 24" width="32" height="32" aria-hidden="true"><path fill="currentColor" d="M12 15a3 3 0 0 0 3-3V6a3 3 0 1 0-6 0v6a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-2.08A7 7 0 0 0 19 12h-2Z" /></svg>
      </button>
      <Meter levelRef={voice.levelRef} on={listening} />
      <p className="voice-status" role="status" aria-live="polite">
        {(blocked || busy === 'speaking') && <span className="voice-spin" aria-hidden="true" />}{status}
      </p>
      {listening && (
        <div className="voice-actions">
          <button type="button" className="btn sm primary" onClick={voice.finish}><Bi k="mic.done" /></button>
          <button type="button" className="btn sm ghost" onClick={voice.cancel}><Bi k="btn.cancel" /></button>
        </div>
      )}
      {!voice.available && <p className="muted small"><Bi k="mic.none" /></p>}
    </div>
  );
}
