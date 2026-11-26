import { describe, expect, it } from 'vitest';
import { deriveNavState } from './useHistoryNav';

describe('deriveNavState', () => {
  it('state 为 null (未初始化/栈外) → 双向不可用', () => {
    expect(deriveNavState(null)).toEqual({ canBack: false, canForward: false });
    expect(deriveNavState(undefined)).toEqual({ canBack: false, canForward: false });
  });

  it('栈底: 有 forward 无 back → 只能前进', () => {
    // vue-router 首条记录 back=null, forward=null; 这里模拟中间态.
    expect(deriveNavState({ back: null, forward: '/global' })).toEqual({
      canBack: false,
      canForward: true,
    });
  });

  it('栈中间: back/forward 都有 → 双向可用', () => {
    expect(deriveNavState({ back: '/tasks/abc', forward: '/global' })).toEqual({
      canBack: true,
      canForward: true,
    });
  });

  it('栈顶: 有 back 无 forward → 只能后退', () => {
    expect(deriveNavState({ back: '/projects', forward: null })).toEqual({
      canBack: true,
      canForward: false,
    });
  });

  it('字段缺失 (空对象) → 双向不可用', () => {
    expect(deriveNavState({})).toEqual({ canBack: false, canForward: false });
  });
});
