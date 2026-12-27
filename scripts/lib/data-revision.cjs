"use strict";

/**
 * 安卓「更新数据」用的静态数据版本口径。
 *
 * 不能用 game.db 的字节哈希：每次重建都会把 app_meta.updated_at 设成当前时间，
 * 即使游戏数据没变，文件字节也一变再变。这里只哈希「更新数据会改写的表」的内容
 * （按所有列排序，与插入顺序无关），活动牵绊表则哈希 JSON 字节。
 *
 * 柱子的冻结表与随包数据有关、不随「更新数据」变化，故意不参与版本：
 * 安卓应用数据时只覆盖这里的 7 张实时表与静态元数据，冻结表保留本机 APK 带来的那份。
 *
 * 发版脚本（随包 revision）与云端数据构建脚本（manifest.revision）必须调同一个函数。
 */
const crypto = require("node:crypto");
const { readFileSync } = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const { STATIC_TABLES } = require("../../shared/storage/schema.mjs");

const LIVE_TABLES = STATIC_TABLES.filter((t) => !t.startsWith("pillar_"));

function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function computeDataRevision(gameDbPath, eventBonusPath) {
  const db = new DatabaseSync(gameDbPath, { readOnly: true });
  const hash = crypto.createHash("sha256");
  try {
    hash.update("FGOBondApp-data-v2\n");
    for (const table of LIVE_TABLES) {
      const cols = db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all().map((r) => String(r.name));
      if (!cols.length) throw new Error(`静态库缺少表：${table}`);
      hash.update(`table ${table}\n`);
      const colSql = cols.map(quoteIdent).join(", ");
      const rows = db.prepare(`SELECT ${colSql} FROM ${quoteIdent(table)} ORDER BY ${colSql}`).all();
      for (const row of rows) {
        hash.update(JSON.stringify(cols.map((c) => row[c])));
        hash.update("\n");
      }
    }
  } finally {
    db.close();
  }
  hash.update("event_bond_bonus.json\n");
  hash.update(readFileSync(eventBonusPath));
  hash.update("\n");
  return hash.digest("hex");
}

module.exports = { sha256Hex, computeDataRevision, LIVE_TABLES };
