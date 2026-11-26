// llm-quota 单元测试 — provider 识别 / 两家响应解析 / 时间进度 / 快慢判定 /
// 可见配置收集与凭证去重 (权限口径).
// 关注点: 用 ORCHESTRATOR_DB_PATH 指向临时库, 与生产库隔开; 解析函数不触网,
//   网络层 (queryGlmQuota/queryMinimaxQuota) 不在本文件覆盖.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { v4 as uuidv4 } from "uuid";
import { getDb, closeDb } from "./db/index";
import { createLlmConfig } from "./db/llm-configs";
import {
  detectProvider,
  parseGlmResponse,
  parseMinimaxResponse,
  parseDeepseekResponse,
  timeProgressPct,
  quotaVerdict,
  collectQuotaTargets,
  fetchQuotaEntry,
  VETO_5H_REMAINING_PCT,
} from "./llm-quota";

const NOW = 1_800_000_000_000; // 固定「当前时刻」
const WEEK = 7 * 24 * 3600 * 1000;

// ---- 纯函数: 供应商识别 ----

describe("detectProvider", () => {
  it("识别 GLM 域名 (含 anthropic 兼容端点路径)", () => {
    expect(detectProvider("https://open.bigmodel.cn/api/anthropic")).toBe("glm");
    expect(detectProvider("https://open.bigmodel.cn")).toBe("glm");
  });
  it("识别 MiniMax cn 与全球区域名", () => {
    expect(detectProvider("https://api.minimaxi.com/v1")).toBe("minimax");
    expect(detectProvider("https://api.minimax.io/v1")).toBe("minimax");
  });
  it("识别 DeepSeek 域名 (含 anthropic 兼容端点路径)", () => {
    expect(detectProvider("https://api.deepseek.com/anthropic")).toBe("deepseek");
    expect(detectProvider("https://api.deepseek.com")).toBe("deepseek");
  });
  it("未知供应商 / 无 base_url / 非法 URL 返回 null", () => {
    expect(detectProvider("https://api.anthropic.com")).toBeNull();
    expect(detectProvider(null)).toBeNull();
    expect(detectProvider(undefined)).toBeNull();
    expect(detectProvider("not-a-url")).toBeNull();
  });
});

// ---- 纯函数: GLM 响应解析 ----

describe("parseGlmResponse", () => {
  it("取 unit=6 周积分行, 窗口起点 = nextReset − 7d 反推", () => {
    const reset = NOW + 3 * 24 * 3600 * 1000;
    const body = {
      success: true,
      data: {
        limits: [
          { unit: 4, percentage: 50, remaining: 999, nextResetTime: NOW }, // 干扰行
          { unit: 6, percentage: 12.5, remaining: 8750, nextResetTime: reset },
        ],
      },
    };
    const s = parseGlmResponse(body, NOW);
    expect(s.used_pct).toBe(12.5);
    expect(s.remaining).toBe("8750");
    expect(s.window_end_ms).toBe(reset);
    expect(s.window_start_ms).toBe(reset - WEEK);
  });
  it("unit=3 小时档行 → 5h 指标, 窗口起点 = nextReset − number 小时", () => {
    const reset5 = NOW + 4 * 3600 * 1000;
    const body = {
      success: true,
      data: {
        limits: [
          { unit: 3, number: 5, percentage: 2, remaining: 11684, nextResetTime: reset5 },
          { unit: 6, percentage: 41, remaining: 34987, nextResetTime: NOW + 3 * 24 * 3600 * 1000 },
        ],
      },
    };
    const s = parseGlmResponse(body, NOW);
    expect(s.used_pct_5h).toBe(2);
    expect(s.window_5h_end_ms).toBe(reset5);
    expect(s.window_5h_start_ms).toBe(reset5 - 5 * 3600 * 1000);
  });
  it("无 unit=3 行 → 5h 字段全 null, 周指标不受影响", () => {
    const body = {
      success: true,
      data: { limits: [{ unit: 6, percentage: 10, remaining: 9000, nextResetTime: NOW + WEEK }] },
    };
    const s = parseGlmResponse(body, NOW);
    expect(s.used_pct).toBe(10);
    expect(s.used_pct_5h).toBeNull();
    expect(s.window_5h_start_ms).toBeNull();
    expect(s.window_5h_end_ms).toBeNull();
  });
  it("unit=3 行 percentage 非数字 → 5h 静默置 null (不拖垮周指标)", () => {
    const body = {
      success: true,
      data: {
        limits: [
          { unit: 3, number: 5, percentage: "x", nextResetTime: NOW + 3600 * 1000 },
          { unit: 6, percentage: 10, nextResetTime: NOW + WEEK },
        ],
      },
    };
    const s = parseGlmResponse(body, NOW);
    expect(s.used_pct_5h).toBeNull();
    expect(s.used_pct).toBe(10);
  });
  it("success=false 抛错", () => {
    expect(() => parseGlmResponse({ success: false, msg: "bad key" }, NOW)).toThrow(/bad key/);
  });
  it("无 unit=6 行抛错", () => {
    expect(() => parseGlmResponse({ success: true, data: { limits: [{ unit: 4, percentage: 1 }] } }, NOW)).toThrow(/unit=6/);
  });
  it("percentage 非数字抛错", () => {
    expect(() =>
      parseGlmResponse({ success: true, data: { limits: [{ unit: 6, percentage: "abc" }] } }, NOW)
    ).toThrow(/percentage/);
  });
});

