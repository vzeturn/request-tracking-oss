# ADR 0080: Golden set gates every AI model or prompt change

- Status: accepted (2026-11-21, RT-0506)
- Context: RT-0503 roadmap, leg 1 "Đi trước để dẫn đầu"

## Context

Four places in the hub let a model decide without a person in the loop: the pre-review (triage), the acceptance
check, the signal sweep's judge and the half-hourly health check. Models, prompts and routing (ADR 0064) change often;
until now nothing measured whether a change made these decisions better or worse.

## Decision

- `eval/golden/{triage,accept,signals,health}.json` hold at least 20 anonymised cases each, built from real requests,
  deliveries, console outputs and incidents with every customer, hotel and person name replaced. A test rejects any
  e-mail address or phone number in them.
- `pnpm eval:golden` runs the cases through the production prompt code (`composeTriageBrief`, `composeAcceptPrompt` + `ACCEPT_SYSTEM`,
  `judgeSignals`, `triageHealth`) on one model (default `claude-haiku-5-5`), prints a score per task and the cost in
  USD and VND, and keeps the raw result under `eval/results/` (gitignored).
- `eval/baseline.json` holds the floor per model and task, recorded as the mean of three runs. A change to a model,
  a prompt, a schema or the routing of these four jobs must run the set; a task that falls below its floor by more than
  one case's worth (100 / cases) fails the run (exit 1) and the change does not ship until the score is back.
- A change that raises a score records the new floor with `--write-baseline` in the same PR.

## Consequences

- A full check costs about 0.30 USD on Haiku (three runs of 86 cases); no new infrastructure.
- Scores are noisy by up to one case per run, hence the mean of three and the one-case tolerance.
- Images are not part of the cases: evidence is written into the delivery text, so the set does not measure reading
  screenshots.
