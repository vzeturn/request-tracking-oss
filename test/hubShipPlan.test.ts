import { describe, expect, it } from 'vitest';
import type { AcceptVerdict } from '../src/ai/acceptCheck';
import {
  exitOutcome, isVersionCriterion, maskSecrets, mergeShaOf, parseShipProjects, parseTestCounts, planShip, publicShaForms,
  safeDeployCommand, shipOn, versionMatches, verifyLines, type ShipCandidate,
} from '../src/services/hubShipPlan';
import { redact } from '../src/services/evidence';

// RT-1621 (ADR 0168): the pure half of the hub's ship job.

const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const CONFIG = JSON.stringify({
  'request-tracking': {
    deploy: 'pnpm install --frozen-lockfile && pnpm run deploy', version_url: 'https://rt.example/health/version',
    secrets: ['CLOUDFLARE_API_TOKEN'], pages: ['https://rt.example/'], timeout_s: 2400,
  },
});
const project = parseShipProjects(CONFIG).get('request-tracking');
const row = (over: Partial<ShipCandidate> = {}): ShipCandidate => ({
  status: 'approved', requires_imac: 0, owner_hold: 0, waiting_on: '', priority: 'medium', type: 'change', severity: null,
  title: 'Sửa chữ trên trang tài liệu', description: 'Đổi câu hướng dẫn cho rõ hơn.', router_risky: 0, owner_only: 0,
  files: ['docs/PLAYBOOK.md'], ...over,
});

describe('ship settings', () => {
  it('reads a valid project and drops one with an unsafe command, a plain-http version url or a reserved secret name', () => {
    const map = parseShipProjects(JSON.stringify({
      good: { deploy: './deploy/fly/deploy.sh', version_url: 'https://a.example/health/version', secrets: ['FLY_API_TOKEN'] },
      shell: { deploy: 'pnpm run deploy; curl https://evil', version_url: 'https://a.example/v' },
      subst: { deploy: 'echo $FLY_API_TOKEN', version_url: 'https://a.example/v' },
      http: { deploy: 'pnpm run deploy', version_url: 'http://a.example/v' },
      path: { deploy: 'pnpm run deploy', version_url: 'https://a.example/v', secrets: ['PATH'] },
      preload: { deploy: 'pnpm run deploy', version_url: 'https://a.example/v', secrets: ['LD_PRELOAD'] },
      stamp: { deploy: 'pnpm run deploy', version_url: 'https://a.example/v', secrets: ['SOURCE_VERSION'] },
      tmp: { deploy: 'pnpm run deploy', version_url: 'https://a.example/v', secrets: ['TMPDIR'] },
    }));
    expect([...map.keys()]).toEqual(['good']);
    expect(map.get('good')).toMatchObject({ secrets: ['FLY_API_TOKEN'], pages: [], timeout_s: 1800 });
    expect(project?.timeout_s).toBe(2400);
    expect(parseShipProjects('not json').size).toBe(0);
  });

  it('allows only plain words joined by &&', () => {
    expect(safeDeployCommand('pnpm install --frozen-lockfile && pnpm run deploy')).toBe(true);
    for (const bad of ['a | b', 'a > f', 'a `id`', 'a & b', "a 'b'", 'a\nb', '']) expect(safeDeployCommand(bad)).toBe(false);
  });

  it('is on by default, off by the setting, and off once hub_easy_until has passed', () => {
    const now = Date.parse('2026-11-29T10:00:00Z');
    expect(shipOn('', '', now)).toBe(true);
    expect(shipOn('on', '2026-12-31T00:00:00Z', now)).toBe(true);
    expect(shipOn('OFF', '', now)).toBe(false);
    expect(shipOn('on', '2026-11-01T00:00:00Z', now)).toBe(false);
  });
});

describe('ship planner', () => {
  it('ships a plain approved docs change of an opted-in project', () => {
    expect(planShip(row(), project)).toEqual({ ok: true });
  });

  it.each([
    ['not opted in', row(), undefined, 'hub_ship_projects'],
    ['needs the iMac', row({ requires_imac: 1 }), project, 'iMac'],
    ['owner hold', row({ owner_hold: 1 }), project, 'giữ'],
    ['waiting', row({ waiting_on: 'owner' }), project, 'chờ owner'],
    ['owner only', row({ owner_only: 1 }), project, 'chủ dự án quyết'],
    ['urgent', row({ priority: 'urgent' }), project, 'khẩn cấp'],
    ['router risky', row({ router_risky: 1 }), project, 'rủi ro'],
    ['money words', row({ title: 'Sửa trang thanh toán' }), project, 'money'],
    ['auth words', row({ description: 'Đổi màn đăng nhập' }), project, 'auth'],
    ['migration path', row({ files: ['migrations/0147_x.sql'] }), project, 'path'],
    ['severe bug', row({ type: 'bug', severity: 'critical' }), project, 'severe'],
    ['not approved', row({ status: 'in_progress' }), project, 'in_progress'],
  ])('does not ship when %s', (_label, candidate, config, why) => {
    const plan = planShip(candidate, config);
    expect(plan.ok).toBe(false);
    expect(plan.ok ? '' : plan.reason).toContain(why);
  });
});

