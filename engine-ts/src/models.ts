// P2：请求模型与 JSON 解析（逐条对齐旧实现的 models）
export const POSITIONS = [
  "front_left",
  "front_middle",
  "front_right",
  "back_left",
  "back_middle",
  "back_right",
] as const;
export type Position = (typeof POSITIONS)[number];

export const FRONT_POSITIONS = new Set<string>(["front_left", "front_middle", "front_right"]);

/** 玛修的从者 id：柱子战的「主线 +20%」只有她在编成里时才生效（助战借来的不算） */
export const MASH_SERVANT_ID = 800100;

export const CLASS_GROUPS: Record<string, Set<string>> = {
  saber: new Set(["saber"]),
  archer: new Set(["archer"]),
  lancer: new Set(["lancer"]),
  rider: new Set(["rider"]),
  caster: new Set(["caster"]),
  assassin: new Set(["assassin"]),
  berserker: new Set(["berserker"]),
  ex1: new Set(["ruler", "avenger", "moonCancer", "shielder"]),
  ex2: new Set([
    "alterEgo",
    "foreigner",
    "pretender",
    "beast",
    "beastEresh",
    "unBeastOlgaMarie",
  ]),
  // 全EX = EX1 ∪ EX2：游戏里 Extra 是**一个**职阶，戴冠战按这个口径时两组都要算进来
  exall: new Set([
    "ruler",
    "avenger",
    "moonCancer",
    "shielder",
    "alterEgo",
    "foreigner",
    "pretender",
    "beast",
    "beastEresh",
    "unBeastOlgaMarie",
  ]),
};

export const STRATEGY_TOTAL_MAX = "total_max";
export const STRATEGY_TARGET_MAX = "target_max";
export const STRATEGY_BALANCED = "balanced";

export const SORT_MULTIPLIER = "multiplier";
export const SORT_POINTS = "points";
export const TARGET_SERVANT_KEY = "targetServantId";

export type AnyRec = Record<string, any>;

export class BoxServant {
  servant_id: number;
  stage: string;
  max_bond: boolean;
  bond_switch1: boolean;
  bond_switch2: boolean;
  personal_bonus: number;
  aura_bonus: number;
  /** 请求级 Cost 覆盖（目前只给玛修用：0 或 16）。null = 用资料库里的 Cost */
  cost_override: number | null = null;
  name = "";
  servant_class = "";
  cost = 0;
  rarity = 0;
  traits = new Set<string>();

  constructor(init: Partial<BoxServant> & { servant_id: number }) {
    this.servant_id = init.servant_id;
    this.stage = init.stage ?? "fourth";
    this.max_bond = init.max_bond ?? false;
    this.bond_switch1 = init.bond_switch1 ?? false;
    this.bond_switch2 = init.bond_switch2 ?? false;
    this.personal_bonus = init.personal_bonus ?? 0;
    this.aura_bonus = init.aura_bonus ?? 0;
    this.cost_override = init.cost_override ?? null;
  }

  /** 开关一：是否参与全队满绊人数统计 */
  get count_in_team_bonus(): boolean {
    return this.max_bond && this.bond_switch1;
  }

  /** 该从者个人收益是否计入（满绊且未开开关二 → 0） */
  get count_personal_bond(): boolean {
    if (this.max_bond && !this.bond_switch2) return false;
    return true;
  }
}

export class FixedServant {
  servant_id: number;
  position: string | null;
  stage: string | null;
  constructor(init: { servant_id: number; position?: string | null; stage?: string | null }) {
    this.servant_id = init.servant_id;
    this.position = init.position ?? null;
    this.stage = init.stage ?? null;
  }
}

export class FixedCraft {
  position: string;
  craft_id: number;
  type: string;
  slot: number;
  constructor(init: { position: string; craft_id: number; type?: string; slot?: number }) {
    this.position = init.position;
    this.craft_id = init.craft_id;
    this.type = init.type ?? "bond";
    this.slot = init.slot ?? 0;
  }
}

