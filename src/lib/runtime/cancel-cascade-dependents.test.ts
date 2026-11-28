// cancel 级联取消未启动 dependents 回归测试.
//
// 背景 (2026-11-26 实证): DAG 链 A→B→C→D→E1→E2, cancel A 后 B~E2 永远 pending —
//   依赖指向已取消任务, areDependenciesMet 只认 completed, 永不满足也永不清理,
//   看板留下一串僵尸. 修法: cancel 落地后级联取消依赖它的未启动任务 (pending/
//   queued), 递归到叶; 菱形不连坐 (还有活上游就不取消); paused/终态不动.
//
// 覆盖:
//   1. 链 A→B→C: cancel A → B/C 都 cancelled, events.reason 指名直接上游
//   2. 菱形 C 依赖 A+B: 只 cancel A → C 不动 (B 还活着); A+B 都 cancel → C 级联
//   3. paused dependent 不级联, 它的下游也不连坐 (只沿「真的被取消」的节点传播)
//   4. 终态 (completed/failed) / reviewing dependent 不动
//   5. queued dependent 也级联, 且 queued_reason 随取消清空 (v531 不变量)
//
// 脚手架与 status-transitions.test.ts 同款: 真 tmp SQLite + mock SDK runner,
// 任务全停 pending/queued (无 session), cancelTask 不拉 agent 进程.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { v4 as uuidv4 } from "uuid";

// Mock the Claude Agent SDK — cancel 路径不 start, SDK 不会被调用
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  forkSession: vi.fn(async () => ({ sessionId: "mock-forked-session" })),
  getSessionMessages: vi.fn(async () => [{ uuid: "msg-1", role: "user" }]),
  query: vi.fn(),
}));

// Mock webhook dispatcher — no outbound HTTP in tests
vi.mock("../webhooks/dispatcher", () => ({
  dispatchWebhook: vi.fn(),
}));

// Mock rule engine — no rule evaluation in tests
vi.mock("./rule-engine", () => ({
  runRules: vi.fn(),
}));

import { AgentRuntime } from "./agent-runtime";
import type { Task, TaskStatus } from "./types";
import { getDb, closeDb } from "../db";
import { createProject } from "../db/projects";
import {
  createTask,
  getTaskById,
  replaceTaskDependencies,
  updateTaskStatus,
} from "../db/tasks";
import { getEventsByTaskId } from "../db/events";

let tmpDir: string;
let projectId: string;
let runtime: AgentRuntime;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-cancel-cascade-"));
  process.env.ORCHESTRATOR_DB_PATH = path.join(tmpDir, "test.db");
  process.env.ORCHESTRATOR_HOME = tmpDir;
  closeDb();
  getDb(); // run all migrations

  const userId = uuidv4();
  getDb()
    .prepare(`INSERT INTO users (id, email, password_hash, role) VALUES (?, ?, ?, ?)`)
    .run(userId, "cancel-cascade-test@example.com", "x", "admin");

  projectId = createProject({ name: "cancel-cascade-project", ownerId: userId }).id;
  runtime = new AgentRuntime();
});

