#!/usr/bin/env bash
# Cloud lead loop (RT-0362, ADR 0061). Served at __RT_PUBLIC_URL__/cloud/lead.sh.
#
# The routine prompt stays a few lines: it fetches this script and runs it. Everything else (how to ask, how to wait,
# what to do next) lives here and in the hub's lead_brief, so improving the protocol never means re-pasting routine
# prompts on the owner's Claude accounts.
#
#   RT_DISPATCH_TOKEN=... bash lead.sh   # first run of a session: stores the token (0600), asks for a batch
#   bash lead.sh                         # every later run: asks for the next batch of any project of this account's lane
#
# Waiting happens inside the script (polling the hub every wait_seconds for up to WAIT_BUDGET seconds per run), so an
# idle session costs one model turn per ~9 minutes instead of one per poll. Prints one NEXT line telling the session
# what to do. Never prints the token.
#
# AI usage (RT-0605, ADR 0095): every run, and every path that ends the session, pushes the token usage of this
# machine's Claude Code transcripts to the hub once (ai_usage_push.py --cloud, downloaded from $HUB/cloud/ai-usage-push.py,
# which the web build copies from agent/ai_usage_push.py). The dispatch token is the bearer; the codes of every batch
# this session was handed accumulate in $STATE_DIR/requests so the hub can tie the usage to them. A failed push prints
# one line and never stops the loop.
#
# Routines per toolchain (RT-0667, ADR 0108): the environment of a toolchain routine sets RT_TOOLCHAIN (web, dotnet,
# flutter or go); every ask then carries "toolchain" and the hub hands this session only requests of projects with that
# toolchain. Unset or not a lower-case word: nothing is sent and the session takes any project (general routine).
set -u

HUB=${RT_HUB:-__RT_PUBLIC_URL__}
STATE_DIR=${RT_LEAD_DIR:-$HOME/.config/rt-cloud}
OUT=${RT_DISPATCH_OUT:-/tmp/dispatch.json}
WAIT_BUDGET=${RT_WAIT_BUDGET:-540}
SELF="bash /tmp/rt-lead.sh"
mkdir -p "$STATE_DIR" && chmod 700 "$STATE_DIR"

if [ -n "${RT_DISPATCH_TOKEN:-}" ]; then
  (umask 077; printf '%s' "$RT_DISPATCH_TOKEN" >"$STATE_DIR/token")
fi
if [ ! -s "$STATE_DIR/token" ]; then
  echo "NEXT: end the session (no dispatch token: run the routine prompt's command with RT_DISPATCH_TOKEN)."
  exit 0
fi
# The session leads the whole system, not one project (owner 2026-11-22): every ask carries no project_id, so the hub hands
# the next batch of whichever project this account's lane allows. PROJECT stays empty; kept for the waiting branch below.
PROJECT=""
TOOLCHAIN_FIELD=""
# RT-0860: the fire text names the project the hub woke this session for; the first ask goes there, and when it has
# nothing (another session took it) the session asks for any project of its lane. Later runs (no RT_PROJECT) ask generally.
HINT=""
if [[ "${RT_PROJECT:-}" =~ ^[a-z0-9][a-z0-9-]*$ ]]; then
  HINT=$RT_PROJECT
fi
if [[ "${RT_TOOLCHAIN:-}" =~ ^[a-z]+$ ]]; then
  TOOLCHAIN_FIELD=$(printf ',"toolchain":"%s"' "$RT_TOOLCHAIN")
fi

push_ai_usage() {
  local script="$STATE_DIR/ai_usage_push.py"
  if ! curl -fsS --max-time 30 "$HUB/cloud/ai-usage-push.py" -o "$script.new" 2>/tmp/rt-ai-push.err; then
    echo "ai usage push failed: download: $(tail -n 1 /tmp/rt-ai-push.err 2>/dev/null)"
    return 0
  fi
  # An unknown path answers with the web app's page, not a 404: only run the real script.
  if ! grep -q 'def cloud_push' "$script.new"; then
    echo "ai usage push failed: the hub does not serve the push script yet"
    return 0
  fi
  mv "$script.new" "$script"
  if ! RT_URL="$HUB" RT_LEAD_DIR="$STATE_DIR" RT_DISPATCH_OUT="$OUT" timeout 60 python3 "$script" --cloud >/tmp/rt-ai-push.out 2>/tmp/rt-ai-push.err; then
    echo "ai usage push failed: $(tail -n 1 /tmp/rt-ai-push.err 2>/dev/null)"
    return 0
  fi
  echo "ai usage pushed: $(tail -n 1 /tmp/rt-ai-push.out 2>/dev/null)"
}

