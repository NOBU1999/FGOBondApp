/**
 * crown 领域：冠位名单（按账号隔离）
 *
 * 2026-12-05 起拆成两套（规则各自独立，互不影响）：
 * - `user_crown_servants`        戴冠战 / 冠位名代战共用。7 个普通职阶各 1 + EX 8 个职阶里挑，EX 合计最多 4
 * - `user_pillar_crown_servants` 终章柱子战专用。7 个普通职阶各 1 + EX 8 个职阶里挑，EX 合计最多 2
 *   （Extra 的职阶：Ruler / Avenger / MoonCancer / Shielder / AlterEgo / Foreigner / Pretender / Beast，
 *    其中 beast / beastEresh / unBeast 在界面口径上合并成一个「兽」）
 *
 * 语义（见 文档\活跃\任务-终章柱子战牵绊加成.md §9.4 / §9.6）：
 * - 这是一份**玩家自己维护的 id 列表**，只做三件事：
 *   ① 名单内的从者被放到某个位置时，该位置**默认勾冠位**（右键仍可取消）；
 *   ② 计算时名单内的从者**保送进候选池**（只能替换、不能追加，见坑 34e）；
 *   ③ 一致性提示：勾了但不在 Box 里 ⇒ 界面上标红。
 * - 合法性（普通职阶各 1、EX 每职阶 1 且合计不超上限）**只在界面校验**，
 *   引擎与桥接层不硬拦 —— 桥接层只保证"存得住、取得回、按账号隔离"、两套名单互不覆盖。
 */

export const CROWN_ROSTER_TABLES = Object.freeze({
  crown: "user_crown_servants",
  pillar: "user_pillar_crown_servants",
});

export function createCrownDomain({ sql, accounts }) {
  function readScope(scope, accountId) {
    const table = CROWN_ROSTER_TABLES[scope] || CROWN_ROSTER_TABLES.crown;
    const id = accounts.resolveAccountId(accountId);
    const rows = sql.all(
      `SELECT servant_id AS servantId FROM ${table} WHERE account_id = ? ORDER BY servant_id`,
      [id]
    );
    return { servants: rows.map((r) => Number(r.servantId)), accountId: id };
  }

  function writeScope(scope, servants, accountId) {
    const table = CROWN_ROSTER_TABLES[scope] || CROWN_ROSTER_TABLES.crown;
    const id = accounts.resolveAccountId(accountId, { forWrite: true });
    const ids = Array.from(
      new Set((servants || []).map((sid) => Number(sid)).filter((sid) => Number.isFinite(sid) && sid > 0))
    );
    sql.tx(() => {
      sql.run(`DELETE FROM ${table} WHERE account_id = ?`, [id]);
      const insertSql = `INSERT INTO ${table}(account_id, servant_id) VALUES (?, ?)`;
      for (const sid of ids) sql.run(insertSql, [id, sid]);
    });
    return readScope(scope, id);
  }

  /** 戴冠战 / 冠位名代战名单 */
  function getCrownServants(accountId) {
    return readScope("crown", accountId);
  }

  function saveCrownServants(servants, accountId) {
    return writeScope("crown", servants, accountId);
  }

  /** 终章柱子战名单 */
  function getPillarCrownServants(accountId) {
    return readScope("pillar", accountId);
  }

  function savePillarCrownServants(servants, accountId) {
    return writeScope("pillar", servants, accountId);
  }

  return { getCrownServants, saveCrownServants, getPillarCrownServants, savePillarCrownServants };
}
