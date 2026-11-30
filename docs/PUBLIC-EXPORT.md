# Public export

The public repository is a **copy without history** of this one (RT-1541): the private history names partners,
customers and infrastructure, so it is never pushed anywhere public. `scripts/public-export.mjs` writes that copy.

```sh
node scripts/public-export.mjs --check                  # scan only: is every private name rewritten?
node scripts/public-export.mjs --out ../rt-public        # write the copy (the directory must be empty and outside the repo)
node scripts/public-export.mjs --out ../rt-public --init-git   # ... and make its single first commit
```

What it does, per tracked file:

1. Leaves it out when `public-export.config.jsonc` (committed) or the private map excludes its path.
2. Rewrites its path and, for text files, its content with the rules of the private map. Binary files are copied as
   they are (`--list-binary` prints them so a person can look at each image once).
3. Scans the result for the forbidden names of the private map. One name left = exit 1, nothing may be published.

It also writes an MIT `LICENSE` for the `license_holder` of the map when the tree has none.

## The private map

`deploy/secrets/public-export.map.jsonc` (git-ignored; `RT_PUBLIC_EXPORT_MAP_FILE` points elsewhere). It is private
because it lists exactly the names that must not leak. Shape:

```jsonc
{
  "license_holder": "Sample Co",
  "exclude": ["deploy/some-private-stack/**"],
  "replace": [
    ["ShopCo", "", "SampleCo"],              // [regex, flags, replacement], applied in order
    { "stem": "brandx", "to": "sample" }     // brandx / Brandx / BRANDX wherever they appear, also inside identifiers
  ],
  "forbidden": ["brandx", "shopco"]          // case-insensitive regexes the copy must not contain
}
```

Put the specific rules first (e-mail addresses, domains, mixed-case product names), stems after them. Add every
customer name, cloud account id and personal address to `forbidden` even when a rule already rewrites it: the scan is
what proves the copy is clean.

## Before publishing

1. `node scripts/public-export.mjs --out <dir>` exits 0.
2. In `<dir>` (written with `--init-git`: some tests ask git for the tracked files): `pnpm install && pnpm typecheck && pnpm test`
   are green. Rules that rename an identifier must keep the code consistent, in every spelling the code derives
   (`brand-x`, `BRAND_X`, `BrandX`), and a replacement should sort where the original did: tests compare sorted ids.
   `test/goldenGate.test.ts` alone may fail: `eval/golden-pass.json` holds hashes of the private files; run the golden
   set in the copy to renew it.
3. `gitleaks dir <dir>` shows only test fixtures.
4. Look at the binary files once.
5. The owner confirms; only then is `<dir>` pushed to the public remote.

## Publishing and later updates

The first release was pushed on 2026-11-30 after the owner's confirmation (RT-1541), as a new repository with one
commit; this private repository keeps its history and stays private. Later updates go out as one new commit each:

```sh
scripts/public-publish.sh <public remote url> --dry-run    # verify the export, show what would change
scripts/public-publish.sh <public remote url>              # ... and push it
```

The script runs `public-verify` first and refuses a dirty tree. The commit message says only "Sync with upstream
(date)": never copy private commit subjects (they name requests and partners) into the public history. The remote may
also come from `RT_PUBLIC_REMOTE`.

## CI and repository settings of the public copy

GitHub-hosted standard runners cost nothing on a public repository, so the copy runs CI; this private repository keeps
Actions switched off (repository setting) and checks locally, so the same workflow files are inert here.

- `.github/workflows/ci.yml`: install, typecheck, lint, build, tests (without `test/goldenGate.test.ts`) on every push
  to `main` and every pull request. Read-only token, no secrets, actions pinned to a commit, no `pull_request_target`.
- `.github/workflows/dependency-review.yml`: a pull request may not add a dependency with a known high vulnerability.
- `.github/dependabot.yml` is for this repository only (excluded from the copy): the copy's tree is replaced on every
  sync, so updates land here and reach the copy with the next publish.
- Settings of the copy (set once through the API, not in files): secret scanning with push protection, Dependabot
  alerts, CodeQL default setup, private vulnerability reporting, read-only default workflow token, workflows of
  outside contributors wait for approval, a ruleset on `main` (no force-push, no deletion, pull requests need the
  `check` job; the repository admin bypasses it for `public-publish.sh`).
- A pull request on the copy is never merged there: apply it here, publish, then close it with the sync commit
  (`CONTRIBUTING.md`).

Deployment values (account, routes, database ids, bindings) are not in the repo at all: see `docs/DEPLOY-CONFIG.md`.
