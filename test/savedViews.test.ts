import { describe, expect, it } from 'vitest';
import { deleteView, listViews, saveView } from '../src/services/savedViews';
import { OWNER, PARTNER, ctxOf, testEnv } from './d1';

describe('saved views', () => {
  it('keeps a person\'s views private, replaces by name and deletes', async () => {
    const env = testEnv();
    const owner = ctxOf(env, OWNER);
    const a = await saveView(owner, { name: ' Việc của tôi ', query: 'project=x&group=1' });
    expect(a.name).toBe('Việc của tôi');
    await saveView(owner, { name: 'Việc của tôi', query: 'project=y' });
    expect((await listViews(owner)).map((v) => v.query)).toEqual(['project=y']);
    expect(await listViews(ctxOf(env, PARTNER))).toEqual([]);
    await expect(deleteView(ctxOf(env, PARTNER), a.id)).rejects.toMatchObject({ status: 404 });
    await deleteView(owner, a.id);
    expect(await listViews(owner)).toEqual([]);
  });

  it('validates the name and the query length', async () => {
    const owner = ctxOf(testEnv(), OWNER);
    await expect(saveView(owner, { name: '  ', query: '' })).rejects.toMatchObject({ code: 'INVALID' });
    await expect(saveView(owner, { name: 'x'.repeat(61), query: '' })).rejects.toMatchObject({ code: 'INVALID' });
    await expect(saveView(owner, { name: 'ok', query: 'q'.repeat(1001) })).rejects.toMatchObject({ code: 'INVALID' });
    await saveView(owner, { name: 'ok', query: 'q'.repeat(1000) });
  });
});
