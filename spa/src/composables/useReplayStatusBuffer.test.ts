// useReplayStatusBuffer 契约 — R258 修「任务详情状态栏按钮闪一下」.
//
// 根因: SSE history 回放逐条 set liveStatus 把 UI 拉回历史轨迹走一遍
//   (CDP 实录: 排队中→运行中→待审核 三连跳). 本缓冲保证:
//   - 回放 burst 只落地最后一条 (= 当前真状态, R256 断线重连校准语义保留);
//   - 实时 status_change 到达时 cancel 丢弃回放值 (实时比回放新鲜);
//   - 切任务后迟到的落地被 taskId 守卫拦下.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  createReplayStatusBuffer,
  REPLAY_STATUS_SETTLE_MS,
} from './useReplayStatusBuffer';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('useReplayStatusBuffer', () => {
  it('回放多条 → 只落地最后一条 (修三连闪)', () => {
    const applied: Array<[string, string]> = [];
    const buf = createReplayStatusBuffer({
      currentTaskId: () => 'task-a',
      apply: (to, captured) => applied.push([to, captured]),
    });
    buf.record('queued');
    vi.advanceTimersByTime(REPLAY_STATUS_SETTLE_MS - 1);
    buf.record('running'); // burst 内: 重置计时
    vi.advanceTimersByTime(REPLAY_STATUS_SETTLE_MS - 1);
    buf.record('reviewing');
    expect(applied).toEqual([]); // 未静默不落地

    vi.advanceTimersByTime(REPLAY_STATUS_SETTLE_MS);
    expect(applied).toEqual([['reviewing', 'task-a']]); // 只一次 + 最后一条
    buf.dispose();
  });

  it('cancel 丢弃待落地的回放值 (实时事件优先)', () => {
    const applied: string[] = [];
    const buf = createReplayStatusBuffer({
      currentTaskId: () => 'task-a',
      apply: (to) => applied.push(to),
    });
    buf.record('running');
    buf.cancel(); // 实时 status_change 到达
    vi.advanceTimersByTime(REPLAY_STATUS_SETTLE_MS * 2);
    expect(applied).toEqual([]);
    buf.dispose();
  });

  it('切任务后迟到的落地被 taskId 守卫拦下', () => {
    let current = 'task-a';
    const applied: string[] = [];
    const buf = createReplayStatusBuffer({
      currentTaskId: () => current,
      apply: (to) => applied.push(to),
    });
    buf.record('running');
    current = 'task-b'; // 用户切走
    vi.advanceTimersByTime(REPLAY_STATUS_SETTLE_MS * 2);
    expect(applied).toEqual([]);
    buf.dispose();
  });

  it('cancel 后可继续 record, 正常落地', () => {
    const applied: string[] = [];
    const buf = createReplayStatusBuffer({
      currentTaskId: () => 'task-a',
      apply: (to) => applied.push(to),
    });
    buf.record('queued');
    buf.cancel();
    buf.record('reviewing');
    vi.advanceTimersByTime(REPLAY_STATUS_SETTLE_MS);
    expect(applied).toEqual(['reviewing']);
    buf.dispose();
  });

  it('dispose 幂等, dispose 后不再落地', () => {
    const applied: string[] = [];
    const buf = createReplayStatusBuffer({
      currentTaskId: () => 'task-a',
      apply: (to) => applied.push(to),
    });
    buf.record('running');
    buf.dispose();
    buf.dispose(); // 幂等不抛
    vi.advanceTimersByTime(REPLAY_STATUS_SETTLE_MS * 2);
    expect(applied).toEqual([]);
  });
});
