import { describe, expect, it } from 'vitest';
import { assess, runInfraReview } from '../src/services/infra';
import { collect, flyPrometheus, type MetricsSource, type Sample } from '../src/services/infraMetrics';
import { act } from '../src/services/workflow';
import type { Send } from '../src/services/fleet';
import { OWNER, ctxOf, testEnv } from './d1';

const outbox = () => {
  const sent: Array<{ content: string; call: boolean }> = [];
  const send: Send = async (content, call) => { sent.push({ content, call }); };
  return { sent, send };
};

/** A Prometheus stand-in: answers each query by a keyword found in it. */
const fakeSource = (answers: Record<string, Sample[]>): MetricsSource => async (_org, query) => {
  const hit = Object.keys(answers).find((k) => query.includes(k));
  return hit ? answers[hit]! : [];
};

const SICK: Record<string, Sample[]> = {
  'exit_oom[24h]': [{ app: 'pda-db', value: 1 }],
  'mem_available / fly_instance_memory_mem_total)[24h': [{ app: 'pda-db', value: 0.98 }, { app: 'pda-api', value: 0.4 }, { app: 'stray-app', value: 0.97 }],
  'mem_total[24h])) / 1048576': [{ app: 'pda-db', value: 461.5 }],
};

const MORNING = Date.parse('2026-11-19T07:30:00+07:00');

function envWithApps() {
  const env = testEnv();
  (env.DB as unknown as { raw: { exec: (sql: string) => void } }).raw.exec(
    `INSERT INTO infra_apps (app, fly_org, project_id, role) VALUES ('pda-api', 'org-a', 'pad-order', 'app'), ('pda-db', 'org-a', 'pad-order', 'db')`,
  );
  return env;
}

describe('assess', () => {
  it('does not warn about CPU load 2.0 on 2 CPUs', () => {
    expect(assess({ app: 'a', loadP95: 2.0, cpus: 2 })).toEqual([]);
  });

  it('flags kills, full disks, memory and CPU against fixed limits', () => {
    expect(assess({ app: 'a', memPeak: 0.5, diskPeak: 0.3, loadP95: 0.2, cpus: 1 })).toEqual([]);
    const sick = assess({ app: 'a', oom24h: 1, diskPeak: 0.93, memPeak: 0.95, memMb: 512, loadP95: 3.2, cpus: 2 });
    expect(sick.map((f) => f.level)).toEqual(['critical', 'critical', 'warning', 'warning']);
    expect(sick[0]!.text).toContain('hết bộ nhớ');
    expect(sick[2]!.text).toContain('95% của 512 MB');
    expect(assess({ app: 'a', oom7d: 2 })[0]).toMatchObject({ level: 'warning' });
    expect(assess({ app: 'a', diskPeak: 0.5, diskFullSoon: true })[0]!.text).toContain('2 tuần');
  });
});

describe('collect', () => {
  it('reads CPU count, memory size and disk over 24h so a stopped machine is still measured', async () => {
    const rangeOnly: MetricsSource = async (_org, q) => {
      if (!q.includes('[24h')) return [];
      if (q.includes('fly_instance_cpu')) return [{ app: 'pda-db', value: 2 }];
      if (q.includes('mem_total[24h]')) return [{ app: 'pda-db', value: 4096 }];
      if (q.includes('filesystem_blocks_avail')) return [{ app: 'pda-db', value: 0.4 }];
      return [];
    };
    const m = (await collect(rangeOnly, ['org-a'])).get('pda-db');
    expect(m).toMatchObject({ cpus: 2, memMb: 4096, diskPeak: 0.4 });
  });

  it('merges every query per app and reads the disk trend as a yes/no', async () => {
    const m = await collect(fakeSource({ ...SICK, predict_linear: [{ app: 'pda-db', value: -5 }] }), ['org-a']);
    expect(m.get('pda-db')).toMatchObject({ oom24h: 1, memPeak: 0.98, memMb: 461.5, diskFullSoon: true });
  });

  it('sends the read-only token and refuses loudly when it is rejected', async () => {
    const seen: string[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      seen.push((init.headers as Record<string, string>).Authorization!);
      return new Response('{}', { status: 401 });
    }) as unknown as typeof fetch;
    const source = flyPrometheus(testEnv({ FLY_METRICS_TOKENS: '{"org-a":"fm2_abc"}' }), fetcher)!;
    await expect(source('org-a', 'up')).rejects.toThrow('refused');
    expect(seen).toEqual(['FlyV1 fm2_abc']);
    expect(flyPrometheus(testEnv())).toBeNull();
  });
});

describe('daily infrastructure review', () => {
  it('opens one approved request per sick project, then adds each day to it while open', async () => {
    const env = envWithApps();
    const { sent, send } = outbox();
    const source = fakeSource(SICK);
    expect(await runInfraReview(env, Date.parse('2026-11-19T06:00:00+07:00'), send, source)).toBe(false); // before 07:00
    const first = await runInfraReview(env, MORNING, send, source);
    expect(first).toMatchObject({ unmapped: ['stray-app'] });
    const id = (first as { filed: number[] }).filed[0]!;
    const row = await env.DB.prepare('SELECT status, priority, type, description FROM requests WHERE id = ?').bind(id).first<Record<string, string>>();
    expect(row).toMatchObject({ status: 'approved', priority: 'urgent', type: 'change' });
    expect(row!.description).toContain('Cơ sở dữ liệu: bị dừng 1 lần vì hết bộ nhớ');
    expect(row!.description).not.toContain('pda-db'); // app names stay in the internal note
    expect(sent[0]).toMatchObject({ call: true });
    expect(await runInfraReview(env, MORNING + 3600_000, send, source)).toBe(false); // once a day

    const next = await runInfraReview(env, MORNING + 86_400_000, send, source);
    expect((next as { filed: number[] }).filed).toEqual([id]);
    const comments = await env.DB.prepare('SELECT body, internal FROM comments WHERE request_id = ? ORDER BY id').bind(id).all<{ body: string; internal: number }>();
    expect(comments.results.map((c) => c.internal)).toEqual([1, 0, 1]);
    expect(comments.results[1]!.body).toContain('Kiểm tra hạ tầng ngày 2026-11-20');

    await act(ctxOf(env, OWNER), id, 'cancel', { note: 'Đã xử lý ngoài hệ thống.' });
    const third = await runInfraReview(env, MORNING + 2 * 86_400_000, send, source);
    expect((third as { filed: number[] }).filed[0]).not.toBe(id); // a closed one is not reopened: a new request
  });

  it('stays quiet when nothing is short and retries a day whose reading failed', async () => {
    const env = envWithApps();
    const { sent, send } = outbox();
    expect(await runInfraReview(env, MORNING, send, fakeSource({}))).toEqual({ filed: [], unmapped: [] });
    expect(sent).toEqual([]);
    const env2 = envWithApps();
    const broken: MetricsSource = async () => { throw new Error('HTTP 502'); };
    await expect(runInfraReview(env2, MORNING, send, broken)).rejects.toThrow('502');
    expect(await runInfraReview(env2, MORNING + 300_000, send, fakeSource(SICK))).not.toBe(false);
  });
});
