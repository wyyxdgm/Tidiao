// LLM 套餐余量查询 — 顶栏进度圈数据层 (R260, 2026-11-14).
// 功能: 对平台可见的 llm_configs 按「同 key + 同 base_url」去重后, 逐家查套餐
//   用量 (GLM coding plan / MiniMax token plan), 输出 用量% + 窗口起止 + 快慢判定.
// 判定口径移植 damo Mac SwiftBar ai-quota.10m.sh (2026-10-19 三次拍板):
//   diff = 用量% − 时间%(窗口已过进度); ≥+10=快(烧超速, 红), ≤−10=慢, 其余=同步.
// 数据来源 (与 SwiftBar 插件同源):
//   GLM:    GET https://open.bigmodel.cn/api/monitor/usage/quota/limit
//           Authorization: <key> (无 Bearer); unit==6 = 周积分行, unit==3 = 5 小时行
//           (实证 2026-11-15: type=CREDIT_LIMIT, unit=3, number=5, number=小时数);
//           percentage=已用%, remaining=剩余积分, nextResetTime=重置时刻(ms);
//           周期起点 API 不给 → nextReset − 7d 反推 (额度重置卡挪点自动跟随).
//   MiniMax: GET https://api.minimaxi.com/v1/token_plan/remains (cn 区)
//           Authorization: Bearer <key>; 全球区换 api.minimax.io;
//           total/usage_count 恒 0 不可用 → 用量% = 100 − current_weekly_remaining_percent;
//           周起点/终点官方直接给; 5h 窗口 = start_time/end_time (实测差恰 18000000ms)
//           + current_interval_remaining_percent.
//   DeepSeek: GET https://api.deepseek.com/user/balance (Bearer; 官方文档 + npm 生态
//           pi-deepseek-balance 等佐证; 平台 key 实调 HTTP 200, 2026-11-20)
//           → { is_available, balance_infos: [{currency, total_balance, granted_balance,
//           topped_up_balance}] }. 余额型 = 预付费递减, 无周期窗口 → 快慢判定不适用,
//           圈只出 金额 + 可用性 (is_available=false = 余额不足, 红).
//
// 双指标口径 (damo 2026-11-15 拍板): 周 = 大指标, 5 小时 = 小指标, 各自和时间比快慢 —
//   可能一周是慢的但 5h 快甚至用完; 5h 余量接近 0 → 该凭证一票否决 (VETO_5H_REMAINING_PCT).
// DeepSeek 口径 (damo 2026-11-20 问「其他模型能不能从 npm 挖到」): 余额型不进聚合圈
//   (无周%可加权), popover 独立行显示 金额+可用性.
// 关注点:
//   - api_key 解密仅在内存中进行, 任何出口 (API 响应/日志/fingerprint) 都不得带 key 明文;
//     fingerprint = sha256(key|host) 前 12 位, 仅用于前端把同一条目稳定排序/悬停.
//   - 未知供应商 (base_url 不匹配两家域名) → supported=false, 圈显示灰, 不是 error.
//   - 单家查询失败不影响其他家 (allSettled 语义, 由 route 层并发).
//   - 其他供应商 (Ark/Anthropic/OpenAI 等) 后续接入 = 加一个 provider 分支 + detectProvider 域名.

import { createHash } from "node:crypto";
import { getDb } from "./db/index";
import { decrypt } from "./crypto";
import { getUserById } from "./db/users";
import { getProjectById } from "./db/projects";
import { isUserGrantedAdminLlm, type LlmConfig } from "./db/llm-configs";

export type QuotaProvider = "glm" | "minimax" | "deepseek";
export type QuotaVerdict = "fast" | "slow" | "sync";

/** 供应商请求超时 (ms). SwiftBar 插件用 15s, 平台顶栏场景收窄到 10s. */
export const QUOTA_FETCH_TIMEOUT_MS = 10_000;

/** 周窗口长度 (GLM 周积分按下单 7 天锚定). */
const WEEK_MS = 7 * 24 * 3600 * 1000;