/**
 * 自定义礼装（用户数据，v0.3.9）：界面把它随计算请求一起带过来。
 *
 * 为什么要走请求：0.3.8 拆库后引擎只打开静态库 `game.db`，而自定义礼装存在个人库
 * `fgo_data.db` 的 `custom_crafts` 表里 ⇒ 引擎读不到（表现：不参与自动搜索；放空格子里
 * 直接报「礼装不存在: <id>」）。安卓是内存组装运行时库所以一直正常，桌面这套漏了。
 *
 * 字段口径与库表一致：`percent_bonus` 是**百分数**（20 = +20%），`flat_bonus` 是固定值。
 */
export class CustomCraftDef {
  id: number;
  name: string;
  craft_type: string;
  cost: number;
  rarity: number;
  percent_bonus: number;
  flat_bonus: number;
  condition_groups: string[][];
  repeatable: boolean;
  constructor(init: {
    id: number;
    name: string;
    craft_type?: string;
    cost?: number;
    rarity?: number;
    percent_bonus?: number;
    flat_bonus?: number;
    condition_groups?: string[][];
    repeatable?: boolean;
  }) {
    this.id = init.id;
    this.name = init.name;
    this.craft_type = init.craft_type ?? "bond";
    this.cost = init.cost ?? 0;
    this.rarity = init.rarity ?? 0;
    this.percent_bonus = init.percent_bonus ?? 0;
    this.flat_bonus = init.flat_bonus ?? 0;
    this.condition_groups = init.condition_groups ?? [];
    this.repeatable = init.repeatable ?? false;
  }
}

export class SupportConfig {
  servant_id: number | null;
  craft_id: number | null;
  position: string | null;
  second_craft_id: number | null;
  constructor(init: Partial<SupportConfig> = {}) {
    this.servant_id = init.servant_id ?? null;
    this.craft_id = init.craft_id ?? null;
    this.position = init.position ?? null;
    this.second_craft_id = init.second_craft_id ?? null;
  }
}

/**
 * 通用系列礼装的「自动搜索布置上限」（2026-12-10 用户定）：
 *   -10 通用5%：最高 5、默认 5；-20 通用英灵肖像：最高 2、默认 1；
 *   -21 通用英灵逢魔：最高 1、默认 1；-22 通用英灵极点：最高 6、默认 2。
 * 只约束**自动搜索**的布置数量，手动放到槽位上的照算。
 */
export const GENERIC_CRAFT_LIMIT_DEFAULTS: Readonly<Record<number, number>> = {
  [-10]: 5,
  [-20]: 1,
  [-21]: 1,
  [-22]: 2,
};
export const GENERIC_CRAFT_LIMIT_MAX: Readonly<Record<number, number>> = {
  [-10]: 5,
  [-20]: 2,
  [-21]: 1,
  [-22]: 6,
};
/** 助战礼装「迦勒底午茶时光」：在队时通用5%的自动上限 -1（不低于 0） */
export const CHALDEA_TEA_CRAFT_ID = 9403520;

