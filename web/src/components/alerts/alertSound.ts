/**
 * The high-risk owner alert's sound (RT-0866): two short tones made with WebAudio, no file and no library. Off when the
 * owner switched it off on this device (Device page). A browser that blocks audio before a tap simply stays silent.
 */
const KEY = 'rt.alertSound';

export function alertSoundOn(): boolean {
  try { return localStorage.getItem(KEY) !== 'off'; } catch { return true; }
}

export function setAlertSound(on: boolean): void {
  try { localStorage.setItem(KEY, on ? 'on' : 'off'); } catch (error) { console.warn('alert sound: cannot save the setting', error); }
}

export function playAlertTone(): void {
  if (!alertSoundOn()) return;
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return;
  try {
    const audio = new Ctor();
    const tone = (freq: number, start: number) => {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, audio.currentTime + start);
      gain.gain.exponentialRampToValueAtTime(0.18, audio.currentTime + start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + start + 0.22);
      osc.connect(gain).connect(audio.destination);
      osc.start(audio.currentTime + start);
      osc.stop(audio.currentTime + start + 0.25);
    };
    tone(880, 0);
    tone(1175, 0.26);
    window.setTimeout(() => { void audio.close(); }, 900);
  } catch (error) {
    console.warn('alert sound: cannot play', error);
  }
}
