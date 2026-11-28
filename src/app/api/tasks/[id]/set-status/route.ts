// POST /api/tasks/[id]/set-status - 状态后门: 手动把任务切到任意状态
//
// 与 lifecycle action 端点 (start/pause/cancel/...) 的分工:
//   action 端点 = 执行动作 (起 agent / 杀进程 / 走审核流), 附带正确的状态迁移.
//   本端点   = 纯状态改写, 不启动也不终止任何 agent 进程.
//
// 适用: 状态与事实脱节的任务 (如素材容器 task 实际已完工但停在 pending)、
//   清理僵尸状态、看板拖拽中无 action 映射的组合兜底.
//
// 衍生字段 (向后兼容, 已有值不覆盖):
//   → completed / failed: completed_at 为空则补 now
//   → running:            started_at  为空则补 now
//   → cancelled:          级联取消依赖它的未启动任务 (pending/queued, 同 cancel 端点口径)
//   离开 queued:          queued_reason 由 updateTaskStatus 内置清空.
//
// 风险提示 (response.warning): 源状态是 running/verifying 时, 直接改状态
//   不会停止正在跑的 agent 进程 (那是 cancel/pause 的职责) — 前端据此提示确认.

import { NextRequest, NextResponse } from "next/server";
import { getTaskById, updateTaskStatus } from "@/lib/db/tasks";
import { getRuntime } from "@/lib/runtime/agent-runtime";
import type { TaskStatus } from "@/lib/runtime/types";

// 后门允许写入的目标状态. rejected 是历史遗留 (不再写新值), 后门也不放行.
const SETTABLE_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "queued",
  "running",
  "paused",
  "reviewing",
  "verifying",
  "await_user",
  "completed",
  "failed",
  "cancelled",
]);

function nowStamp(): string {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const userId = request.headers.get("x-user-id");
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const { id } = await params;
  const task = getTaskById(id, userId);
  if (!task) {
    return NextResponse.json({ error: "Task not found" }, { status: 404 });
  }

  let body: { status?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const status = body.status;
  if (typeof status !== "string" || !SETTABLE_STATUSES.has(status)) {
    return NextResponse.json(
      {
        error: `invalid status "${String(status)}"; allowed: ${[...SETTABLE_STATUSES].join(", ")}`,
      },
      { status: 400 }
    );
  }

  if (task.status === status) {
    return NextResponse.json(
      { error: `task is already ${status}` },
      { status: 409 }
    );
  }

  // 衍生时间戳: 只补缺, 不覆盖既有值.
  const extra: { started_at?: string; completed_at?: string } = {};
  if (status === "running" && !task.started_at) {
    extra.started_at = nowStamp();
  }
  if ((status === "completed" || status === "failed") && !task.completed_at) {
    extra.completed_at = nowStamp();
  }

  const warnings: string[] = [];
  if (task.status === "running" || task.status === "verifying") {
    warnings.push(
      "源状态是运行中: 直接改状态不会停止 agent 进程, 需要停止请用取消/暂停"
    );
  }

  const updated = updateTaskStatus(id, status as TaskStatus, extra);
  if (!updated) {
    return NextResponse.json({ error: "update failed" }, { status: 500 });
  }

  // 级联: 后门把任务改成 cancelled 时, 依赖它的未启动任务 (pending/queued) 同样
  //   永远等不到上游 completed (areDependenciesMet 只认 completed) → 看板僵尸.
  //   与 cancel 端点同口径一并级联 (菱形不连坐 / paused 不动 / 防环都在
  //   AgentRuntime.cascadeCancelDependents 内). 状态已写成功, 级联失败只 warn
  //   不回 500 —— 否则 UI 会误以为改状态失败.
  if (status === "cancelled") {
    try {
      await getRuntime().cascadeCancelDependents(id, "manual");
    } catch (err) {
      console.warn(`[set-status] 级联取消依赖任务失败 (task ${id}):`, err);
    }
  }

  return NextResponse.json({ ok: true, task: updated, warnings });
}