export class CalculationRequest {
  box: BoxServant[] = [];
  fixed_servants: FixedServant[] = [];
  fixed_crafts: FixedCraft[] = [];
  support: SupportConfig | null = null;
  cost_limit = 114;
  strategy = STRATEGY_TOTAL_MAX;
  /** 界面带来的自定义礼装（只含启用的；桌面拆库后引擎自己读不到，见 CustomCraftDef） */
  custom_crafts: CustomCraftDef[] = [];
  excluded_servant_ids = new Set<number>();
  excluded_craft_ids = new Set<number>();
  support_excluded_craft_ids = new Set<number>();
  server_region = "jp";
  activity_bonus = 0;
  /**
   * 终章柱子战的「玛修主线加成」（μ）：**队里有玛修时**对每个自家位同加一个常数倍率（0 / 0.2 / 0.45）。
   * 位置与 Mooncell 公式一致 —— 与礼装% / 活动% / Lv15 的 25% **同层相加**，不是乘在前排加成上。
   * 默认 0 ⇒ 常规与戴冠战的口径逐字节不变（见 任务-终章柱子战牵绊加成.md §9.2）。
   * ⚠️ 它只在**编成里真有玛修**时生效（助战借来的不算）：判定在 `calculateTeamMetrics` / `evaluateTeam`，
   * 所以同一个请求里"带玛修的队"和"不带的队"分数不一样 —— 这正是游戏里的实际口径。
   */
  main_story_bond_bonus = 0;
  tea_bonus = 1;
  mode = "normal";
  class_group: string | null = null;
  crown_positions = new Set<string>();
  /**
   * 冠位名单（终章柱子战 / 戴冠战）：名单内的从者**保送进候选池**。
   * 语义是"替换"不是"追加" —— 池子上限不变（坑 34e：超一点就进抽样区，抽样即丢解）。
   * 普通模式界面不传，所以常规结果不受影响。
   */
  crown_servant_ids = new Set<number>();
  /**
   * 「名单成员自动算冠位」（2026-11-01）：为 true 时，**程序自己挑进队伍**的名单成员也吃第二个礼装位
   * （引擎按每支队伍的编成逐队判定）。默认 false ⇒ 与旧行为逐字节相同。
   * ⚠️ 它只扩大"槽数"，不改任何评分公式：槽数 = 静态冠位位 + 自由位里挑中的名单成员数。
   */
  crown_auto_servants = false;
  base_bond = 0;
  sort_mode = SORT_MULTIPLIER;
  /**
   * 同分礼装替换（v0.3.8，设置里默认关）：只在最终输出行上算一次，
   * 每个礼装格给出"换成它总分不变"的其他 20% 特性礼装。约 +1 秒。
   */
  craft_alternatives = false;
  candidate_pool_size = 30;
  craft_pool_size = 50;
  /**
   * 通用系列礼装的**自动布置上限**（键：-10 / -20 / -21 / -22）。
   * 界面「礼装右键菜单」里可以调；没传时用默认值。只约束自动搜索，手动放置不受限。
   */
  generic_craft_limits: Map<number, number> = new Map(
    Object.entries(GENERIC_CRAFT_LIMIT_DEFAULTS).map(([k, v]) => [Number(k), v] as [number, number]),
  );
  top_n = 20;
  timeout_ms = 10000;
  target_servant_id: number | null = null;
  neighborhood = "standard";
  search_order = "servant";
  super_mode = 0;
  stop_file: string | null = null;
  event_priority = false;
  /** 复现用：固定工作量（对应 Python 的 verify_phase_limits） */
  verify_phase_limits: AnyRec | null = null;
}

function asBool(value: any, dflt = false): boolean {
  if (value === null || value === undefined) return dflt;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
}

function asFloat(value: any, dflt = 0): number {
  const n = Number(value ?? dflt);
  return Number.isFinite(n) ? n : dflt;
}

function asInt(value: any, dflt = 0): number {
  const n = parseInt(String(value ?? dflt), 10);
  return Number.isFinite(n) ? n : dflt;
}

export function parseBox(rawList: any[]): BoxServant[] {
  const out: BoxServant[] = [];
  for (const raw of rawList ?? []) {
    const rawCost = raw["costOverride"];
    out.push(
      new BoxServant({
        servant_id: asInt(raw["id"]),
        stage: String(raw["stage"] ?? "fourth"),
        max_bond: asBool(raw["maxBond"], false),
        bond_switch1: asBool(raw["bondSwitch1"], true),
        bond_switch2: asBool(raw["bondSwitch2"], false),
        personal_bonus: asFloat(raw["personalBonus"], 0),
        aura_bonus: asFloat(raw["auraBonus"], 0),
        cost_override:
          rawCost === null || rawCost === undefined || rawCost === "" ? null : asInt(rawCost),
      }),
    );
  }
  return out;
}

export function parseFixedServants(rawList: any[]): FixedServant[] {
  const out: FixedServant[] = [];
  for (const raw of rawList ?? []) {
    if (raw !== null && typeof raw === "object") {
      out.push(
        new FixedServant({
          servant_id: asInt(raw["servantId"] ?? raw["id"]),
          position: raw["position"] ?? null,
          stage: raw["stage"] ?? null,
        }),
      );
    } else {
      out.push(new FixedServant({ servant_id: asInt(raw) }));
    }
  }
  return out;
}

