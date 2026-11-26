<script setup lang="ts">
/* 功能: 任务生命周期操作按钮组 — 按 status 显隐 + 关键操作走 ConfirmDialog.

   与 Next src/app/tasks/[id]/task-detail-client.tsx 的 statusActions + deleteButton
   同口径 (单槽位 actionLoading + variant 配色), 但封装到独立 SFC 便于挂在 R19
   TaskDetailView / M3 后续 SSE 面板 / Kanban 卡片行内复用. 设计原则:

   - 单槽位 actionLoading: 同 Next postAction 模式, 一时刻只允许一个 action 在飞,
     按 key (`start`/`pause`/`cancel`/`approve`/`refine`/`restart`/`await`/`unawait`/
     `delete`) 串行, 防止用户连点导致后端 race / 二次报错.
   - 关键操作 (cancel / delete) 走 ConfirmDialog (type='danger') — 与 sheet R21
     "关键操作走 R6 ConfirmDialog" 红线一致. 误点不致命, 但撤销代价高 (取消已
     running 的 task 可能丢半个会话; 删除是物理 delete + 软删标记), 必须二次确认.
   - 其他按钮直接发请求 (start/pause/approve/refine/restart/await/unawait) —
     这类都是 idempotent + 后端 status gate 兜底, 误点不致命.
   - 操作成功后 emit('changed', newStatus) — 父组件 (TaskDetailView) 据此重新
     fetch 详情; 失败 toast.error + 不 emit. 兼容 409 (e.g. approve 被
     awaiting_owner_review gate 拦下) — toast 提示, 仍不 emit.

   🆕 R56-A4.8 (P1-1): refine / await / unawait 走三段 ConfirmDialog (master
     tdc.tsx:2992-3082 同款) — refine = optional message, await = 3 选 1 reason
     + optional note, unawait = 3 选 1 reason + optional note. 取代旧版默认
     body (decision_pending / agent_self_resolved).

   关注点:
   - sheet 列出的 API = POST /api/tasks/[id]/{start,pause,cancel,approve,refine,
     await,unawait}; 后端实际端点存在. R131 把 reject 换成 refine + 新加
     await/unawait, 已覆盖 sheet 全部意图.
   - canDeleteTask inline 实现 (R105 同口径): running 不允许 + deleted 不允许.
     不引 @/lib/constants — 当前 R21 红线只动本文件, 后续跨模块复用时再外提.
   - restart (🔄 清空重来): Next 版在 failed/cancelled/completed/rejected 都可点.
     本组件严格按 status 渲染 (rejected 单独分支), 与 Next 一致.
   - verifying 状态暂无对应 action (后端没 expose "verifying 完了 → ..." 按钮),
     渲染空集合. verifying 期间 UI 显示 Loading 由父组件负责.
   - 不引入新依赖. 复用 R7 Button + R6 ConfirmDialog + R4 Toast + R2 http. */
import { computed, reactive, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import Button from '@/components/Button.vue';
import ConfirmDialog from '@/components/ConfirmDialog.vue';
import IconSvg from '@/components/IconSvg.vue';
import { useToast } from '@/composables/useToast';
import { confirmTextFromLabel } from '@/lib/confirm-label';
import { api, del, isHttpError } from '@/api/http';
import { unsetAwaitingReview, statusLabel as sharedStatusLabel } from '@/api/tasks';
import Select from '@/components/Select.vue';
import type { SelectOption } from '@/components/Select.vue';

/** 状态后门可选目标 — 10 态 (排除 rejected 历史遗留 + 当前状态在弹窗里动态排除).
    与后端 set-status route SETTABLE_STATUSES 同口径. */
const SET_STATUS_TARGETS: TaskStatus[] = [
  'pending', 'queued', 'running', 'paused', 'reviewing',
  'verifying', 'await_user', 'completed', 'failed', 'cancelled',
];

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

/** 11 个 TaskStatus — 与 R19 TaskDetailView / R15 TaskCard 同源, R131 加 await_user. */
type TaskStatus =
  | 'pending'
  | 'queued'
  | 'running'
  | 'paused'
  | 'reviewing'
  | 'verifying'
  | 'await_user'
  | 'completed'
  | 'failed'
  | 'rejected'
  | 'cancelled';

interface Props {
  taskId: string;
  status: TaskStatus;
  deletedAt?: string | null;
  /** R52.3 (B219): 当前 task 的 awaiting_owner_review 标记. 1 = 后端 approve
      会被 409 gate 拦下, 必须先 unset-awaiting-review 再 approve. */
  awaitingOwnerReview?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  deletedAt: null,
  awaitingOwnerReview: false,
});

