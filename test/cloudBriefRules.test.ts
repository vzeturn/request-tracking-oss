import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SANDBOX_FACTS, bootstrapCommand, bootstrapRules, bootstrapStep, briefSite, cloudBrief } from '../src/services/cloudBrief';
import { cloudBriefLean } from '../src/services/cloudBriefLean';

const pass = { token: 't', mcp_url: 'https://x/mcp', expires_at: 'e', secret_names: [] };
const request = { code: 'RT-0001', title: 'Sửa lỗi' };
const SHA = 'a'.repeat(64);
/** The placeholder docs/CLOUD_ROUTINE_PERMISSIONS.md writes for the hub URL (the worker var PUBLIC_URL). */
const HUB = 'https://<hub-host>';
const BOOTSTRAP_RULES = bootstrapRules(HUB);

/** The parts Claude Code checks one by one (it splits a chain on && and |); echo is a read-only command. */
const parts = (command: string): string[] => command.split(/ && | \| /).map((part) => part.trim());
const allowedBy = (part: string): boolean => part.startsWith('echo ') || BOOTSTRAP_RULES.includes(`Bash(${part})`);

describe('bootstrap allow rules (RT-1545)', () => {
  it('lists every rule in docs/CLOUD_ROUTINE_PERMISSIONS.md', () => {
    const doc = readFileSync('docs/CLOUD_ROUTINE_PERMISSIONS.md', 'utf8');
    for (const rule of BOOTSTRAP_RULES) expect(doc, rule).toContain(`\`${rule}\``);
  });

  it('matches every part of the bootstrap command the briefs give, pinned or not, lean or not', () => {
    for (const sha of [SHA, undefined]) {
      for (const lean of [false, true]) {
        const command = bootstrapCommand(HUB, sha, lean);
        expect(bootstrapStep(HUB, sha, lean)).toContain(`\`${command}\``);
        for (const part of parts(command)) expect(allowedBy(part), part).toBe(true);
      }
    }
  });

  it('never pipes the download into a shell', () => {
    expect(bootstrapCommand(HUB, undefined)).not.toContain('| bash');
    expect(bootstrapCommand(HUB, undefined, true)).not.toContain('| RT_BOOT_PROFILE');
  });
});

describe('cloud sandbox facts in the briefs (28/11)', () => {
  const site = briefSite({ PUBLIC_URL: HUB });
  const briefs = [cloudBrief(request, 'P', '', pass, site, SHA), cloudBriefLean(request, 'P', '', '', pass, site, SHA)];

  it('downloads the bootstrap script from the hub the deployment names', () => {
    for (const brief of briefs) expect(brief).toContain(`curl -fsSL ${HUB}/cloud/bootstrap.sh -o /tmp/rt-bootstrap.sh`);
  });

  it('carries the facts sessions otherwise guess', () => {
    for (const fact of ['urllib', 'refs/pull/', 'shallow', 'no deploy target', 'soaking', 'evidence', 'failures']) {
      expect(SANDBOX_FACTS, fact).toContain(fact);
    }
    for (const brief of briefs) expect(brief).toContain(SANDBOX_FACTS);
  });

  it('lets a repo without CLAUDE.md or Gotchas be skipped', () => {
    for (const brief of briefs) expect(brief).toMatch(/no CLAUDE\.md or no Gotchas section: skip it/);
  });
});
