/** 功能: 移动端导航条 (刷新/后退/前进) 的可用性状态 + 动作.
 *
 * 背景: 手机浏览器无常驻刷新键 (iOS Safari 靠下拉刷新, webview 全屏无浏览器
 * 工具栏), damo 手机用 SPA 时没有刷新/后退/前进入口. 按钮挂 TagsView 标签栏
 * 右侧 (HistoryNav.vue), 仅 ≤1023px 显示, 桌面浏览器自带这些能力则隐藏.
 *
 * 可用性判定: vue-router 4 (hash 模式同样) 在每条 history 记录的 state 里
 * 写入 back/forward 字段 (上一条/下一条 fullPath 或 null), 栈底 back=null,
 * 栈顶 forward=null → 据此置灰按钮. watch route.fullPath 覆盖 push/pop 两类
 * 导航 (popstate 时 vue-router 也会更新 route), 组件销毁自动摘 watch.
 *
 * 关注点:
 *  - refresh 用 location.reload() 整页刷新, hash 不变; tab 列表是否保留由
 *    TagsView 的持久化开关 (tags store persistEnabled) 决定, 本组件不干预.
 *  - back/forward 走 router.back/forward (history.go), 与系统返回手势同一
 *    history 栈, 行为一致不错乱. */
import { onBeforeUnmount, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

/** 从 history.state 读后退/前进可用性 (纯函数, 便于单测).
 *  vue-router 4 的 state 形如 { back: fullPath|null, forward: fullPath|null,
 *  current, position, ... }; null/undefined state (栈外或未初始化) = 双向不可用. */
export function deriveNavState(state: unknown): { canBack: boolean; canForward: boolean } {
  const s = state as { back?: unknown; forward?: unknown } | null | undefined;
  return {
    canBack: s?.back != null,
    canForward: s?.forward != null,
  };
}

export function useHistoryNav() {
  const router = useRouter();
  const route = useRoute();
  const canBack = ref(false);
  const canForward = ref(false);

  function sync(): void {
    const s = deriveNavState(window.history.state);
    canBack.value = s.canBack;
    canForward.value = s.canForward;
  }
  // immediate = 挂载即算一次 (直接刷新进来的页面 state 可能已有 back);
  // popstate (系统手势/浏览器按钮) 也会走 route.fullPath 变化, 单一 watch 覆盖.
  const stop = watch(() => route.fullPath, sync, { immediate: true });
  onBeforeUnmount(stop);

  function refresh(): void {
    window.location.reload();
  }
  function back(): void {
    router.back();
  }
  function forward(): void {
    router.forward();
  }

  return { canBack, canForward, refresh, back, forward };
}
