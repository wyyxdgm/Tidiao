// listTasksPage 的收藏派生字段回归测试.
//
// 关注点:
//   - is_favorite 按当前用户现算 (EXISTS user_favorites), 未收藏 = 0, 收藏 = 1.
//   - 多用户隔离: A 的收藏不影响 B 看到的同一 task.
//   - 与 ?favorite=true 筛选一致: 筛出来的行 is_favorite 必为 1.
//   - 参数绑定顺序: is_favorite 占位符在 SELECT 中先于 WHERE → ownerId 必须
//     第一个绑定, 错位会静默查出别人的收藏状态 (SQLite 位置绑定不报错).

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { v4 as uuidv4 } from "uuid";
import { getDb, closeDb } from "./index";
import { createProject } from "./projects";
import { createTask, listTasksPage } from "./tasks";
import { addFavorite, removeFavorite } from "./user-favorites";

let tmpDir: string;
let ownerId: string;
let otherUserId: string;
let projectId: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-page-fav-"));
  process.env.ORCHESTRATOR_DB_PATH = path.join(tmpDir, "test.db");
  closeDb();
  getDb();

  ownerId = uuidv4();
  otherUserId = uuidv4();
  const insertUser = getDb().prepare(
    `INSERT INTO users (id, email, password_hash, role) VALUES (?, ?, ?, ?)`
  );
  insertUser.run(ownerId, `${ownerId}@example.com`, "x", "user");
  insertUser.run(otherUserId, `${otherUserId}@example.com`, "x", "user");
  projectId = createProject({ name: "page-fav-proj", ownerId }).id;
});

afterEach(() => {
  closeDb();
  delete process.env.ORCHESTRATOR_DB_PATH;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("listTasksPage is_favorite", () => {
  it("未收藏 = 0, 收藏后 = 1, 取消后回落 0", () => {
    const t = createTask({ title: "fav-me", prompt: "x", project_id: projectId });

    const before = listTasksPage({ statusGroup: "all", ownerId });
    expect(before.items.find((x) => x.id === t.id)?.is_favorite).toBe(0);

    addFavorite(ownerId, t.id);
    const after = listTasksPage({ statusGroup: "all", ownerId });
    expect(after.items.find((x) => x.id === t.id)?.is_favorite).toBe(1);

    removeFavorite(ownerId, t.id);
    const cancelled = listTasksPage({ statusGroup: "all", ownerId });
    expect(cancelled.items.find((x) => x.id === t.id)?.is_favorite).toBe(0);
  });

  it("按用户隔离: 别人的收藏不会点亮我的列表", () => {
    const t = createTask({ title: "shared-task", prompt: "x", project_id: projectId });
    addFavorite(otherUserId, t.id);

    const mine = listTasksPage({ statusGroup: "all", ownerId });
    expect(mine.items.find((x) => x.id === t.id)?.is_favorite).toBe(0);
  });

  it("favorite=true 筛选与 is_favorite 列一致", () => {
    const fav = createTask({ title: "starred", prompt: "x", project_id: projectId });
    createTask({ title: "plain", prompt: "x", project_id: projectId });
    addFavorite(ownerId, fav.id);

    const { items } = listTasksPage({ statusGroup: "all", ownerId, favorite: true });
    expect(items.map((x) => x.id)).toEqual([fav.id]);
    expect(items.every((x) => x.is_favorite === 1)).toBe(true);
  });

  it("带 WHERE 条件时参数顺序不错位 (project 过滤下收藏状态仍正确)", () => {
    const t = createTask({ title: "project-filtered", prompt: "x", project_id: projectId });
    addFavorite(ownerId, t.id);

    const { items } = listTasksPage({
      statusGroup: "all",
      ownerId,
      project_id: projectId,
    });
    expect(items.find((x) => x.id === t.id)?.is_favorite).toBe(1);
  });
});
