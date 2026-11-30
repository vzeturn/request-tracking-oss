# Console test access for cloud sessions (RT-0310, ADR 0054)

A cloud session (or the hub's acceptance assistant) can get through Cloudflare Access in front of a platform console
without a person's browser: each console's Access app has a **Service Auth** policy for a test service token that lives
only in that project's cloud kit.

## Tokens

| Project kit | Access app | Hosts covered | Token name in Cloudflare |
|---|---|---|---|
| `sea-pms` | Acme PMS console SSO | `pms.vendor.example` | `rt-cloud-test-sea-pms` |
| `acme-checkin` | Acme Check-In console | `checkin.vendor.example`, `arrival.pms.id.vn/api/platform/auth` | `rt-cloud-test-acme-checkin` |
| `pad-order` | Acme PDA Order console | `pda.vendor.example` | `rt-cloud-test-pad-order` |
| `spa-membership` | Acme Spa Membership console | `spa.vendor.example` | `rt-cloud-test-spa-membership` |
| `acme-einvoice` | Acme E-Invoice console SSO | `einvoice.vendor.example/sso` | `rt-cloud-test-acme-einvoice` |
| `harbor-membership` | Acme Membership console | `membership.vendor.example` | `rt-cloud-test-harbor-membership` |

- Kit names: `CF_ACCESS_TEST_CLIENT_ID`, `CF_ACCESS_TEST_CLIENT_SECRET`, `CF_ACCESS_TEST_EXPIRES_AT`.
- Lifetime 90 days (created 2026-11-20, expire 2027-02-18). Renew: create a new token with `duration: 2160h`, point the
  policy `RT cloud test service token (<project>)` at it, write the kit names with `set_cloud_kit` (merge), delete the old
  token.
- Each policy is a reusable `non_identity` policy holding only its own token, so one leaked token opens one console.
- Revoke at once: delete the token in Zero Trust → Access → Service credentials (or `DELETE
  /accounts/<id>/access/service_tokens/<token id>`).

## Use

```bash
curl -H "CF-Access-Client-Id: $CF_ACCESS_TEST_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_TEST_CLIENT_SECRET" \
  https://pda.vendor.example/
```

Playwright: `browser.newContext({ extraHTTPHeaders: { 'CF-Access-Client-Id': id, 'CF-Access-Client-Secret': secret } })`.
Cloudflare answers with the app page and sets `CF_Authorization`; the page itself still needs a console session.

## Signing in behind the console (ADR 0058)

The Access JWT of a service token carries no `email`. Each console maps it, by `common_name` = its test client id, to
one read-only test viewer account `rt-test-viewer@vendor.example` (owner's choice, RT-0310). A person's e-mail still
opens superadmin accounts only.

| Console | Settings (both or neither) | Viewer role | Code | Switch-on request |
|---|---|---|---|---|
| PMS | `ACCESS_TEST_CLIENT_ID`, `ACCESS_TEST_VIEWER_EMAIL` | `viewer` | SEA-PMS #591 | RT-0334 |
| Check-In | `Saas:Access:TestClientId`, `Saas:Access:TestViewerEmail` | `viewer` | SeaCheckin #148 | RT-0335 |
| PDA Order | `Platform:Access:TestClientId`, `Platform:Access:TestViewerEmail` | `viewer` | LGC-PadOrder #243 | RT-0336 |
| Spa | `Auth:CloudflareAccess:TestClientId`, `Auth:CloudflareAccess:TestViewerEmail` | `viewer` | SPA-MEMBERSHIP #274 | RT-0337 |
| E-Invoice | `EINV_ACCESS_TEST_CLIENT_ID`, `EINV_ACCESS_TEST_VIEWER_EMAIL` | `platform_viewer` | App-EINVOICE #105 | RT-0338 |

The test client id setting is the `CF_ACCESS_TEST_CLIENT_ID` of the project's kit; renewing the token means updating it.
Until a console's switch-on request is delivered, its token still stops at the sign-in screen.