export function parseFixedCrafts(rawList: any[]): FixedCraft[] {
  const out: FixedCraft[] = [];
  for (const raw of rawList ?? []) {
    out.push(
      new FixedCraft({
        position: String(raw["position"]),
        craft_id: asInt(raw["craftId"]),
        type: String(raw["type"] ?? "bond").toLowerCase(),
        slot: asInt(raw["slot"] ?? raw["craftIndex"] ?? 0),
      }),
    );
  }
  return out;
}

export function parseCustomCrafts(rawList: any[]): CustomCraftDef[] {
  const out: CustomCraftDef[] = [];
  for (const raw of rawList ?? []) {
    if (!raw || typeof raw !== "object") continue;
    // 只收启用的：与 0.3.7 引擎查库时的 `WHERE enabled = 1` 同口径
    if (raw["enabled"] === false) continue;
    const id = asInt(raw["id"]);
    if (!Number.isFinite(id) || id === 0) continue;
    const groups = Array.isArray(raw["conditionGroups"]) ? raw["conditionGroups"] : [];
    out.push(
      new CustomCraftDef({
        id,
        name: String(raw["name"] ?? "").trim() || `自定义礼装 ${id}`,
        craft_type: String(raw["craftType"] ?? "bond").toLowerCase() === "other" ? "other" : "bond",
        cost: Math.max(0, asInt(raw["cost"], 0)),
        rarity: Math.max(0, asInt(raw["rarity"], 0)),
        percent_bonus: asFloat(raw["percentBonus"], 0),
        flat_bonus: asFloat(raw["flatBonus"], 0),
        condition_groups: groups
          .filter((g: any) => Array.isArray(g))
          .map((g: any[]) => g.map((t) => String(t))),
        repeatable: asBool(raw["repeatable"], false),
      }),
    );
  }
  return out;
}

export function parseSupport(raw: any): SupportConfig | null {
  if (!raw) return null;
  if (raw !== null && typeof raw === "object") {
    const hasServant = raw["servantId"] !== null && raw["servantId"] !== undefined;
    const hasCraft = raw["craftId"] !== null && raw["craftId"] !== undefined;
    const hasSecond = raw["secondCraftId"] !== null && raw["secondCraftId"] !== undefined;
    if (!hasServant && !hasCraft && !hasSecond) {
      return new SupportConfig({ position: raw["position"] ?? null });
    }
    return new SupportConfig({
      servant_id: hasServant ? asInt(raw["servantId"]) : null,
      craft_id: hasCraft ? asInt(raw["craftId"]) : null,
      second_craft_id: hasSecond ? asInt(raw["secondCraftId"]) : null,
      position: raw["position"] ?? null,
    });
  }
  return null;
}

