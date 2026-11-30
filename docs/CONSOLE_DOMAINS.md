# Platform console domains (RT-0238)

Owner rule (2026-11-19): every Acme platform console lives at **`<app>.vendor.example`** — no `-admin` names.

| App | Console host | Origin today |
|---|---|---|
| Check-In | `checkin.vendor.example` | Fly `arrival.pms.id.vn` (the old on-prem "MM checkin" behind a tunnel is retired) |
| E-Invoice | `einvoice.vendor.example` | Fly `app-einvoice` |
| Spa Membership | `spa.vendor.example` | Worker `demospa-admin` |
| PMS | `pms.vendor.example` | Worker `sea-pms-demo-edge` |
| PDA Order | `pda.vendor.example` | Worker `app-padorder-edge` |

## How a host is wired

`vendor.example` is in Hiệp's Cloudflare account; Access team `wnzapp`, the Workers and `pms.id.vn` are in the
someone account. An Access app cannot cover another account's zone, so the console names are **Cloudflare for SaaS
custom hostnames on `pms.id.vn`** (fallback origin `saas-fallback.pms.id.vn`).

1. Custom hostname `<app>.vendor.example` on zone `pms.id.vn`: Fly origin → `custom_origin_server` = the app's
   `pms.id.vn` host; Worker origin → no origin server, add a Workers route `<app>.vendor.example/*` on `pms.id.vn` in the
   repo's wrangler config. SSL method `http`, TLS ≥ 1.2.
2. Zone `vendor.example`: `CNAME <app> → saas-fallback.pms.id.vn` **DNS only** (a proxied record or the `*` wildcard
   keeps the hostname pending: "does not CNAME to this zone"), and `TXT _cf-custom-hostname.<app>` = ownership value.
3. Fly origins: `fly certs add <app>.vendor.example` and the `_acme-challenge` CNAME it asks for.
4. Access: add `<app>.vendor.example/<console path>` to the destinations of the app's **existing** Access app (aud and
   the "Acme superadmins" policy unchanged) — never a new Access app.
5. App code: the console host is `<app>.vendor.example`; machine paths (API, agent, webhook, MCP, installer) stay on
   the `pms.id.vn` host; browser pages on the old hosts (`pms.id.vn` console host and `<app>-admin.vendor.example`)
   302 to the new host (GET/HEAD only).
6. Check: `curl -sI https://<app>.vendor.example/<console path>` → 302 to `wnz0pp.0lou00l0r00000ss.0om`; a trusted
   device goes straight in; machine paths on the old host still answer.

## Retiring the `-admin` names

The `<app>-admin.vendor.example` names (live 2026-11-19 for one evening) are removed only after the app redirects them:
custom hostname, the `CNAME`/`TXT`/`_acme-challenge` records, the Access destinations, the Workers route and the Fly
cert. The hub's "Link tin cậy" follows the Access destinations on `ACCESS_CONSOLE_DOMAIN`, so it switches by itself.

## Sign-in through the hub (RT-0255, ADR 0047)

The console Access apps use the hub as identity provider ("Hub (rt.hubsite.example)", Generic OIDC) with instant auth, so a
device with a hub session — from `/login` or from a trust link — opens the console without an e-mail code. The links the
hub hands out are the bare host `https://<app>.vendor.example`; each console's home page sends a browser without a
console session through its SSO path by itself.
