#!/usr/bin/env bash
# ao-dispatch-chain.sh — DAG 串行链一键派发
# 把 N 个任务按序串成一条链: 每环自动带上上一环的 UUID 作 --depends-on,
# 免去手工逐个调 ao-dispatch.sh + 复制粘贴 UUID 的笨重流程
# (2026-11-26 六波串行链实证: 逐个派又长又易错, --auto-complete 藏在 help 深处没人用).
#
# 用法:
#   # 形态 A: prompt 文件 / 内联文本, -t/-f 成对按序串链
#   ao-dispatch-chain.sh -p tidiao -t "波1: 调研" -f p1.md -t "波2: 实现" -f p2.md
#   ao-dispatch-chain.sh -p tidiao -t "波1" -m "内联 prompt" -t "波2" -m "..."
#
#   # 形态 B: plan md -- `## 标题` 分节, 每节正文 = 该环 prompt, 按节序串链
#   ao-dispatch-chain.sh -p tidiao --plan chain.md
#
#   # 常用开关
#   ao-dispatch-chain.sh -p tidiao --plan chain.md --auto-complete --effort high
#   ao-dispatch-chain.sh -p tidiao --plan chain.md --dry-run    # 只打印链, 不创建
#
# 链的运转机制 (平台侧, 见 src/lib/runtime/agent-runtime.ts autoStartDependents):
#   - 链首 #1 创建后立即启动 (除非 --no-start)
#   - #2..N 创建成 pending (--no-start), 上一环 completed 后平台自动 start
#   - --auto-complete 透传每一环: 完成即自动翻 completed (跳过 review 门) →
#     无人值守全链跑完; 非 DAG 项目服务端 400 AUTO_COMPLETE_REQUIRES_DAG
#   - 不带 --auto-complete: 每环停在 reviewing 等人审, approve 后下一环自动开跑
#   - 某环 failed → 下一环停在 pending 等不到上游 completed (cancel 会级联取消
#     未启动 dependents, 需平台 ≥ 7973ddc 2026-11-29, 旧实例要手动 cancel 各环)
#
# 依赖: curl, python3 (--plan 解析), 复用同目录 ao-dispatch.sh (鉴权/项目解析/POST 都在它那)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=login.sh
source "${AO_LOGIN_SH:-$SCRIPT_DIR/login.sh}"
ao_init_env
BASE_URL="${AO_BASE_URL:-${AO_DEF_BASE}}"

PROJECT_NAME=""
PROJECT_ID=""
VERSION_NAME=""
CWD=""
TAGS=""
EFFORT=""
MAX_TURNS=""
WHY=""
PLAN_FILE=""
AUTO_COMPLETE=false
NO_START=false
DRY_RUN=false

# 链数据 (四数组按下标一一对应; 只用下标访问, 不展开空数组 -- bash 3.2 + set -u 兼容)
LINK_TITLES=()   # 每环标题
LINK_BODIES=()   # 每环 prompt: 文件路径 (-f) 或内联文本 (-m) 或 plan 节临时文件
LINK_INLINE=()   # "1" = 内联文本 (-m), "0" = 文件 (-f / plan 节)
LINK_LABELS=()   # 每环 prompt 来源标签 (摘要表展示用)

die() { echo "❌ $*" >&2; exit 1; }

usage() {
  cat <<'EOF'
ao-dispatch-chain.sh — 串行链一键派发（自动 depends-on 串链）

DAG 串行链要逐个调 dispatch、手工拿上一环 UUID 传给下一环 --depends-on，又长又易错。
本命令一条命令把 N 个任务按序串成链，每环自动依赖上一环。

两种输入形态（二选一）:
  A) -t/-f 或 -t/-m 成对出现，按出现顺序串链
  B) --plan chain.md — 一个 md 文件用 `## 标题` 分节，每节正文 = 该环 prompt，按节序串链

必选:
  -p, --project NAME       项目名（或 --project-id UUID；链式多任务派发要求显式给项目）

形态 A（成对）:
  -t, --title TEXT         开新一环，标题
  -f, --message-file FILE  当前环 prompt 文件
  -m, --message TEXT       当前环 prompt 内联文本

形态 B:
      --plan FILE          plan md：`## 标题` 分节，节正文 = 该环 prompt

