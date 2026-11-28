// POST /api/tasks/[id]/set-status 状态后门回归测试.
//
// 覆盖:
//   - 合法迁移写入 + 衍生时间戳 (→completed 补 completed_at, →running 补 started_at)
//   - 已有时间戳不覆盖 (向后兼容)
//   - 非法 status / 非法 JSON / 404 / 同状态 409
//   - running 源状态带 warning 提示 (不杀进程)
//   - 离开 queued 时 queued_reason 清空 (updateTaskStatus 内置不变量)

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { v4 as uuidv4 } from "uuid";
import { NextRequest } from "next/server";
import { getDb, closeDb } from "@/lib/db/index";
import { createProject } from "@/lib/db/projects";
import { createTask, getTaskById } from "@/lib/db/tasks";

// cascadeCancelDependents 用 vi.hoisted 提到 mock 工厂外 — route 改成 cancelled
// 时必须调它 (级联取消未启动 dependents), 这里桩化并断言调用.
const { cascadeCancelDependents } = vi.hoisted(() => ({
  cascadeCancelDependents: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/runtime/agent-runtime", () => ({
  getRuntime: () => ({
    createTask,
    startTask: () => {},
    emitEvent: () => {},
    cascadeCancelDependents,
  }),
}));

let tmpDir: string;
let ownerId: string;
let projectId: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-setstatus-"));
  process.env.ORCHESTRATOR_DB_PATH = path.join(tmpDir, "test.db");
  closeDb();
  getDb();
  cascadeCancelDependents.mockClear();

  ownerId = uuidv4();
  getDb()
    .prepare(`INSERT INTO users (id, email, password_hash, role) VALUES (?, ?, ?, ?)`)
    .run(ownerId, `${ownerId}@example.com`, "x", "user");
  projectId = createProject({ name: "setstatus-proj", ownerId }).id;
});

afterEach(() => {
  closeDb();
  delete process.env.ORCHESTRATOR_DB_PATH;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.resetModules();
});

