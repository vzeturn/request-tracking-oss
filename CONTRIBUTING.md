# Contributing

Thanks for looking into Request Tracking.

## Run it locally

```sh
pnpm install
pnpm setup:local     # local database with sample data
pnpm dev:local
```

`docs/RUNBOOK.md` lists every routine command.

## Before you open a pull request

```sh
pnpm typecheck
pnpm lint
pnpm test            # or the test files of what you changed
```

- Small pull requests, one concern each; [Conventional Commits](https://www.conventionalcommits.org/) in the title.
- A behaviour change comes with a test. Files stay under 800 lines.
- No secrets, account ids, host names of a real deployment or personal data in code, tests, fixtures or screenshots.
- Services (`src/services`) do not import routes or adapters; ESLint enforces the layering.

## How changes land

This repository is a published copy of an upstream tree and is synced as whole commits. An accepted pull request is
applied upstream by a maintainer and appears here with the next sync, credited to you in the commit message; the pull
request is then closed with a link to that commit.

## Security

See [SECURITY.md](SECURITY.md): report vulnerabilities privately, never in an issue.
