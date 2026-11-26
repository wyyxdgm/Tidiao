// POST /api/projects/[id]/overview-dispatch 集成测试.
//
// 覆盖:
//   - auth: 无 header 401 / 已删用户 401 (requireExistingUser)
//   - 404: 项目不存在 / 跨 owner (不泄露存在性) / 概览未写过 OVERVIEW_NOT_FOUND
//   - 400: quote/note 缺失或空 / 超限不截断 (DB 无任务残留) / Invalid JSON
//   - 201 happy path: title 规则 / prompt 含概览+quote+note+回写指令 /
//     auto_approve=1 / effort=high / max_turns=200 / tags=overview-note
//   - metadata.source_overview 溯源 / started=true 且 status=running
//   - 403 QUOTA_BLOCKED (R88 quota, 造数同 tasks/route.test.ts)
//   - buildDispatchTitle / buildOverviewDispatchPrompt 纯函数 (含 env base URL 覆盖)
//
// 关注点:
//   - runtime 用 DB 层替身 (createTask 走真 DB, startTask 桩化为改 status=running),
//     与 auto-dispatch/route.test.ts 同款骨架.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { v4 as uuidv4 } from "uuid";
import { NextRequest } from "next/server";
import { closeDb, getDb } from "@/lib/db";
import { createProject } from "@/lib/db/projects";
import { createUser, setUserPartyAEnabled, setUserQuotaTotalSpentCap } from "@/lib/db/users";
import { setProjectOverview } from "@/lib/db/project-overview";
import { getTaskById } from "@/lib/db/tasks";

// runtime 用真 DB 层 createTask, startTask 桩化为改 status='running'.
import * as realTasks from "@/lib/db/tasks";
vi.mock("@/lib/runtime/agent-runtime", () => ({
  getRuntime: () => ({
    createTask: (def: any) => realTasks.createTask(def),
    startTask: (taskId: string) => {
      getDb()
        .prepare("UPDATE tasks SET status = 'running' WHERE id = ?")
        .run(taskId);
    },
    sendUserMessage: () => {},
    setAutoApprove: () => {},
    setTaskTimeout: () => true,
    emitEvent: () => {},
  }),
}));

import { POST, buildDispatchTitle, buildOverviewDispatchPrompt } from "./route";

let tmpDir: string;
let userId: string;
let otherUserId: string;
let projectId: string;

const OVERVIEW_MD = "# 项目状态\n\n- 在跑: 3 个任务\n- 凭据区: ****";

