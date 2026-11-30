"""Cloud kit CLI (RT-0308, ADR 0051): the hub's cloud kit is the primary key source; the iMac pulls from it.

  python3 agent/kit.py log  <project>                  names in the kit + who changed/read what (no values)
  python3 agent/kit.py pull <project> [NAME ...]       write ~/.config/rt-kits/<project>.env (0600)
        [--out FILE] [--bundle DIR]                    --bundle also unpacks SECRETS_BUNDLE_TGZ_B64 into DIR
  python3 agent/kit.py put  <project> NAME             value read from stdin (never an argument, never echoed)
  python3 agent/kit.py rm   <project> NAME [NAME ...]  drop names from the kit
  python3 agent/kit.py find <term> [--project P]       which key is it: description, expiry, last probe (RT-1119)
  python3 agent/kit.py describe <project> NAME --field value ...   set the registry description of a key (no value)
  python3 agent/kit.py add-file <project> <bundle/path> <local file>
                                                       put a file into the kit's bundle (other members kept as they are)

Never prints a secret value. Rotation: create the new key, `put` it, then `pull` where the iMac still needs it.
"""

import argparse
import base64
import io
import json
import os
import sys
import tarfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from rt_watcher import rt_call  # noqa: E402

KIT_DIR = Path.home() / ".config" / "rt-kits"


def _result(reply: object) -> dict:
    return json.loads(reply) if isinstance(reply, str) else reply  # type: ignore[return-value]


def _quote(value: str) -> str:
    return "'" + value.replace("'", "'\"'\"'") + "'"


def _write_private(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as handle:
        handle.write(text)
    os.chmod(path, 0o600)


def _unpack(bundle_b64: str, target: Path) -> int:
    target.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tarfile.open(
        fileobj=io.BytesIO(base64.b64decode(bundle_b64)), mode="r:gz"
    ) as tar:
        members = tar.getmembers()
        tar.extractall(target, filter="data")
    return len(members)


def cmd_log(args: argparse.Namespace) -> None:
    data = _result(
        rt_call(
            "get_cloud_kit",
            {"project_id": args.project, "action": "log", "limit": args.limit},
        )
    )
    print(f"{args.project}: {len(data['names'])} names: {', '.join(data['names'])}")
    for entry in data["log"]:
        print(
            f"  {entry['at']}  {entry['action']:<10} {entry['actor']:<24} {', '.join(entry['names'])[:120]}"
        )


def cmd_pull(args: argparse.Namespace) -> None:
    payload = {"project_id": args.project, "action": "pull"}
    if args.names:
        payload["names"] = args.names
    data = _result(rt_call("get_cloud_kit", payload))
    secrets: dict[str, str] = data["secrets"]
    bundle = secrets.get("SECRETS_BUNDLE_TGZ_B64")
    lines = [
        f"# RT cloud kit {args.project}, updated {data.get('updated_at')} by {data.get('updated_by')}"
    ]
    lines += [
        f"{name}={_quote(value)}"
        for name, value in sorted(secrets.items())
        if name != "SECRETS_BUNDLE_TGZ_B64"
    ]
    out = Path(args.out) if args.out else KIT_DIR / f"{args.project}.env"
    _write_private(out, "\n".join(lines) + "\n")
    print(f"{args.project}: {len(secrets)} names -> {out}")
    if args.bundle and bundle:
        print(
            f"  bundle: {_unpack(bundle, Path(args.bundle))} entries -> {args.bundle}"
        )


def cmd_put(args: argparse.Namespace) -> None:
    value = sys.stdin.read().rstrip("\n")
    if not value:
        sys.exit("put: empty value on stdin")
    data = _result(
        rt_call(
            "set_cloud_kit",
            {"project_id": args.project, "secrets": {args.name: value}, "merge": True},
        )
    )
    print(f"{args.project}: {args.name} set; kit has {len(data['names'])} names")


def cmd_rm(args: argparse.Namespace) -> None:
    data = _result(
        rt_call(
            "set_cloud_kit",
            {"project_id": args.project, "secrets": {}, "remove": args.names},
        )
    )
    print(
        f"{args.project}: removed {', '.join(args.names)}; kit has {len(data['names'])} names"
    )


META_FIELDS = ["provider", "account_id", "resource", "purpose", "scope", "used_by", "used_where", "check_how", "issued_by"]


def cmd_find(args: argparse.Namespace) -> None:
    payload = {"term": args.term}
    if args.project:
        payload["project_id"] = args.project
    data = _result(rt_call("find_key", payload))
    if not data["keys"]:
        print(f"no key matches '{args.term}'")
    for key in data["keys"]:
        print(f"{key['project_id']}/{key['name']}  [{key['last_status']}, checked {key['last_checked_at'] or '-'}, expires {key['expires_at'] or '-'}]")
        for field in META_FIELDS:
            if key[field]:
                print(f"    {field}: {key[field]}")
        if not key["purpose"]:
            print("    (no description yet: kit.py describe)")
    if data["cloudflare_accounts"]:
        print("Cloudflare accounts:")
        for acc in data["cloudflare_accounts"]:
            print(f"  {acc['account_id']}  {acc['label']}: {acc['roles']}")


def cmd_describe(args: argparse.Namespace) -> None:
    meta = {f: getattr(args, f) for f in META_FIELDS if getattr(args, f) is not None}
    if not meta:
        sys.exit("describe: give at least one --field value")
    data = _result(
        rt_call(
            "set_cloud_kit",
            {"project_id": args.project, "secrets": {}, "merge": True, "meta": {args.name: meta}},
        )
    )
    print(f"{args.project}: {args.name} described; still undescribed: {', '.join(data.get('missing_meta', [])) or 'none'}")


def cmd_add_file(args: argparse.Namespace) -> None:
    import capability  # noqa: PLC0415 - sits next to this file

    content = Path(args.local).expanduser().read_bytes()
    count = capability.add_files(rt_call, args.project, {args.path: content})
    print(f"{args.project}: {args.path} added ({len(content)} bytes); bundle has {count} entries")


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    sub = parser.add_subparsers(dest="cmd", required=True)
    log = sub.add_parser("log")
    log.add_argument("project")
    log.add_argument("--limit", type=int, default=20)
    log.set_defaults(run=cmd_log)
    pull = sub.add_parser("pull")
    pull.add_argument("project")
    pull.add_argument("names", nargs="*")
    pull.add_argument("--out")
    pull.add_argument("--bundle")
    pull.set_defaults(run=cmd_pull)
    put = sub.add_parser("put")
    put.add_argument("project")
    put.add_argument("name")
    put.set_defaults(run=cmd_put)
    rm = sub.add_parser("rm")
    rm.add_argument("project")
    rm.add_argument("names", nargs="+")
    rm.set_defaults(run=cmd_rm)
    find = sub.add_parser("find")
    find.add_argument("term")
    find.add_argument("--project")
    find.set_defaults(run=cmd_find)
    desc = sub.add_parser("describe")
    desc.add_argument("project")
    desc.add_argument("name")
    for field in META_FIELDS:
        desc.add_argument("--" + field.replace("_", "-"), dest=field)
    desc.set_defaults(run=cmd_describe)
    add = sub.add_parser("add-file")
    add.add_argument("project")
    add.add_argument("path")
    add.add_argument("local")
    add.set_defaults(run=cmd_add_file)
    args = parser.parse_args()
    args.run(args)


if __name__ == "__main__":
    main()
