// PATCH /api/tasks/[id] llm_config_id (聊天框「选配置」) 回归测试.
//
// 2026-11-19 实证: 聊天下拉旧版只换 task.model 字符串不换端点, builtin 占位名
// 在当前端点不存在 → 必报「没有这个模型」. 改为绑 task.llm_config_id (端点+
// key+模型一起切). PATCH 白名单原不含 llm_config_id (静默丢, 0823 1e7d4744 同
// 根), 本次入白名单 + 存在性/可用性校验: 不存在 404 / 不可用 403, 不静默吞.
//
// 与 patch-json-fields.test.ts 同款 vi.mock 桩化 runtime, 不拉 SDK.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { v4 as uuidv4 } from "uuid";
import { NextRequest } from "next/server";
import { getDb, closeDb } from "@/lib/db/index";
import { createProject } from "@/lib/db/projects";
import { createTask } from "@/lib/db/tasks";
import { createLlmConfig } from "@/lib/db/llm-configs";

vi.mock("@/lib/runtime/agent-runtime", () => ({
  getRuntime: () => ({
    createTask,
    startTask: () => {},
    sendUserMessage: () => {},
    setAutoApprove: () => {},
    setTaskTimeout: () => true,
    emitEvent: () => {},
  }),
}));

let tmpDir: string;
let ownerId: string;
let otherId: string;
let projectId: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-patch-llmcfg-"));
  process.env.ORCHESTRATOR_DB_PATH = path.join(tmpDir, "test.db");
  closeDb();
  getDb();

  ownerId = uuidv4();
  otherId = uuidv4();
  for (const uid of [ownerId, otherId]) {
    getDb()
      .prepare(`INSERT INTO users (id, email, password_hash, role) VALUES (?, ?, ?, ?)`)
      .run(uid, `${uid}@example.com`, "x", "user");
  }
  projectId = createProject({ name: "patch-llmcfg-proj", ownerId }).id;
});

afterEach(() => {
  closeDb();
  delete process.env.ORCHESTRATOR_DB_PATH;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.resetModules();
});

function patchReq(id: string, body: unknown, uid = ownerId) {
  return new NextRequest(`http://localhost/api/tasks/${id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", "x-user-id": uid },
    body: JSON.stringify(body),
  });
}

async function loadRoute() {
  return (await import("./route")).PATCH;
}

describe("PATCH /api/tasks/[id]: llm_config_id (选配置)", () => {
  it("绑自己的 user 配置 → 200 落库", async () => {
    const cfg = createLlmConfig("user", ownerId, {
      name: "my-glm",
      base_url: "https://open.bigmodel.cn/api/anthropic",
      model: "glm-5.3-flash",
    });
    const target = createTask({ title: "t", prompt: "p", project_id: projectId }).id;
    const PATCH = await loadRoute();

    const res = await PATCH(patchReq(target, { llm_config_id: cfg.id }), {
      params: Promise.resolve({ id: target }),
    });
    expect(res.status).toBe(200);
    expect(getDb().prepare("SELECT llm_config_id FROM tasks WHERE id = ?").get(target)).toMatchObject({ llm_config_id: cfg.id });
  });

  it("null → 200 清绑 (选「默认（按解析链）」)", async () => {
    const cfg = createLlmConfig("user", ownerId, { name: "cfg-a", model: "m-a" });
    const target = createTask({ title: "t", prompt: "p", project_id: projectId }).id;
    const PATCH = await loadRoute();

    await PATCH(patchReq(target, { llm_config_id: cfg.id }), { params: Promise.resolve({ id: target }) });
    const res = await PATCH(patchReq(target, { llm_config_id: null, model: null }), {
      params: Promise.resolve({ id: target }),
    });
    expect(res.status).toBe(200);
    expect(getDb().prepare("SELECT llm_config_id, model FROM tasks WHERE id = ?").get(target)).toMatchObject({
      llm_config_id: null,
      model: null,
    });
  });

  it("不存在的配置 id → 404 LLM_CONFIG_NOT_FOUND (不静默吞)", async () => {
    const target = createTask({ title: "t", prompt: "p", project_id: projectId }).id;
    const PATCH = await loadRoute();

    const res = await PATCH(patchReq(target, { llm_config_id: uuidv4() }), {
      params: Promise.resolve({ id: target }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "LLM_CONFIG_NOT_FOUND" });
  });

  it("别人的 user 配置 → 403 LLM_CONFIG_FORBIDDEN", async () => {
    const cfg = createLlmConfig("user", otherId, { name: "theirs", model: "m" });
    const target = createTask({ title: "t", prompt: "p", project_id: projectId }).id;
    const PATCH = await loadRoute();

    const res = await PATCH(patchReq(target, { llm_config_id: cfg.id }), {
      params: Promise.resolve({ id: target }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "LLM_CONFIG_FORBIDDEN" });
  });

  it("admin 配置 + 未授权 user → 403; admin 配置 + admin → 200", async () => {
    const cfg = createLlmConfig("admin", "system", { name: "plat", model: "m" });
    const target = createTask({ title: "t", prompt: "p", project_id: projectId }).id;
    const PATCH = await loadRoute();

    const denied = await PATCH(patchReq(target, { llm_config_id: cfg.id }), {
      params: Promise.resolve({ id: target }),
    });
    expect(denied.status).toBe(403);

    // createTask 的 owner 从 project 继承 (tasks.ts:207-209) → admin 场景要建
    //   admin 自己的 project, 任务才会归属 admin.
    const adminId = uuidv4();
    getDb()
      .prepare(`INSERT INTO users (id, email, password_hash, role) VALUES (?, ?, ?, ?)`)
      .run(adminId, `${adminId}@example.com`, "x", "admin");
    const adminProjectId = createProject({ name: "admin-proj", ownerId: adminId }).id;
    const adminTarget = createTask({ title: "t2", prompt: "p", project_id: adminProjectId }).id;
    const ok = await PATCH(patchReq(adminTarget, { llm_config_id: cfg.id }, adminId), {
      params: Promise.resolve({ id: adminTarget }),
    });
    expect(ok.status).toBe(200);
  });
});
