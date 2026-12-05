// P2 求值层（第一批）：数据上下文 + 特性掩码 + 特性收益表
// 逐条对齐旧 Python 实现（v0.3.0 前）的 calculator 与 TraitBenefitTable。
import { STAGES } from "./constants.ts";
import { allRows, getMeta, openDatabase } from "./database.ts";
import type { CustomCraftDef } from "./models.ts";

// ---------------------------------------------------------------------------
// 特性匹配加速：位掩码（JS 用 BigInt —— 特性数量会超过 53 位）
// ---------------------------------------------------------------------------
const TRAIT_BITS = new Map<string, bigint>();

export function traitBit(name: string): bigint {
  let bit = TRAIT_BITS.get(name);
  if (bit === undefined) {
    bit = 1n << BigInt(TRAIT_BITS.size);
    TRAIT_BITS.set(name, bit);
  }
  return bit;
}

export function traitMaskOf(traits: Iterable<string>): bigint {
  let mask = 0n;
  for (const name of traits) mask |= traitBit(name);
  return mask;
}

export function traitGroupMasks(groups: Iterable<Iterable<string>>): bigint[] {
  const out: bigint[] = [];
  for (const g of groups) out.push(traitMaskOf(g));
  return out;
}

// ---------------------------------------------------------------------------
// 运行时数据上下文
// ---------------------------------------------------------------------------
export class ServantInfo {
  id: number;
  name: string;
  servant_class: string;
  cost: number;
  rarity: number;
  traits: Record<string, Set<string>> = {};
  private traitMasks = new Map<string, bigint>();

  constructor(init: { id: number; name: string; servant_class: string; cost: number; rarity: number }) {
    this.id = init.id;
    this.name = init.name;
    this.servant_class = init.servant_class;
    this.cost = init.cost;
    this.rarity = init.rarity;
  }

  /** 指定阶段/灵衣的特性掩码（阶段不存在 = 0） */
  mask_for(stage: string): bigint {
    let mask = this.traitMasks.get(stage);
    if (mask === undefined) {
      mask = traitMaskOf(this.traits[stage] ?? []);
      this.traitMasks.set(stage, mask);
    }
    return mask;
  }
}

export class CraftInfo {
  id: number;
  name: string;
  cost: number;
  rarity: number;
  bonus_type: string | null;
  bonus_value: number;
  support_bonus: number;
  trigger_traits: string[][];
  is_bond_ce: boolean;
  detail: string;
  is_event_limited: boolean;
  flat_bonus: number;
  repeatable: boolean;
  is_custom: boolean;
  trigger_masks: bigint[];

  constructor(init: {
    id: number;
    name: string;
    cost: number;
    rarity: number;
    bonus_type: string | null;
    bonus_value: number;
    support_bonus: number;
    trigger_traits: string[][];
    is_bond_ce: boolean;
    detail?: string;
    is_event_limited?: boolean;
    flat_bonus?: number;
    repeatable?: boolean;
    is_custom?: boolean;
  }) {
    this.id = init.id;
    this.name = init.name;
    this.cost = init.cost;
    this.rarity = init.rarity;
    this.bonus_type = init.bonus_type;
    this.bonus_value = init.bonus_value;
    this.support_bonus = init.support_bonus;
    this.trigger_traits = init.trigger_traits;
    this.is_bond_ce = init.is_bond_ce;
    this.detail = init.detail ?? "";
    this.is_event_limited = init.is_event_limited ?? false;
    this.flat_bonus = init.flat_bonus ?? 0;
    this.repeatable = init.repeatable ?? false;
    this.is_custom = init.is_custom ?? false;
    this.trigger_masks = traitGroupMasks(this.trigger_traits ?? []);
  }
}

export class DataContext {
  servants: Map<number, ServantInfo>;
  crafts: Map<number, CraftInfo>;
  unavailable_servant_ids: Set<number>;