// ---- 纯函数: MiniMax 响应解析 ----

describe("parseMinimaxResponse", () => {
  it("用量 = 100 − current_weekly_remaining_percent, 官方窗口起止直读", () => {
    const body = {
      base_resp: { status_code: 0, status_msg: "success" },
      model_remains: [
        {
          current_weekly_remaining_percent: 63,
          weekly_start_time: NOW - 2 * 24 * 3600 * 1000,
          weekly_end_time: NOW + 5 * 24 * 3600 * 1000,
        },
      ],
    };
    const s = parseMinimaxResponse(body);
    expect(s.used_pct).toBe(37);
    expect(s.remaining).toBeNull();
    expect(s.window_start_ms).toBe(NOW - 2 * 24 * 3600 * 1000);
    expect(s.window_end_ms).toBe(NOW + 5 * 24 * 3600 * 1000);
  });
  it("interval 字段 → 5h 指标: 用量 = 100 − current_interval_remaining_percent", () => {
    const body = {
      base_resp: { status_code: 0, status_msg: "success" },
      model_remains: [
        {
          current_weekly_remaining_percent: 35,
          weekly_start_time: NOW - 2 * 24 * 3600 * 1000,
          weekly_end_time: NOW + 5 * 24 * 3600 * 1000,
          start_time: NOW - 300_000,
          end_time: NOW + 4 * 3600 * 1000 + 300_000,
          current_interval_remaining_percent: 97,
        },
      ],
    };
    const s = parseMinimaxResponse(body);
    expect(s.used_pct_5h).toBe(3);
    expect(s.window_5h_start_ms).toBe(NOW - 300_000);
    expect(s.window_5h_end_ms).toBe(NOW + 4 * 3600 * 1000 + 300_000);
  });
  it("interval 字段缺失 → 5h 字段全 null, 周指标不受影响", () => {
    const body = {
      base_resp: { status_code: 0, status_msg: "success" },
      model_remains: [{ current_weekly_remaining_percent: 35 }],
    };
    const s = parseMinimaxResponse(body);
    expect(s.used_pct).toBe(65);
    expect(s.used_pct_5h).toBeNull();
    expect(s.window_5h_start_ms).toBeNull();
    expect(s.window_5h_end_ms).toBeNull();
  });
  it("status_code≠0 抛错", () => {
    expect(() =>
      parseMinimaxResponse({ base_resp: { status_code: 1001, status_msg: "invalid" } })
    ).toThrow(/invalid/);
  });
  it("缺 model_remains 抛错", () => {
    expect(() => parseMinimaxResponse({ base_resp: { status_code: 0 } })).toThrow(/current_weekly_remaining_percent/);
  });
});

// ---- 纯函数: DeepSeek 余额解析 ----

