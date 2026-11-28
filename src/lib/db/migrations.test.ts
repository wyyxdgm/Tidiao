// 迁移系统测试 (fresh 库 schema 正确性 + 存量库修复 + migrate 并发容错).
//
// 背景 (2026-11-29 修复, 见 index.ts v45/v64/v535 注释 + runner 并发段):
//   - 顺序 bug: v45 对 requirements 的 ALTER 在 fresh 库永远跑不到 (requirements
//     到 v64 才 CREATE), 而下次启动 v45 被 idempotent 路径误标 applied →
//     drop_reason 永久缺失, 写该列的功能全部报 no such column.
//   - 并发: 两进程同时 migrate 同一个 fresh 库, 败者崩
//     `UNIQUE constraint failed: _migrations.version`.
//
// 覆盖:
//   - fresh 库迁移完成后 requirements 含 drop_reason, 且迁移零 FAILED 日志
//   - 晚建表的早期 ALTER 列抽查 (顺序 bug 的回归哨兵)
//   - 存量缺列库 (旧代码迁移到头的形态) 升级自动补列, 且全表列集合与 fresh 等价
//   - 双进程并发 migrate 同一 fresh 库, 两进程都正常退出且 schema 完整

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import Database from "better-sqlite3";
import { getDb, closeDb } from "./index";

let tmpDir: string;
let dbPath: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tidiao-migrations-"));
  dbPath = path.join(tmpDir, "test.db");
  process.env.ORCHESTRATOR_HOME = tmpDir;
  process.env.ORCHESTRATOR_DB_PATH = dbPath;
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** 只读打开一个库文件, 取某表列名集合 */
function columnNames(dbFile: string, table: string): string[] {
  const db = new Database(dbFile, { readonly: true });
  try {
    return db.prepare("SELECT name FROM pragma_table_info(?)").all(table).map((r) => r.name);
  } finally {
    db.close();
  }
}

