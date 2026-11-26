# 同步 ao-dev 可外放更新到 Tidiao（2026-11 批次）

**一句话总览**：Tidiao = ao-dev 2026-11-06 快照 + 全仓 i18n 化，无共同 git 历史（`git cat-file` 互不识别）→ 不能 cherry-pick，需逐 commit 手工移植并把 UI 文案适配成 vue-i18n 双语。

## 背景与判据

- fork 点：ao-dev `2026-11-06`（Tidiao v0.1.0）。可外放候选 = 之后 ao-dev 平台层（src/ spa/ scripts/）commit。
- **外放判据**：平台通用功能/修复；不含内部凭据、内部实例（wsl/pulu/mac）绑定、内部业务项目数据。
- **i18n 红线**：所有新 UI 字符串必须走 vue-i18n，zh-CN + en-US 双份；`spa/src/i18n/i18n.test.ts` key 一致性测试兜底。

## 移植清单（5 波串行 task）

### Wave A · 后端传输层（无 i18n 负担，~1250 行）
| ao-dev commit | 内容 | 量 |
|---|---|---|
| 950dd14c | fix: 聊天历史乱序 — v4 uuid 反算假时间戳，DB follow-up 全排最前 | +107 |
| 1420c9b2 | fix: R262 SSE 心跳看门狗 — 半开连接盲区自愈 | +303 |
| 3b4558d1 | fix(scheduler): 低频心跳兜底 mem-guard 卡死队列 + 恢复沿清 queued_reason | +162 |
| f4b8c414 + efacf05e + ae063af4 | fix(goal-grader): JSON 别名/截断 salvage/error_max_turns 重试 | +292 |
| 25f50595 | perf: 分类视图数据源换 /api/tasks/page 精简投影 + MAX_LIMIT 500 | +69 |
| c6d8e6e1 | fix: monster-math 路由 MIME 表补 .pdf（Tidiao 同缺，已核实） | +1 |

### Wave B · 聊天会话域（~730 行，i18n）
| ao-dev commit | 内容 | 量 |
|---|---|---|
| 55882835 | 聊天模型下拉改选 LLM 配置（llm_config_id）— 修只换名不换端点报「没有这个模型」 | +372 |
| 0abe95b3 | feat(chat): 会话收藏入口 — 列表行 ★ + 操作栏 ★ + 分页接口带 is_favorite | +359 |

### Wave C · 任务看板域（~1100 行，i18n）
| ao-dev commit | 内容 | 量 |
|---|---|---|
| cbb340b1 | feat: 任务状态后门 set-status + 看板任意列可拖 | +484 |
| c6fd8f2c | feat(tasks): run_at 一次性定时执行 — 到点自动 start（v533 schema） | +458 |
| 4bb984f9 | feat(spa): 分类下拉「＋ 新建分类」内联创建 | +61 |
| 65e4a628 | 任务详情面包屑短哈希变复制任务链接入口 | +73 |
| 199fa491 + 8fd9cda6 | fix(spa): SSE 回放状态去抖/不落地，治闪烁（R258/R259，后者部分回退前者，净 ~+55） | 净+55 |

### Wave D · LLM 套餐余量圈 R260 全系列（~1300 行，i18n）
按最终态移植（236c177c → 5c09c9bf → eb643372 → 340c81c6 → e02050e6 → f1d1fff0 迭代合并）：
顶栏 LLM 套餐余量显示（GLM/MiniMax 计量型 + DeepSeek 余额型），`src/lib/llm-quota.ts` + `spa/src/api/llm-quota.ts` + `spa/src/components/LlmQuotaRings.vue` + `src/app/api/user/llm-quota/` + settings/llm-configs 扩展。

### Wave E · 侧栏导航 + 概览派发 + MCP 裁剪 + 说人话（~1700 行，i18n）
| ao-dev commit | 内容 | 量 |
|---|---|---|
| 555cb9c7 | SPA 侧栏: 项目导航快速筛选 + 版本数据即时同步 | +242 |
| 03a4e412 | SPA 标签栏移动端导航条 HistoryNav（≤1023px 显示） | +224 |
| 977c5850 | feat(overview): 概览选句派发闭环 — 选中一句话直接派任务，办完回写看板 | +866 |
| 324d2055 | agent MCP server 按项目裁剪（agent_mcp_disabled_servers） | +406 |
| cb6e0cab | feat(plain-summary): 任务收尾必说人话 — 全 surface 审计补缺 | +193 |

## 不外放清单（含理由）

| ao-dev commit | 理由 |
|---|---|
| sandbox 全系（35bf477f…8bf4e44c 15+ commits） | 与内部项目（skill-products 归属/概览数据）强耦合；引入 three/cannon 重依赖；仍在高频迭代未定型 |
| faa2b86a 概览多实例同步 | wsl/pulu/mac 实例绑定，纯内部运维 |
| bab5c7b4 air 502 lanproxy 修复 | 内网 infra 专属 |
| 5e263152 看板 sandbox iframe CSP | Tidiao 无 sandbox 页，不适用 |
| 45920382 恢复 /:projectId/board 路由 | Tidiao 路由已有该入口（router/index.ts:275），无需移植 |
| bed592ab task-link.sh bash 3.2 修复 | Tidiao 未随仓发 task-link.sh |

## 每波验收标准（硬性）

1. `cd spa && npx vitest run` 相关测试通过；**构建必须显式看 exit code**（`ec=$?`），管道接 tail 会吃掉失败
2. 新 UI 字符串 zh-CN/en-US 双份 locale key（漏写被 i18n.test.ts 拦）
3. 表单/弹窗用封装组件（ConfirmDialog/Toast/Select/Input/Button），禁原生 alert/confirm/select
4. commit 首行 `feat|fix(scope): ...` + 尾部撤销命令；push 由主任务统一执行
5. 同步更新对应 `docs/usage/*.md`（若该功能在 ao-dev 有 usage 文档段）

## 状态（2026-11-26 全部落地，26 个移植 commit）

- [x] Wave A · 后端传输层 8 项 → 9 commit（补携清单外依赖 ecd8cc6e grader 沙盒，a4381fb）
- [x] Wave B · 聊天会话域 2 项 → 2 commit（e54baa2 llm_config_id / 12ca048 会话收藏）
- [x] Wave C · 任务看板域 6 项 → 6 commit（2e0f07a v533 run_at / 9fe98ce set-status+列拖拽 等）
- [x] Wave D · LLM 余量圈 R260 → 3 commit（d108183 后端 / 49532c2 SPA / 6872e7b DeepSeek 余额型）
- [x] Wave E1 · 侧栏筛选 / HistoryNav / 说人话 → 3 commit（0f2335b / 9f6f9cf / c6b7a45）
- [x] Wave E2 · 概览选句派发 / MCP 裁剪 → 3 commit（9bbf038 / 19f2672 / 2c9bfcb）
- [x] 全量复核：spa vitest 257/257、spa build exit 0、根 next build exit 0；已 push origin main