  constructor(init: {
    servants?: Map<number, ServantInfo>;
    crafts?: Map<number, CraftInfo>;
    unavailable_servant_ids?: Set<number>;
  } = {}) {
    this.servants = init.servants ?? new Map();
    this.crafts = init.crafts ?? new Map();
    this.unavailable_servant_ids = init.unavailable_servant_ids ?? new Set();
  }

  servant_traits(servantId: number, stage: string): Set<string> {
    return this.servants.get(servantId)?.traits[stage] ?? new Set();
  }

  servant_mask(servantId: number, stage: string): bigint {
    const s = this.servants.get(servantId);
    return s ? s.mask_for(stage) : 0n;
  }

  craft(id: number): CraftInfo | undefined {
    return this.crafts.get(id);
  }
}

/** 请求里"谁要按别的 Cost 算"（目前只有玛修：0 或 16）。
 *  取的是 box 里的 `cost_override`；没设置就是"不覆盖"。 */
export function costOverridesOf(
  box: Iterable<{ servant_id: number; cost_override?: number | null }>,
): Map<number, number> {
  const out = new Map<number, number>();
  for (const b of box) {
    const raw = b.cost_override;
    if (raw === null || raw === undefined) continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) out.set(b.servant_id, n);
  }
  return out;
}

/** 把 Cost 覆盖应用到上下文。
 *  ⚠️ ctx 会在**多个请求之间复用**（13 档指纹、安卓宿主都这么用）⇒ **绝不能就地改** ctx.servants 里的对象，
 *  否则玛修的 16 会漏到下一次计算里。这里只造一份浅拷贝：servants 换新 Map、仅替换被覆盖的那几位，
 *  其余字段（含挂在 ctx 上的缓存对象）仍是同一引用 ⇒ 没覆盖时零开销、也没缓存失效问题。 */
export function withServantCostOverrides(
  ctx: DataContext,
  overrides: Map<number, number>,
): DataContext {
  if (overrides.size === 0) return ctx;
  const servants = new Map(ctx.servants);
  let changed = false;
  for (const [sid, cost] of overrides) {
    const src = servants.get(sid);
    if (!src || src.cost === cost) continue;
    const clone = Object.create(Object.getPrototypeOf(src)) as ServantInfo;
    Object.assign(clone, src);
    clone.cost = cost;
    servants.set(sid, clone);
    changed = true;
  }
  if (!changed) return ctx;
  const patched = Object.create(Object.getPrototypeOf(ctx)) as DataContext;
  Object.assign(patched, ctx);
  patched.servants = servants;
  return patched;
}

/**
 * 自定义礼装 → 运行时的 CraftInfo（库表口径与请求口径共用这一处）。
 * `percent_bonus` 是百分数（20 = +20%），这里换算成倍率；`flat_bonus` 原样。
 */
export function buildCustomCraft(init: {
  id: number;
  name: string;
  craft_type: string;
  cost: number;
  rarity: number;
  percent_bonus: number;
  flat_bonus: number;
  condition_groups: string[][];
  repeatable: boolean;
}): CraftInfo {
  const isBond = init.craft_type === "bond";
  const trigger = cleanTriggerGroups(init.condition_groups ?? []);
  const percent = Number(init.percent_bonus ?? 0) / 100;
  const flat = Number(init.flat_bonus ?? 0);
  let bonusType: string | null = null;
  if (isBond) {
    if (trigger.length > 0) bonusType = "trait";
    else if (percent > 0 || flat > 0) bonusType = "universal";
  }
  return new CraftInfo({
    id: init.id,
    name: String(init.name),
    cost: Number(init.cost ?? 0),
    rarity: Number(init.rarity ?? 0),
    bonus_type: bonusType,
    bonus_value: percent,
    support_bonus: 0,
    trigger_traits: trigger,
    is_bond_ce: isBond,
    detail: customCraftDetailText(String(init.name), isBond, percent, flat, trigger),
    is_event_limited: false,
    flat_bonus: flat,
    repeatable: Boolean(init.repeatable),
    is_custom: true,
  });
}

