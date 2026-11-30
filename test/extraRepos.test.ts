import { describe, expect, it } from 'vitest';
import { mountDir, parseExtraRepos, projectExtraRepos } from '../src/services/extraRepos';
import { loopEnv, raw } from './acceptKit';

// RT-1626: secondary repos of a project from setting git_relay_extra_repos (both the RT-1625 and the object form).

const setting = (value: string) => {
  const env = loopEnv();
  raw(env).prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run('git_relay_extra_repos', value, '2026-11-30T00:00:00Z');
  return env;
};

describe('secondary repos (RT-1626)', () => {
  it('reads the RT-1625 string form and the object form with dir and read_only', () => {
    expect(parseExtraRepos(JSON.stringify({
      'example-org/acme-pms': 'pad-order',
      'example-org/Docs_Repo': { project: 'pad-order', dir: 'docs', read_only: true },
    }))).toEqual([
      { repo: 'example-org/acme-pms', project: 'pad-order', dir: 'acme-pms', readOnly: false },
      { repo: 'example-org/Docs_Repo', project: 'pad-order', dir: 'docs', readOnly: true },
    ]);
  });

  it('leaves out unreadable values and bad entries instead of trusting them', () => {
    expect(parseExtraRepos('not json')).toEqual([]);
    expect(parseExtraRepos('[1]')).toEqual([]);
    expect(parseExtraRepos(JSON.stringify({ 'no-slash': 'p', 'o/r': { dir: 'x' }, 'o/s': { project: 'p', dir: '../x' }, 'o/t': 'p' })))
      .toEqual([{ repo: 'o/t', project: 'p', dir: 't', readOnly: false }]);
    expect(mountDir('o/Has Space')).toBe('');
    expect(mountDir('o/Acme.PMS')).toBe('acme.pms');
  });

  it('gives a project its repos in order, never the main repo, one per dir, at most three', async () => {
    const env = setting(JSON.stringify({
      'o/web': 'pad-order', 'o/api': 'pad-order', 'o/api2': { project: 'pad-order', dir: 'api' }, 'o/other': 'sea',
      'o/b': 'pad-order', 'o/c': 'pad-order',
    }));
    expect((await projectExtraRepos(env, 'pad-order', 'o/web')).map((e) => e.repo)).toEqual(['o/api', 'o/b', 'o/c']);
    expect(await projectExtraRepos(env, 'nobody', 'o/web')).toEqual([]);
  });
});
