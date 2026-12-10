/**
 * meta 领域：app_meta 键值表 + 由它派生的设置项
 *
 * 共用层（跨平台）：只通过注入的 sql 端口访问数据，不含任何平台代码。
 * 逻辑与 v0.1.10 的 main/database.js 逐行等价（阶段 1 只搬家、不改行为）。
 */

export function createMetaDomain({ sql }) {
  function getMetaValue(key) {
    const row = sql.get("SELECT value FROM app_meta WHERE key = ?", [key]);
    return row ? row.value : null;
  }

  function setMetaValue(key, value) {
    // ⚠️ 必须显式写 `main.`：app_meta 是「个人库优先 + game.db 补静态键」的合并视图，视图不可写
    sql.run("INSERT OR REPLACE INTO main.app_meta(key, value) VALUES (?, ?)", [key, String(value)]);
  }

  function getCnUnavailableBondCeIds() {
    try {
      const raw = getMetaValue("cn_unavailable_bond_ce_ids");
      const list = JSON.parse(raw || "[]");
      return Array.isArray(list) ? list.map(Number).filter((n) => Number.isFinite(n)) : [];
    } catch (_) {
      return [];
    }
  }

  /** 简中服尚未实装的可玩从者 ID（简中模式下要在候选池里剔除） */
  function getCnUnavailableServantIds() {
    try {
      const raw = getMetaValue("cn_unavailable_servant_ids");
      const list = JSON.parse(raw || "[]");
      return Array.isArray(list) ? list.map(Number).filter((n) => Number.isFinite(n)) : [];
    } catch (_) {
      return [];
    }
  }

  function getServerRegion() {
    const raw = getMetaValue("server_region");
    return raw === "cn" ? "cn" : "jp";
  }

  function setServerRegion(region) {
    setMetaValue("server_region", region === "cn" ? "cn" : "jp");
  }

  function getGenericBondParticipation() {
    try {
      const raw = getMetaValue("generic_bond_participation");
      const list = JSON.parse(raw || "[]");
      return Array.isArray(list) ? list.map(Number).filter((n) => Number.isFinite(n)) : [];
    } catch (_) {
      return [];
    }
  }

  function setGenericBondParticipation(ids) {
    const list = Array.from(new Set((ids || []).map(Number))).filter((n) => Number.isFinite(n));
    setMetaValue("generic_bond_participation", JSON.stringify(list));
    return getGenericBondParticipation();
  }

  /**
   * 通用礼装的「自动搜索布置上限」（键：-10 / -20 / -21 / -22，值：份数）。
   * 只存用户改过的项；没存的键由界面按默认值处理。
   */
  function getGenericBondLimits() {
    try {
      const raw = getMetaValue("generic_bond_limits");
      const obj = JSON.parse(raw || "{}");
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
      const out = {};
      for (const [k, v] of Object.entries(obj)) {
        const id = Number(k);
        const n = Number(v);
        if (Number.isFinite(id) && Number.isFinite(n)) out[String(id)] = Math.max(0, Math.trunc(n));
      }
      return out;
    } catch (_) {
      return {};
    }
  }

  function setGenericBondLimits(limits) {
    const out = {};
    if (limits && typeof limits === "object" && !Array.isArray(limits)) {
      for (const [k, v] of Object.entries(limits)) {
        const id = Number(k);
        const n = Number(v);
        if (Number.isFinite(id) && Number.isFinite(n)) out[String(id)] = Math.max(0, Math.trunc(n));
      }
    }
    setMetaValue("generic_bond_limits", JSON.stringify(out));
    return getGenericBondLimits();
  }

  function getNonParticipatingCraftIds() {
    try {
      const raw = getMetaValue("non_participating_craft_ids");
      const list = JSON.parse(raw || "[]");
      return Array.isArray(list) ? list.map(Number).filter((n) => Number.isFinite(n)) : [];
    } catch (_) {
      return [];
    }
  }

  function setNonParticipatingCraftIds(ids) {
    const list = Array.from(new Set((ids || []).map(Number))).filter((n) => Number.isFinite(n));
    setMetaValue("non_participating_craft_ids", JSON.stringify(list));
    return getNonParticipatingCraftIds();
  }

  return {
    getMetaValue,
    setMetaValue,
    getCnUnavailableBondCeIds,
    getCnUnavailableServantIds,
    getServerRegion,
    setServerRegion,
    getGenericBondParticipation,
    setGenericBondParticipation,
    getGenericBondLimits,
    setGenericBondLimits,
    getNonParticipatingCraftIds,
    setNonParticipatingCraftIds,
  };
}