/**
 * 5h 余量一票否决线: 剩余 ≤ 5% 视为「接近用完」, 该凭证本轮不可用.
 * 口径 (damo 2026-11-15): 「5小时余量接近0就一票否决, 往下排排到所有有余量的后面」.
 * 前端 SPA 按同一阈值独立重算 (窗口在走, 5h 桶消耗快, 快照判定会过期).
 */
export const VETO_5H_REMAINING_PCT = 5;

// ---- 供应商识别 ----

/**
 * 功能: 按 llm_config.base_url 的域名识别余量查询供应商; 不匹配返回 null.
 * 关注点: 域名后缀匹配 (endsWith), 路径不影响 — GLM anthropic 兼容端点带
 *   /api/anthropic 路径, MiniMax 带 /v1 路径, 都该命中.
 */
export function detectProvider(baseUrl: string | null | undefined): QuotaProvider | null {
  if (!baseUrl) return null;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === "bigmodel.cn" || host.endsWith(".bigmodel.cn")) return "glm";
    if (host.endsWith("minimaxi.com") || host.endsWith("minimax.io")) return "minimax";
    if (host === "deepseek.com" || host.endsWith(".deepseek.com")) return "deepseek";
    return null;
  } catch {
    return null;
  }
}

/**
 * 功能: base_url 归一化为去重键 — 只取小写 hostname, 不含路径.
 * 关注点: 同一 key 在同一供应商下不同端点路径 (如 GLM 的 /api/anthropic vs 裸域)
 *   是同一账号, 余量必然相同 → 按 host 去重而非完整 URL; MiniMax cn(.minimaxi.com)
 *   与全球(.minimax.io) host 不同, 仍是两个账号, 自然分开.
 */
function normalizeEndpoint(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return baseUrl.trim().toLowerCase();
  }
}

// ---- 查询结果形状 ----

export interface QuotaSample {
  /** 已用百分比 (0-100, 可带小数) — 周窗口. */
  used_pct: number;
  /** GLM: 剩余积分 (官方数字原样); MiniMax: null. */
  remaining: string | null;
  /** 周窗口起点 (ms); 解析不出为 null. */
  window_start_ms: number | null;
  /** 周窗口终点 = 重置时刻 (ms); 解析不出为 null. */
  window_end_ms: number | null;
  /** 5 小时窗口已用 %; 供应商没给该行/字段为 null. */
  used_pct_5h: number | null;
  window_5h_start_ms: number | null;
  window_5h_end_ms: number | null;
}

/**
 * 功能: 按窗口起止算时间进度% (0-100).
 * 关注点: start/end 缺失或 span≤0 返回 null (判定缺输入, 宁可不算不瞎判);
 *   now 早于 start 按 0, 晚于 end 按 100.
 */
export function timeProgressPct(
  startMs: number | null,
  endMs: number | null,
  nowMs: number
): number | null {
  if (startMs === null || endMs === null) return null;
  const span = endMs - startMs;
  if (span <= 0) return null;
  const elapsed = Math.min(Math.max(nowMs - startMs, 0), span);
  return (elapsed / span) * 100;
}

/**
 * 功能: 快慢判定 — diff = 用量% − 时间%; ≥+10 快, ≤−10 慢, 其余同步.
 * 关注点: 与 SwiftBar ai-quota.10m.sh 同一阈值 (damo 2026-10-19 拍板口径).
 */
export function quotaVerdict(usedPct: number, timePct: number): QuotaVerdict {
  const diff = usedPct - timePct;
  if (diff >= 10) return "fast";
  if (diff <= -10) return "slow";
  return "sync";
}

// ---- GLM (智谱 coding plan) ----

interface GlmLimitRow {
  unit: number;
  /** unit==3 (小时档) 时 = 窗口小时数 (5h 档为 5). */
  number?: number | string;
  percentage: number | string;
  remaining?: number | string;
  nextResetTime?: number | string;
}

/**
 * 功能: 解析 GLM quota/limit 响应 — unit==6 (周积分) 行 + unit==3 (小时档) 行.
 * 关注点: 5h 行缺失 (老套餐/接口变动) → 5h 字段全 null, 不影响周指标;
 *   5h 窗口起点 = nextReset − number 小时 (实证 number=5); nowMs 参数 GLM 不用,
 *   留着与 MiniMax 解析签名对齐.
 */
