# 0139: Hub runs the verifier at deliver (RT-1050 B)

Status: accepted. Extends ADR 0127 (classification and gate).

- Context: the gate (C) only refused a partner_check whose group had a verifier; nothing ran it, so the agent had to and the request still waited.
- Decision: `autoVerify` (src/services/partnerGroups.ts) runs every http verifier of the project for the groups the steps fall into
  (`verifierRun.ts`: GET the https target, 2xx = pass, 10 s timeout, no redirects, evidence = status line, latency, sha256 of the first 64 KB).
  Passing groups drop their steps from partner_check and add the evidence to verification; no step left = the request closes.
  A failing or non-http (mcp, dl-agent) verifier refuses with 409 AUTO_CHECKABLE and how to call it. MCP `run_verifier` runs one by hand.
- Classification: legal/contract/personal-account words keep a step with the person; a bare "phê duyệt"/sign-off no longer does.
- Consequence: mcp and dl-agent verifiers are still called by the agent; running them from the worker needs a relay (not built).