function makeRequest(taskId: string, body?: unknown): NextRequest {
  return new NextRequest(`http://localhost/api/tasks/${taskId}/set-status`, {
    method: "POST",
    headers: { "x-user-id": ownerId, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function post(taskId: string, body?: unknown) {
  const { POST } = await import("./route");
  return POST(makeRequest(taskId, body), {
    params: Promise.resolve({ id: taskId }),
  });
}

// damo 场景原型: 素材容器 task 停在 pending, 实际已完工 → 后门改 completed.
describe("set-status 状态后门", () => {
  it("pending → completed 写入状态并补 completed_at", async () => {
    const t = createTask({ project_id: projectId, title: "素材容器", prompt: "x", ownerId });
    expect(t.status).toBe("pending");

    const res = await post(t.id, { status: "completed" });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.task.status).toBe("completed");
    expect(json.task.completed_at).toBeTruthy();

    const dbTask = getTaskById(t.id, ownerId)!;
    expect(dbTask.status).toBe("completed");
    expect(dbTask.completed_at).toBeTruthy();
    // pending 源没有 running 风险, 不带 warning
    expect(json.warnings).toEqual([]);
  });

  it("→ running 补 started_at", async () => {
    const t = createTask({ project_id: projectId, title: "t2", prompt: "x", ownerId });
    const res = await post(t.id, { status: "running" });
    expect(res.status).toBe(200);
    const dbTask = getTaskById(t.id, ownerId)!;
    expect(dbTask.status).toBe("running");
    expect(dbTask.started_at).toBeTruthy();
  });

  it("已有 completed_at 不覆盖", async () => {
    const t = createTask({ project_id: projectId, title: "t3", prompt: "x", ownerId });
    const before = getTaskById(t.id, ownerId)!;
    const stamped = "2026-01-01 00:00:00";
    getDb()
      .prepare(`UPDATE tasks SET completed_at = ? WHERE id = ?`)
      .run(stamped, t.id);
    void before;

    const res = await post(t.id, { status: "completed" });
    expect(res.status).toBe(200);
    const dbTask = getTaskById(t.id, ownerId)!;
    expect(dbTask.completed_at).toBe(stamped);
  });

  it("running 源状态改走时带 warning (不杀进程提示)", async () => {
    const t = createTask({ project_id: projectId, title: "t4", prompt: "x", ownerId });
    getDb().prepare(`UPDATE tasks SET status = 'running' WHERE id = ?`).run(t.id);

    const res = await post(t.id, { status: "completed" });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.warnings.length).toBe(1);
    expect(json.warnings[0]).toContain("不会停止");
  });

  it("离开 queued 清空 queued_reason", async () => {
    const t = createTask({ project_id: projectId, title: "t5", prompt: "x", ownerId });
    getDb()
      .prepare(`UPDATE tasks SET status = 'queued', queued_reason = 'schedule_wait' WHERE id = ?`)
      .run(t.id);

    const res = await post(t.id, { status: "cancelled" });
    expect(res.status).toBe(200);
    const dbTask = getTaskById(t.id, ownerId)!;
    expect(dbTask.status).toBe("cancelled");
    expect(dbTask.queued_reason).toBeNull();
  });

  it("非法 status 400", async () => {
    const t = createTask({ project_id: projectId, title: "t6", prompt: "x", ownerId });
    const res = await post(t.id, { status: "hacked" });
    expect(res.status).toBe(400);
  });

  // 级联: → cancelled 必须触发 dependents 级联取消 (AgentRuntime 侧语义由
  //   cancel-cascade-dependents.test.ts 覆盖, 这里钉 route 层的触发契约).
  it("→ cancelled 触发级联取消 dependents (manual source)", async () => {
    const t = createTask({ project_id: projectId, title: "t-cancel", prompt: "x" });
    const res = await post(t.id, { status: "cancelled" });
    expect(res.status).toBe(200);
    expect(cascadeCancelDependents).toHaveBeenCalledTimes(1);
    expect(cascadeCancelDependents).toHaveBeenCalledWith(t.id, "manual");
  });

  it("非 cancelled 状态不触发级联", async () => {
    const t = createTask({ project_id: projectId, title: "t-nocascade", prompt: "x" });
    await post(t.id, { status: "completed" });
    await post(createTask({ project_id: projectId, title: "t-nocascade2", prompt: "x" }).id, { status: "failed" });
    await post(createTask({ project_id: projectId, title: "t-nocascade3", prompt: "x" }).id, { status: "running" });
    expect(cascadeCancelDependents).not.toHaveBeenCalled();
  });

  it("rejected 不在后门白名单", async () => {
    const t = createTask({ project_id: projectId, title: "t7", prompt: "x", ownerId });
    const res = await post(t.id, { status: "rejected" });
    expect(res.status).toBe(400);
  });

  it("同状态 409", async () => {
    const t = createTask({ project_id: projectId, title: "t8", prompt: "x", ownerId });
    const res = await post(t.id, { status: "pending" });
    expect(res.status).toBe(409);
  });

  it("任务不存在 404", async () => {
    const res = await post(uuidv4(), { status: "completed" });
    expect(res.status).toBe(404);
  });

  it("非法 JSON 400", async () => {
    const t = createTask({ project_id: projectId, title: "t9", prompt: "x", ownerId });
    const { POST } = await import("./route");
    const req = new NextRequest(`http://localhost/api/tasks/${t.id}/set-status`, {
      method: "POST",
      headers: { "x-user-id": ownerId, "content-type": "application/json" },
      body: "not-json",
    });
    const res = await POST(req, { params: Promise.resolve({ id: t.id }) });
    expect(res.status).toBe(400);
  });

  it("缺 x-user-id 401", async () => {
    const t = createTask({ project_id: projectId, title: "t10", prompt: "x", ownerId });
    const { POST } = await import("./route");
    const req = new NextRequest(`http://localhost/api/tasks/${t.id}/set-status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "completed" }),
    });
    const res = await POST(req, { params: Promise.resolve({ id: t.id }) });
    expect(res.status).toBe(401);
  });
});