export function parseRequest(data: AnyRec): CalculationRequest {
  const req = new CalculationRequest();
  const strategy = data["strategy"] || STRATEGY_TOTAL_MAX;
  const baseBond = asFloat(data["baseBond"], 0);
  const rawSort = String(data["sortMode"] ?? "").trim().toLowerCase();
  let sortMode: string;
  if (rawSort === SORT_MULTIPLIER || rawSort === SORT_POINTS) sortMode = rawSort;
  else sortMode = baseBond > 0 ? SORT_POINTS : SORT_MULTIPLIER;
  if (sortMode === SORT_POINTS && baseBond <= 0) sortMode = SORT_MULTIPLIER;

  req.box = parseBox(data["box"] ?? []);
  req.fixed_servants = parseFixedServants(data["fixedServants"] ?? []);
  req.fixed_crafts = parseFixedCrafts(data["fixedCrafts"] ?? []);
  req.support = parseSupport(data["support"]);
  req.custom_crafts = parseCustomCrafts(data["customCrafts"] ?? []);
  req.cost_limit = asInt(data["costLimit"] ?? 114, 114) || 114;
  req.strategy = strategy;
  req.excluded_servant_ids = new Set((data["excludedServantIds"] ?? []).map((x: any) => asInt(x)));
  req.excluded_craft_ids = new Set((data["excludedCraftIds"] ?? []).map((x: any) => asInt(x)));
  req.support_excluded_craft_ids = new Set(
    (data["supportExcludedCraftIds"] ?? []).map((x: any) => asInt(x)),
  );
  req.server_region = String(data["serverRegion"] ?? "jp").toLowerCase();
  req.activity_bonus = asFloat(data["activityBonus"], 0);
  req.main_story_bond_bonus = asFloat(data["mainStoryBondBonus"], 0);
  req.tea_bonus = asFloat(data["teaBonus"] ?? 1, 1) || 1;
  req.mode = String(data["mode"] ?? "normal").toLowerCase() || "normal";
  req.class_group = data["classGroup"] ?? data["classFilter"] ?? "all";
  req.crown_positions = new Set<string>(
    (data["crownPositions"] ?? []).map((x: any) => String(x)),
  );
  req.crown_servant_ids = new Set<number>(
    (data["crownServantIds"] ?? []).map((x: any) => asInt(x)),
  );
  req.crown_auto_servants = asBool(data["crownAutoServants"], false);
  req.base_bond = baseBond;
  req.sort_mode = sortMode;
  req.top_n = asInt(data["topN"] ?? 20, 20) || 20;
  req.timeout_ms = asInt(data["timeoutMs"] ?? 10000, 10000) || 10000;
  req.candidate_pool_size = asInt(data["candidatePoolSize"] ?? 30, 30) || 30;
  req.craft_pool_size = asInt(data["craftPoolSize"] ?? 10, 10) || 10;
  // 通用系列礼装的自动布置上限（界面右键菜单设置；缺省用默认值，逐个夹到硬上限）
  const rawCraftLimits = data["genericCraftLimits"];
  req.generic_craft_limits = new Map<number, number>();
  for (const [key, def] of Object.entries(GENERIC_CRAFT_LIMIT_DEFAULTS)) {
    const cid = Number(key);
    const hardMax = GENERIC_CRAFT_LIMIT_MAX[cid] ?? def;
    let n = def;
    if (rawCraftLimits && typeof rawCraftLimits === "object" && !Array.isArray(rawCraftLimits)) {
      const raw = (rawCraftLimits as Record<string, any>)[String(cid)];
      if (raw !== undefined && raw !== null && raw !== "") {
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) n = Math.trunc(parsed);
      }
    }
    req.generic_craft_limits.set(cid, Math.max(0, Math.min(hardMax, n)));
  }
  // 同分礼装替换（默认关；界面「计算设置」里的开关）
  req.craft_alternatives = asBool(data["craftAlternatives"], false);

  let neighborhood = String(data["neighborhood"] ?? "standard").trim().toLowerCase() || "standard";
  if (!["off", "standard", "deep"].includes(neighborhood)) neighborhood = "standard";
  req.neighborhood = neighborhood;

  let order = String(data["searchOrder"] ?? "servant").trim().toLowerCase() || "servant";
  if (!["servant", "craft"].includes(order)) order = "servant";
  req.search_order = order;

  if (req.class_group === null || req.class_group === "" || req.class_group === "all") {
    req.class_group = null;
  }

  let superMode = 0;
  try {
    superMode = Math.max(0, Number(data["superMode"] ?? 0) || 0);
  } catch {
    superMode = 0;
  }
  req.super_mode = superMode <= 1 ? 0 : superMode;

  const rawStop = String(data["stopFile"] ?? "").trim();
  req.stop_file = rawStop ? rawStop : null;
  // 复现用固定工作量（只给自家闸门 / e2e 用：界面从来不传，Python 侧也是工具直接赋值）。
  // 传了就按它跑，能逐字节复现一次搜索结果。
  const rawLimits = data["phaseLimits"];
  req.verify_phase_limits =
    rawLimits && typeof rawLimits === "object" && !Array.isArray(rawLimits) ? { ...(rawLimits as any) } : null;
  req.event_priority = Boolean(data["eventPriority"]);
  if (strategy === STRATEGY_TARGET_MAX) {
    req.target_servant_id = data["targetServantId"] ?? data[TARGET_SERVANT_KEY] ?? null;
  }
  return req;
}
