<script setup lang="ts">
/* 功能: 项目概览面板 —— 项目详情页第一个 tab (默认显示). 一块 markdown 看板:
   当前状态 + 常用链接 + 凭据备注. 人读的, 不是给 agent 消费的自动化配置.
   真相源 = DB (project_configs, AES-256-GCM 加密) —— 凭据不进 git, 也不落 cwd 文件.

   关注点:
   - 数据源: GET/PUT /api/projects/[id]/overview. GET 返回 {exists, markdown,
     updated_at, updated_by}; exists=false 渲染空态引导 (不是错误态).
   - 渲染走 markdown-it + @/lib/wiki-markdown 的链接规则 (与 Wiki 页同一份真相):
     跨项目 `project:{UUID}?path=` / 绝对路径命中 cwd / `task:{id}` / 相对 .md /
     裸 URL (飞书链接贴 URL 就自动成链).
   - 编辑态用 Textarea 纯文本编辑 —— 不做所见即所得, 用户要的就是「能改的 md」.
     保存走 PUT, 超限后端返 400, 原样透出原因.
   - 编辑内容与 ProjectDetailView 的元数据/版本列表**互不干扰**: 概览只写
     overview_md 一个 key, 不碰 projects 表.
   - 快捷链接区: 控制台 / Wiki / 需求点 / 新建任务 —— 概览页顶部的「常用链接」
     不用手写, 自动给可点的项目内入口. */

import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import {
  dispatchOverviewNote,
  getProjectOverview,
  saveProjectOverview,
  type ProjectOverview,
} from '@/api/project-overview';
import { get } from '@/api/http';
import { listVersions, type Version } from '@/api/projects';
import { createMarkdownRenderer, type ProjectCwdRef } from '@/lib/wiki-markdown';
import { useToast } from '@/composables/useToast';
import Button from '@/components/Button.vue';
import Empty from '@/components/Empty.vue';
import ErrorView from '@/components/ErrorView.vue';
import Loading from '@/components/Loading.vue';
import Textarea from '@/components/Textarea.vue';

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

/** GET /api/projects 响应投影 —— 用于绝对路径 → 项目匹配 (与 Wiki 页同款). */
interface ProjectListItem {
  id: string;
  cwd: string | null;
}

/* ------------------------------------------------------------------ */
/*  Route                                                              */
/* ------------------------------------------------------------------ */

const route = useRoute();
const router = useRouter();
const toast = useToast();
const { t } = useI18n();

const projectId = computed(() => String(route.params.projectId));

/* ------------------------------------------------------------------ */
/*  State                                                              */
/* ------------------------------------------------------------------ */

const overview = ref<ProjectOverview | null>(null);
const loading = ref(true);
const error = ref<string | null>(null);
const retrying = ref(false);

/** 编辑态: draft = textarea 里的正文, editing = 是否处于编辑中. */
const editing = ref(false);
const draft = ref('');
const saving = ref(false);

const versions = ref<Version[]>([]);
const projectsWithCwd = ref<ProjectCwdRef[]>([]);

/** 概览备注浮层: 选区 → 输入备注 → 派发任务 (闭环, 见 docs/usage/02-projects.md §选中句子派任务). */
const markdownEl = ref<HTMLElement | null>(null);
const ovPanelOpen = ref(false);
const ovPanelPos = ref({ x: 0, y: 0 });
const ovQuote = ref('');
const ovNote = ref('');
const ovDispatching = ref(false);
const ovDispatchedTask = ref<{ id: string; title: string } | null>(null);
const ovPanelEl = ref<HTMLElement | null>(null);

/* ------------------------------------------------------------------ */
/*  Derived                                                            */
/* ------------------------------------------------------------------ */

/** markdown-it 实例 —— 链接规则与 Wiki 页共用 @/lib/wiki-markdown. */
const md = createMarkdownRenderer({
  getCurrentPath: () => 'INDEX.md',
  getProjectsWithCwd: () => projectsWithCwd.value,
  getAllowedExts: () => new Set(['md']),
  getProjectId: () => projectId.value,
});

/** 渲染后的 HTML. 空正文 → 空串 (空态由模板分支处理, 不渲 <p></p>). */
const bodyHtml = computed(() => {
  const src = overview.value?.markdown ?? '';
  if (!src.trim()) return '';
  return md.render(src);
});

