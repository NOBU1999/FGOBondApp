/**
 * staticData 领域：游戏静态数据查询（只读）
 *
 * 共用层（跨平台）：只通过注入的 sql 端口访问数据。
 * 逻辑与 v0.1.10 的 main/database.js 逐行等价（阶段 1 只搬家、不改行为）。
 *
 * 注意：这些查询直接读 Python 引擎写入的表（servants / crafts / 特性 / 灵衣），
 * 表结构由引擎侧负责，这里只读不写。
 */

/** 每级牵绊所需点数在静态库里是 JSON 数组（下标=当前等级）；缺失或损坏时按无数据处理。 */
function parseBondGrowth(raw) {
  if (Array.isArray(raw)) return raw.map(Number);
  if (typeof raw !== "string" || !raw) return null;
  try {
    const growth = JSON.parse(raw);
    return Array.isArray(growth) ? growth.map(Number) : null;
  } catch (_) {
    return null;
  }
}

export function createStaticDataDomain({ sql }) {
  function listServants(region) {
    // 剔除 collection_no<=0 的非常规/未实装/重复从者（如未来实装角色），
    // 避免在 Box/排除/选择界面显示 0 号条目。
    let rows;
    try {
      rows = sql.all(
        "SELECT id, collection_no AS collectionNo, name, class, cost, rarity, atk_max AS atkMax, hp_max AS hpMax, type, bond_growth AS bondGrowth FROM servants WHERE collection_no > 0 ORDER BY collection_no"
      );
    } catch (err) {
      // 0.4.3 之前建的临时/老库没有 bond_growth；退回原查询，其余界面照常可用。
      if (!/no such column: bond_growth/i.test(String((err && err.message) || err))) throw err;
      rows = sql.all(
        "SELECT id, collection_no AS collectionNo, name, class, cost, rarity, atk_max AS atkMax, hp_max AS hpMax, type FROM servants WHERE collection_no > 0 ORDER BY collection_no"
      );
    }
    // 简中服模式只展示简中服已实装的灵衣
    const costumeTable = region === "cn" ? "servant_costume_traits_cn" : "servant_costume_traits";
    const costumeRows = sql.all(
      `SELECT DISTINCT servant_id AS servantId, costume_id AS costumeId FROM ${costumeTable} ORDER BY servant_id, costume_id`
    );
    const costumeMap = {};
    for (const r of costumeRows) {
      if (!costumeMap[r.servantId]) costumeMap[r.servantId] = [];
      costumeMap[r.servantId].push(r.costumeId);
    }
    for (const r of rows) {
      r.costumes = costumeMap[r.id] || [];
      r.bondGrowth = parseBondGrowth(r.bondGrowth);
    }
    return rows;
  }

  function getCostumeNames() {
    const rows = sql.all("SELECT costume_id AS costumeId, name FROM servant_costumes WHERE name <> ''");
    const result = {};
    for (const r of rows) result[String(r.costumeId)] = r.name;
    return result;
  }

  /** 灵衣类型：costumeId → "normal" | "simple"。旧库还没补 kind 列时返回空对象，界面按全部普通处理。 */
  function getCostumeKinds() {
    let rows;
    try {
      rows = sql.all(
        "SELECT costume_id AS costumeId, kind FROM servant_costumes WHERE kind IS NOT NULL AND kind <> ''"
      );
    } catch (err) {
      if (/no such column: kind/i.test(String((err && err.message) || err))) return {};
      throw err;
    }
    const result = {};
    for (const r of rows) result[String(r.costumeId)] = r.kind;
    return result;
  }

  function getServant(servantId) {
    let row;
    try {
      row = sql.get(
        "SELECT id, collection_no AS collectionNo, name, class, cost, rarity, atk_max AS atkMax, hp_max AS hpMax, type, bond_growth AS bondGrowth FROM servants WHERE id = ?",
        [servantId]
      );
    } catch (err) {
      if (!/no such column: bond_growth/i.test(String((err && err.message) || err))) throw err;
      row = sql.get(
        "SELECT id, collection_no AS collectionNo, name, class, cost, rarity, atk_max AS atkMax, hp_max AS hpMax, type FROM servants WHERE id = ?",
        [servantId]
      );
    }
    if (row) row.bondGrowth = parseBondGrowth(row.bondGrowth);
    return row;
  }

  /**
   * 特性表选择器。
   * - `"jp"`：主表；`"cn"`：国服表（缺行回退主表）；`"pillar"`：终章柱子战的**冻结表**
   *   （简中服特性的一次性快照，2026-12-06 重新冻结；入库后不随数据更新变化；老库没有该表时退回国服）。
   */
  function traitTables(region) {
    if (region === "pillar") {
      return { stage: "pillar_stage_traits", costume: "pillar_costume_traits", fallback: false };
    }
    if (region === "cn") {
      return { stage: "servant_stage_traits_cn", costume: "servant_costume_traits_cn", fallback: true };
    }
    return { stage: "servant_stage_traits", costume: "servant_costume_traits", fallback: false };
  }

  function getStageTraits(servantId, stage, region) {
    const st = String(stage || "fourth");
    let sel = traitTables(region);
    const query = (table, extra) => {
      if (st.startsWith("costume_")) {
        const costumeId = Number(st.split("_")[1]);
        if (!Number.isFinite(costumeId)) return [];
        return sql
          .all(
            `SELECT trait FROM ${table} WHERE servant_id = ? AND costume_id = ? AND trait <> 'unknown' ORDER BY trait`,
            [servantId, costumeId]
          )
          .map((r) => r.trait);
      }
      return sql
        .all(
          `SELECT trait FROM ${table} WHERE servant_id = ? AND stage = ? AND trait <> 'unknown' ORDER BY trait`,
          [servantId, st]
        )
        .map((r) => r.trait);
    };
    let rows;
    try {
      rows = query(st.startsWith("costume_") ? sel.costume : sel.stage);
    } catch (err) {
      // 冻结表不存在（老库）⇒ 退回国服表
      if (region !== "pillar") throw err;
      sel = traitTables("cn");
      rows = query(st.startsWith("costume_") ? sel.costume : sel.stage);
    }
    if (rows.length) return rows;
    if (sel.fallback) return query(st.startsWith("costume_") ? "servant_costume_traits" : "servant_stage_traits");
    return [];
  }

  function getAllStageTraits(servantId, region) {
    let sel = traitTables(region);
    const read = (table) => {
      const rows = sql.all(
        `SELECT stage, trait FROM ${table} WHERE servant_id = ? AND trait <> 'unknown' ORDER BY stage, trait`,
        [servantId]
      );
      const out = {};
      for (const r of rows) {
        if (!out[r.stage]) out[r.stage] = [];
        out[r.stage].push(r.trait);
      }
      return out;
    };
    let result;
    try {
      result = read(sel.stage);
    } catch (err) {
      if (region !== "pillar") throw err;
      sel = traitTables("cn");
      result = read(sel.stage);
    }
    if (!Object.keys(result).length && sel.fallback) result = read("servant_stage_traits");
    return result;
  }

  function listCrafts(bondOnly = false) {
    const sqlText = bondOnly
      ? "SELECT id, collection_no AS collectionNo, name, cost, rarity, bonus_type AS bonusType, bonus_value AS bonusValue, support_bonus AS supportBonus, trigger_traits_json AS triggerTraitsJson, detail, is_bond_ce AS isBondCe, is_event_limited AS isEventLimited FROM crafts WHERE is_bond_ce = 1 ORDER BY collection_no"
      : "SELECT id, collection_no AS collectionNo, name, cost, rarity, bonus_type AS bonusType, bonus_value AS bonusValue, support_bonus AS supportBonus, trigger_traits_json AS triggerTraitsJson, detail, is_bond_ce AS isBondCe, is_event_limited AS isEventLimited FROM crafts ORDER BY collection_no";
    const rows = sql.all(sqlText);
    // 用户可见分类只保留两类：牵绊礼装 / 其他礼装
    for (const r of rows) {
      r.craftType = r.isBondCe ? "bond" : "other";
    }
    return rows;
  }

  // -------------------------------------------------------------------------
  // 终章柱子战：**冻结快照**（pillar_servants / pillar_crafts）
  // 2026-12-05：柱子战的从者与礼装连数值一起冻结成独立表，入库后不再随「更新数据」变化。
  // 老库没有这两张表时退回主表，行为与加表之前一致。
  // -------------------------------------------------------------------------
  function pillarTableExists(table) {
    return Boolean(
      sql.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [table])
    );
  }

  function listPillarServants() {
    const table = pillarTableExists("pillar_servants") ? "pillar_servants" : "servants";
    const rows = sql.all(
      `SELECT id, collection_no AS collectionNo, name, class, cost, rarity, atk_max AS atkMax, hp_max AS hpMax, type FROM ${table} WHERE collection_no > 0 ORDER BY collection_no`
    );
    // 灵衣列表跟特性快照走（冻结），没有快照表时退回主表
    const costumeTable = pillarTableExists("pillar_costume_traits")
      ? "pillar_costume_traits"
      : "servant_costume_traits";
    let costumeRows = [];
    try {
      costumeRows = sql.all(
        `SELECT DISTINCT servant_id AS servantId, costume_id AS costumeId FROM ${costumeTable} ORDER BY servant_id, costume_id`
      );
    } catch (_) {
      costumeRows = [];
    }
    const costumeMap = {};
    for (const r of costumeRows) {
      if (!costumeMap[r.servantId]) costumeMap[r.servantId] = [];
      costumeMap[r.servantId].push(r.costumeId);
    }
    // 柱子战冻结快照不含羁绊成长数据；每级所需点数与战斗数值无关，按从者 id 从主表补上。
    let growthById = new Map();
    try {
      growthById = new Map(
        sql
          .all("SELECT id, bond_growth AS bondGrowth FROM servants WHERE bond_growth IS NOT NULL")
          .map((g) => [Number(g.id), parseBondGrowth(g.bondGrowth)])
      );
    } catch (_) {
      /* 老库没有 bond_growth：不显示升到 10 级的场次，其余功能不受影响 */
    }
    for (const r of rows) {
      r.costumes = costumeMap[r.id] || [];
      r.bondGrowth = growthById.get(Number(r.id)) || null;
    }
    return rows;
  }

  function listPillarCrafts(bondOnly = false) {
    const table = pillarTableExists("pillar_crafts") ? "pillar_crafts" : "crafts";
    const where = bondOnly ? "WHERE is_bond_ce = 1" : "";
    const rows = sql.all(
      `SELECT id, collection_no AS collectionNo, name, cost, rarity, bonus_type AS bonusType, bonus_value AS bonusValue, support_bonus AS supportBonus, trigger_traits_json AS triggerTraitsJson, detail, is_bond_ce AS isBondCe, is_event_limited AS isEventLimited FROM ${table} ${where} ORDER BY collection_no`
    );
    for (const r of rows) {
      r.craftType = r.isBondCe ? "bond" : "other";
    }
    return rows;
  }

  return {
    listServants,
    getCostumeNames,
    getCostumeKinds,
    getServant,
    getStageTraits,
    getAllStageTraits,
    listCrafts,
    listPillarServants,
    listPillarCrafts,
  };
}