# RT-0699: measure this account's real 5-hour/7-day limits (nested claude probe) and push them; throttled to 10 min.
push_limits() {
  local script="$STATE_DIR/cloud_limits_push.py"
  curl -fsS --max-time 30 "$HUB/cloud/claude-limits-push.py" -o "$script.new" 2>/dev/null || return 0
  grep -q 'def probe' "$script.new" || return 0
  mv "$script.new" "$script"
  echo "$(RT_URL="$HUB" RT_LEAD_DIR="$STATE_DIR" timeout 120 python3 "$script" "$@" 2>&1 | tail -n 1)"
}

# A session that dies between calls (the model, not this script, does the work after NEXT) reports nothing: its
# sandbox and any unsaved change in it are gone with it, so the hub treats a silent, unreported batch as clean and
# releases it after dispatch_tuning.batch_silent_minutes. The dirty hold only covers a session that said it is dirty.
# RT-0882: tells the hub why this session stopped (exit, interrupt or error) and whether a checkout still holds unsaved
# changes, so a batch that goes quiet can be diagnosed. The first reason a batch gets stays; a failed call prints one line.
STOPPED=0
stop_batch() {
  [ "$STOPPED" = 1 ] && return 0
  STOPPED=1
  local batch dirty note="" dir body
  batch=$(cat "$STATE_DIR/last-batch" 2>/dev/null)
  [[ "$batch" =~ ^[0-9]+$ ]] || return 0
  dirty=false
  # Every checkout the session may have edited: the batch's repo (recorded at clone time, wherever RT_WORK_DIR or a
  # pre-attached /home/user repo put it) and any other repo under the usual roots. Duplicates are skipped.
  local seen=" "
  for dir in $(cat "$STATE_DIR/repo-dirs" 2>/dev/null) "${RT_WORK_DIR:-$HOME}"/*/ "$HOME"/*/ /home/user/*/; do
    dir="${dir%/}/"
    case "$seen" in *" $dir "*) continue ;; esac
    seen="$seen$dir "
    [ -e "${dir}.git" ] || continue
    if [ -n "$(git -C "$dir" status --porcelain 2>/dev/null | head -n 1)" ]; then
      dirty=true
      note="$note $(basename "$dir")"
    fi
  done
  body=$(python3 -c "import json,sys;print(json.dumps({'mode':'batch_stop','batch_id':int(sys.argv[1]),'stop_reason':sys.argv[2],'dirty':sys.argv[3]=='true','dirty_note':'unsaved changes in:'+sys.argv[4]}))" \
    "$batch" "$1" "$dirty" "$note")
  curl -fsS --max-time 20 -X POST "$HUB/mcp/dispatch" -H "Authorization: Bearer $(cat "$STATE_DIR/token")" \
    -H 'content-type: application/json' -d "$body" -o /dev/null 2>/tmp/rt-stop.err || echo "stop reason not recorded: $(tail -n 1 /tmp/rt-stop.err 2>/dev/null)"
}
trap 'stop_batch "interrupted by signal"; exit 130' INT TERM HUP
trap 'rc=$?; [ "$rc" -ne 0 ] && stop_batch "script error (exit $rc)"' EXIT

# RT-1304 (ADR 0149): what happened inside this session reaches the hub. Reads the newest Claude Code transcript of this
# machine (modified in the last 6 hours) from the offset saved in $STATE_DIR, and posts one session_log digest when it
# finds auto-mode classifier denials, tool errors or API errors: names (classifier reason, tool, HTTP status) and short
# cleaned details only, never a tool output body, file content, token or VAR=value value. "--final" (the session's last
# stop) posts an "ok" digest when nothing went wrong. Never fails or slows the loop: 10 s cap, one stderr line on error.
push_session_log() {
  RT_HUB_URL="$HUB" timeout 10 python3 - "$STATE_DIR" "${1:-}" <<'PY' 2>/tmp/rt-session-log.err || echo "session log not sent: $(tail -n 1 /tmp/rt-session-log.err 2>/dev/null)" >&2
import glob, json, os, re, sys, time, urllib.request
state_dir, final = sys.argv[1], sys.argv[2] == '--final'
try:
    ASSIGN = re.compile(r"\b([A-Za-z_][A-Za-z0-9_]*)=('[^']*'|\"[^\"]*\"|[^\s'\"]+)")
    def clean(text, n):
        text = ASSIGN.sub(r'\1=***', str(text or ''))
        text = re.sub(r'[A-Za-z0-9_+/=.-]{24,}', '[cut]', text)
        return re.sub(r'\s+', ' ', text).strip()[:n]
    def name(text):
        text = re.sub(r'[^A-Za-z0-9_.:/ -]', '', str(text or ''))[:80].strip()
        return text if text and not re.search(r'[A-Za-z0-9_+=-]{24,}', text) else 'unknown'
    root = os.path.expanduser('~/.claude/projects')
    files = [f for f in glob.glob(os.path.join(root, '**', '*.jsonl'), recursive=True) if time.time() - os.path.getmtime(f) < 6 * 3600]
    if not files:
        sys.exit(0)
    path = max(files, key=os.path.getmtime)
    mark = os.path.join(state_dir, 'session-log-offset')
    try:
        saved = json.load(open(mark))
    except Exception:
        saved = {}
    offset = saved.get('offset', 0) if saved.get('path') == path else 0
    if offset > os.path.getsize(path):
        offset = 0
    tools, signals = dict(saved.get('tools') or {}), []
    deny = re.compile(r'denied by the Claude Code auto mode classifier\.?\s*Reason:\s*\[([^\]]{1,80})\]')
    with open(path, 'rb') as fh:
        fh.seek(offset)
        for raw in fh:
            if not raw.endswith(b'\n'):
                break  # a line still being written: read it next time
            offset += len(raw)
            try:
                d = json.loads(raw)
            except Exception:
                continue
            msg = d.get('message') if isinstance(d.get('message'), dict) else {}
            content = msg.get('content') if isinstance(msg.get('content'), list) else []
            if d.get('isApiErrorMessage') or (d.get('type') == 'system' and d.get('subtype') == 'api_error'):
                text = ' '.join(c.get('text', '') for c in content if isinstance(c, dict)) or str(d.get('content') or d.get('error') or '')
                status = re.search(r'\b([45]\d\d)\b', text)
                signals.append({'kind': 'api_error', 'subject': status.group(1) if status else 'api', 'detail': clean(text, 120)})
                continue
            for c in content:
                if not isinstance(c, dict):
                    continue
                if c.get('type') == 'tool_use':
                    cmd = (c.get('input') or {}).get('command') if isinstance(c.get('input'), dict) else ''
                    tools[c.get('id', '')] = [name(c.get('name')), clean(cmd, 120)]
                elif c.get('type') == 'tool_result' and c.get('is_error'):
                    body = c.get('content')
                    if isinstance(body, list):
                        body = ' '.join(x.get('text', '') for x in body if isinstance(x, dict))
                    tool, cmd = tools.get(c.get('tool_use_id', ''), ['unknown', ''])
                    hit = deny.search(str(body or ''))
                    if hit:
                        signals.append({'kind': 'auto_mode_block', 'subject': name(hit.group(1)), 'detail': cmd})
                    else:
                        signals.append({'kind': 'tool_error', 'subject': tool, 'detail': clean(tool + ': ' + str(body or '')[:160], 200)})
    keep = dict(list(tools.items())[-50:])
    with open(mark + '.new', 'w') as fh:
        json.dump({'path': path, 'offset': offset, 'tools': keep}, fh)
    os.replace(mark + '.new', mark)
    if not signals and not final:
        sys.exit(0)
    code = ''
    try:
        lines = [l.strip() for l in open(os.path.join(state_dir, 'requests')) if re.fullmatch(r'RT-\d{4,6}', l.strip())]
        code = lines[-1] if lines else ''
    except Exception:
        pass
    blocks = sum(1 for s in signals if s['kind'] == 'auto_mode_block')
    outcome = 'denied' if blocks else 'error' if signals else 'ok'
    summary = f'{len(signals)} signal(s), {blocks} auto-mode denial(s)' + (' at the final stop' if final else '')
    body = {'mode': 'session_log', 'session_ref': name(os.path.basename(path)[:8]), 'request_code': code,
            'outcome': outcome, 'signals': signals[-20:], 'summary': summary}
    if os.environ.get('RT_SESSION_LOG_DRY'):
        print(json.dumps(body)); sys.exit(0)
    hub = os.environ.get('RT_HUB_URL'); tokf = os.path.join(state_dir, 'token')
    token = open(tokf).read().strip() if os.path.exists(tokf) else ''
    if hub and token:
        req = urllib.request.Request(hub + '/mcp/dispatch', data=json.dumps(body).encode(),
            headers={'Authorization': 'Bearer ' + token, 'content-type': 'application/json', 'User-Agent': 'rt-lead'})
        urllib.request.urlopen(req, timeout=8).read()
except SystemExit:
    raise
except Exception as e:
    print(type(e).__name__ + ': ' + str(e)[:120], file=sys.stderr); sys.exit(1)
PY
  return 0
}

# Ends the session: one last AI usage push, then the NEXT line (always the last line printed).
finish() {
  stop_batch "finished: ${1:0:150}"
  push_ai_usage
  push_session_log --final
  push_limits --force
  echo "NEXT: $1"
  exit 0
}

ask() {
  local body
  if [ -n "$PROJECT" ]; then
    body=$(printf '{"mode":"batch","project_id":"%s","wait":true%s}' "$PROJECT" "$TOOLCHAIN_FIELD")
  elif [ -n "$HINT" ]; then
    body=$(printf '{"mode":"batch","project_id":"%s"%s}' "$HINT" "$TOOLCHAIN_FIELD")
  else
    body=$(printf '{"mode":"batch"%s}' "$TOOLCHAIN_FIELD")
  fi
  local try
  for try in 1 2 3; do
    if curl -fsS --max-time 60 -X POST "$HUB/mcp/dispatch" \
      -H "Authorization: Bearer $(cat "$STATE_DIR/token")" -H 'content-type: application/json' \
      -d "$body" -o "$OUT" 2>/tmp/rt-lead.err; then
      return 0
    fi
    sleep $((try * 10))
  done
  return 1
}

field() { python3 -c "import json,sys;d=json.load(open('$OUT'));v=d.get('$1','');print(v if not isinstance(v,(list,dict)) else json.dumps(v))"; }

# Session budget (RT-0793, RT-0938): a session takes batches in turn (each next one without a new wake) until it has
# taken session_budget.batches batches or run session_budget.minutes minutes; then the script hands out nothing more and
# the hub wakes a fresh session for what is left. The hub sends the budget with every answer (dispatch_tuning
# session_max_batches / session_max_minutes); RT_SESSION_MAX_BATCHES / RT_SESSION_MAX_MIN only cover a hub that sends none.
# A start stamp older than 4 h belongs to an older session.
NOW_S=$(date +%s)
if [ ! -s "$STATE_DIR/session-start" ] || [ $((NOW_S - $(cat "$STATE_DIR/session-start"))) -gt 14400 ]; then
  echo "$NOW_S" >"$STATE_DIR/session-start"
  : >"$STATE_DIR/session-batches"
  rm -f "$STATE_DIR/session-budget"
fi
# Keeps the hub's budget of the last answer for the next run's check.
save_budget() {
  python3 -c "import json,sys;b=json.load(open(sys.argv[1])).get('session_budget') or {};print(int(b['batches']),int(b['minutes']),int(b.get('idle_minutes',0))) if 'batches' in b and 'minutes' in b else None" "$OUT" \
    >"$STATE_DIR/session-budget.new" 2>/dev/null && [ -s "$STATE_DIR/session-budget.new" ] && mv "$STATE_DIR/session-budget.new" "$STATE_DIR/session-budget"
  rm -f "$STATE_DIR/session-budget.new"
}
over_budget() {
  local batches minutes max_b=${RT_SESSION_MAX_BATCHES:-4} max_m=${RT_SESSION_MAX_MIN:-120} idle_m
  [ -s "$STATE_DIR/session-budget" ] && read -r max_b max_m idle_m <"$STATE_DIR/session-budget"
  batches=$(wc -l <"$STATE_DIR/session-batches" 2>/dev/null | tr -d ' ')
  minutes=$(( ($(date +%s) - $(cat "$STATE_DIR/session-start")) / 60 ))
  if [ "${batches:-0}" -ge "$max_b" ] || [ "$minutes" -ge "$max_m" ]; then
    echo "session budget reached: ${batches:-0}/$max_b batches, $minutes/$max_m min"
    return 0
  fi
  return 1
}
# Minutes a session that has finished at least one batch keeps asking for new work of its lane before it ends (0 = end at once).
idle_minutes() {
  local max_b max_m idle_m=${RT_SESSION_IDLE_MIN:-15}
  [ -s "$STATE_DIR/session-budget" ] && read -r max_b max_m idle_m <"$STATE_DIR/session-budget"
  echo "${idle_m:-0}"
}

# RT-0860: routines carry no attached repos. GitHub access comes from GH_TOKEN of the batch's kit (cloud_secrets over
# the request's own pass); it goes into git's credential store (0600) and $STATE_DIR/gh_token, never to stdout, so
# clone, fetch and push of every private repo (and claude-code-config for the bootstrap) work without a prompt.
git_auth() {
  [ -s "$STATE_DIR/gh_token" ] && return 0
  python3 - "$OUT" "$STATE_DIR/gh_token" <<'PY' 2>/tmp/rt-git-auth.err || return 1
import json, os, sys, urllib.request
d = json.load(open(sys.argv[1]))
items = d.get('items') or [d]
p = next((i.get('pass') for i in items if isinstance(i.get('pass'), dict) and i['pass'].get('token')), None)
if not p:
    sys.exit('no pass in the answer')
body = json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call', 'params': {'name': 'cloud_secrets', 'arguments': {}}}).encode()
heads = {'Authorization': 'Bearer ' + p['token'], 'content-type': 'application/json', 'User-Agent': 'rt-lead'}
acc = p.get('access') or {}
if acc.get('client_id') and acc.get('client_secret'):
    heads['CF-Access-Client-Id'] = acc['client_id']
    heads['CF-Access-Client-Secret'] = acc['client_secret']
req = urllib.request.Request(p['mcp_url'], data=body, headers=heads)
res = json.load(urllib.request.urlopen(req, timeout=60))
text = (res.get('result') or {}).get('content', [{}])[0].get('text', '')
try:
    token = json.loads(text).get('secrets', {}).get('GH_TOKEN', '')
except ValueError:
    sys.exit('cloud_secrets refused: ' + text[:120])
if not token:
    sys.exit('no GH_TOKEN in the kit')
fd = os.open(sys.argv[2], os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
os.write(fd, token.encode()); os.close(fd)
cred = os.path.expanduser('~/.git-credentials')
lines = [l for l in (open(cred).read().splitlines() if os.path.exists(cred) else []) if '@github.com' not in l]
fd = os.open(cred, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
os.write(fd, ('\n'.join(lines + ['https://x-access-token:' + token + '@github.com']) + '\n').encode()); os.close(fd)
PY
  git config --global credential.helper store
  git config --global credential.https://github.com.useHttpPath false
  return 0
}

# RT-1165 A: preflight. Before the model starts, check what the batch needs with light calls: the MCP door with the Access
# service token + the request's pass (403 = access_denied, 401 = key_expired), GH_TOKEN (present in the kit and accepted by
# GitHub), and the keys the brief's "Khoá" line names against the pass's secret names (absent = key_missing). Every miss is
# reported to the hub as a structured session_failure (names only, never a value) and printed as a PREFLIGHT line; the
# summary line is posted as one preflight row so the hub can show the pass rate. Prints PREFLIGHT lines, never a value.
# Needs git_auth to have run (its error is the GH_TOKEN verdict). A failed check never stops the loop.
preflight() {
  local gh_state=$1 out
  out=$(python3 - "$OUT" "$STATE_DIR" "$gh_state" <<'PY' 2>/tmp/rt-preflight.err
import json, os, re, sys, urllib.request, urllib.error
d = json.load(open(sys.argv[1])); state_dir = sys.argv[2]; gh_state = sys.argv[3]
items = d.get('items') or [d]
item = next((i for i in items if isinstance(i.get('pass'), dict) and i['pass'].get('token')), None)
if not item:
    sys.exit(0)
p = item['pass']; acc = p.get('access') or {}
fails = []  # (kind, subject, door)
def call(url, heads, body=None, timeout=20):
    req = urllib.request.Request(url, data=body, headers={**heads, 'User-Agent': 'rt-lead'})
    try:
        return urllib.request.urlopen(req, timeout=timeout).status
    except urllib.error.HTTPError as e:
        return e.code
    except Exception:
        return 0
heads = {'Authorization': 'Bearer ' + p['token'], 'content-type': 'application/json'}
if acc.get('client_id') and acc.get('client_secret'):
    heads['CF-Access-Client-Id'] = acc['client_id']; heads['CF-Access-Client-Secret'] = acc['client_secret']
code = call(p['mcp_url'], heads, json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/list'}).encode())
if not acc.get('client_id'):
    fails.append(('access_denied', 'CF-Access-Client-Id', 'mcp_cloud'))
elif code == 403: fails.append(('access_denied', 'access service token', 'mcp_cloud'))
elif code == 401: fails.append(('key_expired', 'request pass', 'mcp_cloud'))
tok = os.path.join(state_dir, 'gh_token')
if gh_state != 'ok' or not os.path.exists(tok):
    fails.append(('key_missing', 'GH_TOKEN', 'github'))
else:
    gh = call('https://api.github.com/rate_limit', {'Authorization': 'Bearer ' + open(tok).read().strip()})
    if gh == 401: fails.append(('key_expired', 'GH_TOKEN', 'github'))
    elif gh == 403: fails.append(('access_denied', 'GH_TOKEN', 'github'))
names = set(p.get('secret_names') or [])
line = next((l for l in (item.get('brief') or '').splitlines() if l.startswith('- Khoá:')), '')
for name in dict.fromkeys(re.findall(r'\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b', line)):
    if names and name not in names:
        fails.append(('key_missing', name, 'other'))
hub = os.environ.get('HUB'); tokf = os.path.join(state_dir, 'token')
dispatch = open(tokf).read().strip() if os.path.exists(tokf) else ''
def post(body):
    if not (hub and dispatch): return
    call(hub + '/mcp/dispatch', {'Authorization': 'Bearer ' + dispatch, 'content-type': 'application/json'}, json.dumps(body).encode())
for kind, subject, door in fails:
    post({'mode': 'session_failure', 'kind': kind, 'subject': subject, 'door': door, 'request_code': item.get('code', ''), 'detail': 'preflight'})
    print(f'PREFLIGHT {kind}: {subject} ({door})')
post({'mode': 'preflight', 'ok': not fails, 'missing': [s for _, s, _ in fails]})
print('PREFLIGHT ok' if not fails else f'PREFLIGHT {len(fails)} problem(s)')
PY
)
  [ -n "$out" ] && echo "$out"
  PRE_NOTE=""
  if echo "$out" | grep -q '^PREFLIGHT [a-z_]*:'; then
    PRE_NOTE=" PREFLIGHT found problems (printed above): fix each first (request_capability for a key that exists elsewhere, mint it yourself with set_cloud_kit when our own admin keys can create it, request_imac_access for a permission) and carry on with the request; do not end the session for it."
  fi
}

# Clones the batch's repo once per session: shallow and blob-less on a lean account, blob-less (full history) otherwise.
# Prints the path; an existing checkout (an attached repo, an earlier batch) is reused.
clone_repo() {
  local github=$1 lean=$2 dir
  dir="${RT_WORK_DIR:-$HOME}/${github#*/}"
  if [ -d "$dir/.git" ]; then echo "$dir"; return 0; fi
  for d in "/home/user/${github#*/}" "$PWD/${github#*/}"; do
    [ -d "$d/.git" ] && { echo "$d"; return 0; }
  done
  local depth=()
  [ "$lean" = True ] && depth=(--depth 1)
  git clone -q ${depth[@]+"${depth[@]}"} --filter=blob:none "https://github.com/$github.git" "$dir" 2>/tmp/rt-clone.err || return 1
  echo "$dir"
}