/**
 * 把请求里带来的自定义礼装并进上下文。
 *
 * 桌面拆库后引擎只打开静态库 `game.db`，看不到个人库里的 `custom_crafts`；界面本来就把
 * 这份数据读在手里，计算时一起带过来即可。安卓的运行时库里本来就有，按 id 覆盖、不重复。
 * ⚠️ 与 withServantCostOverrides 同一口径：**浅拷贝**，绝不就地改传进来的 ctx
 * （ctx 会在多个请求之间复用）。
 */
export function withCustomCrafts(ctx: DataContext, defs: CustomCraftDef[] | null | undefined): DataContext {
  if (!defs || defs.length === 0) return ctx;
  const crafts = new Map(ctx.crafts);
  for (const d of defs) {
    crafts.set(
      d.id,
      buildCustomCraft({
        id: d.id,
        name: d.name,
        craft_type: d.craft_type,
        cost: d.cost,
        rarity: d.rarity,
        percent_bonus: d.percent_bonus,
        flat_bonus: d.flat_bonus,
        condition_groups: d.condition_groups,
        repeatable: d.repeatable,
      }),
    );
  }
  const patched = Object.create(Object.getPrototypeOf(ctx)) as DataContext;
  Object.assign(patched, ctx);
  patched.crafts = crafts;
  return patched;
}

// ---------------------------------------------------------------------------
// 载入
// ---------------------------------------------------------------------------
function loadAllServants(db: any, pillar = false): Map<number, ServantInfo> {
  // 终章柱子战：读冻结快照 pillar_servants（连数值一起冻结，不随数据更新变化）；
  // 老库没有这张表时退回主表，行为与加表之前一致。
  let table = "servants";
  if (pillar) {
    try {
      const hit = allRows(db, "SELECT name FROM sqlite_master WHERE type='table' AND name='pillar_servants'");
      if (hit.length) table = "pillar_servants";
    } catch {
      table = "servants";
    }
  }
  const out = new Map<number, ServantInfo>();
  for (const r of allRows(db, `SELECT id, name, class, cost, rarity FROM ${table}`)) {
    const id = Number(r["id"]);
    out.set(
      id,
      new ServantInfo({
        id,
        name: String(r["name"]),
        servant_class: String(r["class"]),
        cost: Number(r["cost"] ?? 0),
        rarity: Number(r["rarity"] ?? 0),
      }),
    );
  }
  return out;
}

function loadAllTraits(
  db: any,
  region = "jp",
  pillar = false,
): Map<number, Record<string, Set<string>>> {
  // 终章柱子战：读「冻结表」（pillar_stage_traits / pillar_costume_traits）。
  // 那张表是简中服特性的一次性快照（2026-12-06 重新冻结，此前是"国服快照 + 所罗门"），
  // 入库后不再随数据更新变化。
  if (pillar) {
    try {
      return loadTraitTables(db, "pillar_stage_traits", "pillar_costume_traits");
    } catch {
      // 老库还没有冻结表 ⇒ 退回按国服表算（行为与加这张表之前一致）
      region = "cn";
    }
  }
  const useCn = region === "cn";
  return loadTraitTables(
    db,
    useCn ? "servant_stage_traits_cn" : "servant_stage_traits",
    useCn ? "servant_costume_traits_cn" : "servant_costume_traits",
    useCn,
  );
}

