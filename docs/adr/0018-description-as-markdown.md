# ADR 0018 — The description is Markdown, edited in a rich editor, with pictures as attachment references

Date: 2026-11-18 · Status: accepted

## Context
The owner asked for a description box that works like a word processor: paste screenshots, paste links, format text.
The description is read in many places besides the web app: Discord embeds, e-mail, the AI pre-review, MCP sessions.

## Decision
- **Storage stays text, as Markdown.** No HTML is stored. `plainText()` in `shared.ts` gives the readable form for
  Discord, previews and the length check (the minimum counts readable text only; the maximum is 20,000 characters).
- **Editor:** Tiptap 3 (StarterKit without underline, which Markdown cannot express; Image; Placeholder; Markdown),
  loaded lazily with the description step.
- **Pictures are attachments.** A pasted, dropped or picked picture is renamed `anh-<time>-<n>.<ext>`, joins the form's
  files (uploaded on save like any attachment) and is written as `![](att:<name>)`. Pictures copied from other sites or
  Word (`http:`, `file:`, `data:`) are not taken over: we never hot-link or embed foreign images.
- **Rendering:** marked (GFM, line breaks, so old plain text reads unchanged) then DOMPurify with a tag allowlist and
  a URL-scheme allowlist (`http(s)`, `mailto`, `att`). `att:` resolves to the request's own attachment of that name;
  a picture whose attachment was removed shows "Ảnh đã bị gỡ". Links open in a new tab with `noopener noreferrer`.

## Consequences
Every consumer keeps working on text; agents see `att:` names and fetch them with `get_attachment`. Removing an
attachment leaves a marker in the text rather than a broken image. Tables pasted from Word arrive as plain paragraphs
(no table support yet). The editor chunk is ~140 kB gzip, paid only on the form.
