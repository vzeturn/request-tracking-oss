import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { ACCEPT_LESSONS_READS_PER_HOUR, acceptLessonsTool, readAcceptLessons } from '../src/services/acceptLessons';
import { delivered, loopEnv, raw } from './acceptKit';

// RT-1578: the acceptance assistant reads the lesson book of the project of the request under check, logged.

const text = (r: { content: unknown[] }): string => (r.content[0] as { text: string }).text;
const logs = (env: Env): Array<{ request_id: number; actor: string }> =>
  raw(env).prepare("SELECT request_id, actor FROM inspect_reads WHERE tool = 'accept_read_project_lessons' ORDER BY id").all() as never;

async function setup(): Promise<{ env: Env; id: number; project: string }> {
  const env = loopEnv();
  const id = await delivered(env);
  const project = (raw(env).prepare('SELECT project_id FROM requests WHERE id = ?').get(id) as { project_id: string }).project_id;
  raw(env).prepare(
    "INSERT INTO lessons (event_id, request_id, project_id, source, pattern, title, cause, rule, target, model, cost_usd, created_at) VALUES (1, ?, ?, 'sendback', 'accept-with-empty-tests', 'Empty test report', 'tests 0/0', 'Count it as no report. password=Hunter2-very-secret', 'code', 'm', 0, '2026-11-28T00:00:00.000Z')",
  ).run(id, project);
  raw(env).prepare("INSERT INTO lesson_patterns (project_id, pattern, hits, fix_request_id, first_at, last_at) VALUES (?, 'accept-with-empty-tests', 1, NULL, '2026-11-28T00:00:00.000Z', '2026-11-28T00:00:00.000Z')").run(project);
  return { env, id, project };
}

describe('readAcceptLessons', () => {
  it('reads the book of the request project as untrusted data, masks secrets and logs the read', async () => {
    const { env, id } = await setup();
    const read = await readAcceptLessons(env, id);
    expect(read.isError).toBe(false);
    expect(text(read)).toMatch(/^<untrusted_data source="project_lessons">/);
    expect(text(read)).toContain('accept-with-empty-tests');
    expect(text(read)).not.toContain('Hunter2-very-secret');
    expect(logs(env)).toEqual([{ request_id: id, actor: 'accept' }]);
  });

  it('never shows another project, and an unknown request is NOT_FOUND', async () => {
    const { env, id } = await setup();
    raw(env).prepare(
      "INSERT INTO lessons (event_id, request_id, project_id, source, pattern, title, cause, rule, target, model, cost_usd, created_at) VALUES (2, ?, 'other-proj', 'reopen', 'secret-other', 't', 'c', 'r', 'rule', 'm', 0, '2026-11-28T00:00:00.000Z')",
    ).run(id);
    expect(text(await readAcceptLessons(env, id))).not.toContain('secret-other');
    expect(text(await readAcceptLessons(env, 99999))).toMatch(/^NOT_FOUND/);
  });

  it('stops at the hourly quota and logs the refusal', async () => {
    const { env, id } = await setup();
    for (let i = 0; i < ACCEPT_LESSONS_READS_PER_HOUR; i += 1) await readAcceptLessons(env, id);
    expect(text(await readAcceptLessons(env, id))).toMatch(/^RATE_LIMITED/);
    expect(logs(env)).toHaveLength(ACCEPT_LESSONS_READS_PER_HOUR + 1);
  });

  it('offers a tool with no argument', () => {
    expect(acceptLessonsTool.name).toBe('read_project_lessons');
    expect(acceptLessonsTool.input_schema.properties).toEqual({});
  });
});
