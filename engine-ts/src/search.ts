// P3b-2 主流程：对齐 search.py::search_top_teams 及其周边辅助
// （两轮粗搜 / best-first + cutoff / 精算 / 邻域换人 / 同分替补 / 结果组装）
//
// 判据是逐字节。几个必须照抄的点：
//  · 所有 Python 的 sum() 一律 pySum（Neumaier 补偿）；
//  · round() 一律 pyRound（银行家舍入）；
//  · set(itertools.permutations(...)) 的遍历顺序用 pyPermutationSetOrder 复刻
//    —— _optimize_free_positions 只接受"严格更优"，并列最优时留下的是**迭代顺序里第一个**；
//  · 集合/字典的迭代顺序只在与输出有关的地方复刻（dict/set 仅做成员判断的地方不必）。
import {
  CalculationRequest,
  CHALDEA_TEA_CRAFT_ID,
  FRONT_POSITIONS,
  POSITIONS,
  STRATEGY_BALANCED,
  STRATEGY_TARGET_MAX,
  STRATEGY_TOTAL_MAX,
  type BoxServant,
} from "./models.ts";
import {
  DataContext,
  type CraftInfo,
  traitBenefitTable,
} from "./calculator.ts";
import {
  PlacedMember,
  TeamConfig,
  calculateTeamMetrics,
  flatBonusForMask,
  frontlineBonus,
  optimizeTeamStages,
  teamCost,
  traitBonusForMask,
  type TeamMetrics,
} from "./team.ts";
import { evaluateTeam, pyRound } from "./evaluate.ts";
import { pySum } from "./pysum.ts";
import { getPlatform } from "./platform.ts";
import {
  RelaxedPlayer,
  craftComboActualCost,
  dpTopCraftCombinations,
  exactBestCraftScore,
  makeCraftScoreMap,
  relaxedBaseScore,
  relaxedCraftScore,
  relaxedPercentWeight,
  repeatableCraftIds,
  servantCanMatchCraftAnyStage,
  usesPointsScoring,
} from "./relaxed.ts";
import {
  Blueprint,
  GENERIC_BOND_CRAFT_IDS,
  blueprintWithCrowns,
  boxMap,
  clusterBonus,
  fillRemainingCraftSlots,
  greedyMapping,
  isOumaCraft,
  makeTeamConfig,
  mergeCraftAssignment,
  servantHeuristic,
  servantInClassGroup,
  traitCraftIds,
  traitShareWeight,
} from "./teamBuild.ts";
import { attachCraftAlternatives } from "./craftAlternatives.ts";
import { prepareBlueprint } from "./blueprint.ts";
import { setBounded } from "./cacheWindow.ts";
import {
  autoSupportCraftOptions,
  canonicalCombo,
  canonicalMap,
  comb,
  dominanceMap,
  filterSupportOptionsForTeam,
  generateCraftCombinationsWithCost,
  generateServantCombinations,
  isMergedGenericUniversal5,
  isEventLimitedCraft,
  maxPoolSize,
  reduceCandidateIds,
  sampleServantCombinations,
  supportCraftOptions,
} from "./pool.ts";
import { pyPermutationSetOrder } from "./pyset.ts";

// ---------------------------------------------------------------------------
// 档位推导（对齐 search.py 885~1090）
// ---------------------------------------------------------------------------
const SUPER_BUDGET_SECONDS = 3600.0;
const MAX_COMBOS_PER_ROUND = 40000;

/**
 * 通用礼装的自动布置上限是否被这支队打破（2026-12-10）。
 * 只数**自动放上去**的礼装（手动固定的格不算）；助战位上有「迦勒底午茶时光」时通用5%上限 -1。
 */
function genericCraftLimitViolated(req: CalculationRequest, team: TeamConfig): boolean {
  const limits = req.generic_craft_limits;
  if (!limits || limits.size === 0) return false;
  const tea =
    team.support_craft_id === CHALDEA_TEA_CRAFT_ID ||
    team.support_second_craft_id === CHALDEA_TEA_CRAFT_ID;
  const counts = new Map<number, number>();
  for (const p of team.players) {
    if (p.fixed) continue;
    for (const cid of [p.craft_id, p.second_craft_id]) {
      if (cid === null || cid === undefined) continue;
      if (!limits.has(cid)) continue;
      counts.set(cid, (counts.get(cid) ?? 0) + 1);
    }
  }
  for (const [cid, n] of counts) {
    let cap = limits.get(cid) as number;
    if (cid === -10 && tea) cap = Math.max(0, cap - 1);
    if (n > cap) return true;
  }
  return false;
}

export const POSFIX_ENUM_ROWS = 50;
export const ALT_CAP = 500;
export const EVENT_GUARANTEE_CAP = 5;
export const EVENT_GUARANTEE_FLOOR_ALWAYS = 0.5;
export const EVENT_GUARANTEE_FLOOR_OPTIONAL = 0.2;

/**
 * 「已评估过的队伍」去重集合的条数上限（2026-12-12 玩家报错后加）。
 *
 * 为什么必须有上限：这个集合原本只增不减。超级模式「不设限」会一直算下去，
 * 集合每分钟涨十几万到几十万条，一条字符串约 0.3~0.5 KB ⇒ 内存跟着涨；
 * 而 JS 引擎对 Set 有硬上限 **16,777,216 条**（2²⁴），超了直接抛
 * `RangeError: Set maximum size exceeded`，整次计算失败（玩家在 0.4.2 上撞的就是这个）。
 *
 * 上限取 100 万：内存峰值约 0.3~0.4 GB，桌面/手机都扛得住。
 * 去重只影响「少重复算同一支队」，不影响结果正确性；到顶后按插入顺序丢掉最早的，
 * 相当于只保留「最近 100 万支」的去重窗口。
 */
export const SEEN_TEAM_CAP = 1_000_000;

/** 到上限时一次丢掉的条数（批量丢，避免每条都重新散列） */
const SEEN_TRIM_BATCH = 100_000;

/**
 * 把一支「已评估过的队伍」记进去重集合。返回 false = 之前已经记过（跳过这支队）。
 * 到上限时先丢掉最早的一批再记，保证集合大小永远低于 V8 的 Set 硬上限。
 */
export function rememberTeamKey(seen: Set<string>, key: string, cap = SEEN_TEAM_CAP): boolean {
  if (seen.has(key)) return false;
  if (seen.size >= cap) {
    const drop = Math.max(1, Math.min(SEEN_TRIM_BATCH, cap));
    const it = seen.values();
    for (let i = 0; i < drop; i += 1) {
      const next = it.next();
      if (next.done) break;
      seen.delete(next.value);
    }
  }
  seen.add(key);
  return true;
}

/** 超级模式的覆盖倍数（1.0 = 普通档位）；受平台上限约束（手机端最高 ×5） */
export function superMult(req: CalculationRequest): number {
  const raw = Number((req as any).super_mode ?? 0) || 0;
  if (raw <= 1.0) return 1.0;
  const cap = getPlatform().maxSuperMult;
  const limited = Number.isFinite(cap) && Number(cap) > 1 ? Math.min(raw, Number(cap)) : raw;
  return limited;
}

export function superEnabled(req: CalculationRequest): boolean {
  return superMult(req) > 1.0;
}

export function timeBudgetSeconds(req: CalculationRequest): number {
  if (superEnabled(req)) return Math.max(SUPER_BUDGET_SECONDS, req.timeout_ms / 1000.0);
  return Math.max(1.0, req.timeout_ms / 1000.0);
}

function combosBudgetFor(req: CalculationRequest): number {
  const seconds = timeBudgetSeconds(req);
  return Math.trunc(Math.max(1200, seconds * 2000 * 0.6));
}

function maxCombosPerRound(req: CalculationRequest): number {
  return Math.trunc(MAX_COMBOS_PER_ROUND * superMult(req));
}

export function defaultServantComboLimit(req: CalculationRequest, chooseCount = 5): number {
  const choose = Math.max(1, chooseCount);
  const budget = Math.min(combosBudgetFor(req), maxCombosPerRound(req));
  let k = choose;
  while (comb(k + 1, choose) <= budget) k += 1;
  return Math.max(600, comb(k, choose));
}

export function defaultSweepLimit(req: CalculationRequest, chooseCount = 5): number {
  const choose = Math.max(1, chooseCount);
  const budget = Math.min(combosBudgetFor(req), maxCombosPerRound(req));
  let k = choose;
  while (comb(k + 1, choose) <= budget) k += 1;
  if (comb(k, choose) <= budget) return comb(k, choose);
  return budget;
}

export function defaultCraftComboLimit(req: CalculationRequest): number {
  const dynamic = Math.trunc(timeBudgetSeconds(req) * 200);
  return Math.max(4000, Math.min(Math.trunc(12000 * superMult(req)), dynamic));
}

export function defaultRefineCount(req: CalculationRequest, poolSize: number): number {
  const byBudget = Math.max(2, Math.trunc((timeBudgetSeconds(req) * 0.3) / 0.35));
  return Math.max(2, Math.min(Math.trunc(Math.min(100, 15 * superMult(req))), poolSize, byBudget));
}

export function defaultTripRecheckCount(req: CalculationRequest): number {
  let base = Math.max(256, Math.min(2048, Math.trunc(timeBudgetSeconds(req) / 8.0)));
  if (superMult(req) > 1) base = Math.min(8192, base * 4);
  return base;
}

export function defaultNeighborRefineCount(req: CalculationRequest): number {
  const byBudget = Math.max(4, Math.trunc(timeBudgetSeconds(req) / 12.0));
  return Math.max(4, Math.min(Math.trunc(16 * superMult(req)), byBudget));
}

/** 是否对精算阵容再做一次自由位全排列优化（Python 侧恒为 True） */
export function optimizeFreePositionsEnabled(): boolean {
  return true;
}

export function defaultCraftSetLineupBudget(req: CalculationRequest): number {
  const mult = superMult(req);
  let seconds = Math.max(1.0, Number((req as any).timeout_ms ?? 60000) / 1000.0);
  if (superEnabled(req)) seconds = Math.max(SUPER_BUDGET_SECONDS, seconds);
  return Math.trunc(Math.max(600, Math.min(Math.trunc(24000 * mult), seconds * 40 * mult)));
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
export class SearchCancelled extends Error {}

/** 测试注入点（生产调用不传）。只给零件级断言用：替换上界函数，其余逻辑一字不动。 */
export interface SearchHooks {
  upperBound?: (...args: Parameters<typeof relaxedScoreUpperBound>) => number;
  /**
   * 每次算完一套阵容的上界后回调，给"合法性硬检查"用：`ub` = 现在用的精确界（T2），
   * `cheap` = 换成 T1 礼装项（两条松弛取小，见 `fractionalCraftBound`）的便宜界。理论上恒有 `cheap ≥ ub`；
   * 断言它、并统计"按 cheap 剪枝还能活下来多少"，就是决定要不要把 T1 接到主循环之前的唯一依据。
   */
  onBound?: (info: {
    ub: number;
    cheap: number;
    /** 该阵容的"每张礼装松弛分"（诊断 gap 用） */
    craftScores: Map<number, number>;
    freeSlots: number;
    costBudget: number;
    zeroCostSlots: boolean[] | null;
  }) => void;
  /**
   * 候选池定稿后回调（诊断用；生产不传）。
   * 回答"某支队为什么没被找到"的第一件事：那几个人到底进没进池。
   */
  onPool?: (info: { ids: number[]; cap: number; forced: number[]; bonusQuota: number }) => void;
  /**
   * 每评估完一支队伍后回调一次（诊断 / 测试用；生产不传）。
   * 用来验证"中途抛错要能带着已算出的结果返回"这条兜底（见 searchTopTeams 包装）。
   */
  afterEvaluate?: (info: { total: number }) => void;
  /**
   * 每隔多少毫秒「让出一次事件循环」。
   *
   * 只给**网页宿主**用（安卓 WebView 的 Worker）：那边点"停止"是主线程 postMessage 过来，
   * 而搜索是同步大循环 —— 不让出事件循环就永远收不到消息，停止按钮等于失效。
   * 让出之后 `shouldCancel` 回调立刻能读到新状态，引擎照旧体面收尾（`status: "partial"`）。
   *
   * 桌面不传（0）：那边 `shouldCancel` 是同步读停止文件，让出反而白费时间。
   * 让出**不改变任何计算**（不读时钟做决策、不动随机数），只是把控制权交还事件循环。
   */
  yieldEveryMs?: number;
}

/** 调试计数（只在 FGO_DEBUG 打开时累积；闸门定位用，正常路径不读） */

function nowSec(): number {
  return Date.now() / 1000;
}

function sortedKey(ids: Iterable<number>): string {
  return [...ids].sort((a, b) => a - b).join(",");
}

function sortedUniqueNums(ids: Iterable<number>): number[] {
  return [...new Set(ids)].sort((a, b) => a - b);
}

/** bisect.insort（insort_right）：等值插在后面 */
function insort(arr: number[], value: number): void {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] <= value) lo = mid + 1;
    else hi = mid;
  }
  arr.splice(lo, 0, value);
}

/** bisect_left + 等值删除一个 */
function removeOne(arr: number[], value: number): void {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  if (lo < arr.length && arr[lo] === value) arr.splice(lo, 1);
}

function rankKeyGreater(a: [number, number], b: [number, number]): boolean {
  if (a[0] !== b[0]) return a[0] > b[0];
  return a[1] > b[1];
}

/** itertools.combinations 顺序 */
function* combinations<T>(items: T[], k: number): Generator<T[]> {
  const n = items.length;
  if (k < 0 || k > n) return;
  const idx = Array.from({ length: k }, (_, i) => i);
  if (k === 0) {
    yield [];
    return;
  }
  for (;;) {
    yield idx.map((i) => items[i]);
    let i = k - 1;
    while (i >= 0 && idx[i] === n - k + i) i -= 1;
    if (i < 0) return;
    idx[i] += 1;
    for (let j = i + 1; j < k; j++) idx[j] = idx[j - 1] + 1;
  }
}

/** itertools.product 顺序（最后一个变化最快） */
function* product(choices: number[][]): Generator<number[]> {
  const n = choices.length;
  if (n === 0) {
    yield [];
    return;
  }
  for (const c of choices) if (c.length === 0) return;
  const idx = new Array(n).fill(0);
  for (;;) {
    yield idx.map((v, j) => choices[j][v]);
    let p = n - 1;
    while (p >= 0) {
      idx[p] += 1;
      if (idx[p] < choices[p].length) break;
      idx[p] = 0;
      p -= 1;
    }
    if (p < 0) return;
  }
}

// ---------------------------------------------------------------------------
// 特性协同（对齐 _matches_any_trait_craft、_multi_trait_count）
//
// 2026-12-23：助战位存在但未指定从者时，prepareBlueprint 会按旧口径自动补一位可用助战
// （chooseAutoSupportServantId，见 blueprint.ts），所以这里 support_servant_id 已有值。
// 只有「取消助战」、完全没有助战位时，support_position / support_servant_id 才都是 null
// （6 个自家位）。
// ---------------------------------------------------------------------------

export function matchesAnyTraitCraft(
  ctx: DataContext,
  servantId: number,
  craftIds: number[],
): boolean {
  for (const cid of craftIds) {
    const craft = ctx.crafts.get(cid);
    if (!craft) continue;
    if (servantCanMatchCraftAnyStage(ctx, servantId, craft)) return true;
  }
  return false;
}

export function multiTraitCount(ctx: DataContext, servantId: number, traitIds: number[]): number {
  let n = 0;
  for (const cid of traitIds) {
    if (servantCanMatchCraftAnyStage(ctx, servantId, ctx.crafts.get(cid))) n += 1;
  }
  return n;
}

/** 某从者在"这套礼装"下能达到的最大（特性%合计, 固定值合计） */
export function servantCraftEffectMax(
  ctx: DataContext,
  servantId: number,
  crafts: (CraftInfo | null | undefined)[],
): [number, number] {
  const info = ctx.servants.get(servantId);
  if (!info || Object.keys(info.traits).length === 0) return [0, 0];
  const list = crafts.filter((c): c is CraftInfo => Boolean(c));
  let best: [number, number] = [0, 0];
  for (const stageKey of Object.keys(info.traits)) {
    const mask = info.mask_for(stageKey);
    if (mask === 0n) continue;
    const pct = traitBonusForMask(mask, list);
    const flat = flatBonusForMask(mask, list);
    if (pct > best[0] || (pct === best[0] && flat > best[1])) best = [pct, flat];
  }
  return best;
}

// ---------------------------------------------------------------------------
// 松弛上界（对齐 _relaxed_players_from_mapping / _relaxed_support_craft_score /
// _support_max_relaxed_add / _prepare_dp_craft_combos_for_team / _relaxed_score_upper_bound）
// ---------------------------------------------------------------------------
export function relaxedPlayersFromMapping(
  ctx: DataContext,
  req: CalculationRequest,
  bp: Blueprint,
  box: Map<number, BoxServant>,
  mapping: Map<string, number>,
): RelaxedPlayer[] {
  const players: RelaxedPlayer[] = [];
  const supportInFront =
    bp.support_position !== null &&
    bp.support_servant_id !== null &&
    FRONT_POSITIONS.has(bp.support_position);
  const freePositions = new Set(bp.free_servant_positions);
  let ffFront = 0;
  for (const pos of FRONT_POSITIONS) {
    ffFront = Math.max(ffFront, frontlineBonus(pos, supportInFront));
  }
  ffFront = 1.0 + ffFront;
  const backPositions = POSITIONS.filter((pos) => !FRONT_POSITIONS.has(pos));
  const ffBack = 1.0 + frontlineBonus(backPositions[0], supportInFront);
  let movableFrontSlots = 0;
  for (const pos of freePositions) if (FRONT_POSITIONS.has(pos)) movableFrontSlots += 1;

  for (const slot of bp.player_slots) {
    let sid: number | null = slot.fixed_servant_id;
    if (sid === null) {
      const mapped = mapping.get(slot.position);
      sid = mapped === undefined ? null : mapped;
    }
    if (sid === null) continue;
    const bs = box.get(sid);
    if (!bs) continue;
    players.push(
      new RelaxedPlayer({
        position: slot.position,
        servant_id: sid,
        front_factor: 1.0 + frontlineBonus(slot.position, supportInFront),
        personal_bonus: bs.personal_bonus,
        aura_bonus: bs.aura_bonus,
        counted: bs.count_personal_bond,
        counts_max_bond: bs.count_in_team_bonus,
        movable: freePositions.has(slot.position),
        ff_front: ffFront,
        ff_back: ffBack,
        movable_front_slots: movableFrontSlots,
      }),
    );
  }
  return players;
}

