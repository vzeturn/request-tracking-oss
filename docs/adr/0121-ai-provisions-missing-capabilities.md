# ADR 0121: AI provisions missing capabilities instead of asking the owner

- Status: accepted (2026-11-24, owner order: "sau này không được chờ nữa mà AI HUB, CLOUD AI xử lý đảm nhiệm quyền luôn
  từ ban đầu"). Narrows ADR 0057 (capability supply) where a need no source has went to the owner.

## Context

RT-0781 and RT-0956 parked on the owner for keys the AI could have made itself. A cloud session asked
request_capability for HUB_MCP_ACCESS_CLIENT_ID/SECRET (a Cloudflare Access service token) and
PADORDER_STAGING_PGSTAT_RO_URL (a read-only staging DB role). The iMac supplier found no existing source, resolved the
needs `unavailable`, and `resolveCapabilityNeed` asked the owner. Yet the request-tracking kit holds CLOUDFLARE_API_TOKEN
and the pad-order kit holds FLY_API_TOKEN: both keys were within the AI's authority to create (RT-0416, RT-0451).

## Decision

- `request_capability` is for a key that already exists somewhere. A token, role or key of our own services that the
  admin keys in a kit can create (Cloudflare Access service token, Fly deploy token, a DB role, an API key in our
  consoles) is created by the session and stored with `set_cloud_kit` merge. Every brief and tool text says so.
- `resolveCapabilityNeed(…, 'unavailable')` no longer asks the owner. It marks the request `requires_imac` (the iMac
  holds every admin key), posts the decision card already decided ("AI tự tạo rồi ghi vào kit"), and sets a
  `scheduled` wait due in two minutes whose note tells the next session what to create and where to store it.
- The owner is asked only when the same need name of the same request comes back `unavailable` a second time (a true
  loop: the AI was told to create it and could not); the question says so.
- The iMac supplier (`agent/capability.py`) first checks the asking project's own kit (a session may have created the
  key already), and mints a Cloudflare Access service token for any `<BASE>_ACCESS_CLIENT_ID` / `_ACCESS_CLIENT_SECRET`
  no source has: `POST /accounts/{acct}/access/service_tokens` named `<project>:<BASE>`, 8760h, account from
  `CF_ACCESS_ACCOUNT_ID` or the first account where Access service tokens can be listed. Both halves go into the kit in
  one merge, because Cloudflare returns the secret once. Values are never logged.

## Consequences

- Missing keys of our own services no longer reach the owner; the cost is one extra iMac session per such need.
- A key the AI truly cannot make (a third-party product key, a partner's credential) still reaches the owner, after one
  failed provisioning round instead of at once.
- Minted Access service tokens expire after a year; renewal is a new need of the same name, which mints again.