export function parseGlmResponse(body: unknown, nowMs: number): QuotaSample {
  const d = body as { success?: boolean; msg?: string; data?: { limits?: GlmLimitRow[] } };
  if (!d || d.success !== true) {
    throw new Error(`GLM 接口返回异常: ${d?.msg ?? "success=false"}`);
  }
  const limits = d.data?.limits ?? [];
  const row = limits.find((l) => l.unit === 6);
  if (!row) throw new Error("GLM 响应无周积分行 (unit=6)");
  const used = Number(row.percentage);
  if (!Number.isFinite(used)) throw new Error("GLM percentage 非数字");
  const resetMs = Number(row.nextResetTime);
  const windowEnd = Number.isFinite(resetMs) && resetMs > 0 ? resetMs : null;
  // 5 小时档 (unit==3): percentage=已用%, nextReset−number*1h = 窗口起点
  const row5 = limits.find((l) => l.unit === 3);
  let used5: number | null = null;
  let w5Start: number | null = null;
  let w5End: number | null = null;
  if (row5) {
    const p5 = Number(row5.percentage);
    if (Number.isFinite(p5)) {
      used5 = p5;
      const r5 = Number(row5.nextResetTime);
      if (Number.isFinite(r5) && r5 > 0) {
        const hours = Number(row5.number) > 0 ? Number(row5.number) : 5;
        w5End = r5;
        w5Start = r5 - hours * 3600 * 1000;
      }
    }
  }
  return {
    used_pct: used,
    remaining: row.remaining !== undefined ? String(row.remaining) : null,
    window_start_ms: windowEnd !== null ? windowEnd - WEEK_MS : null,
    window_end_ms: windowEnd,
    used_pct_5h: used5,
    window_5h_start_ms: w5Start,
    window_5h_end_ms: w5End,
  };
}

