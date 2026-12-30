// 引擎「零件级」断言（11 项：9 项对齐旧实现，另 2 项是本侧特有的上界性质）
// TS 侧另加 2 项（T1 便宜界：礼装项的单元不变量 + 与精确界的逐套对照），Python 版没有这两条。
//
// 为什么要有它：13 档指纹 / golden 对拍这些仪器只回答"结果变了没有"，
// 不能回答"哪个函数坏了"。本文件把可以独立断言的性质钉在函数级，定位从"跑长串"变成"跑几秒"。
//
// 写法约定（与 Python 版一致）：
//  · 只断言**不变量**（"上界必须 ≥ 实际分"这种），不把"当前行为"钉死；
//  · 需要静态库（db/game.db；老布局是 db/fgo_data.db）的检查，找不到就 SKIP；
//  · 已知不成立但本轮不修的标 knownBroken ⇒ 报 XFAIL。
//
// 跑法：
//   node engine-units.ts                 # 全跑
//   node engine-units.ts --list          # 只列检查项
//   node engine-units.ts --only=dp       # 只跑名字含 dp 的
// 退出码：0 = 全部通过（含 SKIP/XFAIL）；1 = 有 FAIL/ERROR
import "../src/platformNode.ts";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { costOverridesOf, loadContext, loadContextFromSnapshot, withCustomCrafts, withServantCostOverrides } from "../src/calculator.ts";
import { parseRequest } from "../src/models.ts";
import type { CalculationRequest } from "../src/models.ts";
import { searchTopTeams } from "../src/search.ts";
import {
  altPayload,
  cheapCraftBound,
  entryKey,
  fractionalCraftBound,
  rebaseAlt,
  defaultTripRecheckCount,
  relaxedScoreUpperBound as relaxedScoreUpperBoundRef,
  rememberTeamKey,
  sameScoreMetricsEqual,
  sameScoreGroupKey,
  sameScoreTeamAlternatives,
  type SearchHooks,
} from "../src/search.ts";
import { generateCraftCombinationsWithCost } from "../src/pool.ts";
import {
  dpTopCraftCombinations,
  relaxedBaseScore,
  RelaxedPlayer,
  relaxedPercentWeight,
  repeatableCraftIds,
  usesPointsScoring,
} from "../src/relaxed.ts";
import { MASH_SERVANT_ID, POSITIONS } from "../src/models.ts";
import { setBounded } from "../src/cacheWindow.ts";
import { PlacedMember, TeamConfig } from "../src/team.ts";
import { evaluateTeam } from "../src/evaluate.ts";
import { servantInClassGroup } from "../src/teamBuild.ts";
import { classifyCostumeKind, downloadJsonGzip, downloadRangeRaw, downloadToCache, gunzipIfNeeded, normalizeEtag } from "../src/dataFetch.ts";
import type { DataContext } from "../src/calculator.ts";

const APP_ROOT = process.env.FGO_APP_ROOT ?? path.resolve(import.meta.dirname, "../..");
const UB_SWEEP_SHAPES = 12;
const UB_SWEEP_BUDGET_MS = 1200;

class Skip extends Error {}
class CheckFailed extends Error {}

type Check = {
  name: string;
  doc: string;
  needsCtx?: boolean;
  knownBroken?: boolean;
  fn: () => Promise<void> | void;
};

const CHECKS: Check[] = [];
function check(name: string, doc: string, opts: Omit<Check, "name" | "doc" | "fn"> = {}) {
  return (fn: () => Promise<void> | void): void => {
    CHECKS.push({ name, doc, ...opts, fn });
  };
}

function require_(cond: any, msg: string): void {
  if (!cond) throw new CheckFailed(msg);
}

// ---------------- 公共夹具 ----------------
// v0.3.8 起静态数据在 db/game.db；后面两个是兼容老布局（单库时代）的退路
const DB_CANDIDATES = [
  path.join(APP_ROOT, "db", "game.db"),
  path.join(APP_ROOT, "db", "fgo_data.db"),
  path.join(APP_ROOT, "db", "fgo_data.seed.db"),
];
let CTX: DataContext | null = null;

async function loadCtx(): Promise<DataContext> {
  if (CTX) return CTX;
  for (const p of DB_CANDIDATES) {
    if (fs.existsSync(p)) {
      CTX = await loadContext(p, "jp");
      return CTX;
    }
  }
  throw new Skip("本地没有 db/game.db（或老布局的 fgo_data.db）");
}

function parseReq(over: Record<string, any> = {}): CalculationRequest {
  const base: Record<string, any> = {
    box: [{ id: 100100, stage: "fourth", maxBond: false }],
    mode: "normal",
    costLimit: 116,
    topN: 20,
    timeoutMs: 60000,
    craftPoolSize: 60,
    sortMode: "multiplier",
    strategy: "total_max",
    baseBond: 0,
  };
  return parseRequest({ ...base, ...over });
}

/** 取 n 张 Cost=12 的普通（非牵绊）礼装 —— 把 DP 状态压成"按张数一个状态"，
 *  正是 2026-10-09 那个"重复装同一张"缺陷会现形的局面。 */
function cost12Pool(ctx: DataContext, n = 8): number[] {
  const ids = [...ctx.crafts.entries()]
    .filter(([, c]) => c.cost === 12 && !c.is_bond_ce)
    .map(([cid]) => cid)
    .sort((a, b) => a - b);
  if (ids.length < 3) throw new Skip("静态库里 Cost=12 的普通礼装太少");
  return ids.slice(0, n);
}

function counts(combo: number[]): Map<number, number> {
  const m = new Map<number, number>();
  for (const cid of combo) m.set(cid, (m.get(cid) ?? 0) + 1);
  return m;
}

// ---------------- 检查项 ----------------
check(
  "same_score_alt_rebase",
  "合并同分行时，别的行的替补并进来必须按本行 head 重算 changed / 重排（预设方案6 的 bug）",
)(() => {
  const slotOrder = ["front_left", "front_middle", "back_left", "back_middle", "back_right"];
  const head = new Map<string, number>([
    ["front_left", 1],
    ["front_middle", 2],
    ["back_left", 3],
    ["back_middle", 4],
    ["back_right", 5],
  ]);
  // 另一行（会被并进来）的后排是 {3, 9, 5}：对它自己来说 9 是本位，对 head 来说是"换上来的人"
  const other = new Map<string, number>([
    ["front_left", 1],
    ["front_middle", 2],
    ["back_left", 3],
    ["back_middle", 9],
    ["back_right", 5],
  ]);
  const otherEntry = new Map<string, [number, number | null, number | null]>([
    ["front_left", [1, null, null]],
    ["front_middle", [2, null, null]],
    ["back_left", [3, null, null]],
    ["back_middle", [9, null, null]],
    ["back_right", [5, null, null]],
  ]);
  const alt = altPayload(slotOrder, other, otherEntry, { craftId: -10, secondCraftId: null });
  require_(JSON.stringify(alt.changed) === JSON.stringify([0, 0, 0, 0, 0]), `相对它自己那一行不该算换人：${JSON.stringify(alt.changed)}`);

  const rebased = rebaseAlt(alt, slotOrder, head);
  const idx = new Map<string, number>();
  rebased.positions.forEach((p: string, i: number) => idx.set(p, i));
  require_(rebased.changed[idx.get("back_middle")!] === 1, `并进 head 后 back_middle 应为换上来的人：${JSON.stringify(rebased)}`);
  require_(rebased.changed.reduce((a: number, b: number) => a + b, 0) === 1, `并进 head 后应只有 1 处换人：${JSON.stringify(rebased.changed)}`);
  require_(rebased.servantIds[idx.get("back_middle")!] === 9, "重排后位置上的人不能变");
  require_(entryKey(alt) === entryKey(rebased), "rebase 不应改变去重键");
});

check(
  "same_score_alt_display_order",
  "同分替补的对外结构：positions 按「前排→后排，各段换掉的在前」排；changed 用前后排集合口径",
)(() => {
  const slotOrder = ["front_left", "front_middle", "back_left", "back_middle", "back_right"];
  const head = new Map<string, number>([
    ["front_left", 1],
    ["front_middle", 2],
    ["back_left", 3],
    ["back_middle", 4],
    ["back_right", 5],
  ]);
  type Entry = Map<string, [number, number | null, number | null]>;
  const entry = (over: Record<string, number> = {}): Entry => {
    const base: Record<string, [number, number | null, number | null]> = {
      front_left: [1, null, null],
      front_middle: [2, null, null],
      back_left: [3, null, null],
      back_middle: [4, null, null],
      back_right: [5, null, null],
    };
    for (const k of Object.keys(over)) base[k] = [over[k], null, null];
    return new Map(Object.entries(base));
  };
  const payload = (e: Entry): any => altPayload(slotOrder, head, e, { craftId: -10, secondCraftId: null });

  // 1) 只换后排左：前排（未换）在前，后排"换掉的"在前、"没换的"在后
  let p = payload(entry({ back_left: 9 }));
  require_(JSON.stringify(p.positions) === JSON.stringify(slotOrder), `只换后排左的顺序不对：${JSON.stringify(p.positions)}`);
  require_(JSON.stringify(p.changed) === JSON.stringify([0, 0, 1, 0, 0]), `changed 不对：${JSON.stringify(p.changed)}`);
  require_(p.servantIds[2] === 9, `换上来的人没落在 back_left：${JSON.stringify(p.servantIds)}`);

  // 2) 只换前排中：前排里"换掉的"要排到该段最前
  p = payload(entry({ front_middle: 8 }));
  require_(
    JSON.stringify(p.positions) === JSON.stringify(["front_middle", "front_left", "back_left", "back_middle", "back_right"]),
    `前排换人后顺序不对：${JSON.stringify(p.positions)}`,
  );
  require_(JSON.stringify(p.changed) === JSON.stringify([1, 0, 0, 0, 0]), `changed 不对：${JSON.stringify(p.changed)}`);

  // 3) 同一侧内部换位（集合不变）⇒ 一个人都不算换
  p = payload(entry({ front_left: 2, front_middle: 1 }));
  require_(JSON.stringify(p.changed) === JSON.stringify([0, 0, 0, 0, 0]), `同侧换位被误判成换人：${JSON.stringify(p.changed)}`);

  // 4) 前后都换：前排换掉的 → 前排没换的 → 后排换掉的 → 后排没换的
  p = payload(entry({ front_middle: 8, back_right: 9 }));
  require_(
    JSON.stringify(p.positions) === JSON.stringify(["front_middle", "front_left", "back_right", "back_left", "back_middle"]),
    `前后都换时顺序不对：${JSON.stringify(p.positions)}`,
  );
  require_(JSON.stringify(p.changed) === JSON.stringify([1, 0, 1, 0, 0]), `changed 不对：${JSON.stringify(p.changed)}`);

  // 5) 去重键只看前后排集合：同侧换位不产生新键
  const k1 = entryKey(payload(entry()));
  const k2 = entryKey(payload(entry({ front_left: 2, front_middle: 1 })));
  require_(k1 === k2, "同侧换位应被视为同一支队伍（去重键不同）");
});

check(
  "trip_recheck_count_bounds",
  "⑨ 集合趟自由口径复评的条数上限：确定性 + 档位单调 + 落在 clamp 区间内（③-b 的靶子）",
)(() => {
  const rows: [number, number][] = [];
  for (const ms of [35000, 60000, 90000, 135000, 300000, 3600000]) {
    rows.push([ms, defaultTripRecheckCount(parseReq({ timeoutMs: ms }))]);
  }
  const vals = rows.map(([, v]) => v);
  require_(vals.every((v) => v >= 256 && v <= 2048), `非超级档越界（应落在 [256, 2048]）：${JSON.stringify(rows)}`);
  require_(
    vals.every((v, i) => i === 0 || vals[i - 1] <= v),
    `档位越大条数不应变小：${JSON.stringify(rows)}`,
  );
  require_(vals[0] === 256, `最短档应贴下界 256，实际 ${vals[0]}`);
  const sup = defaultTripRecheckCount(parseReq({ timeoutMs: 3600000, superMode: 10 }));
  require_(sup === Math.min(8192, vals[vals.length - 1] * 4), `超级模式应 ×4（上限 8192），实际 ${sup}`);
  require_(
    defaultTripRecheckCount(parseReq({ timeoutMs: 300000 })) === vals[4],
    "同一请求两次给出不同条数 ⇒ 不确定",
  );
});