/** 从两张特性表读成全量 Map；`fallbackToJp` 时国服缺行的从者整体回退日服 */
function loadTraitTables(
  db: any,
  stageTable: string,
  costumeTable: string,
  fallbackToJp = false,
): Map<number, Record<string, Set<string>>> {
  const out = new Map<number, Record<string, Set<string>>>();
  const push = (sid: number, key: string, trait: string) => {
    let rec = out.get(sid);
    if (rec === undefined) {
      rec = {};
      out.set(sid, rec);
    }
    let set = rec[key];
    if (set === undefined) {
      set = new Set();
      rec[key] = set;
    }
    set.add(trait);
  };

  for (const r of allRows(
    db,
    `SELECT servant_id, stage, trait FROM ${stageTable} WHERE trait <> 'unknown'`,
  )) {
    push(Number(r["servant_id"]), String(r["stage"]), String(r["trait"]));
  }
  for (const r of allRows(
    db,
    `SELECT servant_id, costume_id, trait FROM ${costumeTable} WHERE trait <> 'unknown'`,
  )) {
    push(Number(r["servant_id"]), `costume_${Number(r["costume_id"])}`, String(r["trait"]));
  }
  if (fallbackToJp) {
    for (const r of allRows(
      db,
      "SELECT servant_id, stage, trait FROM servant_stage_traits WHERE trait <> 'unknown'",
    )) {
      const sid = Number(r["servant_id"]);
      const rec = out.get(sid);
      if (rec === undefined || Object.keys(rec).length === 0) {
        push(sid, String(r["stage"]), String(r["trait"]));
      }
    }
    for (const r of allRows(
      db,
      "SELECT servant_id, costume_id, trait FROM servant_costume_traits WHERE trait <> 'unknown'",
    )) {
      const sid = Number(r["servant_id"]);
      const key = `costume_${Number(r["costume_id"])}`;
      const rec = out.get(sid);
      if (rec === undefined || rec[key] === undefined || rec[key].size === 0) {
        push(sid, key, String(r["trait"]));
      }
    }
  }
  // 自身特性：Atlas 里 id 等于从者 id 的那条 trait（名字写作 unknown）。它在游戏里由职阶技能/被动付与，
  // 不属于特性表的行，所以按从者 id 在这里统一补上；礼装条件用 `svt:<id>` 指向它
  //（例：「カルデアの者」的 OR 组里就有 svt:2801200，所罗门靠単独顕現获得这个资格）。
  for (const [sid, rec] of out) {
    for (const key of Object.keys(rec)) rec[key].add(`svt:${sid}`);
  }
  return out;
}

export function cleanTriggerGroups(groups: any): string[][] {
  const cleaned: string[][] = [];
  for (const group of groups ?? []) {
    if (!Array.isArray(group)) continue;
    const names = group
      .filter((x: any) => x && String(x) !== "unknown")
      .map((x: any) => String(x));
    if (names.length > 0) cleaned.push(names);
  }
  return cleaned;
}

function customCraftDetailText(
  name: string,
  isBond: boolean,
  percent: number,
  flat: number,
  trigger: string[][],
): string {
  if (!isBond) return `自定义其他礼装：${name}`;
  const parts: string[] = [];
  if (percent > 0) parts.push(`牵绊加成 ${formatG(percent * 100)}%`);
  if (flat > 0) parts.push(`最终牵绊固定 +${formatG(flat)}`);
  if (parts.length === 0) return `自定义牵绊礼装：${name}`;
  let cond = "";
  if (trigger.length > 0) {
    cond = "（" + trigger.map((g) => g.join("且")).join(" 或 ") + "）";
  }
  return "关卡通关时" + parts.join("、") + cond;
}

/** 对齐 Python f"{x:g}" 的最简实现（去掉多余的 0 与小数点） */
function formatG(x: number): string {
  if (!Number.isFinite(x)) return String(x);
  if (Number.isInteger(x)) return String(x);
  return String(Number(x.toPrecision(6)));
}

