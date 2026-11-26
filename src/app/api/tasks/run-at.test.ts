// v533 一次性定时执行 (run_at) 回归测试.
//
// 覆盖:
//   - POST /api/tasks run_at 校验: 合法未来时间 → 201 + scheduled_run_at 落库 +
//     status=queued; 过去时间 / 乱码 / 非字符串 → 400 (RUN_AT_IN_PAST / RUN_AT_INVALID);
//     不带 run_at → status=pending (默认路径零变化).
//   - db 层: createTask 落库 scheduled_run_at + queued_reason 含「定时」;
//     getDueScheduledTasks 只抓到点 queued; claimScheduledRun 原子占用 (二次占用 /
//     非 queued 行占用 → false) —— 手动 start 与到点扫描并发的防双跑基础.
//   - runtime: AgentRuntime 不拉真 SDK, startTask 的 claim 分支用 db 函数直测论证.
//
// 关注点: runtime 用 vi.mock 桩化 (与 route.test.ts 同款), 不拉起 SDK subprocess.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { v4 as uuidv4 } from "uuid";
import { NextRequest } from "next/server";
import { getDb, closeDb } from "@/lib/db/index";
import { createProject } from "@/lib/db/projects";
import { createTask as realCreateTask } from "@/lib/db/tasks";
import {
  getDueScheduledTasks,
  claimScheduledRun,
} from "@/lib/db/tasks";

vi.mock("@/lib/runtime/agent-runtime", () => ({
  getRuntime: () => ({
    createTask: (def: any) => realCreateTask(def),
    startTask: () => {},
    sendUserMessage: () => {},
    setAutoApprove: () => {},
    setTaskTimeout: () => true,
    emitEvent: () => {},
  }),
}));

let tmpDir: string;
let ownerId: string;
let projectId: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-run-at-"));
  process.env.ORCHESTRATOR_DB_PATH = path.join(tmpDir, "test.db");
  closeDb();
  getDb();

  ownerId = uuidv4();
  getDb()
    .prepare(`INSERT INTO users (id, email, password_hash, role) VALUES (?, ?, ?, ?)`)
    .run(ownerId, `${ownerId}@example.com`, "x", "user");

  projectId = createProject({ name: "run-at-proj", ownerId }).id;
});

afterEach(() => {
  closeDb();
  delete process.env.ORCHESTRATOR_DB_PATH;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.resetModules();
});

