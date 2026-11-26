// 顶栏 LLM 套餐余量圈 API 封装 — 对应 master src/app/api/user/llm-quota/route.ts.
// 后端已按「调用者可见 (自己 + admin 授权; admin 含平台全部) + key+host 去重」出数据.

import { get } from './http';

export interface LlmQuotaEntry {
  /** 凭证指纹 (sha256 前 12 hex) — 同 key+host 一条, 稳定排序用. */
  id: string;
  /** 'glm' | 'minimax' | null (null = 该供应商暂不支持余量查询). */
  provider: 'glm' | 'minimax' | null;
  /** 展示名 = 同凭证中排序最前的配置名. */
  name: string;
  /** 同凭证配置总数 (>1 = 多份配置共享同一账号余量). */
  aliases: number;
  /** 「我的」/「平台」/ 用户 email 前缀 / 项目名. */
  owner_label: string;
  is_self: boolean;
  /** false = 供应商不支持余量查询 (灰圈, 不是错误). */
  supported: boolean;
  used_pct: number | null;
  /** GLM 剩余积分; MiniMax 为 null. */
  remaining: string | null;
  /** 周窗口起止 (ms) — 前端实时算时间% + 快慢判定用. */
  window_start_ms: number | null;
  window_end_ms: number | null;
  /** 查询时刻快照判定; 前端按窗口实时重算展示. */
  verdict: 'fast' | 'slow' | 'sync' | null;
  /** 5 小时窗口 (小指标); 供应商没给为 null. */
  used_pct_5h: number | null;
  window_5h_start_ms: number | null;
  window_5h_end_ms: number | null;
  verdict_5h: 'fast' | 'slow' | 'sync' | null;
  /** 余额型供应商 (DeepSeek): 账户总额字符串原样 (可 "-0.00") + 币种 + 可用性.
   *  null = 非余额型. 余额型无周期窗口, used_pct/verdict 全 null. */
  balance_amount: string | null;
  balance_currency: string | null;
  balance_available: boolean | null;
  error: string | null;
}

export function fetchLlmQuota() {
  return get<{ quotas: LlmQuotaEntry[]; cached?: boolean }>('/api/user/llm-quota');
}