const emit = defineEmits<{
  (e: 'changed', newStatus: string): void;
  /** R52.9 (B251): paused 态点 ▶ 恢复执行 时改走 ResumeModal, 让父级
      打开弹窗收集 auto_approve/max_turns 再走 PATCH+POST /resume.
      这里不直接发 /start, 把触发交给父级 (TaskDetailView). */
  (e: 'open-resume'): void;
}>();

/* ------------------------------------------------------------------ */
/*  Action definition                                                  */
/* ------------------------------------------------------------------ */

type ActionKey =
  | 'start'
  | 'pause'
  | 'cancel'
  | 'approve'
  | 'refine'
  | 'restart'
  | 'await'
  | 'unawait'
  | 'delete'
  /** R52.9 (B251): sentry key, 不走 API, 走父级弹 ResumeModal. */
  | '__resume'
  /** 状态后门 (2026-11-21): 走 POST /api/tasks/[id]/set-status, 弹窗式. */
  | 'set-status';

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

interface ActionDef {
  key: ActionKey;
  /** 图标类型 key, 渲染走 IconSvg 组件 (play/pause/check/refresh/x/trash).
      不是 emoji — 之前用 emoji 在不同 OS 渲染差别大, 跟整体设计风格不一致.
      mobile icon-only 模式 (lca-label display:none) 时仍可见. */
  icon: 'play' | 'pause' | 'check' | 'refresh' | 'x' | 'trash';
  /** 按钮文案 (不含 icon). */
  label: string;
  variant: ButtonVariant;
  /** 是否走 ConfirmDialog 二次确认. 关键操作 (cancel/delete/refine/await/unawait) 走 R6. */
  dangerous: boolean;
  /** POST body — undefined = 空 body. */
  body?: Record<string, unknown>;
  /** 成功 toast 文案 (≤ 30 字). */
  success: string;
}

/* ------------------------------------------------------------------ */
/*  Action map by status                                               */
/* ------------------------------------------------------------------ */

/** 按 status 返回按钮列表. refine/await/unawait 现在全部走 ConfirmDialog (P1-1),
    之前给的默认 body 删了 — 弹窗收集 reason/note. */