/** 是否已有概览内容 (空态 vs 内容态). */
const hasContent = computed(() => (overview.value?.markdown ?? '').trim().length > 0);

/** 当前版本 (快捷链接跳需求点时用). */
const currentVersionId = computed(() => {
  const cur = versions.value.find((v) => v.is_current);
  return cur?.id ?? versions.value[0]?.id ?? null;
});

/* ------------------------------------------------------------------ */
/*  Data fetch                                                         */
/* ------------------------------------------------------------------ */

async function loadOverview(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    overview.value = await getProjectOverview(projectId.value);
  } catch (e: unknown) {
    error.value = e instanceof Error ? e.message : t('projects.overview.loadFailed');
  } finally {
    loading.value = false;
    retrying.value = false;
  }
}

/** 版本列表 + 项目 cwd 列表 —— 供链接规则 (绝对路径命中项目) 使用. */
async function loadMeta(): Promise<void> {
  try {
    const [verRes, allRes] = await Promise.all([
      listVersions(projectId.value),
      get<{ projects: ProjectListItem[] }>('/api/projects'),
    ]);
    versions.value = Array.isArray(verRes?.versions) ? verRes.versions : [];
    projectsWithCwd.value = (allRes.projects ?? []).map((p) => ({
      id: p.id,
      cwd: p.cwd,
    }));
  } catch {
    // 元数据拿不到不影响概览正文渲染 —— 链接规则退化成「只认当前项目」.
  }
}

function loadAll(): void {
  void loadOverview();
  void loadMeta();
}

/* ------------------------------------------------------------------ */
/*  Actions                                                            */
/* ------------------------------------------------------------------ */

/** 进编辑态 —— draft 预填当前正文; 备注浮层一并关掉 (编辑态不派发). */
function startEdit(): void {
  closeOvPanel();
  draft.value = overview.value?.markdown ?? '';
  editing.value = true;
}

/** 退出编辑态, 丢弃改动. */
function cancelEdit(): void {
  editing.value = false;
  draft.value = '';
}

/** 保存. 成功后切回只读 + 刷新元信息. 失败保留编辑态 (不丢用户写的字). */
async function save(): Promise<void> {
  saving.value = true;
  try {
    const saved = await saveProjectOverview(projectId.value, draft.value);
    overview.value = saved;
    editing.value = false;
    toast.success(t('projects.overview.saved'));
  } catch (e: unknown) {
    toast.error(t('projects.overview.saveFailedMsg', { msg: e instanceof Error ? e.message : String(e) }));
  } finally {
    saving.value = false;
  }
}

/** 快捷链接: 跳项目内各视图. */
function goto(path: string): void {
  void router.push(path);
}

/** 需求点入口 — 有当前版本跳版本需求页, 否则跳未挂版本需求页. */
function gotoRequirements(): void {
  const v = currentVersionId.value;
  goto(
    v
      ? `/projects/${projectId.value}/versions/${v}/requirements`
      : `/${projectId.value}/unversioned/requirements`,
  );
}

/** 新建任务 — 预填当前项目 + 当前版本. */
function gotoNewTask(): void {
  const v = currentVersionId.value;
  void router.push({
    path: '/tasks/new',
    query: v
      ? { project: projectId.value, version: v }
      : { project: projectId.value },
  });
}

/* ------------------------------------------------------------------ */
/*  概览备注浮层 (选区 → 备注 → 派发)                                    */
/* ------------------------------------------------------------------ */

/** 浮层宽高常量 — clamp 用 (高度取保守值, 实际渲染略小). */
const OVP_W = 320;
const OVP_H = 220;

/** 选区下方优先放浮层, 放不下翻上方, 再整体 clamp 进视口 (ProjectSidebar ctx-menu 同款). */
function clampToViewport(rect: DOMRect): { x: number; y: number } {
  const margin = 8;
  let x = rect.left;
  let y = rect.bottom + 8;
  if (y + OVP_H > window.innerHeight - margin) y = rect.top - OVP_H - 8;
  x = Math.max(margin, Math.min(x, window.innerWidth - OVP_W - margin));
  y = Math.max(margin, Math.min(y, window.innerHeight - OVP_H - margin));
  return { x, y };
}

/**
 * 只读态渲染区 mouseup: 非空选区 → 打开备注浮层.
 * 关注点: 编辑态 .ov-markdown 不存在 → 监听天然不触发; 浮层自身内 mouseup 忽略;
 * anchor/focus 都在渲染区内才开 (拖到 sidebar/header 的选区拒绝).
 */
