# worktree 任务隔离 · tidiao 侧跟进档

**一句话总览**：同 cwd 并行隔离特性由 ao-dev 主导开发（评估档 + 咨询实证都在那边），tidiao 等 ao-dev 灰度后按既有移植机制跟进。本档只做指针 + 移植依赖登记，不重复正文。

## 权威源（ao-dev 仓）

- 评估档：`/home/damo/workspace/agent-orchestrator-dev/docs/plans/task-worktree-isolation.md`（11-28 立，三层 worktree 树目标模型）
- 咨询实证（2026-11-29 追加 §8）：ao-dev task `efb60989`（tidiao 六波实证痛点 + 6 问全答），commit `1bfca14a`
- **待 damo 拍板：D1-D9 九条决策点**（原 D1-D7 + 咨询新增 D8 回合机制 / D9 迁移纪律，每条带推荐值）——都在 ao-dev 评估档里

## 咨询结论速览（tidiao 视角）

1. 「两 worktree 并发写 SQLite 必炸」实测**不成立**（WAL + busy_timeout 下 1000 行并发写 0 错）；真风险只有**迁移竞态**（已在两仓修掉：tidiao `fa8a217`/`5de82b4`，ao-dev `dd37061d`）。
2. 调度器改造点 = `resolveSchedulingCwd(t)` 换调度键，三处调用点必须同换（检查/占锁/释放），`cwdLimit` 不够。
3. 回合机制推荐：approve 即自动回合 + 冲突打回 refine + 显式保留分支。
4. 落地节奏：ao-dev 先行灰度（project 级 `worktree_enabled` 开关默认关）→ tidiao 单向移植（调度器/后端移植便宜，SPA 字符串移植时记得先抽 i18n key）。

## tidiao 移植依赖清单（ao-dev 阶段 1 落地后启动）

- [ ] scheduler：`resolveSchedulingCwd` 三处同换 + runTask 前建树 + `UPDATE tasks SET cwd`
- [ ] cancel/failed 清理路径连带删 worktree（守门定稿：判「有成果」双查 = status 脏 **或** 相对基分支有未推 commit；销毁执行者=平台钩子非 agent 自觉；脏树 cancel 保活+标遗留+通知）
- [ ] 空闲暂停 ×worktree：保留现场不销毁，resume 不 rebase
- [ ] deploy-guard：cwd 在 worktrees/ 下拦 deploy（先于放开并发上线）
- [ ] SPA：任务卡片/详情露 worktree 路径 + 回合状态（i18n 双语）
- [ ] 磁盘清理钩子（cancel/failed 也进清理路径，只增不减红线）

## 状态

📐 阶段 1 已开工：ao-dev task `74e05c55`（2026-11-29 派，含守门定稿设计），tidiao 移植等灰度。

> damo 2026-11-29 修正两点：①调度权不在平台专属——agent 走 `ao dispatch`/`dispatch-chain` 同为编排主体，平台只兜状态机；②守门能干就干（设计见上）。
