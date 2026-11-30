# 0002 — UI uses the hubsite.example "Đêm Hội An" design language

Status: Accepted (2026-11-17)

## Context
The first draft used ad-hoc tokens, then a proposal based on the Acme PMS design system. The owner chose
the hubsite.example design language instead, since the tracker lives on that domain.

## Decision
Adopt "Đêm Hội An" as documented in StorePos `hub/design/DESIGN.md` and used on the live hubsite.example landing
page: dusk-violet canvas, glass surfaces with hairlines, one gold→lantern primary action per view, mono
uppercase eyebrows, Be Vietnam Pro + JetBrains Mono, light "Bình minh" and dark "Hoàng hôn" themes.
Tokens are in `web/src/tokens.css`; components reference semantic roles only.

## Consequences
The earlier canvas mock-ups (Acme PMS look) are obsolete. Changes to the hubsite.example language are copied
here by hand; there is no shared package yet.

## Update 2026-11-18 — v2: motifs and icons
Hội An is carried by motifs, not only colour (`web/src/hoian.css`): lit lantern as brand mark, a lantern garland in
the sidebar, lanterns as stepper stages, a yin-yang roof-tile rule under every screen title, and the Hoài river's
reflected lantern light along the bottom of the canvas (all decorative, aria-hidden, still under reduced motion).
Statuses and attributes are icons with one shared tooltip layer (`TipLayer`, `data-tip`) plus aria-labels; the
status model itself is ADR 0013.
