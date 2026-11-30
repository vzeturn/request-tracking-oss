import { describe, expect, it } from 'vitest';
import { applyPins, parsePins } from '../src/services/accountPins';

const list = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }];

describe('account pins', () => {
  it('parses only valid pins and survives garbage', () => {
    expect(parsePins('')).toEqual({});
    expect(parsePins('not json')).toEqual({});
    expect(parsePins('{"2":"account-3","x":"account-3","5":"account-9","6":"3"}')).toEqual({ '2': 'account-3' });
  });

  it('offers a pinned request first to its account and to no other', () => {
    const pins = parsePins('{"3":"account-3","1":"account-4"}');
    expect(applyPins(list, pins, 'account-3').map((c) => c.id)).toEqual([3, 2, 4]);
    expect(applyPins(list, pins, 'account-4').map((c) => c.id)).toEqual([1, 2, 4]);
    expect(applyPins(list, pins, 'account-2').map((c) => c.id)).toEqual([2, 4]);
  });

  it('leaves the order alone without pins', () => {
    expect(applyPins(list, {}, 'account-3').map((c) => c.id)).toEqual([1, 2, 3, 4]);
  });
});
