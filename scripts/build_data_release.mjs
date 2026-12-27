#!/usr/bin/env node
"use strict";

/**
 * 云端预建安卓「更新数据」用的数据包。
 *
 * 复用桌面版同一套 Atlas 数据管线（engine-ts/src/main.ts 的 runUpdate），从一份旧的
 * 静态 game.db 出发全量重建，再写出 game.db / event_bond_bonus.json / manifest.json。
 * GitHub Actions 把这三个文件推到独立的 `data` 分支；安卓端只下载成品，不在手机上解析大 JSON。
 *
 * 用法：
 *   node scripts/build_data_release.mjs --seed db/game.db --out .temp/data-release-YYYYMMDD-HHMMSS
 *
 * 输出目录必须为空/不存在，避免覆盖或清理已有文件。
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { runUpdate } from "../engine-ts/src/main.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = new Map();
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith("--")) {
    const key = argv[i].slice(2);
    const value = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
    args.set(key, value);
  }
}
const seed = path.resolve(ROOT, args.get("seed") || "db/game.db");
const outArg = args.get("out");
if (!outArg) {
  console.error("用法：node scripts/build_data_release.mjs --seed <旧game.db> --out <输出目录>");
  process.exit(2);
}
const outDir = path.resolve(ROOT, outArg);

if (!existsSync(seed)) throw new Error(`找不到种子数据库：${seed}`);
if (statSync(seed).size < 1024) throw new Error(`种子数据库太小，可能不是有效的 game.db：${seed}`);
if (existsSync(outDir) && readdirSync(outDir).length > 0) {
  throw new Error(`输出目录非空，拒绝覆盖：${outDir}`);
}
mkdirSync(outDir, { recursive: true });

const outDb = path.join(outDir, "game.db");
const outEvent = path.join(outDir, "event_bond_bonus.json");
copyFileSync(seed, outDb);

console.log(`[data-release] seed：${seed}`);
console.log(`[data-release] out：${outDir}`);
const stats = await runUpdate({ dbPath: outDb, useCache: false });
if (!stats || stats.event_bonus_error) {
  throw new Error(`活动牵绊表更新失败：${stats && stats.event_bonus_error ? stats.event_bonus_error : "未返回统计"}`);
}
if (!existsSync(outEvent)) throw new Error(`更新完成但没有生成 ${outEvent}`);

const { DatabaseSync } = await import("node:sqlite");
const schema = await import(pathToFileURL(path.join(ROOT, "shared", "storage", "schema.mjs")).href);
const db = new DatabaseSync(outDb, { readOnly: true });
let tables;
let servantCount;
let craftCount;
let personalLeaks;
try {
  tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
  servantCount = Number(db.prepare("SELECT COUNT(*) AS c FROM servants").get().c);
  craftCount = Number(db.prepare("SELECT COUNT(*) AS c FROM crafts").get().c);
  personalLeaks = schema.USER_TABLES.filter((t) => tables.includes(t));
} finally {
  db.close();
}
if (!servantCount || !craftCount) throw new Error(`重建后的库为空：servants=${servantCount} crafts=${craftCount}`);
if (personalLeaks.length) throw new Error(`数据包混入个人表：${personalLeaks.join(", ")}`);
for (const table of ["pillar_servants", "pillar_crafts", "pillar_stage_traits", "pillar_costume_traits"]) {
  if (!tables.includes(table)) throw new Error(`静态数据包缺少冻结表：${table}`);
}

const dbBytes = readFileSync(outDb);
const eventBytes = readFileSync(outEvent);
const { sha256Hex, computeDataRevision } = await import(pathToFileURL(path.join(ROOT, "scripts", "lib", "data-revision.cjs")).href);
const manifest = {
  schema: 1,
  kind: "fgo-bond-game-data",
  region: "JP",
  revision: computeDataRevision(outDb, outEvent),
  generatedAt: new Date().toISOString(),
  files: {
    gameDb: { name: "game.db", bytes: dbBytes.length, sha256: sha256Hex(dbBytes) },
    eventBondBonus: { name: "event_bond_bonus.json", bytes: eventBytes.length, sha256: sha256Hex(eventBytes) },
  },
};
writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

console.log(
  `[data-release] 完成：servants=${servantCount} crafts=${craftCount} ` +
    `game.db=${dbBytes.length}B event_bond_bonus.json=${eventBytes.length}B`,
);
console.log(`[data-release] revision=${manifest.revision}`);
console.log(`[data-release] 更新结果：${JSON.stringify(stats)}`);
