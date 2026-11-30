#!/usr/bin/env python3
"""UX quality ratchet (RT-0318, M1): accessibility and loading figures of the live hub, compared with a baseline.

  python3 scripts/ux_audit.py            measure every page in PAGES and fail (exit 1) when one got worse
  python3 scripts/ux_audit.py --runs 5   shots per page (default 3); loading figures are the median of the shots
  python3 scripts/ux_audit.py --update   measure and write the result as the new baseline (only after an improvement
                                         or an accepted change; say why in the commit)

Each page is shot through the inspection console's page_screenshot (test accounts, read-only session revoked right
after), which runs axe-core and reads the browser's performance entries in the page. Token: env RT_INSPECT_TOKEN or
deploy/secrets/RT_INSPECT_TOKEN. Run from the repo root.
"""

import argparse
import json
import os
import statistics
import sys
import urllib.request
from pathlib import Path

# The hub origin (RT-1541: the repo names no deployment); main() stops when it is not set.
HUB = os.environ.get("RT_HUB", "").rstrip("/")
BASELINE = Path("docs/ux-baseline.json")
# A stable, closed request with a long timeline, so the detail page has real content to measure.
REF = "RT-0275"
PAGES = [
    {
        "name": "list-owner-desktop",
        "args": {"role": "owner", "page": "list", "viewport": "desktop"},
    },
    {
        "name": "list-owner-mobile",
        "args": {"role": "owner", "page": "list", "viewport": "mobile"},
    },
    {
        "name": "request-owner-desktop",
        "args": {"role": "owner", "page": "request", "viewport": "desktop"},
    },
    {
        "name": "request-partner-mobile",
        "args": {"role": "partner", "page": "request", "viewport": "mobile"},
    },
    {
        "name": "form-partner-desktop",
        "args": {"role": "partner", "page": "form", "viewport": "desktop"},
    },
    {
        "name": "form-partner-mobile",
        "args": {"role": "partner", "page": "form", "viewport": "mobile"},
    },
    {
        "name": "library-partner-desktop",
        "args": {"role": "partner", "page": "library", "viewport": "desktop"},
    },
]
# Absolute targets (rules/web/performance.md) and the slack allowed against the baseline for run-to-run noise.
TARGET = {"lcp_ms": 2500, "cls": 0.1}
SLACK = {
    "lcp_ms": (1.3, 300),
    "fcp_ms": (1.3, 300),
    "cls": (1.0, 0.03),
    "script_kb": (1.05, 5),
}


def token() -> str:
    value = (
        os.environ.get("RT_INSPECT_TOKEN")
        or Path("deploy/secrets/RT_INSPECT_TOKEN").read_text().strip()
    )
    if not value:
        sys.exit("no inspect token")
    return value


def access_headers() -> dict:
    """The /mcp/inspect door needs a Cloudflare Access service token next to the Bearer (RT-0781, ADR 0111)."""
    client_id = os.environ.get("HUB_MCP_ACCESS_CLIENT_ID", "")
    client_secret = os.environ.get("HUB_MCP_ACCESS_CLIENT_SECRET", "")
    if not (client_id and client_secret):
        sys.exit("set HUB_MCP_ACCESS_CLIENT_ID and HUB_MCP_ACCESS_CLIENT_SECRET: /mcp/inspect needs an Access service token")
    return {"CF-Access-Client-Id": client_id, "CF-Access-Client-Secret": client_secret}


def shoot(args: dict) -> dict:
    body = json.dumps(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": "page_screenshot", "arguments": {"id": REF, **args}},
        }
    ).encode()
    request = urllib.request.Request(
        f"{HUB}/mcp/inspect",
        body,
        {
            "Authorization": f"Bearer {token()}",
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "User-Agent": "rt-ux-audit",
            **access_headers(),
        },
    )
    reply = json.loads(urllib.request.urlopen(request, timeout=180).read())
    result = reply["result"]
    meta = json.loads(next(c["text"] for c in result["content"] if c["type"] == "text"))
    if result.get("isError") or "quality" not in meta:
        raise RuntimeError(f"no quality block: {json.dumps(meta)[:300]}")
    return meta["quality"]