function onMarkdownMouseup(e: MouseEvent): void {
  if (editing.value) return;
  if (ovPanelEl.value?.contains(e.target as Node)) return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
  const text = sel.toString();
  if (!text.trim()) return;
  const mdEl = markdownEl.value;
  if (!mdEl || !mdEl.contains(sel.anchorNode) || !mdEl.contains(sel.focusNode)) return;
  const rect = sel.getRangeAt(0).getBoundingClientRect();
  // 开面板瞬间快照选区文本 — 点击浮层 textarea 会清掉活选区, 派发只用快照.
  ovQuote.value = text.trim();
  ovNote.value = '';
  ovDispatchedTask.value = null;
  ovPanelPos.value = clampToViewport(rect);
  ovPanelOpen.value = true;
}

/** 派发: 调 overview-dispatch 端点, 成功切浮层成功态; 启动失败 warn 不阻断. */
async function submitOverviewDispatch(): Promise<void> {
  if (!ovNote.value.trim() || ovDispatching.value) return;
  ovDispatching.value = true;
  try {
    const res = await dispatchOverviewNote(projectId.value, {
      quote: ovQuote.value,
      note: ovNote.value.trim(),
    });
    ovDispatchedTask.value = { id: res.task.id, title: res.task.title };
    if (!res.started) {
      toast.warn(t('overviewDispatch.startedFailedWarn'));
    }
  } catch (err: unknown) {
    toast.error(
      t('overviewDispatch.dispatchFailed', { msg: err instanceof Error ? err.message : String(err) }),
    );
  } finally {
    ovDispatching.value = false;
  }
}

/** 关浮层 + 清全部状态. */
function closeOvPanel(): void {
  ovPanelOpen.value = false;
  ovQuote.value = '';
  ovNote.value = '';
  ovDispatching.value = false;
  ovDispatchedTask.value = null;
}

/** 查看已派发的任务. */
function gotoDispatchedTask(): void {
  if (!ovDispatchedTask.value) return;
  const id = ovDispatchedTask.value.id;
  closeOvPanel();
  void router.push(`/tasks/${id}`);
}

/** 点浮层外关闭 (mousedown 不 capture, 与 ProjectSidebar 同款). */
function onDocMousedown(e: MouseEvent): void {
  if (ovPanelOpen.value && ovPanelEl.value && !ovPanelEl.value.contains(e.target as Node)) {
    closeOvPanel();
  }
}
function onDocKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && ovPanelOpen.value) closeOvPanel();
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

/** ISO 时间 → "YYYY-MM-DD HH:mm" 本地化. 解析失败回原值. */
function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/* ------------------------------------------------------------------ */
/*  Lifecycle                                                          */
/* ------------------------------------------------------------------ */

onMounted(() => {
  loadAll();
  document.addEventListener('mousedown', onDocMousedown);
  document.addEventListener('keydown', onDocKeydown);
});

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocMousedown);
  document.removeEventListener('keydown', onDocKeydown);
});

/* keep-alive 复用时 onMounted 不重跑 —— 项目 id 变了要重新拉. */
watch(
  () => route.params.projectId,
  (newId, oldId) => {
    if (newId !== oldId) {
      editing.value = false;
      closeOvPanel();
      loadAll();
    }
  },
);
</script>

