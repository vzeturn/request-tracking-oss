#!/usr/bin/env node
// One front door for the routine loop (`pnpm x <command>`): check -> pr -> ship, plus quick looks at the hub.
// No dependencies; every step stops on the first failure and says what it ran.
//   check            typecheck + only the tests related to files you changed (vitest related)
//   pr "<msg>"       from a clean-or-dirty master: branch, commit (Conventional Commits), push, open PR, merge (merge commit)
//   ship "<msg>"     check + pr + pull master + pnpm deploy (golden gate still applies)
//   golden           is eval/golden-pass.json valid for the current fingerprint? (else: pnpm eval:golden)
//   owner            requests waiting on the owner / marked requires_imac (read-only D1 query)
//   --help
import { spawnSync } from 'node:child_process';

const ATTRIBUTION = 'Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>';
const PR_FOOTER = '🤖 Generated with [Claude Code](https://claude.com/claude-code)';
const [command, ...rest] = process.argv.slice(2);

function run(cmd, args, { capture = false, allowFail = false } = {}) {
  console.log(`\n$ ${cmd} ${args.join(' ')}`);
  const res = spawnSync(cmd, args, { encoding: 'utf8', stdio: capture ? ['inherit', 'pipe', 'inherit'] : 'inherit' });
  if (res.status !== 0 && !allowFail) { console.error(`\nstopped: ${cmd} exited ${res.status}`); process.exit(res.status ?? 1); }
  return (res.stdout ?? '').trim();
}
const git = (...a) => run('git', a, { capture: true });

function changedFiles() {
  const names = `${git('diff', '--name-only', 'HEAD')}\n${git('ls-files', '--others', '--exclude-standard')}`;
  return names.split('\n').filter((f) => /\.(ts|tsx)$/.test(f) && !f.startsWith('node_modules'));
}

function check() {
  run('pnpm', ['typecheck']);
  const files = changedFiles();
  if (files.length) run('pnpm', ['exec', 'vitest', 'run', '--passWithNoTests', 'related', ...files]);
  else console.log('no changed ts files: tests skipped');
}

function slug(message) {
  return message.toLowerCase().replace(/^[a-z]+(\([^)]*\))?!?:\s*/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
}

function pr(message) {
  if (!message) { console.error('usage: pr "feat: what changed"'); process.exit(2); }
  if (!/^(feat|fix|refactor|chore|docs|test|perf)(\([^)]*\))?!?: /.test(message)) { console.error('message must be a Conventional Commit'); process.exit(2); }
  if (!git('status', '--porcelain')) { console.error('nothing to commit'); process.exit(2); }
  const base = git('rev-parse', '--abbrev-ref', 'HEAD');
  const branch = base === 'master' ? `${message.split(':')[0].replace(/\(.*\)/, '')}/${slug(message)}` : base;
  if (base === 'master') run('git', ['checkout', '-b', branch]);
  run('git', ['add', '-A']);
  run('git', ['commit', '-m', `${message}\n\n${ATTRIBUTION}`]);
  run('git', ['push', '-u', 'origin', branch]);
  const url = run('gh', ['pr', 'create', '--title', message, '--body', `${message}\n\n${PR_FOOTER}`], { capture: true }).split('\n').pop();
  run('gh', ['pr', 'merge', url, '--merge']);
  run('git', ['checkout', 'master']);
  run('git', ['pull', '--ff-only']);
  console.log(`\nmerged: ${url}`);
}

function ship(message) {
  check();
  pr(message);
  run('pnpm', ['run', 'deploy']);
}

function golden() {
  run('node', ['scripts/golden-gate.mjs']);
}

function owner() {
  const sql = "SELECT id, status, waiting_on, requires_imac FROM requests WHERE waiting_on='owner' OR (requires_imac=1 AND status NOT IN ('done','closed','rejected')) ORDER BY id";
  run('pnpm', ['exec', 'wrangler', 'd1', 'execute', 'rt-db', '--remote', '--command', sql]);
}

const commands = { check, pr: () => pr(rest.join(' ')), ship: () => ship(rest.join(' ')), golden, owner };
if (!command || command === '--help' || !commands[command]) {
  console.log(readHelp());
  process.exit(command && command !== '--help' ? 2 : 0);
}
commands[command]();

function readHelp() {
  return 'commands: check | pr "<msg>" | ship "<msg>" | golden | owner  (see header of scripts/dev.mjs)';
}
