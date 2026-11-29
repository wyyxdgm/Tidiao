/**
 * v536 (damo 2026-11-26 拍板): 运行中任务空闲超时自动暂停.
 *
 * 背景: 平台并发槽位有限, 一个 running 任务在两轮 turn 之间等人发下一条消息时,
 *   SDK 进程已随 result 收尾、没有任何活动, 但槽位 + cwd 锁被无限期占着 ——
 *   同 cwd 的排队任务干等 (实测 20+ 分钟起不来). 现状只有「总壁钟超时」一道闸.
 *
 * 解法: TaskScheduler 心跳 tick 注入 AgentRuntime.sweepIdleRunningTasks, 把
 *   「空闲超过 AO_IDLE_TIMEOUT_MS (默认 3 分钟, 0=关闭)」的 running 任务走既有
 *   pauseTask 路径暂停 (释放槽位 + cwd 锁), 原因写 tasks.paused_reason =
 *   'idle_timeout' (看板可见, 也是下一条消息自动 resume 的判据).
 *
 * 测试覆盖:
 *   - env 解析 (默认 / 0 关闭 / 合法值 / 垃圾值)
 *   - 空闲判定: 僵尸 running (无 session) / 有 session 但已安静 / session 活跃
 *   - 豁免清单: 等审批 / 等对话框 / awaiting_owner_review / waiting_child_id /
 *     pending_messages / turn 在跑 / 刚启动
 *   - 暂停后 paused_reason 落库 + 离开 paused 自动清空
 *   - 下一条消息自动 resume (idle 暂停才触发, 人工暂停不触发)
 *   - scheduler 心跳确实调用注入的 idle sweeper
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { v4 as uuidv4 } from "uuid";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  forkSession: vi.fn(),
  getSessionMessages: vi.fn(async () => []),
  createSdkMcpServer: vi.fn(() => ({})),
  query: vi.fn(() => {
    // 空转流: 测试不真正启动 SDK, query 只在 start() 被调时才会用到.
    return (async function* () {
      await new Promise(() => {}); // hang
    })();
  }),
}));

vi.mock("../webhooks/dispatcher", () => ({ dispatchWebhook: vi.fn() }));
vi.mock("./rule-engine", () => ({ runRules: vi.fn() }));

import { AgentRuntime, resolveIdleTimeoutMs, IDLE_PAUSE_REASON } from "./agent-runtime";
import { TaskScheduler } from "./task-scheduler";
import type { ActiveSession } from "./active-session";
import type { Task } from "./types";
import { getDb, closeDb } from "../db";
import { createProject } from "../db/projects";
import {
  createTask,
  getTaskById,
  updateTaskStatus,
  queuePendingMessage,
  peekPendingMessages,
  mutateTaskMetadata,
} from "../db/tasks";
import { insertEvent, getEventsByTaskId } from "../db/events";
import { upsertLlmConfig } from "../db/llm-configs";

let tmpDir: string;
let userId: string;
let projectId: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-idle-"));
  process.env.ORCHESTRATOR_DB_PATH = path.join(tmpDir, "test.db");
  process.env.ORCHESTRATOR_HOME = tmpDir;
  delete process.env.AO_IDLE_TIMEOUT_MS;
  delete process.env.AO_SCHED_TICK_MS;
  closeDb();
  getDb();

  userId = uuidv4();
  getDb()
    .prepare(`INSERT INTO users (id, email, password_hash, role) VALUES (?, ?, ?, ?)`)
    .run(userId, "idle@example.com", "x", "admin");
  upsertLlmConfig("user", userId, { api_key: "sk-test" });
  projectId = createProject({ name: "idle-test", ownerId: userId }).id;
});

afterEach(() => {
  closeDb();
  delete process.env.ORCHESTRATOR_DB_PATH;
  delete process.env.ORCHESTRATOR_HOME;
  delete process.env.AO_IDLE_TIMEOUT_MS;
  delete process.env.AO_SCHED_TICK_MS;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const tick = () => new Promise((r) => setTimeout(r, 30));

// SQLite 时间戳回拨: events.created_at / tasks.updated_at 都是 datetime('now'),
// 直接 SQL 改到过去, 模拟「这个任务已经安静了很久」.
function backdateTask(taskId: string, minutesAgo: number): void {
  const past = new Date(Date.now() - minutesAgo * 60_000)
    .toISOString()
    .replace("T", " ")
    .slice(0, 19);
  getDb().prepare(`UPDATE tasks SET updated_at = ? WHERE id = ?`).run(past, taskId);
}

function backdateEvents(taskId: string, minutesAgo: number): void {
  const past = new Date(Date.now() - minutesAgo * 60_000)
    .toISOString()
    .replace("T", " ")
    .slice(0, 19);
  getDb().prepare(`UPDATE events SET created_at = ? WHERE task_id = ?`).run(past, taskId);
}

function makeRunningTask(minutesAgo: number, title = "idle-task"): Task {
  const task = createTask({
    title,
    prompt: "test prompt",
    project_id: projectId,
    cwd: tmpDir,
  });
  getDb().prepare(`UPDATE tasks SET owner_id = ? WHERE id = ?`).run(userId, task.id);
  const startedAt = new Date(Date.now() - (minutesAgo + 1) * 60_000).toISOString();
  updateTaskStatus(task.id, "running", {
    session_id: `sess-${task.id.slice(0, 8)}`,
    started_at: startedAt,
  });
  // updateTaskStatus 刚把 updated_at 刷成 now, 回拨到 started 同刻.
  getDb()
    .prepare(`UPDATE tasks SET updated_at = ? WHERE id = ?`)
    .run(startedAt.replace("T", " ").slice(0, 19), task.id);
  insertEvent({ task_id: task.id, type: "status_change", data: "{}" });
  backdateEvents(task.id, minutesAgo + 1);
  return getTaskById(task.id)!;
}

// 把任务塞进 scheduler 的 running 集合 (真实调度路径由 schedule() 写入, 测试
// 直塞内存 Map 等价 —— sweep 只读这个集合).
function markSchedulerRunning(runtime: AgentRuntime, taskId: string): void {
  const scheduler = (runtime as unknown as { scheduler: TaskScheduler }).scheduler;
  (scheduler as unknown as { running: Map<string, boolean> }).running.set(taskId, true);
}

function isSchedulerRunning(runtime: AgentRuntime, taskId: string): boolean {
  const scheduler = (runtime as unknown as { scheduler: TaskScheduler }).scheduler;
  return (scheduler as unknown as { running: Map<string, boolean> }).running.has(taskId);
}

// 构造一个 duck-typed ActiveSession 桩: sweep 读 getActivitySnapshot(), pauseTask
// 还会调 markExternallyTerminated/interrupt/close/getSessionId/takeUnansweredUserTurn.
function stubSession(snap: {
  turnActive?: boolean;
  subagentsDraining?: boolean;
  waitingUserInput?: boolean;
  lastActivityAt?: number;
}): ActiveSession {
  return {
    getActivitySnapshot: () => ({
      turnActive: snap.turnActive ?? false,
      subagentsDraining: snap.subagentsDraining ?? false,
      waitingUserInput: snap.waitingUserInput ?? false,
      lastActivityAt: snap.lastActivityAt ?? Date.now(),
    }),
    markExternallyTerminated: () => {},
    interrupt: async () => {},
    close: async () => {},
    getSessionId: () => "sess-stub",
    takeUnansweredUserTurn: () => null,
    // pauseTask 收尾会 snapshotCost 抓花费
    getCostSnapshot: () => ({ cost: 0, source: "estimated" as const }),
    getTokenUsage: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
  } as unknown as ActiveSession;
}

function attachSession(runtime: AgentRuntime, taskId: string, session: ActiveSession): void {
  (runtime as unknown as { sessions: Map<string, ActiveSession> }).sessions.set(taskId, session);
}

describe("resolveIdleTimeoutMs (env AO_IDLE_TIMEOUT_MS)", () => {
  it("默认 180000 (3 分钟)", () => {
    delete process.env.AO_IDLE_TIMEOUT_MS;
    expect(resolveIdleTimeoutMs()).toBe(180_000);
  });

  it("显式 0 = 关闭", () => {
    process.env.AO_IDLE_TIMEOUT_MS = "0";
    expect(resolveIdleTimeoutMs()).toBe(0);
  });

  it("合法值透传", () => {
    process.env.AO_IDLE_TIMEOUT_MS = "5000";
    expect(resolveIdleTimeoutMs()).toBe(5000);
  });

  it("垃圾值 / 负数回退默认", () => {
    process.env.AO_IDLE_TIMEOUT_MS = "abc";
    expect(resolveIdleTimeoutMs()).toBe(180_000);
    process.env.AO_IDLE_TIMEOUT_MS = "-3";
    expect(resolveIdleTimeoutMs()).toBe(180_000);
    process.env.AO_IDLE_TIMEOUT_MS = "";
    expect(resolveIdleTimeoutMs()).toBe(180_000);
  });
});

describe("sweepIdleRunningTasks: 空闲判定", () => {
  it("僵尸 running (session 已不在内存) 超阈值 → 自动 paused + paused_reason=idle_timeout", async () => {
    const runtime = new AgentRuntime();
    const task = makeRunningTask(10); // 10 分钟前启动 + 活动停在 10 分钟前
    markSchedulerRunning(runtime, task.id);

    (runtime as unknown as { sweepIdleRunningTasks: () => void }).sweepIdleRunningTasks();
    await tick();

    const after = getTaskById(task.id);
    expect(after?.status).toBe("paused");
    expect(after?.paused_reason).toBe(IDLE_PAUSE_REASON);
    // 释放槽位: scheduler running 集合不再持有
    expect(isSchedulerRunning(runtime, task.id)).toBe(false);
    // timeline 能看到原因
    const { getEventsByTaskId } = await import("../db/events");
    const ev = getEventsByTaskId(task.id).find(
      (e) => e.type === "status_change" && JSON.parse(e.data).to === "paused"
    );
    expect(JSON.parse(ev!.data).reason).toBe(IDLE_PAUSE_REASON);
  });

  it("有 session 且已安静超阈值 → 同样自动 paused (走 interrupt/close 路径)", async () => {
    const runtime = new AgentRuntime();
    const task = makeRunningTask(10);
    markSchedulerRunning(runtime, task.id);
    attachSession(
      runtime,
      task.id,
      stubSession({ turnActive: false, lastActivityAt: Date.now() - 10 * 60_000 }),
    );

    (runtime as unknown as { sweepIdleRunningTasks: () => void }).sweepIdleRunningTasks();
    await tick();

    expect(getTaskById(task.id)?.status).toBe("paused");
    expect(getTaskById(task.id)?.paused_reason).toBe(IDLE_PAUSE_REASON);
  });

  it("session 活跃 (lastActivityAt 新鲜) → 不暂停", async () => {
    const runtime = new AgentRuntime();
    const task = makeRunningTask(10);
    markSchedulerRunning(runtime, task.id);
    attachSession(
      runtime,
      task.id,
      stubSession({ turnActive: false, lastActivityAt: Date.now() - 5_000 }),
    );

    (runtime as unknown as { sweepIdleRunningTasks: () => void }).sweepIdleRunningTasks();
    await tick();

    expect(getTaskById(task.id)?.status).toBe("running");
  });

  it("turn 还在跑 (turnActive=true) → 不暂停 (长 Bash / 派 subagent 不误伤)", async () => {
    const runtime = new AgentRuntime();
    const task = makeRunningTask(30);
    markSchedulerRunning(runtime, task.id);
    attachSession(
      runtime,
      task.id,
      stubSession({ turnActive: true, lastActivityAt: Date.now() - 20 * 60_000 }),
    );

    (runtime as unknown as { sweepIdleRunningTasks: () => void }).sweepIdleRunningTasks();
    await tick();

    expect(getTaskById(task.id)?.status).toBe("running");
  });

  it("刚启动未超阈值 (started_at 新鲜) → 不暂停", async () => {
    const runtime = new AgentRuntime();
    const task = makeRunningTask(0); // 刚启动, updated_at/events 也刚写
    markSchedulerRunning(runtime, task.id);

    (runtime as unknown as { sweepIdleRunningTasks: () => void }).sweepIdleRunningTasks();
    await tick();

    expect(getTaskById(task.id)?.status).toBe("running");
  });

  it("AO_IDLE_TIMEOUT_MS=0 → 整道闸关闭, 什么都不暂停", async () => {
    process.env.AO_IDLE_TIMEOUT_MS = "0";
    const runtime = new AgentRuntime();
    const task = makeRunningTask(60);
    markSchedulerRunning(runtime, task.id);

    (runtime as unknown as { sweepIdleRunningTasks: () => void }).sweepIdleRunningTasks();
    await tick();

    expect(getTaskById(task.id)?.status).toBe("running");
    expect(getTaskById(task.id)?.paused_reason ?? null).toBeNull();
  });
});

describe("sweepIdleRunningTasks: 豁免清单", () => {
  it("等工具审批 / 等用户对话框 (waitingUserInput) → 不暂停", async () => {
    const runtime = new AgentRuntime();
    const task = makeRunningTask(30);
    markSchedulerRunning(runtime, task.id);
    attachSession(
      runtime,
      task.id,
      stubSession({
        turnActive: false,
        waitingUserInput: true,
        lastActivityAt: Date.now() - 20 * 60_000,
      }),
    );

    (runtime as unknown as { sweepIdleRunningTasks: () => void }).sweepIdleRunningTasks();
    await tick();

    expect(getTaskById(task.id)?.status).toBe("running");
  });

  it("awaiting_owner_review=1 → 不暂停", async () => {
    const runtime = new AgentRuntime();
    const task = makeRunningTask(30);
    markSchedulerRunning(runtime, task.id);
    getDb().prepare(`UPDATE tasks SET awaiting_owner_review = 1 WHERE id = ?`).run(task.id);

    (runtime as unknown as { sweepIdleRunningTasks: () => void }).sweepIdleRunningTasks();
    await tick();

    expect(getTaskById(task.id)?.status).toBe("running");
  });

  it("metadata.waiting_child_id 非空 (等子任务) → 不暂停", async () => {
    const runtime = new AgentRuntime();
    const task = makeRunningTask(30);
    markSchedulerRunning(runtime, task.id);
    mutateTaskMetadata(task.id, (meta) => {
      meta.waiting_child_id = "child-uuid";
    });

    (runtime as unknown as { sweepIdleRunningTasks: () => void }).sweepIdleRunningTasks();
    await tick();

    expect(getTaskById(task.id)?.status).toBe("running");
  });

  it("pending_messages 非空 (已有活排队) → 不暂停", async () => {
    const runtime = new AgentRuntime();
    const task = makeRunningTask(30);
    markSchedulerRunning(runtime, task.id);
    queuePendingMessage(task.id, "下一条指令");

    (runtime as unknown as { sweepIdleRunningTasks: () => void }).sweepIdleRunningTasks();
    await tick();

    expect(getTaskById(task.id)?.status).toBe("running");
  });
});

describe("空闲自动暂停 → 下一条消息自动 resume (v536)", () => {
  it("paused_reason=idle_timeout 的任务收到消息 → 自动 resume (翻 queued + 清标记 + 消息入队)", async () => {
    const runtime = new AgentRuntime();
    const task = makeRunningTask(10);
    markSchedulerRunning(runtime, task.id);

    (runtime as unknown as { sweepIdleRunningTasks: () => void }).sweepIdleRunningTasks();
    await tick();
    expect(getTaskById(task.id)?.paused_reason).toBe(IDLE_PAUSE_REASON);

    // 挡住调度器出队后的真实启动 (runner 换 hang), 只验证入队路径.
    const scheduler = (runtime as unknown as { scheduler: TaskScheduler }).scheduler;
    (scheduler as unknown as { runner: unknown }).runner = () =>
      new Promise<void>(() => {});

    runtime.sendUserMessage(task.id, "继续干");

    const after = getTaskById(task.id);
    // resume 已触发: 任务离开 paused (enqueue 翻 queued; 同文件前序用例遗留的
    //   scheduler 心跳若恰在本断言前抢到出队, 可能已进一步翻 running —— 两者都
    //   证明 resume 发生了, 不写死单一状态防竞态假红).
    expect(["queued", "running"]).toContain(after?.status);
    // 空闲暂停标记随离开 paused 的那次 UPDATE 清空 —— 停在 paused 就还是
    //   'idle_timeout', 所以此断言同时是「自动 resume 确实发生」的判据.
    expect(after?.paused_reason ?? null).toBeNull();
    // 消息在队列里, 等 ActiveSession.resume() 排空投递.
    expect(peekPendingMessages(task.id)).toContain("继续干");
  });

  it("人工暂停 (paused_reason=NULL) 收到消息 → 只入队不 resume (不替用户解闸)", async () => {
    const runtime = new AgentRuntime();
    const task = makeRunningTask(10);
    markSchedulerRunning(runtime, task.id);
    attachSession(runtime, task.id, stubSession({ turnActive: false }));

    await runtime.pauseTask(task.id, "manual");
    expect(getTaskById(task.id)?.status).toBe("paused");
    expect(getTaskById(task.id)?.paused_reason ?? null).toBeNull();

    runtime.sendUserMessage(task.id, "先别动");

    expect(getTaskById(task.id)?.status).toBe("paused");
    expect(peekPendingMessages(task.id)).toContain("先别动");
  });
});

describe("paused_reason 生命周期", () => {
  it("离开 paused (任何非 paused 状态翻转) 自动清空", async () => {
    const runtime = new AgentRuntime();
    const task = makeRunningTask(10);
    markSchedulerRunning(runtime, task.id);

    (runtime as unknown as { sweepIdleRunningTasks: () => void }).sweepIdleRunningTasks();
    await tick();
    expect(getTaskById(task.id)?.paused_reason).toBe(IDLE_PAUSE_REASON);

    // 清空语义落在 updateTaskStatus 的「非 paused 状态内置清空」—— resume 落
    // queued / scheduler 出队落 running / 审批落 completed 都是同一笔 UPDATE.
    updateTaskStatus(task.id, "running");
    expect(getTaskById(task.id)?.paused_reason ?? null).toBeNull();
  });

  it("resumeTask 之后不再带 idle 暂停标记 (自动 resume 只会发生一次)", async () => {
    const runtime = new AgentRuntime();
    const task = makeRunningTask(10);
    markSchedulerRunning(runtime, task.id);

    (runtime as unknown as { sweepIdleRunningTasks: () => void }).sweepIdleRunningTasks();
    await tick();
    expect(getTaskById(task.id)?.status).toBe("paused");

    // 挡住调度器出队后的真实启动 (runner 换成 hang), 只验证入队路径清标记.
    const scheduler = (runtime as unknown as { scheduler: TaskScheduler }).scheduler;
    (scheduler as unknown as { runner: unknown }).runner = () => new Promise<void>(() => {});

    runtime.resumeTask(task.id, undefined, "manual_resume");
    expect(getTaskById(task.id)?.paused_reason ?? null).toBeNull();
  });

  it("手动 pause (不带 reason) 不写 paused_reason", async () => {
    const runtime = new AgentRuntime();
    const task = makeRunningTask(10);
    markSchedulerRunning(runtime, task.id);
    attachSession(runtime, task.id, stubSession({ turnActive: false }));

    await runtime.pauseTask(task.id, "manual");
    expect(getTaskById(task.id)?.status).toBe("paused");
    expect(getTaskById(task.id)?.paused_reason ?? null).toBeNull();
  });
});

describe("TaskScheduler 心跳调用注入的 idle sweeper", () => {
  it("每 tick 调一次 setIdleSweeper 注入的回调", async () => {
    process.env.AO_SCHED_TICK_MS = "10";
    const scheduler = new TaskScheduler(2);
    const spy = vi.fn();
    scheduler.setIdleSweeper(spy);
    await new Promise((r) => setTimeout(r, 200));
    expect(spy.mock.calls.length).toBeGreaterThan(0);
  });
});