export function relaxedSupportCraftScore(
  ctx: DataContext,
  req: CalculationRequest,
  craft: CraftInfo | null | undefined,
  players: RelaxedPlayer[],
): number {
  if (!craft) return 0;
  if (Number(craft.support_bonus || 0) > 0) {
    const weight = relaxedPercentWeight(req);
    const parts: number[] = [];
    for (const p of players) {
      if (p.counted) parts.push(p.front_factor * Number(craft.support_bonus));
    }
    return weight * pySum(parts);
  }
  if (craft.is_bond_ce && Number(craft.support_bonus || 0) <= 0) {
    return relaxedCraftScore(ctx, req, craft, players);
  }
  return 0;
}

export function supportMaxRelaxedAdd(
  ctx: DataContext,
  req: CalculationRequest,
  supportTopOptions: number[],
  supportSecondOptions: number[],
  players: RelaxedPlayer[],
  repeatableIds: Set<number>,
): number {
  const skey = [
    relaxedPercentWeight(req),
    usesPointsScoring(req) ? 1 : 0,
    players
      .map((p) => `${p.servant_id}:${p.position}:${p.front_factor}:${p.counted ? 1 : 0}`)
      .sort()
      .join("|"),
    supportTopOptions.join(","),
    supportSecondOptions.join(","),
  ].join("#");
  const anyCtx = ctx as any;
  if (!anyCtx._supportMaxCache) anyCtx._supportMaxCache = new Map<string, number>();
  const cache: Map<string, number> = anyCtx._supportMaxCache;
  const hit = cache.get(skey);
  if (hit !== undefined) return hit;

  const mainScores: [number, number][] = [];
  for (const cid of supportTopOptions) {
    const craft = ctx.crafts.get(cid);
    if (!craft) continue;
    mainScores.push([relaxedSupportCraftScore(ctx, req, craft, players), cid]);
  }
  const secondScores: [number, number][] = [];
  for (const cid of supportSecondOptions) {
    const craft = ctx.crafts.get(cid);
    if (!craft) continue;
    secondScores.push([relaxedSupportCraftScore(ctx, req, craft, players), cid]);
  }
  let best = 0;
  for (const [score] of mainScores) if (score > best) best = score;
  for (const [ms, mid] of mainScores) {
    for (const [ss, sid] of secondScores) {
      if (mid === sid && !repeatableIds.has(mid) && mid > 0) continue;
      const total = ms + ss;
      if (total > best) best = total;
    }
  }
  setBounded(cache, skey, best);
  return best;
}

export type DpCombos = [number, number[]][];

/**
 * 礼装 DP 缓存的**条目上限**。
 *
 * 为什么需要上限：这个缓存每条要存 `craftScores`（60 项 Map）+ `players` + `dpCombos`，实测约 7KB/条；
 * 极端形状（super×10 + topN1000）能攒到 **63.6 万条 ≈ 4GB**，而命中率只有 ~48%（每条平均被复用不到 1 次）。
 * 30,000 条约 200MB，够覆盖"同一批阵容在几趟之间复用"的场景；超了就按插入顺序淘汰最旧的 10%（FIFO）。
 */
const DP_CACHE_MAX = 30000;

export function prepareDpCraftCombosForTeam(
  ctx: DataContext,
  req: CalculationRequest,
  bp: Blueprint,
  box: Map<number, BoxServant>,
  mapping: Map<string, number>,
  candidateCraftIds: number[],
  costBudget: number,
  zeroCostSlots: boolean[] | null,
  topK = 10,
  cache: Map<string, [RelaxedPlayer[], Map<number, number>, DpCombos]> | null = null,
): [RelaxedPlayer[], Map<number, number>, DpCombos] {
  let key: string | null = null;
  if (cache !== null) {
    // 只把**真正会变**的部分放进键：这个 cache 是"一次搜索"一份的，
    // candidateCraftIds / zeroCostSlots / freeSlots / topK 在整趟里都是常量 ⇒ 放进去纯属浪费内存
    // （原来的键约 450 字节，63.6 万条光键就吃掉 ~280MB）。
    key = `${[...mapping.entries()]
      .map(([pos, sid]) => `${pos}:${sid}`)
      .sort()
      .join("|")}#${costBudget}`;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
  }
  const players = relaxedPlayersFromMapping(ctx, req, bp, box, mapping);
  const craftScores = makeCraftScoreMap(ctx, req, players, candidateCraftIds);
  const dpCombos = dpTopCraftCombinations(
    ctx,
    candidateCraftIds,
    bp.free_bond_positions.length,
    costBudget,
    repeatableCraftIds(ctx),
    zeroCostSlots,
    craftScores,
    topK,
  );
  const result: [RelaxedPlayer[], Map<number, number>, DpCombos] = [players, craftScores, dpCombos];
  if (key !== null) {
    cache!.set(key, result);
    // 有上限：超了就按插入顺序淘汰最旧的 10%（Map 的迭代顺序就是插入顺序）
    if (cache!.size > DP_CACHE_MAX) {
      const drop = Math.max(1, Math.trunc(DP_CACHE_MAX / 10));
      let n = 0;
      for (const k of cache!.keys()) {
        cache!.delete(k);
        if (++n >= drop) break;
      }
    }
  }
  return result;
}

export function comboRelaxedScore(combo: number[], craftScores: Map<number, number>): number {
  const parts: number[] = [];
  for (const cid of combo) parts.push(craftScores.get(cid) ?? 0);
  return pySum(parts);
}

/**
 * 每个槽"最多能拿到多少分"（降序，已按"可重复礼装能占任意多槽"封顶）。
 *
 * 只看礼装分、**完全不看 Cost**；`i` 越界的槽按 0 计。
 */
function perSlotCraftValues(
  ctx: DataContext,
  craftScores: Map<number, number>,
  freeSlots: number,
): number[] {
  const slots = Math.max(0, Math.trunc(freeSlots));
  if (slots === 0) return [];
  const repeatableIds = repeatableCraftIds(ctx);
  let repMax = 0;
  const values: number[] = [];
  for (const [cid, v] of craftScores) {
    const val = Number(v) || 0;
    if (val <= 0 && !repeatableIds.has(cid)) continue;
    if (repeatableIds.has(cid) && val > repMax) repMax = val;
    values.push(val);
  }
  values.sort((a, b) => b - a);
  const out: number[] = [];
  for (let i = 0; i < slots; i++) {
    const distinct = i < values.length ? values[i] : 0;
    out.push(distinct > repMax ? distinct : repMax);
  }
  return out;
}

/** 忽略 Cost 的上界：每槽取"能拿到的最大分"再累加（最松的一版，留作对照与兜底）。 */
export function cheapCraftBound(
  ctx: DataContext,
  craftScores: Map<number, number>,
  freeSlots: number,
): number {
  let total = 0;
  for (const v of perSlotCraftValues(ctx, craftScores, freeSlots)) total += v;
  return total;
}

/**
 * 礼装项上界（T1）：**不要求它"最优"，只要求它"一定 ≥ 真实最优"**，并且几十 µs 内算完。
 *
 * 两条**各自都合法**的松弛，取**较小者**（两个上界的最小值仍然是上界，而且更紧）：
 *  ① **不看槽数**的分数背包：按"价值 / Cost"降序整件整件取，预算见底后对余额取一次小数；
 *     每件的件数仍守上限（不可重复 1 件、可重复 ≤ 槽数 —— 真实解也不会超过槽数）。
 *  ② **不看具体哪几张**的上界：每槽取"能拿到的最大分"（= `perSlotCraftValues`），
 *     但**最多只累加 J 个槽**，`J = min(槽数, floor(容量 / 最便宜礼装的 Cost))`。
 *     依据是必要条件：任何 j 张的合法组合都有 `j × 最小 Cost ≤ 容量`（只放松、不放宽）。
 *
 * ⚠️ **2026-10-24 修过一次真错**：之前只有"守槽数的单价贪心"，它在"槽稀缺 + Cost 悬殊"时
 * **会低于真实最优**（不是上界），反例见 `engine-units.ts::fractional_craft_bound_ge_integer_optimum`：
 * 4 槽 / 预算 0 / 2 个免费槽，礼装 A(8,1.247) B(0,0.937) C(20,1.734) E(0,可重复,1.267)
 * → 真实最优 `E×3+C = 5.535`，旧算法先按单价把 B/E/A/C 各取一件 ⇒ 5.185（低于真值、会误杀）。
 * 四条真实串上是 0 反例，因为那些形状**槽数不紧**（预算先见底），这也说明"0 反例"不等于合法。
 */
export function fractionalCraftBound(
  ctx: DataContext,
  craftScores: Map<number, number>,
  freeSlots: number,
  costBudget: number,
  zeroCostSlots: boolean[] | null = null,
): number {
  const slots = Math.max(0, Math.trunc(freeSlots));
  if (slots === 0) return 0;
  const repeatableIds = repeatableCraftIds(ctx);
  const items: { val: number; cost: number; rep: boolean }[] = [];
  let maxCost = 0;
  let minCost = Infinity;
  for (const [cid, v] of craftScores) {
    const val = Number(v) || 0;
    const cost = Math.max(0, Number(ctx.crafts.get(cid)?.cost ?? 0));
    if (cost > maxCost) maxCost = cost;
    if (val <= 0) continue;
    if (cost < minCost) minCost = cost;
    items.push({ val, cost, rep: repeatableIds.has(cid) });
  }
  if (items.length === 0) return 0;
  // 免费槽（冠位第二礼装位那类 0 Cost 槽）：精确界在那里不花预算 ⇒ 上界也要给它留出容量，
  // 否则会出现"便宜界 < 精确界"的反例（实测踩到：slack 低到 −1.2）。
  const freeSlotCount = Array.isArray(zeroCostSlots) ? zeroCostSlots.filter(Boolean).length : 0;
  const cap = Math.max(0, costBudget) + freeSlotCount * maxCost;

  // ① 不看槽数的分数背包
  const ratio = (it: { val: number; cost: number }): number => (it.cost === 0 ? Infinity : it.val / it.cost);
  const byRatio = [...items].sort((a, b) => {
    const ra = ratio(a);
    const rb = ratio(b);
    if (ra === rb) return 0;
    // 降序：比大小而不是做减法 —— 两个 Infinity 相减会得到 NaN，排序结果会乱（旧版就这么错了）
    return rb > ra ? 1 : -1;
  });
  let rest = cap;
  let noSlotLimit = 0;
  for (const it of byRatio) {
    const maxCopies = it.rep ? slots : 1;
    if (it.cost === 0) {
      noSlotLimit += it.val * maxCopies;
      continue;
    }
    const afford = Math.min(maxCopies, Math.floor(rest / it.cost));
    if (afford > 0) {
      noSlotLimit += it.val * afford;
      rest -= it.cost * afford;
    }
    if (afford < maxCopies) {
      // 预算见底：对余额取一次小数，然后收工（更便宜的也装不下了）
      if (rest > 0) noSlotLimit += it.val * Math.min(1, rest / it.cost);
      break;
    }
  }

  // ② 不看"具体哪几张"：每槽最大分 × 允许的槽数
  const perSlot = perSlotCraftValues(ctx, craftScores, slots);
  const jCap =
    minCost > 0 && Number.isFinite(minCost) ? Math.min(slots, Math.floor(cap / minCost)) : slots;
  let noCostDetail = 0;
  for (let i = 0; i < jCap; i++) noCostDetail += perSlot[i];

  return Math.min(noSlotLimit, noCostDetail);
}

export function relaxedScoreUpperBound(
  ctx: DataContext,
  req: CalculationRequest,
  players: RelaxedPlayer[],
  craftScores: Map<number, number>,
  dpCombos: DpCombos,
  supportTopOptions: number[],
  supportSecondOptions: number[],
  candidateCraftIds: number[] | null = null,
  freeSlotsCount = 0,
  costBudget = 0,
  zeroCostSlots: boolean[] | null = null,
  fixedBondCraftIds: number[] | null = null,
  exactCraftScore: number | null = null,
  /** 用便宜礼装项（T1）代替精确项 —— 只给合法性检查与将来的"两步筛选"用；生产默认 false */
  cheapCraft = false,
): number {
  const repeatableIds = repeatableCraftIds(ctx);
  let baseline = relaxedBaseScore(ctx, req, players);
  for (const cid of fixedBondCraftIds ?? []) {
    baseline += relaxedCraftScore(ctx, req, ctx.crafts.get(cid), players);
  }
  let bestCraftScore: number;
  if (cheapCraft) {
    // 便宜界走"两条松弛取小"（见 fractionalCraftBound），不是"忽略 Cost 的前 K 大"
    bestCraftScore = fractionalCraftBound(ctx, craftScores, freeSlotsCount, costBudget, zeroCostSlots);
  } else if (exactCraftScore !== null) {
    bestCraftScore = exactCraftScore;
  } else {
    const scores: number[] = [];
    for (const [, combo] of dpCombos) scores.push(comboRelaxedScore(combo, craftScores));
    bestCraftScore = scores.length ? Math.max(...scores) : 0;
  }
  const supportAdd = supportMaxRelaxedAdd(
    ctx,
    req,
    supportTopOptions,
    supportSecondOptions,
    players,
    repeatableIds,
  );
  const totalUb = baseline + bestCraftScore + supportAdd;

  if (req.strategy === STRATEGY_TARGET_MAX) {
    const targetPlayers = players.filter((p) => p.servant_id === req.target_servant_id);
    if (targetPlayers.length === 0 || !targetPlayers.some((p) => p.counted)) return totalUb;
    const target = targetPlayers[0];
    let targetInner = 1.0;
    let maxBondCount = 0;
    for (const p of players) if (p.counts_max_bond) maxBondCount += 1;
    targetInner += maxBondCount * 0.25;
    targetInner += req.activity_bonus || 0;
    targetInner += req.main_story_bond_bonus || 0;
    targetInner += pySum(players.map((p) => Number(p.aura_bonus || 0)));
    targetInner += target.personal_bonus;
    const targetBase =
      relaxedPercentWeight(req) * (target.movable ? target.ff_front : target.front_factor) * targetInner;
    const targetScores = makeCraftScoreMap(ctx, req, targetPlayers, candidateCraftIds ?? []);
    const targetDp = dpTopCraftCombinations(
      ctx,
      candidateCraftIds ?? [],
      freeSlotsCount,
      costBudget,
      repeatableCraftIds(ctx),
      zeroCostSlots,
      targetScores,
      1,
    );
    const targetCraftUb = targetDp.length ? comboRelaxedScore(targetDp[0][1], targetScores) : 0;
    const fixedTargetScore = pySum(
      (fixedBondCraftIds ?? []).map((cid) => relaxedCraftScore(ctx, req, ctx.crafts.get(cid), targetPlayers)),
    );
    const targetUb = targetBase + targetCraftUb + fixedTargetScore + supportAdd;
    return totalUb + targetUb * 10000.0;
  }
  return totalUb;
}

// ---------------------------------------------------------------------------
// 二轮补池（对齐 _collect_used_trait_craft_ids / _expand_reduced_for_trait_synergy）
// ---------------------------------------------------------------------------
interface Entry {
  score: number;
  rank_key: [number, number];
  team: TeamConfig;
  servant_set: number[];
}

export function collectUsedTraitCraftIds(ctx: DataContext, bestBySet: Map<string, Entry>): Set<number> {
  const used = new Set<number>();
  for (const entry of bestBySet.values()) {
    const team = entry.team;
    if (!team) continue;
    for (const p of team.players) {
      for (const cid of [p.craft_id, p.second_craft_id]) {
        if (cid === null || cid === undefined) continue;
        const craft = ctx.crafts.get(cid);
        if (craft && craft.bonus_type === "trait") used.add(cid);
      }
    }
    for (const cid of [team.support_craft_id, team.support_second_craft_id]) {
      if (cid === null || cid === undefined) continue;
      const craft = ctx.crafts.get(cid);
      if (craft && craft.bonus_type === "trait") used.add(cid);
    }
  }
  return used;
}

export function expandReducedForTraitSynergy(
  ctx: DataContext,
  req: CalculationRequest,
  bp: Blueprint,
  box: Map<number, BoxServant>,
  reduced: number[],
  playerCandidates: number[],
  traitIds: number[],
  usedTraitCraftIds: Set<number>,
): number[] {
  if (playerCandidates.length <= reduced.length) return [...reduced];

  const reducedSet = new Set(reduced);
  const additions: number[] = [];

  const fixedMatchingCids = new Set<number>();
  for (const cid of traitIds) {
    const craft = ctx.crafts.get(cid);
    if (!craft) continue;
    for (const pm of bp.fixed_player_members) {
      if (servantCanMatchCraftAnyStage(ctx, pm.servant_id, craft)) {
        fixedMatchingCids.add(cid);
        break;
      }
    }
  }
  const priorityCids = new Set<number>([...usedTraitCraftIds, ...fixedMatchingCids]);
  const priorityList = [...priorityCids];

  const maxAdd = bp.free_servant_positions.length <= 2 ? 20 : 10;

  // 1) 多触发候选
  const multiSorted = [...playerCandidates].sort((a, b) => {
    const ma = multiTraitCount(ctx, a, traitIds);
    const mb = multiTraitCount(ctx, b, traitIds);
    if (ma !== mb) return mb - ma;
    const ha = servantHeuristic(ctx, box.get(a)!, traitIds);
    const hb = servantHeuristic(ctx, box.get(b)!, traitIds);
    if (ha !== hb) return hb - ha;
    return a - b;
  });
  for (const sid of multiSorted) {
    if (additions.length >= maxAdd) break;
    if (reducedSet.has(sid)) continue;
    if (priorityCids.size > 0) {
      if (!matchesAnyTraitCraft(ctx, sid, priorityList)) continue;
    } else if (multiTraitCount(ctx, sid, traitIds) <= 0) {
      continue;
    }
    additions.push(sid);
    reducedSet.add(sid);
  }

  // 2) 特性组保底 / 固定队协同补人
  const heuristicSorted = [...playerCandidates].sort((a, b) => {
    const ha = servantHeuristic(ctx, box.get(a)!, traitIds);
    const hb = servantHeuristic(ctx, box.get(b)!, traitIds);
    if (ha !== hb) return hb - ha;
    return b - a;
  });
  for (const cid of traitIds) {
    if (additions.length >= maxAdd) break;
    const craft = ctx.crafts.get(cid);
    if (!craft) continue;
    let represented = false;
    for (const sid of reducedSet) {
      if (servantCanMatchCraftAnyStage(ctx, sid, craft)) {
        represented = true;
        break;
      }
    }
    if (represented && !priorityCids.has(cid)) continue;
    for (const sid of heuristicSorted) {
      if (additions.length >= maxAdd) break;
      if (reducedSet.has(sid)) continue;
      if (servantCanMatchCraftAnyStage(ctx, sid, craft)) {
        additions.push(sid);
        reducedSet.add(sid);
        break;
      }
    }
  }

  const additionSet = new Set(additions);
  return [...additions, ...reduced.filter((sid) => !additionSet.has(sid))];
}