<template>
  <section class="overview-panel">
    <!-- 加载中 -->
    <div v-if="loading && !overview" class="state-block">
      <Loading size="lg" :label="t('projects.overview.loading')" />
      <p class="state-text muted">{{ t('common.loading') }}</p>
    </div>

    <!-- 错误 -->
    <ErrorView
      v-else-if="error"
      :title="t('projects.overview.loadFailedTitle')"
      :description="error"
      variant="error"
      :retrying="retrying"
      @retry="retrying = true; loadOverview()"
    />

    <!-- 内容 -->
    <div v-else class="overview-body">
      <!-- 顶部: 标题 + 快捷链接 + 操作 -->
      <header class="ov-header">
        <div class="ov-header-left">
          <h3 class="ov-title">{{ t('projects.overview.title') }}</h3>
          <span v-if="overview?.updated_at" class="ov-updated muted">
            {{ t('projects.overview.updatedAt') }} {{ formatDate(overview.updated_at) }}
          </span>
        </div>
        <div class="ov-actions">
          <Button v-if="!editing" variant="secondary" size="sm" @click="startEdit">
            ✏️ {{ t('common.edit') }}
          </Button>
        </div>
      </header>

      <!-- 常用链接: 项目内各视图入口 (不用手写, 自动可点) -->
      <nav class="ov-links" :aria-label="t('projects.overview.linksAria')">
        <button type="button" class="ov-link" @click="goto(`/${projectId}/console`)">
          🎬 {{ t('projects.overview.linkConsole') }}
        </button>
        <button type="button" class="ov-link" @click="goto(`/${projectId}/wiki`)">
          📚 Wiki
        </button>
        <button type="button" class="ov-link" @click="gotoRequirements">
          📋 {{ t('projects.overview.linkReqs') }}
        </button>
        <button type="button" class="ov-link" @click="gotoNewTask">
          ➕ {{ t('projects.overview.linkNewTask') }}
        </button>
      </nav>

      <!-- 编辑态 -->
      <div v-if="editing" class="ov-editor">
        <Textarea
          v-model="draft"
          :rows="18"
          autosize
          :placeholder="t('projects.overview.editorPlaceholder')"
        />
        <div class="ov-editor-actions">
          <Button variant="primary" :loading="saving" @click="save">
            {{ saving ? t('common.saving') : t('common.save') }}
          </Button>
          <Button variant="secondary" :disabled="saving" @click="cancelEdit">
            {{ t('common.cancel') }}
          </Button>
        </div>
        <p class="ov-hint muted">
          {{ t('projects.overview.markdownHintPrefix') }}
          <code>{{ t('projects.overview.taskRef') }}</code> {{ t('projects.overview.markdownHintMid') }} <code>.md</code> {{ t('projects.overview.markdownHintSuffix') }}
        </p>
      </div>

      <!-- 只读态 -->
      <template v-else>
        <Empty
          v-if="!hasContent"
          illustration="folder"
          :title="t('projects.overview.emptyTitle')"
          :description="t('projects.overview.emptyDesc')"
          size="md"
        />
        <div v-else ref="markdownEl" class="ov-markdown" v-html="bodyHtml" @mouseup="onMarkdownMouseup"></div>
      </template>
    </div>

    <!-- 概览备注浮层: 选区 → 输入备注 → 派发任务 (Teleport 到 body, fixed 定位) -->
    <Teleport to="body">
      <div
        v-if="ovPanelOpen"
        ref="ovPanelEl"
        class="ovp-panel"
        :style="{ left: `${ovPanelPos.x}px`, top: `${ovPanelPos.y}px` }"
      >
        <template v-if="!ovDispatchedTask">
          <div class="ovp-quote">{{ ovQuote.length > 120 ? `${ovQuote.slice(0, 120)}…` : ovQuote }}</div>
          <Textarea
            v-model="ovNote"
            :rows="3"
            :placeholder="t('overviewDispatch.notePlaceholder')"
          />
          <div class="ovp-actions">
            <Button
              variant="primary"
              size="sm"
              :loading="ovDispatching"
              :disabled="!ovNote.trim()"
              @click="submitOverviewDispatch"
            >
              {{ t('overviewDispatch.dispatchBtn') }}
            </Button>
            <Button variant="secondary" size="sm" @click="closeOvPanel">{{ t('common.cancel') }}</Button>
          </div>
        </template>
        <template v-else>
          <div class="ovp-done">{{ t('overviewDispatch.doneTitle') }}</div>
          <div class="ovp-task-title">{{ ovDispatchedTask.title }}</div>
          <div class="ovp-actions">
            <Button variant="primary" size="sm" @click="gotoDispatchedTask">{{ t('overviewDispatch.viewTask') }}</Button>
            <Button variant="secondary" size="sm" @click="closeOvPanel">{{ t('common.close') }}</Button>
          </div>
        </template>
      </div>
    </Teleport>
  </section>
</template>

<style scoped>
.overview-panel {
  display: flex;
  flex-direction: column;
}

.state-block {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 32px 16px;
}
.state-text {
  margin: 0;
  font-size: 13px;
}
.muted {
  color: var(--color-text-muted);
}

.overview-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.ov-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.ov-header-left {
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
}
.ov-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}
.ov-updated {
  font-size: 12px;
}