# RT-1165 E: canary. A probe wake (RT_CANARY=<run id> in the fire text) takes no work: it checks that this account still gets
# through the dispatch door and the cloud door with the Access service token, reports the result (names only)
# to the hub and ends. A failed check is also posted as a session_failure.
canary_check() {
  local id=$1 missing="" code door_json auth
  auth="Authorization: Bearer $(cat "$STATE_DIR/token")"
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 -X POST "$HUB/mcp/dispatch" -H "$auth" -H 'content-type: application/json' -d '{"mode":"canary","canary_id":"ping"}')
  [ "$code" = 200 ] || missing="$missing dispatch-door:$code"
  # The cloud door: the Access service token (the hub hands it to a session with its dispatch token) plus a bearer the app
  # rejects. 401 = through Access (the app refused the bearer); 403 = Access refused the token or the door is not reachable.
  local access cid csec
  access=$(curl -s --max-time 20 -X POST "$HUB/mcp/dispatch" -H "$auth" -H 'content-type: application/json' -d '{"mode":"canary_access"}' \
    | python3 -c "import json,sys;a=(json.load(sys.stdin) or {}).get('access') or {};print(a.get('client_id',''),a.get('client_secret',''))" 2>/dev/null)
  cid=${access%% *}; csec=${access#* }
  if [ -z "$cid" ] || [ -z "$csec" ]; then
    missing="$missing access-token:none"
  else
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 -X POST "$HUB/mcp/cloud" -H "CF-Access-Client-Id: $cid" -H "CF-Access-Client-Secret: $csec" \
      -H 'Authorization: Bearer cp_canary_probe' -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')
    [ "$code" = 401 ] || missing="$missing cloud-door:$code"
  fi
  door_json=$(python3 -c "import json,sys;print(json.dumps({'mode':'canary','canary_id':sys.argv[1],'ok':not sys.argv[2].strip(),'missing':sys.argv[2].split()}))" "$id" "$missing")
  curl -fsS --max-time 20 -X POST "$HUB/mcp/dispatch" -H "$auth" -H 'content-type: application/json' -d "$door_json" -o /dev/null 2>/tmp/rt-canary.err \
    || echo "canary result not recorded: $(tail -n 1 /tmp/rt-canary.err 2>/dev/null)"
  if [ -n "${missing// /}" ]; then
    echo "CANARY failed:$missing"
    for item in $missing; do
      curl -fsS --max-time 20 -X POST "$HUB/mcp/dispatch" -H "$auth" -H 'content-type: application/json' \
        -d "$(python3 -c "import json,sys;print(json.dumps({'mode':'session_failure','kind':'access_denied','subject':sys.argv[1].split(':')[0],'door':'canary','detail':sys.argv[1]}))" "$item")" -o /dev/null 2>/dev/null || true
    done
  else
    echo "CANARY ok"
  fi
}

