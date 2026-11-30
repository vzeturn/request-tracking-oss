# ADR 0107: Org-level grants, hub self-supplies

Status: accepted (2026-11-22, RT-0704)

## Context
Every permission ask was filed per project, so sibling projects of one organisation asked again and a session waited on a
grant request even when the hub already held the key.

## Decision
1. `request_imac_access` is answered at org scope. First the hub supplies by itself (`orgGrant.ts`): each missing item that
   is a secret name some kit holds (or a Fly deploy token mintable from `FLY_ORG_TOKEN`) is copied into the asking
   project's kit and into every active sibling project of the org that has a kit. Nothing is filed, nobody is asked.
2. What is left becomes one grant request (approved, cloud or iMac may take it). A grant request of the org for the same
   permission is reused while open and answers at once once delivered (`orgGrantFor`).
3. Audit: an `org_grant` event on the stuck request names keys and projects, never values.

## Safety guards (unchanged)
`sourceOf` still refuses `VAULT_*`, hub-only Access tokens and `RT_INSPECT_TOKEN`; physical-machine asks skip self-supply;
no secret is printed or committed; destructive or paid steps still go to the owner.
