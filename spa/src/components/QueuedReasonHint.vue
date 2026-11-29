<!-- 功能: 排队/暂停原因提示 (v531 + v536) — 任务 status=queued 且调度器写了排队
     原因, 或 status=paused 且带了暂停原因 (v536 空闲超时自动暂停) 时, 在状态徽章
     旁显示一行橙色小字, hover 显示全文. 两类原因都是后端写字段、离队/恢复时自动
     清 → 组件随字段消失.
     关注点: 纯展示组件, 不拉数据; reason 长 (如"同项目已有 1 个任务在运行…"),
     CSS ellipsis 截断防挤爆卡片 chip 行, 全文走 title. idle_timeout 是后端机器
     标记, 渲染层映射成人话 (i18n), 其他未知值原样透传 (后端加新原因不用改前端). -->
<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';

const props = defineProps<{
  status: string;
  /** v531: 排队原因 (status === 'queued' 时渲染). */
  reason: string | null | undefined;
  /** v536: 暂停原因 (status === 'paused' 时渲染). */
  pausedReason?: string | null;
}>();

const { t } = useI18n();

const shown = computed<string | null>(() => {
  if (props.status === 'queued') return props.reason || null;
  if (props.status === 'paused') {
    if (!props.pausedReason) return null;
    return props.pausedReason === 'idle_timeout'
      ? t('tasks.kanban.pausedReason.idleTimeout')
      : props.pausedReason;
  }
  return null;
});

const icon = computed(() => (props.status === 'paused' ? '⏸' : '⏳'));
</script>

<template>
  <span
    v-if="shown"
    class="queued-reason-hint"
    :title="shown"
  >{{ icon }} {{ shown }}</span>
</template>

<style>
.queued-reason-hint {
  display: inline-block;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: middle;
  font-size: 11px;
  line-height: 16px;
  color: #b45309;
  background: #fef3c7;
  border-radius: 4px;
  padding: 0 6px;
}
</style>
