// 功能: SSE history 回放状态去抖缓冲 — 后端连接建立时把 DB 事件全量回放
//   (stream/route.ts:62), 回放的 status_change 按历史序逐条应用会把 UI 拉回
//   历史轨迹走一遍 (queued→running→…→当前态), 状态栏 chip 颜色/文字 +
//   LifecycleActions 按钮组 + Fork 显隐每个状态都不同 → 加载后肉眼可见连续
//   跳变 (CDP 实测 1165→1173→1185ms 三次重渲染, damo 报「按钮闪一下」).
//   这里只记最新一条, 回放 burst 静默 settleMs 后一次性应用最后一条
//   (= 当前真状态), 保留 R256 断线重连即时校准语义 (scheduleSilentRefresh
//   有 25s 延迟, 不能替代).
//
// 关注点:
//   - record(to): 每条回放 status_change 调; trailing debounce, 持续重置定时器.
//   - cancel(): 实时 status_change 到达时必须调 — 实时事件永远比回放新鲜,
//     丢掉待落地的回放值, 防旧值覆盖新值.
//   - taskId 守卫: record 时捕获当前 taskId, 落地前比对, 切任务后迟到的
//     落地不会污染新任务 (与 scheduleSilentRefresh 同款防竞态口径).
//   - 纯计时逻辑不依赖 Vue 响应式, node vitest fake timers 可直测.
//   - dispose(): 组件卸载/切换任务时清 timer, 防泄漏.

/** 回放 burst 静默判定窗口: 实测后端回放是同步一次性写流 (20ms 内全到),
 *  120ms 静默即认为回放结束. 实时 status_change 走 cancel 语义不依赖此值. */
export const REPLAY_STATUS_SETTLE_MS = 120;

export interface ReplayStatusBuffer {
  /** 回放 status_change 逐条调 (每条重置 settle 计时, 只保留最新值). */
  record: (to: string) => void;
  /** 丢掉待落地的回放值 (实时事件到达 / 切任务时调). */
  cancel: () => void;
  /** 清 timer, 组件卸载时调 (幂等). */
  dispose: () => void;
}

export function createReplayStatusBuffer(opts: {
  /** 当前任务 id getter — record 捕获, 落地前比对 (切任务竞态守卫). */
  currentTaskId: () => string;
  /** 落地回调 (set liveStatus). 第二参 = record 时捕获的 taskId, 便于调用方再守卫. */
  apply: (to: string, capturedTaskId: string) => void;
  /** 测试注入; 默认 REPLAY_STATUS_SETTLE_MS. */
  settleMs?: number;
}): ReplayStatusBuffer {
  const settleMs = opts.settleMs ?? REPLAY_STATUS_SETTLE_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let latest: string | null = null;
  let capturedTaskId = '';

  function record(to: string): void {
    latest = to;
    capturedTaskId = opts.currentTaskId();
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const pending = latest;
      latest = null;
      if (!pending) return;
      if (opts.currentTaskId() !== capturedTaskId) return; // 已切任务, 丢弃
      opts.apply(pending, capturedTaskId);
    }, settleMs);
  }

  function cancel(): void {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    latest = null;
  }

  return { record, cancel, dispose: cancel };
}
