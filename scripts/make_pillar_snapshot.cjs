#!/usr/bin/env node
/**
 * 生成「终章柱子战」的冻结快照库：data/pillar_frozen.db
 *
 * 为什么单独一个文件
 * ------------------
 * 柱子战的资源范围是**固定的**（从者到所罗门、礼装到迦勒底之人），但成员与数值原本都读主表，
 * 而主表会被「更新数据」整份重写。2026-12-05 起把这两块（连数值/效果/特性）冻结成独立表，
 * 入库后不再随任何更新变化。
 *
 * 用法（一次性，之后别再跑；真要重做快照再跑一次并重出包）：
 *   node scripts/make_pillar_snapshot.cjs                 # 默认从测试目录的库取
 *   node scripts/make_pillar_snapshot.cjs --source <db>   # 指定来源
 *
 * 产物会被 make_game_db.cjs 并入 db/game.db（随包静态库），在桌面与安卓包内都是同一份。
 */
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(__dirname, "..");
// 与 renderer/app.js 的 PILLAR_MAX_* 保持一致：从者到所罗门(459)、礼装到迦勒底之人(2509)
const MAX_SERVANT_COLLECTION = 459;
const MAX_CRAFT_COLLECTION = 2509;

const flagValue = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const source = path.resolve(
  flagValue("source", path.join(ROOT, "release", "MyFGOApp", "db", "game.db")),
);
const out = path.resolve(flagValue("out", path.join(ROOT, "data", "pillar_frozen.db")));

if (!fs.existsSync(source)) {
  console.error(`✗ 找不到来源库：${source}`);
  process.exit(1);
}
fs.mkdirSync(path.dirname(out), { recursive: true });
for (const suffix of ["", "-wal", "-shm", "-journal"]) {
  fs.rmSync(out + suffix, { force: true });
}

const src = new DatabaseSync(source, { readOnly: true });
const dst = new DatabaseSync(out);
try {
  dst.exec(
    `ATTACH DATABASE '${source.replace(/'/g, "''")}' AS src`
  );
  dst.exec(`CREATE TABLE pillar_servants AS
    SELECT * FROM src.servants
    WHERE collection_no > 0 AND collection_no <= ${MAX_SERVANT_COLLECTION}
    ORDER BY collection_no`);
  dst.exec(`CREATE TABLE pillar_crafts AS
    SELECT * FROM src.crafts
    WHERE collection_no <= ${MAX_CRAFT_COLLECTION}
    ORDER BY collection_no`);
  dst.exec("DETACH DATABASE src");

  // 索引照旧，查询口径与主表一致
  dst.exec("CREATE INDEX IF NOT EXISTS idx_pillar_servants_collection ON pillar_servants(collection_no)");
  dst.exec("CREATE INDEX IF NOT EXISTS idx_pillar_crafts_collection ON pillar_crafts(collection_no)");
  dst.exec("PRAGMA journal_mode = DELETE");
  dst.exec("VACUUM");

  const servants = dst.prepare("SELECT COUNT(*) c FROM pillar_servants").get().c;
  const crafts = dst.prepare("SELECT COUNT(*) c FROM pillar_crafts").get().c;
  const bond = dst.prepare("SELECT COUNT(*) c FROM pillar_crafts WHERE is_bond_ce = 1").get().c;
  const latestServant = dst
    .prepare("SELECT MAX(collection_no) m FROM pillar_servants")
    .get().m;
  const latestCraft = dst.prepare("SELECT MAX(collection_no) m FROM pillar_crafts").get().m;

  console.log("=== 生成终章柱子战冻结快照 ===");
  console.log("  来源: " + source);
  console.log("  产物: " + out);
  console.log(
    `  从者 ${servants} 人（编号 ≤ ${MAX_SERVANT_COLLECTION}，最新 ${latestServant}）｜` +
      `礼装 ${crafts} 张（编号 ≤ ${MAX_CRAFT_COLLECTION}，最新 ${latestCraft}，其中牵绊礼装 ${bond} 张）`,
  );
  const stat = fs.statSync(out);
  console.log(`  [ok] ${(stat.size / 1024 / 1024).toFixed(2)} MB`);
} finally {
  src.close();
  dst.close();
}