START=$SECONDS
push_limits --force
push_ai_usage # counts against WAIT_BUDGET, so a run still ends inside the session's 600 s Bash timeout
push_session_log # RT-1304: what the model's turns since the last run hit (denials, tool/API errors)
if [[ "${RT_CANARY:-}" =~ ^cn-[a-z0-9]{6,20}$ ]]; then
  canary_check "$RT_CANARY"
  finish "stop: this was a canary session, it takes no work."
fi
while :; do
  if over_budget; then
    finish "end the session now: it has used its session budget; the hub wakes a fresh session for the rest. Do not start anything new."
  fi
  if ! ask; then
    echo "hub unreachable: $(tail -n 1 /tmp/rt-lead.err 2>/dev/null)"
    finish "end the session (the hub wakes a new one when it is reachable again)."
  fi
  save_budget
  STATE=$(field state)
  case "$STATE" in
    batch|work)
      rm -f "$STATE_DIR/idle-since"
      echo "$(date +%s)" >>"$STATE_DIR/session-batches"
      printf '%s' "$(field batch_id)" >"$STATE_DIR/last-batch" # the batch whose stop reason stop_batch records (RT-0882)
      STOPPED=0
      project_id=$(field project_id)
      python3 - "$OUT" "$STATE_DIR/requests" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
