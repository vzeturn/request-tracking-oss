/**
 * Prompt caching of the hub's repeated AI calls (RT-1689, ADR 0177). A stable system prompt goes as one text block
 * marked for the 5-minute ephemeral cache: a call within five minutes of the last one with the same prefix reads it at
 * 0.05-0.1x the input price (usage.ts). A prefix below the model's minimum cacheable length is simply not cached and
 * costs what it did before, so marking a short prompt is harmless. An empty prompt stays a plain string (the API
 * refuses an empty text block).
 */
export type CachedSystem = string | Array<{ type: 'text'; text: string; cache_control: { type: 'ephemeral' } }>;

export function cachedSystem(text: string): CachedSystem {
  if (!text.trim()) return text;
  return [{ type: 'text', text, cache_control: { type: 'ephemeral' } }];
}