describe('deploy exit codes', () => {
  it('goes on only on 0 and names every other exit', () => {
    expect(exitOutcome(0).outcome).toBe('ok');
    expect(exitOutcome(1).outcome).toBe('refused');
    expect(exitOutcome(2).outcome).toBe('rolled_back');
    expect(exitOutcome(3).outcome).toBe('downtime');
    expect(exitOutcome(7).outcome).toBe('failed');
    expect(exitOutcome(null).outcome).toBe('timeout');
    expect(exitOutcome(0, true).outcome).toBe('timeout');
    expect(exitOutcome(3).text).toContain('exit 3');
  });
});

describe('running version', () => {
  it('matches the merge SHA by prefix either way, never a different commit', () => {
    expect(versionMatches(JSON.stringify({ version: '1.2.3', commit: SHA }), SHA)).toBe(true);
    expect(versionMatches('{"sha":"a1b2c3d4e"}', SHA)).toBe(true);
    expect(versionMatches(`commit ${SHA}`, 'a1b2c3d4e')).toBe(true);
    expect(versionMatches('{"sha":"ffffffffff"}', SHA)).toBe(false);
    expect(versionMatches('{"sha":"a1b2c3"}', SHA)).toBe(false);
    expect(versionMatches(SHA, 'not-a-sha')).toBe(false);
  });

  it('reads the merge SHA from the merged event or the code job comment', () => {
    expect(mergeShaOf(JSON.stringify({ repo: 'o/r', sha: SHA.toUpperCase(), pr: 5 }))).toBe(SHA);
    expect(mergeShaOf(JSON.stringify({ merge_sha: SHA }))).toBe(SHA);
    expect(mergeShaOf('PR đã merge bằng merge commit a1b2c3d4e. Hub không triển khai')).toBe('a1b2c3d4e');
    expect(mergeShaOf('no sha here')).toBe('');
  });
});

describe('secret redaction', () => {
  it('masks every kit value and secret-looking string in deploy output', () => {
    const token = 'FlyV1 fm2_lJPECAAAAAAAAMqvxBAbcdefghijklmnop';
    const out = maskSecrets(`deploying with ${token}\nghp_abcdefghijklmnopqrstuvwxyz0123\nok`, [token, 'abc']);
    expect(out).not.toContain(token);
    expect(out).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123');
    expect(out).toContain('ok');
  });
});

describe('public merge SHA (RT-1621: verify must see the merge SHA)', () => {
  const OTHER = 'f'.repeat(40);
  it('keeps the allowed merge SHA, full and short, and still masks every other 40-hex value', () => {
    const out = redact(`version ${SHA} (${SHA.slice(0, 9)}), build ${OTHER}`, [], publicShaForms(SHA));
    expect(out).toContain(SHA);
    expect(out).toContain(SHA.slice(0, 9));
    expect(out).not.toContain(OTHER);
  });
  it('without an allowlist a full SHA stays masked as before', () => {
    expect(redact(`commit ${SHA}`)).not.toContain(SHA);
  });
  it('a value passed in secrets is masked even when the allowlist names it or a longer run contains the SHA', () => {
    const token = 'tok-9f8e7d6c5b4a39281706';
    const out = redact(`token ${token} sha ${SHA}`, [token], publicShaForms(SHA));
    expect(out).not.toContain(token);
    expect(out).toContain(SHA);
    expect(redact(`sha ${SHA}`, [SHA], publicShaForms(SHA))).not.toContain(SHA);
    // Inside a longer hex run the SHA is not a whole token: the run is masked whole.
    expect(redact(`key ${SHA}${'0'.repeat(24)}`, [], publicShaForms(SHA))).not.toContain(SHA);
  });
  it('the public forms are the full SHA and its short forms; anything not a SHA gives none', () => {
    expect(publicShaForms(SHA.toUpperCase())).toEqual([SHA, SHA.slice(0, 12), SHA.slice(0, 9), SHA.slice(0, 7)]);
    expect(publicShaForms('not-a-sha')).toEqual([]);
  });
});

