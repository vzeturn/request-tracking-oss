#!/usr/bin/env python3
"""Git writes through the RT hub (RT-0860).

The cloud sandbox's git proxy refuses push and GitHub REST writes to repos the routine does not carry (403), so a session
sends its changes to the hub (MCP tool cloud_git on its pass) and the hub writes them to GitHub. Reads (clone, fetch) still
go straight to GitHub.

  python3 rtgit.py push [--message MSG]           # current branch (cloud/...), all commits since origin/<default> as one commit
  python3 rtgit.py pr --title T [--body-file F] [--draft]
  python3 rtgit.py ready NUMBER                   # mark a draft PR of a cloud/* branch ready for review
  python3 rtgit.py merge NUMBER

Run inside the repo. The pass comes from the hub's last answer (RT_DISPATCH_OUT, default /tmp/dispatch.json); pick a
request's pass with RT_CODE=RT-0123. Never prints the pass.
"""

import base64
import json
import os
import re
import subprocess
import sys
import urllib.request


def git(*args, binary=False):
    out = subprocess.run(["git", *args], check=True, capture_output=True)
    return out.stdout if binary else out.stdout.decode().strip()


def the_pass():
    data = json.load(open(os.environ.get("RT_DISPATCH_OUT", "/tmp/dispatch.json")))
    items = data.get("items") or [data]
    code = os.environ.get("RT_CODE", "")
    passes = [
        i for i in items if isinstance(i.get("pass"), dict) and i["pass"].get("token")
    ]
    chosen = next(
        (i for i in passes if code and i.get("code") == code),
        passes[0] if passes else None,
    )
    if not chosen:
        sys.exit("no pass in the hub answer; run the lead command first")
    return chosen["pass"]


def call(args):
    p = the_pass()
    body = json.dumps(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": "cloud_git", "arguments": args},
        }
    ).encode()
    headers = {
        "Authorization": "Bearer " + p["token"],
        "content-type": "application/json",
        "User-Agent": "rt-git",
    }
    access = p.get("access") or {}
    if access.get("client_id") and access.get("client_secret"):
        headers["CF-Access-Client-Id"] = access["client_id"]
        headers["CF-Access-Client-Secret"] = access["client_secret"]
    req = urllib.request.Request(p["mcp_url"], data=body, headers=headers)
    res = json.load(urllib.request.urlopen(req, timeout=300))
    content = (res.get("result") or {}).get("content") or [{}]
    text = content[0].get("text", json.dumps(res.get("error")))
    if (res.get("result") or {}).get("isError") or res.get("error"):
        sys.exit("hub refused: " + text[:500])
    return json.loads(text)


def repo_name():
    url = git("remote", "get-url", "origin")
    m = re.search(r"github\.com[:/]([^/]+/[^/]+?)(?:\.git)?/?$", url)
    if not m:
        sys.exit("origin is not a GitHub repo: " + url)
    return m.group(1)


def default_branch():
    try:
        return git("symbolic-ref", "--short", "refs/remotes/origin/HEAD").split("/", 1)[
            1
        ]
    except subprocess.CalledProcessError:
        for name in ("master", "main"):
            if (
                subprocess.run(
                    ["git", "ls-remote", "--exit-code", "--heads", "origin", name],
                    capture_output=True,
                ).returncode
                == 0
            ):
                return name
        sys.exit("cannot tell the default branch")


def push(message):
    branch = git("rev-parse", "--abbrev-ref", "HEAD")
    if not branch.startswith("cloud/"):
        sys.exit(
            f"current branch {branch} is not cloud/...; create it with git switch -c cloud/rt-0123"
        )
    if git("status", "--porcelain", "--untracked-files=no"):
        sys.exit("uncommitted changes: commit them first")
    default = default_branch()
    git("fetch", "-q", "origin", default)
    base = git("merge-base", "HEAD", f"origin/{default}")
    raw = git(
        "diff", "--name-status", "--no-renames", "-z", base, "HEAD", binary=True
    ).decode()
    parts = [x for x in raw.split("\0") if x]
    files = []
    for status, path in zip(parts[0::2], parts[1::2]):
        if status.startswith("D"):
            files.append({"path": path, "deleted": True})
            continue
        mode = git("ls-tree", "HEAD", "--", path).split(" ")[0]
        content = git("show", f"HEAD:{path}", binary=True)
        files.append(
            {
                "path": path,
                "mode": mode,
                "content_b64": base64.b64encode(content).decode(),
            }
        )
    if not files:
        sys.exit(f"no changes between origin/{default} and HEAD")
    if not message:
        subjects = git("log", "--format=%B%x00", f"{base}..HEAD").split("\0")
        subjects = [s.strip() for s in subjects if s.strip()]
        message = (
            subjects[0]
            if len(subjects) == 1
            else (
                subjects[-1].splitlines()[0]
                + "\n\n"
                + "\n".join("- " + s.splitlines()[0] for s in reversed(subjects))
            )
        )
    out = call(
        {
            "action": "push",
            "repo": repo_name(),
            "branch": branch,
            "base_sha": base,
            "message": message,
            "files": files,
        }
    )
    # Keep the local branch on the commit GitHub now has, so a later rebase/push starts from it.
    git("fetch", "-q", "origin", f"+refs/heads/{branch}:refs/remotes/origin/{branch}")
    # The hub wrote the same files as one new commit, so the local commits now have another SHA than GitHub's. Move the
    # local branch to GitHub's commit (soft: the working tree and index are untouched, they already match) so the session's
    # stop hook sees nothing unpushed (RT-1635).
    try:
        if git("rev-parse", "--abbrev-ref", "HEAD") == branch and not git(
            "diff", "--name-only", f"origin/{branch}"
        ):
            git("reset", "-q", "--soft", f"origin/{branch}")
        git("branch", "-q", f"--set-upstream-to=origin/{branch}", branch)
    except subprocess.CalledProcessError as error:
        print(
            "note: local branch not aligned:",
            (error.stderr or b"").decode().strip()[:160],
            file=sys.stderr,
        )
    print(
        f"pushed {out['files']} files to {branch} as {out['commit'][:12]} (one commit on top of origin/{default})"
    )


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    cmd, rest = sys.argv[1], sys.argv[2:]

    def opt(name, default=""):
        return rest[rest.index(name) + 1] if name in rest else default

    if cmd == "push":
        push(opt("--message"))
    elif cmd == "pr":
        body_file = opt("--body-file")
        body = open(body_file).read() if body_file else ""
        out = call(
            {
                "action": "pr",
                "repo": repo_name(),
                "branch": git("rev-parse", "--abbrev-ref", "HEAD"),
                "title": opt("--title"),
                "body": body,
                "draft": "--draft" in rest,
            }
        )
        print(
            f"PR #{out['number']} {out['url']}"
            + (" (already open)" if out["existed"] else "")
        )
    elif cmd == "ready" and rest:
        out = call({"action": "ready", "repo": repo_name(), "number": int(rest[0])})
        print(
            f"PR #{out['number']} ready={out['ready']} (was draft: {out['was_draft']})"
        )
    elif cmd == "merge" and rest:
        out = call({"action": "merge", "repo": repo_name(), "number": int(rest[0])})
        print(f"merged={out['merged']} sha={out['sha'][:12]}")
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
