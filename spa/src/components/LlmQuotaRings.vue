<script setup lang="ts">
// 功能: 顶栏 LLM 套餐余量圈 (R260, 2026-11-14; 2026-11-15 迭代为单聚合圈).
//   顶部只留一个圈 = 可用凭证的「周已用%」等权加权平均 (damo 11-15: 「直接统计出来
//   总余量加权下」; 各家只有 % 可比, GLM 积分绝对值与 MiniMax 不通约 → 等权一票/凭证).
//   环弧 = 加权周已用%, 环色 = 加权周用量% 对加权时间% 的快慢判定 (实时重算).
//   圈心数字 = 可用凭证数 (仅 1 条时显示供应商字母).
// 双指标 (damo 11-15): 周 = 大指标, 5 小时 = 小指标, 各自和时间比快慢 —
//   可能一周是慢的但 5h 快甚至用完.
// 一票否决: 某凭证 5h 余量 ≤5% → 本轮不可用, 从聚合圈剔除且排序压底
//   (「5小时余量接近0就一票否决, 往下排排到所有有余量的后面」).
// popover 排序: 可用 (周余量降序) → 5h 用完 (周余量降序) → 不支持/查询失败垫底.
// 判定口径 = damo Mac SwiftBar ai-quota.10m.sh (2026-10-19 三次拍板) 的移植:
//   diff = 用量% − 时间%; ≥+10 快(红), ≤−10 慢(蓝), 其余同步(绿).
// 权限: 普通用户只看自己配的 (+admin 授权的); 管理员额外看到平台用户的 (自己排前).
// 2026-11-16 迭代 (damo: 「周进度、5h进度…颜色区分…条条、或者大小圈圈直观比对」):
//   popover 从纯文字升级为进度可视化, 两种形态可切 (存 localStorage, 默认条).
// 2026-11-17 迭代 (damo: 「百分比只有一个数不知道是用量还是时间…左边用量右边时间…
//   圈要两个环形能对比…旁边写两个比例…展示不出来的加感叹号点击弹相关信息」):
//   缺数据 (5h 无数据 / 不支持 / 查询失败) → ❗ 按钮, 点击展开详情行 (title 兜底).
//   状态色沿主题 tokens (fast=danger/sync=success/slow=primary), 始终配 emoji+文案,
//   不裸靠颜色 (红绿 deutan ΔE 5-7.4 < 8, 必须带第二编码).
// 2026-11-21 迭代 (damo: 「绿的和灰的两条合并到绿的那一条, 灰的不要, 直接加一个竖直线
//   表示时间到这里, 直观看差距」「圈圈只画一个绿的就加一条垂直于圈的小杠」, 数字两个都留):
//   条 = 单条 — 填充 = 用量 (判定色), 条上竖刻度线 = 时间已过 %, 填充端到刻度线的
//     距离 = 快慢差距 (填充越过刻度 = 烧超速, 没追上刻度 = 富余);
//   圈 = 单环 — 弧 = 用量 (判定色), 环上径向小杠 = 时间已过角度 (同一个几何编码);
//   数字不变: 用 x% / 时 y% 两个都写.
// DeepSeek (2026-11-20 迭代): 余额型供应商 — 预付费递减, 无周期窗口 → 快慢判定
//   不适用, 不进聚合圈; popover 独立行 (badge D) 显示 金额 + ✅可用/⛔余额不足.
// i18n (Tidiao 移植): 用户可见文案全部走 vue-i18n (locales/<lang>/llmQuota.json);
//   后端 error message / owner_label 的 email 前缀与项目名是数据, 原样透传不翻.
// 关注点: 10min 轮询 + popover 手动刷新; 时间%/判定/聚合每 60s 本地重算 (不重拉
//   数据也能看出「时间在走」); 无可见凭证时整块不渲染.
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { LlmQuotaEntry } from '@/api/llm-quota';
import {
  acquireLlmQuotaPolling,
  releaseLlmQuotaPolling,
  refreshLlmQuota,
  llmQuotas,
  llmQuotaUpdatedAt,
  llmQuotaError,
} from '@/composables/useLlmQuota';

const { t } = useI18n();

const RADIUS = 8;
const CIRC = 2 * Math.PI * RADIUS; // ≈50.27
/** popover 环 (圈形态, 单环: 用量弧 + 时间刻度杠): 周 = 26px, 5h = 16px. */
const R_RING_WEEK = 10.5;
const R_RING_5H = 6.5;
const CIRC_WEEK = 2 * Math.PI * R_RING_WEEK;
const CIRC_5H = 2 * Math.PI * R_RING_5H;

/** 5h 一票否决线 (与后端 src/lib/llm-quota.ts VETO_5H_REMAINING_PCT 同阈值). */
const VETO_5H = 5;

