import { csv, type Env } from './env';

/**
 * RT-1541: what names one deployment (its address, the organisation it bills, the partner's name, the projects its jobs
 * watch, deployment notes in prompts) comes from wrangler `vars` through these accessors, so the code names nobody.
 * Pure: no I/O. Every default is neutral and is what a fresh local copy runs with; docs/DEPLOY-CONFIG.md lists the vars.
 */

/** The address a copy without PUBLIC_URL answers on (wrangler dev). */
export const DEFAULT_PUBLIC_URL = 'http://localhost:8787';

export type DeploymentVars = Partial<Pick<Env,
  | 'PUBLIC_URL' | 'BILLED_ORG' | 'PARTNER_NAME' | 'TEST_EMAIL_DOMAIN' | 'INTERNAL_DOMAINS' | 'CLOUD_COST_CONFIG'
  | 'UI_REVIEW_PROJECTS' | 'LOG_SWEEP_PROJECTS' | 'COMPAT_PROJECT' | 'COMPAT_ALERT_TITLE' | 'COMPAT_ALERT_INTRO' | 'COMPAT_RERUN_HINT'
  | 'ROADMAP_ARTIFACT_URL' | 'CLOUD_BRIEF_SITE_NOTES' | 'CLOUD_BRIEF_LEAN_NOTES' | 'BACKUP_DRILL_KEYS' | 'BACKUP_DRILL_NOTES'
  | 'LEGACY_SYSTEM_NAMES'
>>;

const trimmed = (value: string | undefined): string => (value ?? '').trim();

/** The hub's own address without a trailing slash (PUBLIC_URL). */
export function publicUrl(env: DeploymentVars): string {
  return (trimmed(env.PUBLIC_URL) || DEFAULT_PUBLIC_URL).replace(/\/+$/, '');
}

/** Host name of publicUrl, lower case, no port. */
export function publicHost(env: DeploymentVars): string {
  try {
    return new URL(publicUrl(env)).hostname.toLowerCase();
  } catch (error) {
    console.error(JSON.stringify({ event: 'public_url_invalid', error: String(error).slice(0, 200) }));
    return new URL(DEFAULT_PUBLIC_URL).hostname;
  }
}

/**
 * The organisation the hub bills (BILLED_ORG): it sees the cost pages, receives the monthly invoice and carries the
 * shared cloud lines. Empty: no partner sees billing; staff still do.
 */
export function billedOrg(env: DeploymentVars): string {
  return trimmed(env.BILLED_ORG);
}

/** The partner's name in user-facing text (PARTNER_NAME); unset: the generic word for the asked language. */
export function partnerName(env: DeploymentVars, lang: 'vi' | 'en' = 'vi'): string {
  return trimmed(env.PARTNER_NAME) || (lang === 'en' ? 'partner' : 'đối tác');
}

/** E-mail domain of the hub's own test accounts (TEST_EMAIL_DOMAIN); default test.<host of PUBLIC_URL>. */
export function testEmailDomain(env: DeploymentVars): string {
  return trimmed(env.TEST_EMAIL_DOMAIN).toLowerCase() || `test.${publicHost(env)}`;
}

/** Domains a verifier may never call, with their subdomains: INTERNAL_DOMAINS plus the hub's own host. */
export function internalDomains(env: DeploymentVars): string[] {
  const domains = [...csv(env.INTERNAL_DOMAINS), publicHost(env)].map((d) => d.toLowerCase().replace(/^\.+|\.+$/g, '')).filter(Boolean);
  return [...new Set(domains)];
}

/** CLOUD_COST_CONFIG, parsed: whose Fly apps are billed, and which project an app belongs to by its name. */
export interface CloudCostConfig {
  /** Apps of this Fly organisation are billed to billedOrg(env); '' = none. */
  billedFlyOrg: string;
  /** First match wins: an app whose name matches the pattern belongs to that project id. */
  appProjects: Array<[RegExp, string]>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * JSON {"billed_fly_org": string, "app_projects": [[regexSource, projectId], ...]}. Unset: empty. Invalid JSON, shape or
 * pattern: logged as cloud_cost_config_invalid and read as empty, so the cost cron never throws on it.
 */
export function cloudCostConfig(env: DeploymentVars): CloudCostConfig {
  const raw = trimmed(env.CLOUD_COST_CONFIG);
  if (!raw) return { billedFlyOrg: '', appProjects: [] };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) throw new Error('not a JSON object');
    const org = parsed.billed_fly_org ?? '';
    if (typeof org !== 'string') throw new Error('billed_fly_org must be a string');
    const pairs = parsed.app_projects ?? [];
    if (!Array.isArray(pairs)) throw new Error('app_projects must be an array');
    const appProjects = pairs.map((pair: unknown, i): [RegExp, string] => {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string' || pair[1].trim() === '') {
        throw new Error(`app_projects[${i}] must be [regexSource, projectId]`);
      }
      return [new RegExp(pair[0]), pair[1].trim()];
    });
    return { billedFlyOrg: org.trim(), appProjects };
  } catch (error) {
    console.error(JSON.stringify({ event: 'cloud_cost_config_invalid', error: String(error).slice(0, 300) }));
    return { billedFlyOrg: '', appProjects: [] };
  }
}

/** Projects of the weekly UI review and the customer guide when their settings are unset (UI_REVIEW_PROJECTS). */
export const uiReviewProjects = (env: DeploymentVars): string[] => csv(env.UI_REVIEW_PROJECTS);

/** Projects the log sweep watches when setting log_sweep_projects is unset (LOG_SWEEP_PROJECTS). */
export const logSweepProjects = (env: DeploymentVars): string[] => csv(env.LOG_SWEEP_PROJECTS);

/** The project compatibility reports are filed on (COMPAT_PROJECT); '' = reports are refused. */
export const compatProject = (env: DeploymentVars): string => trimmed(env.COMPAT_PROJECT);

/** Wording of a compatibility alert: its fallback title, first line and rerun hint (COMPAT_ALERT_TITLE, COMPAT_ALERT_INTRO, COMPAT_RERUN_HINT). */
export function compatTexts(env: DeploymentVars): { title: string; intro: string; rerun: string } {
  return {
    title: trimmed(env.COMPAT_ALERT_TITLE) || 'Báo cáo tương thích: lệch',
    intro: trimmed(env.COMPAT_ALERT_INTRO) || 'Job tương thích đêm báo lệch giữa hệ thống mới và hệ thống cũ.',
    rerun: trimmed(env.COMPAT_RERUN_HINT) || 'Báo cáo chỉ chứa metadata; chạy lại job tương thích của dự án theo tài liệu vận hành của nó.',
  };
}

/** claude.ai link of the shared roadmap artifact (ROADMAP_ARTIFACT_URL); '' = the roadmap sync is off. */
export const roadmapArtifactUrl = (env: DeploymentVars): string => trimmed(env.ROADMAP_ARTIFACT_URL);

/** Names of the legacy systems a new one is reconciled against (LEGACY_SYSTEM_NAMES, lower case); none by default. */
export const legacySystemNames = (env: DeploymentVars): string[] => csv(env.LEGACY_SYSTEM_NAMES).map((n) => n.toLowerCase());

/** A deployment note with `{hub}` replaced by the hub's address; empty or unset: the neutral fallback. */
export function siteNote(value: string | undefined, fallback: string, hub: string): string {
  return (trimmed(value) || fallback).replaceAll('{hub}', hub);
}

/** Escapes a name for use inside a RegExp. */
export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