// ---------------------------------------------------------------------------
// 同分可替换阵容（对齐 _same_score_team_alternatives 及 alt 系列）
// ---------------------------------------------------------------------------
type Assign = Map<string, [number, number | null, number | null]>;

export function configPartitionKey(assign: Assign): string {
  const front: string[] = [];
  const back: string[] = [];
  for (const [pos, v] of assign) {
    const item = `${v[0]},${v[1] === null ? "" : v[1]},${v[2] === null ? "" : v[2]}`;
    if (FRONT_POSITIONS.has(pos)) front.push(item);
    else back.push(item);
  }
  front.sort();
  back.sort();
  return `${front.join(";")}|${back.join(";")}`;
}

export function sameScoreTeamAlternatives(
  ctx: DataContext,
  box: Map<number, BoxServant>,
  pool: number[],
  fixedIds: Set<number>,
  team: TeamConfig,
  cache: Map<string, [number, number]> | null = null,
  limit = 100,
  crownAt: ((position: string, servantId: number) => boolean) | null = null,
  costLimit: number | null = null,
): [Assign[], number] {
  const players = team.players;
  if (players.length === 0) return [[], 0];
  const crafts: CraftInfo[] = [];
  for (const p of players) {
    for (const cid of [p.craft_id, p.second_craft_id]) {
      if (cid !== null && cid !== undefined && ctx.crafts.has(cid)) crafts.push(ctx.crafts.get(cid)!);
    }
  }
  for (const cid of [team.support_craft_id, team.support_second_craft_id]) {
    if (cid !== null && cid !== undefined && ctx.crafts.has(cid)) crafts.push(ctx.crafts.get(cid)!);
  }
  const store = cache ?? new Map<string, [number, number]>();
  const key = crafts.map((c) => c.id).sort((a, b) => a - b).join(",");

  const effect = (sid: number): [number, number] => {
    const ck = `${key}|${sid}`;
    const hit = store.get(ck);
    if (hit !== undefined) return hit;
    const v = servantCraftEffectMax(ctx, sid, crafts);
    store.set(ck, v);
    return v;
  };

  const meta = (sid: number): any[] => {
    const bs = box.get(sid);
    const info = ctx.servants.get(sid);
    if (!bs || !info) return [null];
    return [
      pyRound(Number(bs.personal_bonus || 0), 9),
      pyRound(Number(bs.aura_bonus || 0), 9),
      Boolean(bs.count_personal_bond),
      Boolean(bs.count_in_team_bonus),
    ];
  };
  const eqMeta = (a: any[], b: any[]): boolean => {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  };

  const choices: number[][] = [];
  const originalSids = new Set(players.map((p) => p.servant_id));
  for (const p of players) {
    const sid = p.servant_id;
    if (fixedIds.has(sid)) {
      choices.push([sid]);
      continue;
    }
    const baseMeta = meta(sid);
    const baseEffect = effect(sid);
    const same = [sid];
    const baseCrown = crownAt ? crownAt(p.position, sid) : null;
    for (const other of pool) {
      if (other === sid || fixedIds.has(other)) continue;
      // 同队其他人只是换位，不是“换人”；换位由站位优化处理，且会把固定冠位位的第二礼装带错位。
      if (originalSids.has(other)) continue;
      // 自动冠位只认名单成员：换人时若冠位身份变了，原礼装/第二礼装就不再合法（且分数不能直接沿用）。
      if (crownAt && crownAt(p.position, other) !== baseCrown) continue;
      if (eqMeta(meta(other), baseMeta) && effect(other)[0] === baseEffect[0] && effect(other)[1] === baseEffect[1]) {
        same.push(other);
      }
    }
    choices.push(same);
  }

  // 同分只看「换人后每个人的收益是否不变」，Cost 另外用累计差算：
  // 多个位置可以同时换，必须把各格 Cost 差相加后再和剩余额度比较（不是逐格单独卡）。
  const costOf = (sid: number): number => ctx.servants.get(sid)?.cost ?? 0;
  const budget = costLimit === null ? Number.POSITIVE_INFINITY : costLimit - teamCost(ctx, team);
  const options = choices.map((ids, i) => {
    const base = costOf(players[i].servant_id);
    return ids
      .map((sid) => ({ sid, delta: costOf(sid) - base }))
      .sort((a, b) => a.delta - b.delta || a.sid - b.sid);
  });
  const minRemaining: number[] = new Array(players.length + 1).fill(0);
  for (let i = players.length - 1; i >= 0; i -= 1) {
    let minDelta = Number.POSITIVE_INFINITY;
    for (const o of options[i]) if (o.delta < minDelta) minDelta = o.delta;
    minRemaining[i] = minRemaining[i + 1] + (Number.isFinite(minDelta) ? minDelta : 0);
  }

  const out: Assign[] = [];
  let total = 0;
  const seenTeams = new Set<string>();
  const picked: number[] = [];
  const pickedSet = new Set<number>();
  const walk = (i: number, delta: number): void => {
    if (delta + minRemaining[i] > budget + 1e-9) return;
    if (i === players.length) {
      if (delta > budget + 1e-9) return;
      const assign: Assign = new Map();
      for (let k = 0; k < players.length; k += 1) {
        const p = players[k];
        assign.set(p.position, [picked[k], p.craft_id, p.second_craft_id]);
      }
      const teamKey = configPartitionKey(assign);
      if (seenTeams.has(teamKey)) return;
      seenTeams.add(teamKey);
      total += 1;
      if (out.length < limit) out.push(assign);
      return;
    }
    for (const opt of options[i]) {
      if (pickedSet.has(opt.sid)) continue;
      pickedSet.add(opt.sid);
      picked.push(opt.sid);
      walk(i + 1, delta + opt.delta);
      picked.pop();
      pickedSet.delete(opt.sid);
    }
  };
  walk(0, 0);
  return [out, total];
}

export function craftMultisetKey(item: any): string {
  const crafts: number[] = [];
  for (const m of item.team ?? []) {
    for (const cid of [m.craftId, m.secondCraftId]) {
      if (cid !== null && cid !== undefined) crafts.push(cid);
    }
  }
  return crafts.sort((a, b) => a - b).join(",");
}

/**
 * 同分严格口径：总倍率相同还不够。预计总牵绊按每位逐位下取整（见 gameBondPoints），
 * 总倍率一样但人员分布不同的两支队伍可能差 1 点；界面上两者都展示，必须都相同才叫“分数完全相同”。
 */
export function sameScoreMetricsEqual(a: any, b: any): boolean {
  const da = Number(a?.totalMultiplier ?? 0) - Number(b?.totalMultiplier ?? 0);
  const dp = Number(a?.totalBondPoints ?? 0) - Number(b?.totalBondPoints ?? 0);
  return Math.abs(da) <= 1e-9 && Math.abs(dp) <= 1e-9;
}

/** 合并“同分 + 礼装一模一样”的同分行时的分组键：倍率、预计总牵绊、礼装多重集都必须相同。 */
export function sameScoreGroupKey(item: any): string {
  const points = Number(item?.totalBondPoints ?? 0);
  return `${pyRound(Number(item?.totalMultiplier ?? 0), 9)}#${points}#${craftMultisetKey(item)}`;
}

interface AltSlot {
  position: string;
  servantId: number;
  craftId: number | null;
  secondCraftId: number | null;
  changed: boolean;
}

/** 把一条同分阵容排成可直接渲染的顺序（先前排后后排，各段换掉的在前） */
export function orderedAltSlots(
  slotOrder: string[],
  headSidByPos: Map<string, number>,
  entryByPos: Map<string, [number, number | null, number | null]>,
): AltSlot[] {
  const headFront = slotOrder.filter((p) => FRONT_POSITIONS.has(p));
  const headBack = slotOrder.filter((p) => !FRONT_POSITIONS.has(p));
  const headFrontSet = new Set<number>();
  for (const p of headFront) if (headSidByPos.has(p)) headFrontSet.add(headSidByPos.get(p)!);
  const headBackSet = new Set<number>();
  for (const p of headBack) if (headSidByPos.has(p)) headBackSet.add(headSidByPos.get(p)!);

  const seat = (sidePositions: string[], sideHead: Set<number>): AltSlot[] => {
    const pairs: [string, [number, number | null, number | null]][] = [];
    for (const p of sidePositions) {
      const v = entryByPos.get(p);
      if (v !== undefined) pairs.push([p, v]);
    }
    const remaining = [...pairs];
    const seated = new Map<string, [number, number | null, number | null]>();
    for (const pos of sidePositions) {
      const want = headSidByPos.get(pos);
      if (want === undefined) continue;
      const hit = remaining.findIndex(([, v]) => v[0] === want);
      if (hit >= 0) {
        seated.set(pos, remaining[hit][1]);
        remaining.splice(hit, 1);
      }
    }
    for (const pos of sidePositions) {
      if (seated.has(pos)) continue;
      if (remaining.length === 0) break;
      const [entry] = remaining.splice(0, 1);
      seated.set(pos, entry[1]);
    }
    const out: AltSlot[] = [];
    for (const pos of sidePositions) {
      const v = seated.get(pos);
      if (v === undefined) continue;
      out.push({
        position: pos,
        servantId: v[0],
        craftId: v[1],
        secondCraftId: v[2],
        changed: !sideHead.has(v[0]),
      });
    }
    return out;
  };

  const front = seat(headFront, headFrontSet);
  const back = seat(headBack, headBackSet);
  return [
    ...front.filter((x) => x.changed),
    ...front.filter((x) => !x.changed),
    ...back.filter((x) => x.changed),
    ...back.filter((x) => !x.changed),
  ];
}

export function altPayload(
  slotOrder: string[],
  headSidByPos: Map<string, number>,
  entryByPos: Map<string, [number, number | null, number | null]>,
  sup: any,
): any {
  const slots = orderedAltSlots(slotOrder, headSidByPos, entryByPos);
  return {
    positions: slots.map((s) => s.position),
    servantIds: slots.map((s) => s.servantId),
    craftIds: slots.map((s) => s.craftId),
    secondCraftIds: slots.map((s) => s.secondCraftId),
    changed: slots.map((s) => (s.changed ? 1 : 0)),
    supportCraftId: sup ? sup.craftId : null,
    supportSecondCraftId: sup ? sup.secondCraftId : null,
  };
}

/** 下拉里一条同分阵容的规范键：前排成员集合 + 后排成员集合 */
export function entryKey(entry: any, slotOrder: string[] | null = null): string {
  const positions: string[] | undefined = entry.positions;
  const ids: number[] = entry.servantIds ?? [];
  let pairs: [string, number][] = [];
  if (positions && positions.length) {
    pairs = positions.map((pos, i) => [pos, ids[i]] as [string, number]).filter((p) => p[1] !== undefined);
  } else if (slotOrder) {
    pairs = slotOrder.map((pos, i) => [pos, ids[i]] as [string, number]).filter((p) => p[1] !== undefined);
  }
  const front: number[] = [];
  const back: number[] = [];
  for (const [pos, sid] of pairs) {
    if (FRONT_POSITIONS.has(pos)) front.push(sid);
    else back.push(sid);
  }
  front.sort((a, b) => a - b);
  back.sort((a, b) => a - b);
  return `${front.join(",")}|${back.join(",")}`;
}

export function rebaseAlt(alt: any, slotOrder: string[], headSidByPos: Map<string, number>): any {
  const positions: string[] = alt.positions ?? [...slotOrder];
  const ids: number[] = alt.servantIds ?? [];
  const crafts: (number | null)[] = alt.craftIds ?? [];
  const seconds: (number | null)[] = alt.secondCraftIds ?? [];
  const entry = new Map<string, [number, number | null, number | null]>();
  for (let i = 0; i < positions.length; i++) {
    if (i >= ids.length) break;
    entry.set(positions[i], [
      ids[i],
      i < crafts.length ? crafts[i] : null,
      i < seconds.length ? seconds[i] : null,
    ]);
  }
  if (entry.size < slotOrder.length) return alt;
  const sup = { craftId: alt.supportCraftId, secondCraftId: alt.supportSecondCraftId };
  return altPayload(slotOrder, headSidByPos, entry, sup);
}

export function altFromItem(
  item: any,
  slotOrder: string[],
  headSidByPos: Map<string, number> | null = null,
): any {
  const team: any[] = item.team ?? [];
  const byPos = new Map<string, any>();
  for (const m of team) if (!m.isSupport) byPos.set(m.position, m);
  let sup: any = null;
  for (const m of team) if (m.isSupport) sup = m;
  const entry = new Map<string, [number, number | null, number | null]>();
  for (const pos of slotOrder) {
    const m = byPos.get(pos);
    if (!m) return null;
    entry.set(pos, [m.servantId, m.craftId ?? null, m.secondCraftId ?? null]);
  }
  return altPayload(slotOrder, headSidByPos ?? new Map(), entry, sup);
}

