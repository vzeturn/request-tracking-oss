#!/usr/bin/env python3
"""hubsync: encrypted machine sync through the Request Tracking hub (ADR 0038).

Python 3.9 stdlib plus the `age` and `security` command line tools. Usage: `hubsync.py --help`.
Secrets (age identity, device token) live only in the login Keychain; nothing secret is printed except the
recovery key, once, by `recovery init`.
"""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

from hs_core import HubsyncError, load_manifest
from hs_engine import Engine
from hs_extras import doctor, migrate_devsync

# ---------------------------------------------------------------- CLI


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="hubsync", description="Đồng bộ máy qua hub RT (ADR 0038)"
    )
    # RT-1541: no default hub; bootstrap.sh and the launchd plist always pass --hub.
    parser.add_argument("--hub", default=os.environ.get("HUBSYNC_HUB", ""))
    parser.add_argument(
        "--manifest", help="đường dẫn manifest.json (mặc định: cạnh script)"
    )
    sub = parser.add_subparsers(dest="cmd", required=True)
    enrol = sub.add_parser("enrol", help="đăng ký máy này bằng mã một lần")
    enrol.add_argument("code", nargs="?")
    enrol.add_argument("--name")
    enrol.add_argument("--machine", help="tên máy (như RT_MACHINE)")
    enrol.add_argument("--wait", action="store_true", help="chờ đến khi được duyệt")
    enrol.add_argument("--no-launchd", action="store_true")
    for name in ("sync", "pull", "migrate-devsync"):
        sub.add_parser(name).add_argument("--dry-run", action="store_true")
    for name in ("apply", "recover"):
        p = sub.add_parser(name)
        p.add_argument("--file", help="gói .age cụ thể")
        p.add_argument("--dry-run", action="store_true")
    recovery = sub.add_parser("recovery")
    recovery.add_argument("action", choices=["init"])
    for name in ("status", "doctor", "repos"):
        sub.add_parser(name)
    enrol.add_argument("--dry-run", action="store_true")
    recovery.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)
    if not args.hub:
        parser.error("--hub or HUBSYNC_HUB is required: the hub origin, e.g. https://rt.example.com")
    home = Path.home()
    manifest = load_manifest(args.manifest, args.hub) if args.manifest else None
    engine = Engine(
        home,
        args.hub,
        getattr(args, "dry_run", False),
        manifest=manifest,
        machine=getattr(args, "machine", None),
    )
    try:
        if args.cmd == "enrol":
            engine.enrol(args.code, args.name, args.wait, not args.no_launchd)
        elif args.cmd == "sync":
            engine.sync()
        elif args.cmd == "pull":
            engine.pull()
        elif args.cmd == "apply":
            engine.apply(args.file)
        elif args.cmd == "recovery":
            engine.recovery_init()
        elif args.cmd == "recover":
            engine.recover(args.file)
        elif args.cmd == "status":
            return engine.status()
        elif args.cmd == "repos":
            engine.repos()
        elif args.cmd == "migrate-devsync":
            return migrate_devsync(home, args.dry_run)
        elif args.cmd == "doctor":
            return doctor(home, engine.keys)
    except HubsyncError as err:
        print(f"lỗi: {err}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