可选（透传给每一环）:
  -v, --version NAME       版本名（默认项目 current_version）
      --project-id UUID    直接用项目 ID（跳过名称查询）
      --cwd PATH           任务工作目录
      --effort LEVEL       low/medium/high/xhigh/max
      --max-turns N        最大 turn 数
      --tags TAGS          逗号分隔标签
      --why TEXT           派发价值（透传每一环；链式批量不在每环重复弹反思提示）
      --auto-complete      完成即自动放行 dependents（reviewing 瞬间自动翻 completed，
                          跳过 review 门），适合无人值守链。仅 DAG 项目可用，
                          非 DAG 项目服务端 400 AUTO_COMPLETE_REQUIRES_DAG
      --no-start           链首也不自动启动（整链保持 pending，手动 start 链首后全链自走）
      --dry-run            只打印将创建的链（校验项目解析 + 鉴权），不创建任何任务
      --base URL           平台地址（默认 http://localhost:13000，可用 AO_BASE_URL 覆盖）
      --email EMAIL        登录邮箱（默认取 AO_EMAIL）
      --password PASS      登录密码（默认取 AO_PASSWORD）
  -h, --help               帮助

示例:
  # 三波串行链（prompt 文件形态），全链无人值守
  ao dispatch-chain -p tidiao -t "波1: 调研" -f p1.md -t "波2: 实现" -f p2.md \
    -t "波3: 验证" -f p3.md --auto-complete

  # plan md 形态 + 预检
  ao dispatch-chain -p tidiao --plan chain.md --dry-run
  ao dispatch-chain -p tidiao --plan chain.md --auto-complete --effort high

失败行为:
  某环失败 → 立即停止，打印已建各环（UUID + 标题 + 依赖）+ 失败环 + 未建环。
  不回滚已建任务，留给用户决策；修复后可用 ao dispatch --depends-on <最后UUID> 续链。
EOF
  exit 0
}

