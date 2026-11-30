import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ACTIONS } from '../src/shared';
import { KNOWN_EVENT_KINDS, lookOf, UNKNOWN_LOOK } from '../web/src/pages/detail/timeline/looks';
import { t, tVi } from '../web/src/i18n';

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : [];
  });

/** Every event kind the server can write: literals passed to eventStmt, *_EVENT constants and raw INSERTs. */
function writtenKinds(): Set<string> {
  const kinds = new Set<string>();
  for (const path of files('src')) {
    const text = readFileSync(path, 'utf8');
    for (const call of text.matchAll(/eventStmt\(\s*[^,]+,\s*[^,]+,\s*([^,]+),/g)) {
      for (const literal of call[1]!.matchAll(/'([a-z_]+)'/g)) kinds.add(literal[1]!);
    }
    for (const constant of text.matchAll(/export const \w+_EVENT = '([a-z_]+)'/g)) kinds.add(constant[1]!);
    // Raw inserts: the value at the position of the `kind` column, when it is a literal (a `?` is found through its caller).
    for (const insert of text.matchAll(/INSERT INTO events \(([^)]*)\)\s*VALUES \(([^)]*)\)/g)) {
      const at = insert[1]!.split(',').map((c) => c.trim()).indexOf('kind');
      const literal = /^'([a-z_]+)'$/.exec(insert[2]!.match(/'[^']*'|\?/g)?.[at] ?? '');
      if (literal) kinds.add(literal[1]!);
    }
    // Local helpers that take the kind as their third argument (logEvent(env, id, 'kind', ...)).
    for (const call of text.matchAll(/\blogEvent\([^,]+,[^,]+,\s*'([a-z_]+)'/g)) kinds.add(call[1]!);
  }
  return kinds;
}

describe('timeline event labels', () => {
  it('finds the kinds the server writes (sanity check of the scan)', () => {
    const kinds = writtenKinds();
    for (const kind of ['created', 'answered', 'file_added', 'ai_accept_sendback', 'ops_handover', 'auto_accept_notice']) {
      expect(kinds, kind).toContain(kind);
    }
  });

  it('gives every written kind its own bilingual label', () => {
    const missing = [...writtenKinds()].filter((kind) => !KNOWN_EVENT_KINDS.includes(kind));
    expect(missing, 'add these kinds to EVENT_LOOK in web/src/pages/detail/timeline/looks.ts').toEqual([]);
  });

  it('labels every workflow action', () => {
    for (const action of ACTIONS) expect(lookOf(`action:${action}`)).not.toBe(UNKNOWN_LOOK);
  });

  it('shows a plain word, never the internal code, for a kind it does not know', () => {
    expect(tVi(lookOf('some_future_kind').label)).toBe('Cập nhật khác');
    expect(t(lookOf('action:teleport').label)).toBe('Other update');
  });
});
