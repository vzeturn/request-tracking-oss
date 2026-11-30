import { describe, expect, it } from 'vitest';
import { routeTarget } from '../web/src/components/ViewTransitions';
import { briefOf } from '../web/src/pages/detail/timeline/Summary';

const origin = 'https://rt.example';

describe('routeTarget (RT-0863 view transitions)', () => {
  it('carries in-app routes', () => {
    expect(routeTarget(`${origin}/r/12`, origin, '/')).toBe('/r/12');
    expect(routeTarget(`${origin}/?kpi=all`, origin, '/')).toBe('/?kpi=all');
    expect(routeTarget(`${origin}/new#top`, origin, '/')).toBe('/new#top');
  });
  it('leaves server routes, other origins and the current page to the browser', () => {
    expect(routeTarget(`${origin}/logout`, origin, '/')).toBeNull();
    expect(routeTarget(`${origin}/api/files/1`, origin, '/')).toBeNull();
    expect(routeTarget('https://other.example/r/1', origin, '/')).toBeNull();
    expect(routeTarget(`${origin}/r/12#reply`, origin, '/r/12')).toBeNull();
  });
});

describe('briefOf (RT-0863 detail summary)', () => {
  const base = { title: 'Sửa nút in hoá đơn', description: '', triage: null };
  it('prefers the AI pre-review summary', () => {
    const triage = { summary: 'Nút in  bị lỗi\ntrên Safari.' } as never;
    expect(briefOf({ ...base, triage })).toEqual({ text: 'Nút in bị lỗi trên Safari.', ai: true });
  });
  it('falls back to the first sentence of the description, then the title', () => {
    expect(briefOf({ ...base, description: 'Bấm In không ra gì. Đã thử hai máy.' })).toEqual({ text: 'Bấm In không ra gì.', ai: false });
    expect(briefOf(base)).toEqual({ text: 'Sửa nút in hoá đơn', ai: false });
  });
  it('clips a long summary to two short lines', () => {
    const triage = { summary: 'a'.repeat(400) } as never;
    expect(briefOf({ ...base, triage }).text).toHaveLength(220);
  });
});
