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
 * ⚠️ 2026-12-06 起：整套数据（从者 / 礼装 / 阶段特性 / 灵衣特性）一律按**简中服**口径冻结。
 *
 * 这个程序的数据模型是「日服全量主表 + 简中服特性表 + 简中服未实装名单」：
 * 同一张卡在两个服的数值/效果相同，简中服的差异只有「谁还没实装」和「特性/灵衣」。
 * 所以柱子战的简中服口径不需要另下整包，直接从本机这份更新过的库里拼：
 *   · 从者 = 主表 ≤459，减去 `cn_unavailable_servant_ids`
 *   · 礼装 = 主表 ≤2509，减去 `cn_unavailable_bond_ce_ids`
 *   · 阶段/灵衣特性 = `servant_stage_traits_cn` / `servant_costume_traits_cn`
 * 来源库若是简中服区域构建（`data_region=CN`，主表本身就是简中服），则直接取主表与主特性表。
 *
 * 用法（一次性，之后别再跑；真要重做快照再跑一次并重出包）：
 *   node scripts/make_pillar_snapshot.cjs --source <库>
 *   node scripts/make_pillar_snapshot.cjs                 # 默认从测试目录的库取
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

const argv = process.argv.slice(2);
const flagValue = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const source = path.resolve(
  flagValue("source", path.join(ROOT, "release", "MyFGOApp", "db", "game.db")),
);
const out = path.resolve(flagValue("out", path.join(ROOT, "data", "pillar_frozen.db")));

if (!fs.existsSync(source)) {
  console.error(`✗ 找不到来源库：${source}`);
  process.exit(1);
}

const src = new DatabaseSync(source, { readOnly: true });