export function solutionDict(result: any, rank: number): any {
  return {
    rank,
    totalMultiplier: result.totalMultiplier,
    costUsed: result.costUsed,
    baseBond: result.baseBond ?? 0,
    totalBondPoints: result.totalBondPoints ?? 0,
    team: result.team,
    maxBondStats: result.maxBondStats,
    traitCoverage: result.traitCoverage,
  };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
/** 崩了之后还能捞回多少：把「已评估的最好结果」交给外层兜底（见 searchTopTeams 包装） */
interface SearchSink {
  bestBySet: Map<string, Entry> | null;
}

async function searchTopTeamsCore(
  ctx: DataContext,
  req: CalculationRequest,
  progress: ((msg: string) => void) | null = null,
  shouldCancel: (() => boolean) | null = null,
  hooks: SearchHooks | null = null,
  sink: SearchSink | null = null,
): Promise<any> {
  const start = nowSec();

  const unavailable = ctx.unavailable_servant_ids ?? new Set<number>();
  if (unavailable.size > 0) {
    const kept = req.box.filter((b) => !unavailable.has(Number(b.servant_id)));
    if (kept.length !== req.box.length) req.box = kept;
  }
  const box = boxMap(req);
  if (req.box.length === 0) throw new Error("请至少勾选一位从者");

  const stopFlag = [false];

  const cancelRequested = (): boolean => {
    if (!shouldCancel) return false;
    try {
      return Boolean(shouldCancel());
    } catch {
      return false;
    }
  };

  const stopped = (): boolean => {
    if (!stopFlag[0] && cancelRequested()) {
      if (superEnabled(req)) stopFlag[0] = true;
      else throw new SearchCancelled("已取消");
    }
    return stopFlag[0];
  };
  const checkCancel = (): void => {
    stopped();
  };
  const expired = (deadline: number): boolean => nowSec() >= deadline || stopped();

  let processedTotal = 0;
  let evaluatedTotal = 0;
  let secondRan = false;
  let secondProcessed = 0;
  let firstProcessed = 0;
  /** 第一轮补（活动加成组单独穷举）处理的阵容数 */
  let bonusProcessed = 0;
  let refineProcessed = 0;
  let optimizeProcessed = 0;
  let truncated = false;
  let globalBestScore: number | null = null;

  // 网页宿主（安卓 Worker）专用：按间隔让出事件循环，好让「停止」消息进来。
  // 桌面 hooks 不传 ⇒ 这两行等于空转，一个时钟都不读。
  const yieldEveryMs = Math.max(0, Number(hooks?.yieldEveryMs ?? 0) || 0);
  let lastYieldAt = start;
  const pump = async (): Promise<void> => {
    if (yieldEveryMs <= 0) return;
    const now = nowSec();
    if (now - lastYieldAt < yieldEveryMs / 1000) return;
    lastYieldAt = now;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    // 让出期间宿主可能已经写了取消标志：立刻按同一套语义处理（超级模式收尾 / 普通模式抛出）
    checkCancel();
  };

  const lastTick = [0.0];
  // 结果集要到「生成候选池」之后才建，而 report() 在它之前就会被调用 ⇒ 用一个可后置赋值的取数口，
  // 免得读到 TDZ（超级模式的机读进度行只关心"当前有几支候选"，早于建表的那些行给 0）。
  let bestSize = (): number => 0;
  const report = (msg: string): void => {
    checkCancel();
    if (!progress) return;
    progress(msg);
    // 超级模式：每 2 秒给宿主一行**机读进度**（界面显示"已评 X / 已用 Y 秒"），
    // 与 Python `search.py::report` 的格式**逐字一致**。
    if (superEnabled(req)) {
      const now = nowSec();
      if (now - lastTick[0] >= 2.0) {
        lastTick[0] = now;
        try {
          progress(
            `[super] {"processed": ${processedTotal}, "candidates": ${bestSize()}, "elapsed": ${(now - start).toFixed(1)}}`,
          );
        } catch {
          // 进度回调报错不影响搜索（与 Python 侧一致）
        }
      }
    }
  };

  const bp = prepareBlueprint(req, ctx);
  if (bp.fixed_servant_ids.size > 6) throw new Error("固定从者不能超过6人");

  const chooseCount = bp.free_servant_positions.length;
  const fixedPlayerIds = new Set(bp.fixed_servant_ids);
  const playerCandidates: number[] = [];
  for (const [sid] of box) {
    if (fixedPlayerIds.has(sid)) continue;
    if (req.excluded_servant_ids.has(sid)) continue;
    if (!servantInClassGroup(ctx, sid, req.class_group)) continue;
    playerCandidates.push(sid);
  }

  // Cost 可行性预检
  let fixedCost = 0;
  for (const slot of bp.player_slots) {
    if (slot.fixed_servant_id !== null) {
      const sInfo = ctx.servants.get(slot.fixed_servant_id);
      if (sInfo) fixedCost += sInfo.cost;
    }
    for (const cid of [slot.fixed_craft_id, slot.fixed_second_craft_id]) {
      if (cid === null) continue;
      const cInfo = ctx.crafts.get(cid);
      if (cInfo && cInfo.support_bonus > 0) {
        throw new Error("迦勒底午茶时光等助战加成礼装只能放在助战位");
      }
      if (cid === slot.fixed_craft_id && cInfo) fixedCost += cInfo.cost;
    }
  }
  // 队伍形状：借了助战 = 5 玩家 + 助战；不借 = 6 个自家位
  const teamShape = bp.player_slots.length + (bp.support_position !== null ? " 名玩家 + 助战" : " 名玩家（不借助战）");
  if (chooseCount > playerCandidates.length) {
    if (unavailable.size > 0) {
      throw new Error(
        `当前服务器（简中服）已排除 ${unavailable.size} 位尚未实装的从者后，` +
          `Box 剩余人数不足，无法组成 ${teamShape}的队伍`,
      );
    }
    throw new Error(`Box 人数不足，无法组成 ${teamShape}的队伍`);
  }
  {
    const costs = playerCandidates
      .map((sid) => ctx.servants.get(sid)!.cost)
      .sort((a, b) => a - b)
      .slice(0, chooseCount);
    const minExtraCost = pySum(costs);
    const minTotalCost = fixedCost + minExtraCost;
    if (minTotalCost > req.cost_limit) {
      throw new Error(`当前配置下最小Cost为${minTotalCost}，请提高上限`);
    }
  }

  const traitIds = traitCraftIds(ctx);
  const repeatableIds = repeatableCraftIds(ctx);
  const usedCraftIds = new Set<number>();
  for (const cid of bp.fixed_bond_craft_ids) {
    if (!repeatableIds.has(cid)) usedCraftIds.add(cid);
  }
  const bondCandidates: number[] = [];
  for (const [cid, craft] of ctx.crafts) {
    if (!craft.is_bond_ce) continue;
    if (usedCraftIds.has(cid)) continue;
    if (req.excluded_craft_ids.has(cid)) continue;
    if (isMergedGenericUniversal5(ctx, cid)) continue;
    if (isEventLimitedCraft(ctx, cid)) continue;
    if (isOumaCraft(ctx, cid)) continue;
    if (
      !(
        craft.bonus_value > 0.025 ||
        craft.support_bonus > 0.025 ||
        craft.flat_bonus > 0 ||
        GENERIC_BOND_CRAFT_IDS.has(cid)
      )
    ) {
      continue;
    }
    if (craft.support_bonus > 0) continue;
    bondCandidates.push(cid);
  }
  bondCandidates.sort((a, b) => {
    const ca = ctx.crafts.get(a)!;
    const cb = ctx.crafts.get(b)!;
    if ((ca.bonus_type !== "universal" ? 1 : 0) !== (cb.bonus_type !== "universal" ? 1 : 0)) {
      return (ca.bonus_type !== "universal" ? 1 : 0) - (cb.bonus_type !== "universal" ? 1 : 0);
    }
    if (ca.bonus_value !== cb.bonus_value) return cb.bonus_value - ca.bonus_value;
    if (ca.flat_bonus !== cb.flat_bonus) return cb.flat_bonus - ca.flat_bonus;
    return cb.support_bonus - ca.support_bonus;
  });

  const craftPool = bondCandidates.slice(0, req.craft_pool_size);

  let fixedCraftCost = 0;
  for (const slot of bp.player_slots) {
    if (slot.fixed_craft_id !== null) {
      const c = ctx.crafts.get(slot.fixed_craft_id);
      if (c) fixedCraftCost += c.cost;
    }
  }

  report("正在生成候选池...");
  await pump();
  const comboLimit = defaultServantComboLimit(req, chooseCount);
  const poolCap = maxPoolSize(chooseCount, comboLimit);
  const basePool = reduceCandidateIds(ctx, playerCandidates, chooseCount, comboLimit, box, traitIds);

  const bonusOf = (sid: number): number => {
    const bs = box.get(sid);
    return bs ? Number(bs.personal_bonus || 0) + Number(bs.aura_bonus || 0) : 0;
  };
  const heurOf = (sid: number): number => {
    const bs = box.get(sid);
    return bs ? servantHeuristic(ctx, bs, traitIds) : 0;
  };

  // 「必须留在池里」的配额（按优先级排）：池子超上限时只踢 base 尾部，不动这些。
  const forced: number[] = [];
  const addForced = (sid: number | null): void => {
    if (sid === null || !playerCandidates.includes(sid)) return;
    if (!forced.includes(sid)) forced.push(sid);
  };

  // ① 目标从者
  if (req.strategy === STRATEGY_TARGET_MAX && req.target_servant_id !== null) {
    addForced(req.target_servant_id);
  }

  // ①-b 冠位名单（终章柱子战）：名单内的从者一律保送进池。
  //      与上面同一把尺子：只挤掉 base 尾部，不扩大池子（"只能替换不能追加"）。
  //      普通模式界面不传这个字段 ⇒ 常规结果逐字节不变。
  for (const sid of req.crown_servant_ids) addForced(sid);

  // ② 活动加成这一维（这一维原来在选池里几乎没有权重，
  //    "全员活动加成"的整族阵容进不了池 ⇒ 会漏解）。
  //    开关只决定「门槛」与「配额大小」，任何情况下都不允许这一维拿到 0 个名额。
  const evFloor = req.event_priority ? EVENT_GUARANTEE_FLOOR_OPTIONAL : EVENT_GUARANTEE_FLOOR_ALWAYS;
  const bonusQuota = Math.min(req.event_priority ? EVENT_GUARANTEE_CAP + 1 : EVENT_GUARANTEE_CAP - 1, 6);
  const byBonus = playerCandidates
    .filter((sid) => bonusOf(sid) > 0)
    .sort((a, b) => bonusOf(b) - bonusOf(a) || heurOf(b) - heurOf(a) || a - b);
  const aboveFloor = byBonus.filter((sid) => bonusOf(sid) >= evFloor - 1e-9);
  const pickBonus: number[] = [];
  for (const sid of aboveFloor) {
    if (pickBonus.length >= bonusQuota) break;
    pickBonus.push(sid);
  }
  for (const sid of byBonus) {
    if (pickBonus.length >= bonusQuota) break;
    if (!pickBonus.includes(sid)) pickBonus.push(sid);
  }
  for (const sid of pickBonus) addForced(sid);

  // ③ 组装：配额优先 + base 补齐，**硬裁到 poolCap**。
  //    不变量：C(池, 人数) ≤ 每轮组合上限 ⇒ 组合是全枚举而不是抽样（抽样就是丢解的地方）。
  let reduced = ((): number[] => {
    const out: number[] = [];
    const seen0 = new Set<number>();
    for (const sid of forced) {
      if (out.length >= poolCap) break;
      if (!seen0.has(sid)) {
        out.push(sid);
        seen0.add(sid);
      }
    }
    for (const sid of basePool) {
      if (out.length >= poolCap) break;
      if (!seen0.has(sid)) {
        out.push(sid);
        seen0.add(sid);
      }
    }
    return out;
  })();

  // 低 Cost 补位（保证至少一套满自由礼装在 Cost 内可行）
  if (chooseCount > 0 && craftPool.length > 0 && bp.free_bond_positions.length > 0) {
    let maxCraftCost = 0;
    for (const cid of craftPool) {
      const c = ctx.crafts.get(cid)!.cost;
      if (c > maxCraftCost) maxCraftCost = c;
    }
    const maxFreeBondCost = maxCraftCost * bp.free_bond_positions.length;

    const hasFeasibleFullCombo = (pool: number[]): boolean => {
      const costs = pool
        .filter((x) => ctx.servants.has(x))
        .map((x) => ctx.servants.get(x)!.cost)
        .sort((a, b) => a - b)
        .slice(0, chooseCount);
      return (
        costs.length === chooseCount &&
        pySum(costs) + fixedCraftCost + maxFreeBondCost <= req.cost_limit
      );
    };

    if (!hasFeasibleFullCombo(reduced)) {
      // 替换语义：把"非配额里最贵的"换成一个便宜的，池子大小不变（不再 push 到上限之外）
      const costOf = (sid: number): number => (ctx.servants.has(sid) ? ctx.servants.get(sid)!.cost : 99);
      const byCost = [...playerCandidates].sort((a, b) => costOf(a) - costOf(b) || a - b);
      const forcedSet = new Set(forced);
      for (const sid of byCost) {
        if (reduced.includes(sid)) continue;
        let swapOut: number | null = null;
        for (const x of reduced) {
          if (forcedSet.has(x)) continue;
          if (costOf(x) <= costOf(sid)) continue;
          if (swapOut === null || costOf(x) > costOf(swapOut)) swapOut = x;
        }
        if (swapOut === null) continue;
        const trial = reduced.map((x) => (x === swapOut ? sid : x));
        if (hasFeasibleFullCombo(trial)) {
          reduced = trial;
          break;
        }
      }
    }
  }

  hooks?.onPool?.({ ids: [...reduced], cap: poolCap, forced: [...forced], bonusQuota });

  report("正在搜索组合...");
  const freeSlotsCount = bp.free_bond_positions.length;  const freeBondZeroCost = bp.player_craft_slots
    .filter((cs) => cs.fixed_craft_id === null)
    .map((cs) => cs.index === 1);
  const craftCombosWithCost = generateCraftCombinationsWithCost(
    ctx,
    craftPool,
    freeSlotsCount,
    defaultCraftComboLimit(req),
    freeBondZeroCost,
    req.generic_craft_limits,
  );
  // ---------- 名单成员自动算冠位（2026-11-01）----------
  // 自由位由程序挑人，挑中的若是名单成员，那个位置要多一个**第二礼装槽（Cost 记 0）**。
  // 槽数因此变成"每队不同" ⇒ 按档预生成组合表（最多 自由位数+1 张），每队查自己那一档；
  // 蓝图也按"多出来的冠位位在哪"派生（位置组合 ≤ 2^自由位数，典型个位数）。
  // 名单为空（默认）⇒ 只会有 z=0 一张表、蓝图永不派生 ⇒ 与旧行为逐字节相同。
  const autoCrown = bp.crown_servant_ids.size > 0;
  /** 这一位放在这个位置算不算冠位（静态冠位位 + 名单成员自动冠位）；同分补替也按这条口径校验 */
  const crownAt = (position: string, servantId: number): boolean =>
    bp.crown_positions.has(position) || (autoCrown && bp.crown_servant_ids.has(Number(servantId)));
  const combosByZ = new Map<number, [number, number[]][]>();
  combosByZ.set(0, craftCombosWithCost);
  const bpCrownCache = new Map<string, Blueprint>();
  const bpForCrowns = (extra: Set<string>): Blueprint => {
    if (!autoCrown || extra.size === 0) return bp;
    const key = [...extra].sort().join(",");
    let made = bpCrownCache.get(key);
    if (made === undefined) {
      made = blueprintWithCrowns(bp, extra);
      bpCrownCache.set(key, made);
    }
    return made;
  };
  /** 自由位里挑中的名单成员所在的位置（= 这一队多出来的冠位位） */
  const extraCrownsOf = (mapping: Map<string, number>): Set<string> => {
    const out = new Set<string>();
    if (!autoCrown) return out;
    for (const [pos, sid] of mapping) {
      if (bp.crown_positions.has(pos)) continue;
      if (bp.crown_servant_ids.has(Number(sid))) out.add(pos);
    }
    return out;
  };
  const zeroMaskOf = (b: Blueprint): boolean[] =>
    b.player_craft_slots.filter((cs) => cs.fixed_craft_id === null).map((cs) => cs.index === 1);
  const combosForZ = (z: number): [number, number[]][] => {
    if (z <= 0) return craftCombosWithCost;
    const hit = combosByZ.get(z);
    if (hit !== undefined) return hit;
    const slots = freeSlotsCount + z;
    const mask = new Array(slots).fill(false);
    for (let i = 0; i < z; i += 1) mask[i] = true; // 只要"数量"对，顺序无关（cost 只数零费槽个数）
    const table = generateCraftCombinationsWithCost(
      ctx,
      craftPool,
      slots,
      defaultCraftComboLimit(req),
      mask,
      req.generic_craft_limits,
    );
    combosByZ.set(z, table);
    return table;
  };

  const supportServantId = bp.support_servant_id;
  // 不借助战时（support_position === null）整条助战支路都空着：不挑助战从者、不套助战礼装、
  // 不给「助战在前排 +4%」。下面所有 support* 都只看这一位 flag。
  const hasSupport = supportServantId !== null && bp.support_position !== null;
  const supportCraftOpts = hasSupport ? supportCraftOptions(ctx, req) : [];
  const supportAutoCraftOpts = hasSupport ? autoSupportCraftOptions(ctx, req) : [];
  const supportCrown = hasSupport && bp.crown_positions.has(bp.support_position as string);
  const supportTopOptions =
    !hasSupport ? [] : bp.support_craft_id !== null ? [bp.support_craft_id] : [...supportCraftOpts];
  const supportSecondOptions =
    !hasSupport
      ? []
      : bp.support_second_craft_id !== null
        ? [bp.support_second_craft_id]
        : supportCrown
          ? [...supportAutoCraftOpts]
          : [];

  const bestBySet = new Map<string, Entry>();
  // 崩了以后外层要能拿它捞部分结果（超长搜索撞内存/引擎上限时，别把整趟结果丢掉）
  if (sink) sink.bestBySet = bestBySet;
  bestSize = () => bestBySet.size;
  const enumTraitCids = new Set<number>();
  const dpCache = new Map<string, [RelaxedPlayer[], Map<number, number>, DpCombos]>();
  const domCache = new Map<string, [Map<number, Set<number>>, Map<number, number>]>();
  const scoreSorted: number[] = [];
  const seen = new Set<string>();
  const noPrune = [false];
  const timeoutSeconds = req.timeout_ms / 1000.0;

  const scoreAdd = (v: number): void => insort(scoreSorted, v);
  const scoreRemove = (v: number): void => removeOne(scoreSorted, v);

  const scoreFromMetrics = (
    metrics: TeamMetrics,
    team: TeamConfig,
    multipliers: number[],
  ): [number, [number, number]] => {
    const flatBonuses = metrics.flatBonuses ?? new Array(multipliers.length).fill(0);
    const totalFlat = metrics.totalFlatBonus ?? 0;
    const totalMult = metrics.totalMultiplier;
    const baseBond = Number(team.base_bond || 0);
    const usePoints = usesPointsScoring(req);
    const pointsValue = totalMult * baseBond + totalFlat;
    const primary = usePoints ? pointsValue : totalMult;
    const secondary = usePoints ? totalMult : pointsValue;
    let score: number;
    if (req.strategy === STRATEGY_TARGET_MAX) {
      const targetId = req.target_servant_id;
      const targetIdx = team.players.findIndex((p) => p.servant_id === targetId);
      let targetValue: number;
      if (targetIdx < 0) targetValue = 0;
      else if (usePoints) targetValue = multipliers[targetIdx] * baseBond + flatBonuses[targetIdx];
      else targetValue = multipliers[targetIdx];
      score = targetValue * 10000 + primary;
    } else if (req.strategy === STRATEGY_BALANCED) {
      const vals = usePoints
        ? multipliers.map((m, i) => m * baseBond + flatBonuses[i])
        : [...multipliers];
      const avg = vals.length ? pySum(vals) / vals.length : 0;
      const variance = vals.length
        ? pySum(vals.map((v) => (v - avg) * (v - avg))) / vals.length
        : 0;
      score = primary * 0.85 - variance * 2.0;
    } else {
      score = primary;
    }
    return [score, [pyRound(score, 9), pyRound(secondary, 9)]];
  };

  const clonePlayer = (p: PlacedMember): PlacedMember =>
    new PlacedMember({
      position: p.position,
      servant_id: p.servant_id,
      stage: p.stage,
      personal_bonus: p.personal_bonus,
      aura_bonus: p.aura_bonus,
      max_bond: p.max_bond,
      bond_switch1: p.bond_switch1,
      bond_switch2: p.bond_switch2,
      craft_id: p.craft_id,
      second_craft_id: p.second_craft_id,
      is_crown: p.is_crown,
      fixed: p.fixed,
      stage_locked: p.stage_locked,
    });

  const cloneTeam = (team: TeamConfig, players: PlacedMember[]): TeamConfig =>
    new TeamConfig({
      players,
      support_position: team.support_position,
      support_servant_id: team.support_servant_id,
      support_craft_id: team.support_craft_id,
      support_second_craft_id: team.support_second_craft_id,
      crown_positions: team.crown_positions,
      base_bond: team.base_bond,
      activity_bonus: team.activity_bonus,
      main_story_bond_bonus: team.main_story_bond_bonus,
    });

  /**
   * 名单成员自动算冠位时：把"自由位上的礼装"按**这支队伍自己的槽位结构**重新摆一遍。
   * 换位会让冠位位跟着人移动（名单成员在哪，第二个 0 Cost 槽就在哪），
   * 所以礼装的多重集不变、但槽→位置的映射要按新结构重排（与 makeTeamConfig 同一口径：
   * 先摆第二礼装位、再按位置顺序，礼装按 Cost 从大到小）。
   */
  const reassignFreeCraftsForCrowns = (team: TeamConfig): TeamConfig => {
    const extra = new Set<string>();
    for (const p of team.players) {
      if (bp.crown_positions.has(p.position)) continue;
      if (bp.crown_servant_ids.has(Number(p.servant_id))) extra.add(p.position);
    }
    const bpT = extra.size ? bpForCrowns(extra) : bp;
    const freeSlots = bpT.player_craft_slots.filter((cs) => cs.fixed_craft_id === null);
    const ordered = [...freeSlots].sort(
      (a, b) =>
        (a.index === 1 ? 0 : 1) - (b.index === 1 ? 0 : 1) ||
        POSITIONS.indexOf(a.position as any) - POSITIONS.indexOf(b.position as any),
    );
    const freePos = new Set(bp.free_servant_positions);
    const crafts: number[] = [];
    for (const p of team.players) {
      if (!freePos.has(p.position)) continue;
      if (p.craft_id !== null && p.craft_id !== undefined) crafts.push(p.craft_id);
      if (p.second_craft_id !== null && p.second_craft_id !== undefined) crafts.push(p.second_craft_id);
    }
    const sorted = crafts.sort((a, b) => (ctx.crafts.get(b)?.cost ?? 0) - (ctx.crafts.get(a)?.cost ?? 0));
    const players = team.players.map((p) => clonePlayer(p));
    for (const p of players) {
      if (!freePos.has(p.position)) continue;
      p.craft_id = null;
      p.second_craft_id = null;
      p.is_crown = bp.crown_positions.has(p.position) || bp.crown_servant_ids.has(Number(p.servant_id));
    }
    const byPos = new Map<string, PlacedMember>();
    for (const p of players) byPos.set(p.position, p);
    const n = Math.min(ordered.length, sorted.length);
    for (let i = 0; i < n; i += 1) {
      const cs = ordered[i];
      const player = byPos.get(cs.position);
      if (!player) continue;
      if (cs.index === 0) player.craft_id = sorted[i];
      else player.second_craft_id = sorted[i];
    }
    return new TeamConfig({
      players,
      support_position: team.support_position,
      support_servant_id: team.support_servant_id,
      support_craft_id: team.support_craft_id,
      support_second_craft_id: team.support_second_craft_id,
      crown_positions: bpT.crown_positions,
      base_bond: team.base_bond,
      activity_bonus: team.activity_bonus,
      main_story_bond_bonus: team.main_story_bond_bonus,
    });
  };

  /** 自由位从者做小规模全排列优化 */
  const optimizeFreePositions = (team: TeamConfig): TeamConfig => {
    const freePositions = [...bp.free_servant_positions].sort(
      (a, b) => POSITIONS.indexOf(a as any) - POSITIONS.indexOf(b as any),
    );
    if (freePositions.length <= 1) return team;
    const byPos = new Map<string, PlacedMember>();
    for (const p of team.players) byPos.set(p.position, p);
    const currentSids: number[] = [];
    for (const pos of freePositions) {
      const p = byPos.get(pos);
      if (!p) return team;
      currentSids.push(p.servant_id);
    }
    if (new Set(currentSids).size !== currentSids.length) return team;
    const freeSet = new Set(freePositions);
    const fixedPlayers = team.players.filter((p) => !freeSet.has(p.position));

    const buildCandidate = (perm: number[]): TeamConfig => {
      const players: PlacedMember[] = [];
      for (const p of fixedPlayers) players.push(clonePlayer(p));
      for (let i = 0; i < freePositions.length; i++) {
        const pos = freePositions[i];
        const sid = perm[i];
        const slot = byPos.get(pos)!;
        const bs = box.get(sid);
        players.push(
          new PlacedMember({
            position: pos,
            servant_id: sid,
            stage: bs ? bs.stage : "fourth",
            personal_bonus: bs ? bs.personal_bonus : 0,
            aura_bonus: bs ? bs.aura_bonus : 0,
            max_bond: bs ? bs.max_bond : false,
            bond_switch1: bs ? bs.bond_switch1 : false,
            bond_switch2: bs ? bs.bond_switch2 : false,
            craft_id: slot.craft_id,
            second_craft_id: slot.second_craft_id,
            is_crown: bp.crown_positions.has(pos) || (autoCrown && bp.crown_servant_ids.has(Number(sid))),
            fixed: false,
            stage_locked: false,
          }),
        );
      }
      const made = cloneTeam(team, players);
      // 换位后冠位跟着人走 ⇒ 礼装要按新槽位结构重摆（默认关时原样返回）
      return autoCrown ? reassignFreeCraftsForCrowns(made) : made;
    };

    let bestTeam = team;
    const initialMetrics = calculateTeamMetrics(ctx, team);
    let bestScore = scoreFromMetrics(initialMetrics, team, initialMetrics.multipliers)[0];
    for (const perm of pyPermutationSetOrder(currentSids)) {
      let candidate = buildCandidate(perm);
      candidate = optimizeTeamStages(ctx, candidate);
      // 换位后自动冠位名额可能变少（名单成员坐到固定冠位位），原本 0 Cost 的第二礼装会被挤到主槽
      // ⇒ teamCost 会变大；只比较分数会把超 Cost 的站位选进来。
      if (teamCost(ctx, candidate) > req.cost_limit) continue;
      const metrics = calculateTeamMetrics(ctx, candidate);
      const [score] = scoreFromMetrics(metrics, candidate, metrics.multipliers);
      if (score > bestScore + 1e-9) {
        bestScore = score;
        bestTeam = candidate;
      }
    }
    return bestTeam;
  };

  /** 礼装组合的后置 1-换局部搜索 */
  const craftLocalSearch = (team: TeamConfig): TeamConfig => {
    if (craftPool.length === 0 || team.players.length === 0) return team;
    // 冠位跟着人走：先按**这支队伍自己的**冠位位派生蓝图（默认关时就是 bp 本身）
    let bpT = bp;
    if (autoCrown) {
      const extra = new Set<string>();
      for (const p of team.players) {
        if (bp.crown_positions.has(p.position)) continue;
        if (bp.crown_servant_ids.has(Number(p.servant_id))) extra.add(p.position);
      }
      if (extra.size) bpT = bpForCrowns(extra);
    }
    const freeSlots = bpT.player_craft_slots.filter((cs) => cs.fixed_craft_id === null);
    if (freeSlots.length === 0) return team;

    const buildWith = (base: TeamConfig, position: string, index: number, cid: number): TeamConfig => {
      const players: PlacedMember[] = [];
      for (const p of base.players) {
        if (p.position === position) {
          const c = clonePlayer(p);
          if (index === 0) c.craft_id = cid;
          else c.second_craft_id = cid;
          players.push(c);
        } else {
          players.push(clonePlayer(p));
        }
      }
      return cloneTeam(base, players);
    };

    let bestTeam = team;
    const metrics0 = calculateTeamMetrics(ctx, bestTeam);
    let bestScore = scoreFromMetrics(metrics0, bestTeam, metrics0.multipliers)[0];
    for (let round = 0; round < 2; round++) {
      let improved = false;
      for (const cs of freeSlots) {
        const player = bestTeam.players.find((p) => p.position === cs.position);
        if (!player) continue;
        const current = cs.index === 1 ? player.second_craft_id : player.craft_id;
        const used = new Map<number, number>();
        for (const p of bestTeam.players) {
          for (const cid of [p.craft_id, p.second_craft_id]) {
            if (cid !== null && cid !== undefined) used.set(cid, (used.get(cid) ?? 0) + 1);
          }
        }
        const baseCost = teamCost(ctx, bestTeam);
        const oldCost = current !== null && ctx.crafts.has(current) ? ctx.crafts.get(current)!.cost : 0;
        for (const cid of craftPool) {
          if (cid === current) continue;
          const craft = ctx.crafts.get(cid);
          if (!craft || !craft.is_bond_ce) continue;
          if ((used.get(cid) ?? 0) > 0 && !repeatableIds.has(cid)) continue;
          if (cs.index === 0) {
            const newCost = baseCost - oldCost + craft.cost;
            if (newCost > req.cost_limit && newCost > baseCost) continue;
          }
          // 候选必须从当前最优队改一格：`used` 就是按它统计的。若仍从最初传入的 team 复制，
          // 前面接受过的换装会把某张不可重复礼装拿走，used 归零后这里又能把它换到另一格，
          // 而复制源里那张还在 ⇒ 同一张礼装在同队出现两次。
          const candidate = optimizeTeamStages(ctx, buildWith(bestTeam, cs.position, cs.index, cid));
          const m = calculateTeamMetrics(ctx, candidate);
          const [score] = scoreFromMetrics(m, candidate, m.multipliers);
          if (score > bestScore + 1e-9) {
            bestScore = score;
            bestTeam = candidate;
            improved = true;
          }
        }
      }
      if (!improved) break;
    }
    return bestTeam;
  };

  interface EvalOpts {
    craftCombos?: [number, number[]][] | null;
    useDp?: boolean;
    pairOptimize?: boolean;
    ubOnly?: boolean;
    ubOut?: Map<string, number> | null;
    traitOut?: Set<number> | null;
  }

  const evaluateExtras = (extras: number[], opts: EvalOpts = {}): Entry | undefined => {
    const {
      useDp = false,
      pairOptimize = false,
      ubOnly = false,
      ubOut = null,
      traitOut = null,
    } = opts;
    const originalCraftCombos = opts.craftCombos ?? null;
    let craftCombos: [number, number[]][] | null = originalCraftCombos;
    const usedPlayers = new Set<number>([...bp.fixed_servant_ids, ...extras]);
    if (
      req.strategy === STRATEGY_TARGET_MAX &&
      req.target_servant_id !== null &&
      !usedPlayers.has(req.target_servant_id)
    ) {
      return undefined;
    }
    const servantSetIds = [...usedPlayers].sort((a, b) => a - b);
    const servantSetKey = servantSetIds.join(",");

    // bp.support_servant_id 已由 prepareBlueprint 解析（指定 / 未指定时自动 / 取消助战 = null）
    const supportId = supportServantId;

    const mapping = greedyMapping(ctx, box, extras, bp.free_servant_positions);
    // 这一队自由位里挑中的名单成员 ⇒ 那几位多一个 0 Cost 礼装槽（默认关 ⇒ extraCrowns 恒空、bpT === bp）
    const extraCrowns = extraCrownsOf(mapping);
    const bpT = extraCrowns.size ? bpForCrowns(extraCrowns) : bp;
    const teamFreeSlots = bpT.free_bond_positions.length;
    const teamZeroCost = bpT === bp ? freeBondZeroCost : zeroMaskOf(bpT);
    if (originalCraftCombos === null) craftCombos = combosForZ(extraCrowns.size);

    let servantCost = 0;
    for (const sid of usedPlayers) {
      const s = ctx.servants.get(sid);
      if (s) servantCost += s.cost;
    }
    const ceBudget = req.cost_limit - servantCost - fixedCraftCost;
    if (ceBudget < 0) {
      return undefined;
    }

    const usedList = [...usedPlayers];
    // 不借助战时给一个"空助战礼装"的占位，让下面那层循环照常跑一次（队伍里没有助战位）
    const teamSupportOptions: (number | null)[] = !hasSupport
      ? [null]
      : bp.support_craft_id !== null
        ? [...supportTopOptions]
        : filterSupportOptionsForTeam(ctx, supportTopOptions, usedList);
    const teamSupportSecondOptions: (number | null)[] = !hasSupport
      ? []
      : bp.support_second_craft_id !== null
        ? [...supportSecondOptions]
        : supportSecondOptions.length
          ? filterSupportOptionsForTeam(ctx, supportSecondOptions, usedList)
          : [];

    let dpPlayers: RelaxedPlayer[] | null = null;
    let craftScores: Map<number, number> = new Map();
    let dpCombos: DpCombos = [];
    if (useDp || globalBestScore !== null) {
      const prepared = prepareDpCraftCombosForTeam(
        ctx,
        req,
        bp,
        box,
        mapping,
        craftPool,
        ceBudget,
        teamZeroCost,
        12,
        dpCache,
      );
      dpPlayers = prepared[0];
      craftScores = prepared[1];
      dpCombos = prepared[2];
      if (dpPlayers.length > 0) {
        const exact = exactBestCraftScore(
          ctx,
          craftPool,
          teamFreeSlots,
          ceBudget,
          repeatableIds,
          teamZeroCost,
          craftScores,
        );
        const ubFn = hooks?.upperBound ?? relaxedScoreUpperBound;
        const ub = ubFn(
          ctx,
          req,
          dpPlayers,
          craftScores,
          dpCombos,
          supportTopOptions,
          supportSecondOptions,
          craftPool,
          teamFreeSlots,
          ceBudget,
          teamZeroCost,
          bp.fixed_bond_craft_ids,
          exact,
        );
        if (ubOut !== null) ubOut.set(servantSetKey, ub);
        if (hooks?.onBound) {
          // 同一次调用的便宜界（T1）：只把礼装项换掉（两条松弛取小），其余口径一模一样
          const cheap = ubFn(
            ctx,
            req,
            dpPlayers,
            craftScores,
            dpCombos,
            supportTopOptions,
            supportSecondOptions,
            craftPool,
            teamFreeSlots,
            ceBudget,
            teamZeroCost,
            bp.fixed_bond_craft_ids,
            exact,
            true,
          );
          hooks.onBound({
            ub,
            cheap,
            craftScores,
            freeSlots: teamFreeSlots,
            costBudget: ceBudget,
            zeroCostSlots: teamZeroCost,
          });
        }
        if (traitOut !== null && dpCombos.length > 0) {
          for (const [, combo0] of dpCombos) {
            for (const cid0 of combo0) {
              const cr0 = ctx.crafts.get(cid0);
              if (cr0 && cr0.bonus_type === "trait") traitOut.add(cid0);
            }
          }
        }
        if (ubOnly) {
          return undefined;
        }
        if (bestBySet.size >= req.top_n && !noPrune[0]) {
          const cutoff = scoreSorted[scoreSorted.length - req.top_n];
          if (servantSetIds.includes(605100)) {
          }
          if (ub < cutoff - 1e-9) {
            return undefined;
          }
        }
      }
      if (useDp) {
        if (originalCraftCombos === null) {
          craftCombos = dpCombos;
        } else {
          const seenCombos = new Set(dpCombos.map(([, c]) => c.join(",")));
          const merged: [number, number[]][] = [...dpCombos];
          for (const [cost, combo] of originalCraftCombos) {
            if (!seenCombos.has(combo.join(","))) merged.push([cost, combo]);
          }
          craftCombos = merged;
        }
      }
    }
    if (craftCombos === null) craftCombos = [[0, []]];

    let bestHere: Entry | undefined = bestBySet.get(servantSetKey);
    for (const [craftCost, craftChoice] of craftCombos) {
      if (craftCost > ceBudget) {
        continue;
      }
      let template = makeTeamConfig(
        ctx,
        req,
        bpT,
        extras,
        mapping as Map<string, number>,
        craftChoice,
        supportId,
        null,
        null,
      );
      if (template === null) {
        continue;
      }
      if (pairOptimize) {
        const byPos = new Map<string, PlacedMember>();
        for (const p of template.players) byPos.set(p.position, p);
        mergeCraftAssignment(ctx, bpT, byPos, craftChoice, 2);
      }
      template = fillRemainingCraftSlots(ctx, req, bpT, template, craftPool);
      const playerTpl = template.players.map((p) => ({
        position: p.position,
        servant_id: p.servant_id,
        stage: p.stage,
        personal_bonus: p.personal_bonus,
        max_bond: p.max_bond,
        bond_switch1: p.bond_switch1,
        bond_switch2: p.bond_switch2,
        aura_bonus: p.aura_bonus,
        craft_id: p.craft_id,
        second_craft_id: p.second_craft_id,
        is_crown: p.is_crown,
        fixed: p.fixed,
        stage_locked: p.stage_locked,
      }));
      for (const supportCraftId of teamSupportOptions) {
        const secondIds = teamSupportSecondOptions.length ? teamSupportSecondOptions : [null];
        for (const supportSecondCraftId of secondIds) {
          if (
            supportSecondCraftId !== null &&
            supportCraftId !== null &&
            supportSecondCraftId === supportCraftId &&
            !repeatableIds.has(supportSecondCraftId) &&
            supportSecondCraftId > 0
          ) {
            continue;
          }
          let team = new TeamConfig({
            players: playerTpl.map((t) => new PlacedMember(t as any)),
            support_position: template.support_position,
            support_servant_id: template.support_servant_id,
            support_craft_id: supportCraftId,
            support_second_craft_id: supportSecondCraftId,
            crown_positions: template.crown_positions,
            base_bond: template.base_bond,
            activity_bonus: template.activity_bonus,
            main_story_bond_bonus: template.main_story_bond_bonus,
          });
          team = optimizeTeamStages(ctx, team);
          // 通用礼装的自动布置上限（含助战午茶时通用5% -1）——超了直接跳过这支队
          if (genericCraftLimitViolated(req, team)) {
            continue;
          }

          const sortedPlayers = [...team.players].sort((a, b) =>
            a.position < b.position ? -1 : a.position > b.position ? 1 : 0,
          );
          // 去重键：固定顺序的短字符串（实测比 JSON.stringify 每次省约 0.7µs，见 .temp bench-team-key.cjs）
          let key = "";
          for (const p of sortedPlayers) {
            key += `${p.position},${p.servant_id},${p.craft_id},${p.second_craft_id};`;
          }
          key += `|${team.support_position},${team.support_servant_id},${team.support_craft_id},${team.support_second_craft_id}`;
          // 去重窗口有上限（见 SEEN_TEAM_CAP）：到顶只丢最早的，不再无限涨、也不会撞 V8 的 Set 上限
          if (!rememberTeamKey(seen, key)) {
            continue;
          }

          const metrics = calculateTeamMetrics(ctx, team);
          evaluatedTotal += 1;
          // 诊断 / 测试用钩子（生产不传，开销是一次可选链判断）
          if (hooks?.afterEvaluate) hooks.afterEvaluate({ total: evaluatedTotal });
          const [score, rankKey] = scoreFromMetrics(metrics, team, metrics.multipliers);

          const old = bestBySet.get(servantSetKey);
          if (old === undefined || rankKeyGreater(rankKey, old.rank_key)) {
            if (old !== undefined) scoreRemove(old.score);
            scoreAdd(score);
            const entry: Entry = {
              score,
              rank_key: rankKey,
              team,
              servant_set: servantSetIds,
            };
            bestBySet.set(servantSetKey, entry);
            bestHere = entry;
            if (globalBestScore === null || score > globalBestScore) globalBestScore = score;
          }
        }
      }
    }
    return bestHere;
  };

  const runWithCraftCombos = async (
    candidateIds: number[],
    deadline: number,
    craftCombos: [number, number[]][] | null,
    servantLimit: number | null = null,
    useDp = false,
    maxProcessed: number | null = null,
  ): Promise<void> => {
    let processed = 0;
    const domKey = candidateIds.join(",");
    let prep = domCache.get(domKey);
    if (prep === undefined) {
      const dom = dominanceMap(ctx, box, candidateIds, traitIds);
      prep = dom.size ? [dom, canonicalMap(candidateIds, dom)] : [new Map(), new Map()];
      domCache.set(domKey, prep);
    }
    const [dom, canon] = prep;

    const combosIter: number[][] =
      servantLimit !== null
        ? sampleServantCombinations(
            candidateIds,
            chooseCount,
            servantLimit,
            ctx,
            traitIds,
            Math.max(1, bp.free_bond_positions.length || bp.player_craft_slots.length),
            candidateIds.length > chooseCount * 3,
            dom,
            canon,
          )
        : generateServantCombinations(candidateIds, chooseCount);

    const pending: [number, number[]][] = [];
    for (const extrasTuple of combosIter) {
      if (maxProcessed !== null && processed >= maxProcessed) break;
      if (overBudget()) break;
      await pump();
      if (expired(deadline)) {
        truncated = true;
        report("达到时间预算，提前结束当前轮搜索");
        break;
      }
      const usedPlayers = new Set<number>([...bp.fixed_servant_ids, ...extrasTuple]);
      const servantSetIds = [...usedPlayers].sort((a, b) => a - b);
      const servantKey = servantSetIds.join(",");
      if (bestBySet.has(servantKey)) {
        processed += 1;
        processedTotal += 1;
        continue;
      }
      const ubBox = new Map<string, number>();
      evaluateExtras(extrasTuple, {
        craftCombos,
        useDp,
        ubOnly: true,
        ubOut: ubBox,
        traitOut: enumTraitCids,
      });
      const ub = ubBox.has(servantKey) ? ubBox.get(servantKey)! : Infinity;
      pending.push([ub, extrasTuple]);
      processed += 1;
      processedTotal += 1;
      if (processed % 10 === 0 || processed === 1) {
        checkCancel();
        if (progress && (processed % 100 === 0 || processed === 1)) {
          const elapsed = nowSec() - start;
          report(
            `已评估 ${evaluatedTotal.toLocaleString("en-US")} 个队伍配置` +
              `（时间预算 ${Math.trunc(timeoutSeconds)}s，当前 ${elapsed.toFixed(1)}s）`,
          );
        }
      }
    }

    pending.sort((a, b) => b[0] - a[0]);
    for (const [ub, extrasTuple] of pending) {
      await pump();
      if (expired(deadline)) {
        truncated = true;
        break;
      }
      checkCancel();
      if (bestBySet.size >= req.top_n && !noPrune[0]) {
        const cutoff = scoreSorted[scoreSorted.length - req.top_n];
        if (ub < cutoff - 1e-9) break;
      }
      evaluateExtras(extrasTuple, { craftCombos, useDp });
    }
  };

  // 复现模式：固定工作量
  let phaseLimits: Record<string, any> | null = req.verify_phase_limits ?? null;
  if (!(phaseLimits && typeof phaseLimits === "object" && "firstProcessed" in phaseLimits)) {
    phaseLimits = null;
  }

  const fullCombos: [number, number[]][] = [...craftCombosWithCost];
  // 内存安全阀：网页宿主（安卓 WebView Worker）的堆抬不上去，极端形状会把 worker 打崩。
  // 超上限就裁剪本轮枚举量，并在结果里标 `workCapped`、进度里说清楚——宁可少搜一点也不要崩。
  const rawSweepLimit = defaultSweepLimit(req);
  const platformCap = getPlatform().maxWorkPerRound;
  const workCap = Number.isFinite(platformCap) && Number(platformCap) > 0 ? Number(platformCap) : Infinity;
  const servantSweepLimit = Math.min(rawSweepLimit, workCap);
  const workCapped = servantSweepLimit < rawSweepLimit;
  if (workCapped) {
    report(
      `本次搜索规模按设备内存上限裁剪（每轮最多 ${servantSweepLimit.toLocaleString("en-US")} 个阵容；` +
        `可把「结果条数」或超级档位调小以恢复完整搜索）`,
    );
  }

  // 第二道阀：**整次请求**的总工作量上限。
  // 只裁"每轮"挡不住超级档位（它把轮数一起放大）——每轮都合规、总量照样堆到几 GB。
  const plat = getPlatform();
  const totalCapRaw = plat.maxTotalWorkPerRequest;
  const totalWorkCap =
    Number.isFinite(totalCapRaw) && Number(totalCapRaw) > 0 ? Number(totalCapRaw) : Infinity;
  // 第三道阀（只有桌面能读 RSS）：超了就优雅收尾，把已算的结果交出去，而不是等 V8 崩、白等一场。
  const rssCapRaw = plat.maxRssMb;
  const rssCapBytes =
    Number.isFinite(rssCapRaw) && Number(rssCapRaw) > 0 ? Number(rssCapRaw) * 1048576 : Infinity;
  let budgetCapped = false;
  let rssCapped = false;
  let memCheckAt = 0;
  const overBudget = (): boolean => {
    if (budgetCapped) return true;
    // 一条队伍都还没产出时不许裁：第一趟只算上界（ubOnly），这时候停下等于交了张白卷。
    if (bestBySet.size === 0) return false;
    if (processedTotal >= totalWorkCap) {
      budgetCapped = true;
      stopFlag[0] = true;
      report(
        `已达本次搜索的总工作量上限（${totalWorkCap.toLocaleString("en-US")} 个阵容），用现有结果收尾；` +
          `要更完整的搜索请把「结果条数」或超级档位调小`,
      );
      return true;
    }
    // RSS 每 4096 套查一次（getmemoryUsage 有系统调用成本）
    if (processedTotal >= memCheckAt && rssCapBytes !== Infinity && plat.memoryUsage) {
      memCheckAt = processedTotal + 4096;
      const m = plat.memoryUsage();
      if (m.rss >= rssCapBytes) {
        rssCapped = true;
        budgetCapped = true;
        stopFlag[0] = true;
        report(
          `内存占用已到本机安全上限（约 ${Math.round(m.rss / 1048576)}MB），用现有结果收尾；` +
            `要更完整的搜索请把「结果条数」或超级档位调小`,
        );
        return true;
      }
    }
    return false;
  };

  // 第一轮：静态分候选池，等距抽样建 Top 基线
  const firstDeadline = start + Math.min(timeoutSeconds, Math.max(5.0, timeoutSeconds * 0.5));
  const firstLimit = phaseLimits ? Math.trunc(phaseLimits.firstProcessed ?? 0) : servantSweepLimit;
  const beforeFirst = processedTotal;
  await runWithCraftCombos(reduced, firstDeadline, null, servantSweepLimit, true, firstLimit);
  firstProcessed = processedTotal - beforeFirst;

  // 第一轮补：「活动加成组」单独穷举一遍。
  // 为什么必须单独一遍：这族阵容的价值来自"5 个人都有加成"（每人 +0.2 ≈ 全队 +1.0 倍率），
  // 而单个加成从者放进大池会被"特性潜力/基础倍率"维度稀释掉 ⇒ 整族阵容进不了组合。
  // 组内人数很少（活动从者通常十几个），C(n,5) 远低于每轮上限，所以可以**全枚举**。
  const bonusGroup = ((): number[] => {
    const ids = playerCandidates.filter((sid) => bonusOf(sid) > 0);
    if (ids.length < chooseCount) return [];
    ids.sort((a, b) => bonusOf(b) - bonusOf(a) || heurOf(b) - heurOf(a) || a - b);
    // 组大小同样受"每轮上限"和"平台限流"双重约束（手机上不能因为这一趟把内存打爆）
    const groupCap = maxPoolSize(chooseCount, Math.min(comboLimit, servantSweepLimit));
    return ids.slice(0, Math.min(groupCap, ids.length));
  })();
  if (bonusGroup.length >= chooseCount && !expired(firstDeadline)) {
    const beforeBonus = processedTotal;
    await runWithCraftCombos(
      bonusGroup,
      firstDeadline,
      null,
      null,
      true,
      Math.min(comboLimit, servantSweepLimit),
    );
    bonusProcessed = processedTotal - beforeBonus;
  }

  // 第二轮：补人后再粗搜
  let secondPoolIds: number[] = [];
  const shouldRunSecond = phaseLimits
    ? Boolean(phaseLimits.secondRan)
    : bestBySet.size > 0 && !truncated;
  if (shouldRunSecond) {
    const usedTraitCraftIds = new Set<number>([
      ...collectUsedTraitCraftIds(ctx, bestBySet),
      ...enumTraitCids,
    ]);
    const expanded = expandReducedForTraitSynergy(
      ctx,
      req,
      bp,
      box,
      reduced,
      playerCandidates,
      traitIds,
      usedTraitCraftIds,
    );
    if (expanded.length > reduced.length) {
      const added = expanded.length - reduced.length;
      report(`第二轮补入 ${added} 名协同候选，继续搜索...`);
      const secondDeadline = start + Math.min(timeoutSeconds, Math.max(5.0, timeoutSeconds * 0.75));
      const secondLimit = phaseLimits ? Math.trunc(phaseLimits.secondProcessed ?? 0) : servantSweepLimit;
      const beforeSecond = processedTotal;
      await runWithCraftCombos(expanded, secondDeadline, null, servantSweepLimit, true, secondLimit);
      secondProcessed = processedTotal - beforeSecond;
      secondRan = true;
      secondPoolIds = [...expanded];
    }
  }

  // ① 礼装集合优先
  if ((req.search_order ?? "servant") === "craft" && craftPool.length > 0 && nowSec() < start + timeoutSeconds) {
    const table = traitBenefitTable(ctx);
    const posTrait = craftPool.filter((cid) => traitIds.includes(cid) && table.craftValue(cid) > 0);
    const l1Dropped = posTrait.filter((cid) =>
      playerCandidates.every((sid) => table.canTrigger(sid, cid)),
    );
    const traitPool = posTrait.filter((cid) => !l1Dropped.includes(cid));
    const slots = Math.min(bp.free_bond_positions.length || bp.player_craft_slots.length, 5);
    const needPlayers = bp.free_servant_positions.length;
    const craftFirstDeadline = start + timeoutSeconds * 0.85;
    const lineupBudget = defaultCraftSetLineupBudget(req);
    if (traitPool.length > 0 && needPlayers > 0) {
      const sets: [number, number[], number[]][] = [];
      let built = 0;
      let abortBuild = false;
      for (let n = 1; n <= slots; n++) {
        for (const combo of combinations(traitPool, n)) {
          built += 1;
          if (built % 200 === 0 && expired(craftFirstDeadline)) {
            abortBuild = true;
            break;
          }
          const members = playerCandidates.filter((sid) =>
            combo.some((cid) => table.canTrigger(sid, cid)),
          );
          if (members.length < needPlayers) continue;
          const hitCount = new Map<number, number>();
          for (const s of members) {
            let c = 0;
            for (const cid of combo) if (table.canTrigger(s, cid)) c += 1;
            hitCount.set(s, c);
          }
          members.sort((a, b) => {
            const ha = hitCount.get(a)!;
            const hb = hitCount.get(b)!;
            if (ha !== hb) return hb - ha;
            const sa = servantHeuristic(ctx, box.get(a)!, traitIds);
            const sb = servantHeuristic(ctx, box.get(b)!, traitIds);
            if (sa !== sb) return sb - sa;
            return 0;
          });
          const valueParts: number[] = [];
          for (const cid of combo) {
            valueParts.push(table.craftValue(cid) * members.filter((s) => table.canTrigger(s, cid)).length);
          }
          sets.push([pySum(valueParts), combo, members]);
        }
        if (abortBuild) break;
      }
      sets.sort((a, b) => b[0] - a[0]);

      const domPc = dominanceMap(ctx, box, playerCandidates, traitIds);
      const canonPc = domPc.size ? canonicalMap(playerCandidates, domPc) : new Map<number, number>();
      const pcSeen = new Set<string>();
      let passLineups = 0;
      noPrune[0] = true;
      const tripTouched: number[][] = [];
      for (let si = 0; si < sets.length; si++) {
        const [, combo, members] = sets[si];
        await pump();
        checkCancel();
        if (passLineups >= lineupBudget) break;
        if (expired(craftFirstDeadline)) break;
        const pinCost = craftComboActualCost(ctx, combo, freeBondZeroCost);
        const pinned: [number, number[]][] = [[pinCost, combo]];
        const half = Math.trunc((members.length + 1) / 2);
        const scan: number[] = [];
        for (let i = 0; i < members.length; i++) {
          scan.push(members[Math.trunc(i / 2) + (i % 2 === 0 ? 0 : half)]);
        }
        const totalCombos = comb(scan.length, needPlayers);
        const quota = Math.min(
          totalCombos,
          Math.max(4, Math.trunc((lineupBudget - passLineups) / Math.max(1, sets.length - si))),
        );
        let tried = 0;
        let depth = needPlayers - 1;
        while (tried < quota && depth < scan.length) {
          for (const head of combinations(scan.slice(0, depth), needPlayers - 1)) {
            if (tried >= quota || passLineups >= lineupBudget) break;
            await pump();
            let lineup = [...head, scan[depth]].sort((a, b) => a - b);
            lineup = canonicalCombo(lineup, domPc, canonPc);
            const lineKey = lineup.join(",");
            if (pcSeen.has(lineKey)) continue;
            pcSeen.add(lineKey);
            const extrasTuple = sortedUniqueNums(lineup.filter((sid) => !bp.fixed_servant_ids.has(sid)));
            if (extrasTuple.length === 0) continue;
            passLineups += 1;
            tried += 1;
            evaluateExtras(extrasTuple, { craftCombos: pinned });
            tripTouched.push(extrasTuple);
          }
          depth += 1;
        }
      }
      noPrune[0] = false;

      // 特性礼装 ≤2 张的「小套」定向补搜（仅深入档）。
      // 2026-12-30 反馈复现：最优队只用到 2 张特性礼装（秩序且善 + 秩序女性），但按原
      // 「集合价值 × 命中人数」排序只排 637 套里的第 525，分到约 95 条名额；名额里的 scan
      // 又是前后半区交错，最优的 5 人（按套内命中数排第 2/11/12/13/14）根本没被枚举。
      // 这类集合只有 55 套：直接按「套内命中数 → servantHeuristic」取前 15 人，穷举 C(15,5)
      // 套阵容（沿用原 pinned 礼装评估 + 自动补槽）。实测关掉邻域换人也能找到 60882。
      if (String(req.neighborhood || "standard").toLowerCase() === "deep") {
        const SMALL_TRAIT_SET_SHORTLIST = 15;
        noPrune[0] = true;
        for (const [, combo, members] of sets) {
          if (combo.length > 2 || members.length < needPlayers) continue;
          const shortlist = members.slice(0, Math.min(SMALL_TRAIT_SET_SHORTLIST, members.length));
          const pinCost = craftComboActualCost(ctx, combo, freeBondZeroCost);
          const pinned: [number, number[]][] = [[pinCost, combo]];
          for (const cand of combinations(shortlist, needPlayers)) {
            await pump();
            checkCancel();
            if (expired(craftFirstDeadline)) {
              truncated = true;
              break;
            }
            let lineup = [...cand].sort((a, b) => a - b);
            lineup = canonicalCombo(lineup, domPc, canonPc);
            const lineKey = lineup.join(",");
            if (pcSeen.has(lineKey)) continue;
            pcSeen.add(lineKey);
            const extrasTuple = sortedUniqueNums(lineup.filter((sid) => !bp.fixed_servant_ids.has(sid)));
            if (extrasTuple.length === 0) continue;
            evaluateExtras(extrasTuple, { craftCombos: pinned });
            tripTouched.push(extrasTuple);
          }
        }
        noPrune[0] = false;
      }

      if (tripTouched.length > 0) {
        const recheckCount = defaultTripRecheckCount(req);
        const touchedScored: [[number, number], number[]][] = [];
        const seenExtras = new Set<string>();
        for (const ex of tripTouched) {
          const exKey = ex.join(",");
          if (seenExtras.has(exKey)) continue;
          seenExtras.add(exKey);
          const key = sortedKey([...ex, ...bp.fixed_servant_ids]);
          const ent = bestBySet.get(key);
          if (ent !== undefined) touchedScored.push([ent.rank_key, ex]);
        }
        touchedScored.sort((a, b) => (rankKeyGreater(a[0], b[0]) ? -1 : rankKeyGreater(b[0], a[0]) ? 1 : 0));
        const tripDeadline = start + timeoutSeconds * 0.95;
        for (const [, ex] of touchedScored.slice(0, recheckCount)) {
          if (expired(tripDeadline)) {
            truncated = true;
            break;
          }
          evaluateExtras(ex, { useDp: true });
        }
      }
    }
  }

  // 精算
  const refineCount = defaultRefineCount(req, bestBySet.size);
  const refineEntries = [...bestBySet.values()]
    .sort((a, b) =>
      rankKeyGreater(a.rank_key, b.rank_key) ? -1 : rankKeyGreater(b.rank_key, a.rank_key) ? 1 : 0,
    )
    .slice(0, refineCount);
  const refineDeadline = start + timeoutSeconds;
  const refinedEntries: Entry[] = [];
  for (const entry of refineEntries) {
    await pump();
    checkCancel();
    if (phaseLimits) {
      if (refineProcessed >= Math.trunc(phaseLimits.refineProcessed ?? 0)) break;
    }
    if (expired(refineDeadline)) {
      truncated = true;
      break;
    }
    refineProcessed += 1;
    refinedEntries.push(entry);
    const servantSet = entry.servant_set;
    if (!servantSet.length) continue;
    const extrasTuple = sortedUniqueNums(servantSet.filter((sid) => !bp.fixed_servant_ids.has(sid)));
    evaluateExtras(extrasTuple, { craftCombos: fullCombos, pairOptimize: true });
  }

  // 精算后自由位排列优化
  if (optimizeFreePositionsEnabled()) {
    for (const entry of refineEntries) {
      await pump();
      if (phaseLimits) {
        if (optimizeProcessed >= Math.trunc(phaseLimits.optimizeProcessed ?? 0)) break;
      }
      if (expired(refineDeadline)) {
        truncated = true;
        break;
      }
      optimizeProcessed += 1;
      const servantSet = entry.servant_set;
      if (!servantSet.length) continue;
      const key = servantSet.join(",");
      const current = bestBySet.get(key);
      if (!current) continue;
      const optimized = optimizeFreePositions(current.team);
      const metrics = calculateTeamMetrics(ctx, optimized);
      const [score, rankKey] = scoreFromMetrics(metrics, optimized, metrics.multipliers);
      if (rankKeyGreater(rankKey, current.rank_key)) {
        scoreRemove(current.score);
        scoreAdd(score);
        current.team = optimized;
        current.score = score;
        current.rank_key = rankKey;
        if (globalBestScore === null || score > globalBestScore) globalBestScore = score;
      }
    }
  }

  // 邻域换人
  const neighborhood = (String(req.neighborhood || "standard") || "standard").toLowerCase();
  const neighborhoodRounds = neighborhood === "off" ? 0 : neighborhood === "deep" ? 3 : 2;
  const nbRefineCount = defaultNeighborRefineCount(req);
  const nbPool: number[][] = [];
  if (neighborhoodRounds > 0 && bp.free_servant_positions.length > 0 && nowSec() < refineDeadline) {
    const poolSet = new Set(reduced);
    const outside = [...playerCandidates]
      .filter((sid) => !poolSet.has(sid))
      .sort((a, b) => {
        const ha = servantHeuristic(ctx, box.get(a)!, traitIds);
        const hb = servantHeuristic(ctx, box.get(b)!, traitIds);
        return hb - ha;
      })
      .slice(0, 30);
    const neighborIds: number[] = [];
    const pushUnique = (sid: number): void => {
      if (!neighborIds.includes(sid)) neighborIds.push(sid);
    };
    for (const sid of reduced) pushUnique(sid);
    for (const sid of outside) pushUnique(sid);

    const poolTruncated = reduced.length < playerCandidates.length;
    const usedTraitCids = poolTruncated ? collectUsedTraitCraftIds(ctx, bestBySet) : new Set<number>();
    let synergyIds: number[] = [];
    if (usedTraitCids.size > 0) {
      const table = traitBenefitTable(ctx);
      const known = new Set(neighborIds);
      const synergy: [number, number, number][] = [];
      for (const sid of playerCandidates) {
        if (known.has(sid)) continue;
        let hits = 0;
        for (const cid of usedTraitCids) if (table.canTrigger(sid, cid)) hits += 1;
        if (hits) synergy.push([hits, servantHeuristic(ctx, box.get(sid)!, traitIds), sid]);
      }
      synergy.sort((a, b) => {
        if (a[0] !== b[0]) return b[0] - a[0];
        if (a[1] !== b[1]) return b[1] - a[1];
        return b[2] - a[2];
      });
      synergyIds = synergy.slice(0, 60).map((x) => x[2]);
      for (const sid of synergyIds) neighborIds.push(sid);
    }

    const freeCount = bp.free_servant_positions.length;
    for (let round = 0; round < neighborhoodRounds; round++) {
      const seeds = [...bestBySet.values()]
        .sort((a, b) =>
          rankKeyGreater(a.rank_key, b.rank_key) ? -1 : rankKeyGreater(b.rank_key, a.rank_key) ? 1 : 0,
        )
        // 排除后，新出的同分簇可能占满前 20，把还能 1-换到更优解的种子挤出去；deep 档多保留一些。
        .slice(0, neighborhood === "deep" && req.excluded_servant_ids.size > 0 ? 30 : 20)
        .filter((e) => e.servant_set.length > 0);
      if (seeds.length === 0) break;

      // 协同换人（换人后重新配一次礼装再判定）
      if (synergyIds.length > 0) {
        let synBudget = 60;
        const synSeen = new Set<string>();
        for (const sid of synergyIds) {
          if (synBudget <= 0) break;
          for (const a of seeds.slice(0, 4)) {
            if (synBudget <= 0) break;
            const aIds = [...a.servant_set];
            const freePart = aIds.filter((x) => !bp.fixed_servant_ids.has(x));
            if (freePart.length !== freeCount || aIds.includes(sid)) continue;
            for (let i = 0; i < aIds.length; i++) {
              if (synBudget <= 0) break;
              const nxt = [...aIds];
              nxt[i] = sid;
              const key = sortedKey(nxt);
              if (synSeen.has(key)) continue;
              synSeen.add(key);
              checkCancel();
              if (expired(refineDeadline)) {
                truncated = true;
                synBudget = 0;
                break;
              }
              const extras = sortedUniqueNums(nxt.filter((x) => !bp.fixed_servant_ids.has(x)));
              if (extras.length === 0) continue;
              synBudget -= 1;
              evaluateExtras(extras, { useDp: true, pairOptimize: true });
            }
          }
        }
      }

      const swaps = new Map<string, number[]>();
      // ⚠️ 存**排好序**的版本：Python 的 swaps key 就是 tuple(sorted(nxt))，
      // 后面 _canonical_combo 直接吃它；顺序不同会规范化到不同代表。
      const addSwap = (nxt: number[]): void => {
        const k = sortedKey(nxt);
        if (!bestBySet.has(k)) swaps.set(k, [...nxt].sort((a, b) => a - b));
      };
      for (let i = 0; i < seeds.length; i++) {
        const a = seeds[i];
        const aIds = a.servant_set;
        if (aIds.filter((x) => !bp.fixed_servant_ids.has(x)).length !== freeCount) continue;
        for (const b of seeds.slice(i + 1)) {
          const bIds = b.servant_set;
          if (bIds.length !== freeCount) continue;
          const bSet = new Set(bIds);
          for (let posIdx = 0; posIdx < aIds.length; posIdx++) {
            if (bSet.has(aIds[posIdx])) continue;
            const nxt = [...aIds];
            nxt[posIdx] = bIds[posIdx];
            const key = sortedKey(nxt);
            if (!bestBySet.has(key)) addSwap(nxt);
          }
        }
      }
      // 单点替换
      for (const a of seeds) {
        const aIds = a.servant_set;
        if (aIds.filter((x) => !bp.fixed_servant_ids.has(x)).length !== freeCount) continue;
        for (let posIdx = 0; posIdx < aIds.length; posIdx++) {
          for (const sid of neighborIds) {
            if (aIds.includes(sid)) continue;
            const nxt = [...aIds];
            nxt[posIdx] = sid;
            const key = sortedKey(nxt);
            if (!bestBySet.has(key)) addSwap(nxt);
          }
        }
      }
      // 2-换
      if (round >= 1) {
        const topSeeds = seeds.slice(0, 2);
        const candSrc = neighborIds.slice(0, 8);
        for (const a of topSeeds) {
          const aIds = a.servant_set;
          if (aIds.filter((x) => !bp.fixed_servant_ids.has(x)).length !== freeCount) continue;
          for (let i = 0; i < aIds.length; i++) {
            for (let j = i + 1; j < aIds.length; j++) {
              for (const s1 of candSrc) {
                if (aIds.includes(s1)) continue;
                for (const s2 of candSrc) {
                  if (aIds.includes(s2) || s2 === s1) continue;
                  const nxt = [...aIds];
                  nxt[i] = s1;
                  nxt[j] = s2;
                  const key = sortedKey(nxt);
                  if (!bestBySet.has(key)) addSwap(nxt);
                }
              }
            }
          }
        }
      }
      // 3-换（仅 deep）
      if (
        neighborhood === "deep" &&
        round >= 2 &&
        seeds.length > 0 &&
        bp.free_servant_positions.length > 0 &&
        nowSec() < refineDeadline - 5.0
      ) {
        const a = seeds[0];
        const aIds = a.servant_set;
        if (aIds.filter((x) => !bp.fixed_servant_ids.has(x)).length === freeCount) {
          const tail = neighborIds.slice(4, 24).filter((s) => !aIds.includes(s));
          const candSrc = tail.slice(0, 6);
          const positions = aIds.map((_, idx) => idx);
          // break 结构与 Python 一致：两层 `if len(swaps) >= 400: break`
          // 分别收掉 s2 / s1 循环；(i,j,k) 外层**继续**跑。
          for (const i of positions) {
            for (const j of positions) {
              if (j <= i) continue;
              for (const k of positions) {
                if (k <= j) continue;
                for (const s1 of candSrc) {
                  for (const s2 of candSrc) {
                    if (s2 === s1) continue;
                    for (const s3 of candSrc) {
                      if (s3 === s1 || s3 === s2) continue;
                      const nxt = [...aIds];
                      nxt[i] = s1;
                      nxt[j] = s2;
                      nxt[k] = s3;
                      const key = sortedKey(nxt);
                      if (!bestBySet.has(key)) addSwap(nxt);
                    }
                    if (swaps.size >= 400) break;
                  }
                  if (swaps.size >= 400) break;
                }
              }
            }
          }
        }
      }
      if (swaps.size === 0) break;

      const nbDom = dominanceMap(ctx, box, neighborIds, traitIds);
      const nbCanon = nbDom.size ? canonicalMap(neighborIds, nbDom) : new Map<number, number>();
      const nbSeen = new Set<string>();
      for (const rawKey of [...swaps.values()]) {
        await pump();
        checkCancel();
        if (expired(refineDeadline)) {
          truncated = true;
          break;
        }
        const raw605 = rawKey.includes(605100);
        const key = canonicalCombo(rawKey, nbDom, nbCanon);
        const keyStr = sortedKey(key);
        if (raw605 || key.includes(605100)) {
        }
        if (bestBySet.has(keyStr) || nbSeen.has(keyStr)) continue;
        nbSeen.add(keyStr);
        const extrasTuple = sortedUniqueNums(key.filter((x) => !bp.fixed_servant_ids.has(x)));
        if (extrasTuple.length === 0) continue;
        evaluateExtras(extrasTuple, { useDp: true });
        nbPool.push(extrasTuple);
      }
    }
  }

  // 邻域候选的昂贵口径复核（放在所有搜索趟之后）
  if (nbPool.length > 0 && nbRefineCount > 0) {
    const nbScored: [[number, number], number[]][] = [];
    for (const nbExtras of nbPool) {
      const ent = bestBySet.get(sortedKey([...bp.fixed_servant_ids, ...nbExtras]));
      if (ent !== undefined) nbScored.push([ent.rank_key, nbExtras]);
    }
    nbScored.sort((a, b) => (rankKeyGreater(a[0], b[0]) ? -1 : rankKeyGreater(b[0], a[0]) ? 1 : 0));
    for (const [, nbExtras] of nbScored.slice(0, nbRefineCount)) {
      await pump();
      if (expired(refineDeadline)) {
        truncated = true;
        break;
      }
      evaluateExtras(nbExtras, { craftCombos: fullCombos, pairOptimize: true });
    }
  }

  // 礼装层后置 1-换局部搜索
  for (const entry of refinedEntries) {
    if (expired(refineDeadline)) {
      truncated = true;
      break;
    }
    const servantSet = entry.servant_set;
    if (!servantSet.length) continue;
    const key = servantSet.join(",");
    const current = bestBySet.get(key);
    if (!current) continue;
    let upgraded = craftLocalSearch(current.team);
    if (upgraded === current.team) continue;
    if (optimizeFreePositionsEnabled()) upgraded = optimizeFreePositions(upgraded);
    // 礼装 1-换可能把通用礼装换超上限 —— 超了这行不升级
    if (genericCraftLimitViolated(req, upgraded)) continue;
    const metrics = calculateTeamMetrics(ctx, upgraded);
    const [score, rankKey] = scoreFromMetrics(metrics, upgraded, metrics.multipliers);
    if (rankKeyGreater(rankKey, current.rank_key)) {
      scoreRemove(current.score);
      scoreAdd(score);
      current.team = upgraded;
      current.score = score;
      current.rank_key = rankKey;
      if (globalBestScore === null || score > globalBestScore) globalBestScore = score;
    }
  }

  report("排序输出...");
  let bestItems = [...bestBySet.values()]
    .sort((a, b) =>
      rankKeyGreater(a.rank_key, b.rank_key) ? -1 : rankKeyGreater(b.rank_key, a.rank_key) ? 1 : 0,
    )
    .slice(0, req.top_n);

  /** 按"与站位无关的那部分加成"排序，把强的排进前排自由位 */
  const rearrangeByBonus = (team: TeamConfig): TeamConfig => {
    const freePositions = [...bp.free_servant_positions].sort(
      (a, b) => POSITIONS.indexOf(a as any) - POSITIONS.indexOf(b as any),
    );
    if (freePositions.length <= 1) return team;
    const byPos = new Map<string, PlacedMember>();
    for (const p of team.players) byPos.set(p.position, p);
    for (const pos of freePositions) if (!byPos.has(pos)) return team;
    const metrics = calculateTeamMetrics(ctx, team);
    const mults = metrics.multipliers ?? [];
    if (mults.length !== team.players.length) return team;
    const supportInFront = team.support_position !== null && team.support_servant_id !== null && FRONT_POSITIONS.has(team.support_position);
    const freeSet = new Set(freePositions);
    const key = new Map<string, number>();
    for (let i = 0; i < team.players.length; i++) {
      const player = team.players[i];
      if (!freeSet.has(player.position)) continue;
      const front = frontlineBonus(player.position, supportInFront);
      key.set(player.position, 1.0 + front ? mults[i] / (1.0 + front) : 0);
    }
    if (key.size !== freePositions.length) return team;
    const ranked = [...freePositions].sort((a, b) => key.get(b)! - key.get(a)!);
    const target = [
      ...freePositions.filter((pos) => FRONT_POSITIONS.has(pos)),
      ...freePositions.filter((pos) => !FRONT_POSITIONS.has(pos)),
    ];
    const assigned = new Map<string, number>();
    for (let i = 0; i < freePositions.length; i++) assigned.set(target[i], byPos.get(ranked[i])!.servant_id);
    let same = true;
    for (const pos of freePositions) {
      if (assigned.get(pos) !== byPos.get(pos)!.servant_id) {
        same = false;
        break;
      }
    }
    if (same) return team;
    const players: PlacedMember[] = [];
    for (const player of team.players) {
      if (!assigned.has(player.position)) {
        players.push(player);
        continue;
      }
      const slot = byPos.get(player.position)!;
      const sid = assigned.get(player.position)!;
      const bs = box.get(sid);
      players.push(
        new PlacedMember({
          position: player.position,
          servant_id: sid,
          stage: bs ? bs.stage : player.stage,
          personal_bonus: bs ? bs.personal_bonus : player.personal_bonus,
          aura_bonus: bs ? bs.aura_bonus : player.aura_bonus,
          max_bond: bs ? bs.max_bond : player.max_bond,
          bond_switch1: bs ? bs.bond_switch1 : player.bond_switch1,
          bond_switch2: bs ? bs.bond_switch2 : player.bond_switch2,
          craft_id: slot.craft_id,
          second_craft_id: slot.second_craft_id,
          // 冠位跟着人走：名单成员换到哪个自由位，那个位置才是冠位位（默认关时等同 slot.is_crown）
          is_crown: bp.crown_positions.has(player.position) || (autoCrown && bp.crown_servant_ids.has(Number(sid))),
          fixed: false,
          stage_locked: false,
        }),
      );
    }
    let candidate = cloneTeam(team, players);
    // 换位后冠位位变了 ⇒ 礼装要按新槽位结构重摆一次（否则第二个礼装会落在非冠位位置上）
    if (autoCrown) candidate = reassignFreeCraftsForCrowns(candidate);
    const optimized = optimizeTeamStages(ctx, candidate);
    // 同 optimizeFreePositions：换位可能减少冠位第二槽，原先免费的礼装改按主槽计费
    if (teamCost(ctx, optimized) > req.cost_limit) return team;
    return optimized;
  };

  if (optimizeFreePositionsEnabled()) {
    let posfixFixed = 0;
    const posfixStart = nowSec();
    for (const entry of [...bestItems]) {
      await pump();
      const current = entry.team;
      const candidate = rearrangeByBonus(current);
      if (candidate === current) continue;
      const metrics = calculateTeamMetrics(ctx, candidate);
      const [score, rankKey] = scoreFromMetrics(metrics, candidate, metrics.multipliers);
      if (rankKeyGreater(rankKey, entry.rank_key)) {
        entry.team = candidate;
        entry.score = score;
        entry.rank_key = rankKey;
        posfixFixed += 1;
      }
    }
    if (posfixFixed) {
      bestItems.sort((a, b) =>
        rankKeyGreater(a.rank_key, b.rank_key) ? -1 : rankKeyGreater(b.rank_key, a.rank_key) ? 1 : 0,
      );
    }
    for (const entry of bestItems.slice(0, POSFIX_ENUM_ROWS)) {
      const current = entry.team;
      const optimized = optimizeFreePositions(current);
      if (optimized === current) continue;
      const metrics = calculateTeamMetrics(ctx, optimized);
      const [score, rankKey] = scoreFromMetrics(metrics, optimized, metrics.multipliers);
      if (rankKeyGreater(rankKey, entry.rank_key)) {
        entry.team = optimized;
        entry.score = score;
        entry.rank_key = rankKey;
        posfixFixed += 1;
      }
    }
    if (posfixFixed) {
      bestItems.sort((a, b) =>
        rankKeyGreater(a.rank_key, b.rank_key) ? -1 : rankKeyGreater(b.rank_key, a.rank_key) ? 1 : 0,
      );
    }
    report(`站位复核：${posfixFixed} 行改好了（${(nowSec() - posfixStart).toFixed(2)}s）`);
  }

  // 同分可替换阵容
  const altsCache = new Map<string, [number, number]>();
  const altsPool = sortedUniqueNums([...reduced, ...secondPoolIds]);
  // 同分替补的候选不受“本轮粗搜池”限制：只换人、不加新阵容，直接从全部合规 Box 候选里找，
  // 否则有些等价替换（例如低星从者）会因为没进 reduced/secondPool 而永远不出现。
  const sameScorePool = playerCandidates;
  let poolCombos = 0;
  if (chooseCount > 0) {
    try {
      poolCombos = comb(altsPool.length, chooseCount);
    } catch {
      poolCombos = 0;
    }
  }

  const top: any[] = [];
  for (let i = 0; i < bestItems.length; i++) {
    const entry = bestItems[i];
    await pump();
    const result = evaluateTeam(ctx, entry.team);
    const item = solutionDict(result, i + 1);
    const [groups, total] = sameScoreTeamAlternatives(
      ctx,
      box,
      sameScorePool,
      bp.fixed_servant_ids,
      entry.team,
      altsCache,
      100,
      crownAt,
      req.cost_limit,
    );
    const slotOrder: string[] = item.team.filter((m: any) => !m.isSupport).map((m: any) => m.position);
    const headSidByPos = new Map<string, number>();
    for (const m of item.team) if (!m.isSupport) headSidByPos.set(m.position, m.servantId);
    let sup: any = null;
    for (const m of item.team) if (m.isSupport) sup = m;
    item.sameScoreTeams = groups
      .filter((g) => slotOrder.every((pos) => g.has(pos)))
      .map((g) => altPayload(slotOrder, headSidByPos, g, sup));
    item.sameScoreTotal = total;
    top.push(item);
  }

  // 「同分 + 礼装一模一样」合并成一栏
  const mergedItems: any[] = [];
  const headByKey = new Map<string, any>();
  let slotOrderRef: string[] = [];
  for (const item of top) {
    if (slotOrderRef.length === 0) {
      slotOrderRef = (item.team ?? []).filter((m: any) => !m.isSupport).map((m: any) => m.position);
    }
    const key = sameScoreGroupKey(item);
    const head = headByKey.get(key);
    if (head === undefined) {
      headByKey.set(key, item);
      mergedItems.push(item);
      continue;
    }
    const union = [...(head.sameScoreTeams ?? [])];
    const seenKeys = new Set(union.map((a: any) => entryKey(a)));
    const headSidByPos = new Map<string, number>();
    for (const m of head.team ?? []) if (!m.isSupport) headSidByPos.set(m.position, m.servantId);
    const own = altFromItem(item, slotOrderRef, headSidByPos);
    if (own !== null) {
      const k = entryKey(own);
      if (!seenKeys.has(k)) {
        seenKeys.add(k);
        union.push(own);
      }
    }
    for (const alt of item.sameScoreTeams ?? []) {
      const k = entryKey(alt);
      if (seenKeys.has(k)) continue;
      seenKeys.add(k);
      union.push(rebaseAlt(alt, slotOrderRef, headSidByPos));
    }
    head.sameScoreTeams = union.slice(0, ALT_CAP);
    head.sameScoreTotal = Math.max(Number(head.sameScoreTotal ?? 0), union.length);
  }
  for (const item of mergedItems) {
    const deduped: any[] = [];
    const seenEntry = new Set<string>();
    for (const alt of item.sameScoreTeams ?? []) {
      const k = entryKey(alt);
      if (seenEntry.has(k)) continue;
      seenEntry.add(k);
      deduped.push(alt);
    }
    item.sameScoreTeams = deduped.slice(0, ALT_CAP);
    item.sameScoreTotal = deduped.length;
  }
  for (let i = 0; i < mergedItems.length; i++) mergedItems[i].rank = i + 1;

  // 最终站位复核：搜索过程里那轮复核可能被预算截断、也可能受当时形态影响，
  // 这里对**最终输出行**和**同分替补**各兜一遍：自由位按"与站位无关的加成"降序重排。
  if (optimizeFreePositionsEnabled() && mergedItems.length > 0) {
    const freeSet = new Set(bp.free_servant_positions);
    const teamFromMembers = (members: any[]): TeamConfig | null => {
      const players: PlacedMember[] = [];
      let sup: any = null;
      for (const m of members) {
        if (m.isSupport) {
          sup = m;
          continue;
        }
        const bs = box.get(Number(m.servantId));
        players.push(
          new PlacedMember({
            position: m.position,
            servant_id: Number(m.servantId),
            stage: m.stage ?? (bs ? bs.stage : "fourth"),
            personal_bonus: m.personalBonus ?? (bs ? bs.personal_bonus : 0),
            aura_bonus: m.auraBonus ?? (bs ? bs.aura_bonus : 0),
            max_bond: m.isMaxBond ?? (bs ? bs.max_bond : false),
            bond_switch1: m.bondSwitch1 ?? (bs ? bs.bond_switch1 : false),
            bond_switch2: m.bondSwitch2 ?? (bs ? bs.bond_switch2 : false),
            craft_id: m.craftId ?? null,
            second_craft_id: m.secondCraftId ?? null,
            is_crown: Boolean(m.isCrown),
          }),
        );
      }
      if (players.length === 0) return null;
      return new TeamConfig({
        players,
        support_position: sup ? sup.position : bp.support_position,
        support_servant_id: sup ? Number(sup.servantId) : bp.support_servant_id,
        support_craft_id: sup ? (sup.craftId ?? null) : bp.support_craft_id,
        support_second_craft_id: sup ? (sup.secondCraftId ?? null) : bp.support_second_craft_id,
        crown_positions: new Set(players.filter((p) => p.is_crown).map((p) => p.position)),
        base_bond: req.base_bond ?? 0,
        activity_bonus: req.activity_bonus ?? 0,
        main_story_bond_bonus: req.main_story_bond_bonus ?? 0,
      });
    };

    // 自由位重排：礼装/形态跟着人走，只换位置
    const sortFreePositions = (team: TeamConfig): TeamConfig => {
      const freePositions = team.players.filter((p) => freeSet.has(p.position)).map((p) => p.position);
      if (freePositions.length <= 1) return team;
      const metrics = calculateTeamMetrics(ctx, team);
      const mults = metrics.multipliers ?? [];
      if (mults.length !== team.players.length) return team;
      const supportInFront = team.support_position !== null && team.support_servant_id !== null && FRONT_POSITIONS.has(team.support_position);
      const ranked = team.players
        .map((p, i) => ({ p, i }))
        .filter((x) => freeSet.has(x.p.position))
        .map((x) => {
          const front = frontlineBonus(x.p.position, supportInFront);
          return { position: x.p.position, self: mults[x.i] / (1 + front) };
        })
        .sort((a, b) => b.self - a.self);
      const byPosOrder = (a: string, b: string) => POSITIONS.indexOf(a as any) - POSITIONS.indexOf(b as any);
      const target = [
        ...freePositions.filter((pos) => FRONT_POSITIONS.has(pos)).sort(byPosOrder),
        ...freePositions.filter((pos) => !FRONT_POSITIONS.has(pos)).sort(byPosOrder),
      ];
      let same = true;
      for (let i = 0; i < target.length; i++) if (target[i] !== ranked[i].position) same = false;
      if (same) return team;
      const oldToNew = new Map<string, string>();
      for (let i = 0; i < target.length; i++) oldToNew.set(ranked[i].position, target[i]);
      const players = team.players.map((p) => {
        const moved = clonePlayer(p);
        const next = oldToNew.get(p.position);
        if (next) moved.position = next;
        return moved;
      });
      return cloneTeam(team, players);
    };

    let posfixFinal = 0;
    for (let i = 0; i < mergedItems.length; i++) {
      const item = mergedItems[i];
      const team = teamFromMembers(item.team ?? []);
      if (!team) continue;
      const sorted = sortFreePositions(team);
      if (sorted === team) continue;
      const evaluated = evaluateTeam(ctx, sorted);
      if (Number(evaluated.totalMultiplier) <= Number(item.totalMultiplier ?? 0) + 1e-9) continue;
      const fresh = solutionDict(evaluated, item.rank);
      fresh.sameScoreTeams = item.sameScoreTeams;
      fresh.sameScoreTotal = item.sameScoreTotal;
      mergedItems[i] = fresh;
      posfixFinal += 1;
    }

    // 同分替补：同样重排；重排后不再同分的就不算替补（丢）
    for (const item of mergedItems) {
      const alts: any[] = Array.isArray(item.sameScoreTeams) ? item.sameScoreTeams : [];
      if (!alts.length) continue;
      const headSidByPos = new Map<string, number>(
        (item.team ?? []).filter((m: any) => !m.isSupport).map((m: any) => [m.position, Number(m.servantId)]),
      );
      const kept: any[] = [];
      // 「同分可替换」= 换人也能同分。同一批人（前排/后排集合都一样）只是同侧座位互换、
      // 或礼装换个人拿，对玩家都不是"另一支队伍"——这类条目必须剔掉，否则没有换人的行
      // 也会显示「同分 1 支」（2026-11-21 用户报的就是这个）。
      const rosterKey = (list: any[]) => {
        const side = (front: boolean) => list
          .filter((m: any) => String(m.position ?? "").startsWith("front") === front)
          .map((m: any) => Number(m.servantId))
          .sort((a: number, b: number) => a - b)
          .join(",");
        return `${side(true)}|${side(false)}`;
      };
      const keptKeys = new Set<string>([rosterKey((item.team ?? []).filter((m: any) => !m.isSupport))]);
      for (const alt of alts) {
        const members = (alt.positions ?? []).map((pos: string, k: number) => ({
          position: pos,
          servantId: alt.servantIds?.[k] ?? null,
          craftId: alt.craftIds?.[k] ?? null,
          secondCraftId: alt.secondCraftIds?.[k] ?? null,
        }));
        const supMember = item.team?.find((m: any) => m.isSupport);
        // 不借助战时（6 个自家位）没有 supMember，替补照常重建
        if (members.some((m: any) => m.servantId === null)) continue;
        const team = teamFromMembers([
          ...members.map((m: any) => {
            const head = item.team?.find((h: any) => h.position === m.position && !h.isSupport);
            return {
              ...m,
              stage: head?.stage,
              isCrown: crownAt(String(m.position), Number(m.servantId)),
              isSupport: false,
            };
          }),
          ...(supMember ? [{ ...supMember, position: supMember.position }] : []),
        ]);
        if (!team) continue;
        // 同分替补已按「原位换人」生成，礼装与冠位也按原位配好；不能再整体自由换位
        // （固定冠位位上的第二礼装属于那个位置，连人带礼装搬走会把第二礼装搬到非冠位格）。
        const evaluated = evaluateTeam(ctx, team);
        if (!sameScoreMetricsEqual(item, evaluated)) continue;
        // 换位/重排礼装也可能改 Cost：同分必须同时是合法队伍（最终再兜一次上限）。
        const altCostUsed = Number(evaluated.costUsed ?? 0);
        if (altCostUsed > req.cost_limit) continue;
        const ordered = (evaluated.team ?? []).filter((m: any) => !m.isSupport);
        // 同分补替也必须满足冠位规则：不能把第二礼装留给非冠位从者（按最终站位复核）。
        const crownValid = ordered.every((m: any) => {
          const expected = crownAt(String(m.position), Number(m.servantId));
          if (Boolean(m.isCrown) !== expected) return false;
          return m.secondCraftId === null || m.secondCraftId === undefined || expected;
        });
        if (!crownValid) continue;
        // 与主队同一批人（或与已保留的替补同一批人）⇒ 不算替补
        const altKey = rosterKey(ordered);
        if (keptKeys.has(altKey)) continue;
        keptKeys.add(altKey);
        kept.push({
          positions: ordered.map((m: any) => m.position),
          servantIds: ordered.map((m: any) => Number(m.servantId)),
          craftIds: ordered.map((m: any) => m.craftId ?? null),
          secondCraftIds: ordered.map((m: any) => m.secondCraftId ?? null),
          changed: ordered.map((m: any) => (Number(m.servantId) !== (headSidByPos.get(m.position) ?? -1) ? 1 : 0)),
          supportCraftId: supMember ? (supMember.craftId ?? null) : null,
          supportSecondCraftId: supMember ? (supMember.secondCraftId ?? null) : null,
          _costUsed: altCostUsed,
        });
      }
      // 原阵容在界面里单独固定显示；其余同分替补按实际 Cost 从低到高排。
      kept.sort((a: any, b: any) => Number(a._costUsed ?? 0) - Number(b._costUsed ?? 0));
      item.sameScoreTeams = kept.slice(0, ALT_CAP).map(({ _costUsed, ...alt }: any) => alt);
      item.sameScoreTotal = Math.max(Number(item.sameScoreTotal ?? 0), kept.length);
    }

    if (posfixFinal) {
      mergedItems.sort((a, b) => Number(b.totalMultiplier ?? 0) - Number(a.totalMultiplier ?? 0));
      for (let i = 0; i < mergedItems.length; i++) mergedItems[i].rank = i + 1;
      report(`最终站位复核：${posfixFinal} 行改好了`);
    }
  }

  // 点数档（填了基础牵绊）：Top 顺序按**逐人取整后的实际点数**排。
  // 排序分用的是未取整的估算值，显示的点数逐人向下取整后可能差 1 点 ⇒ 不重排就会出现
  // "第 6 名点数大于第 5 名"的倒挂（契约里那条单调性断言盯的就是这个）。
  if (usesPointsScoring(req) && req.strategy !== STRATEGY_TARGET_MAX && req.strategy !== STRATEGY_BALANCED) {
    mergedItems.sort((a, b) => {
      const pa = Number(a.totalBondPoints ?? 0);
      const pb = Number(b.totalBondPoints ?? 0);
      if (pb !== pa) return pb - pa;
      return Number(b.totalMultiplier ?? 0) - Number(a.totalMultiplier ?? 0);
    });
    for (let i = 0; i < mergedItems.length; i++) mergedItems[i].rank = i + 1;
  }

  // 同分礼装：给每行的每个礼装格算出"换成它总分不变"的 20% 特性礼装（见 craftAlternatives.ts）。
  // 只在最终输出行上做一次，不进搜索主流程；界面开关关着就整段跳过（省约 1 秒）。
  const craftAltStats = req.craft_alternatives
    ? attachCraftAlternatives(ctx, req, mergedItems)
    : { rows: 0, slots: 0, evals: 0 };
  if (craftAltStats.slots > 0) {
    report(`同分礼装：${craftAltStats.rows} 行、${craftAltStats.slots} 个格子有可换礼装（${craftAltStats.evals} 次校验）`);
  }

  return {
    status: stopFlag[0] ? "partial" : "success",
    totalCandidates: bestBySet.size,
    poolSize: altsPool.length,
    poolCombos,
    top20: mergedItems,
    sortMode: req.sort_mode,
    truncated,
    // 按内存上限裁剪过（每轮 / 总量 / RSS 三道阀任一触发）——界面可据此提示"这次没搜满"
    ...(workCapped || budgetCapped || rssCapped ? { workCapped: true } : {}),
    ...(budgetCapped ? { budgetCapped: true } : {}),
    ...(rssCapped ? { rssCapped: true } : {}),
    _elapsed: pyRound(nowSec() - start, 3),
    _processed: processedTotal,
    _verifyPhase: {
      firstProcessed,
      secondRan,
      secondProcessed,
      refineProcessed,
      optimizeProcessed,
    },
  };
}

/**
 * 对外入口：正常走完就原样返回；万一搜索中途抛错（内存不够、引擎内部上限等），
 * 把**已经算出来的最好结果**打包成 partial 返回，不让整趟计算白跑。
 * 一支都没算出来时仍按原样抛错（错误信息照旧交给界面）。
 */
export async function searchTopTeams(
  ctx: DataContext,
  req: CalculationRequest,
  progress: ((msg: string) => void) | null = null,
  shouldCancel: (() => boolean) | null = null,
  hooks: SearchHooks | null = null,
): Promise<any> {
  const start = nowSec();
  const sink: SearchSink = { bestBySet: null };
  try {
    return await searchTopTeamsCore(ctx, req, progress, shouldCancel, hooks, sink);
  } catch (err: any) {
    const set = sink.bestBySet;
    if (!set || set.size === 0) throw err;
    const message = String((err && err.message) || err || "计算中断");
    if (progress) {
      try {
        progress(`⚠️ 计算中断（${message}）：已返回中断前算出的 ${Math.min(set.size, req.top_n)} 队`);
      } catch {
        /* 进度回调自身报错不影响结果 */
      }
    }
    const entries = [...set.values()]
      .sort((a, b) =>
        rankKeyGreater(a.rank_key, b.rank_key) ? -1 : rankKeyGreater(b.rank_key, a.rank_key) ? 1 : 0,
      )
      .slice(0, req.top_n);
    const top20: any[] = [];
    for (const entry of entries) {
      try {
        const evaluated = evaluateTeam(ctx, entry.team);
        top20.push(solutionDict(evaluated, top20.length + 1));
      } catch {
        /* 单队重算失败就跳过，别再把整趟拖垮 */
      }
    }
    if (!top20.length) throw err;
    return {
      status: "partial",
      interrupted: true,
      interruptedMessage: message,
      totalCandidates: set.size,
      poolSize: 0,
      poolCombos: 0,
      top20,
      sortMode: req.sort_mode,
      truncated: true,
      _elapsed: pyRound(nowSec() - start, 3),
      _processed: 0,
      _verifyPhase: {
        firstProcessed: 0,
        secondRan: false,
        secondProcessed: 0,
        refineProcessed: 0,
        optimizeProcessed: 0,
      },
    };
  }
}