function loadAllCrafts(db: any, pillar = false): Map<number, CraftInfo> {
  // 终章柱子战：读冻结快照 pillar_crafts；老库没有则退回主表
  let craftTable = "crafts";
  if (pillar) {
    try {
      const hit = allRows(db, "SELECT name FROM sqlite_master WHERE type='table' AND name='pillar_crafts'");
      if (hit.length) craftTable = "pillar_crafts";
    } catch {
      craftTable = "crafts";
    }
  }
  const out = new Map<number, CraftInfo>();
  for (const r of allRows(db, `SELECT * FROM ${craftTable}`)) {
    const trigger = cleanTriggerGroups(
      r["trigger_traits_json"] ? JSON.parse(r["trigger_traits_json"]) : [],
    );
    out.set(
      Number(r["id"]),
      new CraftInfo({
        id: Number(r["id"]),
        name: String(r["name"]),
        cost: Number(r["cost"] ?? 0),
        rarity: Number(r["rarity"] ?? 0),
        bonus_type: r["bonus_type"] ?? null,
        bonus_value: Number(r["bonus_value"] ?? 0),
        support_bonus: Number(r["support_bonus"] ?? 0),
        trigger_traits: trigger,
        is_bond_ce: Boolean(r["is_bond_ce"]),
        detail: String(r["detail"] ?? ""),
        is_event_limited: Boolean(r["is_event_limited"]),
      }),
    );
  }
  // 自定义礼装（用户数据）
  let customs: any[] = [];
  try {
    customs = allRows(
      db,
      "SELECT id, name, craft_type, cost, rarity, percent_bonus, flat_bonus, " +
        "condition_groups_json, repeatable, enabled FROM custom_crafts WHERE enabled = 1",
    );
  } catch {
    customs = [];
  }
  for (const r of customs) {
    const cid = Number(r["id"]);
    let trigger: string[][] = [];
    try {
      trigger = cleanTriggerGroups(
        r["condition_groups_json"] ? JSON.parse(r["condition_groups_json"]) : [],
      );
    } catch {
      trigger = [];
    }
    out.set(
      cid,
      buildCustomCraft({
        id: cid,
        name: String(r["name"]),
        craft_type: r["craft_type"] === "bond" ? "bond" : "other",
        cost: Number(r["cost"] ?? 0),
        rarity: Number(r["rarity"] ?? 0),
        percent_bonus: Number(r["percent_bonus"] ?? 0),
        flat_bonus: Number(r["flat_bonus"] ?? 0),
        condition_groups: trigger,
        repeatable: Boolean(r["repeatable"]),
      }),
    );
  }
  return out;
}

function loadUnavailableServantIds(db: any, region = "jp"): Set<number> {
  if (region !== "cn") return new Set();
  try {
    const raw = getMeta(db, "cn_unavailable_servant_ids") ?? "[]";
    const data = JSON.parse(raw);
    if (!Array.isArray(data)) return new Set();
    return new Set(data.filter((x: any) => x !== null && x !== undefined).map((x: any) => Number(x)));
  } catch {
    return new Set();
  }
}

type Synthetic = [number, number, string];

const SYNTHETIC_OTHER: Synthetic[] = [
  [0, 0, "无礼装"],
  [-1, 1, "其他礼装(1★)"],
  [-2, 3, "其他礼装(2★)"],
  [-3, 5, "其他礼装(3★)"],
  [-4, 9, "其他礼装(4★)"],
  [-5, 12, "其他礼装(5★)"],
];

/**
 * 载入计算上下文。
 *
 * `pillarMode`（终章柱子战）：从者/礼装与阶段/灵衣特性全部读**冻结表**（`pillar_servants` /
 * `pillar_crafts` / `pillar_stage_traits` / `pillar_costume_traits`）——2026-12-06 起整套以简中服为准，
 * 不随数据更新变化。
 * 服务器可用性（`serverRegion`）仍按请求来 —— 柱子战由界面传 `jp`，
 * 这样简中服「未实装」名单里的所罗门不会被剔掉。
 */