describe('version criterion (RT-1621)', () => {
  const URL_ = 'https://rt.example/health/version';
  it('reads a criterion that only asks the version URL for the merge commit', () => {
    expect(isVersionCriterion(`GET /health/version returns commit ${SHA}`, URL_, SHA)).toBe(true);
    expect(isVersionCriterion(`GET ${URL_} trả về commit ${SHA.slice(0, 9)}`, URL_, SHA)).toBe(true);
    expect(isVersionCriterion('- GET /health/version returns commit <40-hex sha>.', URL_, SHA)).toBe(true);
    expect(isVersionCriterion(`/health/version hiện đúng merge commit`, URL_, SHA)).toBe(true);
  });
  it('anything more, another SHA or another host is left to the verify pass', () => {
    expect(isVersionCriterion(`GET /health/version returns commit ${'f'.repeat(40)}`, URL_, SHA)).toBe(false);
    expect(isVersionCriterion(`GET /health/version returns commit ${SHA} and the printer page shows the toggle`, URL_, SHA)).toBe(false);
    expect(isVersionCriterion(`GET https://staging.example/health/version returns commit ${SHA}`, URL_, SHA)).toBe(false);
    expect(isVersionCriterion('GET /health/version returns 200', URL_, SHA)).toBe(false);
    expect(isVersionCriterion(`Commit ${SHA} is merged`, URL_, SHA)).toBe(false);
  });
});

describe('test counts', () => {
  it('reads vitest, jest and dotnet summaries', () => {
    expect(parseTestCounts(' Test Files  3 passed (3)\n      Tests  41 passed (41)\n')).toEqual({ passed: 41, failed: 0 });
    expect(parseTestCounts('      Tests  2 failed | 39 passed (41)')).toEqual({ passed: 39, failed: 2 });
    expect(parseTestCounts('Tests:       1 failed, 11 passed, 12 total')).toEqual({ passed: 11, failed: 1 });
    expect(parseTestCounts('Passed!  - Failed:     0, Passed:    57, Skipped: 0')).toEqual({ passed: 57, failed: 0 });
    expect(parseTestCounts('nothing ran')).toBeNull();
  });
});

describe('verify lines', () => {
  const verdict = (criteria: AcceptVerdict['criteria']): AcceptVerdict => ({ criteria, overall: 'pass', missing_tools: [], summary: '' } as AcceptVerdict);
  const deploy = `Triển khai: GET https://rt.example/health/version -> commit ${SHA.slice(0, 9)} đang chạy.`;

  it('numbers checked lines as "N. criterion: where -> what seen" after the deploy line', () => {
    const v = verifyLines(verdict([
      { criterion: 'Trang tài liệu có câu mới', status: 'met', evidence: 'GET https://rt.example/docs -> thấy câu "Chọn dự án"', needed: '', provider: 'team', clear: true },
      { criterion: 'Liên kết README đúng', status: 'met', evidence: 'read_repo_changes PR #5 -> README trỏ docs/adr/0168', needed: '', provider: 'team', clear: true },
    ]), deploy);
    expect(v.blockers).toEqual([]);
    expect(v.partnerCheck).toBe('');
    expect(v.verification.split('\n')).toEqual([
      deploy,
      '1. Trang tài liệu có câu mới: GET https://rt.example/docs -> thấy câu "Chọn dự án"',
      '2. Liên kết README đúng: read_repo_changes PR #5 -> README trỏ docs/adr/0168',
    ]);
  });

  it('blocks on a criterion not met or one the team should have checked, and moves device lines to partner_check', () => {
    const v = verifyLines(verdict([
      { criterion: 'Nút mới hiện', status: 'not_met', evidence: 'GET / -> không thấy nút', needed: '', provider: 'team', clear: true },
      { criterion: 'Log có dòng mới', status: 'needs_evidence', evidence: '', needed: 'đọc log', provider: 'team', clear: true },
      { criterion: 'In trên máy in bếp', status: 'external', evidence: '', needed: 'in thử trên máy in thật', provider: 'partner', clear: true },
    ]), deploy);
    expect(v.blockers).toHaveLength(2);
    expect(v.blockers[0]).toMatch(/^1\. Nút mới hiện: chưa đạt/);
    expect(v.blockers[1]).toMatch(/^2\. Log có dòng mới: hub chưa kiểm được/);
    expect(v.partnerCheck).toBe('3. In trên máy in bếp: in thử trên máy in thật');
  });

  it('blocks when the verdict lists no criterion', () => {
    expect(verifyLines(verdict([]), deploy).blockers).toHaveLength(1);
  });
});