function actionsFor(status: TaskStatus): ActionDef[] {
  switch (status) {
    case 'pending':
      return [
        { key: 'start', icon: 'play', label: t('tasks.board.btnStart'), variant: 'primary', dangerous: false, success: t('tasks.lifecycle.started') },
      ];
    case 'queued':
      return [
        { key: 'cancel', icon: 'x', label: t('common.cancel'), variant: 'danger', dangerous: true, success: t('tasks.lifecycle.cancelled') },
      ];
    case 'running':
      return [
        { key: 'await', icon: 'pause', label: t('tasks.kanban.status.await_user'), variant: 'ghost', dangerous: true, success: t('tasks.lifecycle.switchedAwait') },
        { key: 'pause', icon: 'pause', label: t('tasks.board.btnPause'), variant: 'secondary', dangerous: false, success: t('tasks.lifecycle.paused') },
        { key: 'cancel', icon: 'x', label: t('common.cancel'), variant: 'danger', dangerous: true, success: t('tasks.lifecycle.cancelled') },
      ];
    case 'reviewing':
      return [
        // 「继续干」用 ▶ 跟其他 continue 类动作 (▶ 启动/▶ 恢复执行/▶ 继续执行) 同款语义.
        { key: 'refine', icon: 'play', label: t('tasks.board.btnRefine'), variant: 'primary', dangerous: true, success: t('tasks.lifecycle.refined') },
        { key: 'approve', icon: 'check', label: t('tasks.board.btnApprove'), variant: 'primary', dangerous: false, success: t('tasks.lifecycle.approved') },
        { key: 'restart', icon: 'refresh', label: t('tasks.lifecycle.restart'), variant: 'secondary', dangerous: false, success: t('tasks.lifecycle.restarted') },
      ];
    case 'await_user':
      return [
        { key: 'unawait', icon: 'play', label: t('tasks.board.btnUnawait'), variant: 'primary', dangerous: true, success: t('tasks.lifecycle.backToRunning') },
        { key: 'approve', icon: 'check', label: t('tasks.board.btnApprove'), variant: 'primary', dangerous: false, success: t('tasks.lifecycle.approved') },
        { key: 'cancel', icon: 'x', label: t('common.cancel'), variant: 'danger', dangerous: true, success: t('tasks.lifecycle.cancelled') },
      ];
    case 'paused':
      // R52.9 (B251): 暂停态 "▶ 恢复执行" 改走 ResumeModal, 让用户在恢复前
      // 可调整 auto_approve / max_turns (master tdc.tsx:3682-3812 ResumeModal).
      // 父级 (TaskDetailView) 监听 open-resume 弹窗.
      return [
        { key: '__resume', icon: 'play', label: t('tasks.lifecycle.resume'), variant: 'primary', dangerous: false, success: t('tasks.lifecycle.resumed') },
        { key: 'approve', icon: 'check', label: t('tasks.kanban.status.completed'), variant: 'primary', dangerous: false, success: t('tasks.lifecycle.approved') },
        { key: 'cancel', icon: 'x', label: t('common.cancel'), variant: 'danger', dangerous: true, success: t('tasks.lifecycle.cancelled') },
      ];
    case 'rejected':
      // 历史兼容: R131 之前写入的 rejected task. UI 给"继续执行" (start) + "已完成" (approve).
      return [
        { key: 'start', icon: 'play', label: t('tasks.board.btnUnawait'), variant: 'primary', dangerous: false, success: t('tasks.lifecycle.resumed') },
        { key: 'approve', icon: 'check', label: t('tasks.kanban.status.completed'), variant: 'primary', dangerous: false, success: t('tasks.lifecycle.approved') },
      ];
    case 'failed':
    case 'cancelled':
    case 'completed':
      return [
        { key: 'restart', icon: 'refresh', label: t('tasks.lifecycle.restart'), variant: 'secondary', dangerous: false, success: t('tasks.lifecycle.restarted') },
      ];
    case 'verifying':
      // 后端未 expose verifying 期间的对外 action. 不渲染任何按钮.
      return [];
    default:
      return [];
  }
}

/* ------------------------------------------------------------------ */
/*  canDeleteTask — inline 版 (R105 同口径)                            */
/* ------------------------------------------------------------------ */

/** 允许删除的状态集. running 排除 (会打断正在跑的会话) + 软删后 (deleted_at 非空)
    排除 (已删不能再删, 让位 restore 路径). 跨模块复用时外提到 src/lib/constants. */
function canDeleteTask(status: TaskStatus, deletedAt: string | null | undefined): boolean {
  if (deletedAt) return false;
  if (status === 'running') return false;
  return true;
}

/* ------------------------------------------------------------------ */
/*  State                                                              */
/* ------------------------------------------------------------------ */

/** 单一槽位记录当前在飞的 action. 与 Next actionLoading 同口径 (避免重复提交). */
const actionLoading = ref<ActionKey | null>(null);

/** ConfirmDialog 状态 — 关键操作 (cancel / delete / refine / await / unawait)
    弹窗前先 populate 这里. */
