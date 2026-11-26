import { describe, expect, it } from 'vitest';
import { matchProjectName } from './project-filter';

describe('matchProjectName', () => {
  it('空词/纯空白 = 全部命中', () => {
    expect(matchProjectName('anflow', '')).toBe(true);
    expect(matchProjectName('anflow', '   ')).toBe(true);
  });

  it('大小写不敏感子串匹配', () => {
    expect(matchProjectName('Agent-Orchestrator', 'agent')).toBe(true);
    expect(matchProjectName('anflow', 'FLOW')).toBe(true);
    expect(matchProjectName('GDM', 'gdm')).toBe(true);
  });

  it('未命中返回 false', () => {
    expect(matchProjectName('anflow', 'xyz')).toBe(false);
    expect(matchProjectName('GDM', 'anflow')).toBe(false);
  });

  it('命中判定跟随 trim 后的词, 首尾空白不影响', () => {
    expect(matchProjectName('anflow', '  flow  ')).toBe(true);
    expect(matchProjectName('anflow', '  xyz ')).toBe(false);
  });
});
