// 功能: 聊天框「模型」下拉的数据源 — 列出当前 user 可用的 LLM 配置 (每份配置 =
//   一组 端点 base_url + api key + 模型名), 选中后绑 task.llm_config_id, 端点跟着
//   一起切. 取代聊天场景旧 useAvailableModels (三源并集「模型名」— builtin 占位名
//   在当前端点不存在, 只换名字不换端点, 选了必报「没有这个模型」, 2026-11-19 实证).
//
// 选项:
//   1. value='' = 「默认（按解析链）」→ patch 时同时清 task.llm_config_id + task.model
//   2. 每份可用配置 → value = config id, label = 「名称 (模型) [平台]」
//      (name 与 model 相同时只显示一次; admin_grant 标 [平台])
//
// 关注点:
//   - 与 useAvailableModels 共用同一 API /api/user/llm-config/available.
//     配置编辑场景 (Settings/Templates/RolesPanel 填 model 字段的 datalist 建议)
//     仍走 useAvailableModels 模型名列表 — 那里选「名字」是正确语义, 别误改.
//   - SSR-safe + 失败降级: fetch 失败只剩「默认」选项, 不阻塞 UI.
//   - 不暴露 api_key/has_api_key (接口不含, 安全).
//   - i18n: 非 setup 模块走 i18n.global (W4.5b 同款, 见 lib/console/digest-model.ts);
//     locale key 在 spa/src/i18n/locales/<lang>/chatSession.json (chatSession 域).
import { ref, computed, onMounted, type Ref, type ComputedRef } from 'vue';
import { i18n } from '@/i18n';

export interface LlmConfigOption {
  /** config id；'' = 默认（按解析链） */
  value: string;
  label: string;
}

interface AvailableConfigRaw {
  id?: string;
  source?: string;
  name?: string;
  model?: string | null;
  is_default?: boolean;
}

/** 纯函数: 把可用配置列表聚合成下拉选项 (首项恒为「默认」). 单独导出便于测试. */
export function aggregateLlmConfigOptions(
  configs: AvailableConfigRaw[],
): LlmConfigOption[] {
  const out: LlmConfigOption[] = [
    { value: '', label: i18n.global.t('chatSession.llmConfigDefaultLabel') },
  ];
  for (const c of configs) {
    if (!c.id) continue;
    const name = (c.name || '').trim() || c.id.slice(0, 8);
    const model = (c.model || '').trim();
    const src = c.source === 'admin_grant' ? ` ${i18n.global.t('chatSession.llmConfigPlatformTag')}` : '';
    const label =
      model && model !== name ? `${name} (${model})${src}` : `${name}${src}`;
    out.push({ value: c.id, label });
  }
  return out;
}

export interface UseLlmConfigOptionsResult {
  options: ComputedRef<LlmConfigOption[]>;
  loading: Ref<boolean>;
  error: Ref<string | null>;
}

export function useLlmConfigOptions(): UseLlmConfigOptionsResult {
  const configs = ref<AvailableConfigRaw[]>([]);
  const loading = ref<boolean>(true);
  const error = ref<string | null>(null);

  onMounted(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/user/llm-config/available', {
          credentials: 'include',
        });
        const data = res.ok ? await res.json().catch(() => null) : null;
        if (cancelled) return;
        configs.value = data?.configs ?? [];
        if (res.status === 401) error.value = 'unauthorized';
      } catch (e) {
        if (cancelled) return;
        error.value = (e as Error).message || 'fetch failed';
      } finally {
        if (!cancelled) loading.value = false;
      }
    })();
    return () => { cancelled = true; };
  });

  const options = computed<LlmConfigOption[]>(() =>
    aggregateLlmConfigOptions(configs.value),
  );

  return { options, loading, error };
}