def figures(quality: dict) -> dict:
    a11y, vitals = quality["a11y"], quality["vitals"]
    if "error" in a11y or "error" in vitals:
        raise RuntimeError(
            f"measurement failed: {a11y.get('error') or vitals.get('error')}"
        )
    out = {
        key: vitals[key]
        for key in ("lcp_ms", "cls", "fcp_ms", "ttfb_ms", "script_kb", "transfer_kb")
    }
    out.update(
        {
            f"a11y_{impact}": a11y["counts"][impact]
            for impact in ("critical", "serious", "moderate", "minor")
        }
    )
    out["a11y_rules"] = sorted(
        {f["rule"] for f in a11y["findings"] if f["impact"] in ("critical", "serious")}
    )
    return out


# Loading figures taken as the median of several shots: one shot of the hosted browser can be 3x off (RT-0318).
TIMED = ("lcp_ms", "cls", "fcp_ms", "ttfb_ms", "script_kb", "transfer_kb")


def measure(args: dict, runs: int) -> dict:
    shots = [figures(shoot(args)) for _ in range(runs)]
    out = dict(shots[0])
    for key in TIMED:
        values = [shot[key] for shot in shots if shot.get(key) is not None]
        if values:
            out[key] = round(statistics.median(values), 3)
    # Accessibility: the worst shot counts, so a finding that shows only sometimes is not hidden.
    worst = max(shots, key=lambda shot: (shot["a11y_critical"], shot["a11y_serious"]))
    for key in ("a11y_critical", "a11y_serious", "a11y_moderate", "a11y_minor", "a11y_rules"):
        out[key] = worst[key]
    return out


def regressions(name: str, now: dict, base: dict) -> list[str]:
    found = []
    for impact in ("critical", "serious"):
        key = f"a11y_{impact}"
        if now[key] > base.get(key, 0):
            new = sorted(set(now["a11y_rules"]) - set(base.get("a11y_rules", [])))
            found.append(
                f"{name}: {impact} accessibility findings {base.get(key, 0)} -> {now[key]} (new rules: {', '.join(new) or '-'})"
            )
    for key, (factor, plus) in SLACK.items():
        if now.get(key) is None or base.get(key) is None:
            continue
        limit = max(base[key] * factor, base[key] + plus)
        if key in TARGET:
            limit = max(limit, TARGET[key]) if base[key] <= TARGET[key] else limit
        if now[key] > limit:
            found.append(
                f"{name}: {key} {base[key]} -> {now[key]} (limit {round(limit, 3)})"
            )
    return found


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--update", action="store_true")
    parser.add_argument("--only", help="one page name")
    parser.add_argument("--runs", type=int, default=3, help="shots per page; figures are the median (default 3)")
    args = parser.parse_args()
    if not HUB:
        sys.exit("RT_HUB is not set: the hub origin, e.g. RT_HUB=https://rt.example.com")
    baseline = json.loads(BASELINE.read_text()) if BASELINE.exists() else {"pages": {}}
    measured, failures = {}, []
    for entry in PAGES:
        if args.only and entry["name"] != args.only:
            continue
        now = measure(entry["args"], max(1, args.runs))
        measured[entry["name"]] = now
        print(
            f"{entry['name']:<26} LCP {now['lcp_ms']}ms CLS {now['cls']} FCP {now['fcp_ms']}ms JS {now['script_kb']}kB "
            f"a11y c{now['a11y_critical']}/s{now['a11y_serious']}/m{now['a11y_moderate']}/n{now['a11y_minor']}"
        )
        base = baseline["pages"].get(entry["name"])
        if base and not args.update:
            failures += regressions(entry["name"], now, base)
    if args.update:
        baseline["pages"].update(measured)
        baseline["hub"] = HUB
        baseline["runs"] = max(1, args.runs)
        BASELINE.write_text(json.dumps(baseline, indent=1, ensure_ascii=False) + "\n")
        print(f"baseline written: {BASELINE}")
        return
    if failures:
        print("\nWORSE THAN BASELINE:\n  " + "\n  ".join(failures))
        sys.exit(1)
    print("\nno regression against the baseline")


if __name__ == "__main__":
    main()
