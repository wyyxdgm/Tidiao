import { describe, it, expect } from 'vitest';
import { favoriteStateOf, withFavoriteOverride } from './task-favorite';

describe('favoriteStateOf', () => {
  it('无服务端值 / null → false', () => {
    expect(favoriteStateOf({ id: 'a' })).toBe(false);
    expect(favoriteStateOf({ id: 'a', is_favorite: null })).toBe(false);
    expect(favoriteStateOf(null)).toBe(false);
  });

  it('兼容 SQLite 0/1 与详情接口 boolean', () => {
    expect(favoriteStateOf({ id: 'a', is_favorite: 0 })).toBe(false);
    expect(favoriteStateOf({ id: 'a', is_favorite: 1 })).toBe(true);
    expect(favoriteStateOf({ id: 'a', is_favorite: false })).toBe(false);
    expect(favoriteStateOf({ id: 'a', is_favorite: true })).toBe(true);
  });

  it('本地乐观覆盖优先于服务端值', () => {
    const overrides = { a: true };
    expect(favoriteStateOf({ id: 'a', is_favorite: 0 }, overrides)).toBe(true);
    expect(favoriteStateOf({ id: 'b', is_favorite: 1 }, overrides)).toBe(true);
  });
});

describe('withFavoriteOverride', () => {
  it('返回新对象, 不原地修改', () => {
    const before = { a: true };
    const after = withFavoriteOverride(before, 'b', false);
    expect(before).toEqual({ a: true });
    expect(after).toEqual({ a: true, b: false });
  });
});