check(
  "scoring_profile_differs",
  "坑 111：按点数 / 按倍率的「权重 + 口径」必须可区分（缓存键漏了它就会串味）",
)(() => {
  const mult = parseReq({ sortMode: "multiplier", baseBond: 0 });
  const points = parseReq({ sortMode: "points", baseBond: 1200 });
  const noBase = parseReq({ sortMode: "points", baseBond: 0 });
  const pick = (r: CalculationRequest): [boolean, number] => [usesPointsScoring(r), relaxedPercentWeight(r)];
  const a = pick(mult);
  const b = pick(points);
  const c = pick(noBase);
  require_(a[0] === false && a[1] === 1, `按倍率口径应为 (false, 1)，实际 ${JSON.stringify(a)}`);
  require_(b[0] === true && b[1] === 1200, `按点数口径应为 (true, 1200)，实际 ${JSON.stringify(b)}`);
  require_(JSON.stringify(a) !== JSON.stringify(b), "两种口径的「权重+口径」完全相同 ⇒ 挂在 ctx 上的缓存会串味");
  require_(JSON.stringify(c) === JSON.stringify(a), `按点数但没填基础牵绊应退回按倍率（否则全体同分），实际 ${JSON.stringify(c)}`);
});

check(
  "craft_dp_no_duplicate_nonrepeatable",
  "坑 109：DP 生成的礼装组合里，不可重复的礼装不得出现两次；可重复的应能占满槽位",
  { needsCtx: true },
)(async () => {
  const ctx = await loadCtx();
  const rep = repeatableCraftIds(ctx);
  const pool = cost12Pool(ctx);
  const scores = new Map<number, number>(pool.map((cid) => [cid, 1.12]));
  const out = dpTopCraftCombinations(ctx, pool, 6, 60, rep, null, scores, 12);
  require_(out.length > 0, "DP 一条组合都没返回");
  const bad = out.filter(([, combo]) => [...counts(combo)].some(([cid, n]) => !rep.has(cid) && n > 1));
  require_(bad.length === 0, `出现重复装同一张不可重复礼装：${JSON.stringify(bad.slice(0, 2))}`);
  require_(out.every(([cost]) => cost <= 60), `返回了超预算的组合：${JSON.stringify(out.slice(0, 2))}`);

  // 正控：可重复礼装要真能重复（不然"防重复"可能只是把可重复的也一起禁了）
  const repInCtx = [...rep].filter((cid) => ctx.crafts.has(cid));
  if (repInCtx.length === 0) throw new Skip("本库里没有可重复礼装（-10 通用5%）");
  const one = repInCtx[0];
  const repOut = dpTopCraftCombinations(ctx, [one], 3, 60, rep, null, new Map([[one, 1]]), 12);
  const combos = repOut.map(([, c]) => c);
  require_(
    combos.some((c) => c.filter((x) => x === one).length === 3),
    `可重复礼装没能占满 3 个槽位（实际 ${JSON.stringify(combos.slice(0, 3))}）`,
  );
});

check(
  "craft_enum_no_duplicate_nonrepeatable",
  "礼装组合枚举（走 generateCraftCombinationsWithCost 那条路）同样不得重复装",
  { needsCtx: true },
)(async () => {
  const ctx = await loadCtx();
  const rep = repeatableCraftIds(ctx);
  const pool = cost12Pool(ctx, 6);
  const out = generateCraftCombinationsWithCost(ctx, pool, 3, 300, null);
  require_(out.length > 0, "枚举一条组合都没返回");
  const bad = out.filter(([, combo]) => [...counts(combo)].some(([cid, n]) => !rep.has(cid) && n > 1));
  require_(bad.length === 0, `枚举里出现重复装同一张不可重复礼装：${JSON.stringify(bad.slice(0, 2))}`);
  const same = generateCraftCombinationsWithCost(ctx, pool, 3, 300, null);
  require_(JSON.stringify(same) === JSON.stringify(out), "同一输入两次枚举结果不同 ⇒ 非确定性");
});

// ---------------- 通用礼装的自动布置上限（2026-12-10） ----------------
check(
  "generic_craft_limits_parse",
  "通用礼装布置上限：默认 5/1/1/2，越界的夹到硬上限（5/2/1/6）",
)(async () => {
  const req = parseRequest({
    box: [{ id: 100100, stage: "fourth", maxBond: false }],
    genericCraftLimits: { "-10": 99, "-20": -3, "-22": 6 },
  });
  const got = (cid: number) => req.generic_craft_limits.get(cid);
  require_(got(-10) === 5, `-10 应夹到 5（实际 ${got(-10)}）`);
  require_(got(-20) === 0, `-20 负数应夹到 0（实际 ${got(-20)}）`);
  require_(got(-21) === 1, `-21 没传应取默认 1（实际 ${got(-21)}）`);
  require_(got(-22) === 6, `-22 应取 6（实际 ${got(-22)}）`);
  const dflt = parseRequest({ box: [{ id: 100100, stage: "fourth", maxBond: false }] });
  require_(
    dflt.generic_craft_limits.get(-10) === 5 &&
      dflt.generic_craft_limits.get(-20) === 1 &&
      dflt.generic_craft_limits.get(-21) === 1 &&
      dflt.generic_craft_limits.get(-22) === 2,
    "不传时应是默认 5/1/1/2",
  );
});

check(
  "generic_craft_limits_enum",
  "通用礼装布置上限：组合枚举里同一张的份数不超过设置值（0 = 完全不放）",
  { needsCtx: true },
)(async () => {
  const ctx = await loadCtx();
  const pool = [...cost12Pool(ctx, 4), -10];
  const limits = new Map<number, number>([[-10, 2]]);
  const out = generateCraftCombinationsWithCost(ctx, pool, 4, 5000, null, limits);
  require_(out.length > 0, "枚举一条组合都没返回");
  const bad = out.filter(([, combo]) => combo.filter((x) => x === -10).length > 2);
  require_(bad.length === 0, `出现超过 2 份的组合：${JSON.stringify(bad.slice(0, 2))}`);
  require_(
    out.some(([, combo]) => combo.filter((x) => x === -10).length === 2),
    "上限 2 时应当能出现「正好 2 份」的组合",
  );
  const zero = generateCraftCombinationsWithCost(ctx, pool, 4, 5000, null, new Map([[-10, 0]]));
  const badZero = zero.filter(([, combo]) => combo.includes(-10));
  require_(badZero.length === 0, `上限 0 时不该出现 -10：${JSON.stringify(badZero.slice(0, 2))}`);
});

// ---------------- T1 便宜界（暂时没接进主循环，但性质必须钉死） ----------------
// 为什么现在就钉：它是"两步筛选"的唯一前提（先便宜界筛、再精确界），而它只在探针里
// （`.temp\ts\t1_legality.mjs`）验过 —— 探针活不过换机器，而且**"真实串上 0 反例"不等于合法**
// （2026-10-24 这两条断言当场抓出真错，见下面 pinned 现场）。两条断言各自守一头：
//   ① 单元：礼装项上界 ≥ 同一批礼装的整数最优（守 Cost / 免费槽 / 可重复三件事）；
//   ② 整链：便宜界 ≥ 主循环真正用的精确界（任何一套阵容都不许反过来）。

type ToyCraft = { id: number; cost: number; val: number; rep: boolean };

/** 造一个只含「礼装价目表」的最小 ctx：fractionalCraftBound 只读 ctx.crafts（Cost 与 repeatable）。 */
function toyCraftCtx(crafts: ToyCraft[]): DataContext {
  const m = new Map<number, any>();
  for (const c of crafts) m.set(c.id, { id: c.id, cost: c.cost, repeatable: c.rep, is_bond_ce: false });
  return { crafts: m } as unknown as DataContext;
}
/** 穷举「整数最优」：每张取 0/1（可重复的取 0..剩余槽）；免费槽**优先免最贵的**（这只是可行性最有利的排法）。 */
function toyIntegerOptimum(crafts: ToyCraft[], slots: number, budget: number, freeCount: number): number {
  let best = 0;
  const counts = new Array(crafts.length).fill(0);
  const walk = (i: number, usedSlots: number): void => {
    if (i === crafts.length) {
      const costs: number[] = [];
      let val = 0;
      for (let k = 0; k < crafts.length; k++) {
        for (let c = 0; c < counts[k]; c++) costs.push(crafts[k].cost);
        val += counts[k] * crafts[k].val;
      }
      costs.sort((a, b) => b - a);
      let paid = 0;
      for (let k = Math.min(freeCount, costs.length); k < costs.length; k++) paid += costs[k];
      if (paid <= budget + 1e-9 && val > best) best = val;
      return;
    }
    const room = slots - usedSlots;
    const maxCopies = crafts[i].rep ? room : Math.min(1, room);
    for (let c = 0; c <= maxCopies; c++) {
      counts[i] = c;
      walk(i + 1, usedSlots + c);
    }
    counts[i] = 0;
  };
  walk(0, 0);
  return best;
}

check(
  "fractional_craft_bound_ge_integer_optimum",
  "T1 的礼装项（两条松弛取小）必须 ≥ 同一批礼装实际能取到的整数最优（守 Cost + 免费槽 + 可重复）",
)(async () => {
  const rng = makeRng(20261024);
  const rounds = 400;
  let tight = 0;
  let gapped = 0;
  let worstGap = 0;
  let worstDesc = "";
  for (let t = 0; t < rounds; t++) {
    const nCrafts = 2 + Math.floor(rng.random() * 6); // 2..7
    const slots = 1 + Math.floor(rng.random() * 5); // 1..5
    const freeCount = rng.random() < 0.5 ? 0 : Math.min(slots, 1 + Math.floor(rng.random() * 2)); // 0..2
    const budget = rng.choice([0, 12, 24, 40, 60]);
    const crafts: ToyCraft[] = [];
    for (let i = 0; i < nCrafts; i++) {
      crafts.push({
        id: 990000 + i, // 远离通用 5% 那类可重复礼装的 id
        cost: rng.choice([0, 4, 8, 12, 20]),
        val: rng.random() < 0.1 ? 0 : Math.round(rng.random() * 2000) / 1000,
        rep: rng.random() < 0.2,
      });
    }
    const toy = toyCraftCtx(crafts);
    const scores = new Map<number, number>(crafts.map((c) => [c.id, c.val]));
    const zero = freeCount > 0 ? Array.from({ length: slots }, (_, i) => i < freeCount) : null;
    const cheap = fractionalCraftBound(toy, scores, slots, budget, zero);
    const opt = toyIntegerOptimum(crafts, slots, budget, freeCount);
    require_(
      cheap >= opt - 1e-9,
      `上界低于整数最优：cheap=${cheap.toFixed(6)} < opt=${opt.toFixed(6)}` +
        `（slots=${slots} budget=${budget} free=${freeCount} crafts=${JSON.stringify(crafts)}）`,
    );
    // 最松的那一版（完全不管 Cost）也得是上界 —— 它是"②那一半"的底座，坏了会让上面的取小失去意义
    require_(
      cheapCraftBound(toy, scores, slots) >= opt - 1e-9,
      `忽略 Cost 的"每槽取最大分"低于整数最优：slots=${slots} crafts=${JSON.stringify(crafts)}`,
    );
    const gap = cheap - opt;
    if (gap < 1e-9) tight += 1;
    else gapped += 1;
    if (gap > worstGap) {
      worstGap = gap;
      worstDesc = `slots=${slots} budget=${budget} free=${freeCount}`;
    }
  }
  require_(tight > 0, `${rounds} 组玩具里没有一组「上界 = 整数最优」⇒ 用例分布不像真实礼装局面`);
  require_(gapped > 0, `${rounds} 组玩具里没有一组「上界 > 整数最优」⇒ 用例没测到"放松"的那一面`);

  // 回归现场（2026-10-24 由这条断言抓出的真错）：槽数紧 + Cost 悬殊时，
  // 旧实现（守槽数的单价贪心）先取 B/E/A/C 各一件 ⇒ 5.185，**低于真值 5.535**（E×3 + C）。
  const pinned: ToyCraft[] = [
    { id: 990001, cost: 8, val: 1.247, rep: false },
    { id: 990002, cost: 0, val: 0.937, rep: false },
    { id: 990003, cost: 20, val: 1.734, rep: false },
    { id: 990004, cost: 0, val: 1.267, rep: true },
  ];
  const pinnedToy = toyCraftCtx(pinned);
  const pinnedScores = new Map<number, number>(pinned.map((c) => [c.id, c.val]));
  const pinnedOpt = toyIntegerOptimum(pinned, 4, 0, 2);
  const pinnedCheap = fractionalCraftBound(pinnedToy, pinnedScores, 4, 0, [true, true, false, false]);
  require_(Math.abs(pinnedOpt - 5.535) < 1e-9, `回归现场的整数最优应是 5.535（E×3 + C），实算 ${pinnedOpt}`);
  require_(
    pinnedCheap >= pinnedOpt - 1e-9,
    `回归现场又击穿：旧算法 5.185 < 真值 ${pinnedOpt}，现在给 ${pinnedCheap.toFixed(3)}`,
  );

  console.log(
    `       · ${rounds} 组玩具：上界 = 整数最优 ${tight} 组 / 上界更高 ${gapped} 组，最大 gap ${worstGap.toFixed(3)}（${worstDesc}）；` +
      `回归现场（旧算法 5.185 < 真值 5.535）现在 = ${pinnedCheap.toFixed(3)}`,
  );
});

