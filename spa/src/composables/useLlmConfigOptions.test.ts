// aggregateLlmConfigOptions 纯函数单测 — 聊天框「选配置」下拉的聚合逻辑.
// i18n: composable 内走 i18n.global (默认 locale zh-CN, 见 vitest.config.ts 无
//   setupFiles → localStorage 不可达 → initialLang() 回落 zh-CN), zh 断言与
//   zh-CN locale 文案一致.

import { describe, it, expect } from 'vitest';
import { aggregateLlmConfigOptions } from './useLlmConfigOptions';

describe('aggregateLlmConfigOptions', () => {
  it('空列表 → 只有「默认（按解析链）」一项 (fetch 失败降级)', () => {
    expect(aggregateLlmConfigOptions([])).toEqual([
      { value: '', label: '默认（按解析链）' },
    ]);
  });

  it('name 与 model 不同 → label 为「name (model)」', () => {
    const out = aggregateLlmConfigOptions([
      { id: 'cfg-1', source: 'self', name: '智谱', model: 'glm-5.3-flash' },
    ]);
    expect(out).toHaveLength(2);
    expect(out[1]).toEqual({ value: 'cfg-1', label: '智谱 (glm-5.3-flash)' });
  });

  it('name === model → 不重复显示 model', () => {
    const out = aggregateLlmConfigOptions([
      { id: 'cfg-1', source: 'self', name: 'glm-5.3-flash', model: 'glm-5.3-flash' },
    ]);
    expect(out[1].label).toBe('glm-5.3-flash');
  });

  it('admin_grant 标 [平台] 后缀', () => {
    const out = aggregateLlmConfigOptions([
      { id: 'cfg-a', source: 'admin_grant', name: 'plat', model: 'm-1' },
    ]);
    expect(out[1].label).toBe('plat (m-1) [平台]');
  });

  it('缺 model / 缺 id 的行安全跳过或回退', () => {
    const out = aggregateLlmConfigOptions([
      { id: 'cfg-x', source: 'self', name: 'no-model', model: null },
      { source: 'self', name: 'no-id' },
    ]);
    expect(out).toHaveLength(2); // 默认 + no-model (no-id 跳过)
    expect(out[1].label).toBe('no-model');
  });
});