export async function loadContext(
  dbPath: string,
  region = "jp",
  pillarMode = false,
  log?: (message: string) => void,
): Promise<DataContext> {
  const note = (message: string): void => {
    try {
      log?.(message);
    } catch {
      /* 日志失败绝不影响计算 */
    }
  };
  let lastError: unknown = null;
  // 加载失败重试一次（玩家报过 sqlite WASM「memory access out of bounds」，本机复现不出来）：
  // 一次失败多半是瞬时问题，重试一次就能把这次计算救回来；每次尝试都留一行日志。
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    note(`加载阶段：读取静态数据${attempt > 1 ? "（重试）" : ""}…`);
    try {
      return await loadContextOnce(dbPath, region, pillarMode, note);
    } catch (err) {
      lastError = err;
      const message = String((err as any)?.message ?? err);
      note(`加载失败（第 ${attempt} 次）：${message}`);
      if (attempt === 1) await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
  throw lastError;
}

/** 真正读库的那一趟（loadContext 负责重试与日志） */
async function loadContextOnce(
  dbPath: string,
  region = "jp",
  pillarMode = false,
  note: (message: string) => void = () => {},
): Promise<DataContext> {
  const db = await openDatabase(dbPath);
  try {
    note("加载阶段：读取从者…");
    const servants = loadAllServants(db, pillarMode);
    note("加载阶段：读取特性表…");
    const traits = loadAllTraits(db, region, pillarMode);
    for (const [sid, info] of servants) info.traits = traits.get(sid) ?? {};
    note("加载阶段：读取礼装…");
    const crafts = loadAllCrafts(db, pillarMode);
    const unavailable = loadUnavailableServantIds(db, region);
    note(`加载完成：从者 ${servants.size} 人 / 礼装 ${crafts.size} 张`);

    for (const [cid, cost, name] of SYNTHETIC_OTHER) {
      crafts.set(
        cid,
        new CraftInfo({
          id: cid,
          name,
          cost,
          rarity: Math.abs(cid),
          bonus_type: null,
          bonus_value: 0,
          support_bonus: 0,
          trigger_traits: [],
          is_bond_ce: false,
        }),
      );
    }
    crafts.set(
      -10,
      new CraftInfo({
        id: -10,
        name: "通用5%",
        cost: 12,
        rarity: 5,
        bonus_type: "universal",
        bonus_value: 0.05,
        support_bonus: 0,
        trigger_traits: [],
        is_bond_ce: true,
        detail: "关卡通关时获得的牵绊点数提升5%（可重复布置）",
      }),
    );
    crafts.set(
      -20,
      new CraftInfo({
        id: -20,
        name: "通用英灵肖像",
        cost: 5,
        rarity: 4,
        bonus_type: "universal",
        bonus_value: 0,
        support_bonus: 0,
        trigger_traits: [],
        is_bond_ce: true,
        detail: "关卡通关时获得的牵绊值固定 +50（无条件）",
        flat_bonus: 50,
      }),
    );
    crafts.set(
      -21,
      new CraftInfo({
        id: -21,
        name: "通用英灵逢魔",
        cost: 9,
        rarity: 4,
        bonus_type: "trait",
        bonus_value: 0.1,
        support_bonus: 0,
        trigger_traits: [["FSNServant"]],
        is_bond_ce: true,
        detail: "关卡通关时获得的〔Fate/stay night从者〕牵绊值提升10%",
      }),
    );
    crafts.set(
      -22,
      new CraftInfo({
        id: -22,
        name: "通用英灵极点",
        cost: 9,
        rarity: 4,
        bonus_type: "universal",
        bonus_value: 0.02,
        support_bonus: 0,
        trigger_traits: [],
        is_bond_ce: true,
        detail: "关卡通关时获得的牵绊值提升2%（英灵极点系列通用）",
      }),
    );
    return new DataContext({ servants, crafts, unavailable_servant_ids: unavailable });
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// 特性收益表（对齐 TraitBenefitTable）
// ---------------------------------------------------------------------------
export class TraitBenefitTable {
  ctx: DataContext;
  private values = new Map<number, number>();
  private masks = new Map<number, bigint[]>();
  private matchCache = new Map<number, bigint[]>();

  constructor(ctx: DataContext) {
    this.ctx = ctx;
  }

  craftValue(craftId: number): number {
    let v = this.values.get(craftId);
    if (v === undefined) {
      v = Number(this.ctx.crafts.get(craftId)?.bonus_value ?? 0);
      this.values.set(craftId, v);
    }
    return v;
  }

  stageMasks(servantId: number): bigint[] {
    let cached = this.masks.get(servantId);
    if (cached === undefined) {
      const info = this.ctx.servants.get(servantId);
      if (!info || Object.keys(info.traits).length === 0) cached = [0n];
      else cached = Object.keys(info.traits).map((stage) => info.mask_for(stage));
      this.masks.set(servantId, cached);
    }
    return cached;
  }

  matches(servantId: number, craftId: number): bigint[] {
    const key = servantId * 16777216 + (craftId + 16777216);
    let cached = this.matchCache.get(key);
    if (cached !== undefined) return cached;
    const craft = this.ctx.crafts.get(craftId);
    if (!craft || craft.trigger_masks.length === 0) {
      cached = [];
    } else {
      cached = this.stageMasks(servantId).filter((mask) =>
        craft.trigger_masks.some((gm) => (mask & gm) === gm),
      );
    }
    this.matchCache.set(key, cached);
    return cached;
  }

  canTrigger(servantId: number, craftId: number): boolean {
    return this.matches(servantId, craftId).length > 0;
  }

  topSum(servantId: number, craftIds: number[], limit = 5): number {
    if (limit <= 0) return 0;
    const values: number[] = [];
    for (const cid of craftIds) {
      if (this.canTrigger(servantId, cid)) values.push(this.craftValue(cid));
    }
    if (values.length === 0) return 0;
    if (values.length <= limit) return values.reduce((a, b) => a + b, 0);
    values.sort((a, b) => b - a);
    return values.slice(0, limit).reduce((a, b) => a + b, 0);
  }
}

export function traitBenefitTable(ctx: DataContext): TraitBenefitTable {
  const key = "_traitTable";
  const anyCtx = ctx as any;
  if (!anyCtx[key]) anyCtx[key] = new TraitBenefitTable(ctx);
  return anyCtx[key];
}


/**
 * 从验证串快照重建 DataContext（对齐 verification.py::load_context_from_snapshot）。
 * 注意：快照里的特性是**裁剪过**的（只保留 Box 内的人，Box 外全空），
 * 所以用它跑出来的分数与"用完整库跑"本来就不同 —— 对拍时必须用同一份快照。
 */
export function loadContextFromSnapshot(snapshot: any): DataContext {
  const ctx = new DataContext();
  for (const raw of snapshot?.servants ?? []) {
    const sid = Number(raw["id"]);
    const traits: Record<string, Set<string>> = {};
    for (const [stage, names] of Object.entries(raw["traits"] ?? {})) {
      traits[String(stage)] = new Set((names as any[]).map((t) => String(t)));
    }
    ctx.servants.set(
      sid,
      new ServantInfo({
        id: sid,
        name: String(raw["name"] ?? ""),
        servant_class: String(raw["class"] ?? ""),
        cost: Number(raw["cost"] ?? 0),
        rarity: Number(raw["rarity"] ?? 0),
      }),
    );
    ctx.servants.get(sid)!.traits = traits;
  }
  for (const raw of snapshot?.crafts ?? []) {
    const cid = Number(raw["id"]);
    ctx.crafts.set(
      cid,
      new CraftInfo({
        id: cid,
        name: String(raw["name"] ?? ""),
        cost: Number(raw["cost"] ?? 0),
        rarity: Number(raw["rarity"] ?? 0),
        bonus_type: raw["bonusType"] ?? null,
        bonus_value: Number(raw["bonusValue"] ?? 0),
        support_bonus: Number(raw["supportBonus"] ?? 0),
        trigger_traits: ((raw["triggerTraits"] ?? []) as any[]).map((g) =>
          (g as any[]).map((x) => String(x)),
        ),
        is_bond_ce: Boolean(raw["isBondCe"]),
        detail: String(raw["detail"] ?? ""),
        is_event_limited: Boolean(raw["isEventLimited"]),
        flat_bonus: Number(raw["flatBonus"] ?? 0),
        repeatable: Boolean(raw["repeatable"]),
        is_custom: Boolean(raw["isCustom"]),
      }),
    );
  }
  return ctx;
}

export { STAGES };