/** popover 进度形态: bar = 单条用量+时间竖线 (默认) / ring = 单环+径向刻度杠; 记住上次选择. */
const shape = ref<'bar' | 'ring'>(
  (typeof localStorage !== 'undefined' && localStorage.getItem('lqr-shape') === 'ring') ? 'ring' : 'bar'
);
function setShape(s: 'bar' | 'ring'): void {
  shape.value = s;
  try { localStorage.setItem('lqr-shape', s); } catch { /* 隐私模式等写入失败仅本次不记忆 */ }
}

/** ❗详情展开 key ('<id>:5h' | '<id>:unsup' | '<id>:err'), null = 全收起. */
const detailOpen = ref<string | null>(null);
function toggleDetail(key: string): void {
  detailOpen.value = detailOpen.value === key ? null : key;
}

/** 周/5h 时间% 快捷取值 (模板多处用, 包一层少传参). */
function tpWeek(q: LlmQuotaEntry): number | null {
  return timePct(q);
}
function tp5h(q: LlmQuotaEntry): number | null {
  return timePct(q, q.window_5h_start_ms, q.window_5h_end_ms);
}

/** 60s 本地 tick — 驱动时间%/倒计时/判定/聚合重算. */
const nowTick = ref(Date.now());
let tickTimer: ReturnType<typeof setInterval> | null = null;

/** popover 开关 + fixed 定位锚点 (触发按钮的 rect). */
const popOpen = ref(false);
const popX = ref(0);
const popY = ref(0);
const rootEl = ref<HTMLElement | null>(null);
const refreshing = ref(false);

onMounted(() => {
  acquireLlmQuotaPolling();
  tickTimer = setInterval(() => { nowTick.value = Date.now(); }, 60_000);
  document.addEventListener('click', onDocClick, true);
  document.addEventListener('keydown', onKeydown);
});
onBeforeUnmount(() => {
  releaseLlmQuotaPolling();
  if (tickTimer) clearInterval(tickTimer);
  document.removeEventListener('click', onDocClick, true);
  document.removeEventListener('keydown', onKeydown);
});

function onDocClick(e: MouseEvent): void {
  const node = e.target as Node;
  if (popOpen.value && !rootEl.value?.contains(node) && !(node as Element).closest?.('.lqr-pop')) {
    popOpen.value = false;
  }
}
function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') popOpen.value = false;
}

function togglePop(e: MouseEvent): void {
  if (popOpen.value) { popOpen.value = false; return; }
  const btn = (e.currentTarget as HTMLElement).getBoundingClientRect();
  // 右对齐顶栏 (组件在顶栏右侧区域): 右缘贴按钮右缘, 顶 = 按钮底 + 8px
  popX.value = window.innerWidth - btn.right > 260 ? btn.left : window.innerWidth - 268;
  popY.value = btn.bottom + 8;
  popOpen.value = true;
}

async function onRefresh(): Promise<void> {
  refreshing.value = true;
  try { await refreshLlmQuota(); } finally { refreshing.value = false; }
}

// ---- 单凭证判定 (实时) ----

/** 功能: 实时时间进度% (0-100); 窗口缺失返回 null. */
function timePct(q: LlmQuotaEntry, startMs?: number | null, endMs?: number | null): number | null {
  const s = startMs === undefined ? q.window_start_ms : startMs;
  const e = endMs === undefined ? q.window_end_ms : endMs;
  if (s === null || e === null) return null;
  const span = e - s;
  if (span <= 0) return null;
  const elapsed = Math.min(Math.max(nowTick.value - s, 0), span);
  return (elapsed / span) * 100;
}

/** 功能: 快慢判定 — diff = 用量% − 时间%; ≥10 快, ≤−10 慢, 其余同步 (SwiftBar 口径). */
function verdictOf(usedPct: number, tp: number | null): 'fast' | 'slow' | 'sync' | null {
  if (tp === null) return null;
  const diff = usedPct - tp;
  if (diff >= 10) return 'fast';
  if (diff <= -10) return 'slow';
  return 'sync';
}

/** 5h 剩余 %; 数据缺失为 null. */
function remain5h(q: LlmQuotaEntry): number | null {
  return q.used_pct_5h === null ? null : 100 - q.used_pct_5h;
}

/** 一票否决: 5h 余量 ≤5% (数据缺失不否决 — 没数据不算不瞎判). */
function isVetoed(q: LlmQuotaEntry): boolean {
  const r = remain5h(q);
  return r !== null && r <= VETO_5H;
}

/** 可用凭证: 支持查询 + 无错 + 有周数据 + 未被 5h 否决. */
function isUsable(q: LlmQuotaEntry): boolean {
  return q.supported && !q.error && q.used_pct !== null && !isVetoed(q);
}

/** 5h 行判定 (模板用): fast/slow/null. */
function verdict5hText(q: LlmQuotaEntry): string | null {
  if (q.used_pct_5h === null) return null;
  const tp = timePct(q, q.window_5h_start_ms, q.window_5h_end_ms);
  return verdictOf(q.used_pct_5h, tp);
}

