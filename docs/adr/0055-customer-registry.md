# ADR 0055 — One customer registry in RT that every project follows

Date: 2026-11-20 · Status: accepted (RT-0321)

## Context

The same customer appears in several projects under different names and with partial, diverging facts: Blue Bay
Resort is the Check-In tenant `blue-bay-resort`, the PDA Order tenant `bluebay` ("Blue Bay"), "BLUE BAY BAY" in a Spa
request and "Blue Bay" in DevLibrary notes. Each project keeps its own address, phone and contact list, and requests
in RT carry only a free tenant id per project (RT-0271). The owner asked for one channel that holds detailed customer
information, that projects follow, and that AI fills in when a customer is created.

## Decision

1. RT is the single source of truth for who a customer is. Table `customers` (id = stable slug from the canonical name,
   name, org, aliases, status draft/confirmed, `profile` JSON, `sources` JSON) and `customer_links` (project_id,
   tenant_id → customer_id). One customer per tenant; a customer has tenants in many projects.
2. The profile is a closed list of business fields (legal name, brand, kind, tax code, address, province, country,
   website, booking link, phones, e-mails, languages, social, work contacts, properties/outlets, rooms, stars, summary,
   notes). Unknown fields are refused so a typo never disappears. No identity numbers, guest data or secrets: work
   contacts only, which is the minimum the projects need (Law on Personal Data Protection 2025, purpose limitation).
3. Every field carries its source and a confidence (confirmed / high / low) with who wrote it and when. Owner facts are
   confirmed; AI facts default to high when the source is the customer's own site or a project's data, low otherwise.
   An AI-created customer starts as draft until the owner confirms it.
4. Channel = the RT MCP (`list_customers`, `get_customer`, `save_customer`, `link_customer_tenant`). Project sessions
   and the hub's ops agent read the profile there instead of keeping their own copy; partners see only customers of
   their organisation, read-only. Owner-only customers use org "".
5. AI enrichment on create (slice S2): the agent creating a customer looks it up (official site, booking pages, maps,
   business register) and saves every field with its source; the hub's own enrichment runs within the hub AI budget.

## Consequences

- Projects keep their tenant ids; the link maps them, so no project has to rename anything to join.
- Renaming a customer is one write; projects that show the name read it from the registry or are updated from it.
- A project that pushes its tenants automatically (sync job) is a later step; until then the AI links tenants when it
  creates or meets them.
