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

Deployment values (account, routes, database ids, bindings) are not in the repo at all: see `docs/DEPLOY-CONFIG.md`.