/** 只读取库里全部用户表的列名集合 (表名 → 列数组), 用于 schema 等价对比 */
function allTableColumns(dbFile: string): Record<string, string[]> {
  const db = new Database(dbFile, { readonly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((r) => r.name as string);
    const out: Record<string, string[]> = {};
    for (const t of tables) {
      out[t] = db.prepare("SELECT name FROM pragma_table_info(?)").all(t).map((r) => r.name as string).sort();
    }
    return out;
  } finally {
    db.close();
  }
}

describe("fresh 库迁移 schema 正确性", () => {
  it("requirements 含 drop_reason (v45/v64 顺序 bug)", () => {
    getDb();
    const cols = columnNames(dbPath, "requirements");
    expect(cols).toContain("drop_reason");
    // v45 的另一半: versions.sync_strategy 在 fresh 库也必须在
    expect(columnNames(dbPath, "versions")).toContain("sync_strategy");
  });

  it("fresh 迁移零 FAILED 日志 (不再靠『下次启动 idempotent 误标』收场)", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      getDb();
      const failed = errorSpy.mock.calls.filter((args) => args.some((a) => typeof a === "string" && /FAILED/.test(a)));
      expect(failed).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("晚建表的早期 ALTER 列抽查 (顺序 bug 回归哨兵)", () => {
    getDb();
    // 抽一组「ALTER 发生时间晚于表创建」的跨版本列, 覆盖 v56/v70/v129/v132/v512/v533
    const expectCols: Array<[string, string]> = [
      ["versions", "sync_strategy"],
      ["users", "party_a_enabled"],
      ["schedules", "night_start_hour"],
      ["tasks", "awaiting_reason"],
      ["tasks", "value_significance"],
      ["versions", "enable"],
      ["tasks", "scheduled_run_at"],
    ];
    for (const [table, col] of expectCols) {
      expect(columnNames(dbPath, table), `${table}.${col}`).toContain(col);
    }
  });
});

describe("存量库修复 + schema 等价", () => {
  it("缺 drop_reason 的存量库升级自动补列 (v535), 全表列集合与 fresh 等价", () => {
    // 1) 先建一个 fresh 库 (新代码, drop_reason 在)
    getDb();
    closeDb();
    const freshPath = dbPath;

    // 2) 造一个「旧代码迁移到头」形态的库: 列被 v63 DROP + v64 重建丢掉,
    //    且 v535 未跑 (即存量真实生产库的形态)
    const legacyPath = path.join(tmpDir, "legacy.db");
    fs.copyFileSync(freshPath, legacyPath);
    const raw = new Database(legacyPath);
    raw.exec("ALTER TABLE requirements DROP COLUMN drop_reason");
    raw.prepare("DELETE FROM _migrations WHERE version = 535").run();
    raw.close();

    // 3) 用新代码升级这个存量库 → v535 自动补列
    process.env.ORCHESTRATOR_DB_PATH = legacyPath;
    getDb();
    expect(columnNames(legacyPath, "requirements")).toContain("drop_reason");
    closeDb();

    // 4) 存量升级到头 vs fresh: 全部表列集合一致
    const freshCols = allTableColumns(freshPath);
    const legacyCols = allTableColumns(legacyPath);
    expect(Object.keys(legacyCols).sort()).toEqual(Object.keys(freshCols).sort());
    for (const table of Object.keys(freshCols)) {
      expect(legacyCols[table], `table ${table}`).toEqual(freshCols[table]);
    }
  });
});

describe("migrate 并发容错", () => {
  it("双进程同时 migrate 同一 fresh 库, 两进程都正常退出且 schema 完整", async () => {
    // 用两个真实子进程抢同一个 fresh 库 (同一进程内拿不到两个 getDb 单例).
    // 子脚本用 jiti 加载 TS (node 原生 type-stripping 解析不了 extensionless import).
    const repoRoot = path.resolve(__dirname, "../..", "..");

    const childScript = path.join(tmpDir, "child.mjs");
    fs.writeFileSync(
      childScript,
      `
import { createRequire } from "module";
const req = createRequire(${JSON.stringify(path.join(repoRoot, "package.json"))});
const { createJiti } = req("jiti");
const jiti = createJiti(import.meta.url);
const { getDb } = await jiti.import(${JSON.stringify(path.join(repoRoot, "src/lib/db/index.ts"))});
const db = getDb();
const hasDrop = !!db.prepare("SELECT 1 FROM pragma_table_info('requirements') WHERE name='drop_reason'").get();
console.log("CHILD_OK drop_reason=" + hasDrop);
db.close();
`,
    );

    const run = (label: string) =>
      new Promise<{ code: number | null; out: string }>((resolve) => {
        const child = spawn(process.execPath, [childScript], {
          env: { ...process.env, ORCHESTRATOR_DB_PATH: dbPath },
          cwd: repoRoot,
        });
        let out = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (out += d));
        child.on("close", (code) => resolve({ code, out }));
        void label;
      });

    const [a, b] = await Promise.all([run("A"), run("B")]);

    // 修复前: 败者崩 `UNIQUE constraint failed: _migrations.version`
    //         (或抬锁前的 SQLITE_BUSY) → exit code 非 0
    expect(a.code, `A stdout/stderr:\n${a.out}`).toBe(0);
    expect(b.code, `B stdout/stderr:\n${b.out}`).toBe(0);
    expect(a.out).toContain("drop_reason=true");
    expect(b.out).toContain("drop_reason=true");

    // 共库最终状态: 本次修复涉及的三个锚点迁移都已记录, 且后续启动零 FAILED
    // (说明败者让位没有留下补不上的空洞)
    process.env.ORCHESTRATOR_DB_PATH = dbPath;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = getDb();
    const failed = errorSpy.mock.calls.filter((args) => args.some((a) => typeof a === "string" && /FAILED/.test(a)));
    errorSpy.mockRestore();
    expect(failed).toEqual([]);
    const versions = db.prepare("SELECT version FROM _migrations").all().map((r) => r.version as number);
    for (const anchor of [45, 64, 535]) {
      expect(versions, `migration v${anchor}`).toContain(anchor);
    }
  }, 120_000);
});