function makePostReq(payload: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/tasks", {
    method: "POST",
    headers: { "x-user-id": ownerId, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

// ---- API 校验 ----

describe("POST /api/tasks: run_at 校验 (v533)", () => {
  it("合法未来时间 → 201, status=queued, scheduled_run_at 落 ISO UTC", async () => {
    const { POST } = await import("./route");
    const future = new Date(Date.now() + 2 * 60_000);
    const res = await POST(makePostReq({
      title: "t", prompt: "p", project_id: projectId,
      run_at: future.toISOString(),
    }));
    expect(res.status).toBe(201);
    const task = (await res.json()) as { status: string; scheduled_run_at: string | null };
    expect(task.status).toBe("queued");
    expect(task.scheduled_run_at).toBeTruthy();
    // ISO UTC 形态 (Z 结尾), 且与输入同一时刻 (容差 1s)
    expect(task.scheduled_run_at).toMatch(/Z$/);
    expect(Math.abs(new Date(task.scheduled_run_at!).getTime() - future.getTime())).toBeLessThan(1000);
  });

  it("带时区的本地时间字符串 → 正确转 UTC 落库", async () => {
    const { POST } = await import("./route");
    const res = await POST(makePostReq({
      title: "t", prompt: "p", project_id: projectId,
      run_at: "2030-01-01T15:30:00+08:00",
    }));
    expect(res.status).toBe(201);
    const task = (await res.json()) as { scheduled_run_at: string };
    // +08:00 15:30 = UTC 07:30
    expect(task.scheduled_run_at).toBe("2030-01-01T07:30:00.000Z");
  });

  it("过去时间 → 400 + RUN_AT_IN_PAST", async () => {
    const { POST } = await import("./route");
    const res = await POST(makePostReq({
      title: "t", prompt: "p", project_id: projectId,
      run_at: new Date(Date.now() - 60_000).toISOString(),
    }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("RUN_AT_IN_PAST");
  });

  it("乱码 → 400 + RUN_AT_INVALID", async () => {
    const { POST } = await import("./route");
    const res = await POST(makePostReq({
      title: "t", prompt: "p", project_id: projectId,
      run_at: "not-a-date",
    }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("RUN_AT_INVALID");
  });

  it("非字符串 (数字) → 400 + RUN_AT_INVALID", async () => {
    const { POST } = await import("./route");
    const res = await POST(makePostReq({
      title: "t", prompt: "p", project_id: projectId,
      run_at: 12345,
    }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("RUN_AT_INVALID");
  });

  it("不带 run_at → status=pending, scheduled_run_at NULL (默认路径零变化)", async () => {
    const { POST } = await import("./route");
    const res = await POST(makePostReq({
      title: "t", prompt: "p", project_id: projectId,
    }));
    expect(res.status).toBe(201);
    const task = (await res.json()) as { status: string; scheduled_run_at: string | null };
    expect(task.status).toBe("pending");
    expect(task.scheduled_run_at).toBeNull();
  });
});

// ---- db 层 ----

describe("db: scheduled_run_at 落库 + 到点查询 + 原子占用 (v533)", () => {
  function createScheduled(runAtIso: string): string {
    return realCreateTask({
      title: "scheduled", prompt: "p", project_id: projectId, run_at: runAtIso,
    }).id;
  }

  it("createTask 带 run_at → queued + queued_reason 含「定时」", () => {
    const t = realCreateTask({
      title: "s", prompt: "p", project_id: projectId,
      run_at: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(t.status).toBe("queued");
    expect(t.scheduled_run_at).toBeTruthy();
    const row = getDb().prepare("SELECT queued_reason FROM tasks WHERE id = ?").get(t.id) as
      { queued_reason: string | null };
    expect(row.queued_reason).toMatch(/定时/);
  });

  it("getDueScheduledTasks: 未到点不抓, 到点抓, 已占用(清列)不再抓", () => {
    const future = createScheduled(new Date(Date.now() + 60_000).toISOString());
    const past = createScheduled(new Date(Date.now() - 1000).toISOString());

    // 未到点: 只有 past 命中
    let due = getDueScheduledTasks(new Date().toISOString());
    expect(due.map((t) => t.id)).toEqual([past]);

    // 占用 past 后: 不再命中
    expect(claimScheduledRun(past)).toBe(true);
    due = getDueScheduledTasks(new Date().toISOString());
    expect(due.map((t) => t.id)).toEqual([]);
    expect(future).toBeTruthy(); // future 行仍在库 (未到点)
  });

  it("claimScheduledRun 原子性: 首次 true + 清列; 二次 false; 非 queued false", () => {
    const id = createScheduled(new Date(Date.now() - 1000).toISOString());

    // 首次占用: true, scheduled_run_at 清 NULL
    expect(claimScheduledRun(id)).toBe(true);
    const row1 = getDb().prepare("SELECT scheduled_run_at FROM tasks WHERE id = ?").get(id) as
      { scheduled_run_at: string | null };
    expect(row1.scheduled_run_at).toBeNull();

    // 二次占用: false (已被占)
    expect(claimScheduledRun(id)).toBe(false);

    // 非 queued 任务占用: false
    const plain = realCreateTask({ title: "p", prompt: "p", project_id: projectId });
    expect(claimScheduledRun(plain.id)).toBe(false);
  });

  it("getDueScheduledTasks 不抓软删任务", () => {
    const id = createScheduled(new Date(Date.now() - 1000).toISOString());
    getDb().prepare("UPDATE tasks SET deleted_at = ? WHERE id = ?").run(
      new Date().toISOString(), id,
    );
    expect(getDueScheduledTasks(new Date().toISOString()).map((t) => t.id)).toEqual([]);
  });
});
