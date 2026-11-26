// POST /api/projects/[id]/overview-dispatch
//   概览「选中句子 + 备注」派发闭环: 概览页选中的一句话 + 用户备注 → 组装成任务
//   派发给该项目. prompt 内含「任务收尾回写概览」硬指令, agent 用 owner 的
//   AO_TOKEN curl 概览 API 完成闭环 (buildEnv 已注入 token, deploy-guard 不拦 curl).
//
// 设计要点:
//   - 概览全文由服务端现读 DB (getProjectOverview), 不信任前端副本 —— 保证
//     agent 拿到的上下文是最新版.
//   - quote/note 有硬上限 (2000/4000 字符), 超限 400 拒绝不截断 —— 截断会让
//     agent 拿到半句话, 与 overview PUT「不截断」同哲学.
//   - autoApprove=true / effort=high / maxTurns=200 / tags=["overview-note"],
//     同 requirements auto-dispatch 口径; type=null 避免污染 dev 统计.
//   - 创建后 mutateTaskMetadata 记 source_overview={quote,note,dispatched_at}
//     追溯 (写失败只 warn 不阻断, 与 POST /api/tasks 的 metadata 容错同款).
//   - startTask 失败不阻塞响应 (201 + started=false), task 已落库可手动 start.
//   - owner 隔离: 跨 owner / 不存在返 404 (不泄露存在性).

import { NextRequest, NextResponse } from "next/server";
import { requireExistingUser } from "@/lib/auth-user-exists";
import { getProjectById } from "@/lib/db/projects";
import { getProjectOverview } from "@/lib/db/project-overview";
import { getRuntime } from "@/lib/runtime/agent-runtime";
import { getTaskById, mutateTaskMetadata } from "@/lib/db/tasks";
import { checkUserQuota } from "@/lib/db/users";
import { AVAILABLE_TOOLS } from "@/lib/constants";
import type { TaskDefinition } from "@/lib/runtime/types";

type Params = { params: Promise<{ id: string }> };

const MAX_QUOTE_CHARS = 2000;
const MAX_NOTE_CHARS = 4000;
const OVERVIEW_TAG = "overview-note";

/** 回写指令里的 base URL. 与 completion-notify 同约定. */
function resolveBaseUrl(): string {
  return process.env.ORCHESTRATOR_PUBLIC_BASE_URL || "http://localhost:13000";
}

/**
 * 功能: 组装概览备注任务的 prompt (概览全文 + 选中句 + 备注 + 回写硬指令).
 * 关注点: 回写命令必须逐字可复制 (agent 直接粘贴执行), 不让 agent 自己拼
 * shell 引号 —— md 里的引号/反引号必炸, 所以 JSON body 用 python3 组.
 */
export function buildOverviewDispatchPrompt(
  projectId: string,
  overviewMd: string,
  quote: string,
  note: string,
  baseUrl: string
): string {
  return [
    `[overview-note] 本任务由项目概览看板「选中句子 + 备注」触发 (project_id=${projectId}).`,
    "",
    "== 项目概览全文（派发时快照，回写前请先 GET 最新版） ==",
    "",
    overviewMd,
    "",
    "== 用户选中的原句 ==",
    quote,
    "",
    "== 用户备注 / 回答 ==",
    note,
    "（可能是执行指令，也可能是对概览中某个待办/问题的回答 —— 结合上下文判断，以备注为准。）",
    "",
    "== 你要做的事 ==",
    "1. 按选中的原句 + 备注/回答完成实际动作（答问题 / 改状态 / 推进对应工作）。",
    "2. 【硬性收尾，不做完不许结束】结束前必须把结论整合回项目概览（只做必要增量更新，不整段重写、不动概览里的凭据区）：",
    `   # ① 读最新概览`,
    `   curl -s -H "Authorization: Bearer $AO_TOKEN" ${baseUrl}/api/projects/${projectId}/overview`,
    `   # ② 在返回的 markdown 基础上修改/追加你的结论，结果存到 /tmp/ov-new.md`,
    `   #    回写前先 wc -c /tmp/ov-new.md 检查 —— 上限 65536 字节，超限精简你新增的部分，绝不截断原有内容`,
    `   # ③ 组 JSON body（不要手拼 shell 引号）再 PUT 回写：`,
    `   python3 -c 'import json,sys;print(json.dumps({"markdown":open(sys.argv[1],encoding="utf-8").read()},ensure_ascii=False))' /tmp/ov-new.md > /tmp/ov-body.json`,
    `   curl -s -X PUT -H "Authorization: Bearer $AO_TOKEN" -H "Content-Type: application/json" --data @/tmp/ov-body.json ${baseUrl}/api/projects/${projectId}/overview`,
    `   # 若响应 exists=false = 概览已被删除，跳过回写并在结论里说明。`,
    "3. 回本任务提交结论：改了概览哪几行 + 还需用户拍板的事。",
  ].join("\n");
}

