import { useEffect, useRef, type ReactNode } from 'react';
import './MultiPick.css';

export interface PickOption { id: string; name: string }

interface MultiPickProps {
  label: ReactNode;
  options: readonly PickOption[];
  value: readonly string[];
  onChange: (next: string[]) => void;
  /** Shown on the closed control when nothing is chosen. */
  empty: string;
}

/**
 * A dropdown that picks several entries: a disclosure with one checkbox per option, native keyboard handling.
 * A chosen id the options no longer list stays shown, so saving never drops it silently.
 */
export function MultiPick({ label, options, value, onChange, empty }: MultiPickProps) {
  const box = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const close = (event: PointerEvent) => {
      if (box.current?.open && !box.current.contains(event.target as Node)) box.current.open = false;
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, []);
  const known = new Set(options.map((o) => o.id));
  const all = [...options, ...value.filter((id) => !known.has(id)).map((id) => ({ id, name: id }))];
  const chosen = value.map((id) => all.find((o) => o.id === id)?.name ?? id);
  const toggle = (id: string) => onChange(value.includes(id) ? value.filter((x) => x !== id) : [...value, id]);
  return (
    <div className="pick">
      <span className="pick-label">{label}</span>
      <details ref={box}>
        <summary className={chosen.length ? undefined : 'pick-empty'}>{chosen.length ? chosen.join(', ') : empty}</summary>
        <ul className="pick-list">
          {all.map((o) => (
            <li key={o.id}>
              <label className="pick-opt">
                <input type="checkbox" checked={value.includes(o.id)} onChange={() => toggle(o.id)} />
                <span>{o.name}</span>
                {o.name !== o.id && <code>{o.id}</code>}
              </label>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}