check(
  "cheap_bound_ge_exact_bound",
  "T1（便宜界）必须 ≥ T2（主循环真正用的精确界）—— 反过来就是误杀真队，两步筛选的前提",
  { needsCtx: true },
)(async () => {
  const ctx = await loadCtx();
  const allIds = [...ctx.servants.values()].map((s) => s.id).sort((a, b) => a - b);
  const rng = makeRng(20261024);
  const shapes = 6;
  let pairs = 0;
  let minSlack = Infinity;
  let maxSlack = -Infinity;
  let sumSlack = 0;
  const bad: [number, number, number][] = [];
  for (let s = 0; s < shapes; s++) {
    // 小 Box + 短预算：一轮就够跑出几百次上界比较；冠位形状专门覆盖「免费槽（第二礼装位）」
    const boxIds = rng.sample(allIds, rng.choice([10, 12, 14]));
    const crown = rng.random() < 0.4;
    const req = parseRequest({
      box: boxIds.map((sid) => ({
        id: sid,
        stage: rng.choice(["fourth", "third", "second", "initial"]),
        maxBond: rng.random() < 0.15,
        bondSwitch1: rng.random() < 0.8,
        bondSwitch2: rng.random() < 0.3,
      })),
      mode: crown ? "crown" : "normal",
      crownPositions: crown ? ["front_left", "front_right"] : [],
      costLimit: rng.choice([100, 108, 112, 116]),
      topN: 20,
      timeoutMs: 1500,
      craftPoolSize: 60,
      sortMode: "multiplier",
      strategy: "total_max",
      baseBond: 0,
      activityBonus: rng.choice([0, 0, 0.5]),
    });
    const hooks: SearchHooks = {
      onBound: ({ ub, cheap }) => {
        pairs += 1;
        const slack = cheap - ub;
        if (slack < -1e-9 && bad.length < 5) bad.push([ub, cheap, slack]);
        if (slack < minSlack) minSlack = slack;
        if (slack > maxSlack) maxSlack = slack;
        sumSlack += slack;
      },
    };
    await searchTopTeams(ctx, req, null, null, hooks);
  }
  require_(pairs >= 500, `只有 ${pairs} 次可比的上界计算 —— 太少，判不出合法性（预算或库不对）`);
  if (bad.length > 0) {
    const worst = bad.reduce((a, b) => (b[2] < a[2] ? b : a));
    require_(
      false,
      `便宜界低于精确界：${bad.length} 组反例（共 ${pairs} 组），最差 slack ${worst[2].toFixed(6)}` +
        `（精确 ${worst[0].toFixed(6)} vs 便宜 ${worst[1].toFixed(6)}）`,
    );
  }
  console.log(
    `       · ${shapes} 个形状 / 可比 ${pairs} 次：反例 0；便宜界 − 精确界 平均 ${(sumSlack / pairs).toFixed(4)}、` +
      `最大 ${maxSlack.toFixed(4)}、最小 ${minSlack.toFixed(4)}`,
  );
});

check(
  "upper_bound_ge_actual",
  "坑 113/94：剪枝上界必须 ≥ 同阵容的实际分（本用例形状未发现击穿；r7 形状见坑 113）",
  { needsCtx: true },
)(async () => {
  const ctx = await loadCtx();
  // 用例形状贴近真实场景：骑阶 + 戴冠战（6 个礼装位、礼装 Cost 多为 12）
  const servantIds = [...ctx.servants.values()]
    .filter((s) => s.servant_class === "rider")
    .map((s) => s.id)
    .sort((a, b) => a - b)
    .slice(0, 80);
  require_(servantIds.length >= 20, `种子库里骑阶从者太少（${servantIds.length}）`);
  const req = parseRequest({
    box: servantIds.map((sid) => ({ id: sid, stage: "fourth", maxBond: false })),
    mode: "crown",
    crownPositions: ["front_left", "front_right"],
    classGroup: "rider",
    costLimit: 115,
    topN: 200,
    // 预算别压太低：这个形状光是"生成候选池 + 枚举组合"就要 ~25 秒（坑 118）
    timeoutMs: 90000,
    craftPoolSize: 60,
    sortMode: "multiplier",
    strategy: "total_max",
    baseBond: 0,
  });

  const ubByPlayers = new Map<string, number>();
  const hooks: SearchHooks = {
    upperBound: (...args: any[]): number => {
      const v = (relaxedScoreUpperBoundRef as any)(...args);
      const players = args[2] as any[];
      const key = players.map((p) => p.servant_id).sort((a, b) => a - b).join(",");
      // 不按人数过滤：5 人（借助战）与 6 人（全自出）两种形状都要比，键里已含全部 id
      if (v !== undefined) ubByPlayers.set(key, Math.max(ubByPlayers.get(key) ?? -1e18, Number(v)));
      return v;
    },
  };
  const res = await searchTopTeams(ctx, req, null, null, hooks);

  const playersKey = (ids: number[]): string => [...new Set(ids)].sort((a, b) => a - b).join(",");
  const actualByPlayers = new Map<string, number>();
  const rows = res.top20 ?? [];
  const note = (ids: number[], score: any): void => {
    if (score === null || score === undefined) return;
    const key = playersKey(ids);
    if (ids.length > 0) actualByPlayers.set(key, Math.max(actualByPlayers.get(key) ?? -1e18, Number(score)));
  };
  for (const it of rows) {
    const score = it.totalMultiplier ?? it.multiplier ?? it.score;
    const team = it.team ?? [];
    const ids = team.filter((m: any) => !m.isSupport).map((m: any) => Number(m.servantId));
    note(ids, score);
    const supIds = new Set(team.filter((m: any) => m.isSupport).map((m: any) => Number(m.servantId)));
    for (const alt of it.sameScoreTeams ?? []) {
      const altIds = (alt.servantIds ?? []).map((x: any) => Number(x)).filter((x: number) => !supIds.has(x));
      note(altIds, score);
    }
  }

  const pairs: [string, number, number][] = [];
  for (const [k, actual] of actualByPlayers) {
    const ub = ubByPlayers.get(k);
    if (ub !== undefined) pairs.push([k, actual, ub]);
  }
  require_(
    pairs.length > 0,
    `没有一组「同阵容既有上界又有实际分」可比较（上界记录 ${ubByPlayers.size} / 实际记录 ${actualByPlayers.size}）`,
  );
  const gaps = pairs.map(([k, a, u]) => [a - u, k, a, u] as [number, string, number, number]);
  gaps.sort((x, y) => y[0] - x[0]);
  const [worstGap, worstKey, worstA, worstU] = gaps[0];
  const broken = gaps.filter((g) => g[0] > 1e-9);
  console.log(
    `       · 覆盖：上界记录 ${ubByPlayers.size} 个阵容 / 结果侧 ${actualByPlayers.size} 个阵容 ⇒ 可比 ${pairs.length} 组；最大缺口 ${worstGap.toFixed(4)}`,
  );
  require_(
    worstGap <= 1e-9,
    `上界被击穿：${broken.length}/${pairs.length} 组「实际 > 上界」，最大缺口 ${worstGap.toFixed(4)}` +
      `（实际 ${worstA.toFixed(4)} vs 上界 ${worstU.toFixed(4)}，阵容 ${worstKey}）`,
  );
});

check(
  "download_retries_transient_failures",
  "坑 121：大文件下载中途偶发断开要自动重试，别整条白跑（Atlas 实测在 84% 断过）",
)(async () => {
  const payload = Buffer.from("0123456789".repeat(10), "utf8");
  const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "fgo-dl-retry-"));
  try {
    // ① 前两次抛错、第三次成功 ⇒ 文件必须完整、且确实重试了
    let calls = 0;
    const flaky = async (): Promise<[Uint8Array, number]> => {
      calls += 1;
      if (calls <= 2) throw new Error("simulated SSL EOF");
      return [new Uint8Array(payload), payload.length];
    };
    const okPath = path.join(tmpdir, "ok.json");
    await downloadToCache("http://example.invalid/x.json", okPath, "retry-test", null, () => {}, {
      rangeRaw: flaky,
      retryWaitMs: 10,
    });
    require_(fs.existsSync(okPath), "重试成功后文件不存在");
    require_(
      Buffer.compare(fs.readFileSync(okPath), payload) === 0,
      `重试后文件内容不完整（${fs.statSync(okPath).size} 字节）`,
    );
    require_(calls === 3, `应「失败 2 次 + 成功 1 次」共 3 次调用，实际 ${calls} 次`);

    // ② 一直失败 ⇒ 用满重试次数后必须抛错（不能静默返回半截文件）
    calls = 0;
    const broken = async (): Promise<[Uint8Array, number]> => {
      calls += 1;
      throw new Error("always broken");
    };
    let raised = false;
    try {
      await downloadToCache("http://example.invalid/y.json", path.join(tmpdir, "bad.json"), "retry-test", null, () => {}, {
        rangeRaw: broken,
        retryWaitMs: 10,
      });
    } catch {
      raised = true;
    }
    require_(raised, "永久失败时必须抛错，不能当成下载成功");
    require_(calls === 4, `重试次数应为 4（1 次 + 3 次重试），实际调用 ${calls} 次`);
  } finally {
    fs.rmSync(tmpdir, { recursive: true, force: true });
  }
});

