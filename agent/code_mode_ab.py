"""A/B of Code Mode on Request Tracking sessions (RT-1077), read from Claude Code transcripts.

Until an OTEL collector exists, this is how the owner sees whether Code Mode (the REPL tool, RT-1074) saves tokens and
money. It reads ~/.claude/projects/*/*.jsonl, keeps the sessions whose user messages name an RT request (RT-0000), sums
each session's usage once per assistant message (a message repeated over several content blocks counts once) and
estimates USD with the hub's price list (src/ai/usage.ts). A session is "code_mode" when it called the REPL tool at
least once, "classic" otherwise. Totals, means and medians per group come out as a table or as JSON.

A session started by the cloud nested runner (RT-1076; removed by RT-1301, old records remain) carries an arm label in its first prompt,
`[rt-ab arm=code_mode|classic batch=<id> requests=<codes>]`; the label wins over the REPL guess, so a code_mode-arm
session that never called REPL still counts in its arm (each row also says whether REPL was called). --records reads
the runner's JSONL records (<state>/ab-runs.jsonl) instead of transcripts.

    python3 agent/code_mode_ab.py [--days 7] [--json] [--dir ~/.claude/projects] [--records FILE]
"""

from __future__ import annotations

import argparse
import json
import re
import statistics
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Iterable, Optional

# USD per million tokens (input, output); keep in step with src/ai/usage.ts. Unknown models cost as the dearest.
PRICES: dict[str, tuple[float, float]] = {
    "claude-opus-5-5": (4.0, 20.0),
    "claude-sonnet-5-5": (2.0, 10.0),
    "claude-haiku-5-5": (0.1, 0.5),
}
DEAREST = (4.0, 20.0)
READ_RATE = {
    "claude-opus-5-5": 0.05,
    "claude-sonnet-5-5": 0.05,
}  # cache read share of the input price
WRITE_5M, WRITE_1H = 1.25, 2.0  # cache write multipliers of the input price
RT_CODE = re.compile(r"\bRT-(\d{4})\b")
CODE_MODE_TOOL = "REPL"
ARMS = ("code_mode", "classic")
ARM_LABEL = re.compile(r"\[rt-ab arm=(code_mode|classic)\b")


def label(arm: str, batch: str, codes: Iterable[str]) -> str:
    """The A/B label the nested runner puts first in its prompt; read back by read_session."""
    return f"[rt-ab arm={arm} batch={batch} requests={','.join(codes)}]"


def message_usd(model: str, usage: dict) -> float:
    price_in, price_out = PRICES.get(model, DEAREST)
    read_rate = READ_RATE.get(model, 0.1)
    write = int(usage.get("cache_creation_input_tokens") or 0)
    split = usage.get("cache_creation") or {}
    write_1h = min(write, int(split.get("ephemeral_1h_input_tokens") or 0))
    write_5m = write - write_1h
    fresh = int(usage.get("input_tokens") or 0)
    read = int(usage.get("cache_read_input_tokens") or 0)
    out = int(usage.get("output_tokens") or 0)
    per_in = price_in / 1_000_000
    return (
        fresh * per_in
        + write_5m * per_in * WRITE_5M
        + write_1h * per_in * WRITE_1H
        + read * per_in * read_rate
        + out * price_out / 1_000_000
    )


def _user_text(message: object) -> str:
    content = message.get("content") if isinstance(message, dict) else None
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(
            b.get("text", "")
            for b in content
            if isinstance(b, dict) and b.get("type") == "text"
        )
    return ""


def read_session(path: Path, since: Optional[datetime]) -> Optional[dict]:
    """One session's totals, or None when it names no RT request or has no usage after `since`."""
    request = ""
    arm = ""
    code_mode = False
    tool_calls = 0
    messages: dict[str, tuple[str, dict, datetime]] = {}
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError as error:
        print(f"skip {path}: {error}", file=sys.stderr)
        return None
    for line in lines:
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if not isinstance(entry, dict):
            continue
        kind = entry.get("type")
        message = entry.get("message")
        if kind == "user" and not request:
            text = _user_text(message)
            found = RT_CODE.search(text)
            if found:
                request = f"RT-{found.group(1)}"
                labelled = ARM_LABEL.search(text)
                arm = labelled.group(1) if labelled else ""
        if kind != "assistant" or not isinstance(message, dict):
            continue
        for block in message.get("content") or []:
            if isinstance(block, dict) and block.get("type") == "tool_use":
                tool_calls += 1
                if block.get("name") == CODE_MODE_TOOL:
                    code_mode = True
        usage, model = message.get("usage"), message.get("model") or ""
        if not isinstance(usage, dict) or not model or model.startswith("<"):
            continue
        try:
            stamp = datetime.fromisoformat(
                str(entry.get("timestamp")).replace("Z", "+00:00")
            )
        except ValueError:
            continue
        key = (
            message.get("id")
            or entry.get("requestId")
            or entry.get("uuid")
            or str(len(messages))
        )
        messages[key] = (model, usage, stamp)
    # A session that never called a tool is the watcher's triage run (claude -p, no tools), not a worker:
    # counting it as "classic" skews the A/B.
    if not request or not messages or (not tool_calls and not arm):
        return None
    if since is not None and max(s for _, _, s in messages.values()) < since:
        return None
    tokens = {"input": 0, "cache_write": 0, "cache_read": 0, "output": 0}
    usd = 0.0
    for model, usage, _ in messages.values():
        tokens["input"] += int(usage.get("input_tokens") or 0)
        tokens["cache_write"] += int(usage.get("cache_creation_input_tokens") or 0)
        tokens["cache_read"] += int(usage.get("cache_read_input_tokens") or 0)
        tokens["output"] += int(usage.get("output_tokens") or 0)
        usd += message_usd(model, usage)
    return {
        "session": path.stem,
        "request": request,
        "group": arm or ("code_mode" if code_mode else "classic"),
        "arm_source": "label" if arm else "repl",
        "repl": code_mode,
        "turns": len(messages),
        "tokens": tokens,
        "total_tokens": sum(tokens.values()),
        "usd": round(usd, 4),
    }


