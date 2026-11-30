# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use GitHub's private reporting instead: the **Security** tab
of this repository, then **Report a vulnerability**. Say what is affected, how to reproduce it and what an attacker
gains. You get an answer within 7 days; a fix or a mitigation plan follows as fast as the severity asks.

## Scope

The code in this repository: the Worker (`src/`), the web app (`web/`), the scripts and the deployment templates.
A deployment someone else runs from this code is theirs to secure: report it to them.

## Supported versions

Only the latest commit of the default branch is supported.

## For operators

Secrets never belong in the repository: deployment values live in a private overlay and in Worker secrets
(`docs/DEPLOY-CONFIG.md`). Rotate a credential at once when it may have leaked; removing it from git is not enough.
