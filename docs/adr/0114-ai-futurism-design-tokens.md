# ADR 0114: "Quỹ đạo" design tokens for the AI-Futurism UI

Date: 2026-11-23 · Status: accepted · Request: RT-0863 · Supersedes the "Đêm Hội An" look (RT-0177) for colour, type and motion

## Context
The owner asked for a UI that reads as a tool from the future: less to read, fewer steps, smooth and light motion. The
"Đêm Hội An" look (lanterns, garland, river, warm gold, a serif display face) carried a lot of decoration, a third font
family and a few colours hard-coded in page sheets.

## Decision
- **Two-tier tokens in `web/src/tokens.css`.** Primitives (`--space-*` deep-space ramp, `--lumen-*` light ramp, `--cyan-*`,
  `--indigo-*`, `--violet-*`, status hues) are never used by components; components read role tokens only
  (`--color-canvas|surface|sunken|glass|glass-line|text|text-muted|border|hairline|accent|accent-text|on-accent|brand|focus`,
  status roles, `--gradient-accent`, `--gradient-aurora`, `--shadow-1|2|inset`, `--glow|glow-soft|glow-focus`,
  `--motion-fast|base|slow|stagger`, `--ease`, radius and spacing scales). Naming follows the W3C DTCG idea of role
  names. Legacy names (`--gold`, `--night`, `--fast`…) remain as aliases so older sheets keep working while they migrate.
- **Light and dark from one set of roles.** Light is the bare `:root`; dark redefines the same roles under
  `prefers-color-scheme: dark` (guarded by `:not([data-theme='light'])`) and under `[data-theme='dark']`, so the
  in-app toggle wins both ways.
- **One accent gradient, used sparingly**: the single primary action of a screen and AI marks/surfaces. Every screen
  keeps exactly one `.btn.primary`; secondary actions are plain or ghost buttons.
- **Frosted glass with a solid fallback**: `.card`, `.banner`, `.dialog`, `.kpi` are solid `--color-surface` and switch
  to `--color-glass` + `backdrop-filter` only inside `@supports`.
- **Type**: Be Vietnam Pro (full Vietnamese) for text and titles, JetBrains Mono for codes; Playfair Display is no
  longer loaded (two families).
- **Motion** in `web/src/motion.css`: 150–300 ms, short staggered entrance, View Transitions API for route changes
  (`components/ViewTransitions.tsx`, no animation library, only in-app sections, ≤ 300 ms hold); everything off under
  `prefers-reduced-motion`.
- Surfaces/controls restyle lives in `web/src/futurism.css`, loaded last; page sheets keep layout only.

## Consequences
- Page CSS must not introduce raw colours; shadows and glows come from tokens (the detail and timeline sheets were
  cleaned up). Alpha masks (`#000` in `mask`) are not colours and stay.
- Bundle: JS+CSS gzip +2.4 KB; total assets −62 KB (one font family fewer).
- The lantern SVG stays in `ui.tsx` for the "not invited" page; the garland and river layers are gone from the shell.