def summarise(sessions: Iterable[dict]) -> dict:
    groups: dict[str, list[dict]] = {"code_mode": [], "classic": []}
    for row in sessions:
        groups[row["group"]].append(row)
    out: dict[str, dict] = {}
    for name, rows in groups.items():
        usd = [r["usd"] for r in rows]
        tokens = [r["total_tokens"] for r in rows]
        turns = [r["turns"] for r in rows]
        out[name] = {
            "sessions": len(rows),
            "requests": len({r["request"] for r in rows}),
            "usd_total": round(sum(usd), 2),
            "usd_mean": round(statistics.fmean(usd), 3) if rows else 0.0,
            "usd_median": round(statistics.median(usd), 3) if rows else 0.0,
            "tokens_mean": round(statistics.fmean(tokens)) if rows else 0,
            "usd_per_turn": round(sum(usd) / sum(turns), 4)
            if rows and sum(turns)
            else 0.0,
        }
    a, b = out["code_mode"], out["classic"]
    out["delta_usd_mean_pct"] = (
        round((a["usd_mean"] - b["usd_mean"]) / b["usd_mean"] * 100, 1)
        if a["sessions"] and b["usd_mean"]
        else None
    )
    return out


def collect(
    root: Path, days: Optional[int], now: Optional[datetime] = None
) -> list[dict]:
    since = (now or datetime.now(timezone.utc)) - timedelta(days=days) if days else None
    rows = []
    for path in sorted(root.glob("*/*.jsonl")):
        row = read_session(path, since)
        if row is not None:
            rows.append(row)
    return rows


def read_records(path: Path) -> list[dict]:
    """Rows from the nested runner's records: one per nested session that ran turns, grouped by its arm."""
    rows = []
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            record = json.loads(line)
        except ValueError as error:
            print(f"skip {path}:{number}: {error}", file=sys.stderr)
            continue
        if (
            not isinstance(record, dict)
            or record.get("arm") not in ARMS
            or not record.get("turns")
        ):
            continue
        rows.append(
            {
                "session": record.get("session", ""),
                "request": ",".join(record.get("requests") or [])
                or str(record.get("batch", "")),
                "group": record["arm"],
                "arm_source": "record",
                "repl": bool(record.get("repl")),
                "outcome": record.get("outcome", ""),
                "turns": int(record["turns"]),
                "total_tokens": int(record.get("total_tokens") or 0),
                "usd": float(record.get("usd") or 0.0),
            }
        )
    return rows


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--dir", default=str(Path.home() / ".claude" / "projects"))
    parser.add_argument(
        "--days",
        type=int,
        default=7,
        help="sessions active in the last N days (0 = all)",
    )
    parser.add_argument(
        "--json", action="store_true", help="print the sessions and the summary as JSON"
    )
    parser.add_argument(
        "--records",
        help="read the cloud nested runner's JSONL records (ab-runs.jsonl) instead of transcripts",
    )
    args = parser.parse_args(argv)
    rows = (
        read_records(Path(args.records).expanduser())
        if args.records
        else collect(Path(args.dir).expanduser(), args.days or None)
    )
    summary = summarise(rows)
    if args.json:
        print(json.dumps({"summary": summary, "sessions": rows}, indent=2))
        return 0
    print(
        f"{'group':<10} {'sessions':>8} {'requests':>8} {'usd_total':>10} {'usd_mean':>9} {'usd_med':>8} {'tok_mean':>10} {'usd/turn':>9}"
    )
    for name in ("code_mode", "classic"):
        g = summary[name]
        print(
            f"{name:<10} {g['sessions']:>8} {g['requests']:>8} {g['usd_total']:>10} {g['usd_mean']:>9} {g['usd_median']:>8} {g['tokens_mean']:>10} {g['usd_per_turn']:>9}"
        )
    print(
        f"code_mode vs classic, mean USD per session: {summary['delta_usd_mean_pct']}%"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
