# ADR 0088: The chat answers lookup questions from a context scoped to the person

Date: 2026-11-21 · Status: accepted · Request: RT-0579. Extends ADR 0063 (chat intake) and ADR 0084 (capability requests).

## Context
People ask the chat things like "hệ thống đã có mẫu hợp đồng chưa?" or "tính năng X nằm ở đâu?". Until now every turn was
steered toward a request draft, so a plain question became a request the team had to read and close. The owner asked
the assistant to answer such questions directly with accurate information and to file a request only when the person
really needs the team. The pre-review asked to pin down what the assistant may know and what it does when unsure.
Binding conditions from ADR 0063 stay: the model has no tools, chat text is data, a partner never sees another
organisation's data, and the chat can act only through `CHAT_ALLOWED_ACTIONS`.

## Decision
- **A new intent, not an action.** `answer` joins `CHAT_INTENTS`; it is NOT in `CHAT_ALLOWED_ACTIONS` and `classify`
  treats it like `clarify`: nothing is created and no pending action is stored. The reply carries the answer and the
  structured field `answer: { confidence: 'high' | 'low', sources: string[] }` names the context items it used. An
  answer turn never marks the draft ready; the draft flow continues on the next turn as before.
- **Knowledge scope** (`src/services/chatKnowledge.ts`), built by the server for this turn only:
  - for staff (owner, agents: the same check as `getKnowledge`), the knowledge summary (ADR 0017,
    `project_knowledge.summary`) of each active project in `listProjects(ctx)`; for a partner, only the project's
    public description, as `listProjects` already returns it to them. Summaries are internal (migration 0019) and never
    reach a partner's turn, not even for the model to paraphrase. Either text is clipped to 1,500 characters, items
    sharing words with the question first;
  - titles, codes, status and project name of requests in those projects whose titles share words with the question
    (at least two keywords, or the only one), statuses accepted / delivered / in progress / approved first, cancelled
    left out, at most 20 out of the 500 most recent; never descriptions, comments, people or e-mail addresses;
  - at most 20,000 characters in all. Each item has an id (`project:<id>` or `RT-0012`).
  The repository snapshot, triage notes, costs and other internal fields are never included. Matching folds case and
  diacritics on both sides (NFD, marks stripped, đ → d), so "mau hop dong" finds "Mẫu hợp đồng".
- **Organisation isolation.** Both queries join `projects` and add `p.org = ?` from `scopedOrg(ctx)` on top of the
  project ids from the person's own list, so an id passed from elsewhere cannot widen the scope. The owner (staff)
  sees every project. Tests assert on what the assistant receives.
- **Data, not instructions.** Items reach the model as `<context_item>` blocks on the last user message (earlier turns
  keep their cache); opening or closing `context_item` / `user_message` tags inside an item are neutralised and the
  attributes cannot leave their quotes. One sentence was added to the system prompt (answer from the given context
  only, cite ids, say "chưa chắc" otherwise); the anti-injection sentence and the RT-0581 capability sentence are
  unchanged.
- **When unsure.** The server drops every cited id that was not in this turn's context and then lowers the answer to
  `low`; no source left is `low` as well. A `low` reply always ends with a fixed note ("Mình chưa chắc … tạo yêu cầu để
  đội kiểm tra"), and the page shows a button "Tạo yêu cầu để đội kiểm tra" that sends one ordinary turn asking for a
  request. Sources are shown as chips linking to the project's request list or to the request, both of which the
  person can already open; the summary text itself is never sent to the browser.
- **Cost.** Only a turn that looks like a question (`?`, "đã có", "có … chưa", "ở đâu", "làm sao", "bao giờ", "is
  there", a leading "does/how/where…") gets the context: two indexed reads, no extra model call. Other turns are
  unchanged. The turn counts toward the same per-person turn limit and feature budget as any other.

## Consequences
- A partner's answers rest on project descriptions and request titles only, so they are thinner than the owner's; a
  question the descriptions do not cover gets an unsure answer and the request offer.
- The keyword match is lexical (accent-insensitive): a question in other words than the titles may find no request and gets an unsure
  answer that offers a request, which is the safe failure.
- Answer turns are recorded with outcome `answer` in `chat_turns`, so their share and cost can be measured.