check(
  "download_range_decodes_gzip_exactly_once",
  "坑 124：Node 的 fetch 会自动解 gzip 却仍留着 content-encoding 头 → 别再「看头解压」，否则解两次报 incorrect header check",
)(async () => {
  const plain = Buffer.from(
    JSON.stringify([{ id: 1, name: "アルトリア", costume: { "1": "霊衣" } }, { id: 2 }]),
    "utf8",
  );
  // ① 纯函数层：真 gzip 要解开；明文（哪怕响应头说是 gzip）必须原样通过
  const gz = zlib.gzipSync(plain);
  require_(
    Buffer.compare(Buffer.from(gunzipIfNeeded(new Uint8Array(gz))), plain) === 0,
    "gunzipIfNeeded 没能解开真正的 gzip 体",
  );
  require_(
    Buffer.compare(Buffer.from(gunzipIfNeeded(new Uint8Array(plain))), plain) === 0,
    "gunzipIfNeeded 对明文又解了一次（线上就是这句报 incorrect header check）",
  );

  // ② 端到端：本地服务器照 Atlas 的样子回「206 + Range + content-encoding: gzip + gzip 体」，
  //    下载结果必须逐字节等于明文原文（顺带验 content-range 里的总长度解析）
  const server = http.createServer((_req, res) => {
    const body = zlib.gzipSync(plain);
    res.writeHead(206, {
      "Content-Type": "application/json",
      "Content-Encoding": "gzip",
      "Content-Range": `bytes 0-${plain.length - 1}/${plain.length}`,
      "Content-Length": String(body.length),
    });
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  try {
    const port = (server.address() as any).port;
    const [data, total] = await downloadRangeRaw(`http://127.0.0.1:${port}/nice_servant.json`, 0, plain.length - 1);
    require_(
      Buffer.compare(Buffer.from(data), plain) === 0,
      `下载回来的字节不对：拿到 ${data.length} 字节，应以 ${JSON.stringify(plain.subarray(0, 12).toString())} 开头，` +
        `实际是 ${JSON.stringify(Buffer.from(data).subarray(0, 12).toString())}`,
    );
    require_(total === plain.length, `content-range 总长度解析错：应为 ${plain.length}，实际 ${total}`);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

check(
  "download_json_gzip_streams_decompressed",
  "2026-10-27：大 JSON 导出改走 gzip 直传（实测体积 1/9、耗时 1/2~1/4）。锁定「拿到的是解压后的原文」和「失败不留 .part、要抛错给调用方退回分段下载」",
)(async () => {
  const plain = Buffer.from(JSON.stringify([{ id: 7, name: "テスト", skills: [{ id: 1 }] }]), "utf8");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fgo-dlgzip-"));
  const makeServer = (mode: "gzip" | "identity" | "boom") =>
    http.createServer((req, res) => {
      if (req.method === "HEAD") {
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(plain.length) });
        res.end();
        return;
      }
      if (mode === "boom") {
        res.writeHead(500);
        res.end("nope");
        return;
      }
      const body = mode === "gzip" ? zlib.gzipSync(plain) : plain;
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "Content-Length": String(body.length),
      };
      if (mode === "gzip") headers["Content-Encoding"] = "gzip";
      res.writeHead(200, headers);
      res.end(body);
    });
  try {
    // ① 服务端照 Atlas 的样子给 gzip 体 → 落盘的必须是**解压后**的原文（fetch 已自动解压）
    // ② 服务端忽略 Accept-Encoding 直接给明文 → 也必须原样落盘，不能又解一次
    for (const mode of ["gzip", "identity"] as const) {
      const server = makeServer(mode);
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
      try {
        const port = (server.address() as any).port;
        const dest = path.join(dir, `${mode}.json`);
        await downloadJsonGzip(`http://127.0.0.1:${port}/x.json`, dest, "x", () => {});
        const got = fs.readFileSync(dest);
        require_(
          Buffer.compare(got, plain) === 0,
          `${mode}：落盘字节不对（${got.length} 字节，应为 ${plain.length} 字节）`,
        );
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    }
    // ③ 服务端 500：必须抛错（调用方靠它退回分段下载），且不留 .part 垃圾
    const boom = makeServer("boom");
    await new Promise<void>((r) => boom.listen(0, "127.0.0.1", () => r()));
    try {
      const port = (boom.address() as any).port;
      const dest = path.join(dir, "boom.json");
      let threw = false;
      try {
        await downloadJsonGzip(`http://127.0.0.1:${port}/x.json`, dest, "x", () => {});
      } catch {
        threw = true;
      }
      require_(threw, "服务端 500 时没有抛错，调用方就不会退回分段下载");
      require_(!fs.existsSync(dest), "失败后不该生成目标文件");
      require_(!fs.existsSync(dest.replace(/\.json$/, ".part")), "失败后留下了 .part 临时文件");
    } finally {
      await new Promise<void>((r) => boom.close(() => r()));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check(
  "etag_ignores_content_encoding_variant",
  "坑 125：Atlas 的 ETag 带 Vary: Accept-Encoding（gzip 变体多 `-gzip`）→ 「检查更新」不能因为编码形态不同就报有更新",
)(async () => {
  const cases: [string, string][] = [
    ['"abc123"', '"abc123"'],
    ['"abc123-gzip"', '"abc123"'],
    ['"abc123-br"', '"abc123"'],
    ["abc123-gzip", "abc123"],
    ["", ""],
  ];
  for (const [raw, want] of cases) {
    const got = normalizeEtag(raw);
    require_(got === want, `normalizeEtag(${JSON.stringify(raw)}) = ${JSON.stringify(got)}，应为 ${JSON.stringify(want)}`);
  }
  // 两代引擎对同一份数据拿到的 ETag 必须归一成同一个值，否则"数据没变也提示有更新"
  require_(
    normalizeEtag('"dmd5s4z6u461158f6g-gzip"') === normalizeEtag('"dmd5s4z6u461158f6g"'),
    "gzip 变体与 identity 变体的 ETag 归一后仍不相等",
  );
});

check(
  "costume_kind_name_prefix",
  "灵衣类型只从「更新数据」raw 名称前缀判别：簡易霊衣/简易灵衣和眼镜灵衣都算简易；普通名字不猜",
)(() => {
  require_(classifyCostumeKind("簡易霊衣：風王結界") === "simple", "「簡易霊衣：」应判为 simple");
  require_(classifyCostumeKind("简易灵衣：风王结界") === "simple", "「简易灵衣：」应判为 simple");
  require_(classifyCostumeKind("メガネ霊衣：はじめちゃんグラス") === "simple", "「メガネ霊衣：」属简易，应为 simple");
  require_(classifyCostumeKind("眼镜灵衣：小一眼镜") === "simple", "「眼镜灵衣：」属简易，应为 simple");
  require_(classifyCostumeKind("オリンピアの体操服") === "normal", "没有前缀的普通灵衣应为 normal");
  require_(classifyCostumeKind("") === "normal", "空字符串应为 normal");
});

check(
  "cost_override_request_scoped",
  "玛修 Cost 可调（0/16）：覆盖只对本次请求生效，不能污染被复用的 ctx（13 档指纹 / 安卓宿主都复用 ctx）",
  { needsCtx: true },
)(async () => {
  const base = await loadCtx();
  const mash = base.servants.get(800100);
  require_(!!mash, "库里没有玛修（800100）");
  const before = mash!.cost;
  const patched = withServantCostOverrides(base, costOverridesOf([{ servant_id: 800100, cost_override: 16 }]));
  require_(
    patched.servants.get(800100)!.cost === 16,
    `覆盖后玛修 Cost 应是 16，实际 ${patched.servants.get(800100)!.cost}`,
  );
  require_(
    base.servants.get(800100)!.cost === before,
    `覆盖把原 ctx 也改了（${before} → ${base.servants.get(800100)!.cost}），下次请求会带着错值`,
  );
  require_(patched.crafts === base.crafts, "除 servants 外应保持同一引用（别把挂在 ctx 上的缓存也复制掉）");
  require_(
    patched.servant_mask(800100, "fourth") === base.servant_mask(800100, "fourth"),
    "改 Cost 不该影响特性掩码",
  );
  // 没有覆盖时必须原样返回（零开销，也不破坏别处的对象相等判断）
  require_(withServantCostOverrides(base, new Map()) === base, "没有覆盖时应原样返回 ctx");
  require_(
    withServantCostOverrides(base, costOverridesOf([{ servant_id: 800100, cost_override: null }])) === base,
    "costOverride=null 表示不覆盖，不该造新 ctx",
  );
  const parsed = costOverridesOf([{ servant_id: 800100, cost_override: 0 }, { servant_id: 1 }]);
  require_(
    parsed.size === 1 && parsed.get(800100) === 0,
    `costOverridesOf 应只收 800100=0，实际 ${JSON.stringify([...parsed])}`,
  );
});

check(
  "upper_bound_ge_actual_sweep",
  "坑 94/113：随机形状上也不能出现「真实 > 上界」（上界合法性的常驻反例搜索）",
  { needsCtx: true },
)(async () => {
  const ctx = await loadCtx();
  const allIds = [...ctx.servants.values()].map((s) => s.id).sort((a, b) => a - b);
  const rng = makeRng(20261023);
  let shapes = 0;
  let pairs = 0;
  let worstSlack = 0;
  const bad: [number[], number, number][] = [];
  try {
    for (let s = 0; s < UB_SWEEP_SHAPES; s++) {
      const boxIds = rng.sample(allIds, rng.choice([8, 10, 12]));
      const crown = rng.random() < 0.4;
      const raw = {
        box: boxIds.map((sid) => ({
          id: sid,
          stage: rng.choice(["fourth", "third", "second", "initial"]),
          maxBond: rng.random() < 0.15,
          bondSwitch1: rng.random() < 0.8,
          bondSwitch2: rng.random() < 0.3,
        })),
        mode: crown ? "crown" : "normal",
        crownPositions: crown ? ["front_left", "front_right"] : [],
        costLimit: rng.choice([100, 108, 112, 116]),
        topN: 20,
        timeoutMs: UB_SWEEP_BUDGET_MS,
        craftPoolSize: 60,
        // 只测「倍率口径 + baseBond 0」：这样上界与结果行的 totalMultiplier 同量纲
        sortMode: "multiplier",
        strategy: "total_max",
        baseBond: 0,
        activityBonus: rng.choice([0, 0, 0.5]),
      };
      const req = parseRequest(raw);
      const ubByPlayers = new Map<string, number>();
      const hooks: SearchHooks = {
        upperBound: (...args: any[]): number => {
          const v = (relaxedScoreUpperBoundRef as any)(...args);
          const players = args[2] as any[];
          const counted = players.map((p) => p.servant_id);
          const key = playersKeyOf(counted);
          if (v !== undefined) ubByPlayers.set(key, Math.max(ubByPlayers.get(key) ?? -1e18, Number(v)));
          return v;
        },
      };
      const res = await searchTopTeams(ctx, req, null, null, hooks);
      shapes += 1;
      for (const it of res.top20 ?? []) {
        const score = it.totalMultiplier ?? it.multiplier;
        if (score === null || score === undefined) continue;
        const ids = (it.team ?? []).filter((m: any) => !m.isSupport).map((m: any) => Number(m.servantId));
        const key = playersKeyOf(ids);
        const ub = ubByPlayers.get(key);
        if (ub === undefined) continue;
        pairs += 1;
        worstSlack = Math.max(worstSlack, ub - Number(score));
        if (Number(score) > ub + 1e-9) bad.push([ids.sort((a, b) => a - b), Number(score), ub]);
      }
    }
  } finally {
    /* 钩子随调用结束，无需还原 */
  }

  require_(pairs >= 20, `可比组太少（${pairs} 组）——预算太小或库不对，判不出合法性`);
  if (bad.length > 0) {
    const worst = bad.reduce((a, b) => (b[1] - b[2] > a[1] - a[2] ? b : a));
    require_(
      false,
      `上界被击穿 ${bad.length} 组（共 ${pairs} 组），最差：真实 ${worst[1].toFixed(4)} > 上界 ${worst[2].toFixed(4)}，阵容 ${worst[0]}`,
    );
  }
  console.log(
    `       · 反例搜索：${shapes} 个形状 / 可比 ${pairs} 组 ／ 反例 0 ／ 最大松弛 ${worstSlack.toFixed(4)}`,
  );
});

check(
  "crown_servant_ids_forced_into_pool",
  "冠位名单：crownServantIds 里的从者被保送进候选池（只替换、不追加），默认不传时 forced 里没有他们",
  { needsCtx: true },
)(async () => {
  const ctx = await loadCtx();
  const allIds = [...ctx.servants.values()].map((s) => s.id).sort((a, b) => a - b);
  const rng = makeRng(20261101);
  const boxIds = rng.sample(allIds, 12);
  const roster = boxIds.slice(0, 3);
  const base = {
    box: boxIds.map((sid) => ({ id: sid, stage: "fourth", maxBond: false })),
    mode: "crown",
    crownPositions: ["front_left"],
    costLimit: 116,
    topN: 20,
    timeoutMs: 1500,
    craftPoolSize: 60,
    sortMode: "multiplier",
    strategy: "total_max",
    baseBond: 0,
  };
  const seen: { normal?: any; crown?: any } = {};
  const hooks = (key: "normal" | "crown"): SearchHooks => ({
    onPool: (info) => {
      seen[key] = info;
    },
  });
  await searchTopTeams(ctx, parseRequest(base), null, null, hooks("normal"));
  await searchTopTeams(ctx, parseRequest({ ...base, crownServantIds: roster }), null, null, hooks("crown"));
  if (!seen.normal || !seen.crown) throw new Skip("两次搜索都没触发候选池构建（预算太小）");

  const normal = seen.normal as { ids: number[]; cap: number; forced: number[] };
  const crown = seen.crown as { ids: number[]; cap: number; forced: number[] };
  require_(
    !roster.some((sid) => normal.forced.includes(sid)),
    `不传字段时不该有保送：forced=${JSON.stringify(normal.forced)}`,
  );
  require_(
    roster.every((sid) => crown.forced.includes(sid)),
    `名单内从者没被保送：名单 ${JSON.stringify(roster)}，forced ${JSON.stringify(crown.forced)}`,
  );
  require_(
    roster.every((sid) => crown.ids.includes(sid)),
    `名单内从者不在候选池里：${JSON.stringify(crown.ids)}`,
  );
  require_(
    crown.ids.length <= crown.cap && crown.ids.length === normal.ids.length,
    `池子被撑大了（应"只替换不追加"）：${normal.ids.length} → ${crown.ids.length}（cap ${crown.cap}）`,
  );
  console.log(`       · 池 ${crown.ids.length}（cap ${crown.cap}）／保送 ${JSON.stringify(roster)} 全在池内`);
});

check(
  "crown_auto_servants_per_team",
  "名单成员自动算冠位：**关**时只有静态冠位位；**开**时自由位挑中的名单成员也吃第二个礼装位（第二槽 Cost 记 0），得分不低于关",
  { needsCtx: true },
)(async () => {
  const ctx = await loadCtx();
  const allIds = [...ctx.servants.values()].map((s) => s.id).sort((a, b) => a - b);
  const rng = makeRng(20261101);
  const boxIds = rng.sample(allIds, 14);
  const roster = boxIds.slice(0, 3);
  const base = {
    box: boxIds.map((sid) => ({ id: sid, stage: "fourth", maxBond: false })),
    mode: "crown",
    crownPositions: ["front_left"],
    fixedServants: [{ position: "front_left", servantId: roster[0] }],
    crownServantIds: roster,
    costLimit: 116,
    topN: 12,
    timeoutMs: 3000,
    craftPoolSize: 60,
    sortMode: "multiplier",
    strategy: "total_max",
    baseBond: 0,
  } as any;
  const runOnce = async (auto: boolean) => {
    const p: any = { ...base };
    if (auto) p.crownAutoServants = true;
    const res = await searchTopTeams(ctx, parseRequest(p), null, null);
    return (res.top20 ?? []) as any[];
  };
  const off = await runOnce(false);
  const on = await runOnce(true);
  for (const row of [...off, ...on]) {
    require_(
      Number(row.costUsed) <= base.costLimit,
      `#${row.rank} 自动冠位换位后 Cost 超上限：${row.costUsed} > ${base.costLimit}`,
    );
    // 礼装 1-换必须从当前最优队改一格，不能退回最初的队伍复制：那会让同一张不可重复礼装
    // 在换走之后又被放回另一格，整队同一张出现两次（2026-12-27 反馈）。
    const repIds = repeatableCraftIds(ctx);
    const craftCount = new Map<number, number>();
    for (const m of row.team ?? []) {
      if (m.isSupport) continue;
      for (const cid of [m.craftId, m.secondCraftId]) {
        if (cid !== null && cid !== undefined) craftCount.set(cid, (craftCount.get(cid) ?? 0) + 1);
      }
    }
    const dupCids = [...craftCount].filter(([cid, n]) => n > 1 && !repIds.has(cid));
    require_(
      dupCids.length === 0,
      `#${row.rank} 同队重复使用了不可重复礼装：${JSON.stringify(dupCids)}`,
    );
  }
  if (!off.length || !on.length) throw new Skip("搜索没出结果（预算太小）");
  const rosterSet = new Set(roster.map(Number));
  const crownsOf = (row: any): string[] =>
    (row.team ?? []).filter((m: any) => !m.isSupport && m.isCrown).map((m: any) => m.position);

  for (const row of off) {
    const bad = crownsOf(row).filter((pos: string) => pos !== "front_left");
    require_(
      bad.length === 0,
      `关掉时不该有额外的冠位位，实际多出 ${JSON.stringify(bad)}`,
    );
  }
  let autoSeen = 0;
  for (const row of on) {
    for (const m of row.team ?? []) {
      if (m.isSupport) continue;
      if (!rosterSet.has(Number(m.servantId))) continue;
      require_(
        m.isCrown === true,
        `名单成员 ${m.servantId} 在 ${m.position} 却没被算成冠位`,
      );
      if (m.position !== "front_left") {
        autoSeen += 1;
        require_(
          m.secondCraftId !== null && m.secondCraftId !== undefined,
          `自动冠位位 ${m.position} 没有第二个礼装（${JSON.stringify(m.secondCraftId)}）`,
        );
      }
    }
  }
  if (autoSeen === 0) throw new Skip("这组形状里自由位没挑到名单成员（等于没测到自动冠位）");
  // 同分替补也必须守住冠位规则：换进来的人若不在名单里，就不能接着占原位置的冠位/第二礼装。
  let altSeen = 0;
  for (const row of on) {
    for (const alt of row.sameScoreTeams ?? []) {
      altSeen += 1;
      const sids: any[] = alt.servantIds ?? [];
      const seconds: any[] = alt.secondCraftIds ?? [];
      const positions: string[] = alt.positions ?? [];
      for (let k = 0; k < sids.length; k += 1) {
        if (seconds[k] === null || seconds[k] === undefined) continue;
        const crown = positions[k] === "front_left" || rosterSet.has(Number(sids[k]));
        require_(
          crown,
          `同分替补把第二礼装放在非冠位从者 ${sids[k]} 的位置 ${positions[k]} 上（替补 ${JSON.stringify(alt)}）`,
        );
      }
    }
  }
  if (altSeen === 0) throw new Skip("这组形状里没有同分替补（等于没测到冠位约束）");
  const topOff = Number(off[0].totalMultiplier || 0);
  const topOn = Number(on[0].totalMultiplier || 0);
  require_(topOn >= topOff - 1e-9, `开关打开后 top1 反而变低：${topOff} → ${topOn}`);
  console.log(
    `       · 关 top1 ${topOff.toFixed(3)} ｜ 开 top1 ${topOn.toFixed(3)} ｜ 自动冠位命中 ${autoSeen} 处 ｜ 同分替补 ${altSeen} 条`,
  );
});

check(
  "crown_position_cost_guard",
  "自动冠位换位不能把 Cost 抬高到上限外：名单成员坐到固定冠位位会少一个 0 Cost 第二槽",
  { needsCtx: true },
)(async () => {
  const dbPath = DB_CANDIDATES.find((candidate) => fs.existsSync(candidate));
  if (!dbPath) throw new Skip("本地没有 db/game.db");
  const pillarCtx = await loadContext(dbPath, "jp", true);
  const excluded = [
    -20, -21, -22, 9311310, 9311320, 9311330, 9311340, 9311350, 9311360, 9311370,
    9311380, 9311390, 9311400, 9311410, 9311420, 9311430, 9311440, 9311450, 9311460,
    9311470, 9311480, 9311490, 9311500, 9311510, 9409210, 9409320, 9409490, 9409790,
  ];
  const req = parseRequest({
    box: [800100, 900100, 300800, 901100, 304800, 604200].map((id) => ({
      id,
      stage: "fourth",
      maxBond: false,
      bondSwitch1: false,
      bondSwitch2: true,
      personalBonus: 0,
      auraBonus: 0,
      costOverride: id === 800100 ? 16 : null,
    })),
    mode: "pillar",
    costLimit: 117,
    craftPoolSize: 60,
    sortMode: "multiplier",
    strategy: "total_max",
    baseBond: 0,
    activityBonus: 0,
    mainStoryBondBonus: 0.2,
    crownPositions: ["front_left", "front_right"],
    crownServantIds: [105600, 204300, 304800, 403200, 503000, 604200, 704700, 901400, 2801200],
    crownAutoServants: true,
    support: { position: "front_left", servantId: 300800, craftId: -5, secondCraftId: 9403520 },
    excludedCraftIds: excluded,
    supportExcludedCraftIds: excluded,
    genericCraftLimits: { "-10": 5, "-20": 1, "-21": 1, "-22": 2 },
    searchOrder: "craft",
    neighborhood: "deep",
    superMode: 2.5,
    serverRegion: "jp",
    topN: 20,
    timeoutMs: 60000,
  } as any);
  const ctx = withServantCostOverrides(pillarCtx, costOverridesOf(req.box));
  const res = await searchTopTeams(ctx, req, null, null);
  const rows = (res.top20 ?? []) as any[];
  if (!rows.length) throw new Skip("这组形状没出结果");
  for (const row of rows) {
    require_(
      Number(row.costUsed) <= req.cost_limit,
      `#${row.rank} 换位后 Cost 超上限：${row.costUsed} > ${req.cost_limit}`,
    );
  }
  require_(
    Math.abs(Number(rows[0].totalMultiplier) - 11.976) < 1e-9,
    `top1 分数应保持 11.976，实际 ${rows[0].totalMultiplier}`,
  );
  console.log(`       · 上限 ${req.cost_limit}｜top1 ${Number(rows[0].totalMultiplier).toFixed(3)} / Cost ${rows[0].costUsed}｜${rows.length} 行均未超限`);
});

check(
  "same_score_cost_budget",
  "同分替补不要求 Cost 相同：向下可用，向上按「原队 Cost + 累计差值 ≤ 上限」判断（111→114 可用，上限 113 时剔除）",
  { needsCtx: true },
)(async () => {
  const dbPath = DB_CANDIDATES.find((candidate) => fs.existsSync(candidate));
  if (!dbPath) throw new Skip("本地没有 db/game.db");
  const pillarCtx = await loadContext(dbPath, "jp", true);
  const req = parseRequest({
    box: [205400, 700900, 703000, 100100, 800100, 701000, 301000].map((id) => ({
      id,
      stage: "fourth",
      maxBond: id === 800100 || id === 100100,
      bondSwitch1: id === 800100,
      bondSwitch2: id !== 800100 && id !== 100100,
      personalBonus: 0,
      auraBonus: 0,
      costOverride: id === 800100 ? 16 : null,
    })),
    mode: "pillar",
    costLimit: 117,
    baseBond: 5436,
    mainStoryBondBonus: 0.2,
    crownPositions: ["front_left", "back_left"],
    crownServantIds: [103600, 204400, 300800, 404800, 505500, 605100, 800100, 4000100],
    crownAutoServants: true,
  } as any);
  const ctx = withServantCostOverrides(pillarCtx, costOverridesOf(req.box));
  const box = new Map(req.box.map((b) => [Number(b.servant_id), b]));
  const isCrown = (position: string, sid: number) =>
    req.crown_positions.has(position) || (req.crown_auto_servants && req.crown_servant_ids.has(sid));
  const member = (sid: number, position: string, craft: number | null, second: number | null) => {
    const b = box.get(sid)!;
    return new PlacedMember({
      position, servant_id: sid, stage: "fourth",
      max_bond: b.max_bond, bond_switch1: b.bond_switch1, bond_switch2: b.bond_switch2,
      personal_bonus: b.personal_bonus, aura_bonus: b.aura_bonus,
      craft_id: craft, second_craft_id: second, is_crown: isCrown(position, sid),
    });
  };
  const team = new TeamConfig({
    players: [
      member(205400, "front_left", -10, 9401970),
      member(700900, "front_middle", 9407480, null),
      member(703000, "front_right", 9408800, null),
      member(800100, "back_middle", 9408990, -10),
      member(701000, "back_right", -10, null),
    ],
    support_position: "back_left", support_servant_id: 100100,
    support_craft_id: 9408800, support_second_craft_id: 9408990,
    crown_positions: new Set(req.crown_positions),
    base_bond: req.base_bond, activity_bonus: req.activity_bonus, main_story_bond_bonus: req.main_story_bond_bonus,
  });
  const run = (limit: number) =>
    sameScoreTeamAlternatives(ctx, box, [...box.keys()], new Set(), team, null, 100, isCrown, limit);
  const hasRomulus = (groups: any[]) =>
    groups.some((g) => [...g.values()].some((v: any) => v[0] === 301000));
  const [g117, t117] = run(117);
  const [g114, t114] = run(114);
  const [g113, t113] = run(113);
  require_(t117 === 2 && hasRomulus(g117), `上限 117 应包含罗穆路斯（111→114），实际 total=${t117}`);
  require_(t114 === 2 && hasRomulus(g114), `上限 114 应刚好包含罗穆路斯，实际 total=${t114}`);
  require_(t113 === 1 && !hasRomulus(g113), `上限 113 应剔除罗穆路斯，实际 total=${t113}`);
  console.log(`       · 上限 117/114 含罗穆路斯；上限 113 剔除（同分组合 ${t117}/${t114}/${t113}）`);
});

check(
  "same_score_requires_bond_points",
  "同分必须同时比较总倍率与预计总牵绊；总倍率相同但逐位取整后点数不同的，不算同分，也不能合并成同组",
)(() => {
  const team = [{ craftId: 101, secondCraftId: null }, { craftId: 202, secondCraftId: null }];
  const a = { totalMultiplier: 9.16, totalBondPoints: 49789, team };
  const b = { totalMultiplier: 9.16, totalBondPoints: 49788, team };
  const c = { totalMultiplier: 9.16, totalBondPoints: 49789, team };
  require_(sameScoreMetricsEqual(a, c), "倍率与预计总牵绊相同的两条应判为同分");
  require_(!sameScoreMetricsEqual(a, b), "总倍率一样但预计总牵绊差 1 点，仍被当成同分");
  require_(sameScoreGroupKey(a) !== sameScoreGroupKey(b), "总牵绊不同却得到相同合并键");
  require_(sameScoreGroupKey(a) === sameScoreGroupKey(c), "完全同分同礼装的两条应可合并");
});

check(
  "excluded_neighborhood_seed_beam",
  "排除 301000 后，深入档仍能走到不含被排除从者的 11.2 / 60882，且原简易排除看到的同分阵容仍在列表里",
  { needsCtx: true },
)(async () => {
  const fixture = path.join(import.meta.dirname, "fixtures", "exclusion-neighborhood-seed.request.json.gz");
  if (!fs.existsSync(fixture)) throw new Skip("缺少排除邻域回归夹具");
  const raw = JSON.parse(zlib.gunzipSync(fs.readFileSync(fixture)).toString("utf8"));
  const req = parseRequest(raw);
  const dbPath = DB_CANDIDATES.find((candidate) => fs.existsSync(candidate));
  if (!dbPath) throw new Skip("本地没有 db/game.db");
  const ctx = withServantCostOverrides(await loadContext(dbPath, "jp", true), costOverridesOf(req.box));
  const res = await searchTopTeams(ctx, req, null, null);
  const rows = (res.top20 ?? []) as any[];
  if (!rows.length) throw new Skip("排除邻域回归请求没出结果");
  const top = rows[0];
  require_(!rows.some((row) => (row.team ?? []).some((m: any) => Number(m.servantId) === 301000)), "排除的 301000 出现在结果里");
  require_(Number(top.totalMultiplier) >= 11.2 - 1e-9, `排除后 top1 倍率应至少 11.2，实际 ${top.totalMultiplier}`);
  require_(Number(top.totalBondPoints) >= 60882 - 1e-9, `排除后 top1 总牵绊应至少 60882，实际 ${top.totalBondPoints}`);
  const altKey = "201600,300500,602900,603700,702200";
  const hasFeedbackAlt = (top.sameScoreTeams ?? []).some(
    (alt: any) => [...(alt.servantIds ?? [])].map(Number).sort((a: number, b: number) => a - b).join(",") === altKey,
  );
  require_(hasFeedbackAlt, "简易排除时看到的 11.2 阵容没有出现在同分替补里");
  console.log(`       · 排除后 top1 ${Number(top.totalMultiplier).toFixed(3)} / ${top.totalBondPoints} / Cost ${top.costUsed}｜同分替补 ${(top.sameScoreTeams ?? []).length}`);
});

check(
  "deep_craft_small_trait_set_shortlist",
  "深入档 + 礼装优先：两张特性礼装按套内命中取前 15 人穷举，应补回旧逻辑漏掉的最优队（反馈串 60882，旧 58488）",
  { needsCtx: true },
)(async () => {
  const fixture = path.join(import.meta.dirname, "fixtures", "deep-craft-small-trait-set.request.json.gz");
  if (!fs.existsSync(fixture)) throw new Skip("缺少小套特性礼装回归夹具");
  const raw = JSON.parse(zlib.gunzipSync(fs.readFileSync(fixture)).toString("utf8"));
  const req = parseRequest(raw);
  const dbPath = DB_CANDIDATES.find((candidate) => fs.existsSync(candidate));
  if (!dbPath) throw new Skip("本地没有 db/game.db");
  const ctx = withServantCostOverrides(await loadContext(dbPath, "jp", true), costOverridesOf(req.box));
  const res = await searchTopTeams(ctx, req, null, null);
  const rows = (res.top20 ?? []) as any[];
  if (!rows.length) throw new Skip("小套特性礼装回归请求没出结果");
  const top = rows[0];
  require_(Number(top.totalBondPoints) >= 60882 - 1e-9, `top1 总牵绊应至少 60882，实际 ${top.totalBondPoints}`);
  require_(Number(top.totalMultiplier) >= 11.2 - 1e-9, `top1 倍率应至少 11.2，实际 ${top.totalMultiplier}`);
  require_(Number(top.costUsed) <= 117, `top1 Cost 超上限：${top.costUsed}`);
  const topIds = (top.team ?? [])
    .filter((m: any) => !m.isSupport)
    .map((m: any) => Number(m.servantId))
    .sort((a: number, b: number) => a - b);
  require_(topIds.includes(106200), `top1 应包含旧逻辑漏掉的黑姬（106200），实际玩家从者 ${topIds.join(",")}`);
  console.log(`       · top1 ${Number(top.totalMultiplier).toFixed(3)} / ${top.totalBondPoints} / Cost ${top.costUsed}｜${topIds.join(",")}`);
});

check(
  "autocrown_craft_local_search_no_duplicate",
  "自动冠位换位后的礼装 1-换必须从当前最优队改一格：不得把同队已拿走的不可重复礼装又放回另一格",
  {},
)(async () => {
  const fixture = path.join(import.meta.dirname, "fixtures", "autocrown-craft-local-search.request.json.gz");
  if (!fs.existsSync(fixture)) throw new Skip("缺少自动冠位礼装 1-换回归夹具");
  const loaded = JSON.parse(zlib.gunzipSync(fs.readFileSync(fixture)).toString("utf8"));
  const req = parseRequest(loaded.request);
  const ctx = withServantCostOverrides(loadContextFromSnapshot(loaded.snapshot), costOverridesOf(req.box));
  const repIds = repeatableCraftIds(ctx);
  const res = await searchTopTeams(ctx, req, null, null);
  const rows = (res.top20 ?? []) as any[];
  if (!rows.length) throw new Skip("自动冠位礼装 1-换回归请求没出结果");
  for (const row of rows) {
    const count = new Map<number, number>();
    for (const m of row.team ?? []) {
      if (m.isSupport) continue;
      for (const cid of [m.craftId, m.secondCraftId]) {
        if (cid === null || cid === undefined) continue;
        count.set(cid, (count.get(cid) ?? 0) + 1);
      }
    }
    const dup = [...count].filter(([cid, n]) => {
      const lim = req.generic_craft_limits ? req.generic_craft_limits.get(cid) : undefined;
      const cap = lim !== undefined ? lim : repIds.has(cid) ? Number.POSITIVE_INFINITY : 1;
      return n > cap;
    });
    require_(dup.length === 0, `#${row.rank} 同队重复使用了超上限的礼装：${JSON.stringify(dup)}`);
  }
  console.log(`       · 回放 ${rows.length} 行，礼装逐行去重检查通过；top1 ${Number(rows[0].totalMultiplier).toFixed(3)} / Cost ${rows[0].costUsed}`);
});

function playersKeyOf(ids: number[]): string {
  return [...new Set(ids)].sort((a, b) => a - b).join(",");
}

check(
  "main_story_bond_bonus_inner_bucket",
  "柱子战的玛修主线加成 μ：**队里有玛修才生效**、只进内层加法桶（每位恰好多 (1+前排)×μ）、默认 0 与不传逐字节一致、上界同步抬高",
  { needsCtx: true },
)(async () => {
  const ctx = await loadCtx();
  if (!ctx.servants.has(MASH_SERVANT_ID)) throw new Skip("静态库里没有玛修（800100）");
  const other = [...ctx.servants.keys()].filter((id) => id !== MASH_SERVANT_ID).sort((a, b) => a - b)[0];
  if (!other) throw new Skip("静态库里除玛修外没有别的从者");
  /** withMash=false 时前排换成另一个从者：同一个请求、同一套礼装，只差"有没有玛修" */
  const mkTeam = (mu?: number, withMash = true) =>
    new TeamConfig({
      players: [
        new PlacedMember({
          position: "front_left",
          servant_id: withMash ? MASH_SERVANT_ID : other,
          stage: "fourth",
        }),
        new PlacedMember({ position: "back_middle", servant_id: other, stage: "fourth" }),
      ],
      ...(mu === undefined ? {} : { main_story_bond_bonus: mu }),
    });
  const total = (mu?: number, withMash = true): number =>
    Number(evaluateTeam(ctx, mkTeam(mu, withMash)).totalMultiplier);

  // ① 不传 / 传 0 必须完全一样（默认参数零行为差异）
  require_(
    total() === total(0),
    `μ 缺省与 μ=0 不一致：${total()} vs ${total(0)}（常规口径被改动了）`,
  );

  // ② 有玛修 + μ=0.2：每位恰好多 (1 + 前排系数) × 0.2 —— 前排多、后排少，说明它进的是"内层桶"
  const expectDelta = (1 + 0.2) * 0.2 + 1.0 * 0.2;
  require_(
    Math.abs(total(0.2) - total(0) - expectDelta) < 1e-9,
    `μ=0.2 的总量增量应为 ${expectDelta.toFixed(6)}（前 1.44 + 后 1.2），实际 ${(total(0.2) - total(0)).toFixed(6)}`,
  );
  require_(
    Math.abs(total(0.45) - total(0) - ((1 + 0.2) * 0.45 + 1.0 * 0.45)) < 1e-9,
    "μ=0.45 的增量也不对（应线性可加）",
  );

  // ③ **队里没有玛修时 μ 一分不加**（游戏里那 +20% 是玛修带来的，不是关卡自带）
  require_(
    total(0.2, false) === total(0, false),
    `没有玛修却加了 μ：${total(0, false)} → ${total(0.2, false)}`,
  );

  // ④ 上界按"假定带玛修"抬高（对不带玛修的队只是更松，不会误剪）；对带玛修的队必须够高
  const players = [
    new RelaxedPlayer({ position: "front_left", servant_id: MASH_SERVANT_ID, front_factor: 1.2 }),
    new RelaxedPlayer({ position: "back_middle", servant_id: other, front_factor: 1.0 }),
  ];
  const req0 = parseReq();
  const req20 = parseReq({ mainStoryBondBonus: 0.2 });
  const ubDelta = relaxedBaseScore(ctx, req20, players) - relaxedBaseScore(ctx, req0, players);
  require_(
    Math.abs(ubDelta - expectDelta) < 1e-9,
    `上界没跟着抬：应 +${expectDelta.toFixed(6)}，实际 +${ubDelta.toFixed(6)}（μ>0 时会误剪）`,
  );
  require_(ubDelta >= expectDelta - 1e-9, "上界必须 ≥ 实际增量（否则会误剪带玛修的队）");
});

check(
  "craft_alternatives_same_score",
  "同分礼装：结果里列出的每个可换礼装，换完总倍率必须不变；且玩家格之间不重复同一张、Cost 不超上限",
  { needsCtx: true },
)(async () => {
  const ctx = await loadCtx();
  const allIds = [...ctx.servants.values()].map((s) => s.id).sort((a, b) => a - b);
  const rng = makeRng(20261124);
  const boxIds = rng.sample(allIds, 14);
  const reqData = {
    box: boxIds.map((sid) => ({ id: sid, stage: "fourth", maxBond: false })),
    costLimit: 116,
    topN: 6,
    timeoutMs: 2500,
    craftPoolSize: 60,
    sortMode: "multiplier",
    strategy: "total_max",
    baseBond: 0,
    // v0.3.8：同分礼装替换默认关（界面开关），这条断言要显式打开
    craftAlternatives: true,
  };
  const res = await searchTopTeams(ctx, parseRequest(reqData), null, null);
  const rows = (res.top20 ?? []).filter((r: any) => Array.isArray(r.craftAlternatives) && r.craftAlternatives.length > 0);
  if (rows.length === 0) throw new Skip("这次搜索没有产生可换礼装（预算太小或没有等价礼装）");

  const box = new Map(boxIds.map((sid) => [sid, { stage: "fourth" }]));
  const build = (row: any, swap: { position: string; slot: number; craftId: number } | null) => {
    const players: PlacedMember[] = [];
    let sup: any = null;
    for (const m of row.team ?? []) {
      if (m.isSupport) {
        sup = m;
        continue;
      }
      const useFirst = swap !== null && swap.position === m.position && swap.slot === 0;
      const useSecond = swap !== null && swap.position === m.position && swap.slot === 1;
      players.push(
        new PlacedMember({
          position: m.position,
          servant_id: Number(m.servantId),
          stage: m.stage ?? "fourth",
          personal_bonus: m.personalBonus ?? 0,
          aura_bonus: m.auraBonus ?? 0,
          max_bond: m.isMaxBond ?? false,
          bond_switch1: m.bondSwitch1 ?? false,
          bond_switch2: m.bondSwitch2 ?? false,
          craft_id: useFirst ? swap.craftId : (m.craftId ?? null),
          second_craft_id: useSecond ? swap.craftId : (m.secondCraftId ?? null),
          is_crown: Boolean(m.isCrown),
        }),
      );
    }
    return new TeamConfig({
      players,
      support_position: sup ? sup.position : null,
      support_servant_id: sup ? Number(sup.servantId) : null,
      support_craft_id: sup ? (sup.craftId ?? null) : null,
      support_second_craft_id: sup ? (sup.secondCraftId ?? null) : null,
      crown_positions: new Set(players.filter((p) => p.is_crown).map((p) => p.position)),
      base_bond: 0,
    });
  };

  let checked = 0;
  for (const row of rows) {
    const baseMult = Number(evaluateTeam(ctx, build(row, null)).totalMultiplier);
    for (const alt of row.craftAlternatives) {
      for (const cid of alt.craftIds) {
        const ev = evaluateTeam(ctx, build(row, { position: alt.position, slot: alt.slot, craftId: cid }));
        require_(
          Math.abs(Number(ev.totalMultiplier) - baseMult) < 1e-9,
          `#${row.rank} ${alt.position}#${alt.slot} 换成 ${cid} 后倍率变了：${baseMult} → ${ev.totalMultiplier}`,
        );
        require_(Number(ev.costUsed) <= 116, `#${row.rank} 换成 ${cid} 后 Cost 超上限：${ev.costUsed}`);
        checked += 1;
      }
    }
  }
  require_(checked > 0, "可换礼装列表全为空");
});

check(
  "custom_crafts_from_request",
  "自定义礼装：桌面拆库后引擎读不到个人库，界面随请求带过来 —— 解析/合并后固定位不再报「礼装不存在」，且不就地改共享 ctx",
  { needsCtx: true },
)(async () => {
  const base = await loadCtx();
  const ids = [...base.servants.keys()].sort((a, b) => a - b).slice(0, 8);
  const reqData = {
    box: ids.map((sid) => ({ id: sid, stage: "fourth", maxBond: false })),
    fixedServants: [{ position: "front_left", servantId: ids[0] }],
    fixedCrafts: [{ position: "front_left", craftId: 1, type: "bond", slot: 0 }],
    costLimit: 116,
    topN: 3,
    timeoutMs: 2500,
    craftPoolSize: 60,
    sortMode: "multiplier",
    strategy: "total_max",
    baseBond: 0,
    // 玩家实际那件：自建的「最终牵绊固定 +50」（等价于通用英灵肖像）
    customCrafts: [
      {
        id: 1,
        name: "最终牵绊固定 +50",
        craftType: "bond",
        cost: 5,
        rarity: 4,
        percentBonus: 0,
        flatBonus: 50,
        conditionGroups: [],
        repeatable: false,
        enabled: true,
      },
    ],
  };
  const req = parseRequest(reqData);
  require_(req.custom_crafts.length === 1, "请求里的自定义礼装没解析出来");
  const ctx = withCustomCrafts(base, req.custom_crafts);
  const c = ctx.crafts.get(1);
  require_(c !== undefined, "自定义礼装没并进上下文");
  require_(c!.is_custom && c!.is_bond_ce, `自定义礼装的类型/标记不对（is_custom=${c!.is_custom}）`);
  require_(Math.abs(c!.flat_bonus - 50) < 1e-9, `固定值不对：${c!.flat_bonus}`);
  require_(c!.bonus_type === "universal", `无条件的 +50 应算全队通用，实际 ${c!.bonus_type}`);
  require_(!base.crafts.has(1), "withCustomCrafts 就地改了共享 ctx（下个请求会带上不该有的礼装）");

  // 复现 0.3.8 桌面：不合并时必须报「礼装不存在」
  let err = "";
  try {
    await searchTopTeams(base, req, null, null);
  } catch (e) {
    err = String((e as any)?.message ?? e);
  }
  require_(err.includes("礼装不存在"), `未合并时应当报「礼装不存在」，实际：${err || "居然没报错"}`);

  const res = await searchTopTeams(ctx, req, null, null);
  require_(res.status === "success" || res.status === "partial", `合并后应当算得出来，实际 status=${res.status}`);
  const rows = res.top20 ?? [];
  require_(rows.length > 0, "合并后没有任何结果");
  for (const r of rows) {
    const m = (r.team ?? []).find((x: any) => x.position === "front_left");
    require_(m && Number(m.craftId) === 1, `#${r.rank} 的 front_left 没挂上自定义礼装：${m ? m.craftId : "缺人"}`);
  }
});


// 判据是性质本身 —— 0 反例 + 可比组数下限） ----------------
function makeRng(seed: number) {
  let state = seed >>> 0;
  const next = (): number => {
    // mulberry32
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    random: next,
    choice<T>(arr: T[]): T {
      return arr[Math.floor(next() * arr.length)];
    },
    sample<T>(arr: T[], k: number): T[] {
      const pool = [...arr];
      const out: T[] = [];
      for (let i = 0; i < k && pool.length > 0; i++) {
        const j = Math.floor(next() * pool.length);
        out.push(pool.splice(j, 1)[0]);
      }
      return out;
    },
  };
}

// ---------------- 运行器 ----------------
type Status = "pass" | "skip" | "xfail" | "fail" | "error";

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  let only = "";
  for (const a of argv) {
    if (a.startsWith("--only=")) only = a.slice("--only=".length);
  }
  if (argv.includes("--list")) {
    for (const c of CHECKS) {
      console.log(`  ${c.name}${c.knownBroken ? " [known-broken]" : ""}   ${c.doc}`);
    }
    return 0;
  }

  const tally: Record<Status, number> = { pass: 0, skip: 0, xfail: 0, fail: 0, error: 0 };
  const failures: [string, string][] = [];
  console.log(`引擎零件级断言（${CHECKS.length} 项）`);
  console.log("");
  for (const c of CHECKS) {
    if (only && !c.name.includes(only)) continue;
    const t0 = Date.now();
    let status: Status = "pass";
    try {
      if (c.needsCtx) await loadCtx();
      await c.fn();
    } catch (exc: any) {
      if (exc instanceof Skip) {
        status = "skip";
        console.log(`  SKIP  ${c.name}  —— ${exc.message}`);
      } else if (exc instanceof CheckFailed) {
        if (c.knownBroken) {
          status = "xfail";
          console.log(`  XFAIL ${c.name}  —— ${exc.message}`);
        } else {
          status = "fail";
          failures.push([c.name, exc.message]);
          console.log(`  FAIL  ${c.name}  —— ${exc.message}`);
        }
      } else {
        status = "error";
        failures.push([c.name, `${exc?.name ?? "Error"}: ${exc?.message ?? exc}`]);
        console.log(`  ERROR ${c.name}  —— ${exc?.name ?? "Error"}: ${exc?.message ?? exc}`);
        if (exc?.stack) {
          const frames = String(exc.stack).split("\n").slice(1, 4).join("\n          ");
          console.log("          " + frames);
        }
      }
    }
    tally[status] += 1;
    if (status === "pass") {
      const ms = Date.now() - t0;
      console.log(`  PASS  ${c.name}${ms >= 1000 ? `  (${(ms / 1000).toFixed(1)}s)` : ""}`);
    }
  }

  console.log("");
  console.log(`PASS ${tally.pass} ｜ SKIP ${tally.skip} ｜ XFAIL ${tally.xfail} ｜ FAIL ${failures.length}`);
  if (failures.length > 0) {
    console.log("");
    console.log("失败明细：");
    for (const [name, msg] of failures) console.log(`  - ${name}: ${msg}`);
    return 1;
  }
  return 0;
}

// ---------------- 加载失败重试 + 分阶段日志（v0.3.8 第 5 项） ----------------
check(
  "load_context_retries_once",
  "静态数据加载失败会重试一次，并把每次尝试/每个阶段写进日志（玩家报过 WASM 越界，本机复现不出来）",
)(async () => {
  const lines: string[] = [];
  let threw = "";
  try {
    await loadContext(
      path.join(APP_ROOT, "db", "__definitely_missing__.db"),
      "jp",
      false,
      (m: string) => lines.push(m),
    );
  } catch (err) {
    threw = String((err as any)?.message ?? err);
  }
  require_(threw.length > 0, "缺库时应抛错");
  const attempts = lines.filter((l) => l.includes("加载阶段：读取静态数据")).length;
  require_(attempts === 2, `应尝试 2 次，实际 ${attempts} 次：${JSON.stringify(lines)}`);
  require_(lines.some((l) => l.includes("加载失败（第 1 次）")), "应有第 1 次失败日志");
});

// ---------------- 终章柱子战：特性读冻结表（2026-11-24） ----------------
check(
  "pillar_traits_frozen",
  "柱子战：阶段/灵衣特性读 pillar_* 冻结表（简中服快照），不随数据更新",
)(async () => {
  const p = DB_CANDIDATES.find((x) => fs.existsSync(x));
  if (!p) throw new Skip("本地没有 db/game.db（或老布局的 fgo_data.db）");
  const db = new DatabaseSync(p, { readOnly: true });
  try {
    const n = db.prepare("SELECT COUNT(*) AS c FROM pillar_stage_traits").get()["c"];
    if (!Number(n)) throw new Skip("本地库还没有 pillar_stage_traits（先跑一次界面或脚本建表）");
  } catch (err) {
    if (err instanceof Skip) throw err;
    throw new Skip("本地库没有 pillar_stage_traits 表");
  } finally {
    db.close();
  }
  const jp = await loadContext(p, "jp", false);
  const pillar = await loadContext(p, "jp", true);
  const traitsOf = (ctx: DataContext, sid: number) => ctx.servants.get(sid)?.traits["fourth"] ?? new Set<string>();
  // 104700 的灵衣国服还没上 ⇒ 日服带 hasCostume，柱子战（冻结的国服快照）不该带
  if (!traitsOf(jp, 104700).has("hasCostume")) throw new Skip("本地数据里 104700 没有灵衣差异，跳过");
  require_(!traitsOf(pillar, 104700).has("hasCostume"), "柱子战应按冻结的国服特性（不该有 hasCostume）");
  // 所罗门是快照里编号最大的从者（简中服 2026-12 已实装），特性不能是空
  require_(Object.keys(pillar.servants.get(2801200)?.traits ?? {}).length > 0, "所罗门在冻结表里应有特性");
});

// ---------------- 终章柱子战：从者/礼装也读冻结快照（2026-12-05） ----------------
check(
  "pillar_resources_frozen",
  "柱子战：从者/礼装读 pillar_servants / pillar_crafts 冻结快照（不随数据更新）",
)(async () => {
  const p = DB_CANDIDATES.find((x) => fs.existsSync(x));
  if (!p) throw new Skip("本地没有 db/game.db");
  const db = new DatabaseSync(p, { readOnly: true });
  let servantCount = 0;
  let craftCount = 0;
  let liveCraftCount = 0;
  let outOfRangeId: number | null = null;
  let lateCraftId: number | null = null;
  try {
    try {
      servantCount = Number(db.prepare("SELECT COUNT(*) AS c FROM pillar_servants").get()["c"]);
      craftCount = Number(db.prepare("SELECT COUNT(*) AS c FROM pillar_crafts").get()["c"]);
      liveCraftCount = Number(db.prepare("SELECT COUNT(*) AS c FROM crafts").get()["c"]);
    } catch {
      throw new Skip("本地库还没有 pillar_servants / pillar_crafts（先跑 scripts/make_pillar_snapshot.cjs）");
    }
    if (!servantCount || !craftCount) throw new Skip("冻结快照是空的，跳过");
    const row = db
      .prepare("SELECT id FROM servants WHERE collection_no > 459 AND collection_no > 0 ORDER BY collection_no LIMIT 1")
      .get();
    outOfRangeId = row ? Number(row["id"]) : null;
    const craftRow = db
      .prepare("SELECT id FROM crafts WHERE collection_no > 2509 ORDER BY collection_no LIMIT 1")
      .get();
    lateCraftId = craftRow ? Number(craftRow["id"]) : null;
  } finally {
    db.close();
  }
  const jp = await loadContext(p, "jp", false);
  const pillar = await loadContext(p, "jp", true);
  require_(pillar.servants.size === servantCount, `柱子战从者数应等于快照（${pillar.servants.size} vs ${servantCount}）`);
  // 引擎会额外补通用礼装替身（id ≤ 0），所以比的是「相对主表少了多少张」
  require_(
    jp.crafts.size - pillar.crafts.size === liveCraftCount - craftCount,
    `柱子战礼装数应比主表少 ${liveCraftCount - craftCount} 张（实际少 ${jp.crafts.size - pillar.crafts.size}）`,
  );
  require_(jp.servants.size > pillar.servants.size, "主表从者数应多于冻结快照");
  if (outOfRangeId !== null) {
    require_(!pillar.servants.has(outOfRangeId), `编号 > 459 的从者不该进柱子战（${outOfRangeId}）`);
    require_(jp.servants.has(outOfRangeId), `编号 > 459 的从者在主表里应当存在（${outOfRangeId}）`);
  }
  if (lateCraftId !== null) {
    require_(!pillar.crafts.has(lateCraftId), `编号 > 2509 的礼装不该进柱子战（${lateCraftId}）`);
    require_(jp.crafts.has(lateCraftId), `编号 > 2509 的礼装在主表里应当存在（${lateCraftId}）`);
  }
});

// ---------------- 2026-12-12 超级模式长跑崩掉（Set maximum size exceeded） ----------------
check(
  "seen_team_cap",
  "已评估队伍去重集合有上限：到顶丢最早的、重复键仍被认出、不会无限涨（V8 Set 硬上限 16,777,216）",
)(async () => {
  const seen = new Set<string>();
  const cap = 50;
  for (let i = 0; i < 20; i += 1) {
    require_(rememberTeamKey(seen, "k" + i, cap) === true, `第 ${i} 条应是新键`);
  }
  require_(rememberTeamKey(seen, "k0", cap) === false, "重复键应返回 false");
  require_(seen.size === 20, `去重集合条数应保持 20（实际 ${seen.size}）`);
  for (let i = 20; i < 300; i += 1) rememberTeamKey(seen, "k" + i, cap);
  require_(seen.size <= cap, `超过上限后集合不该继续涨（size=${seen.size} cap=${cap}）`);
  require_(!seen.has("k0") && !seen.has("k1"), "最早插入的键应被丢掉");
  require_(seen.has("k299"), "最新插入的键必须还在");
});

check(
  "partial_result_on_crash",
  "搜索中途抛错时：返回已算出的部分结果（status=partial + interrupted），而不是整趟失败",
  { needsCtx: true },
)(async () => {
  const ctx = await loadCtx();
  const servantIds = [...ctx.servants.values()]
    .map((s) => s.id)
    .sort((a, b) => a - b)
    .slice(0, 60);
  require_(servantIds.length >= 20, `种子库从者太少（${servantIds.length}）`);
  const req = parseRequest({
    box: servantIds.map((sid) => ({ id: sid, stage: "fourth", maxBond: false })),
    mode: "crown",
    crownPositions: ["front_left", "front_right"],
    costLimit: 116,
    topN: 20,
    timeoutMs: 20000,
    craftPoolSize: 60,
    sortMode: "multiplier",
    strategy: "total_max",
    baseBond: 0,
  });
  let evaluated = 0;
  let thrown = false;
  const res = await searchTopTeams(ctx, req, null, null, {
    afterEvaluate: ({ total }) => {
      evaluated = total;
      // 等已经评估过若干支队伍再抛，确保 bestBySet 里确实有东西
      if (total === 30) {
        thrown = true;
        throw new Error("probe-crash");
      }
    },
  });
  require_(thrown, `评估钩子没触发到 30 支（只到 ${evaluated}）`);
  require_(res && res.status === "partial", `应当返回 partial（实际 ${res && res.status}）`);
  require_(res && res.interrupted === true, "应带 interrupted 标记");
  require_(Array.isArray(res.top20) && res.top20.length > 0, "应带回已算出的队伍");
  require_(
    Array.isArray(res.top20) && res.top20.every((it: any) => it && Array.isArray(it.team) && it.team.length > 0),
    "带回来的每一行都要有 team",
  );
});

// ---------------- 2026-12-13：不借助战 = 6 个自家位 ----------------
/** 挑 n 个便宜（Cost ≤ 12）的从者，保证 6 人也能塞进 Cost 上限 */
async function cheapServantIds(n: number): Promise<number[]> {
  const ctx = await loadCtx();
  const ids = [...ctx.servants.values()]
    .filter((s) => Number(s.cost) <= 12)
    .map((s) => s.id)
    .sort((a, b) => a - b);
  if (ids.length < n) throw new Skip(`便宜从者不足 ${n} 个（${ids.length}）`);
  return ids.slice(0, n);
}

check(
  "no_support_six_players",
  "不借助战：6 个自家位全排满、队伍里没有助战、也没有「助战在前排 +4%」",
  { needsCtx: true },
)(async () => {
  const ctx = await loadCtx();
  const ids = await cheapServantIds(6);
  const req = parseRequest({
    box: ids.map((id) => ({ id, stage: "fourth", maxBond: false })),
    fixedServants: POSITIONS.map((position, i) => ({ position, servantId: ids[i] })),
    // 界面右键「取消助战」后没有任何助战位（support 为空）⇒ 才走 6 个自家位。
    // （2026-12-23：原来这里故意留一个 position 的空助战位，现在会按旧口径自动补助战，
    //   不能再当成「不借助战」。）
    support: null,
    costLimit: 116,
    topN: 20,
    timeoutMs: 20000,
    craftPoolSize: 60,
    sortMode: "multiplier",
    strategy: "total_max",
    baseBond: 0,
  });
  const res = await searchTopTeams(ctx, req, null, null);
  require_(res && res.status === "success", `应当成功（实际 ${res && res.status}）`);
  const team: any[] = (res.top20 && res.top20[0] && res.top20[0].team) || [];
  const players = team.filter((m) => !m.isSupport);
  require_(players.length === 6, `应当有 6 位自家从者（实际 ${players.length}：${players.map((m) => m.servantId)}）`);
  require_(team.length === 6, `队伍里不该有助战成员（team 长度 ${team.length}）`);
  require_(team.every((m) => !m.isSupport), "不该出现 isSupport 成员");
  require_(new Set(team.map((m) => m.position)).size === 6, "6 个位子应当各占一人");
  const back = players.find((m) => String(m.position).startsWith("back"));
  require_(back, "应当有后排成员");
  require_(
    Number(back.bonusDetail?.frontlineBonus ?? -1) === 0,
    `后排不该有助战 +4%（实际 ${back.bonusDetail?.frontlineBonus}）`,
  );
  require_(
    Number(back.bonusDetail?.supportCraftBonus ?? -1) === 0,
    `无助战时不该有助战礼装加成（实际 ${back.bonusDetail?.supportCraftBonus}）`,
  );
});

check(
  "support_five_plus_one",
  "借了助战：仍是 5 个自家位 + 1 个助战；助战在前排时全队 +4% 照旧",
  { needsCtx: true },
)(async () => {
  const ctx = await loadCtx();
  const ids = await cheapServantIds(6);
  const own = ids.slice(0, 5);
  const supportSid = ids[5];
  // 5 个自家位避开 front_right ⇒ 助战落在 front_right（前排），后排成员才该有 +4%
  const ownPositions = POSITIONS.filter((p) => p !== "front_right");
  const req = parseRequest({
    box: ids.map((id) => ({ id, stage: "fourth", maxBond: false })),
    fixedServants: ownPositions.map((position, i) => ({ position, servantId: own[i] })),
    support: { position: "front_right", servantId: supportSid },
    costLimit: 116,
    topN: 20,
    timeoutMs: 20000,
    craftPoolSize: 60,
    sortMode: "multiplier",
    strategy: "total_max",
    baseBond: 0,
  });
  const res = await searchTopTeams(ctx, req, null, null);
  require_(res && res.status === "success", `应当成功（实际 ${res && res.status}）`);
  const team: any[] = (res.top20 && res.top20[0] && res.top20[0].team) || [];
  const players = team.filter((m) => !m.isSupport);
  const sup = team.filter((m) => m.isSupport);
  require_(players.length === 5, `应当只有 5 位自家从者（实际 ${players.length}）`);
  require_(sup.length === 1, `应当正好 1 位助战（实际 ${sup.length}）`);
  require_(String(sup[0].position) === "front_right", `助战应落在 front_right（实际 ${sup[0].position}）`);
  require_(Number(sup[0].servantId) === supportSid, "助战应当就是请求里指定的那位");
  const back = players.find((m) => String(m.position).startsWith("back"));
  require_(back, "应当有后排成员");
  require_(
    Math.abs(Number(back.bonusDetail?.frontlineBonus ?? -1) - 0.04) < 1e-12,
    `助战在前排时后排应有 +4%（实际 ${back.bonusDetail?.frontlineBonus}）`,
  );
});

// ---------------- 2026-12-23：空助战位按优化前口径自动补助战 ----------------
check(
  "empty_support_auto_pick",
  "助战位还在但未选助战从者：按优化前口径自动补助战（5 自家 + 1 助战），不退化成 6 个自家位",
  { needsCtx: true },
)(async () => {
  const ctx = await loadCtx();
  const ids = await cheapServantIds(6);
  const own = ids.slice(0, 5);
  const ownPositions = POSITIONS.filter((p) => p !== "front_right");
  const req = parseRequest({
    box: ids.map((id) => ({ id, stage: "fourth", maxBond: false })),
    fixedServants: ownPositions.map((position, i) => ({ position, servantId: own[i] })),
    support: { position: "front_right" }, // 没有 servantId：界面上只标了助战位
    costLimit: 116,
    topN: 20,
    timeoutMs: 20000,
    craftPoolSize: 60,
    sortMode: "multiplier",
    strategy: "total_max",
    baseBond: 0,
  });
  const res = await searchTopTeams(ctx, req, null, null);
  require_(res && res.status === "success", `应当成功（实际 ${res && res.status}）`);
  const team: any[] = (res.top20 && res.top20[0] && res.top20[0].team) || [];
  const players = team.filter((m) => !m.isSupport);
  const sups = team.filter((m) => m.isSupport);
  require_(players.length === 5, `应当只有 5 位自家从者（实际 ${players.length}）`);
  require_(sups.length === 1, `应当正好 1 位助战（实际 ${sups.length}）`);
  require_(String(sups[0].position) === "front_right", `助战应落在 front_right（实际 ${sups[0].position}）`);
  const expected = Math.min(
    ...[...ctx.servants.keys()].filter((sid) => !req.excluded_servant_ids.has(sid) && servantInClassGroup(ctx, sid, req.class_group)),
  );
  require_(
    Number(sups[0].servantId) === expected,
    `应按优化前口径自动选图鉴号最小的可用助战 #${expected}（实际 #${sups[0].servantId}）`,
  );
  const back = players.find((m) => String(m.position).startsWith("back"));
  require_(back, "应当有后排成员");
  require_(
    Math.abs(Number(back.bonusDetail?.frontlineBonus ?? -1) - 0.04) < 1e-12,
    `助战在前排时后排应有 +4%（实际 ${back.bonusDetail?.frontlineBonus}）`,
  );
});

// ---------------- 2026-12-14：ctx 级缓存加有界窗口 ----------------
check(
  "ctx_cache_bounded",
  "ctx 级缓存有上限：到顶丢最早的一批、最新写入保留、更新已有键不触发淘汰",
)(() => {
  const cache = new Map<string, number>();
  for (let i = 0; i < 30; i += 1) setBounded(cache, "k" + i, i, 10, 2);
  require_(cache.size <= 10, `超过上限后缓存不该继续涨（size=${cache.size}）`);
  require_(cache.has("k29") && cache.get("k29") === 29, "最新写入必须还在");
  require_(!cache.has("k0"), "最早的一批应被丢掉");
  const sizeBefore = cache.size;
  setBounded(cache, "k29", 999, 10, 2);
  require_(cache.get("k29") === 999, "更新已有键应覆盖");
  require_(cache.size === sizeBefore, "更新已有键不该触发淘汰");
});

export { CHECKS };

const isMain =
  process.argv[1] !== undefined && process.argv[1].replace(/\\/g, "/").endsWith("engine-units.ts");
if (isMain) {
  main().then((code) => {
    process.exitCode = code;
  });
}
