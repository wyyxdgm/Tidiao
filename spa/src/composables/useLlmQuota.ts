// 顶栏 LLM 余量圈数据单例 (R260) — 仿 useTaskResources 的 refCount 轮询模式.
// 功能: 多组件共享一份余量数据; 第一个 acquire 起 10min 轮询, 全部 release 停.
// 关注点: 余量 API 供应商侧有真实消耗 (后端另有 60s 缓存挡重), 10min 对齐
//   damo Mac SwiftBar ai-quota.10m.sh 的刷新节奏; 手动刷新走 refreshLlmQuota().
import { ref } from 'vue';
import { i18n } from '@/i18n';
import { fetchLlmQuota, type LlmQuotaEntry } from '@/api/llm-quota';

/** 常驻轮询间隔 (10min, 对齐 SwiftBar 10m 插件). */
export const LLM_QUOTA_POLL_MS = 600_000;

export const llmQuotas = ref<LlmQuotaEntry[]>([]);
/** 最近一次成功拉取时刻 (ms); 0 = 还没拉过. */
export const llmQuotaUpdatedAt = ref(0);
/** 拉取失败信息 (展示用); null = 正常. */
export const llmQuotaError = ref<string | null>(null);

let refCount = 0;
let timer: ReturnType<typeof setInterval> | null = null;
let inFlight = false;

async function sample(): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  try {
    const { quotas } = await fetchLlmQuota();
    llmQuotas.value = quotas;
    llmQuotaUpdatedAt.value = Date.now();
    llmQuotaError.value = null;
  } catch (err) {
    // i18n: 非 setup 模块走 i18n.global (W4.5b 同款, 见 api/http.ts); 后端
    //   error message 原样透传不翻, 这里只兜「无 message」的空串.
    llmQuotaError.value = (err as Error).message || i18n.global.t('llmQuota.fetchFailed');
  } finally {
    inFlight = false;
  }
}

/** 手动刷新 (popover 刷新按钮); 不受 refCount 限制 (点了就要拉). */
export async function refreshLlmQuota(): Promise<void> {
  await sample();
}

export function acquireLlmQuotaPolling(): void {
  refCount++;
  if (refCount === 1) {
    void sample();
    timer = setInterval(() => void sample(), LLM_QUOTA_POLL_MS);
  }
}

export function releaseLlmQuotaPolling(): void {
  refCount = Math.max(0, refCount - 1);
  if (refCount === 0 && timer) {
    clearInterval(timer);
    timer = null;
  }
}

/** 测试兜底: 清单例状态. */
export function __resetLlmQuota(): void {
  refCount = 0;
  if (timer) clearInterval(timer);
  timer = null;
  inFlight = false;
  llmQuotas.value = [];
  llmQuotaUpdatedAt.value = 0;
  llmQuotaError.value = null;
}