/**
 * 功能: 生成任务标题. 备注首行 ≥4 字用备注, 否则退化用选句摘要.
 * 关注点: 避免「概览备注：好」这类无信息标题.
 */
export function buildDispatchTitle(quote: string, note: string): string {
  const head = note.trim().split("\n")[0].trim();
  const seed =
    head.length >= 4 ? head : quote.trim().replace(/\s+/g, " ");
  return `概览备注：${seed.slice(0, 60)}`.slice(0, 200);
}

export async function POST(request: NextRequest, { params }: Params) {
  const userId = request.headers.get("x-user-id");
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const notFoundUser = requireExistingUser(userId);
  if (notFoundUser) return notFoundUser;

  const { id } = await params;
  const project = getProjectById(id, userId);
  if (!project) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  let body: { quote?: unknown; note?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const quote = typeof body.quote === "string" ? body.quote.trim() : "";
  if (!quote) {
    return NextResponse.json(
      { error: "quote is required", code: "QUOTE_REQUIRED" },
      { status: 400 }
    );
  }
  const note = typeof body.note === "string" ? body.note.trim() : "";
  if (!note) {
    return NextResponse.json(
      { error: "note is required", code: "NOTE_REQUIRED" },
      { status: 400 }
    );
  }
  if (quote.length > MAX_QUOTE_CHARS) {
    return NextResponse.json(
      { error: `quote 超过 ${MAX_QUOTE_CHARS} 字符上限，请缩短后重试`, code: "QUOTE_TOO_LONG" },
      { status: 400 }
    );
  }
  if (note.length > MAX_NOTE_CHARS) {
    return NextResponse.json(
      { error: `note 超过 ${MAX_NOTE_CHARS} 字符上限，请缩短后重试`, code: "NOTE_TOO_LONG" },
      { status: 400 }
    );
  }

  const overview = getProjectOverview(id);
  if (!overview) {
    return NextResponse.json(
      { error: "项目概览不存在或已被删除，请刷新后重试", code: "OVERVIEW_NOT_FOUND" },
      { status: 404 }
    );
  }

  // quota 拦截 — 与 POST /api/tasks 入口同套判据.
  const quota = checkUserQuota(userId);
  if (!quota.allowed) {
    return NextResponse.json(
      {
        error: quota.detail ?? "quota blocked",
        code: "QUOTA_BLOCKED",
        reason: quota.reason,
        quota,
      },
      { status: 403 }
    );
  }

  const def: TaskDefinition = {
    title: buildDispatchTitle(quote, note),
    prompt: buildOverviewDispatchPrompt(id, overview.markdown, quote, note, resolveBaseUrl()),
    type: null,
    effort: "high",
    auto_approve: true,
    maxTurns: 200,
    allowedTools: [...AVAILABLE_TOOLS],
    tags: [OVERVIEW_TAG],
    project_id: id,
    version_id: null,
    dispatched_by_task_id: null,
  };

  try {
    const task = getRuntime().createTask(def);

    // 来源追溯: quote/note 快照进 metadata. 写失败只 warn 不阻断 (与 tasks/route.ts 同款容错).
    try {
      mutateTaskMetadata(task.id, (meta) => {
        meta.source_overview = {
          quote,
          note,
          dispatched_at: new Date().toISOString(),
        };
        return true;
      });
    } catch (metaErr) {
      console.warn(
        `[overview-dispatch] metadata write failed for ${task.id}: ${(metaErr as Error).message}`
      );
    }

    // 立即启动. 失败不抛 (task 已存在), started=false 让前端提示手动启动.
    let started = false;
    let startedStatus: string | null = task.status;
    try {
      getRuntime().startTask(task.id, undefined, "overview_dispatch");
      const refreshed = getTaskById(task.id, userId);
      startedStatus = refreshed?.status ?? task.status;
      started = true;
    } catch (startErr) {
      started = false;
      console.warn(
        `[overview-dispatch] task created but start failed: ${task.id} - ${(startErr as Error).message}`
      );
    }

    return NextResponse.json(
      {
        task: { id: task.id, title: task.title, status: startedStatus, type: task.type },
        started,
        project_id: id,
      },
      { status: 201 }
    );
  } catch (err: any) {
    const code = (err as { code?: string })?.code;
    if (
      code &&
      [
        "PROJECT_REQUIRED",
        "PROJECT_NOT_FOUND",
        "VERSION_NOT_FOUND",
        "VERSION_PROJECT_MISMATCH",
        "DISPATCHER_NOT_FOUND",
        "REQUIREMENT_NOT_FOUND",
        "REQUIREMENT_CLOSED",
      ].includes(code)
    ) {
      return NextResponse.json(
        { error: (err as Error).message, code },
        { status: 400 }
      );
    }
    throw err;
  }
}
