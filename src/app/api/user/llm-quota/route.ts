// GET /api/user/llm-quota — 顶栏 LLM 套餐余量圈数据源 (R260).
// 返回调用者可见 (自己 + admin 授权; admin 额外含平台全部) 的凭证去重后逐家余量.
// 关注点:
//   - 供应商余量 API 每次实查有延迟 (GLM/MiniMax 各 ~1-3s), 内存缓存 60s 挡多 tab
//     / 多组件同时打供应商接口; 前端另有 10min 轮询节流.
//   - key 明文只活在 fetchQuotaEntry 内部, 响应体是 PublicQuotaEntry (无凭证字段).

import { NextRequest, NextResponse } from "next/server";
import { collectQuotaTargets, fetchQuotaEntry, type PublicQuotaEntry } from "@/lib/llm-quota";

const CACHE_TTL_MS = 60_000;

interface CacheSlot {
  at: number;
  data: PublicQuotaEntry[];
}
const cache = new Map<string, CacheSlot>();

export async function GET(request: NextRequest) {
  const userId = request.headers.get("x-user-id");
  const userRole = request.headers.get("x-user-role") || "";
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const cacheKey = `${userId}:${userRole}`;
  const hit = cache.get(cacheKey);
  const now = Date.now();
  if (hit && now - hit.at < CACHE_TTL_MS) {
    return NextResponse.json({ quotas: hit.data, cached: true });
  }

  const targets = collectQuotaTargets(userId, userRole);
  const quotas = await Promise.all(targets.map((t) => fetchQuotaEntry(t, now)));
  cache.set(cacheKey, { at: now, data: quotas });
  return NextResponse.json({ quotas, cached: false });
}