export async function queryGlmQuota(apiKey: string, nowMs: number): Promise<QuotaSample> {
  const res = await fetch("https://open.bigmodel.cn/api/monitor/usage/quota/limit", {
    headers: { Authorization: apiKey }, // GLM 监控接口: key 原样, 无 Bearer
    signal: AbortSignal.timeout(QUOTA_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GLM HTTP ${res.status}`);
  return parseGlmResponse(await res.json(), nowMs);
}

// ---- MiniMax (token plan) ----

interface MinimaxRemainsBody {
  base_resp?: { status_code?: number; status_msg?: string };
  model_remains?: Array<{
    current_weekly_remaining_percent?: number;
    weekly_start_time?: number;
    weekly_end_time?: number;
    /** 5 小时窗口 (实测 start/end 差恰 18000000ms). */
    start_time?: number;
    end_time?: number;
    current_interval_remaining_percent?: number;
  }>;
}

/**
 * 功能: 解析 MiniMax token_plan/remains 响应 — 周指标 + 5h (interval) 指标.
 * 关注点: total/usage_count 字段恒 0 不可用 (SwiftBar 实证) — 用量% 一律走
 *   100 − current_weekly_remaining_percent; 周起止官方直接给, 不反推;
 *   interval (5h) 字段缺失 → 5h 字段全 null, 不影响周指标.
 */
export function parseMinimaxResponse(body: unknown): QuotaSample {
  const d = body as MinimaxRemainsBody;
  const b = d?.base_resp;
  if (!b || b.status_code !== 0) {
    throw new Error(`MiniMax 接口返回异常: ${b?.status_msg ?? b?.status_code ?? "未知"}`);
  }
  const m = (d.model_remains ?? [])[0];
  if (!m || typeof m.current_weekly_remaining_percent !== "number") {
    throw new Error("MiniMax 响应缺 current_weekly_remaining_percent");
  }
  return {
    used_pct: 100 - m.current_weekly_remaining_percent,
    remaining: null,
    window_start_ms: typeof m.weekly_start_time === "number" ? m.weekly_start_time : null,
    window_end_ms: typeof m.weekly_end_time === "number" ? m.weekly_end_time : null,
    used_pct_5h:
      typeof m.current_interval_remaining_percent === "number"
        ? 100 - m.current_interval_remaining_percent
        : null,
    window_5h_start_ms: typeof m.start_time === "number" ? m.start_time : null,
    window_5h_end_ms: typeof m.end_time === "number" ? m.end_time : null,
  };
}

export async function queryMinimaxQuota(apiKey: string, baseUrl: string, nowMs: number): Promise<QuotaSample> {
  // cn 区 = api.minimaxi.com; 全球区 (base_url 落 minimax.io) = api.minimax.io
  const global = /minimax\.io/i.test(baseUrl);
  const endpoint = global
    ? "https://api.minimax.io/v1/token_plan/remains"
    : "https://api.minimaxi.com/v1/token_plan/remains";
  const res = await fetch(endpoint, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(QUOTA_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`MiniMax HTTP ${res.status}`);
  return parseMinimaxResponse(await res.json());
}

// ---- DeepSeek (预付费余额, 无周期窗口) ----

interface DeepseekBalanceBody {
  is_available?: boolean;
  balance_infos?: Array<{
    currency?: string;
    total_balance?: string;
    granted_balance?: string;
    topped_up_balance?: string;
  }>;
}

/** DeepSeek 余额型查询结果 (与周期型 QuotaSample 不同维度). */
export interface BalanceSample {
  /** 账户总额 (字符串原样, 如 "-0.00" / "110.00"; 官方允许负值 = 欠费). */
  amount: string;
  currency: string;
  /** 官方 is_available: false = 余额不足/停服, true = 可用. */
  available: boolean;
}

/**
 * 功能: 解析 DeepSeek /user/balance 响应 — 取 balance_infos 首条 (个人账户单币种).
 * 关注点: total_balance 是字符串且可为 "-0.00" (欠费清零展示), 原样透传不转数字,
 *   转数字会把 -0.00 抹平丢掉「刚好用完」信号; balance_infos 空/缺 is_available 抛错.
 */
export function parseDeepseekResponse(body: unknown): BalanceSample {
  const d = body as DeepseekBalanceBody;
  if (!d || typeof d.is_available !== "boolean") {
    throw new Error("DeepSeek 响应缺 is_available");
  }
  const info = (d.balance_infos ?? [])[0];
  if (!info || typeof info.total_balance !== "string") {
    throw new Error("DeepSeek 响应缺 balance_infos[0].total_balance");
  }
  return {
    amount: info.total_balance,
    currency: typeof info.currency === "string" ? info.currency : "CNY",
    available: d.is_available,
  };
}

export async function queryDeepseekQuota(apiKey: string): Promise<BalanceSample> {
  const res = await fetch("https://api.deepseek.com/user/balance", {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(QUOTA_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`DeepSeek HTTP ${res.status}`);
  return parseDeepseekResponse(await res.json());
}

/**
 * 功能: 统一入口 — 按 provider 分发「周期型」查询 (glm/minimax).
 * 关注点: deepseek 是余额型不走这里 (fetchQuotaEntry 有独立分支), 误传进来直接 throw
 *   — 余额型没有 used_pct, 假装成周期型会把聚合圈算错.
 */
export async function queryQuotaFor(
  provider: QuotaProvider,
  apiKey: string,
  baseUrl: string,
  nowMs: number
): Promise<QuotaSample> {
  if (provider === "glm") return queryGlmQuota(apiKey, nowMs);
  if (provider === "deepseek") {
    throw new Error("deepseek 是余额型, 请走 queryDeepseekQuota (无周期窗口)");
  }
  return queryMinimaxQuota(apiKey, baseUrl, nowMs);
}

// ---- 可见配置收集 + 凭证去重 ----

export interface QuotaTarget {
  /** sha256(key|endpoint) 前 12 hex — 同凭证唯一, 稳定排序用. */
  id: string;
  provider: QuotaProvider | null;
  /** 展示名 = 同凭证中排序最前的配置名. */
  name: string;
  /** 同凭证配置总数 (多份同名场景给前端提示 ×N). */
  aliases: number;
  /** 「我的」/「平台」/ email 前缀 / 项目名. */
  owner_label: string;
  /** 是否调用者自己的配置 (排前). */
  is_self: boolean;
  /** 凭证信息 (内部传递, 不出 API). */
  _api_key: string;
  _base_url: string;
}

/**
 * 功能: 收集调用者可见、且配了 key 的 llm_configs, 按「key + endpoint」去重.
 * 权限口径 (damo 2026-11-14 拍板):
 *   - 普通用户: 只看自己名下配置 + admin 授权给他的平台配置 (他在用这个 key, 余量与他相关);
 *   - 管理员: 额外看到平台全部用户/项目的配置 (「管理员可以看到平台的普通用户,
 *     主要看到自己配的」→ 排序上自己的永远在前).
 * 关注点: 无 key 行跳过 (查不了); 解密失败行跳过不抛 (一家坏 key 不拖垮整排圈);
 *   owner_label 查 users.email 前缀 / projects.name, 查不到回退 id 前 8 位.
 */
export function collectQuotaTargets(userId: string, role: string): QuotaTarget[] {
  const db = getDb();
  const isAdmin = role === "admin";
  const granted = isUserGrantedAdminLlm(userId, role);

  const rows = isAdmin
    ? (db.prepare(`SELECT * FROM llm_configs ORDER BY is_default DESC, name ASC`).all() as LlmConfig[])
    : (db
        .prepare(
          `SELECT * FROM llm_configs
           WHERE (owner_type = 'user' AND owner_id = ?)
              OR (owner_type = 'admin' AND ? = 1)
           ORDER BY is_default DESC, name ASC`
        )
        .all(userId, granted ? 1 : 0) as LlmConfig[]);

  // 先解密 + 打 label, 无 key/解密失败的行在这里就出局
  interface Prepared extends QuotaTarget {
    sortKey: number;
  }
  const prepared: Prepared[] = [];
  for (const cfg of rows) {
    if (!cfg.api_key_encrypted || !cfg.api_key_iv || !cfg.api_key_tag || !cfg.base_url) continue;
    let apiKey: string;
    try {
      apiKey = decrypt(cfg.api_key_encrypted, cfg.api_key_iv, cfg.api_key_tag);
    } catch {
      continue; // 解密失败: 跳过, 不拖垮其他家
    }
    const isSelf = cfg.owner_type === "user" && cfg.owner_id === userId;
    const isAdminRow = cfg.owner_type === "admin";
    let ownerLabel: string;
    if (isSelf) ownerLabel = "我的";
    else if (isAdminRow) ownerLabel = "平台";
    else if (cfg.owner_type === "user") {
      const u = getUserById(cfg.owner_id);
      ownerLabel = u ? u.email.split("@")[0] : cfg.owner_id.slice(0, 8);
    } else {
      const p = getProjectById(cfg.owner_id);
      ownerLabel = p ? p.name : cfg.owner_id.slice(0, 8);
    }
    // 排序权重: 自己 0 < 平台 1 < 其他用户/项目 2 (admin 视角「主要看到自己配的」)
    const sortKey = isSelf ? 0 : isAdminRow ? 1 : 2;
    const endpoint = normalizeEndpoint(cfg.base_url);
    prepared.push({
      id: createHash("sha256").update(`${apiKey}|${endpoint}`).digest("hex").slice(0, 12),
      provider: detectProvider(cfg.base_url),
      name: cfg.name,
      aliases: 1,
      owner_label: ownerLabel,
      is_self: isSelf,
      _api_key: apiKey,
      _base_url: cfg.base_url,
      sortKey,
    });
  }

  // 同凭证 (key + endpoint) 去重: 排序最前者做展示名, 其余折进 aliases
  prepared.sort((a, b) => a.sortKey - b.sortKey || a.name.localeCompare(b.name));
  const byCredential = new Map<string, Prepared>();
  for (const p of prepared) {
    const prev = byCredential.get(p.id);
    if (!prev) {
      byCredential.set(p.id, p);
    } else {
      prev.aliases += 1;
      // 同权重下让 default/名字序自然, 不再改展示名
    }
  }
  return [...byCredential.values()].map(({ sortKey: _sk, ...t }) => t);
}

// ---- 对外出口 ----

/** API 响应里单个余量条目 (绝不含 key / 内部凭证字段). */
export interface PublicQuotaEntry {
  id: string;
  provider: QuotaProvider | null;
  name: string;
  aliases: number;
  owner_label: string;
  is_self: boolean;
  /** false = 供应商不支持余量查询 (灰圈, 非 error). */
  supported: boolean;
  used_pct: number | null;
  remaining: string | null;
  window_start_ms: number | null;
  window_end_ms: number | null;
  /** 查询时刻快照判定; 前端可按窗口实时重算. */
  verdict: QuotaVerdict | null;
  /** 5 小时窗口 (小指标); 供应商没给为 null. */
  used_pct_5h: number | null;
  window_5h_start_ms: number | null;
  window_5h_end_ms: number | null;
  verdict_5h: QuotaVerdict | null;
  /** 余额型供应商 (DeepSeek): 账户总额字符串原样 (可 "-0.00") + 币种 + 可用性.
   *  null = 非余额型 (周期型供应商). 余额型 used_pct/窗口/verdict 全 null. */
  balance_amount: string | null;
  balance_currency: string | null;
  balance_available: boolean | null;
  error: string | null;
}

/**
 * 功能: 查询单个凭证余量并组装成对外条目; provider 未知 = supported=false 直接返回.
 * 关注点: 查询失败 (网络/接口错) 不抛 — 落到 error 字段, 一家坏不拖垮整排圈;
 *   返回值绝不含 _api_key/_base_url (key 明文不出 lib 层).
 */
export async function fetchQuotaEntry(target: QuotaTarget, nowMs: number): Promise<PublicQuotaEntry> {
  const base: PublicQuotaEntry = {
    id: target.id,
    provider: target.provider,
    name: target.name,
    aliases: target.aliases,
    owner_label: target.owner_label,
    is_self: target.is_self,
    supported: target.provider !== null,
    used_pct: null,
    remaining: null,
    window_start_ms: null,
    window_end_ms: null,
    verdict: null,
    used_pct_5h: null,
    window_5h_start_ms: null,
    window_5h_end_ms: null,
    verdict_5h: null,
    balance_amount: null,
    balance_currency: null,
    balance_available: null,
    error: null,
  };
  if (!target.provider) return base;
  // 余额型 (DeepSeek): 独立分支 — 不走周期判定, 填余额三字段; 失败落 error 不 fallback
  if (target.provider === "deepseek") {
    try {
      const b = await queryDeepseekQuota(target._api_key);
      return {
        ...base,
        balance_amount: b.amount,
        balance_currency: b.currency,
        balance_available: b.available,
      };
    } catch (err) {
      return { ...base, error: (err as Error).message.slice(0, 120) };
    }
  }
  try {
    const sample = await queryQuotaFor(target.provider, target._api_key, target._base_url, nowMs);
    const timePct = timeProgressPct(sample.window_start_ms, sample.window_end_ms, nowMs);
    const timePct5 = timeProgressPct(sample.window_5h_start_ms, sample.window_5h_end_ms, nowMs);
    return {
      ...base,
      used_pct: sample.used_pct,
      remaining: sample.remaining,
      window_start_ms: sample.window_start_ms,
      window_end_ms: sample.window_end_ms,
      verdict: timePct !== null ? quotaVerdict(sample.used_pct, timePct) : null,
      used_pct_5h: sample.used_pct_5h,
      window_5h_start_ms: sample.window_5h_start_ms,
      window_5h_end_ms: sample.window_5h_end_ms,
      verdict_5h:
        sample.used_pct_5h !== null && timePct5 !== null
          ? quotaVerdict(sample.used_pct_5h, timePct5)
          : null,
    };
  } catch (err) {
    return { ...base, error: (err as Error).message.slice(0, 120) };
  }
}