// ---- 进度可视化: 判定色 + 时间刻度线的几何第二编码 ----

/** 功能: 钳到 0-100 的数值, null → 0 (条/弧宽度用). */
function clamp100(v: number | null): number {
  return v === null ? 0 : Math.min(Math.max(v, 0), 100);
}

/** 功能: 时间% → 环上刻度杠旋转角 (顶部起顺时针 0-360; 条形态竖线用 left%, 环用这个). */
function tickAngle(tp: number | null): number {
  return (clamp100(tp) / 100) * 360;
}

/** 周 fill/弧色: 5h 否决 = 红; 否则按周判定 fast 红 / sync 绿 / slow 蓝; 缺数据灰. */
function weekColor(q: LlmQuotaEntry): string {
  if (isVetoed(q)) return VERDICT_COLOR.fast;
  const v = verdictOf(q.used_pct ?? 0, timePct(q));
  return (v && VERDICT_COLOR[v]) || 'var(--color-text-faint)';
}

/** 5h fill/弧色: 同上但按 5h 判定. */
function color5h(q: LlmQuotaEntry): string {
  if (isVetoed(q)) return VERDICT_COLOR.fast;
  const v = verdict5hText(q);
  return (v && VERDICT_COLOR[v]) || 'var(--color-text-faint)';
}

// ---- i18n 文案 (判定标签 computed = 语言切换即时生效) ----

const VERDICT_COLOR: Record<string, string> = {
  fast: 'var(--color-danger)',
  sync: 'var(--color-success)',
  slow: 'var(--color-primary)',
};
const verdictLabel = computed<Record<string, string>>(() => ({
  fast: t('llmQuota.verdictFast'),
  slow: t('llmQuota.verdictSlow'),
  sync: t('llmQuota.verdictSync'),
}));

/** 聚合条 title: 用量% vs 时间% + 判定. */
const aggTitle = computed(() => {
  if (agg.value.used === null) return t('llmQuota.noUsable');
  const tp = timePctAgg();
  return t('llmQuota.aggTitle', {
    used: pctText(agg.value.used),
    time: pctText(tp),
    verdict: agg.value.verdict ? verdictLabel.value[agg.value.verdict] : '',
  });
});

/** 功能: 可用凭证的加权时间%. */
function timePctAgg(): number | null {
  let sum = 0;
  let n = 0;
  for (const q of llmQuotas.value.filter(isUsable)) {
    const tp = timePct(q);
    if (tp !== null) { sum += tp; n += 1; }
  }
  return n > 0 ? sum / n : null;
}

/** 周条 title (hover 细节): 用量 vs 时间 + 判定 + 倒计时. */
function weekTitle(q: LlmQuotaEntry): string {
  const tp = timePct(q);
  const v = verdictOf(q.used_pct ?? 0, tp);
  const parts = [
    t('llmQuota.weekTitleUsed', { pct: pctText(q.used_pct) }),
    t('llmQuota.timePassed', { pct: pctText(tp) }),
    v ? verdictLabel.value[v] : '',
  ];
  if (q.remaining !== null) parts.push(t('llmQuota.remainingLeft', { v: q.remaining }));
  const cd = countdownOf(q.window_end_ms);
  if (cd) parts.push(t('llmQuota.countdownLeft', { v: cd }));
  return parts.filter(Boolean).join(' · ');
}

/** 5h 条 title (hover 细节). */
function title5h(q: LlmQuotaEntry): string {
  if (q.used_pct_5h === null) return t('llmQuota.no5hTitle');
  const tp = timePct(q, q.window_5h_start_ms, q.window_5h_end_ms);
  const v = verdict5hText(q);
  const cd = countdownOf(q.window_5h_end_ms);
  return [
    t('llmQuota.h5TitleUsed', { pct: pctText(q.used_pct_5h) }),
    t('llmQuota.timePassed', { pct: pctText(tp) }),
    v ? verdictLabel.value[v] : '',
    cd ? t('llmQuota.countdownLeft', { v: cd }) : '',
    isVetoed(q) ? t('llmQuota.vetoNote') : '',
  ].filter(Boolean).join(' · ');
}

// ---- 聚合圈 (等权加权, 只算可用凭证) ----

const agg = computed(() => {
  const lanes = llmQuotas.value.filter(isUsable);
  if (lanes.length === 0) return { count: 0, used: null as number | null, verdict: null as string | null };
  let sumUsed = 0;
  let sumTime = 0;
  let timeN = 0;
  for (const q of lanes) {
    sumUsed += q.used_pct as number;
    const tp = timePct(q);
    if (tp !== null) { sumTime += tp; timeN += 1; }
  }
  const used = sumUsed / lanes.length;
  const time = timeN > 0 ? sumTime / timeN : null;
  return { count: lanes.length, used, verdict: verdictOf(used, time) };
});

