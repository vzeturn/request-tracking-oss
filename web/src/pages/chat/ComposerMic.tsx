import { useEffect } from 'react';
import type { Voice } from '../../voice/useVoice';
import { Bi } from '../../i18n/Bi';
import { both } from '../../i18n';

/** m:ss of a duration in milliseconds. */
const clock = (ms: number): string => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

/** The composer's microphone (RT-1690): press to speak, press again to stop; the words land in the text box. */
export function MicButton({ voice, disabled, onStart }: { voice: Voice; disabled: boolean; onStart: () => void }) {
  if (!voice.available) return null;
  const listening = voice.phase === 'listening';
  return (
    <button type="button" className={`chat-clip chat-mic${listening ? ' on' : ''}`} onClick={listening ? voice.finish : onStart}
      disabled={disabled || voice.phase === 'transcribing'} aria-pressed={listening}
      aria-label={both(listening ? 'chat.micStop' : 'chat.micStart')} title={both(listening ? 'chat.micStop' : 'chat.micStart')}>
      <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 15a3 3 0 0 0 3-3V6a3 3 0 1 0-6 0v6a3 3 0 0 0 3 3Zm-6-3a6 6 0 0 0 12 0M12 18v3" />
      </svg>
    </button>
  );
}

/**
 * What the microphone is doing, under the input: listening (clock, the words heard so far, Xong / Huỷ; Esc drops the
 * recording), turning speech into text, or why it failed. The clock and the live words stay out of the live region so a
 * screen reader hears the state once, not every tick.
 */
export function MicStatus({ voice, landed }: { voice: Voice; landed: boolean }) {
  const listening = voice.phase === 'listening';
  const { cancel } = voice;
  useEffect(() => {
    if (!listening) return undefined;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); cancel(); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [listening, cancel]);
  return (
    <>
      {listening && (
        <div className="chat-mic-row">
          <span className="chat-mic-dot" aria-hidden="true" />
          <p role="status"><Bi k="chat.micListening" /></p>
          <span className="chat-mic-clock" aria-hidden="true">{clock(voice.elapsed)}</span>
          <span className="chat-mic-actions">
            <button type="button" className="btn sm primary" onClick={voice.finish}><Bi k="chat.micDone" /></button>
            <button type="button" className="btn sm ghost" onClick={voice.cancel}><Bi k="btn.cancel" /></button>
          </span>
          {voice.heard && <p className="chat-mic-heard" aria-hidden="true">{voice.heard}</p>}
        </div>
      )}
      {voice.phase === 'transcribing' && (
        <div className="chat-mic-row"><span className="voice-spin" aria-hidden="true" /><p role="status"><Bi k="chat.micTranscribing" /></p></div>
      )}
      {voice.phase === 'idle' && landed && !voice.error && <p className="muted small chat-mic-note" role="status"><Bi k="chat.micLanded" /></p>}
      {voice.error && voice.phase === 'idle' && <p className="err small chat-mic-note" role="alert">{voice.error}</p>}
    </>
  );
}