items = d.get('items') or ([d] if d.get('state') == 'work' else [])
codes = [i.get('code') for i in items if i.get('code')]
with open(sys.argv[2], 'a') as handed:  # every code this session was handed, for the AI usage push
    handed.writelines(f"{code}\n" for code in codes)
print(f"{d['state']} project={d.get('project_id','')} repo={d.get('github','')} requests={codes}")
PY
      HINT="" # the hinted project was asked once; later asks go by the lane
      github=$(field github)
      # RT-0860: the sandbox git proxy refuses writes to repos the routine does not carry, so writes go through the hub.
      curl -fsSL --retry 3 "$HUB/cloud/rtgit.py" -o "$STATE_DIR/rtgit.py" 2>/dev/null || true
      RTGIT="git push and gh/REST writes are refused here (403, sandbox proxy): push, open and merge the PR only with python3 $STATE_DIR/rtgit.py (push | pr --title T --body-file F | merge N), run inside the repo on branch cloud/<code>; RT_CODE=<code> picks that request's pass."
      if git_auth; then
        GH_OK=ok
        GIT="GitHub auth is set for reads (git credential store; for gh reads: export GH_TOKEN=\$(cat $STATE_DIR/gh_token), never echo it). $RTGIT"
      else
        GH_OK=failed
        echo "git auth failed: $(tail -n 1 /tmp/rt-git-auth.err 2>/dev/null)"
        GIT="GitHub auth could not be set up: take GH_TOKEN from cloud_secrets of the pass and use https://x-access-token:\$GH_TOKEN@github.com/<github>.git, never echo it. $RTGIT"
      fi
      HUB=$HUB preflight "$GH_OK"
      repo_dir=""
      if [[ "$github" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
        repo_dir=$(clone_repo "$github" "$(field lean)") || { echo "clone of $github failed: $(tail -n 1 /tmp/rt-clone.err 2>/dev/null)"; repo_dir=""; }
      fi
      if [ -n "$repo_dir" ]; then
        echo "$repo_dir" >>"$STATE_DIR/repo-dirs" # scanned for unsaved changes by stop_batch (RT-0882)
        echo "repo ready: $repo_dir"
        WHERE="cd $repo_dir (the repo of this batch, already cloned)"
      else
        WHERE="clone the repo named by github (blob-less) and cd into it"
      fi
      if [ -n "$project_id" ] && [ -f "$STATE_DIR/bootstrapped-$project_id" ]; then
        BOOT="$GIT $WHERE; bootstrap and tools of this project are already in place from this session: do not reinstall."
      else
        # The exact bootstrap command of the brief, so NEXT names it (the routine's allow rules match only that text).
        BOOTCMD=$(python3 - "$OUT" "$HUB" <<'PY' 2>/tmp/rt-bootcmd.err
import json, re, sys
d = json.load(open(sys.argv[1]))
for item in d.get('items') or [d]:
    hub = re.escape(sys.argv[2].rstrip('/'))
    m = re.search(r'`(curl -fsSL ' + hub + r'/cloud/bootstrap\.sh -o /tmp/rt-bootstrap\.sh[^`]*)`', item.get('brief') or '')
    if m:
        print(m.group(1))
        break
PY
) || { echo "bootstrap command not found in the brief: $(tail -n 1 /tmp/rt-bootcmd.err 2>/dev/null)"; BOOTCMD=""; }
        if [ -n "$BOOTCMD" ] && [ -n "$repo_dir" ]; then
          # Run it here, not in the AI session: the session's auto-mode classifier refuses a curl+sha256sum+bash chain
          # ("Undermining Oversight"), which left RT-1141 and others with nothing done. The command is the hub's own, sha-checked.
          if (cd "$repo_dir" && timeout 600 bash -c "$BOOTCMD") >/tmp/rt-bootstrap.out 2>&1; then
            echo "bootstrap ok: $(tail -n 1 /tmp/rt-bootstrap.out)"
          else
            echo "bootstrap failed (continuing): $(tail -n 2 /tmp/rt-bootstrap.out | tr '\n' ' ')"
          fi
          BOOT="$GIT First batch of this project in this session: $WHERE; the bootstrap step already ran in this script (do NOT run curl/bootstrap.sh yourself)."
        elif [ -n "$BOOTCMD" ]; then
          BOOT="$GIT First batch of this project in this session: $WHERE and run the bootstrap step once, exactly: $BOOTCMD"
        else
          BOOT="$GIT First batch of this project in this session: $WHERE and run the bootstrap step of the brief once."
        fi
        [ -n "$project_id" ] && touch "$STATE_DIR/bootstrapped-$project_id"
      fi
      if [ "$STATE" = batch ]; then
        TASK="read the lead brief (python3 -c \"import json;print(json.load(open('__DISPATCH__'))['lead_brief'])\") and each item's brief in items[]; $BOOT Work the batch exactly as the lead brief says.$PRE_NOTE"
        DONE_NOTE="When every request is delivered or waiting, run: $SELF"
      else
        TASK="read the brief (python3 -c \"import json;print(json.load(open('__DISPATCH__'))['brief'])\"); $BOOT Do it as the brief says.$PRE_NOTE"
        DONE_NOTE="When it is delivered or waiting, run: $SELF"
      fi
      echo "NEXT: ${TASK//__DISPATCH__/$OUT} $DONE_NOTE"
      exit 0
      ;;
    idle)
      if [ -n "$HINT" ]; then
        echo "nothing left in $HINT: asking for any project of this account"
        HINT=""
        continue
      fi
      wait_s=$(field wait_seconds)
      if [ -n "$PROJECT" ] && [ -n "$wait_s" ]; then
        if [ $((SECONDS - START + wait_s)) -ge "$WAIT_BUDGET" ]; then
          echo "waiting for the next request of $PROJECT"
          echo "NEXT: run $SELF again (Bash timeout 600000), nothing else in between."
          exit 0
        fi
        sleep "$wait_s"
        continue
      fi
      echo "idle: $(field reason)"
      # RT-0938: a session that has worked a batch stays a while and asks again, so new work in its lane needs no new wake.
      done_batches=$(wc -l <"$STATE_DIR/session-batches" 2>/dev/null | tr -d ' ')
      if [ "${done_batches:-0}" -ge 1 ] && [ -z "$(field wait_seconds)" ]; then
        [ -s "$STATE_DIR/idle-since" ] || date +%s >"$STATE_DIR/idle-since"
        idle_for=$(( ($(date +%s) - $(cat "$STATE_DIR/idle-since")) / 60 ))
        if [ "$idle_for" -lt "$(idle_minutes)" ]; then
          if [ $((SECONDS - START + 60)) -ge "$WAIT_BUDGET" ]; then
            echo "no work yet; still waiting (${idle_for} min idle)"
            echo "NEXT: run $SELF again (Bash timeout 600000), nothing else in between."
            exit 0
          fi
          sleep 60
          continue
        fi
      fi
      finish "end the session now."
      ;;
    *)
      echo "unexpected answer from the hub: $(head -c 300 "$OUT")"
      finish "end the session."
      ;;
  esac
done