describe("parseDeepseekResponse", () => {
  it("取 balance_infos[0], 金额字符串原样 (保留 -0.00), is_available 直读", () => {
    const s = parseDeepseekResponse({
      is_available: false,
      balance_infos: [{ currency: "CNY", total_balance: "-0.00", granted_balance: "0.00", topped_up_balance: "-0.00" }],
    });
    expect(s.amount).toBe("-0.00");
    expect(s.currency).toBe("CNY");
    expect(s.available).toBe(false);
  });
  it("可用账户: 正余额 + available=true", () => {
    const s = parseDeepseekResponse({
      is_available: true,
      balance_infos: [{ currency: "CNY", total_balance: "110.00" }],
    });
    expect(s.amount).toBe("110.00");
    expect(s.available).toBe(true);
  });
  it("缺 is_available 抛错", () => {
    expect(() => parseDeepseekResponse({ balance_infos: [{ total_balance: "1.00" }] })).toThrow(/is_available/);
  });
  it("balance_infos 空抛错", () => {
    expect(() => parseDeepseekResponse({ is_available: true })).toThrow(/total_balance/);
  });
  it("currency 缺失回退 CNY", () => {
    const s = parseDeepseekResponse({ is_available: true, balance_infos: [{ total_balance: "5.00" }] });
    expect(s.currency).toBe("CNY");
  });
});

// ---- 纯函数: 时间进度 / 快慢判定 ----

describe("timeProgressPct", () => {
  it("窗口中点 ≈ 50%", () => {
    expect(timeProgressPct(NOW - WEEK / 2, NOW + WEEK / 2, NOW)).toBeCloseTo(50, 5);
  });
  it("早于起点钳 0, 晚于终点钳 100", () => {
    expect(timeProgressPct(NOW, NOW + WEEK, NOW - 1000)).toBe(0);
    expect(timeProgressPct(NOW - WEEK, NOW, NOW + 1000)).toBe(100);
  });
  it("起止缺失 / span≤0 返回 null (不算不瞎判)", () => {
    expect(timeProgressPct(null, NOW + WEEK, NOW)).toBeNull();
    expect(timeProgressPct(NOW - WEEK, null, NOW)).toBeNull();
    expect(timeProgressPct(NOW, NOW, NOW)).toBeNull(); // span=0
  });
});

describe("quotaVerdict", () => {
  it("diff≥+10 → fast (烧超速)", () => {
    expect(quotaVerdict(50, 40)).toBe("fast");
    expect(quotaVerdict(50, 39.9)).toBe("fast");
  });
  it("diff≤−10 → slow", () => {
    expect(quotaVerdict(30, 40)).toBe("slow");
    expect(quotaVerdict(29.9, 40)).toBe("slow"); // −10.1
  });
  it("中间带 → sync", () => {
    expect(quotaVerdict(45, 40)).toBe("sync");
    expect(quotaVerdict(50, 50)).toBe("sync");
  });
});

// ---- collectQuotaTargets: 权限 + 去重 (临时库) ----