/** 圈色: 没有可用凭证 = 灰; 否则按聚合判定 fast 红 / sync 绿 / slow 蓝. */
const aggColor = computed(() => {
  if (agg.value.used === null || agg.value.verdict === null) return 'var(--color-text-faint)';
  return VERDICT_COLOR[agg.value.verdict] ?? 'var(--color-text-faint)';
});

/** 圈心: 多条可用显示可用数; 仅 1 条显示供应商字母; 0 条显示 0. */
const aggBadge = computed(() => {
  if (agg.value.count === 1) {
    const lane = llmQuotas.value.find(isUsable);
    return badgeOf(lane as LlmQuotaEntry);
  }
  return String(agg.value.count);
});

/** 有周数据的凭证总数 (可用 + 被否决), 给「可用 n/m 道」. */
const laneTotal = computed(() =>
  llmQuotas.value.filter((q) => q.supported && q.used_pct !== null && !q.error).length
);

/** 环心字母: GLM→G, MiniMax→M, DeepSeek→D, 其他→?. */
function badgeOf(q: LlmQuotaEntry): string {
  if (q.provider === 'glm') return 'G';
  if (q.provider === 'minimax') return 'M';
  if (q.provider === 'deepseek') return 'D';
  return '?';
}

/** 余额型 (DeepSeek) 行: 按量计费无周期窗口, 不进聚合圈, 只出金额+可用性. */
function isBalanceLane(q: LlmQuotaEntry): boolean {
  return q.balance_amount !== null;
}

// ---- popover 行排序: 可用(周余量降序) → 5h 用完(周余量降序) → 不支持/失败垫底 ----

const sortedQuotas = computed(() => {
  // rank: 周可用 0 → 5h 否决 1 → 余额型可用 2 → 余额不足 3 → 不支持/失败 4
  const rank = (q: LlmQuotaEntry): number => {
    if (isUsable(q)) return 0;
    if (isVetoed(q)) return 1;
    if (isBalanceLane(q)) return q.balance_available ? 2 : 3;
    return 4;
  };
  return [...llmQuotas.value].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (a.used_pct ?? 101) - (b.used_pct ?? 101) || // 周余量大 = 用量小 → 升序排前
      a.name.localeCompare(b.name)
  );
});

/** 功能: 窗口剩余倒计时 (照 SwiftBar countdown: ≥1天 = x.x 天, 否则 x.x 小时). */
function countdownOf(endMs: number | null): string | null {
  if (endMs === null) return null;
  const rem = Math.max(0, Math.floor((endMs - nowTick.value) / 1000));
  if (rem >= 86400) return t('llmQuota.dayUnit', { v: `${Math.floor(rem / 86400)}.${Math.floor((rem % 86400) / 8640)}` });
  return t('llmQuota.hourUnit', { v: `${Math.floor(rem / 3600)}.${Math.floor((rem % 3600) / 360)}` });
}

function pctText(v: number | null): string {
  return v === null ? '—' : `${Math.round(v)}%`;
}

/** 归属标签: 后端 owner_label 的「平台」字样走 i18n; email 前缀 / 项目名是数据原样. */
function ownerLabel(q: LlmQuotaEntry): string {
  return q.owner_label === '平台' ? t('llmQuota.ownerPlatform') : q.owner_label;
}

const updatedAgo = computed(() => {
  if (!llmQuotaUpdatedAt.value) return t('llmQuota.notFetched');
  const m = Math.floor((nowTick.value - llmQuotaUpdatedAt.value) / 60_000);
  return m <= 0 ? t('llmQuota.justNow') : t('llmQuota.minutesAgo', { m });
});
</script>