# --- 参数解析 ---
while [[ $# -gt 0 ]]; do
  case "$1" in
    -p|--project)      PROJECT_NAME="$2"; shift 2 ;;
    --project-id)      PROJECT_ID="$2"; shift 2 ;;
    -v|--version)      VERSION_NAME="$2"; shift 2 ;;
    --cwd)             CWD="$2"; shift 2 ;;
    -t|--title)        LINK_TITLES+=("$2"); LINK_BODIES+=(""); LINK_INLINE+=(""); LINK_LABELS+=("")
                       shift 2 ;;
    -f|--message-file) if (( ${#LINK_TITLES[@]} == 0 )); then die "参数顺序错: -f 前面要先有 -t（每环 = -t 标题 + -f/-m prompt）"; fi
                       if [[ -n "${LINK_BODIES[${#LINK_TITLES[@]}-1]}" ]]; then die "第 ${#LINK_TITLES[@]} 环已有 prompt（-f/-m 只能配一次）"; fi
                       [[ -f "$2" && -r "$2" ]] || die "prompt 文件不存在或不可读: $2"
                       LINK_BODIES[${#LINK_TITLES[@]}-1]="$2"
                       LINK_INLINE[${#LINK_TITLES[@]}-1]="0"
                       LINK_LABELS[${#LINK_TITLES[@]}-1]="$2"
                       shift 2 ;;
    -m|--message)      if (( ${#LINK_TITLES[@]} == 0 )); then die "参数顺序错: -m 前面要先有 -t（每环 = -t 标题 + -f/-m prompt）"; fi
                       if [[ -n "${LINK_BODIES[${#LINK_TITLES[@]}-1]}" ]]; then die "第 ${#LINK_TITLES[@]} 环已有 prompt（-f/-m 只能配一次）"; fi
                       LINK_BODIES[${#LINK_TITLES[@]}-1]="$2"
                       LINK_INLINE[${#LINK_TITLES[@]}-1]="1"
                       shift 2 ;;
    --plan)            PLAN_FILE="$2"; shift 2 ;;
    --effort)          EFFORT="$2"; shift 2 ;;
    --max-turns)       MAX_TURNS="$2"; shift 2 ;;
    --tags)            TAGS="$2"; shift 2 ;;
    --why)             WHY="$2"; shift 2 ;;
    --auto-complete)   AUTO_COMPLETE=true; shift ;;
    --no-start)        NO_START=true; shift ;;
    --dry-run)         DRY_RUN=true; shift ;;
    --base)            BASE_URL="$2"; shift 2 ;;
    --email)           AO_EMAIL_ARG="$2"; shift 2 ;;
    --password)        AO_PASS_ARG="$2"; shift 2 ;;
    -h|--help)         usage ;;
    *) die "未知参数: $1（-h 看用法）" ;;
  esac
done

# --- 输入形态校验 ---
if [[ -n "$PLAN_FILE" && ${#LINK_TITLES[@]} -gt 0 ]]; then
  die "--plan 和 -t/-f 成对形态二选一，不要混用"
fi

if [[ -n "$PLAN_FILE" ]]; then
  [[ -f "$PLAN_FILE" ]] || die "plan 文件不存在: $PLAN_FILE"
  TMP_DIR="$(mktemp -d -t ao-dispatch-chain.XXXXXX)"
  trap 'rm -rf "${TMP_DIR:-}"' EXIT
  # python 解析 plan md → 每节正文落临时文件, stdout 吐 TSV (标题\t文件路径);
  # 失败 (无分节 / 空节 / 空标题) 时 python 已打中文错误到 stderr, 这里直接退出
  PLAN_TSV="$(python3 - "$PLAN_FILE" "$TMP_DIR" <<'PYEOF'
import os, re, sys

plan_path, out_dir = sys.argv[1], sys.argv[2]
with open(plan_path, encoding="utf-8") as fh:
    text = fh.read()

# 按行扫: ^## 标题 开新节, 节正文 = 到下一个 ## 之前的所有行;
# 第一个 ## 之前的行 (文件大标题 / 引言) 与 ### 子标题都留在正文里, 不当节
sections = []   # [title, [body lines]]
cur = None
for line in text.splitlines():
    m = re.match(r"^##[ \t]+(.*?)[ \t]*$", line)
    if m:
        cur = [m.group(1), []]
        sections.append(cur)
    elif cur is not None:
        cur[1].append(line)

if not sections:
    print("❌ plan 文件里没找到任何 `## 标题` 分节: %s" % plan_path, file=sys.stderr)
    sys.exit(3)

for idx, (title, lines) in enumerate(sections, 1):
    body = "\n".join(lines).strip()
    title = title.replace("\t", " ").strip()
    if not title:
        print("❌ plan 第 %d 节标题为空" % idx, file=sys.stderr)
        sys.exit(3)
    if not body:
        print("❌ plan 第 %d 节「%s」正文为空 (每节正文 = 该环任务 prompt)" % (idx, title), file=sys.stderr)
        sys.exit(3)
    path = os.path.join(out_dir, "link-%02d.md" % idx)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(body)
    print("%s\t%s" % (title, path))
PYEOF
)" || exit 1
  plan_idx=0
  while IFS=$'\t' read -r ptitle pfile; do
    plan_idx=$((plan_idx + 1))
    LINK_TITLES+=("$ptitle"); LINK_BODIES+=("$pfile"); LINK_INLINE+=("0")
    LINK_LABELS+=("$PLAN_FILE 第 ${plan_idx} 节")
  done <<< "$PLAN_TSV"
fi

LINK_COUNT=${#LINK_TITLES[@]}
if (( LINK_COUNT == 0 )); then
  die "至少要一环: 给 -t 标题 + -f/-m prompt（成对, 可多组）, 或 --plan chain.md"
fi
for ((i = 0; i < LINK_COUNT; i++)); do
  if [[ -z "${LINK_BODIES[$i]}" ]]; then
    die "第 $((i + 1)) 环「${LINK_TITLES[$i]}」缺 prompt（-f 文件 或 -m 文本）"
  fi
done
if [[ -z "$PROJECT_NAME" && -z "$PROJECT_ID" ]]; then
  die "缺项目: -p/--project 或 --project-id（链式多任务派发要求显式指定, 不走环境变量继承）"
fi

# --- 每环 prompt 来源标签（摘要表用）---
body_label() {
  if [[ "${LINK_INLINE[$1]}" == "1" ]]; then
    echo "内联 ${#LINK_BODIES[$1]} 字"
  else
    echo "${LINK_LABELS[$1]}"
  fi
}

# --- 组装单环透传给 ao-dispatch.sh 的公共参数 ---
#   不含 -t/-f/-m/--depends-on/--no-start (那些每环不同)。
#   COMMON_ARGS 至少含项目参数, 所以下面 "${COMMON_ARGS[@]}" 展开永不为空
#   （bash 3.2 + set -u 下展开空数组会报 unbound variable, 这里从根上避开）。
common_args() {
  COMMON_ARGS=()
  if [[ -n "$PROJECT_ID" ]]; then
    COMMON_ARGS+=(--project-id "$PROJECT_ID")
  else
    COMMON_ARGS+=(-p "$PROJECT_NAME")
  fi
  [[ -n "$VERSION_NAME" ]] && COMMON_ARGS+=(--version "$VERSION_NAME")
  [[ -n "$CWD" ]] && COMMON_ARGS+=(--cwd "$CWD")
  [[ -n "$TAGS" ]] && COMMON_ARGS+=(--tags "$TAGS")
  [[ -n "$EFFORT" ]] && COMMON_ARGS+=(--effort "$EFFORT")
  [[ -n "$MAX_TURNS" ]] && COMMON_ARGS+=(--max-turns "$MAX_TURNS")
  [[ -n "$WHY" ]] && COMMON_ARGS+=(--why "$WHY")
  [[ "$AUTO_COMPLETE" == "true" ]] && COMMON_ARGS+=(--auto-complete)
  [[ -n "${AO_EMAIL_ARG:-}" ]] && COMMON_ARGS+=(--email "$AO_EMAIL_ARG")
  [[ -n "${AO_PASS_ARG:-}" ]] && COMMON_ARGS+=(--password "$AO_PASS_ARG")
  return 0
}

# --- 打印链表 ---
#   参数: 模式 ("created" = 已建, 读 CREATED_*; "planned" = 将建, 读 LINK_*)
print_chain_table() {
  local mode="$1" n short dep
  echo
  if [[ "$mode" == "created" ]]; then
    echo "🔗 链摘要（已建 ${#CREATED_UUIDS[@]} 环）:"
    echo "  #   UUID      依赖      标题"
    for ((i = 0; i < ${#CREATED_UUIDS[@]}; i++)); do
      n=$((i + 1)); short="${CREATED_UUIDS[$i]:0:8}"
      if (( i == 0 )); then dep="-"; else dep="${CREATED_UUIDS[$((i - 1))]:0:8}"; fi
      printf "  #%-2s %-9s %-9s %s\n" "$n" "$short" "$dep" "${CREATED_TITLES[$i]}"
      printf "      链接: %s/#/tasks/%s\n" "$BASE_URL" "${CREATED_UUIDS[$i]}"
    done
  else
    echo "🔗 将创建的链（$LINK_COUNT 环）:"
    for ((i = 0; i < LINK_COUNT; i++)); do
      n=$((i + 1))
      if (( i == 0 )); then
        if [[ "$NO_START" == "true" ]]; then
          echo "  #1  ${LINK_TITLES[$i]}  ← 链首（--no-start: 保持 pending, 手动 start 后全链自走）"
        else
          echo "  #1  ${LINK_TITLES[$i]}  ← 链首（创建后自动启动）"
        fi
      else
        echo "  #$n  ${LINK_TITLES[$i]}  ← depends_on #${i}（上一环 completed 后平台自动 start）"
      fi
      echo "        prompt: $(body_label "$i")"
    done
  fi
}

# --- 失败报告: 停在哪环 + 已建哪些 + 未建哪些 + 续链提示 ---
#   参数1 = 失败环下标（0 起）; 参数2 = 该环若已建出的 UUID（创建成功但启动失败时非空）
report_failure() {
  local failed_idx="$1" failed_uuid="$2" i last
  if [[ -n "$failed_uuid" ]]; then
    CREATED_UUIDS+=("$failed_uuid"); CREATED_TITLES+=("${LINK_TITLES[$failed_idx]}")
  fi
  print_chain_table created
  echo
  echo "❌ 第 $((failed_idx + 1)) 环失败「${LINK_TITLES[$failed_idx]}」, 链已停止（已建任务保留, 不回滚）"
  local remain=$((LINK_COUNT - failed_idx - 1))
  if (( remain > 0 )); then
    echo "   未创建的 $remain 环:"
    for ((i = failed_idx + 1; i < LINK_COUNT; i++)); do
      echo "     #$((i + 1))  ${LINK_TITLES[$i]}"
    done
  fi
  if (( ${#CREATED_UUIDS[@]} > 0 )); then
    last="${CREATED_UUIDS[${#CREATED_UUIDS[@]}-1]}"
    echo "   续链提示: 修复问题后 ao dispatch -p ${PROJECT_NAME:-<project-id>} -t \"<标题>\" -f <prompt> --depends-on $last"
  fi
}

# --- dry-run: 借 ao-dispatch.sh --dry-run 校验项目解析 + 鉴权（只 GET 不 POST），再打印链 ---
if [[ "$DRY_RUN" == "true" ]]; then
  common_args
  DRY_ARGS=("${COMMON_ARGS[@]}" -t "${LINK_TITLES[0]}")
  if [[ "${LINK_INLINE[0]}" == "1" ]]; then
    DRY_ARGS+=(-m "${LINK_BODIES[0]}")
  else
    DRY_ARGS+=(-f "${LINK_BODIES[0]}")
  fi
  DRY_OUT="$(bash "$SCRIPT_DIR/ao-dispatch.sh" "${DRY_ARGS[@]}" --dry-run 2>&1)" || {
    echo "$DRY_OUT" >&2
    die "dry-run 预检失败（上面是 ao-dispatch.sh 的错误细节, 未创建任何任务）"
  }
  echo "🧪 dry-run（校验通过, 未创建任何任务）"
  printf '%s\n' "$DRY_OUT" | grep -E '^   (project_id|version_id):' || true
  {
    echo "   auto_complete: $AUTO_COMPLETE  no_start: $NO_START"
    [[ -n "$EFFORT" ]] && echo "   effort: $EFFORT"
    [[ -n "$MAX_TURNS" ]] && echo "   max_turns: $MAX_TURNS"
    [[ -n "$WHY" ]] && echo "   why: $WHY"
    [[ -n "$TAGS" ]] && echo "   tags: $TAGS"
    [[ -n "$CWD" ]] && echo "   cwd: $CWD"
  } || true
  print_chain_table planned
  exit 0
fi

# --- 真实派发 ---
# 链式批量派发不在每一环重复弹 ao-dispatch.sh 的 D10 反思提示（要记录价值就显式 --why 一次,
# 透传每一环）; --why 已给时 ao-dispatch.sh 本来就不弹, 无需这个开关
if [[ -z "$WHY" ]]; then
  export AO_DISPATCH_SKIP_WHY_PROMPT=1
fi

CREATED_UUIDS=()
CREATED_TITLES=()
PREV_UUID=""
for ((i = 0; i < LINK_COUNT; i++)); do
  title="${LINK_TITLES[$i]}"
  echo "🔗 [$((i + 1))/$LINK_COUNT] 派发: $title"
  common_args
  LINK_ARGS=("${COMMON_ARGS[@]}" -t "$title")
  if [[ "${LINK_INLINE[$i]}" == "1" ]]; then
    LINK_ARGS+=(-m "${LINK_BODIES[$i]}")
  else
    LINK_ARGS+=(-f "${LINK_BODIES[$i]}")
  fi
  if (( i > 0 )) || [[ "$NO_START" == "true" ]]; then
    LINK_ARGS+=(--no-start)   # 非链首保持 pending 等上一环; --no-start 则全链 pending
  fi
  [[ -n "$PREV_UUID" ]] && LINK_ARGS+=(--depends-on "$PREV_UUID")

  # set -e 下要拿到非零退出码继续走失败报告, 临时关掉（ao-dispatch.sh 的错误细节已并进 LINK_OUT）
  set +e
  LINK_OUT="$(bash "$SCRIPT_DIR/ao-dispatch.sh" "${LINK_ARGS[@]}" 2>&1)"
  LINK_RC=$?
  set -e

  # 成败都先试着解析 UUID —— 创建成功但启动失败时任务已建出, 也要进摘要
  # （|| true 防 pipefail: 没匹配行时 sed 空输出, 不能让命令替换的非零状态触发 set -e）
  uuid="$(printf '%s\n' "$LINK_OUT" | sed -n 's/^✅ 任务已创建: \([0-9a-fA-F-]\{36\}\).*$/\1/p' || true)"
  if (( LINK_RC != 0 )); then
    echo "$LINK_OUT" >&2
    report_failure "$i" "$uuid"
    exit 1
  fi
  if [[ -z "$uuid" ]]; then
    echo "❌ 第 $((i + 1)) 环派发命令返回成功, 但解析不到任务 UUID（ao-dispatch.sh 输出格式变了?）" >&2
    echo "   --- ao-dispatch.sh 输出 ---" >&2
    echo "$LINK_OUT" >&2
    report_failure "$i" ""
    exit 1
  fi

  CREATED_UUIDS+=("$uuid"); CREATED_TITLES+=("$title")
  if [[ -n "$PREV_UUID" ]]; then
    echo "   ✅ ${uuid:0:8} 已创建（依赖 ${PREV_UUID:0:8}, pending 等上一环 completed）"
  else
    echo "   ✅ ${uuid:0:8} 已创建（链首）"
  fi
  PREV_UUID="$uuid"
done

print_chain_table created
if [[ "$AUTO_COMPLETE" == "true" ]]; then
  echo "🚀 无人值守链已点火（--auto-complete: 每环完成即自动翻 completed, 放行下一环）"
else
  echo "👀 每环完成后停在 reviewing 等人审, approve 后下一环自动开跑（无人值守请加 --auto-complete）"
fi
