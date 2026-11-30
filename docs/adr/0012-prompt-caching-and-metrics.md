# 0012 — Prompt caching to the limit, and measuring it

## Context
AI calls repeat large, identical prefixes (project brief, rules, project list). The Claude platform bills a cache read
at 0.1× the input price, a 5-minute write at 1.25× and a 1-hour write at 2×. Measured minimum cacheable prefix on
Haiku, Sonnet and Opus 5.5: between ~250 and ~550 tokens. Caches are per model.

## Decision
- Order every request static → dynamic (system, shared block, then the per-request part); never vary system, tools or
  schema between calls.
- Volume is about 5–7 requests a day, so entries expire before a second reader: a 1-hour write (2×) would lose money
  and even a 5-minute write (1.25×) pays back only on a read. Triage therefore caches its shared block only when two
  requests of the same project are read in the same cron run; intake (several turns within minutes) caches the
  project list.
- Intake puts a breakpoint on the last message, so turn N+1 reads turns 1..N from the cache.
- Every call is recorded in `ai_usage` with fresh/read/write tokens, real cost and the cost without caching; the
  "Chỉ số" page shows hit ratio and saving. A 90% saving is not a realistic target at this volume; the page shows what is actually saved.
- The Discord summary prompt (~245 tokens) is below the minimum and is not cached; it is cheap (Haiku) and left as is.

## Consequences
Saving is real only inside conversations and batches; the AI bill is a few cents a day. Model choice and short prompts matter more than hit ratio.