const tableExists = (name) =>
  Boolean(src.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
const metaValue = (key) => {
  try {
    return String(src.prepare("SELECT value FROM app_meta WHERE key = ?").get(key)?.value ?? "");
  } catch (_) {
    return "";
  }
};
const countOf = (table) => {
  try {
    return Number(src.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c);
  } catch (_) {
    return -1;
  }
};
const parseIds = (key) => {
  try {
    const arr = JSON.parse(metaValue(key) || "[]");
    return Array.isArray(arr) ? arr.map((x) => Number(x)).filter(Number.isFinite) : [];
  } catch (_) {
    return [];
  }
};

const sourceRegion = metaValue("data_region");
const sourceUpdatedAt = metaValue("updated_at");
const cnServantEtag = metaValue("cn_servant_etag");

// 简中服口径：优先用国服特性表（日服区域构建的库有这两张）；主表已是简中服时直接用主表
const cnStageCount = countOf("servant_stage_traits_cn");
const cnCostumeCount = countOf("servant_costume_traits_cn");
const useCnTables = cnStageCount > 0 && cnCostumeCount > 0;
if (!useCnTables && sourceRegion !== "CN") {
  console.error(
    `✗ 这个库没有简中服特性数据（servant_stage_traits_cn=${cnStageCount}，` +
      `servant_costume_traits_cn=${cnCostumeCount}，data_region=${sourceRegion || "(未知)"}）。\n` +
      "  先在程序里点一次「更新数据」（会连带写入简中服特性与未实装名单），或指定简中服区域的库。",
  );
  process.exit(2);
}

const stageTable = useCnTables ? "servant_stage_traits_cn" : "servant_stage_traits";
const costumeTable = useCnTables ? "servant_costume_traits_cn" : "servant_costume_traits";
const unavailableServantIds = sourceRegion === "CN" ? [] : parseIds("cn_unavailable_servant_ids");
const unavailableCraftIds = sourceRegion === "CN" ? [] : parseIds("cn_unavailable_bond_ce_ids");

fs.mkdirSync(path.dirname(out), { recursive: true });
for (const suffix of ["", "-wal", "-shm", "-journal"]) {
  fs.rmSync(out + suffix, { force: true });
}

const inList = (ids) => (ids.length ? `(${ids.join(",")})` : "(NULL)");
const dst = new DatabaseSync(out);
try {
  dst.exec(`ATTACH DATABASE '${source.replace(/'/g, "''")}' AS src`);
  dst.exec(`CREATE TABLE pillar_servants AS
    SELECT * FROM src.servants
    WHERE collection_no > 0 AND collection_no <= ${MAX_SERVANT_COLLECTION}
      AND id NOT IN ${inList(unavailableServantIds)}
    ORDER BY collection_no`);
  dst.exec(`CREATE TABLE pillar_crafts AS
    SELECT * FROM src.crafts
    WHERE collection_no <= ${MAX_CRAFT_COLLECTION}
      AND id NOT IN ${inList(unavailableCraftIds)}
    ORDER BY collection_no`);

  // 特性/灵衣同属"柱子战的那份数据"，一起冻结；只留快照里这些从者的行
  dst.exec(`CREATE TABLE pillar_stage_traits (
    servant_id INTEGER NOT NULL,
    stage TEXT NOT NULL,
    trait TEXT NOT NULL,
    trait_id INTEGER,
    PRIMARY KEY (servant_id, stage, trait)
  )`);
  dst.exec(`INSERT INTO pillar_stage_traits (servant_id, stage, trait, trait_id)
    SELECT servant_id, stage, trait, trait_id FROM src.${stageTable}
    WHERE servant_id IN (SELECT id FROM pillar_servants)`);
  dst.exec(`CREATE TABLE pillar_costume_traits (
    servant_id INTEGER NOT NULL,
    costume_id INTEGER NOT NULL,
    trait TEXT NOT NULL,
    trait_id INTEGER,
    PRIMARY KEY (servant_id, costume_id, trait)
  )`);
  dst.exec(`INSERT INTO pillar_costume_traits (servant_id, costume_id, trait, trait_id)
    SELECT servant_id, costume_id, trait, trait_id FROM src.${costumeTable}
    WHERE servant_id IN (SELECT id FROM pillar_servants)`);
  dst.exec("DETACH DATABASE src");

  // 索引照旧，查询口径与主表一致
  dst.exec("CREATE INDEX IF NOT EXISTS idx_pillar_servants_collection ON pillar_servants(collection_no)");
  dst.exec("CREATE INDEX IF NOT EXISTS idx_pillar_crafts_collection ON pillar_crafts(collection_no)");
  dst.exec("PRAGMA journal_mode = DELETE");
  dst.exec("VACUUM");

  const count = (sql) => dst.prepare(sql).get().c;
  const servants = count("SELECT COUNT(*) c FROM pillar_servants");
  const crafts = count("SELECT COUNT(*) c FROM pillar_crafts");
  const bond = count("SELECT COUNT(*) c FROM pillar_crafts WHERE is_bond_ce = 1");
  const stageTraits = count("SELECT COUNT(*) c FROM pillar_stage_traits");
  const costumeTraits = count("SELECT COUNT(*) c FROM pillar_costume_traits");
  const latestServant = dst.prepare("SELECT MAX(collection_no) m FROM pillar_servants").get().m;
  const latestCraft = dst.prepare("SELECT MAX(collection_no) m FROM pillar_crafts").get().m;
  const topServant = dst.prepare("SELECT name FROM pillar_servants WHERE collection_no = ?").get(latestServant)?.name;
  const topCraft = dst.prepare("SELECT name FROM pillar_crafts WHERE collection_no = ?").get(latestCraft)?.name;
  // 简中服特性覆盖率：快照里每个从者都该有阶段特性（缺行说明简中服那份数据不全）
  const withTraits = count("SELECT COUNT(DISTINCT servant_id) c FROM pillar_stage_traits");
  const unmatched = servants - withTraits;

  console.log("=== 生成终章柱子战冻结快照 ===");
  console.log("  来源: " + source);
  console.log(
    `  来源数据: data_region=${sourceRegion || "(未知)"}｜updated_at=${sourceUpdatedAt || "-"}` +
      `｜简中服特性源=${useCnTables ? stageTable : "(主表)"}${cnServantEtag ? `｜简中服从者 etag=${cnServantEtag}` : ""}`,
  );
  console.log(
    `  简中服未实装剔除: 从者 ${unavailableServantIds.length} 个 / 礼装 ${unavailableCraftIds.length} 张`,
  );
  console.log("  产物: " + out);
  console.log(
    `  从者 ${servants} 人（编号 ≤ ${MAX_SERVANT_COLLECTION}，最新 ${latestServant} ${topServant ?? ""}）｜` +
      `礼装 ${crafts} 张（编号 ≤ ${MAX_CRAFT_COLLECTION}，最新 ${latestCraft} ${topCraft ?? ""}，其中牵绊礼装 ${bond} 张）`,
  );
  console.log(
    `  阶段特性 ${stageTraits} 行（覆盖 ${withTraits}/${servants} 人${unmatched > 0 ? `，⚠ ${unmatched} 人没有特性行` : ""}）` +
      `｜灵衣特性 ${costumeTraits} 行`,
  );
  const stat = fs.statSync(out);
  console.log(`  [ok] ${(stat.size / 1024 / 1024).toFixed(2)} MB`);
} finally {
  src.close();
  dst.close();
}