afterEach(() => {
  closeDb();
  delete process.env.ORCHESTRATOR_DB_PATH;
  delete process.env.ORCHESTRATOR_HOME;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ---- Helpers ----

// 建一个停在给定状态的任务 (pending 不需要 session_id, 其余状态补一个).
function mkTask(title: string, status: TaskStatus = "pending"): Task {
  const task = createTask({ title, prompt: "test prompt", project_id: projectId });
  if (status !== "pending") {
    updateTaskStatus(task.id, status, { session_id: `sess-${task.id.slice(0, 8)}` });
  }
  return getTaskById(task.id)!;
}

// B depends_on A: depends_on 的方向是「B 等 A」. 多个上游一次传 (replaceTaskDependencies
// 是全量替换语义, 分两次调会把第一次的依赖清掉, 菱形会悄悄退化成单链).
function dependsOn(taskId: string, ...depIds: string[]): void {
  replaceTaskDependencies(taskId, depIds);
}

// 取某任务 status_change → cancelled 事件里落的 reason (无则 null).
function cancelledReason(taskId: string): string | null {
  const evt = getEventsByTaskId(taskId).find(
    (e) => e.type === "status_change" && JSON.parse(e.data).to === "cancelled"
  );
  return evt ? (JSON.parse(evt.data).reason ?? null) : null;
}

// ---- Tests ----

describe("cancelTask 级联取消未启动 dependents", () => {
  // 背景实证场景的缩样: A→B→C, cancel A 不该给看板留 B/C 两只僵尸.
  it("链 A→B→C: cancel A → B/C 递归级联 cancelled, reason 指名直接上游", async () => {
    const a = mkTask("A");
    const b = mkTask("B");
    const c = mkTask("C");
    dependsOn(b.id, a.id);
    dependsOn(c.id, b.id);

    await runtime.cancelTask(a.id);

    expect(getTaskById(b.id)!.status).toBe("cancelled");
    expect(getTaskById(c.id)!.status).toBe("cancelled");
    // reason 指名「直接上游」: B 的 via 是 A, C 的 via 是 B (不是根任务 A)
    expect(cancelledReason(b.id)).toBe(
      `依赖任务 ${a.id.slice(0, 8)} 已取消，级联取消`
    );
    expect(cancelledReason(c.id)).toBe(
      `依赖任务 ${b.id.slice(0, 8)} 已取消，级联取消`
    );
  });

  // 菱形: C 依赖 A+B. 只 cancel A 时 B 还活着, C 还能等 B → 不连坐.
  it("菱形: 只 cancel A → C 不动; A+B 都 cancel → C 才级联", async () => {
    const a = mkTask("A");
    const b = mkTask("B");
    const c = mkTask("C");
    dependsOn(c.id, a.id, b.id);

    await runtime.cancelTask(a.id);
    expect(getTaskById(b.id)!.status).toBe("pending"); // B 与 C 无依赖关系
    expect(getTaskById(c.id)!.status).toBe("pending"); // C 还有活上游 B

    await runtime.cancelTask(b.id);
    expect(getTaskById(c.id)!.status).toBe("cancelled"); // 活上游全没了
    expect(cancelledReason(c.id)).toBe(
      `依赖任务 ${b.id.slice(0, 8)} 已取消，级联取消`
    );
  });

  // paused 是非终态, 用户可能想手动处理 (resume / 改依赖), 级联不碰.
  // 它的下游 C 也不连坐: 上游 B 只是 paused, 不是真的没了.
  it("paused dependent 不级联, 其下游也不连坐", async () => {
    const a = mkTask("A");
    const b = mkTask("B", "paused");
    const c = mkTask("C");
    dependsOn(b.id, a.id);
    dependsOn(c.id, b.id);

    await runtime.cancelTask(a.id);

    expect(getTaskById(b.id)!.status).toBe("paused");
    expect(getTaskById(c.id)!.status).toBe("pending");
    expect(cancelledReason(b.id)).toBeNull();
  });

  // 终态 / reviewing 已经有自己的结果, 级联不改写.
  it("终态与 reviewing dependent 不动", async () => {
    const a = mkTask("A");
    const done = mkTask("done", "completed");
    const dead = mkTask("dead", "failed");
    const rev = mkTask("rev", "reviewing");
    dependsOn(done.id, a.id);
    dependsOn(dead.id, a.id);
    dependsOn(rev.id, a.id);

    await runtime.cancelTask(a.id);

    expect(getTaskById(done.id)!.status).toBe("completed");
    expect(getTaskById(dead.id)!.status).toBe("failed");
    expect(getTaskById(rev.id)!.status).toBe("reviewing");
  });

  // queued 的 dependent 同样等不到上游, 也要级联; queued_reason 是 v531
  // 「只在 status=queued 时有意义」的字段, 离开 queued 必须清空.
  it("queued dependent 级联且 queued_reason 清空", async () => {
    const a = mkTask("A");
    const b = mkTask("B");
    dependsOn(b.id, a.id);
    getDb()
      .prepare(`UPDATE tasks SET status = 'queued', queued_reason = 'schedule_wait' WHERE id = ?`)
      .run(b.id);

    await runtime.cancelTask(a.id);

    const after = getTaskById(b.id)!;
    expect(after.status).toBe("cancelled");
    expect(after.queued_reason).toBeNull();
  });

  // 软删的依赖与 areDependenciesMet 同口径 (删除视为已满足): 只剩软删上游时
  // dependent 仍是「没有活上游」, 跟着级联取消.
  it("上游已软删视同无活上游, dependent 照常级联", async () => {
    const a = mkTask("A");
    const deletedDep = mkTask("deleted-dep");
    const c = mkTask("C");
    dependsOn(c.id, a.id, deletedDep.id);
    getDb().prepare(`UPDATE tasks SET deleted_at = datetime('now') WHERE id = ?`).run(deletedDep.id);

    await runtime.cancelTask(a.id);

    expect(getTaskById(c.id)!.status).toBe("cancelled");
  });

  // 内部契约: 递归口 cascade:false 不再向下传播 (闭包已在 collect 一次收齐).
  it("cascade:false 时不向下传播", async () => {
    const a = mkTask("A");
    const b = mkTask("B");
    const c = mkTask("C");
    dependsOn(b.id, a.id);
    dependsOn(c.id, b.id);

    await runtime.cancelTask(a.id, "manual", { cascade: false });

    expect(getTaskById(a.id)!.status).toBe("cancelled");
    expect(getTaskById(b.id)!.status).toBe("pending");
    expect(getTaskById(c.id)!.status).toBe("pending");
  });
});