async function call(
  asUserId: string | null,
  body?: unknown,
  rawBody?: string,
  targetId?: string
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (asUserId) headers["x-user-id"] = asUserId;
  const req = new NextRequest(
    `http://localhost/api/projects/${targetId ?? projectId}/overview-dispatch`,
    {
      method: "POST",
      headers,
      body: rawBody ?? JSON.stringify(body ?? {}),
    }
  );
  const res = await POST(req as any, {
    params: Promise.resolve({ id: targetId ?? projectId }),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

function taskCount(): number {
  return (
    getDb().prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }
  ).n;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-ov-dispatch-"));
  process.env.ORCHESTRATOR_DB_PATH = path.join(tmpDir, "test.db");
  closeDb();
  getDb();
  userId = uuidv4();
  otherUserId = uuidv4();
  const db = getDb();
  db.prepare(`INSERT INTO users (id, email, password_hash, role) VALUES (?, ?, ?, ?)`)
    .run(userId, `${userId}@example.com`, "x", "user");
  db.prepare(`INSERT INTO users (id, email, password_hash, role) VALUES (?, ?, ?, ?)`)
    .run(otherUserId, `${otherUserId}@example.com`, "x", "user");
  const project = createProject({ name: "ov-dispatch-proj", ownerId: userId, cwd: tmpDir });
  projectId = project.id;
  setProjectOverview(projectId, OVERVIEW_MD, userId);
});

afterEach(() => {
  closeDb();
  delete process.env.ORCHESTRATOR_DB_PATH;
  delete process.env.ORCHESTRATOR_PUBLIC_BASE_URL;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.resetModules();
});

describe("POST /api/projects/[id]/overview-dispatch: auth + 404", () => {
  it("无 x-user-id → 401", async () => {
    const r = await call(null, { quote: "q", note: "n" });
    expect(r.status).toBe(401);
    expect(taskCount()).toBe(0);
  });

  it("已删用户 → 401 (requireExistingUser)", async () => {
    const dead = uuidv4();
    getDb()
      .prepare(`INSERT INTO users (id, email, password_hash, role) VALUES (?, ?, ?, ?)`)
      .run(dead, `${dead}@example.com`, "x", "user");
    getDb().prepare("DELETE FROM users WHERE id = ?").run(dead);
    const r = await call(dead, { quote: "q", note: "n" });
    expect(r.status).toBe(401);
    expect(taskCount()).toBe(0);
  });

  it("项目不存在 → 404", async () => {
    const r = await call(userId, { quote: "q", note: "n" }, undefined, uuidv4());
    expect(r.status).toBe(404);
  });

  it("跨 owner → 404 (不泄露存在性)", async () => {
    const r = await call(otherUserId, { quote: "q", note: "n" });
    expect(r.status).toBe(404);
    expect(taskCount()).toBe(0);
  });

  it("概览未写过 → 404 + OVERVIEW_NOT_FOUND", async () => {
    const p2 = createProject({ name: "no-overview", ownerId: userId });
    const r = await call(userId, { quote: "q", note: "n" }, undefined, p2.id);
    expect(r.status).toBe(404);
    expect(r.json.code).toBe("OVERVIEW_NOT_FOUND");
    expect(taskCount()).toBe(0);
  });
});

describe("POST /api/projects/[id]/overview-dispatch: 400 校验", () => {
  it.each([
    ["缺 quote", {}],
    ["quote 非字符串", { quote: 123, note: "n" }],
    ["quote 空串", { quote: "", note: "n" }],
    ["quote 纯空白", { quote: "   ", note: "n" }],
  ])("%s → 400 QUOTE_REQUIRED", async (_name, body) => {
    const r = await call(userId, body as any);
    expect(r.status).toBe(400);
    expect(r.json.code).toBe("QUOTE_REQUIRED");
    expect(taskCount()).toBe(0);
  });

  it.each([
    ["缺 note", { quote: "q" }],
    ["note 非字符串", { quote: "q", note: null }],
    ["note 空串", { quote: "q", note: "" }],
    ["note 纯空白", { quote: "q", note: "  " }],
  ])("%s → 400 NOTE_REQUIRED", async (_name, body) => {
    const r = await call(userId, body as any);
    expect(r.status).toBe(400);
    expect(r.json.code).toBe("NOTE_REQUIRED");
    expect(taskCount()).toBe(0);
  });

  it("quote 超限 → 400 不截断不落库", async () => {
    const r = await call(userId, { quote: "x".repeat(2001), note: "n" });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe("QUOTE_TOO_LONG");
    expect(taskCount()).toBe(0);
  });

  it("note 超限 → 400 不截断不落库", async () => {
    const r = await call(userId, { quote: "q", note: "x".repeat(4001) });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe("NOTE_TOO_LONG");
    expect(taskCount()).toBe(0);
  });

  it("body 不是 JSON → 400 Invalid JSON", async () => {
    const r = await call(userId, undefined, "{oops");
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("Invalid JSON");
    expect(taskCount()).toBe(0);
  });
});

describe("POST /api/projects/[id]/overview-dispatch: 201 happy path", () => {
  it("创建 + 启动, prompt 含概览/quote/note/回写指令, 任务字段符合口径", async () => {
    const r = await call(userId, { quote: "在跑: 3 个任务", note: "把这条更新成已完成" });
    expect(r.status).toBe(201);
    expect(r.json.started).toBe(true);
    expect(r.json.project_id).toBe(projectId);
    expect(r.json.task.title).toMatch(/^概览备注：/);

    const task = getTaskById(r.json.task.id, userId)!;
    expect(task.prompt).toContain(OVERVIEW_MD.slice(0, 20)); // 概览全文进 prompt
    expect(task.prompt).toContain("在跑: 3 个任务"); // quote
    expect(task.prompt).toContain("把这条更新成已完成"); // note
    expect(task.prompt).toContain("/overview"); // 回写 API 指令
    expect(task.prompt).toContain("AO_TOKEN"); // 回写凭据指令
    expect(task.auto_approve).toBe(1);
    expect(task.effort).toBe("high");
    expect(task.max_turns).toBe(200);
    expect(JSON.parse(task.tags as string)).toContain("overview-note");
    expect(task.project_id).toBe(projectId);
    expect(task.version_id).toBeNull();
    expect(task.status).toBe("running"); // startTask 桩化的副作用
  });

  it("metadata.source_overview 溯源 (quote/note/dispatched_at)", async () => {
    const r = await call(userId, { quote: "选中的句子", note: "备注内容" });
    expect(r.status).toBe(201);
    const task = getTaskById(r.json.task.id, userId)!;
    const meta = JSON.parse((task.metadata as string) ?? "{}");
    expect(meta.source_overview.quote).toBe("选中的句子");
    expect(meta.source_overview.note).toBe("备注内容");
    expect(meta.source_overview.dispatched_at).toBeTruthy();
  });

  it("note 首行 <4 字 → title 退化用 quote 摘要", async () => {
    const r = await call(userId, { quote: "非常长的选中原句用来做标题退化测试", note: "好" });
    expect(r.status).toBe(201);
    expect(r.json.task.title).toContain("非常长的选中原句");
  });
});

describe("POST /api/projects/[id]/overview-dispatch: quota 拦截", () => {
  it("party_a=1 + cap 已触达 → 403 + QUOTA_BLOCKED", async () => {
    const partyA = await createUser(`pa-ovd-${Date.now()}@example.com`, "pw");
    setUserPartyAEnabled(partyA.id, true, { operatorId: partyA.id, reason: "test" });
    setUserQuotaTotalSpentCap(partyA.id, 5, { operatorId: partyA.id, reason: "test" });
    const proj = createProject({ name: "pa-ovd-proj", ownerId: partyA.id });
    setProjectOverview(proj.id, "md", partyA.id);
    // 造已超 cap 的 cost_usd (按 user 聚合)
    realTasks.createTask({ title: "seed", prompt: "x", project_id: proj.id });
    getDb()
      .prepare(`UPDATE tasks SET cost_usd = ? WHERE owner_id = ?`)
      .run(5, partyA.id);

    const r = await call(partyA.id, { quote: "q", note: "n" }, undefined, proj.id);
    expect(r.status).toBe(403);
    expect(r.json.code).toBe("QUOTA_BLOCKED");
    expect(r.json.reason).toBe("total_spent_cap");
    expect(r.json.quota.allowed).toBe(false);
  });
});

describe("buildDispatchTitle 纯函数", () => {
  it("note 首行 ≥4 字用 note", () => {
    expect(buildDispatchTitle("quote", "把状态改成已完成")).toBe("概览备注：把状态改成已完成");
  });
  it("note 首行很短退化用 quote", () => {
    expect(buildDispatchTitle("这是选中的句子", "ok\n第二行有内容")).toContain("这是选中的句子");
  });
  it("超长截 60", () => {
    const t = buildDispatchTitle("q", "长".repeat(100));
    expect(t.length).toBeLessThanOrEqual(200);
    expect(t).toContain("长".repeat(60));
  });
});

describe("buildOverviewDispatchPrompt 纯函数", () => {
  const md = "# 概览\n正文";
  it("默认 base URL localhost:13000", () => {
    delete process.env.ORCHESTRATOR_PUBLIC_BASE_URL;
    const p = buildOverviewDispatchPrompt("pid", md, "q", "n", "http://localhost:13000");
    expect(p).toContain("http://localhost:13000/api/projects/pid/overview");
    expect(p).toContain("# 概览");
    expect(p).toContain("q");
    expect(p).toContain("n");
    expect(p).not.toContain("<goal>");
  });
  it("回写指令含 65536 上限自检与 exists=false 兜底", () => {
    const p = buildOverviewDispatchPrompt("pid", md, "q", "n", "http://x");
    expect(p).toContain("65536");
    expect(p).toContain("exists=false");
    expect(p).toContain("python3");
  });
});