/* 常用链接区 */
.ov-links {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.ov-link {
  padding: 4px 12px;
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius);
  background: var(--color-bg-elevated);
  color: var(--color-text);
  font-size: 12px;
  cursor: pointer;
  transition: border-color 0.15s;
}
.ov-link:hover {
  border-color: var(--color-primary);
}
.ov-link:focus-visible {
  outline: none;
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.25);
}

/* 编辑器 */
.ov-editor {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.ov-editor-actions {
  display: flex;
  gap: 8px;
}
.ov-hint {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
}

/* markdown 正文 — 与 Wiki 页 .wiki-body-md 视觉对齐 */
.ov-markdown {
  font-size: 14px;
  line-height: 1.7;
  word-break: break-word;
}
.ov-markdown :deep(h1) { font-size: 1.5rem; font-weight: 700; margin: 20px 0 10px; }
.ov-markdown :deep(h2) { font-size: 1.25rem; font-weight: 700; margin: 18px 0 8px; }
.ov-markdown :deep(h3) { font-size: 1.08rem; font-weight: 600; margin: 14px 0 6px; }
.ov-markdown :deep(p) { margin: 10px 0; }
.ov-markdown :deep(ul) { list-style: disc; padding-left: 24px; margin: 10px 0; }
.ov-markdown :deep(ol) { list-style: decimal; padding-left: 24px; margin: 10px 0; }
.ov-markdown :deep(li) { margin: 3px 0; }
.ov-markdown :deep(code) {
  background: var(--color-bg);
  padding: 1px 6px;
  border-radius: 3px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.875em;
  color: var(--tw-pink-600);
}
.ov-markdown :deep(pre) {
  background: var(--tw-gray-800);
  color: var(--tw-gray-100);
  padding: 14px;
  border-radius: var(--radius-md);
  overflow-x: auto;
  margin: 12px 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 13px;
  line-height: 1.6;
}
.ov-markdown :deep(pre code) {
  background: transparent;
  padding: 0;
  color: inherit;
  font-size: inherit;
}
.ov-markdown :deep(blockquote) {
  border-left: 4px solid var(--color-border);
  padding-left: 14px;
  color: var(--color-text-muted);
  margin: 12px 0;
}
.ov-markdown :deep(a) { color: var(--color-primary); text-decoration: none; }
.ov-markdown :deep(a:hover) { text-decoration: underline; }
/* 链接类型装饰 —— 与 Wiki 页 .md-link-* 同款 (跨项目 ↗ / 内部 📄 / 外链 ↗) */
.ov-markdown :deep(.md-link-cross)::after { content: ' ↗'; opacity: 0.6; font-size: 0.85em; }
.ov-markdown :deep(.md-link-internal.is-md)::after { content: ' 📄'; opacity: 0.6; font-size: 0.85em; }
.ov-markdown :deep(.md-link-internal.is-attachment)::after { content: ' 📎'; opacity: 0.6; font-size: 0.85em; }
.ov-markdown :deep(.md-link-external)::after { content: ' ↗'; opacity: 0.6; font-size: 0.85em; }
.ov-markdown :deep(table) { border-collapse: collapse; margin: 12px 0; }
.ov-markdown :deep(th),
.ov-markdown :deep(td) {
  border: 1px solid var(--color-border);
  padding: 6px 12px;
}
.ov-markdown :deep(th) { background: var(--color-bg); font-weight: 600; }
.ov-markdown :deep(hr) { border: none; border-top: 1px solid var(--color-border); margin: 20px 0; }
.ov-markdown :deep(img) { max-width: 100%; border-radius: var(--radius-md); }

/* 概览备注浮层 — Teleport 到 body, fixed 定位 (z-index 与 ProjectSidebar .ctx-menu 同级) */
.ovp-panel {
  position: fixed;
  z-index: 200;
  width: 320px;
  padding: 10px;
  background: var(--color-bg-elevated);
  border: 1px solid var(--color-border);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ovp-quote {
  font-size: 12px;
  line-height: 1.5;
  color: var(--color-text-muted);
  border-left: 3px solid var(--color-border);
  padding-left: 8px;
  max-height: 72px;
  overflow: auto;
  word-break: break-word;
}
.ovp-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}
.ovp-done {
  font-size: 13px;
  font-weight: 600;
}
.ovp-task-title {
  font-size: 12px;
  color: var(--color-text-muted);
  word-break: break-all;
}
</style>
