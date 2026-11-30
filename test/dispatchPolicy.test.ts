import { describe, expect, it } from 'vitest';
import { orderBy } from '../src/services/dispatchPolicy';

const c = (item: string, used: number | null, weekResetsAt: number | null) => ({ item, used, weekResetsAt });

describe('dispatch policy ordering', () => {
  const list = [c('a', 60, 3000), c('b', 20, 9000), c('c', null, null)];
  it('balanced: most quota left first, unknown last', () => {
    expect(orderBy('balanced', list)).toEqual(['b', 'a', 'c']);
  });
  it('end_of_week: soonest weekly reset first, used breaks ties, unknown last', () => {
    expect(orderBy('end_of_week', list)).toEqual(['a', 'b', 'c']);
    expect(orderBy('end_of_week', [c('x', 50, 5000), c('y', 10, 5000)])).toEqual(['y', 'x']);
  });

  const k = (key: string, used: number | null) => ({ item: key, used, weekResetsAt: null, key });
  it('priority: 4,3,2 in order, account 1 held while another has room (RT-0867)', () => {
    expect(orderBy('priority', [k('1', 5), k('2', 10), k('4', 50), k('3', 20)])).toEqual(['4', '3', '2']);
    expect(orderBy('priority', [k('1', 5), k('2', 90), k('4', 86), k('3', null)])).toEqual(['3', '4', '2']);
  });
  it('priority: account 1 works once the others are near the limit or gone', () => {
    expect(orderBy('priority', [k('1', 5), k('2', 90), k('4', 86)])).toEqual(['1', '4', '2']);
    expect(orderBy('priority', [k('1', 5)])).toEqual(['1']);
  });
  it('priority: custom order from the setting', () => {
    expect(orderBy('priority', [k('1', 5), k('2', 10), k('3', 10)], ['1', '2', '3'])).toEqual(['1', '2']);
  });
});