interface ConfirmState {
  open: boolean;
  title: string;
  message: string;
  confirmText: string;
  pending: ActionDef | null;
}

const confirm = reactive<ConfirmState>({
  open: false,
  title: '',
  message: '',
  confirmText: '', // 渲染时走 common.confirm (i18n)
  pending: null,
});

/* R56-A4.8 (P1-1): refine / await / unawait 三段 ConfirmDialog (master
   tdc.tsx:2992-3082 同款). refine 收一条可选 message; await/unawait 各收
   3 选 1 reason + 可选 note. */
const refineOpen = ref<boolean>(false);
const refineMessage = ref<string>('');

const awaitOpen = ref<boolean>(false);
const awaitReason = ref<'dispatch_needed' | 'decision_pending' | 'suggestion'>('decision_pending');
const awaitNote = ref<string>('');

const unawaitOpen = ref<boolean>(false);
const unawaitReason = ref<'agent_self_resolved' | 'user_timeout' | 'external_event'>('agent_self_resolved');
const unawaitNote = ref<string>('');

/* 状态后门弹窗 (set-status): 手动把任务切到任意状态, 纯改写不启停进程.
   适用: 状态与事实脱节 (容器 task 已完工仍 pending) / 清理僵尸状态. */
const setStatusOpen = ref<boolean>(false);
const setStatusTarget = ref<string | null>(null);

const toast = useToast();
const { t } = useI18n();

/* ------------------------------------------------------------------ */
/*  Derived                                                            */
/* ------------------------------------------------------------------ */

/** 当前 status 对应的按钮集. */
const actions = computed<ActionDef[]>(() => actionsFor(props.status));

/** 是否展示删除按钮 — canDeleteTask 判定. */
const showDelete = computed<boolean>(() =>
  canDeleteTask(props.status, props.deletedAt),
);

/* 状态后门: 目标状态下拉排除当前状态; running/verifying 源要提示不杀进程. */
const setStatusOptions = computed<SelectOption[]>(() =>
  SET_STATUS_TARGETS.filter((s) => s !== props.status)
    .map((s) => ({ value: s, label: `${sharedStatusLabel(s)} (${s})` })),
);
const setStatusHint = computed<string>(() => {
  const base = t('tasks.lifecycle.setStatusHint');
  if (props.status === 'running' || props.status === 'verifying') {
    return `${base} ${t('tasks.lifecycle.setStatusHintRunning')}`;
  }
  return base;
});

/* ------------------------------------------------------------------ */
/*  Dispatch                                                           */
/* ------------------------------------------------------------------ */

/** 走 POST /api/tasks/[id]/<key> (body 可选) → 返回 { status: string }.
    delete 走 DELETE /api/tasks/[id] 单独处理 (无 body, 路径不同).
    approve 在 awaiting_owner_review=1 时先调 unset-awaiting-review 解 gate
    再 approve — 与 master task-detail-client.tsx:2985 ConfirmDialog →
    unsetAwaitingReview → 再次 approve 同款语义.
    '__resume' 是 R52.9 sentry: 不调 API, 走父级 open-resume. */
