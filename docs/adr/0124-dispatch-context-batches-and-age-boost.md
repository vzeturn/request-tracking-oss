# 0124. Dispatch: batches by shared context, a real scheduled wait, priority that rises with age (RT-1047)

Status: accepted (2026-11-24). Part of the 5-star dispatch roadmap, stage 3 (M2 + M3).

## Context
`dispatchBatch` took the next non-conflicting requests in queue order. The "scheduled" wait counted both an appointed
time and the note a cloud session's claim carries while it works (`DISPATCH_NOTE`), so measured delay was inflated.
Ordinary requests could wait behind a stream of new urgent ones.

## Decision
- **M3.** `pickByContext` (services/batches.ts) orders the joiners of a batch by what they share with the picked ones:
  same module of a declared work scope (weight 2), then same toolchain (weight 1); it keeps the no-conflict rule and
  adds estimated efforts (`estimate_hours`, else `batch_default_effort_minutes`) to at most `batch_effort_minutes`.
  A request over the budget still leads a batch alone. `BATCH_SIZE` stays 1, so today this only changes behaviour when
  the size is raised; the function is the place the rule lives.
- **M2, measurement.** A `scheduled` wait whose event starts with the dispatch note is `held`; the performance figures
  report it as `waiting.session`, and `waiting.scheduled` is only real appointments. Read both with `get_performance`.
- **M2, age.** The queue rank of a request is its priority (urgent 0 .. low 3) minus one step per
  `priority_age_boost_minutes` since approval (max 4 steps, 0 = off, default 240); ties go to the older one. The knob is
  the `dispatch_tuning` setting (`set_dispatch_tuning`), no deploy. It sits after the existing aged-work rule
  (`aged_minutes`), which still puts anything waiting longer than that first.

## Consequences
Old ordinary work overtakes new urgent work after about 8-12 hours of waiting at the default. Set the knob to 0 to restore
strict priority.