<template>
  <div v-if="llmQuotas.length > 0" ref="rootEl" class="lqr-root">
    <button
      type="button"
      class="lqr-trigger"
      :title="t('llmQuota.triggerTip')"
      :aria-label="t('llmQuota.triggerTip')"
      :aria-expanded="popOpen"
      @click="togglePop"
    >
      <svg
        class="lqr-ring"
        :class="{ 'lqr-ring-bad': agg.count === 0 }"
        width="16" height="16" viewBox="0 0 20 20" aria-hidden="true"
      >
        <circle class="lqr-track" cx="10" cy="10" :r="RADIUS" />
        <circle
          v-if="agg.used !== null"
          class="lqr-arc"
          cx="10" cy="10" :r="RADIUS"
          :stroke="aggColor"
          :stroke-dasharray="`${(Math.min(Math.max(agg.used, 0), 100) / 100) * CIRC} ${CIRC}`"
        />
        <text class="lqr-badge" x="10" y="10">{{ aggBadge }}</text>
      </svg>
    </button>

    <Teleport to="body">
      <div
        v-if="popOpen"
        class="lqr-pop"
        :style="{ left: `${popX}px`, top: `${popY}px` }"
        @click.stop
      >
        <div class="lqr-pop-title">
          {{ t('llmQuota.popTitle') }}
          <span class="lqr-shape">
            <button type="button" :class="{ on: shape === 'bar' }" :title="t('llmQuota.shapeBarTip')" :aria-pressed="shape === 'bar'" @click="setShape('bar')">{{ t('llmQuota.shapeBar') }}</button>
            <button type="button" :class="{ on: shape === 'ring' }" :title="t('llmQuota.shapeRingTip')" :aria-pressed="shape === 'ring'" @click="setShape('ring')">{{ t('llmQuota.shapeRing') }}</button>
          </span>
        </div>
        <div v-if="llmQuotaError" class="lqr-pop-err">{{ t('llmQuota.fetchFailedWith', { msg: llmQuotaError }) }}</div>
        <!-- 聚合头: 文本行 + 聚合进度 (条 = 单条用量+时间竖线; 圈 = 行首用量弧+刻度杠) -->
        <div class="lqr-agg">
          <div class="lqr-agg-line" :style="{ color: aggColor }">
            <template v-if="shape === 'ring' && agg.used !== null">
              <svg width="20" height="20" viewBox="0 0 26 26" aria-hidden="true" :title="t('llmQuota.aggArcTitle')">
                <circle class="lqr-rtrack" cx="13" cy="13" :r="R_RING_WEEK" stroke-width="3" />
                <circle
                  class="lqr-rarc" cx="13" cy="13" :r="R_RING_WEEK" stroke-width="3"
                  :stroke="aggColor"
                  :stroke-dasharray="`${(clamp100(agg.used) / 100) * CIRC_WEEK} ${CIRC_WEEK}`"
                />
                <line
                  v-if="timePctAgg() !== null"
                  class="lqr-rtick"
                  x1="13" y1="0.4" x2="13" y2="4.6"
                  :transform="`rotate(${tickAngle(timePctAgg())} 13 13)`"
                />
              </svg>
            </template>
            {{ t('llmQuota.aggRemain', { pct: pctText(agg.used === null ? null : 100 - agg.used) }) }}
            · {{ t('llmQuota.aggUsable', { n: agg.count, m: laneTotal }) }}
            <template v-if="agg.verdict"> · {{ verdictLabel[agg.verdict] }}</template>
            <span v-if="agg.count === 0 && laneTotal > 0" class="lqr-veto-all">{{ t('llmQuota.allVetoed') }}</span>
          </div>
          <div v-if="shape === 'bar'" class="lqr-meter lqr-meter-agg" :title="aggTitle">
            <span class="lqr-mlabel">{{ t('llmQuota.weekLabel') }}</span>
            <span class="lqr-mtrack">
              <span class="lqr-mfill" :style="{ width: `${clamp100(agg.used)}%`, background: aggColor }" />
              <span v-if="timePctAgg() !== null" class="lqr-mtick" :style="{ left: `${clamp100(timePctAgg())}%` }" />
            </span>
            <span class="lqr-mnums">
              <span :style="{ color: aggColor }">{{ t('llmQuota.usedPct', { pct: pctText(agg.used) }) }}</span>
              <span class="lqr-mnum-time">{{ t('llmQuota.timePct', { pct: pctText(timePctAgg()) }) }}</span>
            </span>
          </div>
        </div>
        <template v-for="q in sortedQuotas" :key="q.id">
          <div class="lqr-row">
            <span class="lqr-letter">{{ badgeOf(q) }}</span>
            <span class="lqr-name">{{ q.name }}</span>
            <span v-if="q.aliases > 1" class="lqr-muted">×{{ q.aliases }}</span>
            <span v-if="!q.is_self" class="lqr-muted">({{ ownerLabel(q) }})</span>
            <!-- 余额型 (DeepSeek): 金额 + 可用性, 无周期判定 -->
            <span
              v-if="isBalanceLane(q) && q.error === null"
              class="lqr-verdict"
              :style="{ color: q.balance_available ? 'var(--color-success)' : 'var(--color-danger)' }"
            >
              {{ q.balance_currency === 'CNY' ? '¥' : q.balance_currency + ' ' }}{{ q.balance_amount }}
              {{ q.balance_available ? t('llmQuota.balanceAvailable') : t('llmQuota.balanceInsufficient') }}
            </span>
            <span
              v-else-if="q.supported && q.error === null"
              class="lqr-verdict"
              :style="{ color: isVetoed(q) ? 'var(--color-danger)' : VERDICT_COLOR[verdictOf(q.used_pct ?? 0, timePct(q)) ?? ''] || '' }"
            >
              {{ isVetoed(q) ? t('llmQuota.veto5hShort') : verdictLabel[verdictOf(q.used_pct ?? 0, timePct(q)) ?? ''] ?? '…' }}
            </span>
            <!-- 展示不出来 = ❗ 可点击弹详情 (damo 11-17: 「加一个感叹号…点击弹出相关信息」) -->
            <span v-else-if="!q.supported" class="lqr-verdict">
              <button type="button" class="lqr-warnbtn" :title="t('llmQuota.unsupTip')" @click="toggleDetail(`${q.id}:unsup`)">{{ t('llmQuota.unsupBtn') }}</button>
            </span>
            <span v-else class="lqr-verdict">
              <button type="button" class="lqr-warnbtn" :title="t('llmQuota.errTip')" @click="toggleDetail(`${q.id}:err`)">{{ t('llmQuota.errBtn') }}</button>
            </span>
          </div>
          <div v-if="detailOpen === `${q.id}:unsup`" class="lqr-detail">
            {{ t('llmQuota.unsupDetail') }}
          </div>
          <div v-if="detailOpen === `${q.id}:err`" class="lqr-detail">{{ q.error }}</div>
          <!-- 余额型: 无周期窗口, 只出一行说明 -->
          <div v-if="isBalanceLane(q) && q.error === null" class="lqr-sub">
            {{ t('llmQuota.balanceNote') }}
          </div>
          <!-- 周 = 大指标: 单条 (用量填充 + 时间竖刻度线) / 单环 (用量弧 + 径向刻度杠); 余额型无周期不渲染 -->
          <template v-if="q.supported && q.error === null && !isBalanceLane(q)">
            <template v-if="shape === 'bar'">
              <div class="lqr-meter" :title="weekTitle(q)">
                <span class="lqr-mlabel">{{ t('llmQuota.weekLabel') }}</span>
                <span class="lqr-mtrack lqr-mtrack-big">
                  <span class="lqr-mfill" :style="{ width: `${clamp100(q.used_pct)}%`, background: weekColor(q) }" />
                  <span v-if="tpWeek(q) !== null" class="lqr-mtick" :style="{ left: `${clamp100(tpWeek(q))}%` }" />
                </span>
                <span class="lqr-mnums">
                  <span :style="{ color: weekColor(q) }">{{ t('llmQuota.usedPct', { pct: pctText(q.used_pct) }) }}</span>
                  <span class="lqr-mnum-time">{{ t('llmQuota.timePct', { pct: pctText(tpWeek(q)) }) }}</span>
                </span>
              </div>
              <div v-if="q.remaining !== null || countdownOf(q.window_end_ms)" class="lqr-sub">
                <template v-if="q.remaining !== null">{{ t('llmQuota.remainingLeft', { v: q.remaining }) }}</template><template v-if="q.remaining !== null && countdownOf(q.window_end_ms)"> · </template><template v-if="countdownOf(q.window_end_ms)">{{ t('llmQuota.countdownLeft', { v: countdownOf(q.window_end_ms) }) }}</template>
              </div>
            </template>
            <div v-else class="lqr-meter lqr-meter-ring" :title="weekTitle(q)">
              <svg width="26" height="26" viewBox="0 0 26 26" aria-hidden="true">
                <circle class="lqr-rtrack" cx="13" cy="13" :r="R_RING_WEEK" stroke-width="3" />
                <circle
                  class="lqr-rarc" cx="13" cy="13" :r="R_RING_WEEK" stroke-width="3"
                  :stroke="weekColor(q)"
                  :stroke-dasharray="`${(clamp100(q.used_pct) / 100) * CIRC_WEEK} ${CIRC_WEEK}`"
                />
                <line
                  v-if="tpWeek(q) !== null"
                  class="lqr-rtick"
                  x1="13" y1="0.4" x2="13" y2="4.6"
                  :transform="`rotate(${tickAngle(tpWeek(q))} 13 13)`"
                />
              </svg>
              <span class="lqr-mnums-r">
                <span :style="{ color: weekColor(q) }">{{ t('llmQuota.usedPct', { pct: pctText(q.used_pct) }) }}</span>
                <span class="lqr-mnum-time"> · {{ t('llmQuota.timePct', { pct: pctText(tpWeek(q)) }) }}</span>
              </span>
            </div>
            <div class="lqr-sub">
              <template v-if="q.remaining !== null">{{ t('llmQuota.remainingLeft', { v: q.remaining }) }}</template><template v-if="q.remaining !== null && countdownOf(q.window_end_ms)"> · </template><template v-if="countdownOf(q.window_end_ms)">{{ t('llmQuota.countdownLeft', { v: countdownOf(q.window_end_ms) }) }}</template>
            </div>
            <!-- 5h = 小指标: 同构单条/单环, 尺寸减半; ≤5% 一票否决 -->
            <template v-if="q.used_pct_5h !== null">
              <div
                v-if="shape === 'bar'"
                class="lqr-meter"
                :class="{ 'lqr-sub-veto': isVetoed(q) }"
                :title="title5h(q)"
              >
                <span class="lqr-mlabel">5h</span>
                <span class="lqr-mtrack">
                  <span class="lqr-mfill" :style="{ width: `${clamp100(q.used_pct_5h)}%`, background: color5h(q) }" />
                  <span v-if="tp5h(q) !== null" class="lqr-mtick" :style="{ left: `${clamp100(tp5h(q))}%` }" />
                </span>
                <span class="lqr-mnums">
                  <span :style="{ color: color5h(q) }">{{ t('llmQuota.usedPct', { pct: pctText(q.used_pct_5h) }) }}</span>
                  <span class="lqr-mnum-time">{{ t('llmQuota.timePct', { pct: pctText(tp5h(q)) }) }}</span>
                </span>
              </div>
              <div v-else class="lqr-meter lqr-meter-ring" :title="title5h(q)">
                <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                  <circle class="lqr-rtrack" cx="8" cy="8" :r="R_RING_5H" stroke-width="2.2" />
                  <circle
                    class="lqr-rarc" cx="8" cy="8" :r="R_RING_5H" stroke-width="2.2"
                    :stroke="color5h(q)"
                    :stroke-dasharray="`${(clamp100(q.used_pct_5h) / 100) * CIRC_5H} ${CIRC_5H}`"
                  />
                  <line
                    v-if="tp5h(q) !== null"
                    class="lqr-rtick"
                    x1="8" y1="0.6" x2="8" y2="3.2"
                    :transform="`rotate(${tickAngle(tp5h(q))} 8 8)`"
                  />
                </svg>
                <span class="lqr-mnums-r" :class="{ 'lqr-sub-veto': isVetoed(q) }">
                  <span :style="{ color: color5h(q) }">{{ t('llmQuota.usedPct', { pct: pctText(q.used_pct_5h) }) }}</span>
                  <span class="lqr-mnum-time"> · {{ t('llmQuota.timePct', { pct: pctText(tp5h(q)) }) }}</span>
                </span>
              </div>
              <div class="lqr-sub" :class="{ 'lqr-sub-veto': isVetoed(q) }">
                {{ t('llmQuota.countdownLeft', { v: countdownOf(q.window_5h_end_ms) ?? '—' }) }}
                <template v-if="verdict5hText(q) === 'fast'"> · {{ verdictLabel.fast }}</template>
                <template v-else-if="verdict5hText(q) === 'slow'"> · {{ verdictLabel.slow }}</template>
                <template v-if="isVetoed(q)"> · {{ t('llmQuota.vetoNoteSorted') }}</template>
              </div>
            </template>
            <!-- 5h 数据缺失: ❗ 可点击弹说明 -->
            <template v-else>
              <div class="lqr-sub">
                <button type="button" class="lqr-warnbtn" :title="t('llmQuota.unsupTip')" @click="toggleDetail(`${q.id}:5h`)">{{ t('llmQuota.no5hBtn') }}</button>
              </div>
              <div v-if="detailOpen === `${q.id}:5h`" class="lqr-detail">
                {{ t('llmQuota.no5hDetail') }}
              </div>
            </template>
          </template>
        </template>
        <div class="lqr-pop-foot">
          <button type="button" class="lqr-refresh" :disabled="refreshing" @click="onRefresh">
            {{ refreshing ? t('llmQuota.refreshing') : t('llmQuota.refresh') }}
          </button>
          <span class="lqr-muted">{{ t('llmQuota.updatedAt', { ago: updatedAgo }) }}</span>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.lqr-root {
  flex-shrink: 0;
  margin-right: 8px;
}
.lqr-trigger {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 2px;
  border: none;
  background: none;
  cursor: pointer;
  border-radius: 6px;
}
.lqr-trigger:hover {
  background: var(--color-bg-hover);
}
.lqr-ring.lqr-ring-bad {
  opacity: 0.55;
}
.lqr-track {
  fill: none;
  stroke: var(--color-border);
  stroke-width: 2.5;
}
.lqr-arc {
  fill: none;
  stroke-width: 2.5;
  stroke-linecap: round;
  transform: rotate(-90deg);
  transform-origin: 10px 10px;
  transition: stroke-dasharray 0.4s;
}
.lqr-badge {
  font-size: 7px;
  font-weight: 600;
  fill: var(--color-text-muted);
  text-anchor: middle;
  dominant-baseline: central;
  pointer-events: none;
}
.lqr-pop {
  position: fixed;
  z-index: 90; /* 顶栏 sticky z=70 之上 */
  width: 264px;
  padding: 10px 12px;
  background: var(--color-bg-elevated);
  border: 1px solid var(--color-border);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.14);
  font-size: 12px;
  line-height: 1.5;
}
.lqr-pop-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
  margin-bottom: 4px;
}
.lqr-shape {
  margin-left: auto;
  display: flex;
  gap: 2px;
}
.lqr-shape button {
  padding: 0 7px;
  font-size: 10px;
  line-height: 16px;
  border: 1px solid var(--color-border);
  background: var(--color-bg);
  border-radius: 5px;
  cursor: pointer;
  color: var(--color-text-muted);
}
.lqr-shape button.on {
  color: var(--color-primary);
  border-color: var(--color-primary);
  background: var(--color-bg-elevated);
  font-weight: 600;
}
.lqr-pop-err {
  color: var(--color-danger);
  margin-bottom: 4px;
}
.lqr-agg {
  padding: 4px 6px;
  margin-bottom: 6px;
  background: var(--color-bg);
  border-radius: 6px;
}
.lqr-agg-line {
  display: flex;
  align-items: center;
  gap: 5px;
  font-weight: 600;
}
.lqr-veto-all {
  color: var(--color-danger);
  margin-left: 4px;
}
/* ---- 进度可视化: 单条 = 用量填充 + 时间竖刻度线; 单环 = 用量弧 + 径向刻度杠 ---- */
.lqr-meter {
  display: grid;
  grid-template-columns: 16px 1fr auto;
  align-items: center;
  gap: 6px;
  padding-left: 14px;
  margin-top: 3px;
}
.lqr-meter-agg {
  padding-left: 2px;
  margin-top: 5px;
}
.lqr-meter-ring {
  display: flex;
  gap: 6px;
}
.lqr-mlabel {
  font-size: 10px;
  color: var(--color-text-muted);
}
/* 单条: 轨道 = 灰底, 填充 = 用量 (判定色), 竖刻度线 = 时间已过 % (top/bottom 外扩 3px 露出轨道外) */
.lqr-mtrack {
  position: relative;
  height: 4px;
  background: var(--color-border);
  border-radius: 999px;
}
.lqr-mtrack-big {
  height: 8px;
}
.lqr-agg .lqr-mtrack {
  height: 10px;
}
.lqr-mfill {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  border-radius: 999px;
  transition: width 0.4s, background 0.4s;
}
.lqr-mtick {
  position: absolute;
  top: -3px;
  bottom: -3px;
  width: 2px;
  transform: translateX(-1px);
  border-radius: 1px;
  background: var(--color-text);
  transition: left 0.4s;
}
/* 两个比例并写: 用 = 判定色, 时 = 中性灰 — 一眼分清哪个数是什么 */
.lqr-mnums {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  font-size: 10px;
  line-height: 1.3;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.lqr-mnum-time {
  color: var(--color-text-muted);
  font-weight: 500;
}
.lqr-mnums-r {
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.lqr-rtrack {
  fill: none;
  stroke: var(--color-border);
}
.lqr-rarc {
  fill: none;
  stroke-linecap: round;
  transform: rotate(-90deg);
  transform-origin: center;
  transition: stroke-dasharray 0.4s;
}
/* 环上径向刻度杠: 顶部起按时间% 旋转, 跨过环描边内外各一点 — 垂直于圈的小杠 */
.lqr-rtick {
  stroke: var(--color-text);
  stroke-width: 1.8;
  stroke-linecap: round;
  transition: transform 0.4s;
}
/* ❗ 展示不出来: 感叹号按钮 + 点击展开的详情行 */
.lqr-warnbtn {
  border: none;
  background: none;
  padding: 0;
  cursor: pointer;
  color: var(--color-danger);
  font-size: 11px;
  font-weight: 600;
}
.lqr-warnbtn:hover {
  text-decoration: underline;
}
.lqr-detail {
  font-size: 10.5px;
  color: var(--color-text-muted);
  background: var(--color-bg);
  border-radius: 6px;
  padding: 3px 8px;
  margin: 3px 0 0 14px;
  white-space: normal;
  line-height: 1.4;
}
.lqr-row {
  display: flex;
  align-items: baseline;
  gap: 4px;
  font-weight: 600;
  margin-top: 6px;
  white-space: nowrap;
  overflow: hidden;
}
.lqr-letter {
  color: var(--color-text-muted);
  flex-shrink: 0;
}
.lqr-name {
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
.lqr-verdict {
  margin-left: auto;
  flex-shrink: 0;
}
.lqr-sub {
  color: var(--color-text-muted);
  padding-left: 14px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.lqr-sub-veto {
  color: var(--color-danger);
}
.lqr-pop-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--color-border);
}
.lqr-refresh {
  padding: 1px 8px;
  border: 1px solid var(--color-border);
  background: var(--color-bg);
  border-radius: 6px;
  font-size: 11px;
  cursor: pointer;
}
.lqr-refresh:disabled {
  opacity: 0.5;
  cursor: default;
}
.lqr-muted {
  color: var(--color-text-muted);
  font-size: 11px;
}
</style>