async function callApi(action: ActionDef, body?: Record<string, unknown>): Promise<string | null> {
  if (action.key === '__resume') {
    return null;
  }
  if (action.key === 'delete') {
    await del(`/api/tasks/${props.taskId}`);
    /* R230: 删除后必须 emit 信号 — 后端软删无 SSE 广播, return null 会让父级
       (chat 左列表 / 详情页) 完全无感知, 已删会话仍挂在列表里. 返回 'deleted'
       哨兵值 (非 TaskStatus), 父级 onStatusChanged 据此摘除/跳走. */
    return 'deleted';
  }
  if (action.key === 'approve' && props.awaitingOwnerReview) {
    await unsetAwaitingReview(props.taskId);
  }
  const res = await api<{ status?: string }>(`/api/tasks/${props.taskId}/${action.key}`, {
    method: 'POST',
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return res.status ?? null;
}

/** 弹 ConfirmDialog 或直接执行. dangerous → confirm; '__resume' → emit
    open-resume 让父级弹 ResumeModal; 否则直接 dispatch. */
function dispatch(action: ActionDef): void {
  if (action.key === '__resume') {
    emit('open-resume');
    return;
  }
  // R56-A4.8 (P1-1): refine / await / unawait 走各自专用 dialog (master 同款).
  if (action.key === 'refine') {
    refineMessage.value = '';
    refineOpen.value = true;
    return;
  }
  if (action.key === 'await') {
    awaitNote.value = '';
    awaitReason.value = 'decision_pending';
    awaitOpen.value = true;
    return;
  }
  if (action.key === 'unawait') {
    unawaitNote.value = '';
    unawaitReason.value = 'agent_self_resolved';
    unawaitOpen.value = true;
    return;
  }
  if (action.dangerous) {
    confirm.title = action.key === 'cancel' ? t('tasks.lifecycle.cancelTitle') : t('tasks.lifecycle.deleteTitle');
    confirm.message =
      action.key === 'cancel'
        ? t('tasks.lifecycle.cancelMessage')
        : t('tasks.lifecycle.deleteMessage');
    // 🔴 用 confirmTextFromLabel, 不要内联 /^[^\w]+/ —— \w 不含中文, 会把
    // '删除' / '取消' 整串剥空 (R213). 见 spa/src/lib/confirm-label.ts.
    confirm.confirmText = confirmTextFromLabel(action.label);
    confirm.pending = action;
    confirm.open = true;
    return;
  }
  void runAction(action);
}

/** ConfirmDialog confirm 触发后真正调 API. */
async function onConfirm(): Promise<void> {
  const action = confirm.pending;
  if (!action) return;
  confirm.open = false;
  confirm.pending = null;
  await runAction(action);
}

function onCancelConfirm(): void {
  confirm.open = false;
  confirm.pending = null;
}

/** R56-A4.8: 三段弹窗 confirm 处理 (master tdc.tsx:2992-3082 同款语义). */
async function onConfirmRefine(): Promise<void> {
  refineOpen.value = false;
  await runActionByKey('refine', { message: refineMessage.value });
}
function onCancelRefine(): void {
  refineOpen.value = false;
}

async function onConfirmAwait(): Promise<void> {
  awaitOpen.value = false;
  await runActionByKey('await', { reason: awaitReason.value, note: awaitNote.value });
}
function onCancelAwait(): void {
  awaitOpen.value = false;
}

async function onConfirmUnawait(): Promise<void> {
  unawaitOpen.value = false;
  await runActionByKey('unawait', { reason: unawaitReason.value, note: unawaitNote.value });
}
function onCancelUnawait(): void {
  unawaitOpen.value = false;
}

/* 状态后门: 打开弹窗 → 选目标状态 → 确认 → POST set-status → emit changed. */
function openSetStatus(): void {
  setStatusTarget.value = null;
  setStatusOpen.value = true;
}

async function onConfirmSetStatus(): Promise<void> {
  if (!setStatusTarget.value) {
    toast.error(t('tasks.lifecycle.setStatusPickFirst'));
    return;
  }
  const target = setStatusTarget.value as TaskStatus;
  setStatusOpen.value = false;
  actionLoading.value = 'set-status';
  try {
    const res = await api<{ ok?: boolean; warnings?: string[] }>(
      `/api/tasks/${props.taskId}/set-status`,
      { method: 'POST', body: JSON.stringify({ status: target }) },
    );
    toast.success(t('tasks.lifecycle.setStatusDone', { status: sharedStatusLabel(target) || target }));
    for (const w of res.warnings ?? []) toast.error(w);
    emit('changed', target);
  } catch (e: unknown) {
    if (isHttpError(e)) {
      toast.error(e.message || t('tasks.lifecycle.setStatusErrHttp', { status: e.status }));
    } else if (e instanceof Error) {
      toast.error(t('tasks.lifecycle.setStatusErrNetwork', { msg: e.message }));
    } else {
      toast.error(t('tasks.lifecycle.setStatusErrFallback'));
    }
  } finally {
    actionLoading.value = null;
  }
}

function onCancelSetStatus(): void {
  setStatusOpen.value = false;
}

/** 实际执行 action: 设 loading → 调 API → toast 反馈 → emit('changed'). */
async function runAction(action: ActionDef): Promise<void> {
  actionLoading.value = action.key;
  try {
    const newStatus = await callApi(action);
    toast.success(action.success);
    if (newStatus) emit('changed', newStatus);
  } catch (e: unknown) {
    if (isHttpError(e)) {
      toast.error(e.message || t('tasks.detail.errHttp', { status: e.status }));
    } else if (e instanceof Error) {
      toast.error(t('tasks.detail.errNetwork', { msg: e.message }));
    } else {
      toast.error(t('tasks.lifecycle.actionFailed'));
    }
  } finally {
    actionLoading.value = null;
  }
}

/** R56-A4.8: 弹窗式 refine/await/unawait 走专用入口 (带自定义 body). */
async function runActionByKey(key: ActionKey, body: Record<string, unknown>): Promise<void> {
  const def = actionsFor(props.status).find((a) => a.key === key);
  if (!def) return;
  actionLoading.value = key;
  try {
    const newStatus = await callApi(def, body);
    toast.success(def.success);
    if (newStatus) emit('changed', newStatus);
  } catch (e: unknown) {
    if (isHttpError(e)) {
      toast.error(e.message || t('tasks.detail.errHttp', { status: e.status }));
    } else if (e instanceof Error) {
      toast.error(t('tasks.detail.errNetwork', { msg: e.message }));
    } else {
      toast.error(t('tasks.lifecycle.actionFailed'));
    }
  } finally {
    actionLoading.value = null;
  }
}
</script>

<template>
  <div class="lca-root">
    <!-- 状态操作按钮组 — icon + label 双 span, 1024 以下藏 label 只剩 icon
         (跟 .tsb-tbtn-text 1024px 断点一致). -->
    <div v-if="actions.length > 0" class="lca-group">
      <Button
        v-for="act in actions"
        :key="act.key"
        :variant="act.variant"
        size="mini"
        :class="act.key === 'approve' ? 'lca-btn-approve' : ''"
        :loading="actionLoading === act.key"
        :disabled="actionLoading !== null && actionLoading !== act.key"
        :title="act.label"
        @click="dispatch(act)"
      >
        <span class="lca-icon"><IconSvg :name="act.icon" /></span><span class="lca-label">{{ act.label }}</span>
      </Button>
    </div>

    <!-- 删除按钮 — canDeleteTask 判定, 走 ConfirmDialog (R6). -->
    <!-- 状态后门 — 任何状态可点, 弹窗选目标状态直改 (纯改写不启停进程). -->
    <Button
      variant="ghost"
      size="mini"
      :loading="actionLoading === 'set-status'"
      :disabled="actionLoading !== null && actionLoading !== 'set-status'"
      :title="t('tasks.lifecycle.setStatusBtnTitle')"
      @click="openSetStatus"
    >
      <span class="lca-icon"><IconSvg name="refresh" /></span><span class="lca-label">{{ t('tasks.lifecycle.setStatusBtn') }}</span>
    </Button>
    <Button
      v-if="showDelete"
      variant="danger"
      size="mini"
      :loading="actionLoading === 'delete'"
      :disabled="actionLoading !== null && actionLoading !== 'delete'"
      :title="t('common.delete')"
      @click="dispatch({ key: 'delete', icon: 'trash', label: t('common.delete'), variant: 'danger', dangerous: true, success: t('tasks.lifecycle.deleted') })"
    >
      <span class="lca-icon"><IconSvg name="trash" /></span><span class="lca-label">{{ t('common.delete') }}</span>
    </Button>

    <!-- R56-A4.8 (P1-1): 三段 ConfirmDialog — refine / await / unawait
         (master tdc.tsx:2992-3082 同款). refine 收 optional message;
         await / unawait 收 3 选 1 reason + optional note. -->

    <!-- refine 弹窗 -->
    <ConfirmDialog
      :open="refineOpen"
      :title="t('tasks.board.refineTitle')"
      :message="refineMessage"
      :confirm-text="t('tasks.lifecycle.refineConfirm')"
      :cancel-text="t('common.cancel')"
      type="info"
      @confirm="onConfirmRefine"
      @cancel="onCancelRefine"
    >
      <template #default>
        <div class="lca-dialog-body">
          <p class="lca-dialog-hint">
            {{ t('tasks.lifecycle.refineHint') }}
          </p>
          <input
            v-model="refineMessage"
            type="text"
            class="lca-dialog-input"
            :placeholder="t('tasks.board.refinePlaceholder')"
          />
        </div>
      </template>
    </ConfirmDialog>

    <!-- await 弹窗 -->
    <ConfirmDialog
      :open="awaitOpen"
      :title="t('tasks.kanban.status.await_user')"
      :message="awaitNote"
      :confirm-text="t('tasks.lifecycle.awaitConfirm')"
      :cancel-text="t('common.cancel')"
      type="info"
      @confirm="onConfirmAwait"
      @cancel="onCancelAwait"
    >
      <template #default>
        <div class="lca-dialog-body">
          <p class="lca-dialog-hint">{{ t('tasks.lifecycle.awaitHint') }}</p>
          <select v-model="awaitReason" class="lca-dialog-select">
            <option value="dispatch_needed">{{ t('tasks.lifecycle.reasonDispatch') }}</option>
            <option value="decision_pending">{{ t('tasks.lifecycle.reasonDecision') }}</option>
            <option value="suggestion">{{ t('tasks.lifecycle.reasonSuggestion') }}</option>
          </select>
          <input
            v-model="awaitNote"
            type="text"
            class="lca-dialog-input"
            :placeholder="t('tasks.lifecycle.notePlaceholder')"
          />
        </div>
      </template>
    </ConfirmDialog>

    <!-- unawait 弹窗 -->
    <ConfirmDialog
      :open="unawaitOpen"
      :title="t('tasks.lifecycle.unawaitTitle')"
      :message="unawaitNote"
      :confirm-text="t('tasks.lifecycle.unawaitConfirm')"
      :cancel-text="t('common.cancel')"
      type="info"
      @confirm="onConfirmUnawait"
      @cancel="onCancelUnawait"
    >
      <template #default>
        <div class="lca-dialog-body">
          <p class="lca-dialog-hint">{{ t('tasks.lifecycle.unawaitHint') }}</p>
          <select v-model="unawaitReason" class="lca-dialog-select">
            <option value="agent_self_resolved">{{ t('tasks.lifecycle.unreasonSelf') }}</option>
            <option value="user_timeout">{{ t('tasks.lifecycle.unreasonTimeout') }}</option>
            <option value="external_event">{{ t('tasks.lifecycle.unreasonExternal') }}</option>
          </select>
          <input
            v-model="unawaitNote"
            type="text"
            class="lca-dialog-input"
            :placeholder="t('tasks.lifecycle.notePlaceholder')"
          />
        </div>
      </template>
    </ConfirmDialog>

    <!-- cancel / delete 关键操作 ConfirmDialog -->
    <!-- 状态后门弹窗 — 选目标状态直改 (POST /api/tasks/[id]/set-status). -->
    <ConfirmDialog
      :open="setStatusOpen"
      :title="t('tasks.lifecycle.setStatusTitle')"
      :message="setStatusHint"
      :confirm-text="t('tasks.lifecycle.setStatusConfirm')"
      :cancel-text="t('common.cancel')"
      type="info"
      @confirm="onConfirmSetStatus"
      @cancel="onCancelSetStatus"
    >
      <template #default>
        <div class="lca-dialog-body">
          <Select
            v-model="setStatusTarget"
            :options="setStatusOptions"
            :placeholder="t('tasks.lifecycle.setStatusTargetDisabled')"
          />
        </div>
      </template>
    </ConfirmDialog>

    <ConfirmDialog
      :open="confirm.open"
      :title="confirm.title"
      :message="confirm.message"
      :confirm-text="confirm.confirmText"
      type="danger"
      @confirm="onConfirm"
      @cancel="onCancelConfirm"
    />
  </div>
</template>

<style scoped>
.lca-root {
  display: flex;
  align-items: center;
  gap: 8px;
  /* nowrap: 之前 wrap 在 tsb-row 拥挤时 (e.g. reviewing 3 个 action + 删除) 会把
     「删除」挤下来自成一行, 看着像孤儿按钮. 改 nowrap 后整个按钮簇作为 tsb-row
     的一个 flex item 一起换行, 删除永远贴着 action 组. */
  flex-wrap: nowrap;
}

.lca-group {
  display: flex;
  align-items: center;
  gap: 6px;
  /* 同 lca-root: 不让组内按钮单个掉行. */
  flex-wrap: nowrap;
}

/* R59: action 按钮内 icon 跟 label 之间留点呼吸, 之前 0 间距看着挤.
   用 margin-right 而非 Button 内 flex gap — Button 渲染不固定是 flex,
   margin 更稳. mobile (label display:none) 时 margin 必须归零, 否则
   Button 是 inline-flex justify-content:center, 隐藏的 label 仍占 4px
   margin 空间, icon 被推偏左. */
.lca-icon {
  margin-right: 4px;
}

@media (max-width: 1023px) {
  .lca-icon {
    margin-right: 0;
  }
}

/* 小屏幕 (跟 .tsb-tbtn-text 1024px 同断点) — 按钮只露 icon, 文字藏.
   title 属性 (上面 :title="act.label") 提供 hover 长提示做兜底. */
@media (max-width: 1023px) {
  .lca-label {
    display: none;
  }
}

/* 「打钩 完成」按钮 (approve) 改 emerald 绿 — 跟 .tsb-tbtn-active-emerald
   同色系 (bg=#d1fae5 / fg=#047857 / border=#a7f3d0), 表达「完成 = 正反馈」
   一脉相承. !important 盖过 Button.vue 的 .btn-primary, 因 scoped css
   specificity 跟 :class 一样, 不强压会被 primary 蓝盖回去. 只针对
   key==='approve' (即三个 status 下的"完成"按钮), 不影响 start/pause/
   cancel/refine/restart/await/unawait 等. */
.lca-btn-approve {
  background: var(--tw-emerald-100) !important;
  color: var(--tw-emerald-700) !important;
  border-color: var(--tw-emerald-200) !important;
}
.lca-btn-approve:hover:not(:disabled) {
  background: var(--tw-emerald-200) !important;
  border-color: var(--tw-emerald-300) !important;
}

/* R56-A4.8 (P1-1): refine / await / unawait 三段 ConfirmDialog 内部 form 样式.
   master tdc.tsx:2995-3009 / 3023-3042 / 3056-3075 同款 space-y-2 + 圆角输入框. */
.lca-dialog-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.lca-dialog-hint {
  margin: 0;
  font-size: 13px;
  color: var(--tw-gray-600);
  line-height: 1.5;
}
.lca-dialog-input,
.lca-dialog-select {
  width: 100%;
  font-size: 13px;
  padding: 4px 8px;
  border: 1px solid var(--tw-gray-300);
  border-radius: 4px;
  background: var(--color-bg-elevated);
  box-sizing: border-box;
}
.lca-dialog-select {
  cursor: pointer;
}
.lca-dialog-input:focus,
.lca-dialog-select:focus {
  outline: none;
  border-color: var(--tw-blue-400);
  box-shadow: 0 0 0 1px var(--tw-blue-400);
}
</style>