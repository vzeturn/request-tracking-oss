# ADR 0057 — Capability supply for every project

Date: 2026-11-20 · Status: accepted · Builds on: ADR 0051 (cloud kit as key source)

## Context

Cloud sessions stopped on missing keys or key files (a signing keystore for RT-0314, a product key for RT-0252). Each
case was parked as "[cần iMac]" or as a hub wait with no blocker, and someone had to notice it, find the key and patch
that one project's kit by hand. The owner asked for one mechanism for the whole system instead of fixes per project.

## Decision

- A session that lacks a key or key file calls `request_capability` (cloud pass tool too) with the name, why it is
  needed and a hint where it lives. Rows go to `capability_needs` (migration 0051); the request waits on `hub` with no
  blocker and a note starting `[chờ cấp năng lực]`. Values never pass through a need.
- The iMac watcher runs `agent/capability.py` each round over the open needs of all projects. Sources, in order:
  the registry `~/.config/rt-kits/sources.json`, the watcher's environment, the same name in another project's kit
  (secrets); the registry or a `$HOME` path in the hint, outside `.ssh`, `.gnupg`, keychains, `.claude`, `.aws`,
  `gh` config, at most 40 KB (files). A file is merged into the kit bundle, every other member copied raw (symlinks kept).
- `resolve_capability_need` (owner or `agent:imac` only): "supplied" clears the wait when no need of the request is left
  open, so the cloud dispatcher takes it again; "unavailable" asks the owner once with two options.
- `kit.py add-file <project> <bundle path> <file>` does the same bundle merge by hand.
- "[cần iMac]" stays only for work that needs the physical machine.

## Consequences

- A missing key is supplied in one watcher round when any source has it; the owner hears only about keys nobody has.
- A request text could ask for a sensitive file; the denied folders and the name deny list (`RT_INSPECT_TOKEN`) bound
  that, and every kit change stays in the kit log by name.
