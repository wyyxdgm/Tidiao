<script setup lang="ts">
// 功能: 移动端导航条 — 刷新/后退/前进 三按钮, 挂 TagsView 标签栏右侧.
//
// 背景 (damo 2026-11-17): 手机上没有刷新按钮 (iOS Safari 无常驻刷新键,
// webview 全屏无浏览器工具栏), 补应用内导航入口. 桌面浏览器自带刷新/后退,
// 本组件 ≤1023px 才显示 (与 AppHeader 汉堡按钮同断点), 桌面零干扰.
//
// 状态: canBack/canForward 从 window.history.state 读 (vue-router 4 每条
// history 记录写 back/forward 字段), 栈底/栈顶自动置灰, 见 useHistoryNav.
//
// 打架排查 (按用户要求逐项核过):
//  - ⋯ overflow 菜单: 点击本组件按钮触发 document click → 正常关闭已开菜单
//    (TagsView onDocClick 的 .tag/.tag-overflow 特判不拦本组件, 行为与点
//    其他空白区一致).
//  - 持久化开关 ●: 刷新后 tab 列表是否保留由它决定 (ON 保留 / OFF 丢),
//    本组件不改变该语义, 按钮 title 已注明.
//  - 系统返回手势 / 浏览器后退键: 同一 history 栈, 后退按钮与手势行为一致.
//  - keep-alive tab: 后退/前进走原生 history, MainLayout 按 route.path 换
//    key + keep-alive 恢复缓存, 与点 tab 等效.
//  - Ctrl+W 关 tab (useCloseTab): 键盘事件, 移动端无键盘, 不冲突.
//  - 登录/注册页: 不经 MainLayout (TagsView 不挂载), 按钮天然不出现.
//  - Root.vue 重定向 (/ → /global 用 replace): 不产生多余栈条目, 不会出现
//    「后退一次卡在空根页」.
//
// i18n: 按钮文案 (title/aria-label) 走 historyNav 域 locale, zh/en 双份.
import { useI18n } from 'vue-i18n';
import { useHistoryNav } from '@/composables/useHistoryNav';

const { t } = useI18n();
const { canBack, canForward, refresh, back, forward } = useHistoryNav();
</script>

<template>
  <div class="history-nav" role="navigation" :aria-label="t('historyNav.pageNav')">
    <button type="button" class="nav-btn" :title="t('historyNav.refresh')" :aria-label="t('historyNav.refresh')" @click="refresh">
      <!-- circular arrow, 几何同 IconSvg refresh 放大到 20×20 -->
      <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M16.9 9.3 A7.1 7.1 0 1 0 10 16.4" />
        <polyline points="16.9 2.1 16.9 9.3 9.7 9.3" />
      </svg>
    </button>
    <button
      type="button"
      class="nav-btn"
      :title="t('historyNav.back')"
      :aria-label="t('historyNav.back')"
      :disabled="!canBack"
      @click="back"
    >
      <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 4 L6 10 L12 16" />
      </svg>
    </button>
    <button
      type="button"
      class="nav-btn"
      :title="t('historyNav.forward')"
      :aria-label="t('historyNav.forward')"
      :disabled="!canForward"
      @click="forward"
    >
      <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M8 4 L14 10 L8 16" />
      </svg>
    </button>
  </div>
</template>

<style scoped>
/* 桌面 (≥1024px) 隐藏 — 浏览器自带刷新/后退, 不添冗余. */
.history-nav {
  display: none;
  align-items: center;
  gap: 4px;
  margin-left: 8px;
  flex-shrink: 0;
}
@media (max-width: 1023px) {
  .history-nav {
    display: inline-flex;
  }
}
/* 与 ⋯ / persist-toggle 同风格 (26px 高 + border + radius), 点击区 28px 宽. */
.nav-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 26px;
  padding: 0;
  background: transparent;
  color: var(--color-text-muted);
  border: 1px solid var(--color-border);
  border-radius: var(--radius);
  cursor: pointer;
  user-select: none;
  transition: background 0.12s, color 0.12s, border-color 0.12s;
}
.nav-btn:hover:not(:disabled) {
  border-color: var(--color-border-strong);
  color: var(--color-text);
  background: var(--color-bg-hover, rgba(0, 0, 0, 0.03));
}
.nav-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}
.nav-btn:active:not(:disabled) {
  background: var(--color-bg, rgba(0, 0, 0, 0.06));
}
</style>
