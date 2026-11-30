import { Fragment, type ReactNode } from 'react';
import { Icon } from './Icon';

/**
 * "ai" is also Vietnamese for "who", so the assistant is never written as a bare word: it is a small framed mark with
 * a sparkle, read aloud as "trí tuệ nhân tạo".
 */
export function AiMark() {
  return (
    <abbr className="ai-mark" title="Trí tuệ nhân tạo (AI)">
      <Icon name="sparkle" size={11} />AI
    </abbr>
  );
}

/** Renders text with every standalone "AI" as the framed mark; text without it comes back unchanged. */
export function withAi(text: string): ReactNode {
  const parts = text.split(/\bAI\b/);
  if (parts.length === 1) return text;
  return parts.map((part, index) => (
    <Fragment key={index}>{index > 0 && <AiMark />}{part}</Fragment>
  ));
}
