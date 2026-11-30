import type { FormEvent } from 'react';

const NATIVE = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('field-sizing', 'content');

/** Fallback for browsers without `field-sizing: content`: grow a textarea to its content, up to the CSS max-height. */
export function autosize(target: HTMLTextAreaElement | null): void {
  if (!target || NATIVE) return;
  target.style.height = 'auto';
  target.style.height = `${target.scrollHeight + 2}px`;
}

export const autosizeInput = (event: FormEvent<HTMLTextAreaElement>): void => autosize(event.currentTarget);