describe("collectQuotaTargets", () => {
  let tmpDir: string;
  let userId: string;
  let otherId: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-llm-quota-"));
    process.env.ORCHESTRATOR_DB_PATH = path.join(tmpDir, "test.db");
    process.env.ENCRYPTION_KEY = "0".repeat(64);
    closeDb();
    getDb();
    userId = uuidv4();
    otherId = uuidv4();
    const insert = getDb().prepare(
      `INSERT INTO users (id, email, password_hash, role) VALUES (?, ?, ?, ?)`
    );
    insert.run(userId, "me@example.com", "x", "user");
    insert.run(otherId, "other@example.com", "x", "user");
  });
  afterEach(() => {
    closeDb();
    delete process.env.ORCHESTRATOR_DB_PATH;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("普通用户只看自己的配置, admin 配置需授权才可见", () => {
    createLlmConfig("user", userId, {
      name: "glm-我", api_key: "sk-glm-1", base_url: "https://open.bigmodel.cn/api/anthropic",
    });
    createLlmConfig("admin", "system", {
      name: "平台mmx", api_key: "sk-mm-1", base_url: "https://api.minimaxi.com/v1",
    });
    const noGrant = collectQuotaTargets(userId, "user");
    expect(noGrant.map((t) => t.name)).toEqual(["glm-我"]);
    // 授权后可见平台配置
    getDb().prepare(`INSERT INTO admin_llm_grants (id, user_id, enabled) VALUES (?, ?, 1)`).run(uuidv4(), userId);
    const granted = collectQuotaTargets(userId, "user");
    expect(granted.map((t) => t.owner_label)).toEqual(["我的", "平台"]);
  });

  it("admin 看全部 (自己优先排前), 其他用户带 email 前缀 label", () => {
    createLlmConfig("user", userId, { name: "mine", api_key: "k-self", base_url: "https://open.bigmodel.cn" });
    createLlmConfig("user", otherId, { name: "theirs", api_key: "k-other", base_url: "https://api.minimaxi.com" });
    const targets = collectQuotaTargets(userId, "admin");
    expect(targets).toHaveLength(2);
    expect(targets[0].is_self).toBe(true);
    expect(targets[0].owner_label).toBe("我的");
    expect(targets[1].owner_label).toBe("other");
    expect(targets[1].is_self).toBe(false);
  });

  it("同 key + 同 host 去重为一条 (aliases 计数), 不同 key / 不同 host 不合并", () => {
    createLlmConfig("user", userId, { name: "glm-a", api_key: "same-key", base_url: "https://open.bigmodel.cn/api/anthropic" });
    createLlmConfig("user", userId, { name: "glm-b", api_key: "same-key", base_url: "https://open.bigmodel.cn" });
    createLlmConfig("user", userId, { name: "glm-c", api_key: "other-key", base_url: "https://open.bigmodel.cn" });
    createLlmConfig("user", userId, { name: "mm-io", api_key: "same-key", base_url: "https://api.minimax.io/v1" });
    const targets = collectQuotaTargets(userId, "user");
    // glm-a + glm-b 同 key 同 host (路径不同) → 合并; glm-c 换 key; mm-io 换 host
    expect(targets).toHaveLength(3);
    const merged = targets.find((t) => t.name === "glm-a")!;
    expect(merged.aliases).toBe(2);
    expect(merged.provider).toBe("glm");
    const separate = targets.find((t) => t.name === "glm-c")!;
    expect(separate.aliases).toBe(1);
  });

  it("无 key / 无 base_url / 解密失败的行静默跳过", () => {
    createLlmConfig("user", userId, { name: "no-key", base_url: "https://open.bigmodel.cn" });
    createLlmConfig("user", userId, { name: "no-url", api_key: "k" });
    // 手造一条坏密文行
    getDb().prepare(
      `INSERT INTO llm_configs (id, owner_type, owner_id, name, type, api_key_encrypted, api_key_iv, api_key_tag, base_url, is_default)
       VALUES (?, 'user', ?, 'bad-enc', 'anthropic', 'garbage', 'iv', 'tag', 'https://open.bigmodel.cn', 0)`
    ).run(uuidv4(), userId);
    const targets = collectQuotaTargets(userId, "user");
    expect(targets).toHaveLength(0);
  });

  it("fingerprint 不含 key 明文; fetchQuotaEntry 出口 (public 形状) 无密钥字段", async () => {
    createLlmConfig("user", userId, { name: "glm", api_key: "super-secret-key", base_url: "https://open.bigmodel.cn" });
    const [t] = collectQuotaTargets(userId, "user");
    expect(t.id).toMatch(/^[0-9a-f]{12}$/);
    expect(t.id).not.toContain("super-secret");
    // 不支持的供应商: public 出口 supported=false 且无 error
    const unsupported = await fetchQuotaEntry({ ...t, provider: null, _api_key: "", _base_url: "" }, NOW);
    expect(unsupported.supported).toBe(false);
    expect(JSON.stringify(unsupported)).not.toContain("super-secret-key");
    expect("_api_key" in unsupported).toBe(false);
    // 5h 一票否决线导出 (前端 SPA 同阈值独立重算)
    expect(VETO_5H_REMAINING_PCT).toBe(5);
  });
});
