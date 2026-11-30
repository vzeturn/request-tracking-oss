// Runs SQL on the journeys' local D1 (the state e2e/serve.mjs created), to seed rows no API writes (e.g. lessons).
import { execFileSync } from 'node:child_process';

/** @param {string} text */
export function localSql(text) {
  execFileSync('npx', ['wrangler', 'd1', 'execute', 'rt-db-e2e', '--local', '-c', 'e2e/wrangler.e2e.jsonc', '--persist-to', 'e2e/.state', '--command', text],
    { stdio: 'ignore' });
}
