# ADR 0161: The AI hub accepts what it can check, and asks the owner one tap for the rest

- Status: accepted (2026-11-28, RT-1521). Builds on ADR 0109 (owner mode), ADR 0156 (owner acceptance waiver and the
  acceptance sweep), ADR 0159 (acceptance UI runner and blocker page), RT-1440/1494 (auto evidence) and ADR 0160 (hub
  easy lane, re-run of failed AI checks).

## Context

The owner asked (28/11) to stop accepting deliveries by hand. The acceptance sweep (ADR 0156) already accepts a delivery
when every AI check line is met or waived by the owner, and records what blocks the rest. In practice most blocked
deliveries had only "needs evidence" lines the team gives (release id, watch after release, tests) while the hub itself
already holds that evidence (`collectEvidence`: PR/commit, deploy bundle, post-release watch, test report, work log), and
the owner ended up waiving them one by one. Owner holds of the AI check (`holdForOwner`) also left a note with no
options, so answering them meant opening the request and reading the table.

## Decision

The sweep hands every delivered request it cannot accept to `runSelfAccept` (`src/services/selfAccept.ts`, rules in the
pure `src/services/selfAcceptPlan.ts`), acting as the system actor "AI hub (tự nghiệm thu)":

1. **Skip / wait**: never on `owner_hold`; waits while the AI check is missing or has no verdict, while a question with
   options is out, and after it asked once for this delivery (a new delivery asks again). Setting `self_accept` = "off"
   switches it off (on by default).
2. **Evidence first**: when the gathered evidence is complete (every item but the AI check ok or not needed) and changed
   after the current AI check, it posts the evidence as a public comment and re-runs the AI check, once per delivery.
   The re-run follows the normal loop (ADR 0156: pass accepts, team gaps go back to the team at most twice, owner and
   partner gaps stay delivered).
3. **Plan per line** still not met: a line needs a person when it is about law, money or customer data (`sensitiveText`,
   same list the waiver refuses), the AI found it not met, only the partner or the owner can give it, it needs someone
   on site or a real device (`isSiteOnly`, `PHYSICAL`), or the gathered evidence is not complete. Any other line (a team
   evidence gap) the hub takes while owner mode runs. A `partner_check` is taken only when every line of it names the
   AI/hub as the checker, it is not sensitive or on site, and the AI check has a verdict. A partner reply after delivery
   or a failing stored check always needs a person.
4. **Accept** when nothing needs a person: each taken line is waived through `waiveAcceptance` (basis `owner_mode`,
   reason naming the evidence), then the request is accepted with the waiver note and a `self_accept_accepted` event.
5. **Ask** otherwise: the request stays delivered with `waiting_on = owner`, a note listing exactly the lines that need a
   person and why, and three options: "Nghiệm thu với bằng chứng hiện có" (accept now in the owner's name, waiving the
   lines still not met with the tap as the reason), "Mở lại cho nhóm bổ sung" (reopen), "Để tôi tự xem" (clear the
   question, keep it delivered, not asked again for this delivery). The owner is called once (`notify`, level action),
   and a `self_accept_asked` event is logged. `answerOption`/`answerText` accept this question on a delivered request;
   only the owner can answer it. The request page shows the question with the one-tap buttons.

## Consequences

- With owner mode on (until 29/11), a delivery whose only gaps are team evidence the hub holds closes without the owner.
  After owner mode ends the same deliveries get the one-tap question instead.
- The hub never accepts on its own a line about law, money or customer data, an `owner_hold` request, or a check only a
  person on site can make. The owner's tap can still accept them, as the owner in person.
- At most one extra AI check per delivery (the evidence re-run), under the existing budget and switch.
- No migration: events, settings and the existing waiting fields only.
