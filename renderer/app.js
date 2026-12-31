/* FGO牵绊推荐器 - Phase4 前端（Vue 3 global build）
 *
 * 交互模型（已确认）：
 * - 主页面 6 个槽位，每个槽位 = 上从者 + 下礼装。
 * - 用户主动填写 = 固定；空槽位 = 自由（算法可填）。
 * - 助战是独立于固定/自由的一组状态；非助战不显示标签。
 * - 结果展示在当前页面下方，滚轮下滑查看。
 * - UI 个人加成用百分比存储，调用引擎前转小数。
 */
"use strict";

const { createApp } = Vue;

// contextBridge 在 main world → preload world 之间传参时使用 structured clone，
// Vue reactive Proxy 无法被克隆。必须在调用 window.fgo.* 之前先转成普通 JSON 数据。
function plainClone(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

const POSITION_KEYS = [
  "front_left",
  "front_middle",
  "front_right",
  "back_left",
  "back_middle",
  "back_right",
];

const STAGES = ["initial", "first", "second", "third", "fourth"];
const STAGE_LABELS = { initial: "初始", first: "一破", second: "二破", third: "三破", fourth: "满破" };
const CLASSES = [
  "Saber", "Archer", "Lancer", "Rider", "Caster", "Assassin", "Berserker",
  "Ruler", "Avenger", "AlterEgo", "MoonCancer", "Foreigner", "Pretender", "Shielder",
  "Beast",
];

// 戴冠战一级职阶筛选
const CROWN_CLASS_FILTERS = [
  { value: "all", label: "不限职阶" },
  { value: "saber", label: "剑" },
  { value: "archer", label: "弓" },
  { value: "lancer", label: "枪" },
  { value: "rider", label: "骑" },
  { value: "caster", label: "术" },
  { value: "assassin", label: "杀" },
  { value: "berserker", label: "狂" },
  { value: "ex1", label: "EX1（尺仇月盾）" },
  { value: "ex2", label: "EX2（他批降兽）" },
  { value: "exall", label: "冠位名代战" },
];

const CROWN_CLASS_GROUPS = {
  all: null,
  saber: ["Saber"],
  archer: ["Archer"],
  lancer: ["Lancer"],
  rider: ["Rider"],
  caster: ["Caster"],
  assassin: ["Assassin"],
  berserker: ["Berserker"],
  ex1: ["Ruler", "Avenger", "MoonCancer", "Shielder"],
  ex2: ["AlterEgo", "Foreigner", "Pretender", "Beast", "beastEresh", "unBeastOlgaMarie"],
  // 全EX = EX1 + EX2（游戏里 Extra 是一个职阶，戴冠战按这个口径打时要把两组都算进来）
  exall: [
    "Ruler",
    "Avenger",
    "MoonCancer",
    "Shielder",
    "AlterEgo",
    "Foreigner",
    "Pretender",
    "Beast",
    "beastEresh",
    "unBeastOlgaMarie",
  ],
};

// 职阶筛选弹窗（选择从者 / Box 管理 / 排除管理）里的 EX 快捷组：
// 只包含能在这三处单独筛的 8 个 Extra 职阶；Beast 的其它形态沿用 matchesClassFilter 的 includes("beast") 口径。
const CLASS_FILTER_EX_GROUPS = {
  ex1: ["Ruler", "Avenger", "MoonCancer", "Shielder"],
  ex2: ["AlterEgo", "Foreigner", "Pretender", "Beast"],
};

// ---------------------------------------------------------------------------
// 冠位名额（名单）：2026-12-05 起和「组」脱钩，改成按**单个职阶**
// - 7 个普通职阶各 1 格
// - Extra 8 个职阶各 1 格；其中 beast / beastEresh / unBeast 在界面口径上合并成一个「兽」
// - EX 合计上限：戴冠战 / 冠位名代战 = 4（日服冠位名代战通关后扩到 4 枠）；终章柱子战 = 2
// ---------------------------------------------------------------------------
const CROWN_SLOTS = [
  { key: "saber", label: "剑", classes: ["saber"] },
  { key: "archer", label: "弓", classes: ["archer"] },
  { key: "lancer", label: "枪", classes: ["lancer"] },
  { key: "rider", label: "骑", classes: ["rider"] },
  { key: "caster", label: "术", classes: ["caster"] },
  { key: "assassin", label: "杀", classes: ["assassin"] },
  { key: "berserker", label: "狂", classes: ["berserker"] },
];

const CROWN_EX_SLOTS = [
  { key: "ruler", label: "尺（Ruler）", classes: ["ruler"] },
  { key: "avenger", label: "仇（Avenger）", classes: ["avenger"] },
  { key: "moonCancer", label: "月（MoonCancer）", classes: ["moonCancer"] },
  { key: "shielder", label: "盾（Shielder）", classes: ["shielder"] },
  { key: "alterEgo", label: "他（AlterEgo）", classes: ["alterEgo"] },
  { key: "foreigner", label: "降（Foreigner）", classes: ["foreigner"] },
  { key: "pretender", label: "批（Pretender）", classes: ["pretender"] },
  { key: "beast", label: "兽（Beast）", classes: ["beast", "beastEresh", "unBeastOlgaMarie"] },
];

/** EX 冠位名额上限：crown = 戴冠战 / 冠位名代战；pillar = 终章柱子战 */
const CROWN_EX_LIMIT = { crown: 4, pillar: 2 };

function formatBondNumber(v) {
  const n = Number(v || 0);
  if (!Number.isFinite(n)) return "0";
  return n.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
}

// 本地已下载的牵绊礼装图（equipFace，JP 数据）
const CRAFT_IMAGE_IDS = new Set([
  9401970, 9403520, 9403990, 9404180, 9404310,
  9404360, 9405110, 9405170, 9405710, 9405720,
  9405730, 9406010, 9406200, 9406740, 9407110,
  9407480, 9308100, 9308110, 9308120, 9308130,
  9308140, 9308150, 9308160, 9407740, 9407850,
  9408060, 9408220, 9408390, 9408590, 9408800,
  9408810, 9408820, 9408830, 9408990, 9311310,
  9311320, 9311330, 9311340, 9311350, 9311360,
  9311370, 9311380, 9311390, 9311400, 9311410,
  9311420, 9311430, 9311440, 9311450, 9311460,
  9311470, 9311480, 9311490, 9311500, 9311510,
  9409210, 9409320, 9409490,
]);

const POSITION_LABELS = {
  front_left: "位1",
  front_middle: "位2",
  front_right: "位3",
  back_left: "位4",
  back_middle: "位5",
  back_right: "位6",
};

// 通用牵绊礼装：英灵肖像/英灵逢魔/英灵极点。
// 默认不参与自动搜索；手动放置仍计算。可在礼装选择列表右键切换参与。
const GENERIC_BOND_CRAFT_IDS = [-20, -21, -22];
const GENERIC_BOND_CRAFT_DEFS = [
  {
    id: -20,
    name: "通用英灵肖像",
    rarity: 4,
    cost: 5,
    bonusType: "universal",
    bonusValue: 0,
    flatBonus: 50,
    triggerTraits: [],
    detail: "关卡通关时获得的牵绊值固定 +50（无条件）",
  },
  {
    id: -21,
    name: "通用英灵逢魔",
    rarity: 4,
    cost: 9,
    bonusType: "trait",
    bonusValue: 0.1,
    flatBonus: 0,
    triggerTraits: [["FSNServant"]],
    detail: "关卡通关时获得的〔Fate/stay night从者〕牵绊值提升10%",
  },
  {
    id: -22,
    name: "通用英灵极点",
    rarity: 4,
    cost: 9,
    bonusType: "universal",
    bonusValue: 0.02,
    flatBonus: 0,
    triggerTraits: [],
    detail: "关卡通关时获得的牵绊值提升2%（英灵极点系列通用）",
  },
];

// 通用系列礼装的「自动搜索布置上限」（2026-12-10 用户定）：硬上限 + 默认值。
//   通用5%(-10)：最高 5、默认 5（队里有「迦勒底午茶时光」时引擎自动 -1）
//   通用英灵肖像(-20)：最高 2、默认 1 ｜ 通用英灵逢魔(-21)：最高 1、默认 1
//   通用英灵极点(-22)：最高 6、默认 2
const GENERIC_CRAFT_LIMIT_DEFS = {
  [-10]: { max: 5, def: 5 },
  [-20]: { max: 2, def: 1 },
  [-21]: { max: 1, def: 1 },
  [-22]: { max: 6, def: 2 },
};

// 终章柱子战：资源按"终章那会儿"的池子固定，不随服务器变（2026-11-24 用户定）。
//   从者：包含所罗门（cn459）及之前；
//   礼装：包含迦勒底之人（cn2509）及之前。通用系列三张（肖像 / 逢魔 / 极点）都可用，
//   和别处一样默认"不参与自动搜索"、手动放置照样计分（2026-12-10 用户改：柱子战放开英灵极点）。
const PILLAR_MAX_SERVANT_COLLECTION = 459;
const PILLAR_MAX_CRAFT_COLLECTION = 2509;
// 柱子战里要额外屏蔽的通用礼装：目前没有（保留这个钩子，以后要屏蔽某张通用礼装时加在这里）
const PILLAR_HIDDEN_GENERIC_CRAFT_IDS = [];

// 常用 trait key -> 中文显示（先用本地 Chaldea 生成的完整映射，再用常用项覆盖成更简短的名称）
const TRAIT_LABELS = Object.assign({}, window.TRAIT_NAMES || {}, {
  alignmentGood: "善",
  alignmentEvil: "恶",
  alignmentLawful: "秩序",
  alignmentChaotic: "混沌",
  alignmentNeutral: "中立",
  attributeEarth: "地属性",
  attributeSky: "天属性",
  attributeStar: "星属性",
  attributeMan: "人属性",
  attributeBeast: "兽属性",
  genderMale: "男性",
  genderFemale: "女性",
  genderUnknown: "性别不明",
  classSaber: "剑阶",
  classArcher: "弓阶",
  classLancer: "枪阶",
  classRider: "骑阶",
  classCaster: "术阶",
  classAssassin: "杀阶",
  classBerserker: "狂阶",
  classRuler: "裁定者",
  classAvenger: "复仇者",
  classAlterEgo: "Alterego",
  classMoonCancer: "MoonCancer",
  classForeigner: "降临者",
  classPretender: "Pretender",
  classShielder: "盾阶",
  classBeast: "Beast",
  beast: "Beast",
  beastEresh: "Beast",
  unBeastOlgaMarie: "Beast",
  servant: "从者",
  humanoid: "人型",
  hominidaeServant: "人科从者",
  demonicBeastServant: "魔兽型从者",
  havingAnimalsCharacteristics: "兽科",
  canBeInBattle: "可战斗",
  fiveStarServant: "5星从者",
  fourStarServant: "4星从者",
  threeStarServant: "3星从者",
  dragon: "龙",
  king: "王",
  riding: "骑乘",
  saberface: "Saber脸",
  arthur: "亚瑟",
  knightsOfTheRound: "圆桌骑士",
  skyOrEarthServant: "天或地从者",
  skyOrEarthExceptPseudoAndDemiServant: "天或地（除拟似/亚从者）",
  livingHuman: "活在当下的人类",
  hasCostume: "拥有灵衣之人",
  FSNServant: "FSN从者",
  weakToEnumaElish: "对Enuma Elish弱点",
});

// ---- 自定义礼装「选特性」面板的分组（2026-12-01）----
// 之前是一个输入框 + 浏览器原生 datalist：341 条特性（职阶 / buff / 敌人 / 场地全混在一起）
// 按中文名排序，点输入框还不弹，同名项也分不清是哪一条。现在按 key 前缀归类（不手写清单，
// 数据里加了新特性也会自动落到对应组），面板里带中文名 + 原始 key，可搜索。
const TRAIT_GROUP_ORDER = ["职阶", "副属性", "属性", "性别", "星级", "从者特性", "场地", "Buff / 状态", "敌人 / 卡牌"];
// 不搜关键词时默认展开的组：牵绊礼装的条件基本只落在这几类里，其余按需「显示全部」
const TRAIT_DEFAULT_GROUPS = ["职阶", "副属性", "属性", "性别", "星级", "从者特性"];
const TRAIT_GROUP_RULES = [
  [/^class/i, "职阶"],
  [/^attribute/i, "副属性"],
  [/^alignment/i, "属性"],
  [/^gender/i, "性别"],
  [/StarServant$/, "星级"],
  [/^field/i, "场地"],
  [/^(buff|skillSeal)/i, "Buff / 状态"],
  [/^(enemy|attack|card|criticalHit|aoeNP|stNP|instantDeath|forceInstantDeath|demeritFunction|extraBuff|takeruDummyTrait)/i, "敌人 / 卡牌"],
];
function traitGroupOf(key) {
  for (const [re, title] of TRAIT_GROUP_RULES) if (re.test(key)) return title;
  return "从者特性";
}

// 默认第 3 个位置（front_right）为助战位
function makeSlots() {
  return Array.from({ length: 6 }, (_, i) => ({
    servantId: null,
    craftId: null,
    secondCraftId: null,
    isSupport: i === 2,
    stage: null,
    isCrown: false,
  }));
}

/**
 * 手册文本里的行内标记（目前只支持 **加粗**）→ 安全的 HTML。
 * 先转义再插入自己的 <b>，所以不会因为手册内容而注入标签。
 */
function manualInlineHtml(text) {
  const escaped = String(text == null ? "" : text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return escaped.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
}

/**
 * 把「使用说明」的纯文本切成 章节 → 行块，供界面阅读用（够用即可，不做完整 Markdown）。
 * 文本来源：window.FGO_MANUAL_TEXT（由 scripts/make_manual_js.mjs 从 使用说明.txt 生成）。
 */
function parseManual(raw) {
  const CHAPTER = /^[一二三四五六七八九十百]+、/;
  const SEPARATOR = /^[─—\-=]{4,}$/;
  const sections = [];
  let cur = null;
  for (const rawLine of String(raw || "").replace(/\r\n/g, "\n").split("\n")) {
    const line = rawLine.replace(/\s+$/, "");
    const text = line.trim();
    if (SEPARATOR.test(text)) continue;
    if (!text) {
      if (cur && cur.blocks.length) cur.blocks.push({ kind: "gap", text: "" });
      continue;
    }
    if (CHAPTER.test(text)) {
      cur = { title: text, blocks: [] };
      sections.push(cur);
      continue;
    }
    if (!cur) {
      cur = { title: "使用说明", blocks: [] };
      sections.push(cur);
    }
    const depth = Math.min(1, Math.floor((line.length - line.trimStart().length) / 2));
    let kind = "text";
    let body = text;
    if (/^【.+】$/.test(text)) {
      kind = "sub";
    } else if (/^[·•]\s*/.test(text)) {
      kind = "bullet";
      body = text.replace(/^[·•]\s*/, "");
    } else if (/^[-*]\s+/.test(text)) {
      kind = "bullet";
      body = text.replace(/^[-*]\s+/, "");
    } else if (/^\d+[).、]\s*/.test(text) || /^[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮]/.test(text)) {
      kind = "bullet";
    }
    cur.blocks.push({ kind, text: body, depth });
  }
  for (const s of sections) {
    while (s.blocks.length && s.blocks[s.blocks.length - 1].kind === "gap") s.blocks.pop();
  }
  return sections.filter((s) => s.blocks.length);
}

const App = {
  data() {
    return {
      loading: true,
      error: "",
      info: null,
      costumeNames: {},
      costumeKinds: {}, // 灵衣类型：costumeId → "normal" | "simple"
      avatarBroken: [],
      localAvatars: {}, // 运行时补下来的头像（id -> data URL）
      avatarTried: {}, // 已经尝试补过的 id（避免反复请求）
      avatarOverrides: {}, // 从者单独指定的头像（id -> "1".."4" / "costume_<id>"），缺省跟随全局
      bondStateOverrides: {}, // 从者单独指定的满绊判定（id -> "max" | "notMax"）；缺省跟随等级和全局
      avatarVariantUrls: {}, // 已读取的头像变体 data URL（`${id}:${variant}` -> data URL）
      avatarVariantFailed: {}, // 当前静态数据里还没下载到的变体（避免反复请求）
      avatarVariantRequestSeq: 0,
      avatarExpansion: {
        available: false,
        downloading: false,
        installed: false,
        total: 0,
        downloaded: 0,
        bytes: 0,
        failed: 0,
        error: "",
      },
      localCraftFaces: {}, // 运行时补下来的牵绊礼装卡面（id -> data URL）
      craftFaceBroken: [], // 包内没有、也没下到的卡面 id（避免反复 404）
      craftFaceTried: {}, // 已经尝试补过的礼装 id
      diagLogText: "", // 诊断日志（宿主提供 getDiagnosticLog 时才用）
      diagLogLines: 0,
      diagLogLoaded: false,
      diagLogNote: "",
      servants: [],
      // 同分替补重算个体数值用：从者 id -> { 形态键: [特性...] }（懒加载 + 缓存）
      servantForms: {},
      servantFormsLoading: {},
      bondCrafts: [],
      otherCrafts: [],
      allCrafts: [],
      box: {}, // id -> {checked, stage, maxBond, switch1, switch2, personalBonus}
      boxFilter: { keyword: "", class: [], rarity: "all", owned: "all", maxBond: "all" },
      batchBonus: 0,
      slots: makeSlots(),
      dragState: { type: null, slotIndex: null, craftIndex: null },
      dragOverSlot: null,
      dragOverCraft: null,
      mode: "normal",
      serverRegion: "jp",
      cnUnavailableCraftIds: [],
      // 简中服尚未实装的可玩从者：简中模式下要从候选池里剔除（日服照常）
      cnUnavailableServantIds: [],
      genericParticipatingCraftIds: [],
  // 通用礼装的自动布置上限（存用户改过的项；没存的键按默认值算）
  genericCraftLimits: {},
  // 「自动搜索布置上限」输入窗（礼装右键菜单 → 自动搜索布置上限…）
  craftLimitDialog: { visible: false, craftId: null, craftName: "", max: 0, value: 0, error: "" },
      nonParticipatingCraftIds: [],
      customCrafts: [],
      customModalVisible: false,
      customEditing: null,
      customDraft: null,
      customTraitInputs: [],
      // 自定义礼装「选特性」面板：哪一组的列表开着（null = 都收起）；是否显示冷门类别
      customTraitPicker: null,
      customTraitPickerPos: null,
      customTraitAll: false,
      crownClass: "all",
      // 冠位名单（账号级）：默认冠位 + 保送进池 + 一致性提示，见 任务-终章柱子战牵绊加成.md §9.4
      crownServantIds: [],
      // 终章柱子战单独一张冠位名单（EX 只有 2 格；与戴冠战那份互不覆盖）
      pillarCrownServantIds: [],
      // 主表 / 柱子战冻结快照两份数据源（2026-12-05）；切模式时在两者之间换
      liveData: null,
      pillarData: null,
      // 名单弹窗正在编辑哪一份：crown（戴冠战 / 冠位名代战）| pillar（终章柱子战）
      crownRosterScope: "crown",
      // 名单成员被程序自动挑进队伍时也算冠位（2026-11-01，见任务文档 §10.11）。默认开，可关。
      crownAutoServants: (() => {
        try {
          return localStorage.getItem("fgoBondApp.crownAutoServants") !== "0";
        } catch (_) {
          return true;
        }
      })(),
      crownRosterVisible: false,
      crownRosterKeyword: "",
      crownRosterError: "",
      baseBond: 0,
      // 排序口径（= 搜索目标）：默认按倍率；选了"按点数"且填了基础牵绊才按点数
      sortMode: "multiplier",
      costLimit: 116,
      strategy: "total_max",
      qualityMode: "balanced",
      // 超级模式（扩大覆盖版）：0 = 关闭；2.5 / 5 / 10 = 覆盖倍数。
      // 开启后"计算档位 / 结果完整度 / 邻域"由它接管（固定走最大覆盖、不设时间上限）。
      superLevel: 0,
      superProgress: null,
      superStopping: false,
      superPartial: false,
      targetServantId: null,
      targetServantKeyword: "",
      overlay: { visible: false, slotIndex: null, target: "servant", craftIndex: 0, keyword: "", classFilter: [], rarityFilter: "all", ownedOnly: true, craftType: "bond", sortBy: "collectionNo", sortOrder: "desc" },
      boxModalVisible: false,
      // Box 管理里的「恢复Box默认 / 导入抓包数据」确认框：是否同时恢复从者单独设置（默认不勾）
      boxResetPrompt: { visible: false, kind: "", includeOverrides: false },
      captureResetOverridesOnImport: false,
      exclusionModalVisible: false,
      exclusionTab: "servant",
      exclusionKeyword: "",
      exclusionClass: [],
      exclusionRarity: "all",
      exclusionMaxBond: "all",
      exclusionSortBy: "collectionNo",
      exclusionSortOrder: "desc",
      exclusionCraftKeyword: "",
      excludedServants: [],
      excludedCrafts: [],
      batchModalVisible: false,
      batchSelectedServants: [],
      // 按住滑动批量选择（仅电脑端鼠标）的"预览状态"：id(字符串) -> 目标状态
      // 拖动过程中只改这里，松手才一次性提交，避免列表被筛选条件抽走导致选中范围错乱
      dragSelectPending: {},
      eventBondBonuses: [],
      selectedEventId: null,
      batchImportMessage: "",
      teamModalVisible: false,
      contextMenu: { visible: false, x: 0, y: 0, slotIndex: null, target: null, result: null, member: null },
      hover: { visible: false, x: 0, y: 0, text: "" },
      servantDetail: { visible: false, servantId: null, slotIndex: null },
      servantDetailEventId: "",
      servantAttr: { visible: false, servantId: null, stage: "fourth", rows: [], loading: false },
      presets: [],
      presetModalVisible: false,
      // 预设改名：正在改哪一条（id）、草稿名（回车/失焦保存，Esc 取消）
      renamingPresetId: null,
      renameDraft: "",
      presetSaveVisible: false,
      presetName: "",
      // 「同时保存本次结果」（默认勾上，2026-10-14 用户定）：有结果才显示这个勾选框
      presetSaveWithResult: true,
      // 最近一次计算的完整快照（用于"保存计算结果"）；打开存档结果时也会指向它
      lastResultSnapshot: null,
      // 当前结果区显示的是"库里的存档结果"时记下来（时间 / 数据版本），用于提示与版本对比
      loadedResultInfo: null,
      // 多账号（一个账号 = 一套 Box + 一套排除列表）
      accounts: [],
      activeAccountId: null,
      accountBusy: false,
      accountModalVisible: false,
      accountError: "",
      newAccountName: "",
      newAccountCopyFromCurrent: false,
      accountEditingId: null,
      accountEditingName: "",
      calculating: false,
      progress: "",
      results: [],
      totalCandidates: 0,
      verificationMode: "repro",
      verificationTokens: [],
      verificationTokensFull: [],
      verificationCopied: false,
      settingsVisible: false,
      // 使用说明（应用内阅读；内容来自 renderer/manual.js ← 使用说明.txt）
      manualVisible: false,
      manualActive: 0,
      // PC 端：左上角「设置 ▾」下拉（安卓没有系统菜单，仍用工具栏「设置」按钮开全部分区）
      settingsMenuOpen: false,
      // 当前打开的是哪一区：all（安卓）/ calc 计算设置 / display 结果显示设置 / diag 诊断日志
      settingsSection: "all",
    // 个人数据导入中（按钮置灰，避免连点）
    personalImportBusy: false,
    // 引擎外壳（高级设置，仅桌面）：需重启生效
    engineIsolation: false,
    engineIsolationActive: false,
    engineIsolationBusy: false,
    engineIsolationNote: "",
      // 邻域优化档位（v0.1.14 新增）：算完后把靠前队伍互相"换人"再算，捞"混血"更优解。
      // off / standard / deep；跟随队伍预设一起保存与加载。
      neighborhood: "standard",
      resultSettings: {
        // 结果完整度（原名「搜索顺序」，2026-10-07 改名；字段名沿用 searchOrder 以兼容老预设）：
        // 只决定"要不要多跑一趟礼装优先覆盖"——
        //   craft   —— 更全（默认）：多跑一趟（约 +15%），能多出"几个人一起吃同一批礼装"的队伍
        //   servant —— 更快：不跑那趟，常规最优解都在、第 1 名不变
        searchOrder: "craft",
        autoExpandFirst: false,
        showSearchStats: false,
        showBonusFormula: false,
        showServantClass: false,
        // 从者头像默认显示哪一阶段："1"~"4" 或 "latest"（最新普通灵衣，忽略简易；没有普通灵衣时用第 4 阶段）
        avatarStage: "1",
        hideEmptyCraftSlots: false,
        hideSupport: false,
        compareMode: false,
        feedbackMode: "brief",
        pageSize: 50,
        // 结果条数同时也是引擎的"搜索止损线"：条数越多，剪枝越晚生效、算得越慢 → 默认 200
        resultTopN: 200,
        // 活动从者优先（2026-10-14 新增）：把"个人加成不足 50%"的从者也一并优先纳入。
        // 个人加成 ≥50% 的从者**始终**优先纳入，与此开关无关（引擎侧规则）。
        eventPriority: false,
        // 「全部视为非满绊」（2026-10-14 新增，玩家需求）：为"该给谁喂梦火"服务。
        // 打开后所有从者都按"还能继续涨"算（= 引擎的「自身参与收益」一律为真）；
        // 「15 级以上的全队 +25%」按等级照常给，**不受这个开关影响**。
        ignoreMaxBond: false,
        // 显示「距离牵绊升级还剩多少牵绊点数」以及结果里的「还差多少把」（默认开）
        showBondRemainBattles: true,
        // 牵绊场次累计方式：默认 false=0~9 级累计到 10 级；true=改为 0~9 级累计（0~8 级累计到 9 级，9 级起按下一级升级）
        bondRemainToNine: false,
        // 编队记忆（v0.3.8）：按「账号 × 模式」记住当前编成，切模式 / 切账号 / 重启后自动恢复。
        // 存在数据库里（user_team_memory），不是 localStorage —— 换机器时能跟着个人数据一起导出。
        rememberTeamByMode: true,
        // 切模式时清空当前结果（v0.3.8，默认开 = 老行为；关掉则保留，方便两种模式对照着看）
        clearResultsOnModeSwitch: true,
        // 同分礼装替换（v0.3.8，默认关）：结果卡里标出"这一格换成别的礼装也同分"。
        // 只在最终输出行上算一次，约 +1 秒；关着时引擎整段跳过。
        craftAlternatives: false,
      },
      compareSelectedRanks: [],
      compareVisible: false,
      lastSearchStats: null,
      expandedResult: null,
      // 同分可替换阵容：rank → 选中的条目下标（0 = 引擎给的那一支）
      sameScoreChoice: {},
      // 同分下拉里"展开全部"的状态：rank → true（默认只列前 20 支）
      sameScoreExpanded: {},
      // 当前展开了"同分"下拉的方案序号
      expandedSameScore: null,
      // 同分礼装（单格替换）：rank → { "位置#0/1": 礼装 id }；以及当前展开的礼装下拉
      craftOverride: {},
      craftAltOpen: null,
      // 结果详情的牵绊模拟：rank → { runs: 已写回 Box 的模拟把数, before: 模拟前各成员牵绊快照（撤销用） }
      bondSimInput: 1,
      bondSimulation: {},
      simpleExcludedServants: [],
      currentPage: 1,
      pageSize: 50,
      resultInfo: { visible: false, mode: "", title: "", subtitle: "", rows: [] },
      updateModalVisible: false,
      updateRunning: false,
      updateTitle: "更新数据",
      updateItems: [],
      updateResult: null,
      updateError: "",
      // 版本与更新信息（点左上角标题进入）：只查版本号，不下载
      appUpdate: null,
      appUpdateChecking: false,
      appUpdateError: "",
      // 启动时自动检测到新版本后的提醒弹窗（与「版本与更新信息」里的手动检查结果分开，互不干扰）
      updateNoticeInfo: null,
      updateNoticeVisible: false,
      // 更新日志（从 GitHub Releases 远端获取；只显示每版的更新内容）
      changelogVisible: false,
      changelogLoading: false,
      changelogError: "",
      changelogReleases: [],
    };
  },
  computed: {
    /** 超级模式是否开启（覆盖倍数 > 1） */
    superOn() {
      return Number(this.superLevel) > 1;
    },
    /**
     * 是否处于"有冠位"的模式：戴冠战 或 终章柱子战。
     * 这两种模式共享冠位第二礼装位、冠位名单、第二礼装位的 Cost 0 口径；
     * 差别只在职阶筛选与玛修主线加成（柱子战不限职阶、按"队里有玛修"自动 +20%）。
     */
    crownModeOn() {
      return this.mode === "crown" || this.mode === "pillar";
    },
    /** 玛修（800100）当前是否在编成里（玩家位；助战位不算 —— 借来的玛修不给这个加成） */
    mashInTeam() {
      return (this.slots || []).some((s) => !s.isSupport && Number(s.servantId) === 800100);
    },
    /** 冠位名单里但当前 Box 没勾的从者（一致性提示用；只看当前模式对应的那份名单） */
    crownMissingFromBox() {
      const out = [];
      for (const id of this.crownRosterForMode(this.mode)) {
        const b = this.box && this.box[id];
        if (!b || !b.checked) {
          const s = this.servantMap && this.servantMap[id];
          out.push({ id: Number(id), name: s ? s.name : String(id) });
        }
      }
      return out;
    },
    /** 使用说明的章节（内容来自 renderer/manual.js，由 使用说明.txt 生成） */
    manualSections() {
      return parseManual(typeof window !== "undefined" ? window.FGO_MANUAL_TEXT : "");
    },
    /** 简中服未实装从者的 id 集合（日服模式下为空集，等于不生效） */
    cnUnavailableServantSet() {
      if (this.serverRegion !== "cn") return new Set();
      return new Set((this.cnUnavailableServantIds || []).map(Number));
    },
    /**
     * 资源侧口径：柱子战不看服务器（资源用随包那份**简中服冻结快照**，按「所罗门 / 迦勒底之人」裁面），
     * 且要传 `jp` 给引擎——否则简中服「未实装」名单里的所罗门会被剔掉。
     */
    effectiveServerRegion() {
      return this.mode === "pillar" ? "jp" : this.serverRegion;
    },
    /**
     * 特性侧口径：柱子战读那张**简中服冻结特性表**（`pillar`），
     * 与数据更新脱钩；其余模式跟服务器走。
     */
    traitServerRegion() {
      return this.mode === "pillar" ? "pillar" : this.serverRegion;
    },
    /**
     * 柱子战要排除出自动计算的礼装 id：晚于「迦勒底之人」的牵绊礼装。
     * 从者侧靠 visibleServants() 只给到所罗门为止，Box 里不会出现更晚的人。
     */
    pillarExcludedCraftIds() {
      if (this.mode !== "pillar") return [];
      const out = [];
      for (const c of this.bondCrafts || []) {
        if (Number(c.collectionNo ?? 0) > PILLAR_MAX_CRAFT_COLLECTION) out.push(Number(c.id));
      }
      for (const cid of PILLAR_HIDDEN_GENERIC_CRAFT_IDS) out.push(Number(cid));
      return out;
    },
    /** 当前服务器下可见的从者（简中模式会隐藏简中服尚未实装的那些；柱子战只到所罗门） */
    visibleServants() {
      if (this.mode === "pillar") {
        return this.servants.filter(
          (s) =>
            Number(s.collectionNo ?? 0) > 0
            && Number(s.collectionNo ?? 0) <= PILLAR_MAX_SERVANT_COLLECTION,
        );
      }
      const hidden = this.cnUnavailableServantSet;
      if (!hidden.size) return this.servants;
      return this.servants.filter((s) => !hidden.has(Number(s.id)));
    },
    ownedServants() {
      return this.visibleServants.filter((s) => this.box[s.id] && this.box[s.id].checked);
    },
    universal5Craft() {
      return {
        id: -10,
        name: "通用5%",
        rarity: 5,
        cost: 12,
        bonusType: "universal",
        bonusValue: 0.05,
        supportBonus: 0,
        isBondCe: true,
        isEventLimited: false,
        craftType: "bond",
        detail: "关卡通关时获得的牵绊点数提升5%（可重复布置）",
      };
    },
    meaningfulBondCrafts() {
      // 只保留有意义的牵绊礼装：排除活动限定、排除满破2.5%及以下、排除英灵逢魔系列；
      // 普通 5% 通用礼装合并为一个可重复的“通用5%”。
      const pillar = this.mode === "pillar";
      const actual = this.bondCrafts.filter(
        (c) =>
          !c.isEventLimited &&
          (c.bonusValue || 0) > 0.025 &&
          !String(c.name || "").includes("英灵逢魔") &&
          !this.isGenericUniversal5Actual(c) &&
          !this.isCnUnavailableCraft(c) &&
          // 柱子战：礼装只到「迦勒底之人」为止
          (!pillar || Number(c.collectionNo ?? 0) <= PILLAR_MAX_CRAFT_COLLECTION)
      );
      // 自定义牵绊礼装直接并入可选库，不再做 2.5% 门槛/合并通用5%处理
      const custom = this.enabledCustomBondCrafts.filter(
        (c) => c.id !== -10 && !this.isGenericUniversal5Actual(c)
      );
      // 柱子战：通用系列按 PILLAR_HIDDEN_GENERIC_CRAFT_IDS 过滤（目前为空 = 三张通用都能用）
      const generic = pillar
        ? this.genericBondCrafts.filter((c) => !PILLAR_HIDDEN_GENERIC_CRAFT_IDS.includes(Number(c.id)))
        : this.genericBondCrafts;
      return [this.universal5Craft, ...actual, ...custom, ...generic];
    },
    otherCraftOptions() {
      const synthetic = [
        { id: 0, name: "没有（无礼装）", rarity: 0, cost: 0, detail: "不装备礼装" },
        { id: -1, name: "其他礼装(1★)", rarity: 1, cost: 1, detail: "无牵绊加成，仅占 Cost 1" },
        { id: -2, name: "其他礼装(2★)", rarity: 2, cost: 3, detail: "无牵绊加成，仅占 Cost 3" },
        { id: -3, name: "其他礼装(3★)", rarity: 3, cost: 5, detail: "无牵绊加成，仅占 Cost 5" },
        { id: -4, name: "其他礼装(4★)", rarity: 4, cost: 9, detail: "无牵绊加成，仅占 Cost 9" },
        { id: -5, name: "其他礼装(5★)", rarity: 5, cost: 12, detail: "无牵绊加成，仅占 Cost 12" },
      ];
      return [...synthetic, ...this.enabledCustomOtherCrafts];
    },
    enabledCustomBondCrafts() {
      return (this.customCrafts || [])
        .filter((c) => c.craftType === "bond" && c.enabled)
        .map((c) => this.customToCraft(c));
    },
    enabledCustomOtherCrafts() {
      return (this.customCrafts || [])
        .filter((c) => c.craftType === "other" && c.enabled)
        .map((c) => this.customToCraft(c));
    },
    genericBondCrafts() {
      return GENERIC_BOND_CRAFT_DEFS.map((def) => ({
        id: def.id,
        name: def.name,
        rarity: def.rarity,
        cost: def.cost,
        bonusType: def.bonusType,
        bonusValue: def.bonusValue,
        supportBonus: 0,
        triggerTraitsJson: JSON.stringify(def.triggerTraits || []),
        detail: def.detail,
        isBondCe: true,
        isEventLimited: false,
        craftType: "bond",
        flatBonus: def.flatBonus || 0,
        repeatable: false,
        isCustom: false,
        isGenericCraft: true,
        genericId: def.id,
      }));
    },
    genericParticipatingSet() {
      return new Set((this.genericParticipatingCraftIds || []).map(Number));
    },
    nonParticipatingCraftSet() {
      return new Set((this.nonParticipatingCraftIds || []).map(Number));
    },
    /** 自定义礼装「选特性」面板的全部候选（分组 + 中文名 + 原始 key） */
    traitPickerCatalog() {
      return Object.keys(TRAIT_LABELS).map((key) => ({
        key,
        label: TRAIT_LABELS[key],
        group: traitGroupOf(key),
      }));
    },
    avatarMissingSet() {
      return new Set(this.avatarBroken.map(String));
    },
    servantMap() {
      const m = {};
      this.servants.forEach((s) => (m[s.id] = s));
      return m;
    },
    craftMap() {
      const m = {};
      this.allCrafts.forEach((c) => (m[c.id] = c));
      return m;
    },
    costUsed() {
      let total = 0;
      for (const slot of this.slots) {
        if (slot.isSupport) continue;
        if (slot.servantId !== null) total += this.servantCostOf(slot.servantId);
        const c = this.slotCraft(slot);
        if (c) total += c.cost || 0;
      }
      return total;
    },
    fixedCount() {
      return this.slots.filter((s) => s.servantId !== null && !s.isSupport).length;
    },
    supportCount() {
      return this.slots.filter((s) => s.isSupport).length;
    },
    freeCount() {
      return this.slots.filter((s) => !s.isSupport && s.servantId === null).length;
    },
    crownCount() {
      return this.crownModeOn ? this.slots.filter((s) => s.isCrown).length : 0;
    },
    activeVerificationTokens() {
      return this.verificationMode === "full" ? this.verificationTokensFull : this.verificationTokens;
    },
    compareResults() {
      const wanted = this.compareSelectedRanks || [];
      return wanted.map((rank) => this.results.find((r) => r.rank === rank)).filter(Boolean);
    },
    /** 右键菜单当前指向的那张礼装（模板里按属性用；是方法会被 Vue 当成函数对象，导致判断恒 false） */
    craftForMenu() {
      const cid = this.contextMenu && this.contextMenu.craftId;
      if (cid === null || cid === undefined) return null;
      return this.craftById(cid) || null;
    },
    overlayItems() {
      if (this.overlay.target === "servant") {
        const kw = this.overlay.keyword.toLowerCase();
        const isSupportSlot = this.overlay.slotIndex !== null && this.slots[this.overlay.slotIndex] && this.slots[this.overlay.slotIndex].isSupport;
        const crownGroup = this.mode === "crown" ? this.crownClass : "all";
        // 助战从者可选择所有已收录角色（不限于自己 Box）；
        // 简中模式下同样要排除简中服尚未实装的从者
        const source = isSupportSlot ? this.visibleServants : this.ownedServants;
        return this.sortServantList(
          source.filter((s) => {
            if (kw && !s.name.toLowerCase().includes(kw)) return false;
            if (!this.matchesClassFilter(s.class, this.overlay.classFilter)) return false;
            if (!this.matchesCrownClassFilter(s.class, crownGroup)) return false;
            if (this.overlay.rarityFilter !== "all" && Number(s.rarity) !== Number(this.overlay.rarityFilter)) return false;
            return true;
          }),
          this.overlay.sortBy,
          this.overlay.sortOrder
        );
      }
      // 礼装
      const kw = this.overlay.keyword.toLowerCase();
      if (this.overlay.craftType === "bond") {
        const isSupportSlot = this.overlay.slotIndex !== null && this.slots[this.overlay.slotIndex] && this.slots[this.overlay.slotIndex].isSupport;
        return this.meaningfulBondCrafts.filter((c) => {
          if (kw && !c.name.toLowerCase().includes(kw)) return false;
          // 迦勒底午茶时光等“助战加成礼装”只允许出现在助战位
          if (!isSupportSlot && Number(c.supportBonus || 0) > 0) return false;
          return true;
        });
      }
      // 其他礼装只显示 6 个抽象选项：无/1★~5★
      return this.otherCraftOptions.filter((c) => !kw || c.name.toLowerCase().includes(kw));
    },
    boxGridServants() {
      return this.filteredBoxServants().slice().sort((a, b) => b.collectionNo - a.collectionNo);
    },
    targetServantCandidates() {
      const kw = this.targetServantKeyword.trim().toLowerCase();
      return this.ownedServants
        .filter((s) => !kw || s.name.toLowerCase().includes(kw))
        .slice()
        .sort((a, b) => b.collectionNo - a.collectionNo);
    },
    eventBondEvents() {
      return (this.eventBondBonuses || [])
        .slice()
        .sort((a, b) => ((b.startedAt || 0) - (a.startedAt || 0)) || ((b.eventId || 0) - (a.eventId || 0)));
    },
    excludedServantSet() {
      return new Set(this.excludedServants.map(Number));
    },
    excludedCraftSet() {
      return new Set(this.excludedCrafts.map(Number));
    },
    cnUnavailableCraftSet() {
      return new Set((this.cnUnavailableCraftIds || []).map(Number));
    },
    filteredExclusionServants() {
      const kw = this.exclusionKeyword.trim().toLowerCase();
      return this.sortServantList(
        this.ownedServants.filter((s) => {
          if (kw && !s.name.toLowerCase().includes(kw)) return false;
          if (!this.matchesClassFilter(s.class, this.exclusionClass)) return false;
          if (this.exclusionRarity !== "all" && Number(s.rarity) !== Number(this.exclusionRarity)) return false;
          const b = this.box[s.id];
          if (this.exclusionMaxBond === "max" && !this.bondAtCap(b)) return false;
          if (this.exclusionMaxBond === "notMax" && this.bondAtCap(b)) return false;
          return true;
        }),
        this.exclusionSortBy,
        this.exclusionSortOrder
      );
    },
    filteredExclusionCrafts() {
      const kw = this.exclusionCraftKeyword.trim().toLowerCase();
      return this.meaningfulBondCrafts.filter((c) => !kw || c.name.toLowerCase().includes(kw));
    },
    simpleExcludedSet() {
      return new Set(this.simpleExcludedServants.map(Number));
    },
    /**
     * 本次显示结果所用的冠位口径快照（存档结果里自带的 request）。
     * 同分替补从来只带位置→从者/礼装，不带冠位标记；若沿用本行原阵容的 isCrown，
     * 换了冠位名单成员后就会出现「不该是冠位的带冠位 / 非冠位却有两个礼装」。
     */
    resultCrownSpec() {
      const p = this.lastResultSnapshot && this.lastResultSnapshot.payload;
      if (!p) return null;
      return {
        positions: new Set((p.crownPositions || []).map(String)),
        roster: new Set((p.crownServantIds || []).map(Number)),
        auto: !!p.crownAutoServants,
      };
    },
    /** 同分替补列表的原始缓存（按 rank）：模板一次渲染会多次询问，避免反复扫描整张表 */
    sameScoreRawCache() {
      const cache = new Map();
      for (const r of this.results || []) {
        const list = r && Array.isArray(r.sameScoreTeams) ? r.sameScoreTeams : [];
        cache.set(Number(r && r.rank), list.filter((a) => a && Array.isArray(a.servantIds)));
      }
      return cache;
    },
    /** 简易排除后的同分列表缓存：排除名单或结果没变时只算一次 */
    sameScoreFilterCache() {
      const cache = new Map();
      if (!this.simpleExcludedServants.length) return cache;
      const ex = this.simpleExcludedSet;
      for (const r of this.results || []) {
        const raw = this.sameScoreList(r);
        cache.set(Number(r.rank), raw.filter((a) => !(a.servantIds || []).some((sid) => ex.has(Number(sid)))));
      }
      return cache;
    },
    filteredResults() {
      if (!this.simpleExcludedServants.length) return this.results;
      // ⚠️ 2026-10-16 修：不能只看本行头部那支队 —— 它的同分替补里可能还有干净的，
      // 那种行要留下（显示时自动换成干净的那支）；全被排除才整行藏掉。
      return this.results.filter((r) => this.rowSurvivesSimpleExclusion(r));
    },
    totalPages() {
      return Math.max(1, Math.ceil(this.filteredResults.length / this.pageSize));
    },
    pagedResults() {
      const start = (this.currentPage - 1) * this.pageSize;
      return this.filteredResults.slice(start, start + this.pageSize);
    },
  },
  async created() {
    // 系统原生下拉框（<select>）在 Electron 上偶发"弹不出来"→ 换成界面内浮层（见 installSelectShim）
    this.installSelectShim();
    this.installModalBackdropGuard();
    // Android 原生 MainActivity 的返回键回调会调用它；返回 false 才允许系统退出
    window.__fgoHandleAndroidBack = () => this.handleAndroidBack();
    try {
      const [info, servants, bondCrafts, allCrafts, customCrafts, userBox, presets, costumeNames, costumeKinds, exclusions, accountInfo, crown, pillarCrown] = await Promise.all([
        window.fgo.getAppInfo(),
        window.fgo.listServants(),
        window.fgo.listBondCrafts(),
        window.fgo.listAllCrafts(),
        window.fgo.listCustomCrafts(),
        window.fgo.getUserBox(),
        window.fgo.listUserTeams(),
        window.fgo.getCostumeNames(),
        window.fgo.getCostumeKinds(),
        window.fgo.getExclusions(),
        window.fgo.listAccounts(),
        window.fgo.getCrownServants(),
        window.fgo.getPillarCrownServants(),
      ]);
      this.info = info;
      this.accounts = (accountInfo && accountInfo.accounts) || [];
      this.activeAccountId = (accountInfo && accountInfo.activeId) || null;
      this.serverRegion = (info && info.serverRegion) || "jp";
      this.cnUnavailableCraftIds = (info && info.cnUnavailableBondCeIds) || [];
      this.cnUnavailableServantIds = (info && info.cnUnavailableServantIds) || [];
      this.genericParticipatingCraftIds = (info && info.genericParticipatingCraftIds) || [];
      this.genericCraftLimits = (info && info.genericCraftLimits) || {};
      this.nonParticipatingCraftIds = (info && info.nonParticipatingCraftIds) || [];
      this.costumeNames = costumeNames || {};
      this.costumeKinds = costumeKinds || {};
      this.excludedServants = (exclusions && exclusions.servants) || [];
      this.excludedCrafts = (exclusions && exclusions.crafts) || [];
      this.crownServantIds = (crown && crown.servants) || [];
      this.pillarCrownServantIds = (pillarCrown && pillarCrown.servants) || [];
      // 主表那份留底；柱子战模式下换成冻结快照（见 applyModeDataSource）
      this.customCrafts = customCrafts || [];
      this.liveData = { servants: servants || [], bondCrafts: bondCrafts || [], allCrafts: allCrafts || [] };
      await this.applyModeDataSource();
      this.presets = presets || [];
      this.otherCrafts = (this.allCrafts || []).filter((c) => c.craftType === "other");

      this.applyBoxRows(userBox);

      try {
        const rawSettings = localStorage.getItem("fgoBondApp.resultSettings"); // platform-ok 纯 UI 偏好：Electron 与安卓 WebView 都支持 localStorage，且已 try/catch 兜底
        if (rawSettings) {
          this.resultSettings = Object.assign({}, this.resultSettings, JSON.parse(rawSettings));
        }
      } catch (_) {
        // 损坏的本地设置忽略即可
      }
      this.pageSize = Number(this.resultSettings.pageSize) || 50;
      this.loadServantOverrides();
      this.resultSettings.avatarStage = this.normalizeAvatarStageChoice(this.resultSettings.avatarStage);
      // 头像扩展是否已下载决定阶段下拉是否可用；未下载时会把非第 1 阶段的选择放回默认。
      await this.loadAvatarExpansionStatus();

      window.fgo.onEngineProgress((data) => {
        const msg = data.message || "";
        if (this.updateRunning) {
          this.handleUpdateProgress(msg);
          return;
        }
        // 超级模式的机读进度：`[progress] [super] {"processed":…,"elapsed":…}`
        const m = /\[super\]\s*(\{.*\})\s*$/.exec(msg);
        if (m) {
          try {
            this.superProgress = JSON.parse(m[1]);
            return; // 这一行只喂进度条，不覆盖文字进度
          } catch (_) {
            // 解析失败就按普通进度文本处理
          }
        }
        this.progress = msg;
      });
      window.fgo.onMenuAction((data) => {
        // 窗口菜单栏「设置 → 计算设置 / 结果显示设置 / 诊断日志」会带 section 过来；
        // 不带（老路径）就打开全部分区。
        if (data && data.channel === "menu:settings") this.openSettings(data.section);
        // 帮助 → 使用说明（F1）/ 关于对话框里的「使用说明」→ 应用内打开，不再丢给记事本
        if (data && data.channel === "menu:manual") this.openManual();
        // 帮助 → 关于 → 「检查软件更新」：直接打开版本与更新信息并立刻查一次
        if (data && data.channel === "menu:version") {
          this.openVersionModal();
          if (!this.appUpdateChecking) this.checkAppUpdate();
        }
        if (data && data.channel === "menu:update-data") this.runUpdate();
        if (data && data.channel === "menu:reset-database") this.runDatabaseReset();
      });
      // 编队记忆：启动时恢复「当前账号 × 当前模式」上次的编成（v0.3.8）
      try {
        await this.restoreTeamMemory();
      } catch (_) {
        // 读不到记忆不影响使用
      }
      await this.refreshAvatarVariantUrls();
      // 引擎外壳状态（仅桌面有）
      if (!this.isAndroidPlatform() && typeof window.fgo.getEngineIsolation === "function") {
        try {
          const iso = await window.fgo.getEngineIsolation();
          if (iso && iso.ok) {
            this.engineIsolation = !!iso.saved;
            this.engineIsolationActive = !!iso.isolated;
            if (iso.restartRequired) this.engineIsolationNote = "已保存，重启程序后生效";
          }
        } catch (_) {
          // 老宿主没有这个方法，按默认（主进程内）处理
        }
      }
      // 启动时静默检查软件版本：有新版才弹提醒；网络失败不打扰（仍可从「版本与更新信息」手动检查）
      this.autoCheckAppUpdate().catch(() => {});
    } catch (e) {
      this.error = e.message || String(e);
    } finally {
      this.loading = false;
    }
  },
  methods: {
    /**
     * 模态框点遮罩关闭：只有鼠标按下与松开都发生在遮罩本身，才允许 @click.self 关闭。
     * 点按弹窗内（如选字、拖拽），移到弹窗外的遮罩上松开时，浏览器把 click 的 target
     * 算成两者的共同祖先（就是遮罩）→ 旧的 @click.self 会把弹窗误关；在捕获阶段拦掉。
     */
    installModalBackdropGuard() {
      let downTarget = null;
      let upTarget = null;
      document.addEventListener("mousedown", (e) => { downTarget = e.target; }, true);
      document.addEventListener("mouseup", (e) => { upTarget = e.target; }, true);
      document.addEventListener("click", (e) => {
        const target = e.target;
        const isMask = target && target.classList &&
          (target.classList.contains("modal-mask") || target.classList.contains("overlay-mask"));
        const down = downTarget;
        const up = upTarget;
        downTarget = null;
        upTarget = null;
        if (!isMask) return;
        if (down === null && up === null) return; // 程序化 click() 仍可关闭
        if (down === target && up === target) return;
        e.stopPropagation();
        e.preventDefault();
      }, true);
    },
    /**
     * Android 硬件/手势返回：从最上层往下关一层。返回 true = 已消费；false = 交给系统退出应用。
     * 弹层的顺序与模板里的 DOM 顺序相同（后写的遮罩盖在上面）；菜单/浮层比遮罩更上层，先关。
     */
    handleAndroidBack() {
      if (this.contextMenu.visible) { this.closeContextMenu(); return true; }
      if (this.settingsMenuOpen) { this.settingsMenuOpen = false; return true; }
      const popoverOpen = Array.from(document.querySelectorAll(".class-filter-popover, .select-shim"))
        .some((el) => el.getClientRects().length > 0);
      if (popoverOpen) {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
        return true;
      }
      if (this.craftAltOpen) { this.craftAltOpen = null; return true; }
      const modalLayers = [
        [this.overlay.visible, () => this.closeOverlay()],
        [this.boxModalVisible, () => { this.boxModalVisible = false; }],
        [this.boxResetPrompt && this.boxResetPrompt.visible, () => this.cancelBoxResetPrompt()],
        [this.batchModalVisible, () => { this.batchModalVisible = false; }],
        [this.customModalVisible, () => this.closeCustomManager()],
        [this.exclusionModalVisible, () => { this.exclusionModalVisible = false; }],
        [this.crownRosterVisible, () => this.closeCrownRoster()],
        [this.teamModalVisible, () => { this.teamModalVisible = false; }],
        [this.presetSaveVisible, () => { this.presetSaveVisible = false; }],
        [this.presetModalVisible, () => { this.presetModalVisible = false; }],
        [this.updateNoticeVisible, () => this.closeUpdateNotice()],
        [this.updateModalVisible, () => this.closeUpdateModal()],
        [this.changelogVisible, () => this.closeChangelog()],
        [this.servantDetail.visible, () => { this.servantDetail.visible = false; }],
        [this.servantAttr.visible, () => this.closeServantAttr()],
        [this.resultInfo.visible, () => this.closeResultInfo()],
        [this.accountModalVisible, () => { this.accountModalVisible = false; }],
        [this.settingsVisible, () => this.closeSettings()],
        [this.manualVisible, () => this.closeManual()],
        [this.compareVisible, () => this.closeCompare()],
        [this.craftLimitDialog.visible, () => this.closeCraftLimitDialog()],
      ];
      for (let i = modalLayers.length - 1; i >= 0; i -= 1) {
        if (!modalLayers[i][0]) continue;
        modalLayers[i][1]();
        return true;
      }
      if (this.expandedSameScore !== null && this.expandedSameScore !== undefined) {
        this.expandedSameScore = null;
        return true;
      }
      if (this.expandedResult !== null && this.expandedResult !== undefined) {
        this.expandedResult = null;
        return true;
      }
      return false;
    },
    // ---------- 工具 ----------
    /**
     * 某位从者这次要按多少 Cost 算（界面显示与 payload 走同一条口径）。
     * 终章柱子战模式下玛修固定 16（用户 2026-11-01 定：这个模式里她就是按 16 占位）；
     * 其余情况玛修可被玩家改成 0/16，其他从者一律取资料库。
     */
    servantCostOf(servantId) {
      const id = Number(servantId);
      if (this.mode === "pillar" && id === 800100) return 16;
      const b = this.box && this.box[id];
      const ov = b ? b.costOverride : null;
      if (ov !== null && ov !== undefined && Number.isFinite(Number(ov))) return Number(ov);
      const s = this.servantMap[id];
      return s ? Number(s.cost || 0) : 0;
    },
    formatBondNumber(v) { return formatBondNumber(v); },
    // 千分位（「本次搜索」那行用；组合数动辄几万）
    formatCount(v) {
      const n = Number(v);
      if (!Number.isFinite(n)) return String(v);
      return n.toLocaleString("en-US");
    },
    persistResultSettings() {
      try {
        localStorage.setItem("fgoBondApp.resultSettings", JSON.stringify(this.resultSettings)); // platform-ok 纯 UI 偏好，各平台宿主都支持，见上
      } catch (_) {
        // 本地存储不可用时忽略
      }
      this.pageSize = Number(this.resultSettings.pageSize) || 50;
      this.currentPage = 1;
      if (!this.resultSettings.compareMode) this.compareSelectedRanks = [];
    },
    openSettings(section) {
      // 桌面：左上角「设置 ▾」下拉按分区打开（calc / display / diag）；
      // 安卓：没有系统菜单，工具栏「设置」按钮打开全部分区（section 不传 = all）。
      this.settingsSection = typeof section === "string" && section ? section : "all";
      this.settingsMenuOpen = false;
      this.settingsVisible = true;
      if (
        (this.settingsSection === "all" || this.settingsSection === "avatar") &&
        typeof this.loadAvatarExpansionStatus === "function"
      ) {
        this.loadAvatarExpansionStatus();
      }
    },
    closeSettings() {
      this.persistResultSettings();
      this.settingsVisible = false;
      this.settingsSection = "all";
    },
    // ---------------- 个人数据导出 / 导入（跨端迁移，v0.3.8） ----------------
    async exportPersonalData() {
      try {
        const data = await window.fgo.exportPersonalData();
        if (!data || !data.json) throw new Error("没有取到个人数据");
        const r = await window.fgo.saveTextFile({
          name: data.filename || "FGO牵绊推荐器-个人数据.json",
          text: data.json,
        });
        if (r && r.canceled) return;
        if (r && r.ok && r.copied) {
          alert("文件没能写进存储，已把内容复制到剪贴板：粘贴到任意文本里保存即可");
          return;
        }
        if (!r || !r.ok) throw new Error((r && r.error) || "保存失败");
        const c = data.counts || {};
        alert(
          `已导出个人数据：\n账号 ${c.accounts || 0} 个 ｜ Box ${c.user_box || 0} 人 ｜ ` +
            `排除 ${c.user_exclusions || 0} 条 ｜ 冠位 ${c.user_crown_servants || 0} 位 ｜ ` +
            `预设 ${c.user_teams || 0} 套 ｜ 自定义礼装 ${c.custom_crafts || 0} 张`
        );
      } catch (err) {
        alert("导出失败：" + ((err && err.message) || String(err)));
      }
    },
    /** 读文本文件：新版 WebView 用 file.text()，老环境退回 FileReader */
    readTextFile(file) {
      return new Promise((resolve, reject) => {
        if (file && typeof file.text === "function") {
          file.text().then(resolve, reject);
          return;
        }
        try {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ""));
          reader.onerror = () => reject(reader.error || new Error("读取失败"));
          reader.readAsText(file, "utf-8");
        } catch (err) {
          reject(err);
        }
      });
    },
    triggerPersonalImport() {
      const el = this.$refs.personalImportInput;
      if (!el) return;
      el.value = "";
      el.click();
    },
    async onPersonalImportFile(event) {
      const input = event.target;
      const file = input && input.files && input.files[0];
      if (input) input.value = "";
      if (!file) return;
      let text = "";
      try {
        text = await this.readTextFile(file);
      } catch (err) {
        alert("读不了这个文件：" + ((err && err.message) || String(err)));
        return;
      }
      const ok = confirm(
        "导入个人数据会【整份替换】当前的：账号 / Box / 排除名单 / 冠位名单 / 预设 / 自定义礼装。\n\n" +
          "程序会先把当前数据备份到 db\\backup\\ 里，导错了还能换回来。\n\n确定继续导入吗？"
      );
      if (!ok) return;
      this.personalImportBusy = true;
      try {
        const r = await window.fgo.importPersonalData(text);
        await this.reloadAllData();
        this.results = [];
        this.compareSelectedRanks = [];
        this.expandedResult = null;
        const c = (r && r.counts) || {};
        alert(
          `导入完成：\n账号 ${c.accounts || 0} 个 ｜ Box ${c.user_box || 0} 人 ｜ ` +
            `排除 ${c.user_exclusions || 0} 条 ｜ 冠位 ${c.user_crown_servants || 0} 位 ｜ ` +
            `预设 ${c.user_teams || 0} 套 ｜ 自定义礼装 ${c.custom_crafts || 0} 张`
        );
      } catch (err) {
        alert("导入失败（当前数据没有被改动）：" + ((err && err.message) || String(err)));
      } finally {
        this.personalImportBusy = false;
      }
    },
    // ---------------- 编队记忆（按账号 × 模式，v0.3.8） ----------------
    teamMemoryEnabled() {
      return this.resultSettings.rememberTeamByMode !== false;
    },
    /** 把「当前编成 + 队伍配置」做成一份可存库的快照 */
    captureTeamConfig() {
      return {
        mode: this.mode,
        slots: (this.slots || []).map((s) => Object.assign({}, s)),
        costLimit: Number(this.costLimit),
        strategy: this.strategy,
        targetServantId: this.targetServantId || null,
        qualityMode: this.qualityMode,
        baseBond: Number(this.baseBond || 0),
        sortMode: this.sortMode,
        neighborhood: this.neighborhood,
        crownClass: this.crownClass,
        crownAutoServants: !!this.crownAutoServants,
      };
    },
    /** 恢复一份快照；结构对不上（老版本存的）就只恢复能认的字段 */
    applyTeamConfig(cfg) {
      if (!cfg || typeof cfg !== "object") return false;
      if (Array.isArray(cfg.slots) && cfg.slots.length === (this.slots || []).length) {
        this.slots = cfg.slots.map((s) => Object.assign({}, s));
      }
      const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
      this.costLimit = num(cfg.costLimit, this.costLimit);
      if (cfg.strategy) this.strategy = String(cfg.strategy);
      this.targetServantId = cfg.targetServantId || null;
      if (cfg.qualityMode) this.qualityMode = String(cfg.qualityMode);
      this.baseBond = num(cfg.baseBond, this.baseBond);
      if (cfg.sortMode) this.sortMode = String(cfg.sortMode);
      if (cfg.neighborhood) this.neighborhood = String(cfg.neighborhood);
      if (cfg.crownClass) this.crownClass = String(cfg.crownClass);
      if (cfg.crownAutoServants !== undefined) this.crownAutoServants = !!cfg.crownAutoServants;
      return true;
    },
    async saveTeamMemoryForCurrentMode() {
      if (!this.teamMemoryEnabled() || !this.activeAccountId) return;
      try {
        await window.fgo.saveTeamMemory({
          accountId: this.activeAccountId,
          mode: this.mode,
          config: plainClone(this.captureTeamConfig()),
        });
      } catch (_) {
        // 记不住不影响使用，静默
      }
    },
    async restoreTeamMemory(mode) {
      if (!this.teamMemoryEnabled() || !this.activeAccountId) return false;
      try {
        const m = await window.fgo.getTeamMemory(this.activeAccountId, mode || this.mode);
        if (m && m.config) return this.applyTeamConfig(m.config);
      } catch (_) {
        // 读不到就当没有记忆
      }
      return false;
    },
    // ---------------- 引擎外壳（高级，仅桌面，需重启） ----------------
    async toggleEngineIsolation() {
      if (this.engineIsolationBusy) return;
      this.engineIsolationBusy = true;
      this.engineIsolationNote = "";
      const wanted = !!this.engineIsolation;
      try {
        const r = await window.fgo.setEngineIsolation(wanted);
        if (r && r.ok) {
          this.engineIsolation = !!r.saved;
          this.engineIsolationActive = !!r.isolated;
          this.engineIsolationNote = r.restartRequired
            ? "已保存，重启程序后生效"
            : "已保存（当前就在用这套）";
        } else {
          this.engineIsolation = !wanted;
          this.engineIsolationNote = (r && r.error) || "设置失败";
        }
      } catch (err) {
        this.engineIsolation = !wanted;
        this.engineIsolationNote = "设置失败：" + ((err && err.message) || String(err));
      } finally {
        this.engineIsolationBusy = false;
      }
    },
    openManual() {
      // 应用内阅读（替代原来的"用记事本打开 使用说明.txt"）
      this.manualVisible = true;
      this.manualActive = 0;
      this.$nextTick(() => {
        const box = this.$refs.manualContent;
        if (box) box.scrollTop = 0;
      });
    },
    closeManual() {
      this.manualVisible = false;
    },
    gotoManualSection(index) {
      this.manualActive = index;
      const box = this.$refs.manualContent;
      if (!box) return;
      const target = box.querySelector(`[data-sec="${index}"]`);
      if (target) box.scrollTop = target.offsetTop - box.offsetTop;
    },
    /** 手册正文的行内标记渲染（模板里用 v-html，内容已转义，只保留自己的 <b>） */
    manualInlineHtml(text) {
      return manualInlineHtml(text);
    },
    resultBonusFormula(member) {
      if (!member || member.isSupport || !member.bonusDetail) return "";
      const d = member.bonusDetail;
      const pct = (v) => `${(Number(v || 0) * 100).toFixed(1).replace(/\.0$/, "")}%`;
      const inner = [
        d.universalCraftBonus,
        d.supportCraftBonus,
        d.traitCraftBonus,
        d.maxBondBonus,
        d.activityBonus,
        d.auraBonus,
        d.personalBonus,
      ].filter((v) => Number(v || 0) > 0).map(pct).join(" + ") || "0%";
      const front = Number(d.frontlineBonus || 0) > 0 ? pct(d.frontlineBonus) : "0%";
      return `(1 + ${front}) × (1 + ${inner}) = x${Number(d.totalMultiplier || 0).toFixed(4)}`;
    },
    craftCostById(craftId) {
      if (craftId === null || craftId === undefined) return 0;
      const craft = this.craftById(craftId);
      if (craft) return Number(craft.cost || 0);
      const fallback = { 0: 0, "-1": 1, "-2": 3, "-3": 5, "-4": 9, "-5": 12, "-10": 12, "-20": 5, "-21": 9, "-22": 9 };
      return Number(fallback[String(Number(craftId))] || 0);
    },
    resultCostBreakdown(member) {
      if (!member || member.isSupport) return "";
      const servantCost = this.servantCostOf(member.servantId);
      const mainCost = this.craftCostById(member.craftId);
      const secondCost = this.craftCostById(member.secondCraftId);
      const total = servantCost + mainCost;
      const secondText = secondCost ? ` + 第二礼装 ${secondCost}` : (member.secondCraftId ? " + 第二礼装 0" : "");
      return `从者 ${servantCost} + 主礼装 ${mainCost}${secondText} = ${total}`;
    },
    /**
     * 这一行「当前显示」的队伍用掉的 Cost。
     *
     * 2026-10-21 修（评论区反馈）：行头 / 详情 / 对比表原来一律写 `r.costUsed`，那是**引擎给的那一支**
     * 的 Cost；在同分下拉里换了一支（从者不同 ⇒ 从者 Cost 不同）后，屏幕上人员变了、Cost 却纹丝不动。
     * 实测（`.temp/probe-samescore-cost.py`，11 行的样本里有 4 行）：同一行的同分替补 Cost 会差 3~5
     * （例：#2 的 96 支落在 106 / 107 / 110，#5 的 64 支落在 105 / 110）。
     *
     * 口径必须与引擎 `calculator.py::team_cost` 完全一致：
     *   只算玩家位（**助战不计 Cost**），每位 = 从者 Cost + 主礼装 Cost，
     *   冠位第二礼装位按 0 计。
     * 没换队（`displayedResultTeam` 原样返回同一数组）时**直接返回引擎的值**，
     * 免得客户端兜底表与引擎在边角上算出不同数字。
     */
    resultCostUsed(result) {
      const raw = (result && result.team) || [];
      const team = this.displayedResultTeam(result);
      if (!Array.isArray(team) || !team.length || team === raw) {
        return Number((result && result.costUsed) || 0);
      }
      let total = 0;
      for (const m of team) {
        if (!m || m.isSupport) continue;
        total += this.servantCostOf(m.servantId);
        total += this.craftCostById(m.craftId);
      }
      return total;
    },
    // ---------------- 同分替补的个体数值重算（2026-10-22）----------------
    // 引擎只对**本行原来那一支**算过每人的加成明细/个人倍率/牵绊；同分替补只带 id。
    // 所以这里按引擎同一条公式重算（纯函数在 renderer/bond-math.js）：
    //   · 每人取**自己的最优形态**（在本队这套礼装下特性收益最大；平手优先本体、取更高阶段；
    //     本体达不到才用灵衣）——这正是同分判定所用的口径，所以换上来的人分数必然相同；
    //   · 队伍级的三项（通用/助战/活动）直接取本行引擎值 —— 同分替补礼装多重集相同，这三项不变；
    //   · 满绊人数按界面同一套标记重算（含「视为非满绊」开关）。
    /** 取/加载某从者的形态特性（每形态一组特性；库外不变） */
    async ensureServantForms(ids) {
      // 柱子战读冻结的国服特性表（"pillar"），其余跟服务器
      const region = this.traitServerRegion || (this.info && this.info.serverRegion) || "jp";
      const list = Array.from(new Set((ids || []).map(Number).filter((sid) => sid > 0)));
      const todo = list.filter((sid) => !(this.servantForms || {})[sid] && !(this.servantFormsLoading || {})[sid]);
      if (!todo.length) return;
      const loading = { ...(this.servantFormsLoading || {}) };
      todo.forEach((sid) => (loading[sid] = true));
      this.servantFormsLoading = loading; // 同步占位，避免连续渲染重复请求
      try {
        for (const sid of todo) {
          const forms = {};
          const asc = (await window.fgo.getAllStageTraits(sid, region)) || {};
          Object.keys(asc).forEach((k) => {
            forms[k] = asc[k];
          });
          const costumes = ((this.servantMap[sid] || {}).costumes || []).map(Number);
          for (const cid of costumes) {
            const key = `costume_${cid}`;
            const traits = (await window.fgo.getStageTraits(sid, key, region)) || [];
            // 库里这件灵衣是空集 ⇒ Atlas 表示"不改特性" ⇒ 用本体（与采集代码修好后的口径一致）
            forms[key] = traits.length ? traits : asc.fourth || asc.third || [];
          }
          this.servantForms = { ...(this.servantForms || {}), [sid]: forms };
        }
      } catch (err) {
        try {
          // 渲染层没有独立的诊断接口：console 会被主进程捕获进诊断日志（见 main/ipc-handlers.js）
          console.warn(`同分替补形态数据取失败：${(err && err.message) || err}`);
        } catch (_) {
          /* 日志本身不能抛 */
        }
      } finally {
        const rest = { ...(this.servantFormsLoading || {}) };
        todo.forEach((sid) => delete rest[sid]);
        this.servantFormsLoading = rest;
      }
    },
    /** 本队"有效礼装"（与引擎 `_effect_crafts` 同口径）：玩家位 + 可计入的助战礼装 */
    teamEffectCrafts(alt) {
      const crafts = [];
      const push = (cid) => {
        const c = this.craftById(cid);
        if (c) crafts.push(c);
      };
      ((alt && alt.craftIds) || []).forEach(push);
      ((alt && alt.secondCraftIds) || []).forEach(push);
      [alt && alt.supportCraftId, alt && alt.supportSecondCraftId].forEach((cid) => {
        const c = this.craftById(cid);
        // 只有"不带独立助战加成"的牵绊礼装才并入普通加成（引擎同口径）
        const n = c && typeof BondMath !== "undefined" ? BondMath.normCraft(c) : null;
        if (n && n.isBond && n.supportBonus <= 0) crafts.push(c);
      });
      return crafts;
    },
    /** 队伍级上下文：同分替补共用（通用/助战两项按这一支自己的礼装算，活动加成沿用本行） */
    teamBonusContext(result, alt, displayedTeam) {
      const firstPlayer = (displayedTeam || []).find((m) => !m.isSupport) || {};
      const d = firstPlayer.bonusDetail || {};
      const effectCrafts = this.teamEffectCrafts(alt);
      const act = (cid, field) => {
        const c = this.craftById(cid);
        if (!c || typeof BondMath === "undefined") return 0;
        return field === "support" ? BondMath.supportCraftBonus(c) : 0;
      };
      const support = act(alt && alt.supportCraftId, "support") + act(alt && alt.supportSecondCraftId, "support");
      const supportCrafts = [alt && alt.supportCraftId, alt && alt.supportSecondCraftId]
        .filter((cid) => cid !== null && cid !== undefined && cid !== "")
        .map((cid) => this.craftById(cid))
        .filter(Boolean);
      const universal = typeof BondMath === "undefined" ? 0 : BondMath.universalBonus(effectCrafts);
      const supportInFront = (displayedTeam || []).some(
        (m) => m && m.isSupport && ["front_left", "front_middle", "front_right"].includes(String(m.position || "")),
      );
      let maxBondCount = 0;
      (displayedTeam || []).forEach((m) => {
        if (!m || m.isSupport) return;
        const f = this.bondFlagsFor((this.box && this.box[m.servantId]) || {}, m.servantId);
        if (f.maxBond && f.switch1) maxBondCount += 1;
      });
      return {
        effectCrafts,
        traitCrafts: effectCrafts.filter((c) => (c.bonusType || c.bonus_type) === "trait"),
        universal,
        support,
        supportCrafts,
        supportInFront,
        activity: Number(d.activityBonus || 0),
        // 引擎 evaluateTeam 的 bonusDetail.auraBonus / mainStoryBondBonus 已经是全队口径（与站在哪无关）。
        aura: Number(d.auraBonus || 0),
        mainStory: Number(d.mainStoryBondBonus || 0),
        maxBondCount,
        baseBond: Number((result && result.baseBond) || 0),
      };
    },
    /**
     * 重算一位成员的 `bonusDetail` 与逐项礼装明细。返回 `{ detail, stage, traitHits, craftBonusDetails }`；
     * 形态数据还没取到就返回 null（调用方保留原值，等 `ensureServantForms` 回来后自动补上）。
     */
    recomputeMemberBonus(member, ctxInfo) {
      if (typeof BondMath === "undefined" || !member || member.isSupport) return null;
      const sid = Number(member.servantId);
      const forms = (this.servantForms || {})[sid];
      if (!forms || !Object.keys(forms).length) return null;
      const form = BondMath.bestForm(forms, ctxInfo.traitCrafts) || member.stage || "fourth";
      const traits = new Set(forms[form] || []);
      const trait = BondMath.traitBonus(traits, ctxInfo.traitCrafts);
      const b = (this.box && this.box[sid]) || {};
      const flags = this.bondFlagsFor(b, sid);
      const disabled = !!(flags.maxBond && !flags.switch2);
      const flat = disabled ? 0 : BondMath.flatBonus(traits, ctxInfo.effectCrafts);
      const details = disabled
        ? { traitHits: [], craftBonusDetails: [] }
        : BondMath.craftDetailsFor(traits, ctxInfo.effectCrafts, ctxInfo.supportCrafts);
      const frontline = BondMath.frontlineBonus(member.position, !!ctxInfo.supportInFront);
      const maxBondBonus = 0.25 * Number(ctxInfo.maxBondCount || 0);
      // ⚠️ Box 里存的是**百分数**（界面上写「20%」就是 20），而 bonusDetail 与 BondMath 一律用**小数**（0.2）。
      // 这里漏了 /100 会让「同分替补换上来的人」显示成 21.00x（2026-10-25 用户报的预设就是这一条）。
      // 光环按引擎口径用全队合计（ctxInfo.aura）；旧的直接调用没有给 ctxInfo.aura 时退回个人值。
      const aura = ctxInfo.aura !== undefined ? Number(ctxInfo.aura) : Number(b.auraBonus || 0) / 100;
      const personal = Number(b.personalBonus || 0) / 100;
      const mainStory = Number(ctxInfo.mainStory || 0);
      let multiplier = BondMath.memberMultiplier({
        frontline,
        universal: ctxInfo.universal,
        support: ctxInfo.support,
        trait,
        maxBond: maxBondBonus,
        activity: ctxInfo.activity,
        aura,
        personal,
        mainStory,
      });
      // 满绊但没开「自身参与收益」⇒ 该位倍率记 0（引擎原样）
      if (disabled) multiplier = 0;
      return {
        stage: form,
        traitHits: details.traitHits,
        craftBonusDetails: details.craftBonusDetails,
        detail: {
          frontlineBonus: frontline,
          universalCraftBonus: ctxInfo.universal,
          supportCraftBonus: ctxInfo.support,
          traitCraftBonus: trait,
          flatCraftBonus: flat,
          maxBondBonus,
          activityBonus: ctxInfo.activity,
          auraBonus: aura,
          personalBonus: personal,
          totalMultiplier: multiplier,
          bondPoints: BondMath.bondPoints(multiplier, ctxInfo.baseBond, flat, frontline),
          recomputed: true,
        },
      };
    },
    qualityModeText(mode) {
      const map = { fast: "快速", standard: "标准", balanced: "平衡", high: "高质量", extreme: "极限精算" };
      return map[mode] || mode || "";
    },
    /** 当前模式的文字名（反馈摘要 / 预设标签 / 界面提示共用一处） */
    modeText() {
      if (this.mode === "crown") {
        // 显示筛选的中文名而不是内部值（exall 现在叫「冠位名代战」）
        const found = CROWN_CLASS_FILTERS.find((o) => o.value === this.crownClass);
        return `戴冠战(${found ? found.label : "不限职阶"})`;
      }
      if (this.mode === "pillar") {
        // +20% 是按"队里有玛修"自动给的，不需要用户选，所以这里只报状态
        const has = typeof this.mashInTeam === "boolean" ? this.mashInTeam : false;
        return `终章柱子战(${has ? "队里有玛修，+20% 已计入" : "队里没有玛修，不加成"})`;
      }
      return "普通";
    },
    /**
     * 档位 → 时间预算（毫秒）。**唯一来源**：以前这份表在 buildPayload
     * 各抄了一份，加档位时容易改漏一处。
     * 预算只决定"引擎的计划量 + 等待上限"：计划算完就返回，不会等满。
     */
    timeoutForQuality(mode) {
      const map = { fast: 35000, standard: 60000, balanced: 90000, high: 135000, extreme: 300000 };
      return map[mode] || map.balanced;
    },
    strategyText(strategy) {
      const map = { total_max: "总牵绊最大化", target_max: "指定从者最大化", balanced: "均衡模式" };
      return map[strategy] || strategy || "总牵绊最大化";
    },
    // ---------------- 简易排除（只影响显示：把含被排除从者的队伍藏起来）----------------
    /** 这一组成员里有没有被简易排除的从者 */
    hitSimpleExclusion(servantIds) {
      if (!this.simpleExcludedServants.length) return false;
      const ex = this.simpleExcludedSet;
      return (servantIds || []).some((sid) => ex.has(Number(sid)));
    },
    /**
     * 同分替补里**过滤掉含被排除从者**的那些（模板与显示都用它）。
     * ⚠️ 引擎返回的原列表见 sameScoreList()，反馈摘要/导出仍用原列表。
     */
    sameScoreListFiltered(result) {
      if (!this.simpleExcludedServants.length) return this.sameScoreList(result);
      const cache = this.sameScoreFilterCache;
      if (cache && typeof cache.get === "function" && result && result.rank !== undefined) {
        const hit = cache.get(Number(result.rank));
        if (Array.isArray(hit)) return hit;
      }
      return this.sameScoreList(result).filter((a) => !this.hitSimpleExclusion(a.servantIds));
    },
    /** 被简易排除藏起来的替补条数（给提示用） */
    sameScoreHiddenCount(result) {
      return this.sameScoreList(result).length - this.sameScoreListFiltered(result).length;
    },
    /**
     * 这一行还该不该显示（2026-10-16 修）：
     * 本行自己没被排除 ⇒ 显示；本行被排除、但**同分替补里还有干净的** ⇒ 也显示
     * （显示时自动换成那支干净的，见 displayedResultTeam）；一支都不剩才整行藏掉。
     */
    rowSurvivesSimpleExclusion(result) {
      if (!this.simpleExcludedServants.length) return true;
      if (!this.hitSimpleExclusion((result.team || []).map((m) => m.servantId))) return true;
      return this.sameScoreListFiltered(result).length > 0;
    },
    // ---------------- 同分可替换阵容（引擎 sameScoreTeams；旧引擎没这个字段 → 全部退化为空）----------------
    sameScoreList(result) {
      const cache = this.sameScoreRawCache;
      if (cache && typeof cache.get === "function" && result && result.rank !== undefined) {
        const hit = cache.get(Number(result.rank));
        if (Array.isArray(hit)) return hit;
      }
      const list = result && Array.isArray(result.sameScoreTeams) ? result.sameScoreTeams : [];
      return list.filter((a) => a && Array.isArray(a.servantIds));
    },
    /** 旧存档里引擎没按「自动冠位」校验过的替补：去掉把第二礼装放在非冠位从者上的条目 */
    crownSpecFromRequest(request) {
      if (!request) return null;
      return {
        positions: new Set((request.crownPositions || []).map(String)),
        roster: new Set((request.crownServantIds || []).map(Number)),
        auto: !!request.crownAutoServants,
      };
    },
    /**
     * 这一条同分替补在给定冠位口径下是否合法。
     * 必须按界面最终落位（altSlots：本行留下的人坐回原位）后的位置判断：
     * 人工勾的冠位位跟位置走，重排后可能把带第二礼装的元组挪到非冠位位置。
     */
    sameScoreAltCrownValid(result, alt, spec) {
      if (!spec || !alt) return true;
      const slots = this.altSlots(result, alt);
      for (const s of slots) {
        if (s.secondCraftId === null || s.secondCraftId === undefined) continue;
        const crown = spec.positions.has(String(s.position)) || (spec.auto && spec.roster.has(Number(s.servantId)));
        if (!crown) return false;
      }
      return true;
    },
    /**
     * 打开旧存档时清掉按现行冠位规则不合法的同分替补；
     * 修复引擎之后的新结果本来就不会有这类条目，这里是给已有存档/旧引擎兜底。
     */
    sanitizeSameScoreCrown(rows, request) {
      const spec = this.crownSpecFromRequest(request);
      if (!spec || !Array.isArray(rows)) return 0;
      let removed = 0;
      for (const r of rows) {
        const list = r && Array.isArray(r.sameScoreTeams) ? r.sameScoreTeams : null;
        if (!list) continue;
        const kept = list.filter((a) => this.sameScoreAltCrownValid(r, a, spec));
        if (kept.length !== list.length) {
          removed += list.length - kept.length;
          r.sameScoreTeams = kept;
        }
      }
      return removed;
    },
    sameScoreCount(result) {
      return this.sameScoreListFiltered(result).length;
    },
    /** 当前选中项在**过滤后**列表里的下标；**-1 = 本行原阵容（不换人）**。
     *  引擎自 2026-11-21 起不再把"原阵容"塞进 sameScoreTeams（那属于重复项），
     *  现在由界面自己补一条（`headTeamRows`），默认显示的就是它。
     *  本行头部被简易排除时没有原阵容可显示 ⇒ 自动落到第一支干净的替补（保持旧行为）。 */
    sameScoreChoiceIndex(result) {
      const raw = this.sameScoreList(result);
      const list = this.sameScoreListFiltered(result);
      if (!list.length) return -1;
      const want = Number((this.sameScoreChoice || {})[Number(result && result.rank)]);
      if (Number.isInteger(want)) {
        if (want < 0) return -1;
        const rawIdx = want < raw.length ? want : 0;
        const idx = list.indexOf(raw[rawIdx]);
        return idx >= 0 ? idx : 0;
      }
      const head = ((result && result.team) || []).map((m) => Number(m.servantId));
      return this.hitSimpleExclusion(head) ? 0 : -1;
    },
    chooseSameScore(result, index) {
      const rank = Number(result && result.rank);
      if (!rank) return;
      this.craftAltOpen = null; // 换阵容时收起礼装下拉（它只对本行原阵容有意义）
      // -1 = 本行原阵容（点「本行原阵容」那一条时把选择清掉）
      if (Number(index) < 0) {
        this.sameScoreChoice = { ...(this.sameScoreChoice || {}), [rank]: -1 };
        return;
      }
      // 模板传进来的是"过滤后列表"的下标 ⇒ 存回原列表下标（否则一排除就从 0 重算）
      const alt = this.sameScoreListFiltered(result)[index];
      const rawIdx = alt ? this.sameScoreList(result).indexOf(alt) : 0;
      this.sameScoreChoice = { ...(this.sameScoreChoice || {}), [rank]: rawIdx >= 0 ? rawIdx : 0 };
    },
    /**
     * 一条同分阵容**可直接渲染**的清单：`[{ position, servantId, craftId, secondCraftId, changed }]`。
     *
     * 数据来源有两种（引擎新结构 / 0.2.4 及更早的平行数组），这里统一成"位置 → 配置"的映射，
     * 再按**显示口径**落位：
     *   · 本行留下的人坐回自己的位子，空出来的位子才给换上来的人
     *     （同侧内部次序不影响分数 —— 同分去重键本来就是"前排是谁、后排是谁"的集合）；
     *   · 顺序＝先前排后后排，各段"换掉的在前、没换的在后"。
     *
     * 为什么界面还要再排一次：`changed` 当初是**相对某一行的 head** 算出来的，而合并同分行时
     * 别的行的替补会被并进来（新引擎已按 head 重算，见 search.py::_rebase_alt）；
     * 更早存下的结果里带的是旧口径 —— 这里按映射重算一遍就自动纠正，不必让用户重算。
     * 重算只依赖映射本身，不需要"猜谁换了"。
     */
    altSlots(result, alt) {
      const players = ((result && result.team) || []).filter((m) => !m.isSupport);
      const ids = (alt && alt.servantIds) || [];
      const positions = alt && alt.positions;
      const crafts = (alt && alt.craftIds) || [];
      const seconds = (alt && alt.secondCraftIds) || [];
      // ① 位置 → 这一支的配置
      const map = {};
      if (Array.isArray(positions) && positions.length === ids.length && ids.length) {
        positions.forEach((pos, i) => {
          map[String(pos)] = {
            servantId: Number(ids[i]),
            craftId: crafts[i],
            secondCraftId: seconds[i],
          };
        });
      } else {
        // 旧结构：平行数组就是按本行位置次序给的
        players.forEach((m, i) => {
          map[String(m.position)] = {
            servantId: ids[i] !== undefined ? Number(ids[i]) : Number(m.servantId),
            craftId: crafts[i] !== undefined ? crafts[i] : m.craftId,
            secondCraftId: seconds[i] !== undefined ? seconds[i] : m.secondCraftId,
          };
        });
      }
      // ② 每侧落位：存活者复位、新人填空位
      const seatSide = (side) => {
        const avail = side.map((m) => map[String(m.position)]).filter(Boolean).slice();
        const seated = {};
        const empty = [];
        side.forEach((m) => {
          const want = Number(m.servantId);
          const hit = avail.findIndex((s) => s.servantId === want);
          if (hit >= 0) {
            seated[m.position] = { ...avail.splice(hit, 1)[0], changed: false };
          } else {
            empty.push(m.position);
          }
        });
        empty.forEach((pos) => {
          const s = avail.shift();
          if (s) seated[pos] = { ...s, changed: true };
        });
        return side
          .filter((m) => seated[m.position])
          .map((m) => ({ position: String(m.position), ...seated[m.position] }));
      };
      const isFront = (p) => String(p || "").startsWith("front");
      const front = seatSide(players.filter((m) => isFront(m.position)));
      const back = seatSide(players.filter((m) => !isFront(m.position)));
      const ordered = (list) => list.filter((s) => s.changed).concat(list.filter((s) => !s.changed));
      return ordered(front).concat(ordered(back));
    },
    // 下拉里一条成员：从者 + 礼装都取自**这一条自己**（合并同分行后，不同条的礼装可能不一样）
    sameScoreMember(result, slot) {
      if (!slot) return null;
      const craft = this.craftById(slot.craftId);
      const secondCraft = this.craftById(slot.secondCraftId);
      return {
        position: slot.position,
        posLabel: this.positionLabel(slot.position),
        servantId: slot.servantId,
        // 这一位跟本行相比是不是换了人（界面用它把换掉的头像描个橙边，一眼看到差异）
        changed: !!slot.changed,
        // 不能用本行同位置的旧成员兜底：它带着旧从者的 name，会把换上来的人显示成旧名字
        name: this.resultMemberName({ servantId: slot.servantId }),
        craftId: slot.craftId,
        secondCraftId: slot.secondCraftId,
        craftName: (craft && craft.name) || "",
        secondCraftName: (secondCraft && secondCraft.name) || "",
      };
    },
    // 下拉里每一支按"前排 / 后排"分组（界面用头像展示，名字与礼装放悬浮提示）。
    // 顺序直接用 `altSlots` 给的（引擎已排好：各段换掉的在前），不再在这里排序。
    sameScoreRows(result, alt) {
      const slots = this.altSlots(result, alt);
      const isFront = (p) => String(p || "").startsWith("front");
      const front = slots.filter((s) => isFront(s.position)).map((s) => this.sameScoreMember(result, s));
      const back = slots.filter((s) => !isFront(s.position)).map((s) => this.sameScoreMember(result, s));
      const rows = [];
      if (front.length) rows.push({ label: "前排", members: front });
      if (back.length) rows.push({ label: "后排", members: back });
      return rows;
    },
    /**
     * 「本行原阵容」那一条的头像行（同分面板的第一条，**不来自引擎列表**）。
     * 引擎自 2026-11-21 起不再把原阵容作为同分替补返回（那属于重复项），
     * 但界面的默认显示、以及用户"换回原队"的入口都靠它 ⇒ 由这里补出来。
     */
    headTeamRows(result) {
      const players = ((result && result.team) || []).filter((m) => !m.isSupport);
      const isFront = (p) => String(p || "").startsWith("front");
      const mk = (m) => ({
        position: String(m.position),
        posLabel: this.positionLabel(m.position),
        servantId: Number(m.servantId),
        changed: false,
        name: this.resultMemberName(m),
        craftId: m.craftId,
        secondCraftId: m.secondCraftId,
        craftName: m.craftName || (this.craftById(m.craftId) || {}).name || "",
        secondCraftName: m.secondCraftName || (this.craftById(m.secondCraftId) || {}).name || "",
      });
      const rows = [];
      const front = players.filter((m) => isFront(m.position)).map(mk);
      const back = players.filter((m) => !isFront(m.position)).map(mk);
      if (front.length) rows.push({ label: "前排", members: front });
      if (back.length) rows.push({ label: "后排", members: back });
      return rows;
    },
    // 把某一支同分阵容渲染成"前排：… ｜ 后排：…"（文字版，反馈摘要用；带各自礼装）
    sameScoreTeamText(result, alt) {
      const slots = this.altSlots(result, alt);
      const isFront = (p) => String(p || "").startsWith("front");
      const text = (s) => {
        const e = this.sameScoreMember(result, s);
        const crafts = [e.craftName, e.secondCraftName].filter(Boolean).join(" + ");
        return crafts ? `${e.name}（${crafts}）` : e.name;
      };
      const front = slots.filter((s) => isFront(s.position)).map(text);
      const back = slots.filter((s) => !isFront(s.position)).map(text);
      const parts = [];
      if (front.length) parts.push(`前排：${front.join("、")}`);
      if (back.length) parts.push(`后排：${back.join("、")}`);
      const sup = ((result && result.team) || []).find((m) => m.isSupport);
      const sCid = alt && alt.supportCraftId !== undefined ? alt.supportCraftId : (sup || {}).craftId;
      const sName = (this.craftById(sCid) || {}).name;
      if (sName) parts.push(`助战礼装：${sName}`);
      return parts.join(" ｜ ");
    },
    // ---------------- 同分下拉的排序与分节（2026-10-22 用户定口径）----------------
    // 为什么要排：引擎给的顺序是 `itertools.product` 的（最后一位变化最快，
    // 96 支里"只换 1 个人"的只有 8 支，会被整片埋掉）。
    // 排序键（从优先到次要）：
    //   ① 与本行差几个人（升序）—— 本行恒为 0，所以天然排第一；
    //   ② 只动后排 > 只动前排 > 前后都动 —— 玩家最愿意动的是替补席，
    //      前排有 +20% 先发加成、动了等于换主力；
    //   ③ **换掉的是谁**（升序，见下）—— 段内先按"被替换者"成组，
    //      读起来就是「把 A 换成 B/C/D」，而不是"换的人一直在跳"；
    //   ④ 换**进来**的从者图鉴号（升序）—— 组内保持稳定；
    //   ⑤ 原列表下标（兜底，保证同一份结果每次打开顺序完全一样）。
    // 不参与排序的：Cost（同分队伍的 Cost 差异没有"更好"的语义，只是硬约束）、
    // 稀有度/职阶（与"只算牵绊"这个目标无关）。
    // 口径：改动数用**前排集合 Δ + 后排集合 Δ**，不用位置序号 ——
    // 同分组的去重键本来就是"前排是谁、后排是谁"，按位置算会把"前排内部换位"误记成改动。
    sameScoreDelta(result, alt) {
      const head = ((result && result.team) || []).filter((m) => !m.isSupport);
      const slots = this.altSlots(result, alt);
      const isFront = (p) => String(p || "").startsWith("front");
      const idsOf = (list, front) => new Set(
        list.filter((x) => (front === null ? true : isFront(x.position) === front)).map((x) => Number(x.servantId)),
      );
      const hFront = idsOf(head, true);
      const hBack = idsOf(head, false);
      const aFront = idsOf(slots, true);
      const aBack = idsOf(slots, false);
      const outFront = [...hFront].filter((sid) => !aFront.has(sid));
      const outBack = [...hBack].filter((sid) => !aBack.has(sid));
      const changed = outFront.length + outBack.length;
      // 0 = 只动后排｜1 = 只动前排｜2 = 前后都动（changed 为 0 时按 0 排，反正它排最前）
      const side = outFront.length === 0 ? 0 : (outBack.length === 0 ? 1 : 2);
      const dexOf = (sid) => Number((this.servantMap[sid] || {}).collectionNo || 999999);
      // ③ 被换掉的人（图鉴号升序）—— "差 1 人"时就是"把这个人换成谁"的那一组
      const goneIds = [...outFront, ...outBack].sort((a, b) => dexOf(a) - dexOf(b));
      const gone = goneIds.map(dexOf);
      const incoming = [...aFront, ...aBack].filter((sid) => !hFront.has(sid) && !hBack.has(sid));
      const inIds = incoming.slice().sort((a, b) => dexOf(a) - dexOf(b));
      const dex = inIds.map(dexOf);
      return { changed, side, gone, goneIds, dex };
    },
    /** 排好序的同分替补：`[{ alt, index, delta }]`，index 是**过滤后列表**的下标 */
    sameScoreSorted(result) {
      const list = this.sameScoreListFiltered(result);
      const rows = list.map((alt, index) => ({ alt, index, delta: this.sameScoreDelta(result, alt) }));
      rows.sort((a, b) => {
        if (a.delta.changed !== b.delta.changed) return a.delta.changed - b.delta.changed;
        if (a.delta.side !== b.delta.side) return a.delta.side - b.delta.side;
        // ③ 换掉的是谁 → ④ 换进来的是谁 → ⑤ 原下标（三段都是"逐位比数组"）
        for (const key of ["gone", "dex"]) {
          const da = a.delta[key] || [];
          const db = b.delta[key] || [];
          for (let i = 0; i < Math.max(da.length, db.length); i += 1) {
            const x = i < da.length ? da[i] : -1;
            const y = i < db.length ? db[i] : -1;
            if (x !== y) return x - y;
          }
        }
        return a.index - b.index;
      });
      return rows;
    },
    sameScoreSectionLabel(changed, side, total) {
      const who = changed === 0
        ? "本行原阵容"
        : `差 ${changed} 人 · ${side === 0 ? "只动后排" : (side === 1 ? "只动前排" : "前后都动")}`;
      return `${who} · ${total} 支`;
    },
    /** 折叠阈值：超过这么多支就先只显示前 20 支（一屏之内） */
    sameScoreCollapseLimit() {
      return 20;
    },
    /**
     * 模板用的分节结果：`[{ key, label, items: [{ alt, index, delta }] }]`。
     * 默认折叠到 20 支；展开状态按 rank 记（`sameScoreExpanded`）。
     */
    sameScoreSections(result) {
      const rank = Number(result && result.rank);
      const expanded = !!(this.sameScoreExpanded || {})[rank];
      const budget0 = expanded ? Infinity : this.sameScoreCollapseLimit();
      const grouped = [];
      this.sameScoreSorted(result).forEach((row) => {
        const key = `${row.delta.changed}:${row.delta.side}`;
        const last = grouped[grouped.length - 1];
        if (last && last.key === key) last.items.push(row);
        else grouped.push({ key, changed: row.delta.changed, side: row.delta.side, items: [row] });
      });
      const out = [];
      let budget = budget0;
      for (const sec of grouped) {
        if (budget <= 0) break;
        const items = sec.items.slice(0, budget);
        budget -= items.length;
        // 组内标记："换掉的是谁"变了就插一条小标题（只在真的会换人时）
        let lastGone = null;
        items.forEach((it) => {
          if (it.delta.changed > 0) {
            const gk = (it.delta.gone || []).join(",");
            if (gk !== lastGone) {
              const names = (it.delta.goneIds || []).map((sid) => {
                const s = this.servantMap[sid];
                return (s && s.name) || `#${sid}`;
              });
              it.subLabel = `换掉 ${names.join("、") || "—"}`;
              lastGone = gk;
            }
          }
        });
        out.push({
          key: sec.key,
          label: this.sameScoreSectionLabel(sec.changed, sec.side, sec.items.length),
          items,
          total: sec.items.length,
        });
      }
      return out;
    },
    /** 被折叠起来的支数（0 = 已经全列出来了） */
    sameScoreCollapsedCount(result) {
      const shown = this.sameScoreSections(result).reduce((n, sec) => n + sec.items.length, 0);
      return Math.max(0, this.sameScoreCount(result) - shown);
    },
    sameScoreExpandable(result) {
      return this.sameScoreCount(result) > this.sameScoreCollapseLimit();
    },
    toggleSameScoreExpand(result) {
      const rank = Number(result && result.rank);
      if (!rank) return;
      const cur = !!(this.sameScoreExpanded || {})[rank];
      this.sameScoreExpanded = { ...(this.sameScoreExpanded || {}), [rank]: !cur };
    },
    /**
     * 把一行里的某个成员换成「这一支」的从者 / 礼装，并把**按 id 显示的字面量**一起刷新。
     *
     * ⚠️ 引擎在成员里直接带了 name / craftName / secondCraftName（都是**本行原来那一支**的），
     * 换队时只改 id 不改这几个字段 ⇒ 详情表里会"换成新人却还写着旧名字"、
     * 礼装格"新礼装的图 + 旧礼装的名字"（2026-10-21 修 Cost 时一并查出）。
     * 名字这类**纯展示**字段客户端能自己查库补，所以这里按 id 重取；
     * 而 bonusDetail / traitHits / craftBonusDetails 这类**算出来的**字段，
     * 由 displayedResultTeam / applyCraftOverride 按当前这一支统一重算。
     */
    /** 同分替补里这一位是否算冠位（按本次请求的冠位名单快照重算；拿不到快照 → undefined，沿用旧值） */
    crownForDisplayedMember(position, servantId) {
      const spec = this.resultCrownSpec;
      if (!spec) return undefined;
      return spec.positions.has(String(position)) || (spec.auto && spec.roster.has(Number(servantId)));
    },
    displayedMemberWithSlot(m, servantId, craftId, secondCraftId, isCrown) {
      const next = { ...m, servantId, craftId, secondCraftId };
      if (isCrown !== undefined) next.isCrown = Boolean(isCrown);
      const s = this.servantMap[servantId];
      if (s && s.name) next.name = s.name;
      if (craftId !== m.craftId) {
        const c = this.craftById(craftId);
        next.craftName = c ? (c.name || "") : "";
        if (c && c.craftType) next.craftType = c.craftType;
      }
      if (secondCraftId !== m.secondCraftId) {
        const c2 = this.craftById(secondCraftId);
        next.secondCraftName = c2 ? (c2.name || "") : "";
        if (c2 && c2.craftType) next.secondCraftType = c2.craftType;
      }
      return next;
    },
    // 这一行"当前显示"的队伍：若在同分下拉里选了某一支，就把**整支配置**换掉
    // （从者 + 每个位置的礼装 + 助战礼装；位置本身由方案决定，不变）
    displayedResultTeam(result) {
      const team = (result && result.team) || [];
      // 用**过滤后**的替补列表：本行头部被简易排除时，这里会自动换成第一支干净的
      const list = this.sameScoreListFiltered(result);
      if (!list.length) return this.applyCraftOverride(result, team);
      const idx = this.sameScoreChoiceIndex(result);
      if (idx < 0) return this.applyCraftOverride(result, team); // -1 = 本行原阵容
      const alt = list[idx] || {};
      const slots = this.altSlots(result, alt);
      const players = team.filter((m) => !m.isSupport);
      if (!slots.length || players.length !== slots.length) return team;
      // 选中的这支和本行**逐位都是同一个人** ⇒ 原样返回（同侧换位已由 altSlots 归一，
      // 这里只是省掉一次无用的重建）。
      // ⚠️ 判据必须是"逐位相同"，不能是"同一批从者"：2026-10-31 实测，同分替补里有一类
      //    「本行前排的 A 去后排、后排的 D 来前排」的换位 —— 人数与人头都一样，
      //    原来按集合判断就会直接原样返回，于是下拉里选了它、主面板纹丝不动（用户报的就是这个）。
      const identical = players.every((m) => {
        const s = slots.find((x) => String(x.position) === String(m.position));
        return s && Number(s.servantId) === Number(m.servantId);
      });
      if (identical) return team;
      // 按**位置**取这一支的配置（引擎已经把 positions 给出来了，不再靠下标猜）
      const byPos = {};
      slots.forEach((s) => {
        byPos[String(s.position)] = s;
      });
      const swapped = team.map((m) => {
        if (m.isSupport) {
          return this.displayedMemberWithSlot(
            m,
            m.servantId,
            alt.supportCraftId !== undefined ? alt.supportCraftId : m.craftId,
            alt.supportSecondCraftId !== undefined ? alt.supportSecondCraftId : m.secondCraftId,
          );
        }
        const slot = byPos[String(m.position)] || {};
        const sid = slot.servantId !== undefined ? slot.servantId : m.servantId;
        return this.displayedMemberWithSlot(
          m,
          sid,
          slot.craftId !== undefined ? slot.craftId : m.craftId,
          slot.secondCraftId !== undefined ? slot.secondCraftId : m.secondCraftId,
          this.crownForDisplayedMember(m.position, sid),
        );
      });

      // 整支同分替补都可能换了人或重新分配礼装：每位非助战的个人数值与礼装明细
      // 都要按「这一支」重算（公式见 renderer/bond-math.js；队伍级活动/光环/主线沿用引擎值）。
      // 只重算被换上的人不够：礼装换位会影响队里其他人，原从者的 traitHits/craftBonusDetails
      // 还会被留在新从者名下（例如把「手稿之翼」留给了换上来的非 Caster）。
      const ctxInfo = this.teamBonusContext(result, alt, swapped);
      const need = [];
      const out = swapped.map((m) => {
        if (m.isSupport) return m;
        need.push(Number(m.servantId));
        const bonus = this.recomputeMemberBonus(m, ctxInfo);
        if (!bonus) return m;
        return {
          ...m,
          stage: bonus.stage,
          bonusDetail: { ...(m.bonusDetail || {}), ...bonus.detail },
          traitHits: bonus.traitHits,
          craftBonusDetails: bonus.craftBonusDetails,
        };
      });
      // 形态数据还没取到 ⇒ 后台取回来（取到后界面自动重算，不是每帧都请求）
      if (need.some((sid) => !(this.servantForms || {})[sid])) this.ensureServantForms(need);
      // 同分阵容也用那一支自己的同分礼装表（引擎对每支都算了一遍，见 craftAlternatives.ts）；
      // 替换按「这一支」整队验过，所以这里照常套用。
      return this.applyCraftOverride(result, out);
    },
    // ---------------- 同分礼装（单格替换，2026-11-24；v0.3.8 起同分阵容各自算一遍）----------------
    // 引擎在每行给出 `craftAlternatives: [{position, slot, craftIds}]`，同分阵容的每条
    // `sameScoreTeams[i].craftAlternatives` 也各有一份（判定都是引擎整队重算的）。
    // 界面负责：显示当前阵容对应的那张表、单格替换、显示随动、逐格/整行回退。
    /** 当前显示的这套阵容对应的「可换礼装」表 */
    craftAltListFor(result) {
      const idx = this.craftLineupIndex(result);
      if (idx < 0) return Array.isArray(result && result.craftAlternatives) ? result.craftAlternatives : [];
      const alt = this.sameScoreListFiltered(result)[idx];
      return alt && Array.isArray(alt.craftAlternatives) ? alt.craftAlternatives : [];
    },
    craftAltAvailable(result) {
      return this.craftAltListFor(result).length > 0;
    },
    /** 当前显示的是第几支：-1 = 本行原阵容，>=0 = 同分阵容（过滤后下标） */
    craftLineupIndex(result) {
      return this.sameScoreChoiceIndex(result);
    },
    /**
     * 当前显示阵容的**稳定身份**：在未过滤原列表里的下标。
     * sameScoreChoice 记的本来就是原始下标；简易排除会把过滤后下标整体挪位，
     * 所以礼装替换不能拿「过滤后下标」当 key（否则换一支、或排除名单一变，旧礼装会套到别人身上）。
     */
    craftOverrideLineupIndex(result) {
      const idx = this.craftLineupIndex(result);
      if (idx < 0) return -1;
      const alt = this.sameScoreListFiltered(result)[idx];
      return alt ? this.sameScoreList(result).indexOf(alt) : -1;
    },
    /** 替换表里这一格用的键：阵容原始下标 + 位置（各阵容各记各的，切回去还在） */
    craftOverrideKey(result, position, slot) {
      return `${this.craftOverrideLineupIndex(result)}:${position}#${slot}`;
    },
    /**
     * 当前显示的这套阵容的「位置 → 礼装」清单（本行原阵容 / 同分阵容都适用）。
     *
     * ⚠️ 口径 = **屏幕上实际显示的那一套**：同分阵容里界面会按「本行留下的人坐回自己的位子」
     * 重新落位（`altSlots`），人和礼装都可能换格子。以前这里直接读 `alt.craftIds[i]`（引擎原始
     * 位置），于是「原礼装」和「可换提示」会对着引擎的位置、而格子显示的是落位后的位置 ——
     * 2026-12-11 用户报的「无礼装的格子却显示可换 1」就是它：礼装被挪到隔壁格、提示留在空格上。
     * 所以这里必须跟 `displayedResultTeam` 用同一套落位。
     */
    displayedCraftRows(result) {
      const idx = this.craftLineupIndex(result);
      const rows = [];
      const team = (result && result.team) || [];
      if (idx >= 0) {
        const alt = this.sameScoreListFiltered(result)[idx];
        if (alt) {
          const slots = this.altSlots(result, alt);
          // 与 displayedResultTeam 一致：命中落位的用落位值，没落位（或人不够）的保留本行原值
          if (slots.length) {
            const byPos = {};
            slots.forEach((s) => {
              byPos[String(s.position)] = s;
            });
            for (const m of team) {
              if (m.isSupport) continue;
              const s = byPos[String(m.position)];
              rows.push({
                position: String(m.position),
                craftId: s && s.craftId !== undefined ? s.craftId : m.craftId ?? null,
                secondCraftId: s && s.secondCraftId !== undefined ? s.secondCraftId : m.secondCraftId ?? null,
                isSupport: false,
              });
            }
          }
          const sup = team.find((m) => m.isSupport);
          if (sup) {
            rows.push({
              position: String(sup.position),
              craftId: alt.supportCraftId !== undefined ? alt.supportCraftId : sup.craftId ?? null,
              secondCraftId: alt.supportSecondCraftId !== undefined ? alt.supportSecondCraftId : sup.secondCraftId ?? null,
              isSupport: true,
            });
          }
          if (rows.length) return rows;
        }
      }
      for (const m of team) {
        rows.push({
          position: String(m.position),
          craftId: m.craftId ?? null,
          secondCraftId: m.secondCraftId ?? null,
          isSupport: Boolean(m.isSupport),
        });
      }
      return rows;
    },
    /** 这一格「原礼装」（当前显示的那套阵容里，引擎给的那张） */
    craftOriginalId(result, position, slot) {
      const row = this.displayedCraftRows(result).find((r) => r.position === String(position));
      if (!row) return null;
      return slot === 1 ? row.secondCraftId : row.craftId;
    },
    /**
     * 下拉里到底列什么：已经替换过的格子把**原礼装**也列回去（放在第一项），
     * 点它 = 撤回这一格的替换（否则只能靠右上角 ⟲ 一次清掉整行，2026-11-27 用户报的 bug）。
     */
    craftAltChoices(result, position, slot) {
      const alts = this.craftAltFor(result, position, slot).map((id) => ({
        id,
        isOriginal: false,
        inTeam: this.craftUsedElsewhere(result, position, slot, id),
      }));
      const original = this.craftOriginalId(result, position, slot);
      const hasOverride = this.craftOverrideFor(result, position, slot) !== null;
      if (!hasOverride || original === null) return alts;
      return [{ id: original, isOriginal: true, inTeam: false }, ...alts];
    },
    /** 这张礼装是不是已经被当前阵容里别的玩家格挂着（助战格替换时常见：同分项其实就是队里已有的那几张） */
    craftUsedElsewhere(result, position, slot, craftId) {
      for (const m of this.displayedCraftRows(result)) {
        if (m.isSupport) continue;
        if (m.position === String(position) && Number(slot) === 0) continue;
        if (m.craftId !== null && Number(m.craftId) === Number(craftId)) return true;
        if (m.secondCraftId !== null && Number(m.secondCraftId) === Number(craftId)) return true;
      }
      return false;
    },
    /** 这一格能不能点开下拉：有同分候选，或者已经替换过（要能点回原礼装） */
    craftAltOpenable(result, position, slot) {
      if (this.craftAltFor(result, position, slot).length > 0) return true;
      return this.craftOverrideFor(result, position, slot) !== null;
    },
    /**
     * 引擎条目里那一格的礼装**按引擎原始口径**取（没经过界面落位重排）。
     * 为什么要这个：同分阵容里界面会把「本行留下的人坐回自己的位子」（`altSlots`），
     * 人和礼装会因此换格子；而引擎的 `craftAlternatives` 是按**它自己的位置**给的。
     * 直接按位置查 ⇒ 提示挂到空格上、真正带着礼装的那格反而没有（2026-12-11 用户报的
     * 「无礼装的格子为什么可换」）。所以先拿回这条替补里引擎原本给这一格的礼装，
     * 再去屏幕上找它现在落在哪一格，提示跟着礼装走。
     */
    craftAltRawCraft(result, position, slot) {
      const idx = this.craftLineupIndex(result);
      if (idx < 0) return this.craftOriginalId(result, position, slot);
      const alt = this.sameScoreListFiltered(result)[idx];
      if (!alt) return null;
      // 助战位不在 alt.positions 里（引擎单独给 supportCraftId / supportSecondCraftId）
      const team = (result && result.team) || [];
      const sup = team.find((m) => m.isSupport);
      if (sup && String(sup.position) === String(position)) {
        const v = Number(slot) === 1
          ? (alt.supportSecondCraftId !== undefined ? alt.supportSecondCraftId : sup.secondCraftId)
          : (alt.supportCraftId !== undefined ? alt.supportCraftId : sup.craftId);
        return v === undefined ? null : v;
      }
      const positions = Array.isArray(alt.positions) ? alt.positions : null;
      const ids = Number(slot) === 1 ? alt.secondCraftIds : alt.craftIds;
      // 老结果没有 positions（平行数组就是按本行位置给的）⇒ 退回"显示口径"，等于原来的按位置查
      if (!positions || !Array.isArray(ids)) return this.craftOriginalId(result, position, slot);
      const k = positions.findIndex((p) => String(p) === String(position));
      if (k < 0) return null;
      return ids[k] === undefined ? null : ids[k];
    },
    craftAltFor(result, position, slot) {
      // 先看这一行有没有可换项（模板每格都会问，绝大多数行是空的）——省掉下面那次列表过滤
      const list = this.craftAltListFor(result);
      if (!list.length) return [];
      // 屏幕上这一格现在挂的是哪张（替换表里已换过的按替换的算）
      const current = this.overriddenCraftId(result, position, slot);
      const rows = this.displayedCraftRows(result);
      /** 这件礼装（重排后）落在屏幕上的哪一格；同分（助战可重复）时优先引擎原位置 */
      const locate = (craftId, preferPosition) => {
        let fallback = null;
        for (const row of rows) {
          for (const pair of [[0, row.craftId], [1, row.secondCraftId]]) {
            const s = pair[0];
            const val = pair[1];
            if (val === null || val === undefined || Number(val) !== Number(craftId)) continue;
            const hit = { position: String(row.position), slot: s };
            if (hit.position === String(preferPosition)) return hit;
            if (!fallback) fallback = hit;
          }
        }
        return fallback;
      };
      const ids = [];
      for (const a of list) {
        if (!Array.isArray(a.craftIds) || !a.craftIds.length) continue;
        const raw = this.craftAltRawCraft(result, a.position, a.slot);
        if (raw === null || raw === undefined) continue;
        const where = locate(raw, a.position);
        // 礼装已经被重排挪到别的格子 ⇒ 这格不再列它的同分替补（否则就是挂在空格上的错位提示）
        if (!where || where.position !== String(position) || Number(where.slot) !== Number(slot)) continue;
        for (const cid of a.craftIds) {
          if (Number(cid) !== Number(current)) ids.push(cid);
        }
      }
      return ids;
    },
    craftOverrideFor(result, position, slot) {
      const rank = Number(result && result.rank);
      const row = (this.craftOverride || {})[rank] || {};
      const key = this.craftOverrideKey(result, position, slot);
      return Object.prototype.hasOwnProperty.call(row, key) ? Number(row[key]) : null;
    },
    /** 这一格"现在挂着"的礼装：有替换就用替换的，否则用当前阵容里的 */
    overriddenCraftId(result, position, slot) {
      const over = this.craftOverrideFor(result, position, slot);
      if (over !== null) return over;
      return this.craftOriginalId(result, position, slot);
    },
    /** 当前显示的这套阵容有没有替换过（模板里判断 ⟲ 用不到，保留给其它地方） */
    hasCraftOverride(result) {
      const rank = Number(result && result.rank);
      const row = (this.craftOverride || {})[rank];
      if (!row) return false;
      const prefix = `${this.craftOverrideLineupIndex(result)}:`;
      return Object.keys(row).some((k) => k.startsWith(prefix));
    },
    /** 这一行**任何**阵容有没有替换过（右上角 ⟲ 的显示条件之一） */
    hasAnyCraftOverride(result) {
      const rank = Number(result && result.rank);
      const row = (this.craftOverride || {})[rank];
      return Boolean(row && Object.keys(row).length);
    },
    /** 右上角 ⟲ 什么时候出现：换过同分阵容，或者换过礼装（任一阵容） */
    resultResetAvailable(result) {
      return this.sameScoreChoiceIndex(result) >= 0 || this.hasAnyCraftOverride(result);
    },
    craftAltOpenHere(result, position, slot) {
      const cur = this.craftAltOpen;
      return Boolean(cur)
        && Number(cur.rank) === Number(result && result.rank)
        && String(cur.position) === String(position)
        && Number(cur.slot) === Number(slot);
    },
    toggleCraftAlt(result, position, slot) {
      this.craftAltOpen = this.craftAltOpenHere(result, position, slot)
        ? null
        : { rank: Number(result && result.rank), position: String(position), slot: Number(slot) };
    },
    chooseCraftAlt(result, position, slot, craftId) {
      const rank = Number(result && result.rank);
      if (!rank) return;
      const key = this.craftOverrideKey(result, position, slot);
      const original = this.craftOriginalId(result, position, slot);
      const all = { ...(this.craftOverride || {}) };
      const row = { ...(all[rank] || {}) };
      if (original !== null && Number(craftId) === Number(original)) {
        // 选回原礼装 = 撤回这一格的替换
        delete row[key];
      } else {
        row[key] = Number(craftId);
      }
      if (Object.keys(row).length) all[rank] = row;
      else delete all[rank];
      this.craftOverride = all;
      this.craftAltOpen = null;
    },
    /** 右上角 ⟲：回到「本行原阵容 + 原始礼装」（所有阵容的替换一起清掉） */
    resetResultView(result) {
      const rank = Number(result && result.rank);
      if (!rank) return;
      const all = { ...(this.craftOverride || {}) };
      delete all[rank];
      this.craftOverride = all;
      const choices = { ...(this.sameScoreChoice || {}) };
      delete choices[rank];
      this.sameScoreChoice = choices;
      this.craftAltOpen = null;
    },
    /**
     * 把"当前这套阵容已选的同分礼装替换"应用到显示的队伍上：
     * 换礼装后要按新礼装重算队伍级上下文与每位成员的加成（否则详情、Cost、导出全不对）。
     */
    applyCraftOverride(result, team) {
      const rank = Number(result && result.rank);
      const row = (this.craftOverride || {})[rank];
      if (!row || !Object.keys(row).length || !Array.isArray(team) || !team.length) return team;
      const prefix = `${this.craftOverrideLineupIndex(result)}:`;
      const pick = (position, slot) => {
        const key = `${prefix}${position}#${slot}`;
        return Object.prototype.hasOwnProperty.call(row, key) ? Number(row[key]) : undefined;
      };
      if (!Object.keys(row).some((k) => k.startsWith(prefix))) return team;
      const applied = team.map((m) => {
        const c0 = pick(m.position, 0);
        const c1 = pick(m.position, 1);
        if (c0 === undefined && c1 === undefined) return m;
        const next = {
          ...m,
          craftId: c0 !== undefined ? Number(c0) : m.craftId,
          secondCraftId: c1 !== undefined ? Number(c1) : m.secondCraftId,
        };
        const c = this.craftById(next.craftId);
        if (c) {
          next.craftName = c.name || "";
          next.craftType = c.craftType;
        }
        const c2 = this.craftById(next.secondCraftId);
        if (c2) {
          next.secondCraftName = c2.name || "";
          next.secondCraftType = c2.craftType;
        }
        return next;
      });
      const players = applied.filter((m) => !m.isSupport);
      const sup = applied.find((m) => m.isSupport) || {};
      const altLike = {
        craftIds: players.map((m) => m.craftId),
        secondCraftIds: players.map((m) => m.secondCraftId),
        supportCraftId: sup.craftId ?? null,
        supportSecondCraftId: sup.secondCraftId ?? null,
      };
      const ctxInfo = this.teamBonusContext(result, altLike, applied);
      const need = [];
      // 换一张礼装会改全队特性/通用加成与每位成员的命中明细：同队所有人都按新配置重算。
      const out = applied.map((m) => {
        if (m.isSupport) return m;
        need.push(Number(m.servantId));
        const bonus = this.recomputeMemberBonus(m, ctxInfo);
        if (!bonus) return m;
        return {
          ...m,
          stage: bonus.stage,
          bonusDetail: { ...(m.bonusDetail || {}), ...bonus.detail },
          traitHits: bonus.traitHits,
          craftBonusDetails: bonus.craftBonusDetails,
        };
      });
      if (need.some((sid) => !(this.servantForms || {})[sid])) this.ensureServantForms(need);
      return out;
    },
    sameScoreActive(result) {
      return this.sameScoreListFiltered(result).length > 0 && this.sameScoreChoiceIndex(result) >= 0;
    },
    visibleResultTeam(result) {
      const team = this.displayedResultTeam(result);
      if (!this.resultSettings.hideSupport) return team;
      return team.filter((m) => !m.isSupport);
    },
    visibleResultCraftItems(member) {
      const items = this.resultCraftItems(member);
      if (!this.resultSettings.hideEmptyCraftSlots) return items;
      return items.filter((cm) => cm.craftId !== null && cm.craftId !== undefined && Number(cm.craftId) !== 0);
    },
    craftHitMembers(result, craftId) {
      const target = Number(craftId);
      const craft = this.craftById(target);
      // 按「当前显示的这支队伍」算：切同分阵容后，原阵容的命中数据就不对了
      const team = (this.displayedResultTeam(result) || []).filter((m) => !m.isSupport);
      if (craft) {
        const forms = this.servantForms || {};
        const traitsOf = (m) => (forms[m.servantId] || {})[String(m.stage || "fourth")] || null;
        const missing = team.filter((m) => !traitsOf(m)).map((m) => m.servantId);
        if (team.length && !missing.length) {
          const names = [];
          for (const m of team) {
            const eff = this.craftEffectOn(craft, traitsOf(m) || []);
            if (!eff) continue;
            const conds = eff.groups
              .map((g) => g.map((t) => this.traitLabel(t)).join(" + "))
              .filter(Boolean);
            names.push(`${this.resultMemberName(m)}${conds.length ? `（${conds.join(" 或 ")}）` : ""}`);
          }
          return names.join("、") || "未命中任何成员";
        }
        // 形态特性还没取全：把这批人取回来（同一批只发一次；取到后界面自动重算），
        // 别急着说「没命中」——原阵容的数据未必提过这张礼装
        if (missing.length) {
          this.ensureServantForms(missing);
          return "—（正在读取当前阵容的属性…）";
        }
      }
      // 兜底：引擎只对原阵容给过 traitHits（旧结果没有新阵容的逐人数据）
      const raw = (result && result.team) || [];
      if (!raw.some((m) => Array.isArray(m.traitHits))) return "—（旧引擎结果无此数据）";
      const hits = [];
      for (const m of raw) {
        if (m.isSupport) continue;
        const memberHits = (m.traitHits || []).filter((h) => Number(h.craftId) === target);
        if (!memberHits.length) continue;
        const name = m.name || (this.servantMap[m.servantId] ? this.servantMap[m.servantId].name : "") || m.servantId;
        const conditions = [];
        memberHits.forEach((h) => {
          (h.groups || []).forEach((g) => {
            const text = (g || []).map((t) => this.traitLabel(t)).join(" + ");
            if (text && !conditions.includes(text)) conditions.push(text);
          });
        });
        hits.push(`${name}${conditions.length ? `（${conditions.join(" 或 ")}）` : ""}`);
      }
      return hits.join("、") || "未命中任何成员";
    },
    resultMemberName(member) {
      if (!member) return "";
      const s = this.servantMap[member.servantId];
      return member.name || (s ? s.name : "") || member.servantId;
    },
    resultBondInfo(member, result) {
      if (!member || member.isSupport) return null;
      const s = this.servantMap[member.servantId];
      if (!s) return null;
      return this.servantBondInfo(s);
    },
    memberCraftsText(member) {
      return this.resultCraftItems(member)
        .map((cm) => cm.craftName || "无礼装")
        .filter(Boolean)
        .join(" + ") || "无礼装";
    },
    /** 「当前显示的这一支」用到的礼装（含助战可并入的那些），口径同引擎 `_effect_crafts` */
    displayedTeamEffectCrafts(team) {
      const list = team || [];
      const players = list.filter((m) => !m.isSupport);
      const sup = list.find((m) => m.isSupport) || {};
      return this.teamEffectCrafts({
        craftIds: players.map((m) => m.craftId),
        secondCraftIds: players.map((m) => m.secondCraftId),
        supportCraftId: sup.craftId === undefined ? null : sup.craftId,
        supportSecondCraftId: sup.secondCraftId === undefined ? null : sup.secondCraftId,
      });
    },
    /**
     * 这一行「当前显示」的队伍命中的特性礼装条件（替换 `r.traitCoverage`）。
     *
     * 2026-12-01 修：`r.traitCoverage` 是引擎对**本行原来那一支**算的，切同分阵容 / 换同分礼装后不变，
     * 于是展开详情里那排「命中的特性礼装条件」和对比表「特性覆盖」都还停在原阵容。
     * 口径照引擎 `evaluate.ts`：只算玩家位；满绊且「自身参与收益」关的那位加成记 0、也不计命中；
     * 一张特性礼装只要有一组条件全部命中就算，命中组的全部特性都计入覆盖。
     * 没换队 / 没换礼装（`displayedResultTeam` 原样返回同一数组）时直接用引擎值，免得和引擎算出两套。
     */
    displayedTraitCoverage(result) {
      const raw = (result && result.team) || [];
      const team = this.displayedResultTeam(result) || [];
      if (team === raw) return (result && result.traitCoverage) || [];
      const players = team.filter((m) => !m.isSupport);
      if (!players.length) return [];
      const traitCrafts = this.displayedTeamEffectCrafts(team)
        .map((c) => (typeof BondMath !== "undefined" ? BondMath.normCraft(c) : null))
        .filter((c) => c && c.isBond && c.bonusType === "trait" && c.groups && c.groups.length);
      if (!traitCrafts.length) return [];
      const forms = this.servantForms || {};
      const coverage = new Set();
      const missing = [];
      for (const m of players) {
        const flags = this.bondFlagsFor((this.box && this.box[m.servantId]) || {}, m.servantId);
        if (flags.maxBond && !flags.switch2) continue; // 引擎：这一位倍率记 0，特性也不计命中
        // 形态跟着「这一位在界面上用的那个形态」走（换人 / 换礼装后由 recomputeMemberBonus 写好）
        const traits = (forms[m.servantId] || {})[String(m.stage || "fourth")];
        if (!traits) {
          // 形态数据还没取到：这一帧先用引擎值，取回来（下面那次 ensure）自动重算
          missing.push(Number(m.servantId));
          continue;
        }
        const set = new Set(traits);
        for (const c of traitCrafts) {
          for (const g of c.groups) {
            if (g.every((t) => set.has(t))) for (const t of g) coverage.add(t);
          }
        }
      }
      if (missing.length) {
        this.ensureServantForms(missing);
        return (result && result.traitCoverage) || [];
      }
      return [...coverage].sort(); // 引擎 sortedStrings 也是直接 sort()
    },
    traitCoverageText(result) {
      return this.displayedTraitCoverage(result).map((t) => this.traitLabel(t)).join("、");
    },
    craftBonusDetailText(d) {
      if (!d) return "";
      const typeLabel = { universal: "通用", trait: "特性", support: "助战", flat: "固定" }[d.type] || "礼装";
      const name = d.craftName ? `「${d.craftName}」` : "";
      const value = d.type === "flat"
        ? `+${this.formatBondNumber(d.value)}`
        : `+${(Number(d.value || 0) * 100).toFixed(1).replace(/\.0$/, "")}%`;
      const groups = (d.groups || [])
        .map((g) => (g || []).map((t) => this.traitLabel(t)).join(" + "))
        .filter(Boolean);
      const cond = groups.length ? `（条件：${groups.join(" 或 ")}）` : "";
      return `${typeLabel}${name}：${value}${cond}`;
    },
    toggleCompareResult(result) {
      const rank = Number(result.rank);
      const idx = this.compareSelectedRanks.indexOf(rank);
      if (idx >= 0) this.compareSelectedRanks.splice(idx, 1);
      else this.compareSelectedRanks.push(rank);
    },
    openCompare() {
      if (this.compareResults.length >= 2) this.compareVisible = true;
    },
    closeCompare() {
      this.compareVisible = false;
    },
    async copyFeedbackSummary() {
      const selected = this.compareResults;
      if (!selected.length) {
        alert("请先在方案卡片上勾选要包含的方案（可多选）");
        return;
      }
      const full = this.resultSettings.feedbackMode === "full";
      const lines = [];
      lines.push(`FGO牵绊推荐器反馈摘要 v${this.info && this.info.version ? this.info.version : "?"}`);
      lines.push(`服务器：${this.serverRegion === "cn" ? "简中服" : "日服"}｜模式：${this.modeText()}｜策略：${this.strategyText(this.strategy)}`);
      lines.push(`Cost上限：${this.costLimit}｜计算档位：${this.qualityModeText(this.qualityMode)}｜包含方案：${selected.map((r) => `#${r.rank}`).join("、")}`);
      if (this.info && (this.info.dataUpdatedAt || this.info.dataRegion)) {
        lines.push(`数据版本：${this.info.dataUpdatedAt || "未知"}｜数据区：${this.info.dataRegion || "JP"}`);
      }
      if (this.lastSearchStats) {
        lines.push(`搜索：用时 ${this.lastSearchStats.elapsed}s｜处理 ${this.lastSearchStats.processed} 组合｜候选队伍 ${this.lastSearchStats.totalCandidates || 0}`);
      }

      if (full) {
        const excludedServants = Array.from(new Set([...(this.excludedServants || []), ...(this.simpleExcludedServants || [])].map(Number)));
        const genericNotParticipating = this.genericBondCrafts.filter((c) => !this.isCraftParticipating(c)).map((c) => Number(c.id));
        const cnUnavailable = this.serverRegion === "cn" ? (this.cnUnavailableCraftIds || []).map(Number) : [];
        const excludedCrafts = Array.from(new Set([...(this.excludedCrafts || []).map(Number), ...cnUnavailable, ...genericNotParticipating, ...(this.nonParticipatingCraftIds || []).map(Number)]));
        const supportExcluded = Array.from(new Set([...cnUnavailable, ...genericNotParticipating, ...(this.nonParticipatingCraftIds || []).map(Number)]));

        const fixedServantTexts = [];
        const fixedCraftTexts = [];
        const crownTexts = [];
        for (let i = 0; i < this.slots.length; i += 1) {
          const slot = this.slots[i];
          const pos = this.slotPosition(i);
          if (slot.isCrown) crownTexts.push(this.positionLabel(pos));
          if (slot.isSupport) continue;
          if (slot.servantId) fixedServantTexts.push(`${this.servantMap[slot.servantId]?.name || slot.servantId}@${this.positionLabel(pos)}`);
          if (slot.craftId) fixedCraftTexts.push(`${this.craftById(slot.craftId)?.name || slot.craftId}@${this.positionLabel(pos)}`);
        }
        const supportSlot = this.slots.find((s) => s.isSupport);
        // 2026-12-23：助战位还在但没选从者 ⇒ 引擎会按旧口径自动选一位助战（不是 6 个自家位）
        const supportText = supportSlot
          ? (supportSlot.servantId
            ? `${this.servantMap[supportSlot.servantId]?.name || supportSlot.servantId}` + (supportSlot.craftId ? `｜礼装：${this.craftById(supportSlot.craftId)?.name || supportSlot.craftId}` : "")
            : "自动（未指定时由引擎选择）")
          : "无（按 6 个自家从者算）";
        lines.push("");
        lines.push("【用于计算的队伍配置】");
        lines.push(`固定从者：${fixedServantTexts.join("、") || "无"}`);
        lines.push(`固定礼装：${fixedCraftTexts.join("、") || "无"}`);
        lines.push(`助战：${supportText}`);
        lines.push(`冠位位：${crownTexts.join("、") || "无"}`);
        const modeRoster = this.crownRosterForMode(this.mode);
        lines.push(`冠位名单：${modeRoster.length ? modeRoster.map((id) => this.servantMap[id]?.name || id).join("、") : "无"}（${this.crownModeOn ? "参与保送" : "本模式不参与"}）`);
        lines.push(`冠位名单名额：${this.crownRosterSummaryForMode()}`);
        lines.push(`排除从者：${excludedServants.length ? excludedServants.map((id) => this.servantMap[id]?.name || id).join("、") : "无"}`);
        lines.push(`排除礼装：${excludedCrafts.length ? excludedCrafts.map((id) => this.craftById(id)?.name || id).join("、") : "无"}`);
        lines.push(`助战排除礼装：${supportExcluded.length ? supportExcluded.map((id) => this.craftById(id)?.name || id).join("、") : "无"}`);

        const box = this.participatingBox();
        lines.push("");
        lines.push(`【参与计算的 Box（已排除）】共 ${box.length} 人`);
        for (const b of box) {
          lines.push(`  #${b.id} ${b.name}｜${b.class} ${b.rarity}★｜Cost ${b.cost}｜阶段 ${this.stageLabel(b.stage)}｜满绊 ${b.maxBond ? "是" : "否"}｜开关1 ${b.switch1 ? "开" : "关"}｜开关2 ${b.switch2 ? "开" : "关"}｜个人 +${(Number(b.personalBonus || 0) * 100).toFixed(2)}%｜光环 +${(Number(b.auraBonus || 0) * 100).toFixed(2)}%`);
        }

        const pool = this.feedbackCraftPool();
        lines.push("");
        lines.push(`【参与计算的礼装池】共 ${pool.length} 张`);
        for (const c of pool) {
          const effect = c.bonusType === "trait"
            ? `特性 +${(Number(c.bonusValue || 0) * 100).toFixed(1)}%（${c.trigger || "条件"}）`
            : `通用 +${(Number(c.bonusValue || 0) * 100).toFixed(1)}%`;
          lines.push(`  #${c.id} ${c.name}｜${c.rarity}★｜Cost ${c.cost}｜${effect}${c.flatBonus ? `｜固定 +${this.formatBondNumber(c.flatBonus)}` : ""}${c.repeatable ? "｜可重复" : ""}${c.isCustom ? "｜自定义" : ""}`);
        }
      }

      lines.push("");
      lines.push("【选中的方案】");
      for (const r of selected) {
        lines.push(`方案 #${r.rank}：x${Number(r.totalMultiplier).toFixed(3)}｜Cost ${r.costUsed}/${this.costLimit}${this.showsBondPoints(r) ? `｜预计牵绊 ${this.formatBondNumber(r.totalBondPoints)}` : ""}`);
        for (const m of r.team || []) {
          const name = m.isSupport ? `助战 ${this.resultMemberName(m)}` : this.resultMemberName(m);
          const crafts = this.resultCraftItems(m)
            .map((cm) => `${cm.craftName || "无礼装"}${cm.craftId !== null && cm.craftId !== undefined ? `(Cost ${this.craftCostById(cm.craftId)})` : ""}`)
            .filter(Boolean)
            .join(" + ");
          lines.push(`  ${this.positionLabel(m.position)}：${name}｜${crafts || "无礼装"}${m.isSupport ? "" : `｜x${Number(m.bonusDetail?.totalMultiplier || 0).toFixed(3)}`}`);
          if (!m.isSupport && m.craftBonusDetails && m.craftBonusDetails.length) {
            lines.push(`    礼装加成：${m.craftBonusDetails.map((d) => this.craftBonusDetailText(d)).join("；")}`);
          }
        }
        const coverage = this.displayedTraitCoverage(r);
        if (coverage.length) {
          lines.push(`  特性覆盖：${coverage.map((t) => this.traitLabel(t)).join("、")}`);
        }
        // 「选它就等于全选整组」：同分可替换阵容整组一起写进摘要，
        // 免得对方按摘要复现时只看到被合并后的那一支。
        const sameScore = this.sameScoreListFiltered(r);
        const hidden = this.sameScoreHiddenCount(r);
        if (sameScore.length >= 1) {
          const idx = this.sameScoreChoiceIndex(r);
          const shown = idx >= 0 ? idx + 1 : 0; // 0 = 本行原阵容
          const where = idx >= 0 ? `第 ${shown} 支` : "原阵容（不换人）";
          lines.push(`  ── 另有同分可替换阵容 ${this.sameScoreCount(r)} 支（分数完全相同 ${Number(r.totalMultiplier).toFixed(3)}x，礼装/站位相同）；本行当前显示${where}${hidden > 0 ? `（另有 ${hidden} 支含简易排除的从者，未列出）` : ""}：`);
          sameScore.forEach((alt, i) => {
            lines.push(`     同分${i + 1}${i + 1 === shown ? "（显示中）" : ""}：${this.sameScoreTeamText(r, alt)}`);
          });
        }
      }
      lines.push("");
      lines.push(full ? "（完整反馈摘要：含队伍配置、参与计算的 Box / 礼装池）" : "（简短反馈摘要；右键“复制反馈摘要”可切换完整模式）");
      try {
        await window.fgo.copyText(lines.join("\n"));
      } catch (e) {
        alert("复制失败：" + (e && e.message ? e.message : String(e)));
      }
    },
    servantBondInfo(s) {
      if (!s) return null;
      const b = this.box[s.id];
      if (!b || !b.checked) return null;
      let rank = Number(b.bondRank || 0);
      let max = Number(b.bondMaxRank || 0);
      // 旧数据/手动只有满绊标记时：按现有“满绊类型”给出可显示的上限
      if (rank <= 0 || max <= 0) {
        if (!b.maxBond) return null;
        if (b.switch1) { rank = 15; max = 15; }
        else { rank = 10; max = 10; }
      }
      if (rank <= 0) return null;
      if (max <= 0) max = Math.max(rank, 10);
      return {
        rank,
        max,
        text: `${rank}/${max}`,
        kind: b.maxBond ? (b.switch1 ? "active" : "full") : "",
      };
    },
    sortServantList(list, sortBy, sortOrder) {
      const dir = String(sortOrder) === "asc" ? 1 : -1;
      return (list || []).slice().sort((a, b) => {
        if (sortBy !== "bond") {
          return (Number(a.collectionNo) - Number(b.collectionNo)) * dir;
        }
        const ia = this.servantBondInfo(a);
        const ib = this.servantBondInfo(b);
        const ua = ia ? 0 : 1;
        const ub = ib ? 0 : 1;
        if (ua !== ub) return ua - ub; // 无牵绊数据的人始终排最后
        if (!ia || !ib) return (Number(a.collectionNo) - Number(b.collectionNo)) * dir;
        if (ia.rank !== ib.rank) return (ia.rank - ib.rank) * dir;
        if (ia.max !== ib.max) return (ia.max - ib.max) * dir;
        return (Number(a.collectionNo) - Number(b.collectionNo)) * dir;
      });
    },
    stageLabel(s) { return STAGE_LABELS[s] || s; },
    stageNumber(s) {
      if (String(s || "").startsWith("costume_")) return "灵衣";
      return { initial: 0, first: 1, second: 2, third: 3, fourth: 4 }[s] ?? "";
    },
    positionLabel(pos) { return POSITION_LABELS[pos] || pos; },
    slotServant(slot) { return this.servantMap[slot.servantId] || null; },
    craftById(craftId) {
      if (craftId === -10) return this.universal5Craft;
      if (craftId === 0 || (craftId && craftId < 0)) {
        const syn = this.otherCraftOptions.find((o) => o.id === craftId);
        if (syn) return syn;
        const generic = this.genericBondCrafts.find((o) => o.id === Number(craftId));
        if (generic) return generic;
      }
      return this.craftMap[craftId] || null;
    },
    slotCraft(slot) {
      return this.craftById(slot.craftId);
    },
    slotCraftAt(slot, index) {
      return index === 1 ? this.craftById(slot.secondCraftId) : this.slotCraft(slot);
    },
    slotCraftItems(slot) {
      const items = [{ index: 0, craftId: slot.craftId, craft: this.slotCraft(slot) }];
      // ⚠️ 必须用 crownModeOn（戴冠战 **和柱子战**），不能写 mode === "crown" ——
      //    2026-11-01 用户报"柱子战里给冠位从者固定位，看不到第二个礼装格"，就是这个条件漏了柱子战。
      if (this.crownModeOn && slot.isCrown) {
        items.push({ index: 1, craftId: slot.secondCraftId, craft: this.craftById(slot.secondCraftId) });
      }
      return items;
    },
    onServantDragStart(e, slotIndex) {
      const slot = this.slots[slotIndex];
      if (!slot || !slot.servantId) return;
      this.dragState = { type: "servant", slotIndex, craftIndex: null };
      try {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", `servant:${slotIndex}`);
      } catch (_) {
        // 旧环境不支持 dataTransfer 时忽略
      }
    },
    onCraftDragStart(e, slotIndex, craftIndex) {
      const slot = this.slots[slotIndex];
      if (!slot) return;
      const craftId = Number(craftIndex) === 1 ? slot.secondCraftId : slot.craftId;
      if (craftId === null || craftId === undefined || Number(craftId) === 0) return;
      this.dragState = { type: "craft", slotIndex, craftIndex: Number(craftIndex) };
      try {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", `craft:${slotIndex}:${craftIndex}`);
      } catch (_) {
        // 旧环境不支持 dataTransfer 时忽略
      }
    },
    onSlotDragOver(e, slotIndex) {
      if (!this.dragState.type) return;
      if (e) e.preventDefault();
      this.dragOverSlot = slotIndex;
      this.dragOverCraft = null;
    },
    onCraftDragOver(e, slotIndex, craftIndex) {
      if (!this.dragState.type) return;
      if (e) e.preventDefault();
      this.dragOverSlot = slotIndex;
      this.dragOverCraft = Number(craftIndex);
    },
    onSlotDrop(_e, slotIndex) {
      if (this.dragState.type === "servant") {
        this.swapSlots(this.dragState.slotIndex, slotIndex);
      } else if (this.dragState.type === "craft") {
        const sourceCraftIndex = Number(this.dragState.craftIndex);
        const targetSlot = this.slots[slotIndex];
        if (sourceCraftIndex === 0) {
          this.swapCraft(this.dragState.slotIndex, 0, slotIndex, 0);
        } else if (targetSlot && targetSlot.isCrown) {
          this.swapCraft(this.dragState.slotIndex, 1, slotIndex, 1);
        }
      }
      this.clearDragState();
    },
    onCraftDrop(_e, slotIndex, craftIndex) {
      if (this.dragState.type === "servant") {
        this.swapSlots(this.dragState.slotIndex, slotIndex);
      } else if (this.dragState.type === "craft") {
        this.swapCraft(
          this.dragState.slotIndex,
          this.dragState.craftIndex,
          slotIndex,
          Number(craftIndex)
        );
      }
      this.clearDragState();
    },
    swapSlots(a, b) {
      if (a === b || a === null || b === null) return;
      const left = this.slots[a];
      this.slots[a] = this.slots[b];
      this.slots[b] = left;
      // 拖拽换位后要重算冠位：名单里的从者换了位置也要自动吃两个礼装位（2026-11-01）
      this.applyRosterCrowns();
    },
    swapCraft(a, ai, b, bi) {
      if (a === b && Number(ai) === Number(bi)) return;
      const left = this.slots[a];
      const right = this.slots[b];
      if (!left || !right) return;
      const leftKey = Number(ai) === 1 ? "secondCraftId" : "craftId";
      const rightKey = Number(bi) === 1 ? "secondCraftId" : "craftId";
      const tmp = left[leftKey];
      left[leftKey] = right[rightKey];
      right[rightKey] = tmp;
    },
    clearDragState() {
      this.dragState = { type: null, slotIndex: null, craftIndex: null };
      this.dragOverSlot = null;
      this.dragOverCraft = null;
    },
    resultCraftItems(member) {
      const items = [{
        index: 0,
        craftId: member.craftId,
        craftName: member.craftName || "",
        craftType: member.craftType || "other",
        hasImage: this.hasCraftImageId(member.craftId),
      }];
      if (member.secondCraftId !== null && member.secondCraftId !== undefined) {
        items.push({
          index: 1,
          craftId: member.secondCraftId,
          craftName: member.secondCraftName || "",
          craftType: member.secondCraftType || "other",
          hasImage: this.hasCraftImageId(member.secondCraftId),
        });
      }
      return items;
    },
    resultMemberStage(member) {
      if (!member) return "";
      const stage = String(member.stage || "fourth");
      if (stage.startsWith("costume_")) {
        const cid = stage.split("_")[1];
        return this.costumeNames[String(cid)] ? `灵衣：${this.costumeNames[String(cid)]}` : "灵衣";
      }
      return this.stageLabel(stage);
    },
    resultMemberClass(member) {
      const s = member && this.servantMap[member.servantId];
      return s ? s.class : "";
    },
    /** 头像左上角的职阶图标：0 星黑卡、1~2 星铜卡、3 星银卡、4~5 星金卡（Beast 的其它形态共用兽阶图标） */
    servantClassIcon(servantId) {
      const s = this.servantMap && this.servantMap[Number(servantId)];
      if (!s) return "";
      const raw = String(s.class || "");
      const alias = { beastEresh: "Beast", unBeastOlgaMarie: "Beast" };
      const key = alias[raw] || CLASSES.find((c) => c.toLowerCase() === raw.toLowerCase());
      if (!key) return "";
      const rarity = Number(s.rarity);
      const tier = rarity === 0 ? "black" : rarity >= 4 ? "gold" : rarity === 3 ? "silver" : "bronze";
      return `./assets/class-icons/${tier}-${key}.png`;
    },
    resultBonusParts(member) {
      if (!member || member.isSupport || !member.bonusDetail) return [];
      const d = member.bonusDetail;
      const out = [];
      const percent = (v) => v ? `${(Number(v) * 100).toFixed(1).replace(/\.0$/, "")}%` : "";
      if (Number(d.frontlineBonus || 0) > 0) out.push({ label: "前排", value: percent(d.frontlineBonus) });
      if (Number(d.universalCraftBonus || 0) > 0) out.push({ label: "通用礼装", value: percent(d.universalCraftBonus) });
      if (Number(d.supportCraftBonus || 0) > 0) out.push({ label: "助战礼装", value: percent(d.supportCraftBonus) });
      if (Number(d.traitCraftBonus || 0) > 0) out.push({ label: "特性礼装", value: percent(d.traitCraftBonus) });
      if (Number(d.maxBondBonus || 0) > 0) out.push({ label: "满绊加成", value: percent(d.maxBondBonus) });
      if (Number(d.activityBonus || 0) > 0) out.push({ label: "活动加成", value: percent(d.activityBonus) });
      if (Number(d.auraBonus || 0) > 0) out.push({ label: "玛修光环", value: percent(d.auraBonus) });
      if (Number(d.personalBonus || 0) > 0) out.push({ label: "个人", value: percent(d.personalBonus) });
      if (Number(d.flatCraftBonus || 0) > 0) out.push({ label: "固定", value: `+${this.formatBondNumber(d.flatCraftBonus)}` });
      return out;
    },
    resultTeamCrafts(result) {
      if (!result || !Array.isArray(result.team)) return [];
      const seen = new Set();
      const out = [];
      for (const m of this.visibleResultTeam(result)) {
        const ids = [m.craftId, m.secondCraftId];
        for (const cid of ids) {
          if (cid === null || cid === undefined || cid === 0 || cid === "") continue;
          const key = Number(cid);
          if (seen.has(key)) continue;
          const c = this.craftById(cid);
          if (!c) continue;
          seen.add(key);
          out.push(c);
        }
      }
      return out;
    },
    craftEffect(c) {
      if (!c) return "";
      return c.detail || c.name || "";
    },
    customCraftDetail(c) {
      if (!c) return "";
      const isBond = c.craftType === "bond";
      const parts = [];
      const percent = Number(c.percentBonus || 0);
      const flat = Number(c.flatBonus || 0);
      if (percent > 0) parts.push(`牵绊加成 ${percent}%`);
      if (flat > 0) parts.push(`最终牵绊固定 +${flat}`);
      const groups = Array.isArray(c.conditionGroups) ? c.conditionGroups : [];
      let suffix = "";
      if (isBond && groups.length) {
        suffix = "（" + groups
          .map((g) => (Array.isArray(g) ? g.map((t) => this.traitLabel(t)).join(" 且 ") : ""))
          .filter(Boolean)
          .join(" 或 ") + "）";
      }
      return `自定义${isBond ? "牵绊" : "其他"}礼装${parts.length ? "：" + parts.join("、") + suffix : ""}`;
    },
    customToCraft(c) {
      if (!c) return null;
      const isBond = c.craftType === "bond";
      const groups = Array.isArray(c.conditionGroups) ? c.conditionGroups : [];
      const percent = Number(c.percentBonus || 0);
      const flat = Number(c.flatBonus || 0);
      const bonusType = isBond
        ? (groups.length ? "trait" : ((percent > 0 || flat > 0) ? "universal" : null))
        : null;
      return {
        id: Number(c.id),
        name: String(c.name || "").trim() || "未命名礼装",
        cost: Number(c.cost || 0),
        rarity: Number(c.rarity || 0),
        bonusType,
        bonusValue: percent / 100,
        supportBonus: 0,
        triggerTraitsJson: JSON.stringify(groups),
        detail: this.customCraftDetail(c),
        isBondCe: isBond,
        isEventLimited: false,
        craftType: c.craftType,
        flatBonus: flat,
        repeatable: !!c.repeatable,
        isCustom: true,
        enabled: c.enabled === false ? false : true,
        customRaw: c,
      };
    },
    hasCraftImageId(craftId) {
      const id = Number(craftId);
      if (!Number.isFinite(id) || id <= 0) return false;
      const key = String(id);
      if (this.localCraftFaces && this.localCraftFaces[key]) return true;
      if ((this.craftFaceBroken || []).includes(key)) return false;
      if (CRAFT_IMAGE_IDS.has(id)) return true;
      // 更新数据带来的新牵绊礼装：包里没有图，先当"有"，让 <img> 去触发一次按需补图
      return this.craftFaceAutoCandidate(this.craftById(id));
    },
    hasCraftImage(c) {
      return !!(c && c.id !== undefined && this.hasCraftImageId(c.id));
    },
    craftImagePathId(craftId) {
      const key = String(Number(craftId));
      const local = this.localCraftFaces && this.localCraftFaces[key];
      if (local) return local;
      return `./assets/craftface/${craftId}.png`;
    },
    craftImagePath(c) {
      return c && c.id !== undefined ? this.craftImagePathId(c.id) : "";
    },
    /** 同一件礼装在队伍里装了几件（含冠位第二礼装位）；>1 时界面上标 ×N */
    craftUseCount(craftId, team) {
      if (craftId === null || craftId === undefined) return 0;
      const list = team || this.slots || [];
      let n = 0;
      for (const s of list) {
        if (Number(s.craftId) === Number(craftId)) n += 1;
        if (s.secondCraftId !== null && s.secondCraftId !== undefined && Number(s.secondCraftId) === Number(craftId)) n += 1;
      }
      return n;
    },
    isGenericUniversal5Actual(c) {
      // 把普通（无助战加成）的 5% 通用牵绊礼装合并成上面的“通用5%”
      return (
        c &&
        !c.isCustom &&
        c.bonusType === "universal" &&
        Math.abs((c.bonusValue || 0) - 0.05) < 1e-9 &&
        !(Number(c.supportBonus || 0) > 0)
      );
    },
    isCnUnavailableCraft(c) {
      // 简中服模式下，把本地识别出的“国服尚未实装”礼装从可选库/自动计算中排除。
      // ⚠️ 柱子战例外：它的资源是**冻结的一套**（从者 ≤ 所罗门、礼装 ≤ 迦勒底之人、特性读冻结表），
      //    不随服务器/数据更新改变，所以不看「未实装」名单；否则这份名单一更新，
      //    「迦勒底之人」这种国服确实没有、但属于终章池子末尾的礼装就会从列表里消失。
      if (!c) return false;
      if (this.mode === "pillar") return false;
      return this.effectiveServerRegion === "cn" && this.cnUnavailableCraftSet.has(Number(c.id));
    },
    async setServerRegion(region) {
      const next = region === "cn" ? "cn" : "jp";
      const previous = this.serverRegion;
      if (previous === next) return;
      this.serverRegion = next;
      this.results = [];
      this.currentPage = 1;
      try {
        await window.fgo.setServerRegion(next);
        await this.reloadAllData();
      } catch (e) {
        this.serverRegion = previous;
        this.error = "保存服务器设置失败：" + (e.message || String(e));
      }
    },
    slotPosition(i) { return POSITION_KEYS[i]; },
    matchesClassFilter(servantClass, filterValue) {
      // 2026-12-23：职阶筛选改为多选（数组）；空数组 / 旧值 "all" 仍表示全部。
      const list = Array.isArray(filterValue)
        ? filterValue
        : (!filterValue || filterValue === "all" ? [] : [filterValue]);
      if (!list.length || list.includes("all")) return true;
      const c = String(servantClass || "").toLowerCase();
      return list.some((f) => {
        const ff = String(f || "").toLowerCase();
        if (!ff || ff === "all") return true;
        if (ff === "beast") return c.includes("beast");
        return c === ff;
      });
    },
    matchesCrownClassFilter(servantClass, crownFilter) {
      const groups = CROWN_CLASS_GROUPS[crownFilter];
      if (!groups) return true;
      return groups.some((g) => String(servantClass || "").toLowerCase() === g.toLowerCase());
    },
    crownClassFilters() { return CROWN_CLASS_FILTERS; },
    // ---------- 从者头像阶段（头像扩展） ----------
    normalizeAvatarStageChoice(value) {
      return value === "2" || value === "3" || value === "4" || value === "latest" ? value : "1";
    },
    avatarStageLabel(stage) {
      const v = this.normalizeAvatarStageChoice(stage);
      return v === "latest" ? "最新灵衣" : "第" + v + "阶段";
    },
    /**
     * 从者单独设置这一组数据（本机 localStorage，不进个人数据文件）：
     *   { avatar: { id: 头像阶段/灵衣 }, bondState: { id: "max" | "notMax" } }
     * 旧版的 fgoBondApp.avatarOverrides 作为迁移来源读入（新键存在后就不再读旧键）。
     */
    loadServantOverrides() {
      let avatar = {};
      let bond = {};
      let migrated = false;
      try {
        const raw = localStorage.getItem("fgoBondApp.servantOverrides");
        let group = null;
        if (raw) {
          try { group = JSON.parse(raw); } catch (_) { group = null; }
        }
        if (group && typeof group === "object" && !Array.isArray(group)) {
          avatar = group.avatar && typeof group.avatar === "object" ? group.avatar : {};
          bond = group.bondState && typeof group.bondState === "object" ? group.bondState : {};
        } else {
          // 迁移旧版的单独头像设置
          const legacyRaw = localStorage.getItem("fgoBondApp.avatarOverrides");
          if (legacyRaw) {
            try { avatar = JSON.parse(legacyRaw) || {}; } catch (_) { avatar = {}; }
            migrated = true;
          }
        }
      } catch (_) {
        avatar = {};
        bond = {};
      }
      const clean = {};
      for (const [id, val] of Object.entries(avatar || {})) {
        const sid = Number(id);
        if (!(sid > 0)) continue;
        if (["1", "2", "3", "4"].includes(val) || /^costume_\d+$/.test(String(val))) {
          clean[String(sid)] = val;
        } else if (val === "latest") {
          // 单个从者的「最新灵衣」选项已取消：旧值落到当前最新普通灵衣（同样跳过简易），下拉显示具体项。
          const cid = this.servantLatestCostumeId(sid);
          if (cid) clean[String(sid)] = `costume_${cid}`;
          migrated = true;
        }
      }
      const cleanBond = {};
      for (const [id, val] of Object.entries(bond || {})) {
        const sid = Number(id);
        if (!(sid > 0)) continue;
        if (val === "max" || val === "notMax") cleanBond[String(sid)] = val;
        else migrated = true;
      }
      this.avatarOverrides = clean;
      this.bondStateOverrides = cleanBond;
      if (migrated) this.persistServantOverrides();
    },
    /** 兼容旧名字：现在头像单独设置和满绊判定存在同一组数据里 */
    loadAvatarOverrides() {
      this.loadServantOverrides();
    },
    persistServantOverrides() {
      try {
        localStorage.setItem("fgoBondApp.servantOverrides", JSON.stringify({ // platform-ok 本机从者单独设置（纯偏好）
          avatar: this.avatarOverrides || {},
          bondState: this.bondStateOverrides || {},
        }));
      } catch (_) {
        /* 本地存储不可用时仅本次生效 */
      }
    },
    persistAvatarOverrides() {
      this.persistServantOverrides();
    },
    servantAvatarPreference(id) {
      const v = this.avatarOverrides && this.avatarOverrides[String(id)];
      return ["1", "2", "3", "4"].includes(v) || /^costume_\d+$/.test(String(v)) ? v : "";
    },
    /** 某位从者当前区服下最新的一件普通灵衣（ID 最大；简易灵衣/眼镜灵衣不参与） */
    servantLatestCostumeId(id) {
      const s = this.servantMap && this.servantMap[id];
      let best = 0;
      for (const cid of (s && s.costumes) || []) {
        const n = Number(cid);
        if ((this.costumeKinds && this.costumeKinds[String(n)]) === "simple") continue;
        if (Number.isFinite(n) && n > best) best = n;
      }
      return best;
    },
    /** 从者设置里的头像选择：列出该从者全部灵衣（简易也列出并标注） */
    servantAvatarCostumeOptions(id) {
      const s = this.servantMap && this.servantMap[id];
      return ((s && s.costumes) || []).map((cid) => {
        const key = String(cid);
        const name = this.costumeNames && this.costumeNames[key];
        const base = name ? `灵衣：${name}` : `灵衣 ${cid}`;
        return {
          value: `costume_${cid}`,
          label: (this.costumeKinds && this.costumeKinds[key]) === "simple" ? base + "（简易）" : base,
        };
      });
    },
    /** 把「全局 / 单独」和「最新灵衣」解析成宿主认识的具体变体（1~4 / costume_<id>） */
    servantAvatarVariant(id) {
      const own = this.servantAvatarPreference(id);
      if (own && own.startsWith("costume_")) return own;
      const stage = this.normalizeAvatarStageChoice(own || (this.resultSettings && this.resultSettings.avatarStage));
      if (stage === "latest") {
        const cid = this.servantLatestCostumeId(id);
        return cid ? `costume_${cid}` : "4";
      }
      return stage;
    },
    avatarExpansionReady() {
      return !!(this.avatarExpansion && Number(this.avatarExpansion.downloaded) > 0);
    },
    avatarExpansionSummary() {
      const e = this.avatarExpansion || {};
      if (e.downloading) return `正在下载 ${e.downloaded || 0}/${e.total || 0} 张…`;
      if (!e.total) return "未下载";
      const mb = (Number(e.bytes || 0) / 1048576).toFixed(1);
      if (e.installed) return `已下载全部 ${e.total} 张（${mb} MB）`;
      if (e.downloaded > 0) return `已下载 ${e.downloaded}/${e.total} 张（${mb} MB），可再点「下载全部」补齐`;
      return `未下载（共 ${e.total} 张）`;
    },
    avatarBasePath(servantId) {
      const local = this.localAvatars && this.localAvatars[String(servantId)];
      if (local) return local;
      return `./assets/servantface/${servantId}.png`;
    },
    avatarPath(servantId) {
      let variant = "1";
      if (typeof this.servantAvatarVariant === "function") variant = this.servantAvatarVariant(servantId) || "1";
      if (variant !== "1") {
        const url = this.avatarVariantUrls && this.avatarVariantUrls[`${servantId}:${variant}`];
        if (url) return url;
      }
      if (typeof this.avatarBasePath === "function") return this.avatarBasePath(servantId);
      const local = this.localAvatars && this.localAvatars[String(servantId)];
      if (local) return local;
      return `./assets/servantface/${servantId}.png`;
    },
    /** 把当前所有从者需要的变体头像从宿主读成 data URL；每次只保留当前需要的变体。 */
    async refreshAvatarVariantUrls() {
      const api = window.fgo;
      if (!api || typeof api.getAvatarData !== "function") return;
      const seq = (this.avatarVariantRequestSeq || 0) + 1;
      this.avatarVariantRequestSeq = seq;
      const needed = {};
      for (const s of this.servants || []) {
        const variant = this.servantAvatarVariant(s.id);
        if (variant !== "1") needed[`${s.id}:${variant}`] = { id: s.id, variant };
      }
      const next = {};
      for (const [key, url] of Object.entries(this.avatarVariantUrls || {})) {
        if (needed[key]) next[key] = url;
      }
      this.avatarVariantUrls = next;
      const keys = Object.keys(needed).filter(
        (key) => !next[key] && !(this.avatarVariantFailed && this.avatarVariantFailed[key])
      );
      if (!keys.length) return;
      let cursor = 0;
      const batch = Object.assign({}, next);
      const worker = async () => {
        for (;;) {
          const i = cursor;
          cursor += 1;
          if (i >= keys.length) return;
          const key = keys[i];
          const item = needed[key];
          try {
            const r = await api.getAvatarData(item.id, item.variant);
            if (seq !== this.avatarVariantRequestSeq) return;
            if (r && r.ok && r.dataUrl) batch[key] = r.dataUrl;
            else this.avatarVariantFailed = Object.assign({}, this.avatarVariantFailed, { [key]: true });
          } catch (_) {
            if (seq !== this.avatarVariantRequestSeq) return;
            this.avatarVariantFailed = Object.assign({}, this.avatarVariantFailed, { [key]: true });
          }
          if ((i + 1) % 24 === 0) this.avatarVariantUrls = Object.assign({}, batch);
        }
      };
      await Promise.all(Array.from({ length: Math.min(6, keys.length) }, worker));
      if (seq !== this.avatarVariantRequestSeq) return;
      this.avatarVariantUrls = Object.assign({}, batch);
    },
    async loadAvatarExpansionStatus() {
      const api = window.fgo;
      if (!api || typeof api.getAvatarExpansionStatus !== "function") return;
      try {
        const s = await api.getAvatarExpansionStatus();
        if (!s || !s.ok) return;
        this.avatarExpansion = Object.assign({}, this.avatarExpansion, {
          available: true,
          downloading: !!s.downloading,
          installed: !!s.installed,
          total: Number(s.total || 0),
          downloaded: Number(s.downloaded || 0),
          bytes: Number(s.bytes || 0),
          failed: Number(s.failed || 0),
        });
        if (s.downloading) this.ensureAvatarExpansionPolling();
        else this.stopAvatarExpansionPolling();
        // 一张都没有（且不在下载）时，非第 1 阶段的选择已经无从显示：统一回到默认第 1 阶段。
        if (!s.downloading && Number(s.total || 0) > 0 && Number(s.downloaded || 0) === 0) {
          let changed = false;
          if (this.resultSettings.avatarStage !== "1") {
            this.resultSettings.avatarStage = "1";
            changed = true;
          }
          if (this.avatarOverrides && Object.keys(this.avatarOverrides).length) {
            this.avatarOverrides = {};
            this.persistAvatarOverrides();
            changed = true;
          }
          if (changed) this.persistResultSettings();
        }
      } catch (err) {
        if (!this.avatarExpansion.downloading) {
          this.avatarExpansion = Object.assign({}, this.avatarExpansion, { error: (err && err.message) || String(err) });
        }
      }
    },
    ensureAvatarExpansionPolling() {
      if (this._avatarPollTimer) return;
      this._avatarPollTimer = setInterval(() => {
        this.loadAvatarExpansionStatus();
      }, 600);
    },
    stopAvatarExpansionPolling() {
      if (this._avatarPollTimer) {
        clearInterval(this._avatarPollTimer);
        this._avatarPollTimer = null;
      }
    },
    async downloadAvatarExpansion() {
      if (!window.fgo || typeof window.fgo.downloadAvatarExpansion !== "function") return;
      if (this.avatarExpansion.downloading) return;
      this.avatarExpansion = Object.assign({}, this.avatarExpansion, { downloading: true, error: "" });
      this.ensureAvatarExpansionPolling();
      let result = null;
      let message = "";
      try {
        result = await window.fgo.downloadAvatarExpansion();
      } catch (err) {
        message = (err && err.message) || String(err);
      }
      this.avatarExpansion = Object.assign({}, this.avatarExpansion, { downloading: false });
      await this.loadAvatarExpansionStatus();
      this.avatarVariantFailed = {};
      if (message) {
        this.avatarExpansion = Object.assign({}, this.avatarExpansion, { error: message });
        return;
      }
      if (result && result.failed > 0) {
        this.avatarExpansion = Object.assign({}, this.avatarExpansion, {
          error: `有 ${result.failed} 张没有下载成功，可再点一次「下载全部」补齐。`,
        });
      }
      await this.refreshAvatarVariantUrls();
    },
    async deleteAvatarExpansion() {
      if (!window.fgo || typeof window.fgo.deleteAvatarExpansion !== "function") return;
      if (this.avatarExpansion.downloading) return;
      const mb = (Number(this.avatarExpansion.bytes || 0) / 1048576).toFixed(1);
      if (
        !confirm(
          `确定删除已下载的从者头像扩展吗？\n\n将删除约 ${mb} MB 的扩展图片，并把全局和从者单独设置的头像阶段都恢复为第 1 阶段。`
        )
      ) {
        return;
      }
      try {
        await window.fgo.deleteAvatarExpansion();
        this.resultSettings.avatarStage = "1";
        this.persistResultSettings();
        this.avatarOverrides = {};
        this.persistAvatarOverrides();
        this.avatarVariantUrls = {};
        this.avatarVariantFailed = {};
        this.avatarExpansion = Object.assign({}, this.avatarExpansion, { error: "" });
        await this.loadAvatarExpansionStatus();
        await this.refreshAvatarVariantUrls();
      } catch (err) {
        this.avatarExpansion = Object.assign({}, this.avatarExpansion, { error: (err && err.message) || String(err) });
      }
    },
    async onAvatarStageChanged() {
      this.resultSettings.avatarStage = this.normalizeAvatarStageChoice(this.resultSettings.avatarStage);
      this.persistResultSettings();
      this.avatarVariantFailed = {};
      await this.refreshAvatarVariantUrls();
    },
    async setServantAvatarPreference(id, value) {
      const next = Object.assign({}, this.avatarOverrides || {});
      if (["1", "2", "3", "4"].includes(value) || /^costume_\d+$/.test(String(value))) next[String(id)] = value;
      else delete next[String(id)];
      this.avatarOverrides = next;
      this.persistAvatarOverrides();
      this.avatarVariantFailed = {};
      await this.refreshAvatarVariantUrls();
    },
    markAvatarBroken(id) {
      const key = String(id);
      const variant = typeof this.servantAvatarVariant === "function" ? this.servantAvatarVariant(key) : "1";
      const vkey = `${key}:${variant}`;
      // 变体读取成功但 data URL 坏了：退回基础头像并标记失败，别把整张头像藏掉。
      if (variant !== "1" && this.avatarVariantUrls && this.avatarVariantUrls[vkey]) {
        const next = Object.assign({}, this.avatarVariantUrls);
        delete next[vkey];
        this.avatarVariantUrls = next;
        this.avatarVariantFailed = Object.assign({}, this.avatarVariantFailed, { [vkey]: true });
        return;
      }
      if (!this.avatarBroken.includes(key)) this.avatarBroken.push(key);
      // 头像缺失时顺手补一张（每个 id 只试一次）
      this.requestAvatar(key);
    },
    /**
     * 取一张本机没有的基础头像（第 1 阶段）：主进程先找本地，没有才去下载。
     * 拿到后换成 data URL 显示；拿不到就维持"没有头像"的现状，不弹错、不重试。
     */
    async requestAvatar(id) {
      const key = String(id);
      if (this.avatarTried[key]) return;
      this.avatarTried[key] = true;
      const api = window.fgo;
      if (!api || typeof api.getAvatarData !== "function") return;
      try {
        const r = await api.getAvatarData(key);
        if (!r || !r.ok || !r.dataUrl) return;
        this.localAvatars = Object.assign({}, this.localAvatars, { [key]: r.dataUrl });
        const idx = this.avatarBroken.indexOf(key);
        if (idx >= 0) this.avatarBroken.splice(idx, 1);
      } catch (_) {
        // 取不到就当作没有头像（与现状一致），不打扰用户
      }
    },
    /** 更新数据之后重试之前坏掉的头像（这时本地多半已经补上了，不会再走网络） */
    retryBrokenAvatars() {
      const ids = this.avatarBroken.slice();
      this.avatarTried = {};
      ids.forEach((id) => this.requestAvatar(id));
    },
    // ---------------- 牵绊礼装卡面：包里没有时按需补（与头像同一套做法） ----------------
    /** 要不要走"缺图自愈"：只认牵绊礼装；通用系列（-10 / -20~-22）与自定义礼装都不走 */
    craftFaceAutoCandidate(c) {
      if (!c) return false;
      const id = Number(c.id);
      if (!Number.isFinite(id) || id <= 0) return false;
      if (c.isCustom || c.isGenericCraft) return false;
      return c.isBondCe === true || Number(c.isBondCe) === 1;
    },
    /** <img> 报错时调用：记下来（别反复 404）并顺手补一张 */
    markCraftFaceBroken(id) {
      const key = String(Number(id));
      if (!Number.isFinite(Number(key))) return;
      if (!(this.craftFaceBroken || []).includes(key)) {
        this.craftFaceBroken = [...(this.craftFaceBroken || []), key];
      }
      this.requestCraftFace(key);
    },
    /**
     * 取一张本机没有的卡面：主进程先找本地（运行时补下来的），没有才去下载。
     * 拿到后换成 data URL 显示；拿不到就维持"没有卡面"的现状，不弹错、不重试。
     */
    async requestCraftFace(id) {
      const key = String(Number(id));
      if (!Number.isFinite(Number(key)) || Number(key) <= 0) return;
      if (this.craftFaceTried[key]) return;
      this.craftFaceTried[key] = true;
      const api = window.fgo;
      if (!api || typeof api.getCraftFaceData !== "function") return;
      try {
        const r = await api.getCraftFaceData(key);
        if (!r || !r.ok || !r.dataUrl) return;
        this.localCraftFaces = Object.assign({}, this.localCraftFaces, { [key]: r.dataUrl });
        this.craftFaceBroken = (this.craftFaceBroken || []).filter((k) => k !== key);
      } catch (_) {
        // 取不到就当作没有卡面（与现状一致），不打扰用户
      }
    },
    /** 更新数据之后：牵绊礼装里包里没有图的，一次性主动补（不用等 404 才触发） */
    retryMissingCraftFaces() {
      const ids = (this.bondCrafts || []).map((c) => Number(c.id));
      const missing = [];
      for (const id of ids) {
        if (!Number.isFinite(id) || id <= 0) continue;
        const key = String(id);
        if (CRAFT_IMAGE_IDS.has(id)) continue;
        if (this.localCraftFaces && this.localCraftFaces[key]) continue;
        missing.push(key);
      }
      if (!missing.length) return;
      // 上一轮失败的允许重试（否则 craftFaceTried 会把它永久挡住）
      const tried = Object.assign({}, this.craftFaceTried || {});
      missing.forEach((key) => delete tried[key]);
      this.craftFaceTried = tried;
      missing.forEach((key) => this.requestCraftFace(key));
    },
    // ---------------- 诊断日志（设置里查看 / 复制；安卓端最需要，桌面也有） ----------------
    diagLogAvailable() {
      return !!(window.fgo && typeof window.fgo.getDiagnosticLog === "function");
    },
    async loadDiagnosticLog() {
      this.diagLogNote = "";
      try {
        const r = await window.fgo.getDiagnosticLog();
        this.diagLogText = (r && r.text) || "";
        this.diagLogLines = this.diagLogText ? this.diagLogText.split("\n").length : 0;
        this.diagLogLoaded = true;
      } catch (e) {
        this.diagLogText = "";
        this.diagLogLines = 0;
        this.diagLogLoaded = true;
        this.diagLogNote = "读取失败：" + (e && e.message ? e.message : String(e));
      }
    },
    async copyDiagnosticLog() {
      if (!this.diagLogText) return;
      try {
        await window.fgo.copyText(this.diagLogText);
        this.diagLogNote = "已复制到剪贴板";
      } catch (e) {
        this.diagLogNote = "复制失败：" + (e && e.message ? e.message : String(e));
      }
    },
    async clearDiagnosticLog() {
      try {
        await window.fgo.clearDiagnosticLog();
        this.diagLogText = "";
        this.diagLogLines = 0;
        this.diagLogLoaded = true;
        this.diagLogNote = "已清空";
      } catch (e) {
        this.diagLogNote = "清空失败：" + (e && e.message ? e.message : String(e));
      }
    },
    /**
     * 触屏设备（安卓 / 安卓模拟器 / 手机）上没有"悬停"，但安卓 WebView 会在点按时补发
     * mouseenter / mousemove，导致提示条弹出后**不会消失**（因为没有 mouseleave）。
     * 用户明确要求安卓端不要这个提示 → 触屏设备直接禁用（桌面端行为不变）。
     */
    hoverTipDisabled() {
      try {
        if (navigator.maxTouchPoints > 0) return true;
        if (window.matchMedia && window.matchMedia("(hover: none)").matches) return true;
      } catch (_) {
        /* 忽略探测失败 */
      }
      return false;
    },
    showHover(e, servant) {
      if (!servant) return;
      if (this.dragSelectActive()) return;
      if (this.hoverTipDisabled()) return;
      clearTimeout(this._hoverTimer);
      this._hoverTimer = setTimeout(() => {
        this.hover = { visible: true, x: e.clientX + 14, y: e.clientY + 14, text: servant.name };
      }, 600);
    },
    moveHover(e) {
      if (this.hover.visible) {
        this.hover.x = e.clientX + 14;
        this.hover.y = e.clientY + 14;
      }
    },
    hideHover() {
      clearTimeout(this._hoverTimer);
      this.hover.visible = false;
    },

    // ---------------- 按住滑动批量选择（仅电脑端鼠标 / 触控板） ----------------
    // 手感对齐"选文本"：
    //   · 按住不动 → 交给原有 click（单击行为完全不变）
    //   · 按住 + 滑动 → 起点到当前格划出连续区间，按"起点状态取反"预览
    //   · 往回拖 → 划出区间的格子自动恢复原状态（不是"划过就留下"）
    //   · 松手 → 一次性提交（只写一次库）
    dragSelectActive() {
      return !!(this._drag && this._drag.active);
    },
    // 单元格"生效状态"：拖动预览优先，否则取真实状态
    cellState(kind, id) {
      const key = String(id);
      const pending = this.dragSelectPending;
      if (pending && Object.prototype.hasOwnProperty.call(pending, key)) return !!pending[key];
      if (kind === "owned") return !!(this.box[id] && this.box[id].checked);
      if (kind === "batch") return this.batchSelectedServants.includes(id);
      return this.isExcludedServant(id);
    },
    dragGridOf(el) {
      return el && el.closest ? el.closest(".box-grid, .exclusion-grid") : null;
    },
    dragIndexAtPoint(d, x, y) {
      // 用 elementsFromPoint（复数）：菜单/气泡这类浮层可能还盖在格子上
      // （触摸端"长按弹菜单→继续滑"时，菜单这一帧还没从 DOM 里消失），
      // 单数版只会返回最上面那个浮层，导致选区圈不到底下的格子。
      const stack = document.elementsFromPoint ? document.elementsFromPoint(x, y) : [document.elementFromPoint(x, y)];
      for (const el of stack) {
        const cell = el && el.closest ? el.closest("[data-cell-id]") : null;
        if (cell && d.container.contains(cell)) {
          const idx = d.cells.indexOf(cell);
          if (idx >= 0) return idx;
        }
      }
      // 指针移出网格：停在上一次的位置，不越界也不乱跳
      return d.lastIndex;
    },
    dragRequeryCells(d) {
      const first = d.cells[d.anchorIndex];
      if (first && first.isConnected) return;
      d.cells = Array.from(d.container.querySelectorAll("[data-cell-id]"));
      const again = d.cells.findIndex((el) => Number(el.dataset.cellId) === d.id);
      if (again >= 0) d.anchorIndex = again;
    },
    dragPreviewTo(d, idx) {
      const lo = Math.max(0, Math.min(d.anchorIndex, idx));
      const hi = Math.min(d.cells.length - 1, Math.max(d.anchorIndex, idx));
      const next = {};
      for (let i = lo; i <= hi; i++) {
        const el = d.cells[i];
        if (el) next[String(el.dataset.cellId)] = d.target;
      }
      // 整体替换：被拖出去的格子自动回到真实状态
      this.dragSelectPending = next;
    },
    onCellDragStart(event, kind, id) {
      if (event.button !== 0) return;            // 只认左键（右键留给详情菜单）
      // 只做电脑端：安卓是触摸滚动列表，别去抢事件（否则可能卡住滚动）
      try { if (this.isAndroidPlatform && this.isAndroidPlatform()) return; } catch (_) { /* ignore */ }
      if (this.dragSelectActive()) return;
      const container = this.dragGridOf(event.currentTarget);
      if (!container) return;
      const cells = Array.from(container.querySelectorAll("[data-cell-id]"));
      const anchorIndex = cells.findIndex((el) => Number(el.dataset.cellId) === Number(id));
      if (anchorIndex < 0) return;
      event.preventDefault();                     // 阻止图片原生拖动 / 文本选择
      this.hideHover();
      this._drag = {
        active: true, kind, id: Number(id), container, cells,
        anchorIndex, target: !this.cellState(kind, id),   // 起点取反 = 本次操作方向
        startX: event.clientX, startY: event.clientY,
        lastX: event.clientX, lastY: event.clientY,
        moved: false, lastIndex: anchorIndex, autoDy: 0, raf: null,
      };
      window.addEventListener("mousemove", this.onCellDragMove, { passive: false });
      window.addEventListener("mouseup", this.onCellDragEnd);
    },
    onCellDragMove(event) {
      const d = this._drag;
      if (!d || !d.active) return;
      d.lastX = event.clientX;
      d.lastY = event.clientY;
      if (!d.moved) {
        if (Math.abs(event.clientX - d.startX) < 4 && Math.abs(event.clientY - d.startY) < 4) return;
        d.moved = true;
        document.body.classList.add("drag-selecting");
        this.dragPreviewTo(d, d.anchorIndex);
        this.startDragAutoScroll(d);
      }
      event.preventDefault();
      this.dragRequeryCells(d);
      const idx = this.dragIndexAtPoint(d, event.clientX, event.clientY);
      if (idx !== d.lastIndex) {
        d.lastIndex = idx;
        this.dragPreviewTo(d, idx);
      }
      this.updateDragAutoScroll(d);
    },
    updateDragAutoScroll(d) {
      const rect = d.container.getBoundingClientRect();
      const EDGE = 44;
      const MAX = 18;
      if (d.lastY < rect.top + EDGE) d.autoDy = -Math.min(MAX, Math.max(4, (rect.top + EDGE - d.lastY) / 2));
      else if (d.lastY > rect.bottom - EDGE) d.autoDy = Math.min(MAX, Math.max(4, (d.lastY - (rect.bottom - EDGE)) / 2));
      else d.autoDy = 0;
    },
    startDragAutoScroll(session) {
      const s = session || this._drag;
      if (!s || s.raf) return;
      const step = () => {
        const d = s;
        if (!d || !d.active) return;
        if (d.autoDy) {
          const before = d.container.scrollTop;
          d.container.scrollTop = before + d.autoDy;
          if (d.container.scrollTop !== before) {
            const idx = this.dragIndexAtPoint(d, d.lastX, d.lastY);
            if (idx !== d.lastIndex) {
              d.lastIndex = idx;
              this.dragPreviewTo(d, idx);
            }
          }
        }
        d.raf = requestAnimationFrame(step);
      };
      s.raf = requestAnimationFrame(step);
    },
    async onCellDragEnd() {
      const d = this._drag;
      window.removeEventListener("mousemove", this.onCellDragMove);
      window.removeEventListener("mouseup", this.onCellDragEnd);
      this._drag = null;
      document.body.classList.remove("drag-selecting");
      if (d && d.raf) cancelAnimationFrame(d.raf);
      if (!d || !d.moved) {
        this.dragSelectPending = {};   // 没滑动 = 普通单击，交回原 click 处理
        return;
      }
      const pending = this.dragSelectPending;
      this.dragSelectPending = {};
      // 松手后浏览器还会补一个 click（落在起点与终点公共祖先上）→ 屏蔽掉，否则会多切一格
      this._suppressDragClick = true;
      setTimeout(() => { this._suppressDragClick = false; }, 0);
      await this.commitDragSelection(d.kind, pending);
    },
    dragClickSuppressed() {
      if (this._suppressDragClick) return true;
      if (this.dragSelectActive()) return true;
      return false;
    },
    async commitDragSelection(kind, pending) {
      const ids = Object.keys(pending || {}).map(Number);
      if (!ids.length) return;
      if (kind === "exclusion") {
        const set = new Set(this.excludedServants.map(Number));
        for (const id of ids) { if (pending[String(id)]) set.add(id); else set.delete(id); }
        this.excludedServants = Array.from(set);
        await this.persistExclusions();
        return;
      }
      if (kind === "batch") {
        const set = new Set(this.batchSelectedServants.map(Number));
        for (const id of ids) { if (pending[String(id)]) set.add(id); else set.delete(id); }
        this.batchSelectedServants = this.ownedServants.map((s) => s.id).filter((id) => set.has(id));
        return;
      }
      // owned：副作用对齐 toggleOwned（取消持有时清满绊/开关、并从队伍里摘掉），但只存一次
      for (const id of ids) {
        const b = this.box[id];
        if (!b) continue;
        const want = !!pending[String(id)];
        if (!!b.checked === want) continue;
        b.checked = want;
        if (!want) {
          b.maxBond = false;
          b.switch1 = false;
          b.switch2 = false;
          for (const slot of this.slots) {
            if (slot.servantId === id) { slot.servantId = null; slot.craftId = null; slot.secondCraftId = null; }
          }
        }
      }
      await this.persistBox();
    },

    // ---------------- 触摸端（安卓）：长按菜单 + 长按后滑动批量选择 ----------------
    // 手感（与桌面版同一套划选内核，区别只在"怎么启动"）：
    //   · 快速滑动           → 就是滚列表（没长按就不抢事件）
    //   · 长按不动 0.5 秒    → 弹出自己的菜单（从者设置 / 从者属性），可以抬手去点
    //   · 长按后手指不松继续滑 → 菜单淡出，直接进入划选，抬手提交
    // 为什么不用系统自带的长按菜单：那个菜单我们关不掉，也挡着格子（详见 CONTEXT 文档）
    onCellTouchStart(event, kind, id) {
      if (this._touch) return;
      const t = event.touches && event.touches[0];
      if (!t) return;
      const container = this.dragGridOf(event.currentTarget);
      if (!container) return;
      const cells = Array.from(container.querySelectorAll("[data-cell-id]"));
      const anchorIndex = cells.findIndex((el) => Number(el.dataset.cellId) === Number(id));
      if (anchorIndex < 0) return;
      const d = {
        kind, id: Number(id), container, cells, anchorIndex,
        target: !this.cellState(kind, id),
        startX: t.clientX, startY: t.clientY, lastX: t.clientX, lastY: t.clientY,
        mode: "idle", lastIndex: anchorIndex, autoDy: 0, raf: null,
        timer: setTimeout(() => this.enterTouchMenu(d), 500),
      };
      this._touch = d;
      window.addEventListener("touchmove", this.onCellTouchMove, { passive: false });
      window.addEventListener("touchend", this.onCellTouchEnd);
      window.addEventListener("touchcancel", this.onCellTouchCancel);
    },
    enterTouchMenu(d) {
      if (this._touch !== d || d.mode !== "idle") return;
      d.mode = "menu";
      this.hideHover();
      // 安卓长按也走统一定位（渲染后按实测尺寸夹进窗口）
      this.openContextMenuAt({ clientX: d.startX, clientY: d.startY }, { target: "box", servantId: d.id });
      try { if (navigator.vibrate) navigator.vibrate(12); } catch (_) { /* 没权限就算了 */ }
    },
    onCellTouchMove(event) {
      const d = this._touch;
      if (!d) return;
      const t = event.touches && event.touches[0];
      if (!t) return;
      d.lastX = t.clientX;
      d.lastY = t.clientY;
      const dist = Math.hypot(t.clientX - d.startX, t.clientY - d.startY);
      if (d.mode === "idle") {
        // 还没长按成功就滑动 → 判定为滚列表，彻底让开（不 preventDefault）
        if (dist > 15) { clearTimeout(d.timer); this.endTouchSession(); }
        return;
      }
      // 已经进菜单 / 划选：这整个手势都不许列表跟着滚
      if (event.cancelable) event.preventDefault();
      if (d.mode === "menu") {
        if (dist <= 15) return;
        d.mode = "select";
        this.closeContextMenu();               // 菜单淡出，进入划选
        document.body.classList.add("drag-selecting");
        this.dragRequeryCells(d);
        d.lastIndex = d.anchorIndex;
        this.updateDragAutoScroll(d);
        this.startDragAutoScroll(d);
        // 不 return：这一次滑动就该把选区算到当前格子（否则手指划一下就停会只圈到起点）
      }
      this.dragRequeryCells(d);
      const idx = this.dragIndexAtPoint(d, t.clientX, t.clientY);
      if (idx !== d.lastIndex) {
        d.lastIndex = idx;
        this.dragPreviewTo(d, idx);
      }
      this.updateDragAutoScroll(d);
    },
    onCellTouchEnd(event) {
      const d = this._touch;
      if (!d) return;
      clearTimeout(d.timer);
      if (d.mode === "idle") {
        this.endTouchSession();                // 普通点按：交给原有 click
        return;
      }
      // 长按（菜单 or 划选）都要吃掉这次合成 click：
      // 否则会多切一格、或者刚弹出的菜单被根节点的 click 立刻关掉
      if (event.cancelable) event.preventDefault();
      this._suppressDragClick = true;
      setTimeout(() => { this._suppressDragClick = false; }, 0);
      if (d.mode === "select") {
        const pending = this.dragSelectPending;
        this.dragSelectPending = {};
        this.endTouchSession();
        this.commitDragSelection(d.kind, pending);
      } else {
        this.endTouchSession();                // 菜单留着，等用户点
      }
    },
    onCellTouchCancel() {
      this.closeContextMenu();
      this.dragSelectPending = {};
      this.endTouchSession();
    },
    endTouchSession() {
      const d = this._touch;
      if (d && d.timer) clearTimeout(d.timer);
      if (d && d.raf) cancelAnimationFrame(d.raf);
      this._touch = null;
      document.body.classList.remove("drag-selecting");
      window.removeEventListener("touchmove", this.onCellTouchMove);
      window.removeEventListener("touchend", this.onCellTouchEnd);
      window.removeEventListener("touchcancel", this.onCellTouchCancel);
    },
    async openServantDetail(servantId, slotIndex = null) {
      this.servantDetail.servantId = servantId;
      this.servantDetail.slotIndex = slotIndex;
      this.servantDetail.visible = true;
      if (!(this.eventBondBonuses || []).length) {
        try {
          this.eventBondBonuses = await window.fgo.getEventBondBonuses();
        } catch (_) {
          this.eventBondBonuses = [];
        }
      }
      const sid = Number(servantId);
      const withBonus = (this.eventBondEvents || []).filter(
        (ev) => this.eventBonusForServant(ev, sid) !== null
      );
      this.servantDetailEventId = withBonus.length ? String(withBonus[0].eventId) : "";
    },
    openServantAttr(servantId) {
      const sid = Number(servantId);
      if (!this.servantMap[sid]) return;
      this.servantAttr = { visible: true, servantId: sid, stage: "fourth", rows: [], loading: false };
      this.loadServantAttrTraits();
    },
    closeServantAttr() {
      this.servantAttr.visible = false;
    },
    servantAttrOptions() {
      const sid = Number(this.servantAttr.servantId);
      const servant = this.servantMap[sid];
      const options = [];
      STAGES.forEach((s) => options.push({ value: s, label: STAGE_LABELS[s] }));
      if (servant) {
        (servant.costumes || []).forEach((cid) => {
          const name = this.costumeNames[String(cid)];
          options.push({ value: `costume_${cid}`, label: name ? `灵衣：${name}` : `灵衣 ${cid}` });
        });
      }
      return options;
    },
    async loadServantAttrTraits() {
      const sid = Number(this.servantAttr.servantId);
      const stage = this.servantAttr.stage;
      if (!sid || !stage) return;
      this.servantAttr.loading = true;
      try {
        const traits = await window.fgo.getStageTraits(sid, stage, this.traitServerRegion);
        this.servantAttr.rows = (traits || []).map((t) => ({ label: t, active: false }));
      } catch (e) {
        this.servantAttr.rows = [];
        this.servantAttr.error = (e && e.message) || String(e);
      } finally {
        this.servantAttr.loading = false;
      }
    },
    ctxServantAttr() {
      const { servantId, slotIndex } = this.contextMenu;
      const sid = servantId !== undefined ? servantId : (slotIndex !== null ? this.slots[slotIndex].servantId : null);
      this.closeContextMenu();
      if (sid !== null) this.openServantAttr(sid);
    },
    servantEventRecord(ev, servantId) {
      const sid = Number(servantId);
      if (!ev || !sid) return null;
      for (const rec of ev.bonuses || []) {
        if (rec.allServants) return rec;
        if ((rec.servantIds || []).includes(sid)) return rec;
      }
      return null;
    },
    eventBonusForServant(ev, servantId) {
      const rec = this.servantEventRecord(ev, servantId);
      return rec ? Number(rec.bonusPercent || 0) : null;
    },
    servantEventOptionLabel(ev, servantId) {
      const rec = this.servantEventRecord(ev, servantId);
      if (!rec) return ev.eventName || "";
      const kind = rec.scope === "team" ? "光环" : "个人";
      return `${ev.eventName || ""}（${kind}+${Number(rec.bonusPercent || 0)}%）`;
    },
    servantDetailEvents() {
      const sid = Number(this.servantDetail.servantId);
      const events = this.eventBondEvents || [];
      const withBonus = events.filter((ev) => this.servantEventRecord(ev, sid) !== null);
      return withBonus.length ? withBonus : events;
    },
    servantDetailBonusText() {
      const sid = Number(this.servantDetail.servantId);
      if (!this.servantDetailEventId || !sid) return "";
      const ev = (this.eventBondEvents || []).find(
        (e) => e.eventId === Number(this.servantDetailEventId)
      );
      if (!ev) return "";
      const rec = this.servantEventRecord(ev, sid);
      if (!rec) return "该活动没有此从者加成，导入会将个人/光环加成恢复为 0";
      const scopeLabel = rec.scope === "team" ? "全队光环" : "个人加成";
      return `该活动对此从者的${scopeLabel}为 +${Number(rec.bonusPercent || 0)}%`;
    },
    applyServantDetailEventBonus() {
      const sid = Number(this.servantDetail.servantId);
      if (!sid || !this.box[sid]) return;
      const ev = (this.eventBondEvents || []).find(
        (e) => e.eventId === Number(this.servantDetailEventId)
      );
      if (!ev) {
        alert("请先选择一个活动");
        return;
      }
      const rec = this.servantEventRecord(ev, sid);
      const name = this.servantMap[sid] ? this.servantMap[sid].name : `#${sid}`;
      if (!rec) {
        this.box[sid].personalBonus = 0;
        this.box[sid].auraBonus = 0;
        this.persistBox();
        alert(`活动「${ev.eventName}」没有 ${name} 的加成，已将该从者个人/光环加成恢复为 0`);
        return;
      }
      const pct = Number(rec.bonusPercent || 0);
      if (rec.scope === "team") {
        this.box[sid].personalBonus = 0;
        this.box[sid].auraBonus = pct;
      } else {
        this.box[sid].auraBonus = 0;
        this.box[sid].personalBonus = pct;
      }
      this.persistBox();
      const label = rec.scope === "team" ? "全队光环" : "个人加成";
      alert(`已将 ${name} 的${label}设为 ${pct}%`);
    },
    servantStageOptions(slotIndex) {
      const servant = this.slots[slotIndex] && this.servantMap[this.slots[slotIndex].servantId];
      const options = [{ value: "", label: "自动选择（由引擎根据礼装决定）" }];
      if (!servant) return options;
      STAGES.forEach((s) => options.push({ value: s, label: STAGE_LABELS[s] }));
      (servant.costumes || []).forEach((cid, idx) => {
        const name = this.costumeNames[String(cid)];
        options.push({
          value: `costume_${cid}`,
          label: name ? `灵衣：${name}` : `灵衣 ${idx + 1}`,
        });
      });
      return options;
    },
    setSlotStage(slotIndex, value) {
      if (this.slots[slotIndex]) {
        this.slots[slotIndex].stage = value || null;
      }
    },

    // ---------- Box ----------
    // ---------- 多账号（一个账号 = 一套 Box + 一套排除列表） ----------
    applyBoxRows(rows) {
      const saved = {};
      (rows || []).forEach((e) => {
        saved[e.servantId] = {
          checked: true,
          stage: e.stage || "fourth",
          maxBond: !!e.isMaxBond,
          switch1: e.bondSwitch1 !== 0,
          switch2: !!e.bondSwitch2,
          personalBonus: e.personalBonus || 0,
          auraBonus: e.auraBonus || 0,
          bondRank: e.bondRank || 0,
          bondMaxRank: e.bondMaxRank || 0,
          bondRemain: e.bondRemain === null || e.bondRemain === undefined || e.bondRemain === "" ? null : Number(e.bondRemain),
          // 玛修的 Cost 覆盖（0/16）；null/undefined = 不覆盖
          costOverride: e.costOverride === null || e.costOverride === undefined ? null : Number(e.costOverride),
        };
      });
      this.servants.forEach((s) => {
        if (!saved[s.id]) {
          saved[s.id] = { checked: false, stage: "fourth", maxBond: false, switch1: false, switch2: false, personalBonus: 0, auraBonus: 0, bondRank: 0, bondMaxRank: 0, bondRemain: null, costOverride: null };
        }
      });
      this.box = saved;
      // 等级已知的从者：三个标记按规则推导一次（老库手勾的、等级为 0 的不动）
      this.syncBondFlags();
    },
    activeAccountName() {
      const hit = this.accounts.find((a) => a.id === this.activeAccountId);
      return hit ? hit.name : "账号";
    },
    applyAccountResult(res) {
      if (!res) return;
      if (Array.isArray(res.accounts)) this.accounts = res.accounts;
      if (res.activeId) this.activeAccountId = Number(res.activeId);
    },
    openAccountManager() {
      this.accountModalVisible = true;
      this.accountError = "";
      this.accountEditingId = null;
      this.accountEditingName = "";
      this.refreshAccounts();
    },
    async refreshAccounts() {
      try {
        this.applyAccountResult(await window.fgo.listAccounts());
      } catch (e) {
        this.accountError = e.message || String(e);
      }
    },
    /** 真正执行切换（无并发锁，供内部复用） */
    async activateAccount(id) {
      this.accountError = "";
      // 切账号前先记住旧账号当前的编队（v0.3.8 编队记忆：按账号 × 模式各存一份）
      await this.saveTeamMemoryForCurrentMode();
      const res = await window.fgo.setActiveAccount(id);
      this.applyAccountResult(res);
      await this.loadActiveAccountData();
      // 结果属于上一个账号，清掉避免误读
      this.results = [];
      this.compareSelectedRanks = [];
      this.simpleExcludedServants = [];
      this.expandedResult = null;
      this.lastSearchStats = null;
      this.currentPage = 1;
      // 新账号在同一模式下记住过的编队
      await this.restoreTeamMemory();
    },
    async switchAccount(id) {
      const target = Number(id);
      if (!target || target === this.activeAccountId || this.accountBusy) return;
      this.accountBusy = true;
      try {
        await this.activateAccount(target);
      } catch (e) {
        this.accountError = e.message || String(e);
      } finally {
        this.accountBusy = false;
      }
    },
    async loadActiveAccountData() {
      const [userBox, exclusions, crown, pillarCrown] = await Promise.all([
        window.fgo.getUserBox(this.activeAccountId),
        window.fgo.getExclusions(this.activeAccountId),
        window.fgo.getCrownServants(this.activeAccountId),
        window.fgo.getPillarCrownServants(this.activeAccountId),
      ]);
      this.applyBoxRows(userBox);
      this.excludedServants = (exclusions && exclusions.servants) || [];
      this.excludedCrafts = (exclusions && exclusions.crafts) || [];
      this.crownServantIds = (crown && crown.servants) || [];
      this.pillarCrownServantIds = (pillarCrown && pillarCrown.servants) || [];
    },
    async createAccount() {
      if (this.accountBusy) return;
      this.accountBusy = true;
      this.accountError = "";
      try {
        const res = await window.fgo.createAccount({
          name: this.newAccountName,
          copyFromId: this.newAccountCopyFromCurrent ? this.activeAccountId : null,
        });
        this.newAccountName = "";
        this.newAccountCopyFromCurrent = false;
        this.applyAccountResult(res);
        if (res && res.id) await this.activateAccount(res.id);
        await this.refreshAccounts();
      } catch (e) {
        this.accountError = e.message || String(e);
      } finally {
        this.accountBusy = false;
      }
    },
    startRenameAccount(a) {
      this.accountEditingId = a.id;
      this.accountEditingName = a.name;
      this.accountError = "";
    },
    cancelRenameAccount() {
      this.accountEditingId = null;
      this.accountEditingName = "";
    },
    async renameAccount(a) {
      const name = String(this.accountEditingName || "").trim();
      if (!name) {
        this.accountError = "账号名称不能为空";
        return;
      }
      try {
        this.applyAccountResult(await window.fgo.renameAccount({ id: a.id, name }));
        this.accountEditingId = null;
        this.accountEditingName = "";
        await this.refreshAccounts();
      } catch (e) {
        this.accountError = e.message || String(e);
      }
    },
    async duplicateAccount(a) {
      if (this.accountBusy) return;
      this.accountBusy = true;
      this.accountError = "";
      try {
        this.applyAccountResult(await window.fgo.duplicateAccount({ id: a.id }));
        await this.refreshAccounts();
      } catch (e) {
        this.accountError = e.message || String(e);
      } finally {
        this.accountBusy = false;
      }
    },
    async removeAccount(a) {
      if (this.accounts.length <= 1) {
        this.accountError = "至少保留一个账号";
        return;
      }
      if (!confirm(`删除账号「${a.name}」及其 Box 与排除列表？此操作不可恢复。`)) return;
      if (this.accountBusy) return;
      this.accountBusy = true;
      this.accountError = "";
      try {
        const wasActive = a.id === this.activeAccountId;
        this.applyAccountResult(await window.fgo.deleteAccount(a.id));
        if (wasActive) await this.loadActiveAccountData();
        await this.refreshAccounts();
      } catch (e) {
        this.accountError = e.message || String(e);
      } finally {
        this.accountBusy = false;
      }
    },
    async persistBox() {
      if (this.accountBusy) return;
      const entries = this.servants
        .filter((s) => this.box[s.id] && this.box[s.id].checked)
        .map((s) => ({
          servantId: s.id,
          stage: this.box[s.id].stage,
          isMaxBond: this.box[s.id].maxBond ? 1 : 0,
          bondSwitch1: this.box[s.id].switch1 ? 1 : 0,
          bondSwitch2: this.box[s.id].switch2 ? 1 : 0,
          personalBonus: Number(this.box[s.id].personalBonus || 0),
          auraBonus: Number(this.box[s.id].auraBonus || 0),
          bondRank: Number(this.box[s.id].bondRank || 0),
          bondMaxRank: Number(this.box[s.id].bondMaxRank || 0),
          bondRemain:
            this.box[s.id].bondRemain === null || this.box[s.id].bondRemain === undefined || this.box[s.id].bondRemain === ""
              ? null
              : Number(this.box[s.id].bondRemain),
          costOverride:
            this.box[s.id].costOverride === null || this.box[s.id].costOverride === undefined
              ? null
              : Number(this.box[s.id].costOverride),
        }));
      try { await window.fgo.saveUserBox(plainClone(entries), this.activeAccountId); } catch (_) { /* ignore */ }
      this.refreshAccounts();
    },
    /**
     * 三个牵绊标记的**权威来源**（2026-10-14 按游戏规则重定，官方口径见预告知）：
     *   · 全队 25% ⇐ 牵绊 Lv ≥ **15**（与是否满绊无关；但引擎要求"满绊 ∧ 开关1"才给，
     *     所以这里 maxBond 与 switch1 一起为真）
     *   · 自身收益 ⇐ 等级 < 当前上限（还能继续涨，例如 15/16）
     *   · 自身记 0 ⇐ 等级 ≥ 当前上限
     * 等级没填过（老数据 / 纯手勾）⇒ 原样沿用用户勾的那三个标记，不猜。
     * 「计算设置 → 视为非满绊」打开时：全员强制"自身参与收益"（25% 不受影响）。
     * 从者单独设置（第二个参数 id；只对计算/显示调用传入，写回 Box 标记时不传）：
     *   "notMax" = 视为非满绊（强制自身参与收益，同全局）；"max" = 视为满绊（maxBond 记真、自身收益记 0）。
     *   id 缺省/未设置 = 自动跟随等级和全局设置。
     */
    bondFlagsFor(b, id) {
      const rank = Number((b && b.bondRank) || 0);
      const max = Number((b && b.bondMaxRank) || 0);
      let maxBond;
      let switch1;
      let switch2;
      if (rank > 0 && max > 0) {
        const atCap = rank >= max;
        switch1 = rank >= 15;
        switch2 = !atCap;
        maxBond = switch1 || atCap;
      } else {
        maxBond = !!(b && b.maxBond);
        switch1 = !!(b && b.switch1);
        switch2 = !!(b && b.switch2);
      }
      const bondStateOverride =
        id !== null && id !== undefined && this.bondStateOverrides
          ? this.bondStateOverrides[String(id)]
          : "";
      if (bondStateOverride === "max") {
        maxBond = true;
        switch2 = false;
      } else if (bondStateOverride === "notMax") {
        switch2 = true;
      } else if (this.resultSettings && this.resultSettings.ignoreMaxBond) {
        // 防御：这个方法也会被"同分替补重算"这类轻量路径调用，resultSettings 不一定挂得上
        switch2 = true;
      }
      return { maxBond, switch1, switch2 };
    },
    /** 从者单独设置的「满绊判定」："" / "max" / "notMax" */
    bondStateOverride(id) {
      const v = this.bondStateOverrides && this.bondStateOverrides[String(id)];
      return v === "max" || v === "notMax" ? v : "";
    },
    setBondStateOverride(id, value) {
      const sid = String(id);
      const next = Object.assign({}, this.bondStateOverrides || {});
      if (value === "max" || value === "notMax") next[sid] = value;
      else delete next[sid];
      this.bondStateOverrides = next;
      this.persistServantOverrides();
    },
    /** 把按等级推导出来的标记写回 Box（让界面上的"绊"角标、筛选、发送内容三者一致）。 */
    syncBondFlags() {
      let changed = 0;
      for (const id of Object.keys(this.box || {})) {
        const b = this.box[id];
        if (!b) continue;
        const rank = Number(b.bondRank || 0);
        const max = Number(b.bondMaxRank || 0);
        if (!(rank > 0 && max > 0)) continue;   // 等级未知 ⇒ 不动用户手勾
        const f = this.bondFlagsFor({ ...b, bondRank: rank, bondMaxRank: max });
        const want = { maxBond: f.maxBond, switch1: f.switch1, switch2: f.switch2 };
        if (b.maxBond !== want.maxBond || b.switch1 !== want.switch1 || b.switch2 !== want.switch2) {
          b.maxBond = want.maxBond;
          b.switch1 = want.switch1;
          b.switch2 = want.switch2;
          changed += 1;
        }
      }
      return changed;
    },
    /** 该从者的三个标记是否由牵绊等级自动判定（等级与上限都填了）。 */
    bondFlagsAuto(id) {
      const b = this.box && this.box[id];
      if (!b) return false;
      return Number(b.bondRank || 0) > 0 && Number(b.bondMaxRank || 0) > 0;
    },
    /**
     * 是否**真的满绊**（当前等级 ≥ 上限）。筛选「满绊 / 未满绊」按这个算，而不是按 `maxBond` 标记：
     * 15/16 这种 Lv15+ 但还没到上限的，标记为真（要吃 25%），但牵绊仍会累积，不算满绊。
     * 没填等级（老数据 / 纯手勾）⇒ 退回用户勾的满绊标记。
     */
    bondAtCap(b) {
      const rank = Number((b && b.bondRank) || 0);
      const max = Number((b && b.bondMaxRank) || 0);
      if (rank > 0 && max > 0) return rank >= max;
      return !!(b && b.maxBond);
    },
    toggleOwned(id) {
      if (this.dragClickSuppressed()) return;
      const b = this.box[id];
      b.checked = !b.checked;
      if (!b.checked) {
        b.maxBond = false;
        b.switch1 = false;
        b.switch2 = false;
        // 如果队伍里已使用该从者，自动移除
        for (const slot of this.slots) {
          if (slot.servantId === id) { slot.servantId = null; slot.craftId = null; slot.secondCraftId = null; }
        }
      }
      this.persistBox();
    },
    toggleMaxBond(id) {
      const b = this.box[id];
      const wasSwitch1 = !!b.switch1;
      b.maxBond = !b.maxBond;
      if (!b.maxBond) {
        // 取消满绊时，25%全队加成与自身收益开关也应清掉；
        // 若已有/能推断出上限，把当前等级降为“差一级满”
        const max = Number(b.bondMaxRank || 0) || (wasSwitch1 ? 15 : 10);
        const rank = Number(b.bondRank || 0) || max;
        b.bondMaxRank = max;
        b.bondRank = Math.max(0, rank >= max ? max - 1 : rank);
        b.switch1 = false;
        b.switch2 = false;
      } else {
        // 满绊标记与25%全队加成分开：勾选满绊不再自动勾选25%
        const max = Number(b.bondMaxRank || 0) || (wasSwitch1 ? 15 : 10);
        b.bondMaxRank = max;
        b.bondRank = max;
        b.switch2 = false;
      }
      this.persistBox();
    },
    toggleSwitch1(id) {
      const b = this.box[id];
      if (!b.maxBond) {
        alert("请先标记满绊，再启用25%全队加成");
        return;
      }
      b.switch1 = !b.switch1;
      if (b.switch1) {
        // 25% 全队加成意味着达到 15 级及以上的当前上限
        const max = Math.max(15, Number(b.bondMaxRank || 0) || 15);
        b.bondMaxRank = max;
        b.bondRank = Math.max(15, Number(b.bondRank || 0) || 15);
      }
      if (!b.switch1) b.switch2 = false;
      this.persistBox();
    },
    setBondRank(id, val) {
      const b = this.box[id];
      if (!b) return;
      let rank = Math.max(0, Math.floor(Number(val) || 0));
      let max = Number(b.bondMaxRank || 0);
      if (max <= 0 && rank > 0) max = Math.max(rank, b.maxBond ? (b.switch1 ? 15 : 10) : 10);
      if (max > 0 && rank > max) rank = max;
      b.bondRank = rank;
      b.bondMaxRank = max;
      if (max > 0 && rank >= max) b.maxBond = true;
      else if (max > 0 && rank < max) {
        b.maxBond = false;
        b.switch1 = false;
        b.switch2 = false;
      }
      if (b.maxBond && rank >= 15) b.switch1 = true;
      else if (rank < 15) b.switch1 = false;
      // 等级填了 ⇒ 三个标记一律按规则推导（官方口径：25% 只看 Lv≥15；自身收益看是否达上限）
      const f = this.bondFlagsFor(b);
      b.maxBond = f.maxBond;
      b.switch1 = f.switch1;
      b.switch2 = f.switch2;
      this.persistBox();
    },
    setBondMaxRank(id, val) {
      const b = this.box[id];
      if (!b) return;
      let max = Math.max(0, Math.floor(Number(val) || 0));
      if (max <= 0) {
        max = b.maxBond ? (b.switch1 ? 15 : 10) : Math.max(10, Number(b.bondRank || 0));
      }
      let rank = Number(b.bondRank || 0);
      if (max > 0 && rank > max) rank = max;
      b.bondRank = rank;
      b.bondMaxRank = max;
      if (max > 0 && rank >= max) b.maxBond = true;
      else if (max > 0 && rank < max) {
        b.maxBond = false;
        b.switch1 = false;
        b.switch2 = false;
      }
      if (b.maxBond && rank >= 15) b.switch1 = true;
      else if (rank < 15) b.switch1 = false;
      const f = this.bondFlagsFor(b);
      b.maxBond = f.maxBond;
      b.switch1 = f.switch1;
      b.switch2 = f.switch2;
      this.persistBox();
    },
    /** 当前牵绊等级已经达到上限（都填了且相等/超过） */
    bondRemainLocked(id) {
      const b = this.box && this.box[id];
      if (!b) return false;
      const rank = Number(b.bondRank || 0);
      const max = Number(b.bondMaxRank || 0);
      return rank > 0 && max > 0 && rank >= max;
    },
    /** 输入框显示值：到上限时自动显示 0，否则空值保持空 */
    bondRemainInputValue(id) {
      if (this.bondRemainLocked(id)) return 0;
      const b = this.box && this.box[id];
      if (!b) return "";
      const v = b.bondRemain;
      return v === null || v === undefined || v === "" ? "" : Number(v);
    },
    setBondRemain(id, val) {
      const b = this.box && this.box[id];
      if (!b || this.bondRemainLocked(id)) return;
      const raw = String(val === null || val === undefined ? "" : val).trim();
      if (raw === "") {
        b.bondRemain = null;
      } else {
        const n = Math.floor(Number(raw));
        b.bondRemain = Number.isFinite(n) && n >= 0 ? n : null;
      }
      this.persistBox();
    },
    /** 某从者每级牵绊所需点数（下标=当前等级；静态数据随从者列表下发） */
    bondGrowthOf(id) {
      const s = this.servantMap && this.servantMap[id];
      let growth = s && s.bondGrowth;
      if (typeof growth === "string") {
        try {
          growth = JSON.parse(growth);
        } catch (_) {
          return null;
        }
      }
      return Array.isArray(growth) ? growth : null;
    },
    /** 结果详情「一键完成 N 把」已写回 Box 的模拟把数；0=未模拟 */
    bondSimCount(result) {
      const rec = this.bondSimulation && this.bondSimulation[Number(result && result.rank)];
      const v = Number(rec && rec.runs);
      return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
    },
    bondSimInputNumber() {
      const n = Math.floor(Number(this.bondSimInput));
      return Number.isFinite(n) && n > 0 ? n : 0;
    },
    /** 某位从者牵绊字段的快照（撤销模拟用） */
    bondProgressSnapshot(b) {
      return {
        bondRank: b.bondRank,
        bondMaxRank: b.bondMaxRank,
        bondRemain: b.bondRemain,
        maxBond: !!b.maxBond,
        switch1: !!b.switch1,
        switch2: !!b.switch2,
      };
    },
    /**
     * 「一键完成 N 把」：把当前显示队伍（同分队伍 / 同分礼装按显示中的那一支）里
     * 每位非助战成员的牵绊进度按各自本场牵绊点数推进 N 把，写回 Box 并保存。
     * 只改牵绊等级 / 上限 / 剩余点数 / 由等级推导的满绊与开关；其余字段不动。
     * 连续模拟会在当前 Box 进度上继续推进；「撤销本次模拟」还原到本行首次模拟前。
     */
    async applyBondSimulation(result) {
      const rank = Number(result && result.rank);
      const n = this.bondSimInputNumber();
      if (!(rank > 0) || !(n > 0)) return false;
      const prev = this.bondSimulation && this.bondSimulation[rank];
      const before = { ...((prev && prev.before) || {}) };
      const team = this.visibleResultTeam(result) || [];
      let changed = 0;
      for (const m of team) {
        if (!m || m.isSupport) continue;
        const id = Number(m.servantId);
        const b = this.box && this.box[id];
        if (!b || !b.checked) continue;
        const perBattle = Number(m.bonusDetail && m.bonusDetail.bondPoints) || 0;
        const next = this.bondSimulationAdvance(id, perBattle, n);
        if (!next) continue;
        if (!before[id]) before[id] = this.bondProgressSnapshot(b);
        b.bondRank = next.bondRank;
        b.bondMaxRank = next.bondMaxRank;
        b.bondRemain = next.bondRemain;
        const f = this.bondFlagsFor(b);
        b.maxBond = f.maxBond;
        b.switch1 = f.switch1;
        b.switch2 = f.switch2;
        changed += 1;
      }
      if (!changed) {
        alert("当前显示的队伍里没有可模拟的成员：需先在各从者设置里填写当前牵绊等级、上限与剩余点数（且本场牵绊不为 0、未到上限）");
        return false;
      }
      this.bondSimulation = { ...(this.bondSimulation || {}), [rank]: { runs: (Number(prev && prev.runs) || 0) + n, before } };
      await this.persistBox();
      return true;
    },
    /** 撤销本行做过的「一键完成 N 把」：把这几位从者的牵绊字段还原到首次模拟前，并保存 Box */
    async undoBondSimulation(result) {
      const rank = Number(result && result.rank);
      const rec = this.bondSimulation && this.bondSimulation[rank];
      if (!rec || !rec.before) return false;
      for (const key of Object.keys(rec.before)) {
        const b = this.box && this.box[key];
        if (b) Object.assign(b, rec.before[key]);
      }
      const next = { ...(this.bondSimulation || {}) };
      delete next[rank];
      this.bondSimulation = next;
      await this.persistBox();
      return true;
    },
    /**
     * 从 Box 当前进度出发，按每场 perBattle 点推进 n 把后的牵绊进度（「一键完成 N 把」写回用）。
     * 没有当前等级/剩余点数或每场收益为 0 时返回 null（不改）；已到等级上限也返回 null（没有可推进的）。
     * 到上限即停，多出的点数不计（未填上限时按 10 级）。
     */
    bondSimulationAdvance(servantId, perBattle, n) {
      if (!(n > 0) || !(perBattle > 0)) return null;
      const b = this.box && this.box[servantId];
      if (!b) return null;
      if (b.bondRemain === null || b.bondRemain === undefined || b.bondRemain === "") return null;
      let rank = Number(b.bondRank || 0);
      let remain = Number(b.bondRemain);
      if (!Number.isFinite(rank) || !Number.isFinite(remain) || remain < 0) return null;
      let max = Number(b.bondMaxRank || 0);
      if (!(max > 0)) max = b.maxBond ? (b.switch1 ? 15 : 10) : Math.max(10, rank);
      if (max > 0 && rank >= max) return null;
      const growth = this.bondGrowthOf(servantId);
      let left = Math.floor(n * perBattle);
      let capped = false;
      while (left > 0 && !capped) {
        const need = remain;
        if (left < need) {
          remain -= left;
          left = 0;
          break;
        }
        left -= need;
        rank += 1;
        if (max > 0 && rank >= max) {
          capped = true;
          remain = 0;
          break;
        }
        const g = growth ? Number(growth[rank]) : NaN;
        if (!(g > 0) || !Number.isFinite(g)) {
          remain = 0;
          break;
        }
        remain = g;
      }
      return {
        bondRank: rank,
        bondRemain: remain,
        bondMaxRank: max,
        capped,
      };
    },
    /** 当前「升到 N 级还差几把」的累计目标：默认 10 级，开启 0~9 级累计后为 9 级 */
    bondRemainTargetLevel() {
      return this.resultSettings && this.resultSettings.bondRemainToNine ? 9 : 10;
    },
    /** 距离目标等级牵绊还差多少点；低于目标且上限允许时，当前等级剩余 + 后续各级需求。state 可传入一份进度（默认取 Box） */
    bondRemainToTargetPoints(id, target, state = null) {
      const b = state || (this.box && this.box[id]);
      if (!b) return null;
      const rank = Number(b.bondRank || 0);
      const max = Number(b.bondMaxRank || 0);
      if (!(rank >= 0 && rank < target)) return null;
      if (max > 0 && max < target) return null;
      const growth = this.bondGrowthOf(id);
      if (!growth || growth.length < target) return null;
      const raw = b.bondRemain;
      if (raw === null || raw === undefined || raw === "") return null;
      let total = Number(raw);
      if (!Number.isFinite(total) || total < 0) return null;
      for (let level = rank + 1; level <= target - 1; level++) {
        const need = Number(growth[level]);
        if (!Number.isFinite(need) || need <= 0) return null;
        total += need;
      }
      return total;
    },
    /** 原有 10 级累计算法（默认口径）；单测与兼容用 */
    bondRemainToTenPoints(id) {
      return this.bondRemainToTargetPoints(id, 10);
    },
    /** 结果加成栏的「还差多少把」；不满足条件返回 null */
    bondRemainRuns(r, m) {
      if (!this.resultSettings || this.resultSettings.showBondRemainBattles === false) return null;
      if (!m || m.isSupport || !m.bonusDetail) return null;
      if (!r || !(Number(r.baseBond || 0) > 0)) return null;
      const points = Number(m.bonusDetail.bondPoints || 0);
      if (!(points > 0)) return null;
      const b = this.box && this.box[m.servantId];
      if (!b) return null;
      const rank = Number(b.bondRank || 0);
      const max = Number(b.bondMaxRank || 0);
      if (rank > 0 && max > 0 && rank >= max) return null;
      const target = this.bondRemainTargetLevel();
      let remain = this.bondRemainToTargetPoints(m.servantId, target, b);
      if (remain === null) {
        const raw = b.bondRemain;
        if (raw === null || raw === undefined || raw === "") return null;
        remain = Number(raw);
        if (!(remain > 0)) return null;
      }
      if (!(remain > 0)) return null;
      return Math.ceil(remain / points);
    },
    /** 结果加成栏里「还差 N 把」的整句（低于累计目标时累计到目标等级，其余仍到下一级） */
    bondRemainText(r, m) {
      const runs = this.bondRemainRuns(r, m);
      if (runs === null) return "";
      const target = this.bondRemainTargetLevel();
      const state = this.box && this.box[m.servantId];
      const cumulative = !!state && this.bondRemainToTargetPoints(m.servantId, target, state) !== null;
      return (cumulative ? `升到 ${target} 级牵绊还差 ` : "距离牵绊升级还差 ") + runs + " 把";
    },
    toggleSwitch2(id) {
      this.box[id].switch2 = !this.box[id].switch2;
      this.persistBox();
    },
    setStage(id, stage) {
      this.box[id].stage = stage;
      this.persistBox();
    },
    setPersonal(id, val) {
      this.box[id].personalBonus = Number(val || 0);
      this.persistBox();
    },
    setAura(id, val) {
      this.box[id].auraBonus = Number(val || 0);
      this.persistBox();
    },
    /** 玛修的 Cost 覆盖：0（游戏里就是 0）或 16（按 16 算） */
    setCostOverride(id, val) {
      if (!this.box[id]) return;
      const empty = val === "" || val === null || val === undefined;
      this.box[id].costOverride = empty ? null : Number(val);
      this.persistBox();
    },
    toggleBatchSelect(id) {
      if (this.dragClickSuppressed()) return;
      if (this.batchSelectedServants.includes(id)) {
        this.batchSelectedServants = this.batchSelectedServants.filter((x) => x !== id);
      } else {
        this.batchSelectedServants.push(id);
      }
    },
    selectAllOwned() {
      this.batchSelectedServants = this.ownedServants.map((s) => s.id);
    },
    applyBatchBonus() {
      const selected = this.servants.filter((s) => this.batchSelectedServants.includes(s.id) && this.box[s.id] && this.box[s.id].checked);
      if (!selected.length) { alert("请先选择要批量设置的从者"); return; }
      selected.forEach((s) => { this.box[s.id].personalBonus = Number(this.batchBonus || 0); });
      this.persistBox();
      alert(`已为 ${selected.length} 位从者批量设置个人加成`);
      this.batchModalVisible = false;
    },
    async openBatchModal() {
      this.batchModalVisible = true;
      this.batchSelectedServants = this.ownedServants.map((s) => s.id);
      this.batchImportMessage = "";
      try {
        this.eventBondBonuses = await window.fgo.getEventBondBonuses();
      } catch (_) {
        this.eventBondBonuses = [];
      }
      if (this.selectedEventId && !this.eventBondEvents.some((e) => e.eventId === Number(this.selectedEventId))) {
        this.selectedEventId = null;
      }
    },
    clearAllPersonalBonus() {
      this.servants.forEach((s) => {
        if (this.box[s.id]) {
          this.box[s.id].personalBonus = 0;
          this.box[s.id].auraBonus = 0;
        }
      });
    },
    async importEventBonus() {
      const event = this.eventBondEvents.find((e) => e.eventId === Number(this.selectedEventId));
      if (!event) {
        alert("请先选择一个活动");
        return;
      }
      this.clearAllPersonalBonus();
      for (const rec of event.bonuses || []) {
        const pct = Number(rec.bonusPercent || 0);
        const scope = rec.scope || "self";
        const applyServant = (sid) => {
          const b = this.box[Number(sid)];
          if (!b || !b.checked) return;
          if (scope === "team") b.auraBonus = pct;
          else b.personalBonus = pct;
        };
        if (rec.allServants) {
          if (scope === "team") {
            this.ownedServants.forEach((s) => applyServant(s.id));
          } else {
            this.ownedServants.forEach((s) => applyServant(s.id));
          }
        } else {
          for (const sid of rec.servantIds || []) applyServant(sid);
        }
      }
      await this.persistBox();
      const cnt = this.ownedServants.filter(
        (s) => Number(this.box[s.id].personalBonus) > 0 || Number(this.box[s.id].auraBonus) > 0
      ).length;
      this.batchImportMessage = `已导入活动「${event.eventName}」，当前 ${cnt} 位持有从者带有加成（含光环）`;
    },
    async resetAllPersonalBonus() {
      if (!confirm("恢复默认将把所有从者个人加成与光环加成统一恢复为 0，是否继续？")) return;
      this.clearAllPersonalBonus();
      this.batchBonus = 0;
      await this.persistBox();
      this.batchImportMessage = "已恢复默认：所有从者个人/光环加成为 0";
    },
    /** 点「恢复Box默认」：先弹确认框；是否顺带恢复从者单独设置由用户勾选（默认不勾） */
    resetBox() {
      this.boxResetPrompt = { visible: true, kind: "reset", includeOverrides: false };
    },
    /** 点「导入抓包数据」：先提醒会重写 Box；同样可勾选是否恢复从者单独设置（默认不勾） */
    promptCaptureImport() {
      this.boxResetPrompt = { visible: true, kind: "capture", includeOverrides: false };
    },
    cancelBoxResetPrompt() {
      this.boxResetPrompt = { visible: false, kind: "", includeOverrides: false };
      this.captureResetOverridesOnImport = false;
    },
    /** 清空「从者单独设置」这一组数据（头像阶段/灵衣 + 满绊判定）；不动全局设置 */
    clearServantOverrides() {
      this.avatarOverrides = {};
      this.bondStateOverrides = {};
      this.persistServantOverrides();
      this.avatarVariantFailed = {};
      try {
        if (typeof this.refreshAvatarVariantUrls === "function") this.refreshAvatarVariantUrls();
      } catch (_) { /* 显示层刷新失败不影响已清的数据 */ }
    },
    confirmBoxResetPrompt() {
      const prompt = this.boxResetPrompt || {};
      const includeOverrides = !!prompt.includeOverrides;
      const kind = prompt.kind;
      this.boxResetPrompt = { visible: false, kind: "", includeOverrides: false };
      if (kind === "capture") {
        this.captureResetOverridesOnImport = includeOverrides;
        this.triggerCaptureImport();
        return;
      }
      this.servants.forEach((s) => {
        this.box[s.id] = { checked: false, stage: "fourth", maxBond: false, switch1: false, switch2: false, personalBonus: 0, auraBonus: 0, bondRank: 0, bondMaxRank: 0, bondRemain: null, costOverride: null };
      });
      this.slots = makeSlots();
      this.persistBox();
      if (includeOverrides) this.clearServantOverrides();
    },
    async reloadBoxFromServer() {
      const userBox = await window.fgo.getUserBox(this.activeAccountId);
      this.applyBoxRows(userBox);
    },
    async reloadAllData() {
      const [info, servants, bondCrafts, allCrafts, customCrafts, costumeNames, costumeKinds, exclusions, eventBonuses, crown, pillarCrown] = await Promise.all([
        window.fgo.getAppInfo(),
        window.fgo.listServants(),
        window.fgo.listBondCrafts(),
        window.fgo.listAllCrafts(),
        window.fgo.listCustomCrafts(),
        window.fgo.getCostumeNames(),
        window.fgo.getCostumeKinds(),
        window.fgo.getExclusions(this.activeAccountId),
        window.fgo.getEventBondBonuses(),
        window.fgo.getCrownServants(this.activeAccountId),
        window.fgo.getPillarCrownServants(this.activeAccountId),
      ]);
      this.info = info || this.info;
      this.serverRegion = (info && info.serverRegion) || this.serverRegion || "jp";
      this.cnUnavailableCraftIds = (info && info.cnUnavailableBondCeIds) || [];
      this.cnUnavailableServantIds = (info && info.cnUnavailableServantIds) || [];
      this.genericParticipatingCraftIds = (info && info.genericParticipatingCraftIds) || this.genericParticipatingCraftIds || [];
      this.genericCraftLimits = (info && info.genericCraftLimits) || this.genericCraftLimits || {};
      this.nonParticipatingCraftIds = (info && info.nonParticipatingCraftIds) || this.nonParticipatingCraftIds || [];
      this.customCrafts = customCrafts || [];
      this.liveData = { servants: servants || [], bondCrafts: bondCrafts || [], allCrafts: allCrafts || [] };
      await this.applyModeDataSource();
      this.otherCrafts = (this.allCrafts || []).filter((c) => c.craftType === "other");
      this.costumeNames = costumeNames || {};
      this.costumeKinds = costumeKinds || {};
      this.excludedServants = (exclusions && exclusions.servants) || [];
      this.excludedCrafts = (exclusions && exclusions.crafts) || [];
      this.crownServantIds = (crown && crown.servants) || [];
      this.pillarCrownServantIds = (pillarCrown && pillarCrown.servants) || [];
      this.eventBondBonuses = eventBonuses || [];
      await this.reloadBoxFromServer();
      this.refreshAccounts();
      this.avatarVariantFailed = {};
      await this.refreshAvatarVariantUrls();
    },
    isExcludedServant(id) {
      return this.excludedServantSet.has(Number(id));
    },
    isExcludedCraft(id) {
      return this.excludedCraftSet.has(Number(id));
    },
    async persistExclusions() {
      if (this.accountBusy) return;
      await window.fgo.saveExclusions(plainClone({
        servants: this.excludedServants,
        crafts: this.excludedCrafts,
      }), this.activeAccountId);
      this.refreshAccounts();
    },
    async toggleExcludeServant(id) {
      if (this.dragClickSuppressed()) return;
      const nid = Number(id);
      const set = this.excludedServantSet;
      if (set.has(nid)) {
        this.excludedServants = this.excludedServants.filter((x) => Number(x) !== nid);
      } else {
        this.excludedServants = [...this.excludedServants, nid];
      }
      await this.persistExclusions();
    },
    async toggleExcludeCraft(id) {
      const nid = Number(id);
      const set = this.excludedCraftSet;
      if (set.has(nid)) {
        this.excludedCrafts = this.excludedCrafts.filter((x) => Number(x) !== nid);
      } else {
        this.excludedCrafts = [...this.excludedCrafts, nid];
      }
      await this.persistExclusions();
    },
    async selectAllExclusion() {
      if (this.exclusionTab === "servant") {
        this.excludedServants = Array.from(new Set([...this.excludedServants, ...this.filteredExclusionServants.map((s) => s.id)]));
      } else {
        this.excludedCrafts = Array.from(new Set([...this.excludedCrafts, ...this.filteredExclusionCrafts.map((c) => c.id)]));
      }
      await this.persistExclusions();
    },
    async clearCurrentExclusion() {
      if (this.exclusionTab === "servant") {
        const ids = new Set(this.filteredExclusionServants.map((s) => s.id));
        this.excludedServants = this.excludedServants.filter((x) => !ids.has(Number(x)));
      } else {
        const ids = new Set(this.filteredExclusionCrafts.map((c) => c.id));
        this.excludedCrafts = this.excludedCrafts.filter((x) => !ids.has(Number(x)));
      }
      await this.persistExclusions();
    },
    triggerCaptureImport() {
      const input = this.$refs.captureInput;
      if (!input) return;
      // 安卓的系统文件选择器**只认 MIME 类型**：Capacitor 会把 accept 里的扩展名翻成 MIME，
      // 翻不出来的（.php 不在安卓的 MimeTypeMap 里）会被直接丢掉，
      // 最后只剩 text/plain + application/json 两个过滤条件；
      // 而抓包文件通常被系统认成 octet-stream → 在选择器里是灰的、点不动。
      // 所以安卓上放开过滤（*/*），让所有文件都能选；桌面端保留扩展名过滤，方便找人。
      let android = false;
      try { android = !!(this.isAndroidPlatform && this.isAndroidPlatform()); } catch (_) { android = false; }
      input.accept = android ? "*/*" : ".php,.txt,.json,application/json";
      input.click();
    },
    async onCaptureFile(e) {
      const file = e.target.files && e.target.files[0];
      e.target.value = "";
      if (!file) {
        this.captureResetOverridesOnImport = false;
        return;
      }
      const resetOverrides = !!this.captureResetOverridesOnImport;
      this.captureResetOverridesOnImport = false;
      try {
        const text = await file.text();
        const result = await window.fgo.importCapture(text, this.activeAccountId);
        // 导入成功后才动单独设置（导入失败不丢用户设置）；默认 resetOverrides=false 时保留
        if (resetOverrides) this.clearServantOverrides();
        alert(`已导入到账号「${this.activeAccountName()}」：持有从者 ${result.servants} 位，满绊 ${result.maxBond} 位`);
        await this.reloadBoxFromServer();
        this.refreshAccounts();
      } catch (err) {
        alert("导入失败：" + (err && err.message ? err.message : String(err)));
      }
    },
    filteredBoxServants() {
      const kw = this.boxFilter.keyword.toLowerCase();
      return this.servants.filter((s) => {
        if (kw && !s.name.toLowerCase().includes(kw)) return false;
        if (!this.matchesClassFilter(s.class, this.boxFilter.class)) return false;
        if (this.boxFilter.rarity !== "all" && Number(s.rarity) !== Number(this.boxFilter.rarity)) return false;
        const b = this.box[s.id] || {};
        if (this.boxFilter.owned === "owned" && !b.checked) return false;
        if (this.boxFilter.owned === "notOwned" && b.checked) return false;
        if (this.boxFilter.maxBond === "max" && !this.bondAtCap(b)) return false;
        if (this.boxFilter.maxBond === "notMax" && this.bondAtCap(b)) return false;
        return true;
      });
    },

    // ---------- 槽位选择 ----------
    openOverlay(slotIndex, target, craftIndex = 0) {
      this.overlay = {
        visible: true,
        slotIndex,
        target,
        craftIndex,
        keyword: "",
        classFilter: [],
        rarityFilter: "all",
        ownedOnly: true,
        craftType: "bond",
      };
    },
    closeOverlay() { this.overlay.visible = false; },
    chooseServant(slotIndex, servantId) {
      const target = this.slots[slotIndex];
      const existing = this.slots.findIndex((s, i) => i !== slotIndex && s.servantId === servantId);
      // 助战位可与自由/其他位置重复（和助战礼装规则一致）；普通玩家位之间仍不允许重复。
      const allowDuplicate = existing >= 0 && (target.isSupport || this.slots[existing].isSupport);
      if (existing >= 0 && !allowDuplicate) {
        if (!confirm("该从者已在其他槽位，是否移回当前槽位？")) return;
        this.slots[existing].servantId = null;
        this.slots[existing].craftId = null;
        this.slots[existing].secondCraftId = null;
        this.slots[existing].stage = null;
      }
      const slot = this.slots[slotIndex];
      slot.servantId = servantId;
      slot.stage = null;
      // 冠位名单里的人放到某个位置 ⇒ 该位置**默认勾冠位**（右键仍可取消）
      if (this.crownModeOn && !slot.isSupport && this.isCrownServant(servantId)) {
        slot.isCrown = true;
      }
      // 用户主动填写 => 固定；如果当前不是助战，就作为固定从者
      this.closeOverlay();
    },
    isRepeatableCraft(craftId) {
      // 合成礼装均可重复：通用5%（-10）、无礼装（0）、其他礼装（-1~-5）
      if (Number(craftId) <= 0) return true;
      const c = this.craftById(craftId);
      return !!(c && c.repeatable);
    },
    isSupportOnlyCraft(craftId) {
      const c = this.craftById(craftId);
      return !!(c && Number(c.supportBonus || 0) > 0);
    },
    chooseCraft(slotIndex, craftId, craftIndex = 0) {
      const target = this.slots[slotIndex];
      if (!target.isSupport && this.isSupportOnlyCraft(craftId)) {
        alert("迦勒底午茶时光等助战加成礼装只能放在助战位");
        return;
      }
      const otherInSlot = craftIndex === 1 ? target.craftId : target.secondCraftId;
      if (otherInSlot !== null && otherInSlot !== undefined && otherInSlot === craftId && !this.isRepeatableCraft(craftId)) {
        alert("同一冠位从者不能重复装备同一张非通用礼装");
        return;
      }
      const existing = this.slots.findIndex((s, i) => {
        if (i === slotIndex) return false;
        return s.craftId === craftId || (s.isCrown && s.secondCraftId === craftId);
      });
      // 助战位可与任意位置重复；“通用5%”在玩家位之间也可重复。
      const allowDuplicate =
        (existing >= 0 && (target.isSupport || this.slots[existing].isSupport)) ||
        this.isRepeatableCraft(craftId);
      if (existing >= 0 && !allowDuplicate) {
        if (!confirm("该礼装已在其他槽位，是否移回当前槽位？")) return;
        this.slots[existing].craftId = null;
        this.slots[existing].secondCraftId = null;
      }
      if (craftIndex === 1) this.slots[slotIndex].secondCraftId = craftId;
      else this.slots[slotIndex].craftId = craftId;
      this.closeOverlay();
    },
    clearSlotServant(i) {
      this.slots[i].servantId = null;
      this.slots[i].craftId = null;
      this.slots[i].secondCraftId = null;
      this.slots[i].isSupport = false;
      this.slots[i].stage = null;
    },
    clearSlotCraft(i, craftIndex = 0) {
      if (craftIndex === 1) this.slots[i].secondCraftId = null;
      else this.slots[i].craftId = null;
    },
    toggleCrown(i) {
      const slot = this.slots[i];
      if (!slot) return;
      slot.isCrown = !slot.isCrown;
      if (!slot.isCrown) slot.secondCraftId = null;
    },
    // ---- 终章柱子战：冻结快照数据源（2026-12-05） ----
    /**
     * 取柱子战那份冻结快照（从者池 + 礼装池，连数值/效果一起冻结，不随「更新数据」变化）。
     * 老宿主没有这两个方法时退回主表，行为与加冻结之前一致。
     */
    async ensurePillarData() {
      if (this.pillarData) return this.pillarData;
      try {
        const [servants, crafts] = await Promise.all([
          window.fgo.listPillarServants(),
          window.fgo.listPillarCrafts(false),
        ]);
        const list = crafts || [];
        this.pillarData = {
          servants: servants || [],
          bondCrafts: list.filter((c) => c.isBondCe),
          allCrafts: list,
        };
      } catch (_) {
        this.pillarData = null;
      }
      return this.pillarData;
    },
    /** 按当前模式把「从者 / 礼装」换成主表或柱子战快照（自定义礼装两边都拼上） */
    async applyModeDataSource() {
      if (this.mode === "pillar") await this.ensurePillarData();
      const src = (this.mode === "pillar" && this.pillarData) || this.liveData;
      if (!src) return;
      this.servants = src.servants || [];
      this.bondCrafts = src.bondCrafts || [];
      const builtin = src.allCrafts || [];
      this.allCrafts = [...builtin, ...(this.customCrafts || []).map((c) => this.customToCraft(c))];
      this.otherCrafts = this.allCrafts.filter((c) => c.craftType === "other");
    },
    async switchMode(mode) {
      if (this.mode === mode) return;
      // 先把当前模式的编队记下来（v0.3.8 编队记忆），再切到目标模式
      await this.saveTeamMemoryForCurrentMode();
      this.mode = mode;
      // 柱子战有自己的冻结数据源（2026-12-05）：切进来换快照，切出去换回主表
      await this.applyModeDataSource();
      // 切模式清空结果（设置里可关；默认开 = 老行为）
      if (this.resultSettings.clearResultsOnModeSwitch !== false) {
        this.results = [];
        this.currentPage = 1;
      }
      // 柱子战资源固定到「所罗门」为止：编成里已经放着的更晚从者要清掉，
      // 否则它们会以固定位的形式被送进计算（换模式本来就重置结果，这里顺带收拾）。
      if (mode === "pillar") this.dropOutOfPillarSlots();
      if (mode === "crown") this.crownClass = this.crownClass || "all";
      // 冠位类模式：名单里的从者按位置补默认冠位（右键已取消的会被重新勾上，属预期——切模式即重置一次）
      if (this.crownModeOn) this.applyRosterCrowns();
      // 恢复目标模式上次记住的编队（没存过就保持现状）
      await this.restoreTeamMemory(mode);
      await this.refreshAvatarVariantUrls();
    },
    /** 柱子战：把编成里晚于「所罗门」的从者清掉（含助战位，位置结构不变） */
    dropOutOfPillarSlots() {
      for (const slot of this.slots || []) {
        if (!slot || !slot.servantId) continue;
        const s = (this.servantMap || {})[slot.servantId];
        const cn = Number((s && s.collectionNo) ?? 0);
        if (cn > PILLAR_MAX_SERVANT_COLLECTION) {
          slot.servantId = null;
          slot.craftId = null;
          slot.secondCraftId = null;
          slot.stage = null;
          slot.isCrown = false;
        }
      }
    },
    /** 把当前模式冠位名单里的人所在的位置补成"冠位位"（不动助战位、不动空格） */
    applyRosterCrowns() {
      if (!this.crownModeOn) return;
      const roster = new Set(this.crownRosterForMode(this.mode).map(Number));
      if (!roster.size) return;
      let changed = 0;
      this.slots.forEach((slot) => {
        if (!slot.servantId || slot.isSupport || slot.isCrown) return;
        if (roster.has(Number(slot.servantId))) {
          slot.isCrown = true;
          changed += 1;
        }
      });
      if (changed) this.crownRosterError = "";
    },
    // ---------- 冠位名单（终章柱子战） ----------
    /**
     * 这一行**当前显示**的队伍里，哪些冠位从者没按冠位算（它所在的位置没勾冠位）。
     * 引擎在搜索时不知道名单，所以只能算完在这里指出来 —— 2026-11-01 定的口径：
     * **不把"每队槽数不同"塞进搜索**（那条路的收益只有一个免费礼装位，代价却是把
     * "槽数是常量"从蓝图 / 组合生成 / 搜索 / 上界里全拆掉，不划算）。
     */
    crownGapMembers(result) {
      if (!this.crownModeOn) return [];
      const roster = new Set(this.crownRosterForMode(this.mode).map(Number));
      if (!roster.size) return [];
      const team = this.displayedResultTeam(result) || [];
      return team.filter((m) => m && !m.isSupport && roster.has(Number(m.servantId)) && !m.isCrown);
    },
    /** 提示行用的摘要（没有缺口返回 null） */
    crownGapInfo(result) {
      const gaps = this.crownGapMembers(result);
      if (!gaps.length) return null;
      const names = gaps
        .map((m) => (this.servantMap[Number(m.servantId)] || {}).name || String(m.servantId))
        .join("、");
      return { count: gaps.length, names };
    },
    /**
     * 「按冠位重算」：把这支队伍原样填进队伍配置、把冠位从者的位置勾上冠位，再按"固定这几位"重算一次。
     * **引擎零改动** —— "固定阵容 + 冠位位置"本来就能算，这一趟只剩礼装搭配，几十毫秒就出结果。
     */
    async recalcResultWithCrown(result) {
      if (this.calculating) return;
      const gaps = this.crownGapMembers(result);
      if (!gaps.length) return;
      const gapPositions = new Set(gaps.map((m) => String(m.position)));
      const names = gaps
        .map((m) => (this.servantMap[Number(m.servantId)] || {}).name || String(m.servantId))
        .join("、");
      const ok = confirm(
        `将把方案 #${result.rank} 的这支队伍填进「队伍配置」，把 ${names} 的位置勾成冠位，再按固定这几位重算一次。\n` +
          "当前队伍配置会被替换，结果列表也会重新生成。继续？",
      );
      if (!ok) return;
      const team = this.displayedResultTeam(result) || [];
      const byPos = {};
      for (const m of team) byPos[String(m.position)] = m;
      this.slots.forEach((slot, i) => {
        const pos = this.slotPosition(i);
        const m = byPos[pos];
        if (!m) return;
        if (!!slot.isSupport !== !!m.isSupport) return; // 助战位对不上就不动它
        slot.servantId = m.servantId === undefined ? null : m.servantId;
        slot.stage = m.stage || null;
        slot.craftId = m.craftId === undefined ? null : m.craftId;
        slot.secondCraftId = m.secondCraftId === undefined ? null : m.secondCraftId;
        if (!m.isSupport && gapPositions.has(pos)) slot.isCrown = true;
      });
      await this.calculate();
    },
    openCrownRoster(scope) {
      this.crownRosterScope = scope === "pillar" ? "pillar" : "crown";
      this.crownRosterKeyword = "";
      this.crownRosterError = "";
      this.crownRosterVisible = true;
    },
    closeCrownRoster() {
      this.crownRosterVisible = false;
      this.crownRosterError = "";
    },
    /** 该从者是否在当前模式的冠位名单里（判定用） */
    isCrownServant(id) {
      return this.crownRosterForMode(this.mode).some((x) => Number(x) === Number(id));
    },
    /**
     * 「名单成员自动算冠位」开关（2026-11-01）：开着时，程序自己挑进队伍的名单成员也吃第二个礼装位。
     * 见 任务-终章柱子战牵绊加成.md §10.11（验证数据在 §10.10）。
     */
    toggleCrownAuto() {
      this.crownAutoServants = !this.crownAutoServants;
      try {
        localStorage.setItem("fgoBondApp.crownAutoServants", this.crownAutoServants ? "1" : "0");
      } catch (_) {
        // 本地存储不可用时忽略
      }
      this.results = [];
    },
    /**
     * 发请求时该从者的「光环（%）」怎么算（**方法，不是 computed**：要带参数）。
     * 柱子战模式里玛修那 20% 由引擎按"队里有玛修"自动给 ⇒ 这里必须归零，否则会叠成 40%。
     */
    auraBonusForPayload(servantId, boxEntry, mode) {
      const m = mode || this.mode;
      if (m === "pillar" && Number(servantId) === 800100) return 0;
      return Number((boxEntry && boxEntry.auraBonus) || 0) / 100;
    },
    /**
     * 发请求时的「Cost 覆盖」（**方法，不是 computed**：要带参数）。
     * 终章柱子战模式下玛修固定 16 —— 引擎侧本来就有 `cost_override` 这个接口，界面按模式传值即可；
     * 其余模式照旧用 Box 里的 0/16 设置，没设置传 null（引擎按资料库里的 Cost 算）。
     */
    costOverrideForPayload(servantId, boxEntry, mode) {
      const m = mode || this.mode;
      if (m === "pillar" && Number(servantId) === 800100) return 16;
      const ov = boxEntry ? boxEntry.costOverride : null;
      return ov === null || ov === undefined ? null : Number(ov);
    },
    // ---------- 冠位名单（2026-12-05 拆两套：戴冠战/冠位名代战 与 终章柱子战） ----------
    /** 名单作用域：终章柱子战用 pillar 那份，其余（含冠位名代战）用 crown 那份 */
    crownRosterScopeForMode(mode) {
      return mode === "pillar" ? "pillar" : "crown";
    },
    /** 某个模式该用的名单 */
    crownRosterForMode(mode) {
      return this.crownRosterScopeForMode(mode) === "pillar"
        ? (this.pillarCrownServantIds || [])
        : (this.crownServantIds || []);
    },
    /** 名单弹窗正在编辑的那一份 */
    crownRosterEditing() {
      return this.crownRosterScope === "pillar" ? (this.pillarCrownServantIds || []) : (this.crownServantIds || []);
    },
    setCrownRosterEditing(list) {
      if (this.crownRosterScope === "pillar") this.pillarCrownServantIds = list;
      else this.crownServantIds = list;
    },
    crownRosterExLimit(scope) {
      return CROWN_EX_LIMIT[(scope || this.crownRosterScope) === "pillar" ? "pillar" : "crown"] || 4;
    },
    /** 该从者占的冠位名额（7 个普通职阶各 1；Extra 按单个职阶，兽系三者合并）；不在名额里返回 null */
    crownSlotOf(servantClass) {
      const cls = String(servantClass || "").toLowerCase();
      for (const slot of CROWN_SLOTS.concat(CROWN_EX_SLOTS)) {
        if (slot.classes.some((c) => String(c).toLowerCase() === cls)) return slot.key;
      }
      return null;
    },
    crownSlotIsExtra(key) {
      return CROWN_EX_SLOTS.some((s) => s.key === key);
    },
    crownSlotLabel(key) {
      const slot = CROWN_SLOTS.concat(CROWN_EX_SLOTS).find((s) => s.key === key);
      if (slot) return slot.label;
      const found = CROWN_CLASS_FILTERS.find((o) => o.value === key);
      return found ? found.label : key;
    },
    /** 这份名单里 Extra 名额已用几个 */
    crownExUsed(list) {
      let n = 0;
      for (const sid of list || []) {
        const s = this.servantMap && this.servantMap[Number(sid)];
        if (s && this.crownSlotIsExtra(this.crownSlotOf(s.class))) n += 1;
      }
      return n;
    },
    /** 名单摘要（界面上显示「已选 N（EX x/上限）」） */
    crownRosterSummary(list, scope) {
      const used = this.crownExUsed(list);
      return `已选 ${(list || []).length}（EX ${used}/${this.crownRosterExLimit(scope)}）`;
    },
    /** 当前模式那份名单的摘要 */
    crownRosterSummaryForMode() {
      const scope = this.crownRosterScopeForMode(this.mode);
      return this.crownRosterSummary(this.crownRosterForMode(this.mode), scope);
    },
    /** 已占该名额的从者（排除自己） */
    crownOccupantOfSlot(key, exceptId) {
      for (const sid of this.crownRosterEditing() || []) {
        if (Number(sid) === Number(exceptId)) continue;
        const s = this.servantMap && this.servantMap[sid];
        if (s && this.crownSlotOf(s.class) === key) return s;
      }
      return null;
    },
    /**
     * 名单弹窗内容：**只列 Box 里已勾选的从者**，按名额分组（7 个普通职阶 + 8 个 Extra 职阶）。
     * 一个名额只能 1 位，按名额分开才看得出"这一格归谁"；空分组不渲染。
     */
    crownRosterGroups() {
      const kw = String(this.crownRosterKeyword || "").trim().toLowerCase();
      const picked = new Set((this.crownRosterEditing() || []).map(Number));
      const out = [];
      for (const slot of CROWN_SLOTS.concat(CROWN_EX_SLOTS)) {
        const classes = slot.classes.map((c) => String(c).toLowerCase());
        const rows = (this.ownedServants || [])
          .filter((s) => classes.includes(String(s.class || "").toLowerCase()))
          .filter((s) => (kw ? String(s.name || "").toLowerCase().includes(kw) || String(s.id).includes(kw) : true))
          .map((s) => ({ ...s, checked: picked.has(Number(s.id)) }));
        if (!rows.length) continue;
        // 已选的那位排到最前，一眼能看到这一格归谁
        rows.sort((a, b) => Number(b.checked) - Number(a.checked) || (a.collectionNo || 0) - (b.collectionNo || 0));
        const occupant = rows.find((r) => r.checked);
        out.push({
          key: slot.key,
          label: slot.label,
          extra: this.crownSlotIsExtra(slot.key),
          pickedName: occupant ? occupant.name : "",
          rows,
        });
      }
      return out;
    },
    async persistCrownRoster() {
      if (this.accountBusy) return;
      const scope = this.crownRosterScope === "pillar" ? "pillar" : "crown";
      const list = (this.crownRosterEditing() || []).map(Number);
      const saved = scope === "pillar"
        ? await window.fgo.savePillarCrownServants(plainClone(list), this.activeAccountId)
        : await window.fgo.saveCrownServants(plainClone(list), this.activeAccountId);
      const ids = (saved && saved.servants) || list;
      if (scope === "pillar") this.pillarCrownServantIds = ids;
      else this.crownServantIds = ids;
    },
    async toggleCrownServant(servantId) {
      const id = Number(servantId);
      const s = this.servantMap && this.servantMap[id];
      if (!s) return;
      const scope = this.crownRosterScope === "pillar" ? "pillar" : "crown";
      this.crownRosterError = "";
      const list = (this.crownRosterEditing() || []).slice();
      const has = list.some((x) => Number(x) === id);
      if (has) {
        this.setCrownRosterEditing(list.filter((x) => Number(x) !== id));
        await this.persistCrownRoster();
        return;
      }
      // 校验在界面（引擎不看这份名单）：同一冠位名额只能有一位；Extra 合计不超上限
      const slot = this.crownSlotOf(s.class);
      if (!slot) {
        this.crownRosterError = `${s.name} 的职阶不在冠位名额里`;
        return;
      }
      const occupant = this.crownOccupantOfSlot(slot, id);
      if (occupant) {
        this.crownRosterError = `该职阶已有冠位：${occupant.name}（先把 TA 取消）`;
        return;
      }
      if (this.crownSlotIsExtra(slot)) {
        const limit = this.crownRosterExLimit(scope);
        if (this.crownExUsed(list) >= limit) {
          this.crownRosterError = `这份名单里 EX 冠位最多 ${limit} 个（已选满）`;
          return;
        }
      }
      this.setCrownRosterEditing([...list, id]);
      await this.persistCrownRoster();
      this.applyRosterCrowns();
    },
    toggleSupport(i) {
      // 助战只允许一个
      if (this.slots[i].isSupport) {
        this.slots[i].isSupport = false;
      } else {
        if (this.supportCount >= 1) {
          alert("助战位只能设置一个");
          return;
        }
        this.slots[i].isSupport = true;
      }
    },

    // ---------- 右键菜单 ----------
    /**
     * 所有右键菜单的统一入口：先按鼠标位置摆，渲染完按**实际尺寸**夹进可视区
     * （菜单宽高因内容而异，估高度不可靠；量一次再改才不会超出窗口）。
     */
    async openContextMenuAt(e, fields = {}) {
      const x = Number(e && e.clientX) || 0;
      const y = Number(e && e.clientY) || 0;
      this.contextMenu = Object.assign({ visible: true, x, y, slotIndex: null, target: null }, fields);
      if (typeof this.$nextTick === "function") {
        await this.$nextTick();
      }
      const menu = this.contextMenu;
      if (!menu || !menu.visible) return;
      const el = document.querySelector(".context-menu");
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const vw = window.innerWidth || 800;
      const vh = window.innerHeight || 600;
      const maxX = Math.max(8, vw - rect.width - 8);
      const maxY = Math.max(8, vh - rect.height - 8);
      menu.x = Math.max(8, Math.min(x, maxX));
      menu.y = Math.max(8, Math.min(y, maxY));
    },
    openContextMenu(e, slotIndex, target, craftIndex = 0) {
      e.preventDefault();
      return this.openContextMenuAt(e, { slotIndex, target, craftIndex });
    },
    closeContextMenu() { this.contextMenu.visible = false; this.settingsMenuOpen = false; this.craftAltOpen = null; },
    ctxSupport() {
      const i = this.contextMenu.slotIndex;
      if (i !== null) this.toggleSupport(i);
      this.closeContextMenu();
    },
    ctxCrown() {
      const i = this.contextMenu.slotIndex;
      if (i !== null) this.toggleCrown(i);
      this.closeContextMenu();
    },
    ctxClear() {
      const { slotIndex, target, craftIndex } = this.contextMenu;
      if (slotIndex !== null) {
        if (target === "servant") this.clearSlotServant(slotIndex);
        else this.clearSlotCraft(slotIndex, craftIndex || 0);
      }
      this.closeContextMenu();
    },
    openBoxContext(e, servant) {
      e.preventDefault();
      return this.openContextMenuAt(e, { target: "box", servantId: servant.id });
    },
    openOverlayServantContext(e, servant) {
      e.preventDefault();
      return this.openContextMenuAt(e, {
        slotIndex: this.overlay.slotIndex,
        target: "overlay-servant",
        servantId: servant.id,
      });
    },
    ctxOverlayServantDetail() {
      const sid = Number(this.contextMenu.servantId);
      this.closeContextMenu();
      if (sid && this.box[sid]) {
        this.openServantDetail(sid, null);
      } else {
        const s = this.servantMap[sid];
        alert(s ? `「${s.name}」不在你的 Box 中，无法设置` : "未找到该从者");
      }
    },
    ctxOverlayServantAttr() {
      const sid = Number(this.contextMenu.servantId);
      this.closeContextMenu();
      if (sid) this.openServantAttr(sid);
    },
    ctxDetail() {
      const { slotIndex, servantId } = this.contextMenu;
      const sid = servantId !== undefined ? servantId : (slotIndex !== null ? this.slots[slotIndex].servantId : null);
      const detailSlotIndex = this.contextMenu.target === "servant" ? slotIndex : null;
      this.closeContextMenu();
      if (sid !== null) this.openServantDetail(sid, detailSlotIndex);
    },
    ctxReplace() {
      const { slotIndex, target, craftIndex } = this.contextMenu;
      this.closeContextMenu();
      if (slotIndex !== null) this.openOverlay(slotIndex, target, target === "craft" ? (craftIndex || 0) : 0);
    },
    openResultContext(e, result, member, kind, craftIndex = 0) {
      e.preventDefault();
      return this.openContextMenuAt(e, {
        target: kind === "craft" ? "result-craft" : "result-servant",
        result,
        member,
        craftIndex,
      });
    },
    ctxSimpleExclude() {
      const m = this.contextMenu.member;
      this.closeContextMenu();
      if (m) this.toggleSimpleExclude(m.servantId);
    },
    ctxResultInfo() {
      const { result, member, target, craftIndex } = this.contextMenu;
      this.closeContextMenu();
      if (result && member) this.openResultInfo(result, member, target === "result-craft" ? "craft" : "servant", craftIndex || 0);
    },
    ctxResultServantDetail() {
      const member = this.contextMenu.member || {};
      const sid = Number(member.servantId);
      this.closeContextMenu();
      if (sid && this.box[sid]) {
        // 结果里可能是同分替补/助战，不对应原预设槽位，所以按 Box / 自由位设置（slotIndex = null）。
        this.openServantDetail(sid, null);
      } else {
        const s = this.servantMap[sid];
        alert(s ? `「${s.name}」不在你的 Box 中，无法设置` : "未找到该从者");
      }
    },
    toggleSimpleExclude(id) {
      const n = Number(id);
      const list = this.simpleExcludedServants;
      this.simpleExcludedServants = list.includes(n) ? list.filter((x) => x !== n) : [...list, n];
      this.currentPage = 1;
    },
    isSimpleExcluded(id) {
      return this.simpleExcludedSet.has(Number(id));
    },
    goPage(p) {
      this.currentPage = Math.min(Math.max(1, Number(p) || 1), this.totalPages);
    },
    traitLabel(key) {
      // 自身特性（Atlas 里 id 等于从者 id、name 写作 unknown 的那条）在数据里记作 svt:<id>，别把 id 直接露给用户
      const k = String(key == null ? "" : key);
      if (k.startsWith("svt:")) return "自身特性";
      return TRAIT_LABELS[k] || k;
    },
    traitGroupsText(c) {
      try {
        const groups = JSON.parse(c.triggerTraitsJson || "[]");
        return groups
          .map((g) => (Array.isArray(g) ? g.map((t) => this.traitLabel(t)).join(" + ") : ""))
          .filter(Boolean)
          .join(" 或 ") || "无";
      } catch (_) {
        return "无";
      }
    },
    activeTraitKeys(result, member, traits) {
      const traitSet = new Set(traits || []);
      const active = new Set();
      const seenCraft = new Set();
      for (const m of this.displayedResultTeam(result) || []) {
        const craftIds = [m.craftId];
        if (m.secondCraftId !== null && m.secondCraftId !== undefined) craftIds.push(m.secondCraftId);
        for (const cid of craftIds) {
          const c = this.craftById(cid);
          if (!c || seenCraft.has(c.id) || c.bonusType !== "trait") continue;
          seenCraft.add(c.id);
          let groups = [];
          try {
            groups = JSON.parse(c.triggerTraitsJson || "[]");
          } catch (_) { /* ignore */ }
          for (const g of groups) {
            if (Array.isArray(g) && g.length && g.every((t) => traitSet.has(t))) {
              for (const t of g) active.add(t);
            }
          }
        }
      }
      return active;
    },
    /** 这件礼装对「这组特性」的从者是否**真的生效**；null = 不生效。
     *  规则与引擎一致：universal 全队吃；trait 要某一组特性**全部**命中；supportBonus 算助战加成。 */
    craftEffectOn(c, traits) {
      if (!c) return null;
      const ts = new Set(traits || []);
      const pct = Math.round(Number(c.bonusValue || 0) * 100);
      if (c.bonusType === "universal" && pct > 0) return { kind: "全队", pct, groups: [] };
      if (c.bonusType === "trait") {
        let groups = [];
        try {
          groups = JSON.parse(c.triggerTraitsJson || "[]");
        } catch (_) {
          groups = [];
        }
        const hit = groups.filter((g) => Array.isArray(g) && g.length && g.every((t) => ts.has(t)));
        if (!hit.length) return null;
        return { kind: "特性", pct, groups: hit };
      }
      const sb = Math.round(Number(c.supportBonus || 0) * 100);
      if (sb > 0) return { kind: "助战", pct: sb, groups: [] };
      return null;
    },

    async openResultInfo(result, member, kind, craftIndex = 0) {
      // ⚠️ 一律按「当前显示的这支队伍」算：同分阵容切换 / 单格换礼装之后，弹窗必须跟着变
      //    （2026-11-29 玩家报的：切到别的同分队伍后「生效对象」人数不变）
      const team = this.displayedResultTeam(result) || [];
      if (kind === "craft") {
        // 这一格「现在挂着」的礼装（替换过就是替换后的），不是原始 member 上那张
        const cid = this.overriddenCraftId(result, member.position, craftIndex);
        const c = this.craftById(cid);
        if (!c) return;
        const usedN = this.craftUseCount(c.id, team);
        this.resultInfo = {
          visible: true,
          mode: "craft",
          title: c.name || "礼装",
          subtitle:
            `${c.rarity || 0}★ / ${craftIndex === 1 ? "冠位第二礼装位 · 计算时 Cost 0" : "Cost " + (c.cost || 0)}` +
            (usedN > 1 ? ` · 队里装了 ×${usedN}` : ""),
          rows: [
            { label: "类型", value: c.craftType === "bond" ? "牵绊加成礼装" : "其他礼装" },
            { label: "效果", value: c.detail || c.name || "无特殊效果" },
            { label: "触发属性", value: this.traitGroupsText(c) },
          ],
          related: [],
        };
        // 生效对象 = 队伍里**真的吃到**这件礼装的人（不是"谁装备了它"）
        const players = team.filter((m) => !m.isSupport);
        const hits = await Promise.all(
          players.map(async (m) => {
            try {
              const traits = await window.fgo.getStageTraits(m.servantId, m.stage || "fourth", this.traitServerRegion);
              const eff = this.craftEffectOn(c, traits || []);
              if (!eff) return null;
              return {
                key: "s" + m.position + "-" + m.servantId,
                pos: m.position,
                type: "servant",
                name: m.name || this.servantMap[m.servantId]?.name || "从者",
                sub: `${this.positionLabel(m.position)} · ${eff.kind} +${eff.pct}%`,
                img: this.avatarPath(m.servantId),
              };
            } catch (_) {
              return null;
            }
          }),
        );
        this.resultInfo.related = hits.filter(Boolean);
        return;
      }

      // 从者 → 看「哪些礼装对他生效」
      const sname = member.name || this.servantMap[member.servantId]?.name || "从者";
      const stageLabel = String(member.stage || "fourth").startsWith("costume_")
        ? this.costumeNames[String(member.stage.split("_")[1])]
          ? "灵衣：" + this.costumeNames[String(member.stage.split("_")[1])]
          : "灵衣"
        : this.stageLabel(member.stage || "fourth");
      this.resultInfo = {
        visible: true,
        mode: "servant",
        title: sname,
        subtitle: `${stageLabel}（推荐方案 #${result.rank}）`,
        rows: [],
        related: [],
      };
      let traits = [];
      try {
        traits = (await window.fgo.getStageTraits(member.servantId, member.stage || "fourth", this.traitServerRegion)) || [];
        const active = this.activeTraitKeys(result, member, traits);
        this.resultInfo.rows = traits.map((t) => ({ label: t, active: active.has(t) }));
      } catch (e) {
        this.resultInfo.rows = [{ label: "读取失败", active: false }];
      }
      // 队伍里所有对该从者生效的礼装（含别人带的、也包括这件自己身上那件）
      const seen = new Set();
      const applied = [];
      for (const m of team) {
        for (const cid2 of [m.craftId, m.secondCraftId]) {
          if (cid2 === null || cid2 === undefined) continue;
          if (seen.has(Number(cid2))) continue;
          seen.add(Number(cid2));
          const c2 = this.craftById(cid2);
          if (!c2) continue;
          const eff = this.craftEffectOn(c2, traits);
          if (!eff) continue;
          const cond = eff.groups.length
            ? `（${eff.groups[0].map((t) => this.traitLabel(t)).join(" + ")}）`
            : "";
          const usedN = this.craftUseCount(cid2, team);
          applied.push({
            key: "c" + cid2,
            craftId: Number(cid2),
            type: "craft",
            name: c2.name || "礼装",
            sub: `${eff.kind} +${eff.pct}%${cond}` + (usedN > 1 ? ` · 队里 ×${usedN}` : ""),
            img: this.hasCraftImageId(cid2) ? this.craftImagePathId(cid2) : "",
          });
        }
      }
      this.resultInfo.related = applied;
    },
    closeResultInfo() {
      this.resultInfo.visible = false;
    },

    // ---------- 队伍 ----------
    /** 清空**当前模式**的队伍（不跳模式）。清完顺手把这一模式的编队记忆也刷成空的，
     *  否则切走再切回来，旧队伍又会被「编队记忆」恢复出来（2026-12-01 用户报的矛盾）。 */
    async resetTeam() {
      const modeName = this.mode === "pillar" ? "终章柱子战" : (this.mode === "crown" || this.crownModeOn ? "戴冠战" : "普通战斗");
      if (!confirm(`此操作会清空「${modeName}」的编队：所有格子、固定状态、助战状态、冠位标记，并恢复 Cost 上限 / 策略 / 基础数值等设置（不会切到其他模式）。是否继续？`)) return;
      this.slots = makeSlots();
      this.costLimit = 116;
      this.strategy = "total_max";
      this.qualityMode = "balanced";
      this.targetServantId = null;
      this.targetServantKeyword = "";
      this.baseBond = 0;
      this.sortMode = "multiplier";
      this.crownClass = "all";
      this.results = [];
      await this.saveTeamMemoryForCurrentMode();
    },
    randomFillFree() {
      const usedIds = new Set(this.slots.filter((s) => s.servantId !== null).map((s) => s.servantId));
      const usedCraftIds = new Set(
        this.slots
          .filter((s) => !s.isSupport)
          .flatMap((s) => [s.craftId, s.secondCraftId])
          .filter((x) => x !== null && x !== undefined)
      );
      const crownGroup = this.mode === "crown" ? this.crownClass : "all";
      const candidates = this.ownedServants.filter((s) => !usedIds.has(s.id) && this.matchesCrownClassFilter(s.class, crownGroup));
      for (let i = 0; i < this.slots.length; i++) {
        if (this.slots[i].servantId === null && !this.slots[i].isSupport) {
          if (!candidates.length) break;
          const idx = Math.floor(Math.random() * candidates.length);
          const s = candidates.splice(idx, 1)[0];
          this.slots[i].servantId = s.id;
          const availableCrafts = this.meaningfulBondCrafts.filter(
            (c) =>
              !this.isSupportOnlyCraft(c.id) &&
              this.isCraftParticipating(c) &&
              (this.isRepeatableCraft(c.id) || !usedCraftIds.has(c.id))
          );
          const c = availableCrafts.length ? availableCrafts[Math.floor(Math.random() * availableCrafts.length)] : null;
          this.slots[i].craftId = c ? c.id : null;
          if (c && !this.isRepeatableCraft(c.id)) usedCraftIds.add(c.id);
        }
      }
    },

    // ---------- 队伍预设 ----------
    /** 新预设默认名 = 队伍里从者的名字（含助战，最多 6 个，`_` 连接）；一个都没选就走兜底名。 */
    defaultPresetName() {
      const names = [];
      (this.slots || []).forEach((slot) => {
        if (slot.servantId === null || slot.servantId === undefined) return;
        const s = this.servantMap && this.servantMap[slot.servantId];
        if (s && s.name) names.push(s.name);
      });
      if (!names.length) return this.nextEmptyPresetName();
      return names.slice(0, 6).join("_");
    },
    /** 没选从者时的兜底名：新预设1 / 新预设2 …（跳过已被占用的） */
    nextEmptyPresetName() {
      const used = new Set((this.presets || []).map((p) => String((p && p.name) || "")));
      for (let i = 1; i < 1000; i += 1) {
        if (!used.has("新预设" + i)) return "新预设" + i;
      }
      return "新预设";
    },
    /** 预设列表里的时间标签：MM-DD HH:MM（拿不到就空） */
    presetDateText(preset) {
      const raw = String((preset && preset.createdAt) || "");
      const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
      return m ? `${m[2]}-${m[3]} ${m[4]}:${m[5]}` : "";
    },
    /** 预设列表里的模式/固定位标签 */
    presetFixedText(preset) {
      if (!preset) return "";
      const parts = [];
      if (preset.mode === "crown") parts.push("戴冠战");
      if (preset.mode === "pillar") parts.push("柱子战");
      const n = (preset.fixedServants || []).length;
      if (n > 0) parts.push("固定 " + n);
      return parts.join(" · ");
    },
    saveTeam() {
      this.presetName = this.defaultPresetName();
      this.presetSaveVisible = true;
    },
    async confirmSavePreset() {
      const name = (this.presetName || "").trim();
      if (!name) {
        alert("请输入预设名称");
        return;
      }
      this.presetSaveVisible = false;
      const fixedServants = [];
      const fixedCrafts = [];
      const crownPositions = [];
      let supportPosition = null;
      let support = { servantId: null, craftId: null, secondCraftId: null };
      this.slots.forEach((slot, i) => {
        const pos = this.slotPosition(i);
        if (this.crownModeOn && slot.isCrown) crownPositions.push(pos);
        if (slot.isSupport) {
          supportPosition = pos;
          support = {
            servantId: slot.servantId !== null ? slot.servantId : null,
            craftId: slot.craftId !== null && slot.craftId !== undefined ? slot.craftId : null,
            secondCraftId: this.crownModeOn && slot.isCrown && slot.secondCraftId !== null && slot.secondCraftId !== undefined ? slot.secondCraftId : null,
          };
          return;
        }
        if (slot.servantId !== null) {
          const fixed = { position: pos, servantId: slot.servantId };
          if (slot.stage) fixed.stage = slot.stage;
          fixedServants.push(fixed);
        }
        if (slot.craftId !== null) {
          const craft = this.craftById(slot.craftId);
          fixedCrafts.push({ position: pos, craftId: slot.craftId, type: craft && craft.craftType === "bond" ? "bond" : "other", slot: 0 });
        }
        if (this.crownModeOn && slot.isCrown && slot.secondCraftId !== null && slot.secondCraftId !== undefined) {
          const craft = this.craftById(slot.secondCraftId);
          fixedCrafts.push({ position: pos, craftId: slot.secondCraftId, type: craft && craft.craftType === "bond" ? "bond" : "other", slot: 1 });
        }
      });
      const team = {
        name,
        mode: this.mode,
        crownClass: this.crownClass,
        crownPositions,
        baseBond: Number(this.baseBond || 0),
        sortMode: this.sortMode === "points" ? "points" : "multiplier",
        fixedServants,
        fixedCrafts,
        supportId: support.servantId,
        supportCraftId: support.craftId,
        supportSecondCraftId: support.secondCraftId,
        supportPosition,
        costLimit: this.costLimit,
        strategy: this.strategy,
        qualityMode: this.qualityMode,
        neighborhood: this.neighborhood === "off" || this.neighborhood === "deep"
          ? this.neighborhood
          : "standard",
      };
      try {
        // 「同时保存本次结果」：预设照常存；勾了就额外挂一份结果（下次打开不用重算）
        if (this.presetSaveWithResult && this.lastResultSnapshot) {
          team.result = {
            results: this.lastResultSnapshot.results || [],
            stats: this.lastResultSnapshot.stats || null,
          };
          team.request = this.lastResultSnapshot.payload || null;
          team.dataRevision = this.lastResultSnapshot.dataRevision || null;
        }
        await window.fgo.saveUserTeam(plainClone(team));
        this.presets = await window.fgo.listUserTeams();
        alert(team.result ? "队伍与本次结果已保存" : "队伍已保存");
      } catch (err) {
        alert("保存失败：" + (err && err.message ? err.message : String(err)));
        this.presetSaveVisible = true;
      }
    },
    async loadPreset(preset) {
      const fixedServants = preset.fixedServants || [];
      const fixedCrafts = preset.fixedCrafts || [];
      const support = { servantId: preset.supportId, craftId: preset.supportCraftId, secondCraftId: preset.supportSecondCraftId };
      const supportPosition = preset.supportPosition || null;
      const crownPositions = new Set((preset.crownPositions || []).map(String));
      const fresh = makeSlots();
      // 清空默认助战标记，待下面按预设精确重建助战位
      fresh.forEach((s) => { s.isSupport = false; });
      POSITION_KEYS.forEach((pos, i) => {
        fresh[i].isCrown = crownPositions.has(pos);
      });
      fixedServants.forEach((f) => {
        const idx = POSITION_KEYS.indexOf(f.position);
        if (idx >= 0) {
          fresh[idx].servantId = f.servantId;
          fresh[idx].stage = f.stage || null;
          fresh[idx].isSupport = false;
        }
      });
      fixedCrafts.forEach((f) => {
        const idx = POSITION_KEYS.indexOf(f.position);
        if (idx >= 0) {
          if (Number(f.slot || 0) === 1) fresh[idx].secondCraftId = f.craftId;
          else fresh[idx].craftId = f.craftId;
        }
      });
      // 2026-12-23：预设里只要还留着「助战位」（supportPosition 有值），加载后就保留这一格；
      // 即使当时没选助战从者（supportId = null），也不能变成 6 个自家位（引擎会按旧口径自动选助战）。
      // supportPosition 也为 null 才是「取消助战」后的 6 个自家位。
      let idx = -1;
      if (supportPosition && POSITION_KEYS.includes(supportPosition)) {
        idx = POSITION_KEYS.indexOf(supportPosition);
      } else if (support.servantId) {
        const used = fresh.findIndex((s) => s.servantId === support.servantId);
        idx = used >= 0 ? used : fresh.findIndex((s) => s.servantId === null);
      }
      if (idx >= 0) {
        if (support.servantId) fresh[idx].servantId = support.servantId;
        if (support.craftId !== null && support.craftId !== undefined) fresh[idx].craftId = support.craftId;
        if (support.secondCraftId !== null && support.secondCraftId !== undefined) fresh[idx].secondCraftId = support.secondCraftId;
        fresh[idx].isSupport = true;
      }
      this.slots = fresh;
      this.costLimit = preset.costLimit || 116;
      this.strategy = preset.strategy || "total_max";
      this.qualityMode = preset.qualityMode || "balanced";
      this.neighborhood = preset.neighborhood === "off" || preset.neighborhood === "deep"
        ? preset.neighborhood
        : "standard";
      this.mode = preset.mode || "normal";
      this.crownClass = preset.crownClass || "all";
      // 读预设后也要按名单补默认冠位：老预设里可能没存冠位标记（2026-11-01）
      if (this.crownModeOn) this.applyRosterCrowns();
      this.baseBond = Number(preset.baseBond || 0);
      const hasStoredSortMode = preset.sortMode === "points" || preset.sortMode === "multiplier";
      this.sortMode = preset.sortMode === "points" ? "points" : "multiplier";
      this.presetModalVisible = false;
      // 该预设挂着存档结果 ⇒ 直接显示，不重算（用户 2026-10-14 的需求）；
      // 没挂结果就把结果区清空 —— 否则屏幕上还留着上一次的结果，看着像这个预设算过
      // （用户 2026-10-18 指出）
      const shown = preset.hasResult ? await this.showSavedResult(preset) : false;
      // 旧预设没有 sort_mode 列：若挂着的结果请求里记着当时的排序口径，就沿用它（老存档恢复）。
      if (shown && !hasStoredSortMode && this.lastResultSnapshot && this.lastResultSnapshot.payload) {
        const savedSortMode = this.lastResultSnapshot.payload.sortMode;
        if (savedSortMode === "points" || savedSortMode === "multiplier") this.sortMode = savedSortMode;
      }
      if (!shown) this.clearResultArea();
    },
    /** 取某预设挂着的存档结果并显示（**不调用引擎**）。返回是否真的显示了结果。 */
    async showSavedResult(preset) {
      let saved = null;
      try {
        saved = await window.fgo.getUserTeamResult(preset.id);
      } catch (err) {
        this.error = "读取存档结果失败：" + (err && err.message ? err.message : String(err));
        return false;
      }
      if (!saved || !saved.result) return false;
      const bundle = Array.isArray(saved.result) ? { results: saved.result, stats: null } : saved.result;
      const rows = bundle.results || [];
      if (!rows.length) return false;
      // 旧存档的同分替补没有按自动冠位校验过：打开时先剔除不合法的条目（新引擎结果已自带校验）
      this.sanitizeSameScoreCrown(rows, saved.request || null);
      this.results = plainClone(rows);
      this.bondSimulation = {};
      this.lastSearchStats = bundle.stats || null;
      this.lastResultSnapshot = {
        results: plainClone(rows),
        stats: plainClone(this.lastSearchStats),
        payload: saved.request || null,
        dataRevision: saved.dataRevision || null,
        clientVersion: (this.info && this.info.version) || null,
      };
      this.loadedResultInfo = {
        presetName: preset.name || "",
        savedAt: saved.savedAt || null,
        dataRevision: saved.dataRevision || null,
        stale: !!(saved.dataRevision && this.info && this.info.dataUpdatedAt
          && String(saved.dataRevision) !== String(this.info.dataUpdatedAt)),
      };
      this.currentPage = 1;
      this.expandedResult = null;
      setTimeout(() => {
        document.querySelector(".results-section")?.scrollIntoView({ behavior: "smooth" });
      }, 50);
      return true;
    },
    /**
     * 清空结果区（加载的预设没有存档结果时用）。
     * 连 lastResultSnapshot 一起清 —— 否则「同时保存本次结果」会把上一份结果偷偷挂到新预设上。
     */
    clearResultArea() {
      this.results = [];
      this.lastSearchStats = null;
      this.lastResultSnapshot = null;
      this.loadedResultInfo = null;
      this.expandedResult = null;
      this.expandedSameScore = null;
      this.sameScoreChoice = {};
      this.sameScoreExpanded = {};
      this.craftOverride = {};
      this.craftAltOpen = null;
      this.bondSimulation = {};
      this.compareSelectedRanks = [];
      this.compareVisible = false;
      this.currentPage = 1;
    },
    /** 明确清掉"这是存档结果"的提示（点开始计算时调用）。 */
    clearLoadedResultInfo() {
      this.loadedResultInfo = null;
    },
    // ---------------- 预设改名 ----------------
    startRenamePreset(preset) {
      if (!preset || !preset.id) return;
      this.renamingPresetId = Number(preset.id);
      this.renameDraft = preset.name || "";
      this.$nextTick(() => {
        const el = this.$el && this.$el.querySelector(".preset-rename-input");
        if (el) {
          el.focus();
          if (el.select) el.select();
        }
      });
    },
    cancelRenamePreset() {
      this.renamingPresetId = null;
      this.renameDraft = "";
    },
    async confirmRenamePreset(preset) {
      if (!preset || this.renamingPresetId !== Number(preset.id)) return;
      const name = String(this.renameDraft || "").trim();
      const oldName = preset.name || "";
      this.renamingPresetId = null;
      this.renameDraft = "";
      if (!name || name === oldName) return;
      try {
        await window.fgo.renameUserTeam(preset.id, name);
        this.presets = await window.fgo.listUserTeams();
        // 结果区顶部那条"从哪个预设来的"也跟着改名，别显示旧名
        if (this.loadedResultInfo && this.loadedResultInfo.presetName === oldName) {
          this.loadedResultInfo.presetName = name;
        }
      } catch (err) {
        alert("重命名失败：" + (err && err.message ? err.message : String(err)));
      }
    },
    async deletePreset(preset) {
      if (!preset || !preset.id) return;
      if (!confirm(`确定删除预设「${preset.name || "未命名"}」吗？`)) return;
      try {
        await window.fgo.deleteUserTeam(preset.id);
        this.presets = (this.presets || []).filter((p) => Number(p.id) !== Number(preset.id));
      } catch (err) {
        alert("删除失败：" + (err && err.message ? err.message : String(err)));
      }
    },

    // ---------- 自定义礼装 ----------
    openCustomManager() {
      this.customModalVisible = true;
    },
    closeCustomManager() {
      if (this.customDraft && !confirm("当前编辑尚未保存，确定关闭吗？")) return;
      this.customDraft = null;
      this.customTraitInputs = [];
      this.resetTraitPicker();
      this.customModalVisible = false;
    },
    blankCustomDraft() {
      return {
        id: 0,
        name: "",
        craftType: "bond",
        cost: 12,
        rarity: 5,
        percentBonus: 0,
        flatBonus: 0,
        conditionGroups: [],
        repeatable: false,
        enabled: true,
      };
    },
    newCustomCraft() {
      this.customDraft = this.blankCustomDraft();
      this.customEditing = null;
      this.customTraitInputs = [];
      this.resetTraitPicker();
    },
    editCustomCraft(item) {
      const draft = JSON.parse(JSON.stringify(item || {}));
      draft.conditionGroups = Array.isArray(draft.conditionGroups) ? draft.conditionGroups : [];
      draft.cost = Number(draft.cost || 0);
      draft.rarity = Number(draft.rarity || 0);
      draft.percentBonus = Number(draft.percentBonus || 0);
      draft.flatBonus = Number(draft.flatBonus || 0);
      draft.repeatable = !!draft.repeatable;
      draft.enabled = draft.enabled !== false;
      this.customDraft = draft;
      this.customEditing = item;
      this.customTraitInputs = draft.conditionGroups.map(() => "");
      this.resetTraitPicker();
    },
    async deleteCustomCraft(item) {
      if (!item) return;
      if (!confirm(`确定删除自定义礼装「${item.name || "未命名"}」吗？`)) return;
      this.customCrafts = (this.customCrafts || []).filter((c) => Number(c.id) !== Number(item.id));
      if (this.customEditing && Number(this.customEditing.id) === Number(item.id)) {
        this.customEditing = null;
        this.customDraft = null;
        this.customTraitInputs = [];
      }
      await this.persistCustomCrafts();
    },
    async toggleCustomCraft(item) {
      if (!item) return;
      item.enabled = !item.enabled;
      await this.persistCustomCrafts();
    },
    customAddGroup() {
      if (!this.customDraft) return;
      this.customDraft.conditionGroups = this.customDraft.conditionGroups || [];
      this.customDraft.conditionGroups.push([]);
      this.customTraitInputs.push("");
      this.openTraitPicker(this.customDraft.conditionGroups.length - 1); // 新组直接把候选列表摊开
    },
    customSetUnconditional() {
      if (!this.customDraft) return;
      this.customDraft.conditionGroups = [];
      this.customTraitInputs = [];
      this.resetTraitPicker();
    },
    customSetConditional() {
      if (!this.customDraft) return;
      if (!this.customDraft.conditionGroups || !this.customDraft.conditionGroups.length) {
        this.customDraft.conditionGroups = [[]];
        this.customTraitInputs = [""];
        this.openTraitPicker(0); // 刚切到「按条件」：直接把候选摊开
      }
    },
    customCancelEdit() {
      this.customDraft = null;
      this.customTraitInputs = [];
      this.resetTraitPicker();
    },
    customRemoveGroup(index) {
      if (!this.customDraft) return;
      this.customDraft.conditionGroups.splice(index, 1);
      this.customTraitInputs.splice(index, 1);
      this.customTraitPicker = null;
    },
    // ---- 自定义礼装「选特性」面板（2026-12-01 替换原生 datalist，见 TRAIT_GROUP_* 注释）----
    resetTraitPicker() {
      this.customTraitPicker = null;
      this.customTraitPickerPos = null;
      this.customTraitAll = false;
    },
    openTraitPicker(groupIndex, ev) {
      const gi = Number(groupIndex);
      this.customTraitPicker = gi;
      // 面板用 fixed 浮在输入框下方/上方：编辑区是可滚动的，内联排布会被裁在可视区外
      // （2026-12-01 实测：条件组在底部时摊开完全看不见）
      if (ev && ev.target) {
        this.customTraitPickerPos = this.traitPickerPosition(ev.target);
        return;
      }
      // 不是从输入框触发的（比如刚点「按条件」）：等这一帧渲染完，再按输入框自己的位置算
      this.customTraitPickerPos = null;
      if (typeof this.$nextTick !== "function") return;
      this.$nextTick(() => {
        const refs = this.$refs ? this.$refs.customTraitInput : null;
        const el = Array.isArray(refs) ? refs[gi] : refs;
        if (el && el.getBoundingClientRect) this.customTraitPickerPos = this.traitPickerPosition(el);
      });
    },
    /** 按输入框在屏幕上的位置算浮层坐标；下方放不下就翻到上方 */
    traitPickerPosition(el) {
      const rect = el && el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (!rect || !rect.width) return null;
      const gap = 6;
      const viewport = (typeof window !== "undefined" && window.innerHeight) || 800;
      const spaceBelow = viewport - rect.bottom - gap - 12;
      const spaceAbove = rect.top - gap - 12;
      const openBelow = spaceBelow >= 200 || spaceBelow >= spaceAbove;
      const maxHeight = Math.max(160, Math.min(320, openBelow ? spaceBelow : spaceAbove));
      const style = {
        left: Math.round(rect.left) + "px",
        width: Math.round(rect.width) + "px",
        maxHeight: Math.round(maxHeight) + "px",
      };
      if (openBelow) style.top = Math.round(rect.bottom + gap) + "px";
      else style.bottom = Math.round(viewport - rect.top + gap) + "px";
      return style;
    },
    closeTraitPicker() {
      this.customTraitPicker = null;
      this.customTraitPickerPos = null;
    },
    /** 面板这一组该列什么：有关键词就按中文名 / 原始 key 过滤全部类别，没有就按默认分组 */
    traitPickerGroups(groupIndex) {
      const gi = Number(groupIndex);
      const draftGroups = (this.customDraft && this.customDraft.conditionGroups) || [];
      const own = new Set(draftGroups[gi] || []);
      const elsewhere = new Set();
      draftGroups.forEach((g, i) => {
        if (i === gi) return;
        (g || []).forEach((k) => elsewhere.add(k));
      });
      const kw = String((this.customTraitInputs || [])[gi] || "").trim().toLowerCase();
      const buckets = {};
      for (const t of this.traitPickerCatalog) {
        if (kw) {
          const label = String(t.label || "").toLowerCase();
          if (!label.includes(kw) && !t.key.toLowerCase().includes(kw)) continue;
        } else if (!this.customTraitAll && !TRAIT_DEFAULT_GROUPS.includes(t.group)) {
          continue;
        }
        (buckets[t.group] = buckets[t.group] || []).push({
          key: t.key,
          label: t.label,
          selected: own.has(t.key),
          usedElsewhere: !own.has(t.key) && elsewhere.has(t.key),
        });
      }
      return TRAIT_GROUP_ORDER.filter((g) => buckets[g] && buckets[g].length)
        .map((g) => ({ title: g, items: buckets[g] }));
    },
    /** 面板里点一条 = 直接按 key 加进这一组（同名中文名也不会加错，这是旧 datalist 的老毛病） */
    pickCustomTrait(groupIndex, key) {
      if (!this.customDraft || !key) return;
      const gi = Number(groupIndex);
      const groups = this.customDraft.conditionGroups || [];
      if (!groups[gi]) groups[gi] = [];
      if (!groups[gi].includes(key)) groups[gi].push(key);
      this.customTraitInputs[gi] = ""; // 清掉关键词：面板回到全量，可以接着连选
      this.customTraitPicker = gi;
    },
    resolveCustomTrait(input) {
      const kw = String(input || "").trim().toLowerCase();
      if (!kw) return null;
      const keys = Object.keys(TRAIT_LABELS);
      let found = keys.find((k) => k.toLowerCase() === kw);
      if (!found) found = keys.find((k) => String(TRAIT_LABELS[k]).toLowerCase() === kw);
      if (!found) found = keys.find((k) => String(TRAIT_LABELS[k]).toLowerCase().includes(kw));
      return found || null;
    },
    customAddTrait(groupIndex) {
      if (!this.customDraft) return;
      const gi = Number(groupIndex);
      const typed = (this.customTraitInputs[gi] || "").trim();
      if (!typed) {
        // 空着点「添加」= 把候选列表摊开，别塞一条用户没见过的东西进去
        this.openTraitPicker(gi);
        return;
      }
      // 优先用面板里当前筛到的第一条（也就是用户眼前看到的那条），找不到再退回文字模糊匹配
      const options = this.traitPickerGroups(gi).reduce((acc, g) => acc.concat(g.items), []);
      const hit = options.find((o) => !o.selected) || options[0];
      const key = hit ? hit.key : this.resolveCustomTrait(typed);
      if (!key) {
        alert("找不到该条件，请输入或选择有效的特性名称/关键字");
        return;
      }
      const groups = this.customDraft.conditionGroups || [];
      if (!groups[gi]) groups[gi] = [];
      if (!groups[gi].includes(key)) groups[gi].push(key);
      this.customTraitInputs[gi] = "";
    },
    customRemoveTrait(groupIndex, key) {
      if (!this.customDraft) return;
      const groups = this.customDraft.conditionGroups || [];
      if (groups[groupIndex]) {
        groups[groupIndex] = groups[groupIndex].filter((k) => k !== key);
        if (!groups[groupIndex].length) this.customRemoveGroup(groupIndex);
      }
    },
    async saveCustomCraft() {
      if (!this.customDraft) return;
      const name = String(this.customDraft.name || "").trim();
      if (!name) {
        alert("请输入礼装名称");
        return;
      }
      const draft = this.customDraft;
      const groups = (draft.conditionGroups || [])
        .map((g) => (Array.isArray(g) ? g.filter(Boolean) : []))
        .filter((g) => g.length);
      const item = {
        id: Number(draft.id || 0),
        name,
        craftType: draft.craftType === "other" ? "other" : "bond",
        cost: Math.max(0, Number(draft.cost || 0)),
        rarity: Math.max(0, Number(draft.rarity || 0)),
        percentBonus: Math.max(0, Number(draft.percentBonus || 0)),
        flatBonus: Math.max(0, Number(draft.flatBonus || 0)),
        conditionGroups: groups,
        repeatable: !!draft.repeatable,
        enabled: draft.enabled !== false,
      };
      if (item.id > 0) {
        const idx = this.customCrafts.findIndex((c) => Number(c.id) === Number(item.id));
        if (idx >= 0) this.customCrafts.splice(idx, 1, item);
        else this.customCrafts.push(item);
      } else {
        this.customCrafts.push(item);
      }
      await this.persistCustomCrafts();
      this.customDraft = null;
      this.customTraitInputs = [];
      this.resetTraitPicker();
      this.customModalVisible = false;
    },
    async persistCustomCrafts() {
      try {
        const [builtinAll, saved] = await Promise.all([
          window.fgo.listAllCrafts(),
          window.fgo.saveCustomCrafts(plainClone(this.customCrafts || [])),
        ]);
        this.customCrafts = saved || [];
      this.allCrafts = [
        ...((this.mode === "pillar" && this.pillarData ? this.pillarData.allCrafts : builtinAll) || []),
        ...(saved || []).map((c) => this.customToCraft(c)),
      ];
      } catch (err) {
        alert("保存自定义礼装失败：" + (err && err.message ? err.message : String(err)));
        throw err;
      }
    },

    // ---------- 礼装参与自动搜索开关 ----------
    isGenericCraft(c) {
      if (!c) return false;
      return !!(c.isGenericCraft || GENERIC_BOND_CRAFT_IDS.includes(Number(c.id)));
    },
    isCraftParticipating(c) {
      if (!c) return false;
      const id = Number(c.id);
      // 通用礼装默认不参与，除非在 genericParticipatingCraftIds 中；
      // 其他牵绊礼装默认参与，除非在 nonParticipatingCraftIds 中。
      if (this.isGenericCraft(c)) return this.genericParticipatingSet.has(id);
      return !this.nonParticipatingCraftSet.has(id);
    },
    /** 这张通用礼装的自动布置上限（用户没设置就用默认值）；非通用礼装返回 0 */
    genericCraftLimitOf(craftId) {
      const cid = Number(craftId);
      const def = GENERIC_CRAFT_LIMIT_DEFS[cid];
      if (!def) return 0;
      const raw = Number((this.genericCraftLimits || {})[String(cid)]);
      const n = Number.isFinite(raw) ? Math.trunc(raw) : def.def;
      return Math.max(0, Math.min(def.max, n));
    },
    /** 这张礼装有没有「自动搜索布置上限」可设（目前是四张通用系列：-10 / -20 / -21 / -22） */
    hasGenericCraftLimit(craft) {
      const cid = Number(craft && craft.id !== undefined ? craft.id : craft);
      return Boolean(GENERIC_CRAFT_LIMIT_DEFS[cid]);
    },
    /** 发给引擎的上限表（四张都带，值已按界面设置夹紧） */
    requestGenericCraftLimits() {
      const out = {};
      for (const key of Object.keys(GENERIC_CRAFT_LIMIT_DEFS)) {
        out[String(key)] = this.genericCraftLimitOf(key);
      }
      return out;
    },
    /** 右键礼装：打开小菜单（参与自动 + 通用系列的布置上限入口）；定位交给统一入口 */
    openCraftSettingMenu(e, item) {
      if (!item || item.craftType !== "bond") return;
      return this.openContextMenuAt(e, { target: "craft-setting", craftId: Number(item.id) });
    },
    async ctxToggleCraftParticipation() {
      const c = this.craftForMenu;
      if (c) await this.toggleCraftAutoParticipation(c);
      this.closeContextMenu();
    },
    /** 右键菜单 →「自动搜索布置上限…」：打开输入窗（提醒范围 + 让用户填数字） */
    ctxOpenCraftLimit() {
      const c = this.craftForMenu;
      if (!c) return;
      const def = GENERIC_CRAFT_LIMIT_DEFS[Number(c.id)];
      if (!def) return;
      this.craftLimitDialog = {
        visible: true,
        craftId: Number(c.id),
        craftName: String(c.name || ""),
        max: def.max,
        value: this.genericCraftLimitOf(c.id),
        error: "",
      };
      this.closeContextMenu();
    },
    closeCraftLimitDialog() {
      this.craftLimitDialog = { visible: false, craftId: null, craftName: "", max: 0, value: 0, error: "" };
    },
    async saveCraftLimitDialog() {
      const d = this.craftLimitDialog;
      if (!d || !d.visible) return;
      const n = Math.trunc(Number(d.value));
      if (!Number.isFinite(n) || n < 0 || n > Number(d.max)) {
        d.error = `请输入 0 ~ ${d.max} 之间的整数`;
        return;
      }
      await this.setGenericCraftLimit(d.craftId, n);
      this.closeCraftLimitDialog();
    },
    async setGenericCraftLimit(craftId, limit) {
      const cid = Number(craftId);
      const def = GENERIC_CRAFT_LIMIT_DEFS[cid];
      if (!def) return;
      const n = Math.max(0, Math.min(def.max, Math.trunc(Number(limit))));
      const next = Object.assign({}, this.genericCraftLimits || {});
      next[String(cid)] = n;
      this.genericCraftLimits = next;
      this.closeContextMenu();
      try {
        this.genericCraftLimits = await window.fgo.setGenericBondLimits(plainClone(next));
      } catch (err) {
        alert("保存通用礼装布置上限失败：" + (err && err.message ? err.message : String(err)));
      }
    },
    async toggleCraftAutoParticipation(c) {
      if (!c || c.craftType !== "bond") return;
      const id = Number(c.id);
      if (this.isGenericCraft(c)) {
        const set = new Set(this.genericParticipatingCraftIds.map(Number));
        if (set.has(id)) set.delete(id);
        else set.add(id);
        const next = Array.from(set);
        this.genericParticipatingCraftIds = next;
        try {
          this.genericParticipatingCraftIds = await window.fgo.setGenericBondParticipation(plainClone(next));
        } catch (err) {
          alert("保存通用礼装参与设置失败：" + (err && err.message ? err.message : String(err)));
        }
      } else {
        const set = new Set(this.nonParticipatingCraftIds.map(Number));
        if (set.has(id)) set.delete(id);
        else set.add(id);
        const next = Array.from(set);
        this.nonParticipatingCraftIds = next;
        try {
          this.nonParticipatingCraftIds = await window.fgo.setNonParticipatingCraftIds(plainClone(next));
        } catch (err) {
          alert("保存礼装参与设置失败：" + (err && err.message ? err.message : String(err)));
        }
      }
    },

    // ---------- 计算 ----------
    buildPayload() {
      const box = this.ownedServants.map((s) => {
        const b = this.box[s.id];
        const f = this.bondFlagsFor(b, s.id);     // 按牵绊等级推导；从者单独设置（视为满绊/非满绊）在此生效
        return {
          id: s.id,
          stage: b.stage,
          maxBond: f.maxBond,
          bondSwitch1: f.switch1,
          bondSwitch2: f.switch2,
          personalBonus: Number(b.personalBonus || 0) / 100,
          auraBonus: this.auraBonusForPayload(s.id, b),
          // 玛修 Cost 覆盖：柱子战模式固定 16；其余模式按 Box 里的 0/16 设置，没设置就不传
          costOverride: this.costOverrideForPayload(s.id, b),
        };
      });
      const fixedServants = [];
      const fixedCrafts = [];
      const crownPositions = [];
      let support = {};
      this.slots.forEach((slot, i) => {
        const pos = this.slotPosition(i);
        // ⚠️ 用 crownModeOn（戴冠战 + 柱子战）；写成 mode === "crown" 会让柱子战一个冠位位都发不出去
        if (this.crownModeOn && slot.isCrown) crownPositions.push(pos);
        if (slot.isSupport) {
          support = {
            position: pos,
            servantId: slot.servantId || null,
            craftId: slot.craftId === null ? null : slot.craftId,
            secondCraftId: this.crownModeOn && slot.isCrown && slot.secondCraftId !== null && slot.secondCraftId !== undefined ? slot.secondCraftId : null,
          };
          return;
        }
        if (slot.servantId !== null) {
          const fixed = { position: pos, servantId: slot.servantId };
          if (slot.stage) fixed.stage = slot.stage;
          fixedServants.push(fixed);
        }
        if (slot.craftId !== null) {
          const craft = this.craftById(slot.craftId);
          fixedCrafts.push({ position: pos, craftId: slot.craftId, type: craft && craft.craftType === "bond" ? "bond" : "other", slot: 0 });
        }
        if (this.crownModeOn && slot.isCrown && slot.secondCraftId !== null && slot.secondCraftId !== undefined) {
          const craft = this.craftById(slot.secondCraftId);
          fixedCrafts.push({ position: pos, craftId: slot.secondCraftId, type: craft && craft.craftType === "bond" ? "bond" : "other", slot: 1 });
        }
      });
      const manualExcludedCraftIds = (Array.isArray(this.excludedCrafts) ? this.excludedCrafts : []).map(Number);
      const effectiveRegion = this.effectiveServerRegion || this.serverRegion || "jp";
      const cnUnavailableCraftIds = (effectiveRegion === "cn" ? (this.cnUnavailableCraftIds || []) : []).map(Number);
      const genericNotParticipatingIds = this.genericBondCrafts
        .filter((c) => !this.isCraftParticipating(c))
        .map((c) => Number(c.id));
      const nonParticipatingIds = (Array.isArray(this.nonParticipatingCraftIds) ? this.nonParticipatingCraftIds : []).map(Number);
      // 玩家自由礼装位：手动排除 + 服务器未实装 + 右键设为“不参与自动”的礼装，全部排除。
      // 助战是“借别人”的：手动排除不生效；但服务器未实装、以及用户右键关闭自动参与的礼装仍不进入。
      const supportExcludedCraftIds = [...cnUnavailableCraftIds, ...genericNotParticipatingIds, ...nonParticipatingIds, ...(this.pillarExcludedCraftIds || [])];
      return {
        box,
        // 引擎只认两种 mode：柱子战与戴冠战在引擎里是同一条路径（都启用冠位第二礼装位），
        // 差别在 classGroup（柱子战不限职阶）与 mainStoryBondBonus（μ）
        // 2026-11-24：柱子战单独标 "pillar"（引擎据此按国服特性 + 不做过期实装过滤），其余照旧
        mode: this.mode === "pillar" ? "pillar" : (this.crownModeOn ? "crown" : "normal"),
        serverRegion: effectiveRegion,
        classGroup: this.mode === "crown" && this.crownClass && this.crownClass !== "all" ? this.crownClass : null,
        crownPositions: this.crownModeOn ? crownPositions : [],
        // 冠位名单只做"保送进池"，不改变评分；普通模式不传（常规结果逐字节不变）
        crownServantIds: this.crownModeOn ? this.crownRosterForMode(this.mode).map(Number) : [],
        // 名单成员被程序自己挑进队伍时也算冠位（多一个 Cost 0 的礼装位）；关掉 = 旧行为
        crownAutoServants: !!(this.crownModeOn && this.crownAutoServants),
        // 柱子战：+20% 由引擎按「队里有没有玛修」逐队判定（助战借来的不算），界面不再让用户选
        mainStoryBondBonus: this.mode === "pillar" ? 0.2 : 0,
        // 同分礼装替换（默认关；只在最终输出行上算，约 +1 秒）
        craftAlternatives: this.resultSettings.craftAlternatives === true,
        // 自定义礼装（个人库，引擎读不到 ⇒ 随请求带过去）
        customCrafts: this.payloadCustomCrafts(),
        baseBond: Number(this.baseBond || 0),
        sortMode: this.sortMode === "points" && Number(this.baseBond || 0) > 0 ? "points" : "multiplier",
        fixedServants,
        fixedCrafts,
        support,
        costLimit: Number(this.costLimit),
        strategy: this.strategy,
        targetServantId: this.strategy === "target_max" ? this.targetServantId : null,
        excludedServantIds: Array.from(new Set([...this.excludedServants, ...this.simpleExcludedServants].map(Number))),
        excludedCraftIds: Array.from(new Set([...manualExcludedCraftIds, ...cnUnavailableCraftIds, ...genericNotParticipatingIds, ...nonParticipatingIds, ...(this.pillarExcludedCraftIds || [])])),
        supportExcludedCraftIds: Array.from(new Set(supportExcludedCraftIds)),
        genericCraftLimits: this.requestGenericCraftLimits(),
        activityBonus: 0,
        teaBonus: 1,
        topN: Number(this.resultSettings.resultTopN) || 200,
        craftPoolSize: 60,
        timeoutMs: this.superOn ? 3600000 : this.timeoutForQuality(this.qualityMode),
        neighborhood: this.superOn ? "deep" : (this.neighborhood || "standard"),
        searchOrder: this.superOn
          ? "craft"
          : (this.resultSettings.searchOrder === "servant" ? "servant" : "craft"),
        // 超级模式：只放大搜索范围、不设时间上限（停止由界面按钮触发）
        superMode: this.superOn ? Number(this.superLevel) : 0,
        // 活动从者优先（不足 50% 的档位也保送）；≥50% 由引擎始终保送，与此无关
        eventPriority: !!this.resultSettings.eventPriority,
      };
    },
    /** 计算请求里带的自定义礼装（只带启用的）。
     *  桌面 0.3.8 拆库后引擎只打开静态库 `game.db`，读不到个人库里的 `custom_crafts`
     *  ⇒ 由界面随请求带过去（安卓运行时库里本来就有，按 id 覆盖、不重复）。 */
    payloadCustomCrafts() {
      return (this.customCrafts || [])
        .filter((c) => c && c.enabled)
        .map((c) => ({
          id: Number(c.id),
          name: String(c.name || "").trim() || `自定义礼装 ${c.id}`,
          craftType: c.craftType === "other" ? "other" : "bond",
          cost: Number(c.cost || 0),
          rarity: Number(c.rarity || 0),
          percentBonus: Number(c.percentBonus || 0),
          flatBonus: Number(c.flatBonus || 0),
          conditionGroups: Array.isArray(c.conditionGroups) ? c.conditionGroups : [],
          repeatable: !!c.repeatable,
          enabled: true,
        }));
    },
    /** 是否展示"预计牵绊点数"：没填基础牵绊时那个数只是固定加成部分，容易误导 */
    showsBondPoints(r) {
      return !!r && Number(r.baseBond || 0) > 0 && Number(r.totalBondPoints || 0) !== 0;
    },
    async cancelCalculation() {
      if (!this.calculating) return;
      // 超级模式：点"停止"是**协作式**的 —— 引擎会把已经算出来的结果收尾后返回，
      // 所以这里只发停止请求，然后等正常的 promise 带着 status="partial" 回来。
      if (this.superOn) {
        this.superStopping = true;
        this.progress = "正在收尾（已算出的结果会保留）...";
        try {
          await window.fgo.cancelEngine();
        } catch (_) {
          // 引擎可能已经自行结束，忽略取消失败
        }
        return;
      }
      this.progress = "正在终止计算...";
      try {
        await window.fgo.cancelEngine();
      } catch (_) {
        // 引擎可能已经自行结束，忽略取消失败
      }
      this.calculating = false;
      this.progress = "";
      this.error = "计算已终止";
    },
    /** 超级模式开关（右上角）：开启后档位/完整度/邻域由它接管 */
    toggleSuperMode(on) {
      if (this.calculating) return;
      this.superLevel = on ? (Number(this.superLevel) > 1 ? Number(this.superLevel) : 2.5) : 0;
      this.superProgress = null;
      this.superPartial = false;
      // 红主题挂在 body 上（页面背景在 .board-app 之外，只挂组件上换不到底色）
      if (typeof document !== "undefined") {
        document.body.classList.toggle("super-mode", this.superOn);
      }
    },
    async calculate() {
      this.error = "";
      this.results = [];
      this.superPartial = false;
      this.superStopping = false;
      this.superProgress = null;
      this.verificationTokens = [];
      this.verificationTokensFull = [];
      this.verificationCopied = false;
      this.compareSelectedRanks = [];
      this.compareVisible = false;
      this.expandedResult = null;
      this.progress = "";
      if (!this.ownedServants.length) {
        this.error = "请先在 Box 管理中勾选至少一位从者";
        return;
      }
      const supportSlots = this.slots.filter((s) => s.isSupport).length;
      if (supportSlots > 1) {
        this.error = "助战位只能设置一个";
        return;
      }
      this.calculating = true;
      // 点计算时顺手把当前编队记下来：不切模式/账号，下次启动也能恢复（v0.3.8 编队记忆）
      this.saveTeamMemoryForCurrentMode();
      try {
        const payload = this.buildPayload();
        const result = await window.fgo.calculate(plainClone(payload));
        if (result.verificationToken) this.verificationTokens.push(result.verificationToken);
        if (result.verificationTokenFull) this.verificationTokensFull.push(result.verificationTokenFull);
        const allResults = [...(result.top20 || [])];
        // 超级模式下用户点了"停止"：引擎返回的是"已算出来并排好序"的部分结果
        this.superPartial = result.status === "partial";
        if (this.superPartial && !allResults.length) {
          this.error = "已停止：这次还没来得及算出任何队伍，下次可以多等一会儿再点停止";
        }
        this.sanitizeSameScoreCrown(allResults, payload);
        this.results = allResults;
        this.craftOverride = {};
        this.craftAltOpen = null;
        this.bondSimulation = {};
        this.totalCandidates = result.totalCandidates || this.results.length;
        this.lastSearchStats = {
          elapsed: result._elapsed,
          processed: result._processed,
          totalCandidates: result.totalCandidates,
          // 搜索范围（引擎新增字段；旧引擎为 undefined → 界面自动不显示那一行）
          poolSize: result.poolSize,
          poolCombos: result.poolCombos,
          qualityMode: this.qualityMode,
          timeoutMs: payload.timeoutMs,
          // 引擎的时间上限兜底：true = 还没跑完就被砍了（换更高档位可能更好）
          truncated: !!result.truncated,
          // 超级模式：本次是不是"用户中途停止"得到的部分结果
          partial: result.status === "partial",
          // 引擎中途崩了（内存/内部上限等）但把已算出的结果带回来了（见引擎 searchTopTeams 兜底）
          interrupted: !!result.interrupted,
          interruptedMessage: result.interruptedMessage || "",
          superLevel: this.superOn ? Number(this.superLevel) : 0,
        };
        // 「保存计算结果」用的快照：存界面**看到的这一份**，
        // 这样打开存档能原样重现，不需要重算。
        this.lastResultSnapshot = {
          results: plainClone(this.results),
          stats: plainClone(this.lastSearchStats),
          payload: plainClone(payload),
          dataRevision: (this.info && this.info.dataUpdatedAt) || null,
          clientVersion: (this.info && this.info.version) || null,
        };
        this.loadedResultInfo = null;
        this.currentPage = 1;
        if (this.resultSettings.autoExpandFirst && this.results.length) {
          this.expandedResult = this.results[0];
        }
        setTimeout(() => {
          document.querySelector(".results-section")?.scrollIntoView({ behavior: "smooth" });
        }, 50);
      } catch (e) {
        this.error = e.message || String(e);
        this.verificationTokens = [];
        this.verificationTokensFull = [];
        this.verificationCopied = false;
      } finally {
        this.calculating = false;
      }
    },
    /** 更新数据的步骤表：**顺序 = 引擎真实执行顺序**（两个下载都在写入之前）。
     *  doneDetail 是"这一格做完之后该显示什么" —— 只改 status 不改 detail 会让界面出现
     *  「✅ 下载从者数据 / 开始下载...」这种自相矛盾的行（2026-10-25 用户截图指出）。 */
    initUpdateItems() {
      // 安卓端更新的是项目预先重建好的数据包：清单 → 下载 → 写入，没有逐份拉 Atlas 的步骤。
      if (this.isAndroidPlatform()) {
        return [
          { key: "check", label: "检查数据版本", status: "pending", detail: "", percent: null, doneDetail: "已连接数据源" },
          { key: "download", label: "下载数据包", status: "pending", detail: "", percent: null, doneDetail: "下载完成" },
          { key: "write", label: "写入本地数据", status: "pending", detail: "", percent: null, doneDetail: "写入完成" },
          { key: "done", label: "完成", status: "pending", detail: "", percent: null, doneDetail: "更新完成" },
        ];
      }
      return [
        { key: "check", label: "检查更新", status: "pending", detail: "", percent: null, doneDetail: "已连接数据源" },
        { key: "servant_download", label: "下载从者数据", status: "pending", detail: "", percent: null, doneDetail: "下载完成" },
        { key: "equip_download", label: "下载礼装数据", status: "pending", detail: "", percent: null, doneDetail: "下载完成" },
        { key: "cn_data", label: "简中服数据", status: "pending", detail: "", percent: null, doneDetail: "已更新" },
        { key: "servant_write", label: "写入从者/特性", status: "pending", detail: "", percent: null, doneDetail: "写入完成" },
        { key: "equip_write", label: "写入礼装数据", status: "pending", detail: "", percent: null, doneDetail: "写入完成" },
        { key: "costume", label: "更新灵衣名称", status: "pending", detail: "", percent: null, doneDetail: "全部完成" },
        { key: "event", label: "活动牵绊加成", status: "pending", detail: "", percent: null, doneDetail: "已更新" },
        { key: "done", label: "完成", status: "pending", detail: "", percent: null, doneDetail: "更新完成" },
      ];
    },
    setUpdateItem(key, status, detail, percent) {
      const item = this.updateItems.find((i) => i.key === key);
      if (!item) return;
      item.status = status;
      if (detail !== undefined) item.detail = detail;
      if (percent !== undefined) item.percent = percent;
    },
    /** 标记某一步完成：**同时**把小字换成完成态（不换就会卡在"正在…"） */
    markItemDone(key, detail) {
      const item = this.updateItems.find((i) => i.key === key);
      if (!item) return;
      item.status = "done";
      item.detail = detail !== undefined ? detail : (item.doneDetail || "完成");
      if (item.percent !== null) item.percent = 100;
    },
    /** 左上角状态文字：跑完别显示"空闲"（上面全是 ✅ 完成，写着空闲像没跑） */
    updateStateText() {
      if (this.updateRunning) return "处理中...";
      if (this.updateError) return "上次出错";
      if (this.updateResult) return "上次完成";
      return "空闲";
    },
    handleUpdateProgress(rawMsg) {
      if (!this.updateRunning || !this.updateItems.length) return;
      const msg = String(rawMsg || "")
        .replace(/^\[progress\]\s*/i, "")
        .replace(/^\[data_fetcher\]\s*/i, "");
      const activeKey = () => {
        const it = this.updateItems.find((i) => i.status === "running");
        return it ? it.key : null;
      };
      const markActiveDone = () => {
        const key = activeKey();
        if (key) this.markItemDone(key);
      };

      if (msg.includes("正在检查数据更新")) {
        this.setUpdateItem("check", "running", "正在连接数据源...");
        return;
      }
      if (msg.includes("正在获取最新数据清单")) {
        this.setUpdateItem("check", "running", "正在获取最新数据清单...");
        return;
      }
      if (msg.includes("正在下载游戏数据")) {
        // 安卓云端数据包：下载进度直接走这一步；桌面端的 nice_* 下载不在这里。
        const downloadItem = this.updateItems.find((i) => i.key === "download");
        if (!downloadItem) return;
        if (downloadItem.status === "pending") markActiveDone();
        const pm = msg.match(/(\d+)%/);
        if (pm) {
          const pct = Number(pm[1]);
          this.setUpdateItem("download", "running", "下载中 " + pct + "%", pct);
        } else {
          this.setUpdateItem("download", "running", msg);
        }
        return;
      }
      if (msg.includes("正在写入本地数据")) {
        markActiveDone();
        this.setUpdateItem("write", "running", "正在写入本地数据库...");
        return;
      }
      if (msg.includes("网络：")) {
        this.setUpdateItem("check", "running", msg.replace(/^.*网络：/, "网络："));
        return;
      }
      if (msg.includes("正在下载从者数据")) {
        markActiveDone();
        this.setUpdateItem("servant_download", "running", "开始下载...", null);
        return;
      }
      if (msg.includes("正在下载礼装数据")) {
        markActiveDone();
        this.setUpdateItem("equip_download", "running", "开始下载...", null);
        return;
      }
      if (msg.includes("正在写入从者与特性数据")) {
        markActiveDone();
        this.setUpdateItem("servant_write", "running", "正在写入本地数据库...");
        return;
      }
      // 简中服那份（从者 + 特性 / 礼装 id 差集）单独一步，别跟日服混在一起
      if (msg.includes("正在写入简中服特性数据")) {
        this.setUpdateItem("cn_data", "running", "正在写入简中服数据...");
        return;
      }
      if (msg.includes("正在写入礼装数据")) {
        markActiveDone();
        this.setUpdateItem("equip_write", "running", "正在写入本地数据库...");
        return;
      }
      if (msg.includes("正在更新灵衣名称")) {
        markActiveDone();
        const m = msg.match(/(\d+)\/(\d+)/);
        const pct = m ? Math.round((Number(m[1]) / Number(m[2])) * 100) : null;
        this.setUpdateItem("costume", "running", msg, pct);
        return;
      }
      if (msg.includes("正在下载活动数据")) {
        markActiveDone();
        this.setUpdateItem("event", "running", "正在下载活动数据...", null);
        return;
      }
      if (msg.includes("正在读取从者活动被动技能")) {
        this.setUpdateItem("event", "running", "正在读取从者活动被动技能...");
        return;
      }
      if (msg.includes("正在解析活动牵绊加成")) {
        this.setUpdateItem("event", "running", "正在解析活动加成...");
        return;
      }
      if (msg.includes("活动牵绊加成解析完成")) {
        this.markItemDone("event", msg.replace(/^.*解析完成：/, "已解析："));
        return;
      }
      if (msg.includes("数据更新完成") || msg.includes("数据已是最新版本")) {
        markActiveDone();
        this.markItemDone("done", msg.includes("最新") ? "无需更新" : "更新完成");
        return;
      }

      // 下载明细行：`nice_servant_jp: 45% (30.0/66.0 MB, ...)` / `nice_equip_cn: done -> <路径>`
      // ⚠️ 标签带区服后缀：日服与简中服各下一份，"从者数据"那一步原来会被点亮两次（看着像重复下载）
      const dl = msg.match(/^(nice_servant|nice_equip|nice_event|basic_event|basic_servant|basic_equip)(?:_(jp|cn|na|kr|tw))?:\s*(.+)$/);
      if (dl) {
        const kind = dl[1];
        const tail = dl[2] || "";
        const key = kind.startsWith("basic_event")
          ? "event"
          : tail === "cn"
            ? "cn_data"
            : kind === "nice_servant"
              ? "servant_download"
              : kind === "nice_equip"
                ? "equip_download"
                : "event";
        const rest = dl[3].trim();
        if (rest.startsWith("done")) {
          // 简中服那一步后面还有"写特性"，下完不能就算完成
          if (tail === "cn") {
            this.setUpdateItem(key, "running", "已下载，正在写入...");
            return;
          }
          this.markItemDone(key, "下载完成");
          return;
        }
        const pm = rest.match(/^(\d+)%\s*(?:\(([^)]*)\))?/);
        if (pm) {
          const pct = Number(pm[1]);
          const extra = pm[2] ? "（" + pm[2] + "）" : "";
          this.setUpdateItem(key, "running", "下载中 " + pct + "%" + extra, pct);
          return;
        }
        this.setUpdateItem(key, "running", rest);
      }
    },
    isAndroidPlatform() {
      return !!(this.info && this.info.platform === "android");
    },
    openUpdateModal() {
      this.updateTitle = "更新数据";
      this.updateModalVisible = true;
      if (!this.updateRunning && !this.updateItems.length) {
        this.updateItems = this.initUpdateItems();
      }
    },
    /** 点左上角「FGO牵绊推荐器」进入：版本与更新信息（含"检查软件更新"） */
    openVersionModal() {
      this.updateTitle = "版本与更新信息";
      this.updateModalVisible = true;
      this.appUpdateError = "";
    },
    /** 检查软件更新：只查最新版本号（多源依次试），不下载不安装 */
    async checkAppUpdate() {
      this.appUpdateChecking = true;
      this.appUpdateError = "";
      try {
        this.appUpdate = await window.fgo.checkAppUpdate();
      } catch (e) {
        this.appUpdateError = e.message || String(e);
      } finally {
        this.appUpdateChecking = false;
      }
    },
    /** 打开「更新日志」弹窗：从 GitHub Releases 获取最近版本的更新说明 */
    async openChangelog() {
      this.changelogVisible = true;
      await this.loadChangelog();
    },
    closeChangelog() {
      this.changelogVisible = false;
    },
    async loadChangelog(loader) {
      if (this.changelogLoading) return;
      const get = typeof loader === "function" ? loader : (window.fgo && window.fgo.getChangelog);
      if (typeof get !== "function") {
        this.changelogError = "当前版本不支持更新日志";
        return;
      }
      this.changelogLoading = true;
      this.changelogError = "";
      try {
        const res = await get();
        if (res && res.ok && Array.isArray(res.releases)) {
          this.changelogReleases = res.releases;
          if (!res.releases.length) this.changelogError = "暂时没有可显示的更新日志";
        } else {
          this.changelogReleases = [];
          this.changelogError = (res && res.message) || "获取更新日志失败";
        }
      } catch (e) {
        this.changelogReleases = [];
        this.changelogError = (e && e.message) || String(e);
      } finally {
        this.changelogLoading = false;
      }
    },
    /** GitHub 的发布时间（UTC）只显示日期 */
    changelogDate(iso) {
      return String(iso || "").slice(0, 10);
    },
    /**
     * 把更新日志里的简单 Markdown 渲染成安全的 HTML（只保留标题 / 列表 / 加粗）：
     * 所有文字都先经 manualInlineHtml 转义。
     */
    changelogNotesHtml(notes) {
      const out = [];
      let inFence = false;
      for (const raw of String(notes || "").replace(/\r\n?/g, "\n").split("\n")) {
        const line = raw.replace(/\s+$/, "");
        const t = line.trim();
        if (/^```/.test(t)) { inFence = !inFence; continue; }
        if (!t) continue;
        if (inFence) { out.push(`<p class="changelog-code">${manualInlineHtml(line)}</p>`); continue; }
        const h = t.match(/^#{1,4}\s+(.+)$/);
        if (h) { out.push(`<h4>${manualInlineHtml(h[1])}</h4>`); continue; }
        const li = t.match(/^(?:[-*]|\d+[.)])\s+(.+)$/);
        if (li) { out.push(`<div class="changelog-li">${manualInlineHtml(li[1])}</div>`); continue; }
        out.push(`<p>${manualInlineHtml(t)}</p>`);
      }
      return out.join("");
    },
    /**
     * 启动时自动检查软件更新：有新版就弹提醒；与「版本与更新信息」里的手动检查结果分开，互不干扰。
     * 可不传 checker（生产用 window.fgo.checkAppUpdate）；测试可注入假的检查函数。
     */
    async autoCheckAppUpdate(checker) {
      const check = typeof checker === "function" ? checker : (window.fgo && window.fgo.checkAppUpdate);
      if (typeof check !== "function" || this.appUpdateChecking) return;
      this.appUpdateChecking = true;
      try {
        const res = await check();
        if (res && res.ok && res.hasUpdate) {
          const latest = String(res.latest || "");
          if (!this.updateReminderActive(latest)) {
            this.updateNoticeInfo = res;
            this.updateNoticeVisible = true;
          }
        }
      } catch (_) {
        // 自动检查失败不弹窗，也不写入错误；版本面板里的手动检查仍会显示失败原因
      } finally {
        this.appUpdateChecking = false;
      }
    },
    /** 「过段时间提醒我」是否仍在生效：同一版本、且未到 3 天 */
    updateReminderActive(latest) {
      try {
        const raw = localStorage.getItem("fgoBondApp.updateReminder"); // platform-ok 纯 UI 偏好；Electron 与安卓 WebView 都支持
        if (!raw) return false;
        const rec = JSON.parse(raw);
        if (!rec) return false;
        if (latest && rec.version && String(rec.version) !== String(latest)) return false;
        return Number(rec.until) > Date.now();
      } catch (_) {
        return false;
      }
    },
    /** 关闭本次更新提醒；下次打开程序仍会重新检查并提醒 */
    closeUpdateNotice() {
      this.updateNoticeVisible = false;
    },
    /** 「跳转更新链接」：打开 B 站动态页并关闭提醒 */
    async openUpdateNoticeLink() {
      const url = (this.updateNoticeInfo && this.updateNoticeInfo.bilibiliUrl) || "https://space.bilibili.com/431124482/dynamic";
      this.updateNoticeVisible = false;
      await this.openExternalLink(url);
    },
    /** 「过段时间提醒我」：同一个最新版本 3 天内不再自动弹窗 */
    snoozeUpdateReminder() {
      const latest = this.updateNoticeInfo && this.updateNoticeInfo.latest ? String(this.updateNoticeInfo.latest) : "";
      try {
        localStorage.setItem("fgoBondApp.updateReminder", JSON.stringify({ version: latest, until: Date.now() + 3 * 24 * 60 * 60 * 1000 })); // platform-ok 纯 UI 偏好
      } catch (_) {
        // 存储不可用时只关闭本次提醒
      }
      this.updateNoticeVisible = false;
    },
    /** 用系统浏览器打开链接（白名单在宿主侧校验） */
    async openExternalLink(url) {
      try {
        await window.fgo.openExternal(url);
      } catch (e) {
        this.appUpdateError = e.message || String(e);
      }
    },
    closeUpdateModal() {
      if (!this.updateRunning) this.updateModalVisible = false;
    },
    /**
     * 只检查远程是否有新数据（HEAD 比对，秒回、不下载）。
     * 与「更新数据」拆成两个按钮：检查用来看值不值得更新，更新是无条件重建。
     */
    async runCheck(progressItemKey = "check") {
      this.updateTitle = "更新数据";
      this.updateModalVisible = true;
      this.updateRunning = true;
      this.updateResult = null;
      this.updateError = "";
      if (!this.updateItems.length) this.updateItems = this.initUpdateItems();
      this.setUpdateItem(progressItemKey, "running", "正在检查远程数据...");
      try {
        const r = await window.fgo.checkDataUpdate();
        this.updateRunning = false;
        this.updateResult = r;
        if (r && r.status === "update_available") {
          const detail = (r.reasons || []).join("、") || "远程有新数据";
          this.setUpdateItem(progressItemKey, "done", detail + "，可以更新");
        } else {
          this.setUpdateItem(progressItemKey, "done", "本地已是最新版本");
        }
      } catch (e) {
        this.updateRunning = false;
        this.updateError = e.message || String(e);
        this.setUpdateItem(progressItemKey, "error");
      }
    },
    /**
     * 更新数据：**无条件下载/重建**（要不要更新请先用「检查刷新」看一眼）。
     * 安卓端下载项目预先构建的数据包，桌面端仍由本地数据管线全量重建。
     */
    async runUpdate() {
      this.updateModalVisible = true;
      this.updateTitle = "更新数据";
      this.updateRunning = true;
      this.updateResult = null;
      this.updateError = "";
      this.updateItems = this.initUpdateItems();
      this.setUpdateItem("check", "running", "正在下载并重建...");
      try {
        const r = await window.fgo.updateData();
        this.updateRunning = false;
        this.updateResult = r;
        if (r && r.status === "no_change") {
          this.setUpdateItem("check", "done", "本地已是最新版本");
          this.setUpdateItem("done", "done", "无需更新");
        } else {
          const active = this.updateItems.find((i) => i.status === "running");
          if (active) this.markItemDone(active.key);
          this.markItemDone("done", "更新完成");
          try {
            await this.reloadAllData();
            this.updateResult = Object.assign({}, r, { uiReloaded: true });
            // 更新时主进程会顺手补齐缺失头像，这里让之前显示不出来的头像重新加载
            this.retryBrokenAvatars();
            // 牵绊礼装卡面同理：新礼装包里没有图，按需补一次
            this.retryMissingCraftFaces();
          } catch (reloadErr) {
            this.updateError = (this.updateError ? this.updateError + "\n" : "") + ("刷新界面数据失败: " + (reloadErr.message || String(reloadErr)));
          }
        }
      } catch (e) {
        this.updateRunning = false;
        this.updateError = e.message || String(e);
        const active = this.updateItems.find((i) => i.status === "running");
        if (active) this.setUpdateItem(active.key, "error");
      }
    },
    /**
     * 重置数据库：清空静态数据（从者/礼装/特性/灵衣）后强制重建一次。
     * 个人数据（账号/Box/排除/预设/自定义礼装）保留；失败会自动回滚。
     */
    async runDatabaseReset() {
      if (this.calculating || this.updateRunning) return;
      this.updateModalVisible = true;
      this.updateTitle = "重置数据库";
      this.updateRunning = true;
      this.updateResult = null;
      this.updateError = "";
      this.updateItems = [
        { key: "reset_clear", label: "清空本地静态数据", status: "running", detail: "正在清空从者/礼装/特性/灵衣表...", percent: null },
        ...this.initUpdateItems(),
      ];
      try {
        this.setUpdateItem("reset_clear", "done", "已清空（个人数据保留）");
        const r = await window.fgo.resetStaticData();
        const active = this.updateItems.find((i) => i.status === "running");
        if (active) this.markItemDone(active.key);
        this.markItemDone("done", "重建完成");
        this.updateResult = r;
        // 静态数据变了，旧结果作废
        this.results = [];
        this.compareSelectedRanks = [];
        this.simpleExcludedServants = [];
        this.expandedResult = null;
        try {
          await this.reloadAllData();
        } catch (reloadErr) {
          this.updateError = "刷新界面数据失败: " + (reloadErr.message || String(reloadErr));
        }
      } catch (e) {
        this.updateError = e.message || String(e);
        const active = this.updateItems.find((i) => i.status === "running");
        if (active) this.setUpdateItem(active.key, "error");
      } finally {
        this.updateRunning = false;
      }
    },
    async exportJson(result) {
      // 导出"这一行当前显示"的阵容（若在同分下拉里选过某一支，就导出那一支）
      // ⇒ Cost 也得跟着是这一支的，否则导出 JSON 里的 costUsed 与 team 自相矛盾
      const payload = { ...result, team: this.displayedResultTeam(result), costUsed: this.resultCostUsed(result) };
      const text = JSON.stringify(payload, null, 2);
      const name = `FGO方案#${result.rank}.json`;
      // ⚠️ 安卓 WebView 不处理 <a download>（原来点「导出JSON」没反应就是这个原因），
      // 所以两条平台都走 saveTextFile：桌面弹保存框，安卓写进「文档」目录。
      if (window.fgo && typeof window.fgo.saveTextFile === "function") {
        try {
          const r = await window.fgo.saveTextFile({ name, text });
          if (r && r.ok && r.copied) {
            alert("文件没能写进手机存储，已把内容复制到剪贴板：粘贴到任意文本里保存即可");
            return;
          }
          if (r && r.ok) {
            alert(`已导出：${r.path}`);
            return;
          }
          if (r && r.canceled) return;
          alert("导出失败：" + ((r && r.error) || "未知原因"));
          return;
        } catch (e) {
          alert("导出失败：" + (e && e.message ? e.message : String(e)));
          return;
        }
      }
      // 老宿主（没有 saveTextFile）退回浏览器下载
      const blob = new Blob([text], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = name;
      a.click();
      URL.revokeObjectURL(a.href);
    },
    async copyVerificationCode() {
      let tokens = (this.activeVerificationTokens || []).filter(Boolean);
      // 兼容旧引擎：如果当前模式没有验证串，就退回另一种模式。
      if (!tokens.length) {
        const fallback = this.verificationMode === "full" ? this.verificationTokens : this.verificationTokensFull;
        if ((fallback || []).length) {
          this.verificationMode = this.verificationMode === "full" ? "repro" : "full";
          tokens = fallback.filter(Boolean);
        }
      }
      if (!tokens.length) return;
      try {
        // 每段一行，便于逐行复制与核对。
        await window.fgo.copyText(tokens.join("\n"));
        this.verificationCopied = true;
        setTimeout(() => { this.verificationCopied = false; }, 2500);
      } catch (e) {
        alert("复制失败：" + (e && e.message ? e.message : String(e)));
      }
    },
    openVerificationModeMenu(e) {
      if (e) e.preventDefault();
      return this.openContextMenuAt(e, { target: "verification-mode", result: null, member: null });
    },
    setVerificationMode(mode) {
      this.verificationMode = mode === "full" ? "full" : "repro";
      this.verificationCopied = false;
      this.closeContextMenu();
    },
    openFeedbackModeMenu(e) {
      if (e) e.preventDefault();
      return this.openContextMenuAt(e, { target: "feedback-mode", result: null, member: null });
    },
    setFeedbackMode(mode) {
      this.resultSettings.feedbackMode = mode === "full" ? "full" : "brief";
      this.persistResultSettings();
      this.closeContextMenu();
    },
    participatingBox() {
      const excluded = new Set([
        ...(this.excludedServants || []),
        ...(this.simpleExcludedServants || []),
      ].map(Number));
      return this.ownedServants
        .filter((s) => !excluded.has(Number(s.id)))
        .map((s) => {
          const b = this.box[s.id] || {};
          return {
            id: s.id,
            name: s.name,
            class: s.class,
            cost: s.cost,
            rarity: s.rarity,
            stage: b.stage || "fourth",
            maxBond: !!b.maxBond,
            switch1: !!b.switch1,
            switch2: !!b.switch2,
            personalBonus: Number(b.personalBonus || 0),
            auraBonus: Number(b.auraBonus || 0),
          };
        });
    },
    feedbackCraftPool() {
      const excluded = new Set((this.excludedCrafts || []).map(Number));
      if (this.serverRegion === "cn") {
        (this.cnUnavailableCraftIds || []).forEach((id) => excluded.add(Number(id)));
      }
      (this.nonParticipatingCraftIds || []).forEach((id) => excluded.add(Number(id)));
      this.genericBondCrafts.forEach((c) => {
        if (!this.isCraftParticipating(c)) excluded.add(Number(c.id));
      });
      return this.meaningfulBondCrafts
        .filter((c) => !excluded.has(Number(c.id)))
        .filter((c) => c && c.craftType === "bond")
        .filter((c) => Number(c.supportBonus || 0) <= 0)
        .sort((a, b) => {
          const ua = a.bonusType === "universal" ? 0 : 1;
          const ub = b.bonusType === "universal" ? 0 : 1;
          return ua - ub || Number(b.bonusValue || 0) - Number(a.bonusValue || 0) || Number(a.id) - Number(b.id);
        })
        .map((c) => ({
          id: c.id,
          name: c.name,
          rarity: c.rarity,
          cost: c.cost,
          bonusType: c.bonusType,
          bonusValue: Number(c.bonusValue || 0),
          flatBonus: Number(c.flatBonus || 0),
          repeatable: !!c.repeatable,
          isCustom: !!c.isCustom,
          trigger: c.bonusType === "trait" ? this.traitGroupsText(c) : "",
        }));
    },
    /**
     * 把系统原生下拉框（<select>）换成**界面内浮层列表**。
     *
     * 为什么：Electron 有个一直没修的已知问题 —— 点原生 <select> 时那个弹窗**有时根本不出现**
     * （electron/electron#44186，Electron 30 起就有人反复报；绕法是"关硬件加速"或"进出全屏"）。
     * 用户实测：Box 管理里的「职阶 / 满绊筛选 / 活动」点了没反应，其他按钮正常，最小化再打开才出来。
     * 我们自己画浮层就绕开了这个 bug（不依赖系统弹窗）。
     *
     * 做法：**捕获阶段**拦掉 mousedown 并 preventDefault（系统弹窗就不会出来）→ 用原生 <option>
     * 自己渲染一个列表 → 选中后写回 select.value 并派发 change，Vue 的 v-model 照常工作。
     * 安卓端不启用（那边是系统原生选择器，行为本来就不同，不去动它）。
     */
    installSelectShim() {
      if (this.isAndroidPlatform()) return;
      if (this._selectShimInstalled) return;
      this._selectShimInstalled = true;

      const popup = document.createElement("div");
      popup.className = "select-shim";
      popup.style.display = "none";
      document.body.appendChild(popup);

      /** 当前浮层是给哪个 <select> 打开的（用来实现"再点一下同一个框就收起来"） */
      let currentSelect = null;

      const close = () => {
        popup.style.display = "none";
        popup.innerHTML = "";
        currentSelect = null;
      };

      const open = (select) => {
        currentSelect = select;
        popup.innerHTML = "";
        let activeItem = null;
        for (const opt of Array.from(select.options)) {
          const item = document.createElement("div");
          item.className = "select-shim-item";
          if (opt.disabled) item.classList.add("disabled");
          if (opt.value === select.value) {
            item.classList.add("active");
            activeItem = item;
          }
          item.textContent = opt.textContent;
          item.addEventListener("mousedown", (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (opt.disabled) return;
            select.value = opt.value;
            // 走原生 change 事件：v-model / @change 都照旧生效
            select.dispatchEvent(new Event("change", { bubbles: true }));
            close();
          });
          popup.appendChild(item);
        }
        const rect = select.getBoundingClientRect();
        popup.style.display = "block";
        popup.style.minWidth = Math.max(120, Math.round(rect.width)) + "px";
        popup.style.left = Math.max(4, Math.round(rect.left)) + "px";
        popup.style.top = Math.round(rect.bottom + 2) + "px";
        // 下面放不下就往上弹
        const height = popup.offsetHeight;
        if (rect.bottom + 2 + height > window.innerHeight - 4) {
          popup.style.top = Math.max(4, Math.round(rect.top - 2 - height)) + "px";
        }
        if (activeItem && activeItem.scrollIntoView) activeItem.scrollIntoView({ block: "nearest" });
      };

      document.addEventListener(
        "mousedown",
        (ev) => {
          const target = ev.target;
          if (popup.contains(target)) return;
          const select = target && target.closest ? target.closest("select") : null;
          if (!select) {
            close();
            return;
          }
          if (select.disabled) return;
          ev.preventDefault(); // 关键：不让系统弹窗出来
          ev.stopPropagation();
          // 再点同一个下拉框 = 收起来（用户要求：不必非得点别处才关）
          if (currentSelect === select && popup.style.display !== "none") {
            close();
            return;
          }
          open(select);
        },
        true
      );

      // 点别处 / 窗口失焦 / Esc 都收起来
      document.addEventListener(
        "click",
        (ev) => {
          const target = ev.target;
          if (popup.contains(target)) {
            ev.stopPropagation();
            return;
          }
          if (target && target.closest && target.closest("select")) return;
          close();
        },
        true
      );
      window.addEventListener("blur", close);
      document.addEventListener("keydown", (ev) => {
        if (ev.key === "Escape") close();
      });
    },
  },
  template: `
  <div class="board-app" :class="{ 'super-mode': superOn }" @click="closeContextMenu">
    <!-- 顶部工具栏 -->
    <div class="topbar">
      <div class="topbar-brand">
        <h1 class="brand-link" title="版本与更新信息（检查软件更新）" @click.stop="openVersionModal">FGO牵绊推荐器</h1>
        <div class="account-switch" @click.stop>
          <span class="server-label">账号</span>
          <select
            class="account-select"
            :value="activeAccountId"
            :disabled="accountBusy || calculating"
            @change="switchAccount($event.target.value)"
          >
            <option v-for="a in accounts" :key="a.id" :value="a.id">{{ a.name }}（{{ a.servantCount }}）</option>
          </select>
          <button class="secondary" @click="openAccountManager">＋ 新建 / 管理</button>
        </div>
        <!-- PC 端：设置拆成左上下拉（安卓没有系统菜单，见右侧「设置」按钮） -->
        <div v-if="!isAndroidPlatform()" class="settings-menu" @click.stop>
          <button class="secondary" @click.stop="settingsMenuOpen = !settingsMenuOpen">设置 ▾</button>
          <div v-if="settingsMenuOpen" class="settings-menu-list">
            <button @click="openSettings('calc')">计算设置</button>
            <button @click="openSettings('display')">结果显示设置</button>
            <button @click="openSettings('avatar')">从者头像</button>
            <button @click="openSettings('data')">数据备份与迁移</button>
            <button @click="openSettings('advanced')">高级</button>
            <button v-if="diagLogAvailable()" @click="openSettings('diag')">诊断日志</button>
          </div>
        </div>
      </div>
      <div>
        <button class="secondary" @click.stop="boxModalVisible = true">Box管理</button>
        <button class="secondary" @click.stop="exclusionModalVisible = true">排除管理</button>
        <button class="secondary" @click.stop="openCustomManager">自定义礼装</button>
        <button class="secondary" @click.stop="openUpdateModal">更新数据</button>
        <!-- 设置必须能从界面进：安卓没有系统菜单，只能靠这个按钮（PC 端已挪到左上角「设置 ▾」） -->
        <button v-if="isAndroidPlatform()" class="secondary" @click.stop="openSettings()">设置</button>
        <!-- 使用说明：0.3.8 起两条平台都在工具栏给一级入口（桌面原来只有菜单 F1，新人找不到） -->
        <button class="secondary" @click.stop="openManual">使用说明</button>
      </div>
    </div>

    <!-- 模式切换 -->
    <div class="mode-switch">
      <button :class="{ active: mode === 'normal' }" @click="switchMode('normal')">普通战斗</button>
      <button :class="{ active: mode === 'crown' }" @click="switchMode('crown')">戴冠战模式</button>
      <button :class="{ active: mode === 'pillar' }" @click="switchMode('pillar')">终章柱子战</button>
    </div>

    <!-- 服务器选择（终章柱子战资源固定，不分服务器） -->
    <div v-if="mode !== 'pillar'" class="server-switch">
      <span class="server-label">服务器</span>
      <button :class="{ active: serverRegion === 'jp' }" @click="setServerRegion('jp')">日服</button>
      <button :class="{ active: serverRegion === 'cn' }" @click="setServerRegion('cn')">简中服</button>
    </div>

    <!-- 戴冠战职阶筛选（一级界面） -->
    <div v-if="mode === 'crown'" class="crown-filter panel">
      <div class="team-config-title">戴冠战职阶筛选</div>
      <div class="crown-filter-buttons">
        <button
          v-for="opt in crownClassFilters()"
          :key="opt.value"
          :class="{ active: crownClass === opt.value }"
          @click="crownClass = opt.value; results = []; currentPage = 1"
        >{{ opt.label }}</button>
      </div>
      <div class="text-muted" style="margin-top:6px">选定职阶后，只有该职阶从者参与计算；冠位从者位通过右键菜单设置。</div>
      <div class="pillar-row">
        <span class="pillar-label">冠位名单</span>
        <button class="secondary" @click="openCrownRoster('crown')">管理冠位名单</button>
        <span class="text-muted">名单里的人放进位置时自动勾冠位，并保送进候选池</span>
      </div>
      <div v-if="crownMissingFromBox.length" class="pillar-warn">
        ⚠️ 冠位名单里有 {{ crownMissingFromBox.length }} 位不在当前 Box：{{ crownMissingFromBox.map((x) => x.name).join("、") }}
      </div>
    </div>

    <!-- 终章柱子战：玛修主线加成自动判 + 冠位名单（不限职阶、不设预算档） -->
    <div v-if="mode === 'pillar'" class="crown-filter panel pillar-panel">
      <div class="team-config-title">终章柱子战</div>
      <div class="pillar-list">
        <div class="pillar-item">
          <span class="pillar-label">可用资源</span>
          <span class="pillar-value">从者到所罗门 · 礼装到迦勒底之人</span>
        </div>
        <div class="pillar-item">
          <span class="pillar-label">玛修主线加成</span>
          <span class="pillar-value">队里有玛修时全队自动 +20%</span>
        </div>
        <div class="pillar-item">
          <span class="pillar-label">冠位名单</span>
          <span class="pillar-value">
            <button class="secondary" @click="openCrownRoster('pillar')">管理冠位名单</button>
          </span>
        </div>
      </div>
      <div v-if="crownMissingFromBox.length" class="pillar-warn">
        ⚠️ 冠位名单里有 {{ crownMissingFromBox.length }} 位不在当前 Box：{{ crownMissingFromBox.map((x) => x.name).join("、") }}
      </div>
    </div>

    <div v-if="error" class="panel error">{{ error }}</div>
    <div v-if="loading" class="empty">加载中...</div>
    <template v-else>
      <!-- 6 槽位主区域 -->
      <div class="board-area">
        <div v-for="(slot, i) in slots" :key="i" class="slot-col" :class="{ 'slot-support': slot.isSupport, 'slot-crown': crownModeOn && slot.isCrown }">
          <div
            class="cell cell-servant"
            :class="{ empty: !slot.servantId, support: slot.isSupport, 'with-class-badge': resultSettings.showServantClass && !!servantClassIcon(slot.servantId), 'drag-over': dragOverSlot === i && dragState.type === 'servant' }"
            :draggable="!!slot.servantId"
            @click="openOverlay(i, 'servant')"
            @contextmenu="openContextMenu($event, i, 'servant')"
            @dragstart="onServantDragStart($event, i)"
            @dragend="clearDragState"
            @dragover.prevent="onSlotDragOver($event, i)"
            @drop.prevent="onSlotDrop($event, i)"
          >
            <template v-if="slot.servantId">
              <img
                v-if="resultSettings.showServantClass && servantClassIcon(slot.servantId)"
                :src="servantClassIcon(slot.servantId)"
                class="class-badge cell-class-badge"
                alt=""
                :title="'职阶：' + (slotServant(slot).class || '')"
              />
              <img
                v-if="!avatarMissingSet.has(String(slot.servantId))"
                :src="avatarPath(slot.servantId)"
                class="cell-avatar"
                alt=""
                @error="markAvatarBroken(slot.servantId)"
                @mouseenter="showHover($event, slotServant(slot))"
                @mousemove="moveHover($event)"
                @mouseleave="hideHover"
              />
              <div v-else class="cell-avatar fallback" @mouseenter="showHover($event, slotServant(slot))" @mousemove="moveHover($event)" @mouseleave="hideHover">{{ slotServant(slot).name.charAt(0) }}</div>
              <div v-if="slot.isSupport" class="support-tag">助战</div>
              <div v-else class="fixed-mark">🔒</div>
            </template>
            <template v-else>
              <span class="placeholder">{{ slot.isSupport ? '助战从者' : '从者' }}</span>
            </template>
            <div v-if="crownModeOn && slot.isCrown" class="crown-star" title="冠位从者位（允许两个加成礼装）">✴</div>
          </div>

          <div class="craft-stack" :class="{ 'crown-mode': crownModeOn, 'has-second': crownModeOn && slot.isCrown }">
            <div
              v-for="cs in slotCraftItems(slot)"
              :key="cs.index"
              class="cell cell-craft"
              :class="{ empty: cs.craftId === null || cs.craftId === undefined, second: cs.index === 1, 'no-img': cs.craftId !== null && cs.craftId !== undefined && !hasCraftImage(cs.craft), 'drag-over': dragOverSlot === i && dragOverCraft === cs.index }"
              :draggable="cs.craftId !== null && cs.craftId !== undefined && Number(cs.craftId) !== 0"
              @click="openOverlay(i, 'craft', cs.index)"
              @contextmenu="openContextMenu($event, i, 'craft', cs.index)"
              @dragstart="onCraftDragStart($event, i, cs.index)"
              @dragend="clearDragState"
              @dragover.prevent="onCraftDragOver($event, i, cs.index)"
              @drop.prevent="onCraftDrop($event, i, cs.index)"
            >
              <template v-if="cs.craftId !== null && cs.craftId !== undefined">
                <img v-if="hasCraftImage(cs.craft)" :src="craftImagePath(cs.craft)" class="cell-craft-img" alt="" @error="markCraftFaceBroken(cs.craftId)" />
                <div class="cell-name small">{{ cs.craft.name }}</div>
                <div class="cell-meta">{{ cs.craft.rarity }}★ / {{ cs.index === 1 ? 'Cost 0' : 'Cost ' + cs.craft.cost }}</div>
                <div class="cell-effect">{{ craftEffect(cs.craft) }}</div>
              </template>
              <template v-else>
                <span class="placeholder">{{ slot.isSupport ? '助战礼装' : (cs.index === 1 ? '第二礼装位' : '礼装') }}</span>
              </template>
            </div>
          </div>
        </div>
      </div>

      <!-- 自由位过多提醒：这一行**高度固定预留**（出现/消失都不挤动下面的框），右对齐到第 6 宫格下方。
           条件 = 自由位 ≥4 且未开超级模式；说明走原生 title 悬停（与「本次搜索」那行的 ⓘ 同一做法）。 -->
      <div class="board-warn-row">
        <div v-if="freeCount >= 4 && !superOn" class="board-warn">
          ⚠️ 自由位偏多：耗时更久、结果更易波动，建议开超级模式
          <span class="board-warn-info" :title="'自由位越多，需要试着搭配的可能性就越多：耗时明显变长，低档位下也更容易漏掉个别队伍。想更稳妥可以开启「超级模式」——它不设时间上限、范围也更大。'">ⓘ</span>
        </div>
      </div>

      <!-- 底部信息/操作 -->
      <div class="bottom-bar panel">
        <div class="text-muted">
          Cost {{ costUsed }}/{{ costLimit }} | 固定 {{ fixedCount }} | 自由 {{ freeCount }} | 助战 {{ supportCount }}<span v-if="crownModeOn"> | 冠位 {{ crownCount }}</span>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:10px">
          <button class="secondary" @click="resetTeam">清空队伍</button>
          <button class="secondary" @click="randomFillFree">随机填充自由位</button>
          <button class="secondary" @click="saveTeam">保存队伍</button>
          <button class="secondary" @click="presetModalVisible = true; presets = presets">加载预设</button>
          <button class="primary main-action" :disabled="calculating" @click="calculate">🚀 开始计算</button>
          <button class="secondary danger" :disabled="!calculating" @click="cancelCalculation">
            {{ superOn ? '⏹ 停止（保留已算结果）' : '⏹ 终止计算' }}
          </button>
        </div>
        <div v-if="calculating && superOn" class="super-progress">
          🚀 超级模式 ×{{ superLevel }}：已评
          {{ superProgress ? formatCount(superProgress.processed) : 0 }} 支 ｜ 已用
          {{ superProgress ? Math.round(superProgress.elapsed) : 0 }} 秒
          <template v-if="superStopping">｜ 正在收尾，已算出的结果会保留…</template>
        </div>
        <progress-bar :visible="calculating" :message="progress"></progress-bar>
      </div>

      <!-- 队伍配置（一级页面） -->
      <div class="team-config panel">
        <div class="team-config-head">
          <div class="team-config-title">队伍配置</div>
          <div class="super-toggle" :class="{ on: superOn }" @click.stop>
            <label
              class="super-switch"
              :title="'超级模式：不设时间上限，按最大范围搜索。开启后「计算档位 / 结果完整度 / 邻域」由它接管（固定走最大覆盖），其余设置照旧可用。'"
            >
              <input
                type="checkbox"
                :checked="superOn"
                :disabled="calculating"
                @change="toggleSuperMode($event.target.checked)"
              />
              <span>🚀 超级模式</span>
            </label>
            <select v-if="superOn" v-model.number="superLevel" :disabled="calculating" title="覆盖倍数：越大越全，也越慢">
              <option :value="2.5">×2.5</option>
              <option :value="5">×5</option>
              <!-- 手机上不提供 ×10：它对内存的放大是 5~8 倍（实测 RSS 4.9GB），而 WebView 的堆上限抬不了 -->
              <option v-if="!isAndroidPlatform()" :value="10">×10</option>
            </select>
            <span v-if="superOn" class="super-hint">不设时限</span>
          </div>
        </div>
        <div v-if="superOn" class="super-note team-config-note">
          🚀 超级模式已开启：下面的「邻域优化 / 计算质量」由它接管（固定按最大范围搜索、不设时间上限）。
          关掉右上角的超级模式即可恢复手动设置。
        </div>
        <div class="team-config-group">
          <div class="team-config-group-title">基础</div>
          <div class="team-config-grid">
            <div class="field">
              <label>Cost上限</label>
              <input type="number" min="50" max="200" v-model.number="costLimit" />
            </div>
            <div class="field">
              <label>策略</label>
              <select v-model="strategy">
                <option value="total_max">总牵绊最大化</option>
                <option value="target_max">指定从者最大化</option>
                <option value="balanced">均衡模式</option>
              </select>
            </div>
            <div v-if="strategy === 'target_max'" class="field target-field">
              <label>指定从者</label>
              <input v-model="targetServantKeyword" placeholder="搜索从者名称" />
              <div class="target-list">
                <button
                  v-for="s in targetServantCandidates"
                  :key="s.id"
                  :class="{ active: targetServantId === s.id }"
                  @click="targetServantId = s.id"
                >
                  {{ s.name }}
                  <span class="text-muted">{{ s.class }} / {{ s.rarity }}★ / {{ s.collectionNo }}</span>
                </button>
                <div v-if="!targetServantCandidates.length" class="empty">没有匹配从者</div>
              </div>
              <div v-if="targetServantId && servantMap[targetServantId]" class="text-muted" style="margin-top:6px">
                当前指定：{{ servantMap[targetServantId].name }}
              </div>
            </div>
          </div>
        </div>
        <div class="team-config-group">
          <div class="team-config-group-title">搜索强度</div>
          <div class="team-config-grid">
            <div class="field">
              <label title="关闭最快；标准默认；深入会额外试「同时换 3 人」，能找到更远的解但更慢。">邻域优化（换人再算）</label>
              <select v-model="neighborhood" :disabled="calculating || superOn">
                <option value="off">关闭（最快）</option>
                <option value="standard">标准（默认）</option>
                <option value="deep">深入（最多同时换 3 人，最慢）</option>
              </select>
              <div class="text-muted">算完后把靠前的队伍互相换人再算一遍。</div>
            </div>
            <div class="field">
              <label title="档位只决定搜索量和等待上限；实际耗时主要看「结果最多计算数量」。">计算质量 / 等待时间</label>
              <select v-model="qualityMode" :disabled="calculating || superOn">
                <option value="fast">快速（约 35 秒上限）</option>
                <option value="standard">标准（约 60 秒上限）</option>
                <option value="balanced">平衡（默认，约 90 秒上限）</option>
                <option value="high">高质量（约 135 秒上限）</option>
                <option value="extreme">极限精算（约 300 秒上限，同高质量）</option>
              </select>
              <div class="text-muted">算完就返回，不会等满。</div>
            </div>
            <div class="field">
              <label title="20~50 条几秒出结果；200 条约半分钟；500/1000 可能被时间上限截断。">结果最多计算数量</label>
              <select v-model.number="resultSettings.resultTopN" @change="persistResultSettings">
                <option :value="20">20 条（最快）</option>
                <option :value="50">50 条（快）</option>
                <option :value="100">100 条</option>
                <option :value="200">200 条（默认）</option>
                <option :value="500">500 条（慢）</option>
                <option :value="1000">1000 条（最慢）</option>
              </select>
              <div class="text-muted">条数越多越慢（最多差十几倍）。</div>
            </div>
            <div class="field">
              <label>活动从者优先</label>
              <label
                class="team-config-check"
                title="活动加成 +50% 及以上的从者始终优先纳入；勾上这里，+20% 这类不足 +50% 的档位也会一并优先纳入。活动从者多的 Box 建议勾上。"
              >
                <input
                  type="checkbox"
                  v-model="resultSettings.eventPriority"
                  :disabled="calculating"
                  @change="persistResultSettings"
                />
                <span>不足 +50% 的档位也优先纳入</span>
              </label>
            </div>
          </div>
        </div>
        <div class="team-config-group">
          <div class="team-config-group-title">牵绊与排序</div>
          <div class="team-config-grid">
            <div class="field">
              <label title="填 0 时结果只显示倍率；填实际基础值后显示预计牵绊数。">基础牵绊获取数值（默认0）</label>
              <input type="number" min="0" step="1" v-model.number="baseBond" placeholder="0" />
              <div class="text-muted">填 0 只看倍率；填了显示预计牵绊数。</div>
            </div>
            <div v-if="Number(baseBond) > 0" class="field">
              <label title="按倍率：排「加成百分比」最高的队伍；按牵绊点数：按「倍率 × 基础牵绊 + 固定数值加成」排。">结果排序（也是搜索目标）</label>
              <select v-model="sortMode">
                <option value="multiplier">按倍率（默认）</option>
                <option value="points">按牵绊点数</option>
              </select>
              <div class="text-muted">按倍率或按「倍率 × 基础牵绊 + 固定加成」排。</div>
            </div>
          </div>
        </div>
      </div>

      <!-- 结果区：一级页面滚轮下滑查看 -->
      <div class="results-section panel">
        <div class="results-head">
          <h2>推荐结果（共 {{ totalCandidates }} 个，当前显示 {{ filteredResults.length }} 个）</h2>
          <div class="verification-actions">
            <button
              v-if="results.length && (verificationTokens.length || verificationTokensFull.length)"
              class="secondary"
              @click="copyVerificationCode"
              @contextmenu.prevent.stop="openVerificationModeMenu($event)"
              :title="'左键复制验证串；右键切换复现/完整模式。当前：' + (verificationMode === 'full' ? '完整模式（全量静态数据）' : '复现模式（默认，串较短）')"
            >
              📋 复制验证串（{{ verificationMode === 'full' ? '完整' : '复现' }}）<span v-if="activeVerificationTokens.length > 1">（{{ activeVerificationTokens.length }}段）</span>
            </button>
            <span v-if="verificationCopied" class="text-muted verification-copied">已复制</span>
            <button
              v-if="results.length"
              class="secondary"
              @click="copyFeedbackSummary"
              @contextmenu.prevent.stop="openFeedbackModeMenu($event)"
              :title="'左键复制反馈摘要；右键切换简短/完整模式。当前：' + (resultSettings.feedbackMode === 'full' ? '完整模式（含 Box/礼装池）' : '简短模式')"
            >
              📝 复制反馈摘要（{{ resultSettings.feedbackMode === 'full' ? '完整' : '简短' }}）
            </button>
            <button v-if="resultSettings.compareMode && compareSelectedRanks.length >= 2" class="secondary" @click="openCompare">📊 对比已选（{{ compareSelectedRanks.length }}）</button>
            <button v-if="compareSelectedRanks.length" class="secondary" @click="compareSelectedRanks = []">清空选择</button>
          </div>
          <div v-if="simpleExcludedServants.length" class="simple-exclusions">
            <button class="secondary" :disabled="calculating" @click="calculate">🔁 重新计算</button>
            <span class="text-muted">简易排除：</span>
            <span
              v-for="sid in simpleExcludedServants"
              :key="sid"
              class="simple-exclusion-chip"
              :title="(servantMap[sid] ? servantMap[sid].name : sid) + '（点击取消排除）'"
              @click="toggleSimpleExclude(sid)"
            >
              <img v-if="!avatarMissingSet.has(String(sid))" :src="avatarPath(sid)" class="simple-exclusion-avatar" alt="" @error="markAvatarBroken(sid)" />
              <span v-else class="simple-exclusion-avatar fallback">{{ (servantMap[sid] ? servantMap[sid].name : '?').charAt(0) }}</span>
            </span>
          </div>
        </div>
        <div v-if="loadedResultInfo" class="search-stats" :class="{ warn: loadedResultInfo.stale }">
          📂 {{ loadedResultInfo.presetName }}<template v-if="loadedResultInfo.savedAt"> · {{ loadedResultInfo.savedAt }}</template>
          <span v-if="loadedResultInfo.stale"> · 数据已更新，建议重算</span>
        </div>
        <div v-if="lastSearchStats && lastSearchStats.superLevel" class="search-stats">
          🚀 超级模式 ×{{ lastSearchStats.superLevel }}：不设时间上限、按最大范围搜索
          <span class="text-muted">（范围越大越慢；中途点"停止"已算出的结果会保留）</span>
        </div>
        <div v-if="lastSearchStats && lastSearchStats.interrupted" class="search-stats warn">
          ⚠️ 本次计算中途中断（{{ lastSearchStats.interruptedMessage || '引擎内部上限' }}）：下面是**中断前已经算出来**的结果，没有丢
        </div>
        <div v-if="lastSearchStats && lastSearchStats.partial && !lastSearchStats.interrupted" class="search-stats warn">
          ⏹ 你在中途点了停止：下面是**已经算出来并排好序**的部分结果，没有丢
        </div>
        <div v-if="lastSearchStats && lastSearchStats.truncated && !lastSearchStats.partial" class="search-stats warn">
          ⚠️ 本次搜索被时间上限截断（还没算完）：换更高的「计算质量」档位可能找到更好的队伍
        </div>
        <div v-if="resultSettings.showSearchStats && lastSearchStats" class="search-stats text-muted">
          🔍 本次搜索：{{ qualityModeText(lastSearchStats.qualityMode) }}
          · 用时 {{ lastSearchStats.elapsed }}s
          · 候选 {{ lastSearchStats.poolSize || 0 }} 人
          · 已按分数从高到低核对 {{ formatCount(lastSearchStats.processed) }} 支队伍
          <span :title="'排名靠前的队伍都在这批里；被跳过的是分数上限低于当前榜尾、挤不进现有名次的那批（本次池内共 ' + formatCount(lastSearchStats.poolCombos || 0) + ' 支组合）。范围越大越慢，可调「计算质量」或开「超级模式」。'">ⓘ</span>
        </div>
        <div class="search-stats text-muted">
          客户端 v{{ info && info.version ? info.version : '?' }} · 数据更新 {{ info && info.dataUpdatedAt ? info.dataUpdatedAt : '未知' }} · 数据区 {{ info && info.dataRegion ? info.dataRegion : 'JP' }}
        </div>
        <div v-if="!results.length" class="empty">点击“开始计算”后结果会显示在这里</div>
        <div v-else-if="!filteredResults.length" class="empty">当前 Top 结果都包含被简易排除的从者，请点击上方“🔁 重新计算”搜索替代队伍</div>
        <div v-for="r in pagedResults" :key="r.rank" class="result-card">
          <div class="head">
            <strong>方案 #{{ r.rank }} ⭐ {{ r.totalMultiplier.toFixed(3) }}x</strong>
            <span v-if="showsBondPoints(r)" class="text-muted"><template v-if="r.baseBond">基础 {{ formatBondNumber(r.baseBond) }} → </template>预计总牵绊 {{ formatBondNumber(r.totalBondPoints) }}</span>
            <span class="text-muted" :title="sameScoreActive(r) ? '这一支的 Cost（同分替补的从者不同，Cost 会跟着变）' : ''">Cost {{ resultCostUsed(r) }}/{{ costLimit }}</span>
            <label class="compare-toggle" title="勾选后可多选方案用于“复制反馈摘要”或方案对比">
              <input type="checkbox" :checked="compareSelectedRanks.includes(r.rank)" @change="toggleCompareResult(r)" />
              选择
            </label>
            <span style="flex:1"></span>
            <button
              v-if="sameScoreCount(r) >= 1"
              class="secondary same-score-toggle"
              :class="{ open: expandedSameScore === r.rank }"
              :title="'本行另有 ' + sameScoreCount(r) + ' 支「同分可替换」阵容（分数完全相同）；点开可看全部，点其中一支即可让它在本行显示，点「本行原阵容」换回不换人的那一支'"
              @click="expandedSameScore = (expandedSameScore === r.rank ? null : r.rank)"
            >
              {{ expandedSameScore === r.rank ? '▴' : '▾' }} 同分队伍 {{ sameScoreCount(r) }} 支
            </button>
            <button
              v-if="resultResetAvailable(r)"
              class="secondary result-reset"
              :title="'回到本行原阵容、原始礼装（当前：' + (sameScoreChoiceIndex(r) >= 0 ? '同分阵容第 ' + (sameScoreChoiceIndex(r) + 1) + ' 支' : '原阵容') + (hasAnyCraftOverride(r) ? '，礼装已修改' : '') + '）'"
              @click="resetResultView(r)"
            >⟲ 恢复</button>
            <button class="secondary" @click="expandedResult = (expandedResult === r ? null : r)">详情</button>
            <button class="secondary" @click="exportJson(r)">导出JSON</button>
          </div>
          <div v-if="crownGapInfo(r)" class="crown-gap-hint">
            ⚠️ 含冠位从者 {{ crownGapInfo(r).names }}，{{ crownGapInfo(r).count }} 个位置没按冠位算
            （每处还能多放 1 张绊礼装、不占 Cost）
            <button class="secondary" @click="recalcResultWithCrown(r)">按冠位重算</button>
          </div>
          <div v-if="expandedSameScore === r.rank && sameScoreCount(r) >= 1" class="same-score-panel">
            <div class="same-score-hint text-muted">
              另有 {{ sameScoreCount(r) }} 支分数完全相同（{{ Number(r.totalMultiplier).toFixed(3) }}x），点一支让它在本行显示；点「本行原阵容」换回不换人的那一支<template
                v-if="sameScoreHiddenCount(r) > 0">；{{ sameScoreHiddenCount(r) }} 支含已排除从者已隐藏</template>
            </div>
            <div class="same-score-section">
              <div class="same-score-section-label text-muted">本行原阵容 · 不换人</div>
              <div
                class="same-score-item"
                :class="{ active: sameScoreChoiceIndex(r) === -1 }"
                @click="chooseSameScore(r, -1)"
              >
                <span v-if="sameScoreChoiceIndex(r) === -1" class="same-score-badge">显示中</span>
                <span class="same-score-team">
                  <span v-for="grp in headTeamRows(r)" :key="grp.label" class="same-score-rowgroup">
                    <span class="same-score-rowlabel text-muted">{{ grp.label }}</span>
                    <span
                      v-for="m in grp.members"
                      :key="m.position"
                      class="same-score-avatar"
                      :title="m.name + '（' + m.posLabel + '）' + (m.craftName ? '｜主礼装：' + m.craftName : '') + (m.secondCraftName ? '｜第二礼装位：' + m.secondCraftName : '')"
                    >
                      <img
                        v-if="resultSettings.showServantClass && servantClassIcon(m.servantId)"
                        :src="servantClassIcon(m.servantId)"
                        class="class-badge same-score-class-badge"
                        alt=""
                      />
                      <img
                        v-if="!avatarMissingSet.has(String(m.servantId))"
                        :src="avatarPath(m.servantId)"
                        alt=""
                        @error="markAvatarBroken(m.servantId)"
                      />
                      <span v-else class="same-score-avatar-fallback">{{ (m.name || '?').charAt(0) }}</span>
                    </span>
                  </span>
                </span>
                <span v-if="sameScoreChoiceIndex(r) === -1" class="same-score-badge">显示中</span>
              </div>
            </div>
            <div v-for="sec in sameScoreSections(r)" :key="sec.key" class="same-score-section">
              <div class="same-score-section-label text-muted">{{ sec.label }}</div>
              <template v-for="item in sec.items" :key="item.index">
              <div v-if="item.subLabel" class="same-score-sublabel text-muted">{{ item.subLabel }}</div>
              <div
                class="same-score-item"
                :class="{ active: sameScoreChoiceIndex(r) === item.index }"
                @click="chooseSameScore(r, item.index)"
              >
                <span v-if="sameScoreChoiceIndex(r) === item.index" class="same-score-badge">显示中</span>
                <span class="same-score-team">
                  <span v-for="grp in sameScoreRows(r, item.alt)" :key="grp.label" class="same-score-rowgroup">
                    <span class="same-score-rowlabel text-muted">{{ grp.label }}</span>
                    <span
                      v-for="m in grp.members"
                      :key="m.position"
                      class="same-score-avatar"
                      :class="{ changed: m.changed }"
                      :title="m.name + '（' + m.posLabel + '）' + (m.craftName ? '｜主礼装：' + m.craftName : '') + (m.secondCraftName ? '｜第二礼装位：' + m.secondCraftName : '')"
                    >
                      <img
                        v-if="resultSettings.showServantClass && servantClassIcon(m.servantId)"
                        :src="servantClassIcon(m.servantId)"
                        class="class-badge same-score-class-badge"
                        alt=""
                      />
                      <img
                        v-if="!avatarMissingSet.has(String(m.servantId))"
                        :src="avatarPath(m.servantId)"
                        alt=""
                        @error="markAvatarBroken(m.servantId)"
                      />
                      <span v-else class="same-score-avatar-fallback">{{ (m.name || '?').charAt(0) }}</span>
                    </span>
                  </span>
                </span>
                <span v-if="sameScoreChoiceIndex(r) === item.index" class="same-score-badge">显示中</span>
              </div>
              </template>
            </div>
            <div v-if="sameScoreCollapsedCount(r) > 0" class="same-score-more">
              <button class="secondary" @click="toggleSameScoreExpand(r)">
                展开其余 {{ sameScoreCollapsedCount(r) }} 支
              </button>
            </div>
            <div v-else-if="sameScoreExpandable(r)" class="same-score-more">
              <button class="secondary" @click="toggleSameScoreExpand(r)">
                收起（只看最少改动的前 {{ sameScoreCollapseLimit() }} 支）
              </button>
            </div>
          </div>
          <div class="result-board">
            <div v-for="m in visibleResultTeam(r)" :key="m.position" class="result-col">
              <div class="mini-cell mini-servant" :class="{ support: m.isSupport, fixed: m.isFixed, crown: m.isCrown, 'with-class-badge': resultSettings.showServantClass && !!servantClassIcon(m.servantId) }" @contextmenu="openResultContext($event, r, m, 'servant')">
                <img v-if="resultSettings.showServantClass && servantClassIcon(m.servantId)" :src="servantClassIcon(m.servantId)" class="class-badge mini-class-badge" alt="" :title="'职阶：' + (resultMemberClass(m) || '')" />
                <img v-if="!avatarMissingSet.has(String(m.servantId))" :src="avatarPath(m.servantId)" class="mini-avatar" alt="" @error="markAvatarBroken(m.servantId)" />
                <div v-else class="mini-avatar fallback">{{ (m.name || '?').charAt(0) }}</div>
                <div class="mini-stage">{{ stageNumber(m.stage) }}</div>
                <div
                  v-if="resultBondInfo(m, r)"
                  class="bond-badge mini-bond-badge"
                  :class="resultBondInfo(m, r).kind"
                  :title="'牵绊 ' + resultBondInfo(m, r).text + '（阶段：' + resultMemberStage(m) + '）'"
                >{{ resultBondInfo(m, r).text }}</div>
                <div v-if="m.isSupport" class="mini-support">助战</div>
                <div v-if="m.isFixed" class="mini-fixed">🔒</div>
                <div v-if="m.isCrown" class="mini-crown-star" title="冠位从者位">✴</div>
              </div>
              <div v-for="(cm, ci) in visibleResultCraftItems(m)" :key="'craft-' + cm.index" class="mini-craft-wrap">
                <div
                  class="mini-cell mini-craft"
                  :class="{ second: cm.index === 1, 'no-img': !cm.hasImage, 'has-alt': craftAltOpenable(r, m.position, cm.index) }"
                  :title="craftAltOpenable(r, m.position, cm.index) ? '点一下可换成同分的其他礼装（已换过的格子里可以点回原礼装）' : ''"
                  @contextmenu="openResultContext($event, r, m, 'craft', cm.index)"
                  @click.stop="craftAltOpenable(r, m.position, cm.index) && toggleCraftAlt(r, m.position, cm.index)"
                >
                  <img v-if="cm.hasImage" :src="craftImagePathId(cm.craftId)" class="mini-craft-img" alt="" @error="markCraftFaceBroken(cm.craftId)" />
                  <span v-else class="mini-craft-name">{{ cm.craftName || '无礼装' }}</span>
                  <span v-if="craftAltFor(r, m.position, cm.index).length" class="mini-craft-alt-hint">可换 {{ craftAltFor(r, m.position, cm.index).length }}</span>
                </div>
                <div v-if="craftAltOpenHere(r, m.position, cm.index)" class="mini-craft-alt-list">
                  <div
                    v-for="opt in craftAltChoices(r, m.position, cm.index)"
                    :key="'alt-' + opt.id"
                    class="mini-craft-alt-item"
                    :class="{ 'is-original': opt.isOriginal }"
                    :title="((craftById(opt.id) || {}).name || opt.id) + '（cost ' + craftCostById(opt.id) + '）' + (opt.isOriginal ? '：点它撤回这一格的替换' : (opt.inTeam ? '：本行其他成员已经装着这张' : ''))"
                    @click.stop="chooseCraftAlt(r, m.position, cm.index, opt.id)"
                  >
                    <img v-if="hasCraftImageId(opt.id)" :src="craftImagePathId(opt.id)" class="mini-craft-alt-img" alt="" @error="markCraftFaceBroken(opt.id)" />
                    <span v-else class="mini-craft-alt-name">{{ (craftById(opt.id) || {}).name || opt.id }}</span>
                    <span v-if="opt.isOriginal" class="mini-craft-alt-badge">原礼装</span>
                    <span v-else-if="opt.inTeam" class="mini-craft-alt-badge">队内已有</span>
                    <span class="mini-craft-alt-cost">{{ craftCostById(opt.id) }}</span>
                  </div>
                </div>
                <!-- 加成/牵绊文本移到格子外面单独一行；冠位从者有两个礼装格，只在**最后一个格子**下面显示一次
                     （格子是正方形且 overflow:hidden，塞在格内会被裁掉） -->
                <div v-if="!m.isSupport && ci === visibleResultCraftItems(m).length - 1" class="mini-craft-extra">
                  <span class="mini-mult">加成 x{{ m.bonusDetail.totalMultiplier.toFixed(2) }}</span>
                  <span v-if="showsBondPoints(r) && m.bonusDetail" class="mini-points">≈{{ formatBondNumber(m.bonusDetail.bondPoints) }} 绊</span>
                </div>
              </div>
            </div>
          </div>
          <div v-if="expandedResult === r" class="result-detail">
            <div v-if="sameScoreActive(r)" class="same-score-note">
              ℹ️ 本行显示的是「同分可替换」阵容里的第 {{ sameScoreChoiceIndex(r) + 1 }} 支（共 {{ sameScoreCount(r) }} 支，分数完全相同 {{ Number(r.totalMultiplier).toFixed(3) }}x）。
              站位沿用本行，礼装取这一支自己的配置（同一组里礼装相同，只是换了谁拿），<b>Cost 也随人变化</b>；
              若要换回本行原阵容，点右上角「⟲ 恢复」，或回列表点开「同分 {{ sameScoreCount(r) }} 支」再点「本行原阵容 · 不换人」。
              礼装替换按**这一支自己的阵容**整队校验，所以切到同分阵容后照样能换（没有可换项的格子就不显示入口）。
            </div>
            <div class="detail-summary">
              <div class="summary-item"><span class="label">总倍率</span><span class="value">x{{ Number(r.totalMultiplier).toFixed(3) }}</span></div>
              <div v-if="showsBondPoints(r)" class="summary-item"><span class="label">预计总牵绊</span><span class="value">{{ formatBondNumber(r.totalBondPoints) }}</span></div>
              <div class="summary-item"><span class="label">Cost 使用</span><span class="value">{{ resultCostUsed(r) }}/{{ costLimit }}</span></div>
              <div class="summary-item"><span class="label">基础牵绊</span><span class="value">{{ formatBondNumber(r.baseBond || 0) }}</span></div>
              <div v-if="r.maxBondStats && r.maxBondStats.count" class="summary-item"><span class="label">满绊共享加成</span><span class="value">{{ r.maxBondStats.count }} 人 × 25%</span></div>
            </div>
            <div v-if="showsBondPoints(r)" class="filters" style="margin:0 0 10px;align-items:center">
              <span class="text-muted">模拟把数</span>
              <input type="number" min="1" step="1" style="width:84px" v-model.number="bondSimInput" @keyup.enter="applyBondSimulation(r)" aria-label="模拟完成的把数" />
              <span class="text-muted">把</span>
              <button class="secondary" :disabled="bondSimInputNumber() <= 0" @click="applyBondSimulation(r)">一键完成 {{ bondSimInputNumber() }} 把</button>
              <button v-if="bondSimCount(r) > 0" class="secondary" @click="undoBondSimulation(r)">撤销本次模拟</button>
              <span v-if="bondSimCount(r) > 0" class="text-muted">已写回 Box：模拟完成 {{ bondSimCount(r) }} 把（当前显示的阵容）</span>
              <span class="text-muted">会把当前显示队伍里非助战成员的牵绊等级、剩余点数、满绊/开关写回并保存 Box；需先填写当前牵绊等级、上限与剩余点数</span>
            </div>
            <table class="detail-table">
              <thead>
                <tr>
                  <th>位置</th>
                  <th>从者</th>
                  <th>阶段</th>
                  <th>礼装</th>
                  <th>加成明细</th>
                  <th>个人倍率</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="m in visibleResultTeam(r)" :key="m.position" :class="{ 'support-row': m.isSupport }">
                  <td data-label="位置">
                    <div>{{ positionLabel(m.position) }}</div>
                    <div class="detail-meta">
                      <span v-if="m.isSupport" class="detail-tag" style="color:var(--support);border-color:var(--support)">助战</span>
                      <span v-if="m.isCrown" class="detail-tag" style="color:#4fc3f7;border-color:#4fc3f7">冠位</span>
                      <span v-if="m.isFixed" class="detail-tag" style="color:var(--danger);border-color:var(--danger)">固定</span>
                    </div>
                  </td>
                  <td data-label="从者">
                    <div class="detail-craft-name">{{ m.name || (servantMap[m.servantId] ? servantMap[m.servantId].name : '') || m.servantId }}</div>
                    <div class="text-muted">{{ resultMemberClass(m) }}</div>
                  </td>
                  <td data-label="阶段">{{ resultMemberStage(m) }}</td>
                  <td data-label="礼装">
                    <div v-for="cm in resultCraftItems(m)" :key="cm.index" class="detail-craft-detail">
                      <span class="detail-craft-name">{{ cm.craftName || '无礼装' }}</span>
                      <span v-if="cm.index === 1" class="detail-tag">第二礼装</span>
                      <span
                        v-if="craftAltOpenable(r, m.position, cm.index)"
                        class="craft-alt-tag"
                        :class="{ active: craftAltOpenHere(r, m.position, cm.index) }"
                        :title="'同分礼装：换成它本行分数不变（' + craftAltFor(r, m.position, cm.index).length + ' 张）'"
                        @click.stop="toggleCraftAlt(r, m.position, cm.index)"
                      >同分 {{ craftAltFor(r, m.position, cm.index).length }}</span>
                      <div v-if="craftAltOpenHere(r, m.position, cm.index)" class="craft-alt-list">
                        <div
                          v-for="opt in craftAltChoices(r, m.position, cm.index)"
                          :key="opt.id"
                          class="craft-alt-item"
                          :class="{ 'is-original': opt.isOriginal }"
                          @click.stop="chooseCraftAlt(r, m.position, cm.index, opt.id)"
                        >
                          <span>{{ (craftById(opt.id) || {}).name || opt.id }}</span>
                          <span class="craft-alt-badge" v-if="opt.isOriginal">原礼装</span>
                          <span class="craft-alt-badge" v-else-if="opt.inTeam">队内已有</span>
                          <span class="text-muted">cost {{ craftCostById(opt.id) }}</span>
                        </div>
                      </div>
                    </div>
                    <div v-if="!m.isSupport" class="text-muted detail-extra-line">{{ resultCostBreakdown(m) }}</div>
                  </td>
                  <td data-label="加成明细">
                    <div v-if="m.isSupport" class="text-muted">助战不参与个人收益</div>
                    <div v-else-if="m.bonusDetail" class="detail-bonus-chips">
                      <span v-for="bp in resultBonusParts(m)" :key="bp.label" class="chip">{{ bp.label }} {{ bp.value }}</span>
                    </div>
                    <div v-if="resultSettings.showBonusFormula && !m.isSupport && m.bonusDetail" class="formula-line">{{ resultBonusFormula(m) }}</div>
                    <div v-if="!m.isSupport && m.craftBonusDetails && m.craftBonusDetails.length" class="craft-breakdown">
                      <div v-for="(d, di) in m.craftBonusDetails" :key="'bd-' + di" class="craft-breakdown-item">
                        {{ craftBonusDetailText(d) }}
                      </div>
                    </div>
                  </td>
                  <td data-label="个人倍率">
                    <template v-if="!m.isSupport && m.bonusDetail">
                      <div style="font-weight:700;color:var(--ok)">x{{ m.bonusDetail.totalMultiplier.toFixed(3) }}</div>
                      <div v-if="showsBondPoints(r)" class="text-muted">≈{{ formatBondNumber(m.bonusDetail.bondPoints) }} 绊</div>
                      <div v-if="bondRemainText(r, m)" class="text-muted">{{ bondRemainText(r, m) }}</div>
                    </template>
                  </td>
                </tr>
              </tbody>
            </table>
            <div v-if="displayedTraitCoverage(r).length" class="detail-extra">
              <div style="margin-bottom:4px;font-weight:600">命中的特性礼装条件</div>
              <div class="trait-info">
                <span v-for="t in displayedTraitCoverage(r)" :key="t" class="trait-chip">{{ traitLabel(t) }}</span>
              </div>
            </div>
            <div v-if="resultTeamCrafts(r).length" class="detail-extra">
              <div style="margin-bottom:4px;font-weight:600">队伍礼装说明</div>
              <div v-for="c in resultTeamCrafts(r)" :key="c.id" class="detail-craft-detail" style="margin-bottom:4px">
                <span class="detail-craft-name">{{ c.name }}</span>
                <span v-if="c.cost !== undefined" class="text-muted">（Cost {{ c.cost }}）</span>
                <span v-if="c.bonusType === 'trait'" class="text-muted">：{{ traitGroupsText(c) }}</span>
                <div v-if="c.bonusType === 'trait'" class="text-muted">命中：{{ craftHitMembers(r, c.id) }}</div>
                <div class="text-muted">{{ c.detail || '' }}</div>
              </div>
            </div>
          </div>
        </div>
        <div v-if="filteredResults.length > pageSize" class="pagination">
          <button class="secondary" :disabled="currentPage <= 1" @click="goPage(currentPage - 1)">上一页</button>
          <span class="text-muted">第 {{ currentPage }} / {{ totalPages }} 页 · 每页 {{ pageSize }} 条 · 共 {{ filteredResults.length }} 条</span>
          <button class="secondary" :disabled="currentPage >= totalPages" @click="goPage(currentPage + 1)">下一页</button>
        </div>
      </div>
    </template>

    <!-- 选择覆盖层 -->
    <div v-if="overlay.visible" class="overlay-mask" @click.self="closeOverlay">
      <div class="overlay-panel" :class="overlay.target === 'servant' ? 'servant-overlay-panel' : ''">
        <div class="overlay-head">
          <h2>{{ overlay.target === 'servant' ? '选择从者' : '选择礼装' }}</h2>
          <button class="secondary" @click="closeOverlay">✕</button>
        </div>
        <div class="filters">
          <input v-model="overlay.keyword" placeholder="搜索" />
          <class-filter-menu v-if="overlay.target === 'servant'" v-model="overlay.classFilter"></class-filter-menu>
          <select v-if="overlay.target === 'servant'" v-model="overlay.rarityFilter">
            <option value="all">全部星级</option>
            <option v-for="n in [1,2,3,4,5]" :key="n" :value="n">{{ n }}★</option>
          </select>
          <select v-else v-model="overlay.craftType">
            <option value="bond">牵绊礼装</option>
            <option value="other">其他礼装</option>
          </select>
          <template v-if="overlay.target === 'servant'">
            <select v-model="overlay.sortBy" title="排序方式">
              <option value="collectionNo">按序号</option>
              <option value="bond">按牵绊数值</option>
            </select>
            <button class="secondary" @click="overlay.sortOrder = overlay.sortOrder === 'desc' ? 'asc' : 'desc'">{{ overlay.sortOrder === 'desc' ? '↓ 倒序' : '↑ 正序' }}</button>
          </template>
        </div>
        <div class="overlay-grid" :class="overlay.target === 'servant' ? 'servant-grid' : ''">
          <div
            v-for="item in overlayItems"
            :key="item.id"
            class="pick-card"
            :class="overlay.target === 'servant' ? 'servant-pick' : ''"
            @click="overlay.target === 'servant' ? chooseServant(overlay.slotIndex, item.id) : chooseCraft(overlay.slotIndex, item.id, overlay.craftIndex || 0)"
            @contextmenu.prevent="overlay.target === 'servant' ? openOverlayServantContext($event, item) : (overlay.target === 'craft' ? openCraftSettingMenu($event, item) : null)"
            @mouseenter="overlay.target === 'servant' ? showHover($event, item) : null"
            @mousemove="overlay.target === 'servant' ? moveHover($event) : null"
            @mouseleave="hideHover"
          >
            <div v-if="overlay.target === 'craft' && item.craftType === 'bond' && !isCraftParticipating(item)" class="pick-not-participate">不参与自动</div>
            <div v-if="overlay.target === 'servant' && overlay.sortBy === 'bond'" class="bond-badge" :class="servantBondInfo(item) ? servantBondInfo(item).kind : ''">{{ servantBondInfo(item) ? servantBondInfo(item).text : '' }}</div>
            <img v-if="overlay.target === 'servant' && !avatarMissingSet.has(String(item.id))" :src="avatarPath(item.id)" class="pick-avatar" alt="" @error="markAvatarBroken(item.id)" />
            <div v-else-if="overlay.target === 'servant'" class="pick-name">{{ item.name.charAt(0) }}</div>
            <template v-if="overlay.target === 'craft'">
              <img v-if="hasCraftImage(item)" :src="craftImagePath(item)" class="pick-craft-img" alt="" @error="markCraftFaceBroken(item.id)" />
              <div class="pick-name">{{ item.name }}</div>
            </template>
            <div class="pick-meta">{{ overlay.target === 'servant' ? item.class : (item.rarity + '★') }} / Cost {{ item.cost }}</div>
            <div v-if="overlay.target === 'craft'" class="pick-detail" :title="item.detail || item.name">{{ item.detail || '' }}</div>
          </div>
          <div v-if="!overlayItems.length" class="empty">没有可选内容</div>
        </div>
      </div>
    </div>

    <!-- Box 管理弹窗 -->
    <div v-if="boxModalVisible" class="modal-mask" @click.self="boxModalVisible = false">
      <div class="modal-panel box-modal">
        <div class="overlay-head">
          <h2>Box 管理</h2>
          <button class="secondary" @click="boxModalVisible = false">✕</button>
        </div>
        <div class="filters">
          <input v-model="boxFilter.keyword" placeholder="搜索从者" />
          <class-filter-menu v-model="boxFilter.class"></class-filter-menu>
          <select v-model="boxFilter.rarity"><option value="all">全部星级</option><option v-for="n in [1,2,3,4,5]" :key="n" :value="n">{{ n }}★</option></select>
          <select v-model="boxFilter.owned"><option value="all">持有：全部</option><option value="owned">持有</option><option value="notOwned">未持有</option></select>
          <select v-model="boxFilter.maxBond"><option value="all">牵绊筛选：全部</option><option value="max">满绊</option><option value="notMax">未满绊</option></select>
          <button class="secondary" @click="openBatchModal">批量设置加成</button>
          <button class="secondary" @click="resetBox">恢复Box默认</button>
          <button class="secondary" @click="promptCaptureImport">导入抓包数据</button>
        </div>
        <input ref="captureInput" type="file" accept=".php,.txt,.json,application/json" style="display:none" @change="onCaptureFile" />
        <div class="box-grid">
          <div
            v-for="s in boxGridServants"
            :key="s.id"
            class="box-cell"
            :data-cell-id="s.id"
            :class="{ owned: cellState('owned', s.id) }"
            @mousedown="onCellDragStart($event, 'owned', s.id)"
            @touchstart="onCellTouchStart($event, 'owned', s.id)"
            @click="toggleOwned(s.id)"
            @contextmenu="openBoxContext($event, s)"
            @mouseenter="showHover($event, s)"
            @mousemove="moveHover($event)"
            @mouseleave="hideHover"
          >
            <img v-if="!avatarMissingSet.has(String(s.id))" :src="avatarPath(s.id)" :alt="s.name" class="box-avatar" draggable="false" @error="markAvatarBroken(s.id)" />
            <div v-else class="box-avatar fallback">{{ s.name.charAt(0) }}</div>
            <div v-if="cellState('owned', s.id)" class="box-owned-mark">✔</div>
            <div class="box-sn">{{ s.collectionNo }}</div>

            <div v-if="cellState('owned', s.id)" class="box-maxbond" :class="{ active: box[s.id].maxBond && box[s.id].switch1, full: box[s.id].maxBond && !box[s.id].switch1 }" @click.stop="toggleMaxBond(s.id)" :title="box[s.id].maxBond ? (bondAtCap(box[s.id]) ? (box[s.id].switch1 ? '满绊 · 已到上限 · 参与25%全队加成' : '满绊 · 已到上限 · 未启用25%加成') : 'Lv15+ · 未到上限，牵绊仍可累积 · 参与25%全队加成') : '满绊标记'">{{ box[s.id].maxBond ? (bondAtCap(box[s.id]) ? '满绊' : 'Lv15+') : '绊' }}</div>
          </div>
        </div>
      </div>
    </div>

    <!-- 恢复Box默认 / 导入抓包数据 前的确认框（是否同时恢复从者单独设置，默认不勾） -->
    <div v-if="boxResetPrompt.visible" class="modal-mask" @click.self="cancelBoxResetPrompt">
      <div class="modal-panel small">
        <div class="overlay-head">
          <h2>{{ boxResetPrompt.kind === 'capture' ? '导入抓包数据' : '恢复 Box 默认' }}</h2>
          <button class="secondary" @click="cancelBoxResetPrompt">✕</button>
        </div>
        <div v-if="boxResetPrompt.kind === 'capture'" class="text-muted" style="margin-bottom:8px">
          导入抓包数据会用文件里的内容重写当前账号的 Box（持有、等级、满绊标记、个人/光环加成等）。
        </div>
        <div v-else class="text-muted" style="margin-bottom:8px">
          恢复默认将清空所有 Box 勾选、等级、满绊标记、灵基阶段、个人加成设置。
        </div>
        <label style="display:flex;gap:6px;align-items:flex-start;margin:10px 0 4px">
          <input type="checkbox" v-model="boxResetPrompt.includeOverrides" style="margin-top:3px" />
          <span>同时恢复从者单独设置（头像阶段、满绊判定）</span>
        </label>
        <div class="text-muted">不勾选时保留这些单独设置（默认不勾）。全局设置不受影响。</div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
          <button class="secondary" @click="cancelBoxResetPrompt">取消</button>
          <button class="primary" @click="confirmBoxResetPrompt">{{ boxResetPrompt.kind === 'capture' ? '选择文件' : '恢复默认' }}</button>
        </div>
      </div>
    </div>

    <!-- 批量设置加成（第3级页面） -->
    <div v-if="batchModalVisible" class="modal-mask" @click.self="batchModalVisible = false">
      <div class="modal-panel box-modal">
        <div class="overlay-head">
          <h2>批量设置个人加成</h2>
          <button class="secondary" @click="batchModalVisible = false">✕</button>
        </div>
        <div class="field">
          <label>按活动导入牵绊加成</label>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <select v-model="selectedEventId" style="flex:1;min-width:220px">
              <option value="">请选择活动</option>
              <option v-for="ev in eventBondEvents" :key="ev.eventId" :value="ev.eventId">{{ ev.eventName }}</option>
            </select>
            <button class="secondary" @click="importEventBonus">导入（先清空原加成）</button>
            <button class="secondary" @click="resetAllPersonalBonus">恢复默认（全部0）</button>
          </div>
          <div v-if="batchImportMessage" class="text-muted" style="margin-top:4px">{{ batchImportMessage }}</div>
        </div>
        <div class="field"><label>个人加成（%）</label><input type="number" min="0" step="0.01" v-model.number="batchBonus" /></div>
        <div class="text-muted" style="margin-bottom:6px">已选 {{ batchSelectedServants.length }} / {{ ownedServants.length }} 位持有从者</div>
        <div class="box-grid">
          <div
            v-for="s in ownedServants"
            :key="s.id"
            class="box-cell"
            :data-cell-id="s.id"
            :class="{ owned: cellState('batch', s.id) }"
            @mousedown="onCellDragStart($event, 'batch', s.id)"
            @touchstart="onCellTouchStart($event, 'batch', s.id)"
            @click="toggleBatchSelect(s.id)"
            @contextmenu="openBoxContext($event, s)"
            @mouseenter="showHover($event, s)"
            @mousemove="moveHover($event)"
            @mouseleave="hideHover"
          >
            <img v-if="!avatarMissingSet.has(String(s.id))" :src="avatarPath(s.id)" :alt="s.name" class="box-avatar" draggable="false" @error="markAvatarBroken(s.id)" />
            <div v-else class="box-avatar fallback">{{ s.name.charAt(0) }}</div>
            <div v-if="cellState('batch', s.id)" class="box-owned-mark">✔</div>
          </div>
        </div>
        <div style="display:flex;gap:8px;margin-top:10px">
          <button class="secondary" @click="selectAllOwned">全选</button>
          <button class="secondary" @click="batchSelectedServants = []">取消当前选择</button>
          <button class="primary" @click="applyBatchBonus">应用加成</button>
        </div>
      </div>
    </div>

    <!-- 自定义礼装管理弹窗 -->
    <div v-if="customModalVisible" class="modal-mask" @click.self="closeCustomManager">
      <div class="modal-panel box-modal custom-modal">
        <div class="overlay-head">
          <h2>自定义礼装</h2>
          <button class="secondary" @click="closeCustomManager">✕</button>
        </div>
        <div class="custom-manager-layout" @click="closeTraitPicker">
          <div class="custom-list">
            <button class="primary" style="margin-bottom:8px;width:100%" @click="newCustomCraft">＋ 新建礼装</button>
            <div v-if="!customCrafts.length" class="empty">暂无自定义礼装</div>
            <div v-for="c in customCrafts" :key="c.id" class="list-row custom-row" :class="{ disabled: !c.enabled }">
              <div style="flex:1;min-width:0">
                <div>
                  {{ c.name }}
                  <span class="tag">{{ c.craftType === 'bond' ? '牵绊' : '其他' }}</span>
                  <span v-if="!c.enabled" class="tag off">停用</span>
                </div>
                <div class="text-muted small" style="margin-top:2px">{{ customCraftDetail(c) }}</div>
              </div>
              <button class="secondary" @click="editCustomCraft(c)">编辑</button>
              <button class="secondary" @click="toggleCustomCraft(c)">{{ c.enabled ? '停用' : '启用' }}</button>
              <button class="secondary danger" @click="deleteCustomCraft(c)">删除</button>
            </div>
          </div>
          <div v-if="customDraft" class="custom-editor" @click.stop @scroll="closeTraitPicker">
            <div class="overlay-head">
              <h3>{{ customEditing ? '编辑礼装' : '新建礼装' }}</h3>
            </div>
            <div class="field"><label>名称</label><input v-model.trim="customDraft.name" placeholder="礼装名称" /></div>
            <div class="field">
              <label>类型</label>
              <select v-model="customDraft.craftType">
                <option value="bond">牵绊礼装（参与引擎搜索/加成）</option>
                <option value="other">其他礼装（手动占位/Cost，不参与加成搜索）</option>
              </select>
            </div>
            <div class="custom-fields-row">
              <div class="field"><label>Cost</label><input type="number" min="0" max="99" v-model.number="customDraft.cost" /></div>
              <div class="field"><label>星级</label><input type="number" min="0" max="5" v-model.number="customDraft.rarity" /></div>
            </div>
            <template v-if="customDraft.craftType === 'bond'">
              <div class="custom-fields-row">
                <div class="field"><label>百分比加成（%）</label><input type="number" min="0" step="0.1" v-model.number="customDraft.percentBonus" /></div>
                <div class="field"><label>固定数值加成</label><input type="number" min="0" step="1" v-model.number="customDraft.flatBonus" /></div>
              </div>
              <div class="field">
                <label>
                  <input type="checkbox" v-model="customDraft.repeatable" style="width:auto;margin-right:6px" />
                  可以重复布置（同一张自定义礼装可放多个格子）
                </label>
              </div>
              <div class="field">
                <label>加成条件</label>
                <div style="display:flex;gap:6px;margin-bottom:6px">
                  <button class="secondary" :class="{ active: !customDraft.conditionGroups.length }" @click="customSetUnconditional">无条件</button>
                  <button class="secondary" :class="{ active: customDraft.conditionGroups.length }" @click="customSetConditional">按条件</button>
                </div>
                <div class="text-muted small">同一组内 = “且”，不同组之间 = “或”</div>
              </div>
              <div v-if="customDraft.conditionGroups.length" class="condition-groups">
                <div v-for="(group, gi) in customDraft.conditionGroups" :key="gi" class="condition-group">
                  <div class="condition-group-head">
                    <span>条件组 {{ gi + 1 }}</span>
                    <button class="secondary" @click="customRemoveGroup(gi)">删除组</button>
                  </div>
                  <div class="trait-chips">
                    <span v-for="tk in group" :key="tk" class="trait-chip">
                      {{ traitLabel(tk) }}
                      <button type="button" class="chip-x" @click="customRemoveTrait(gi, tk)">×</button>
                    </span>
                  </div>
                  <div class="trait-add-row" @click.stop>
                    <input
                      ref="customTraitInput"
                      v-model="customTraitInputs[gi]"
                      placeholder="搜特性：中文或英文，如 杀阶 / 龙 / genderFemale"
                      @focus="openTraitPicker(gi, $event)"
                      @input="openTraitPicker(gi, $event)"
                      @keydown.enter.prevent="customAddTrait(gi)"
                      @keydown.esc="closeTraitPicker"
                    />
                    <button class="secondary" @click.stop="customAddTrait(gi)">添加</button>
                  </div>
                  <!-- 候选面板：分组 + 中文名 + 原始 key（同名特性不再分不清，见 TRAIT_GROUP_* 注释） -->
                  <div
                    v-if="customTraitPicker === gi"
                    class="trait-picker-panel"
                    :class="{ floating: !!customTraitPickerPos }"
                    :style="customTraitPickerPos || null"
                    @click.stop
                  >
                    <div v-if="!traitPickerGroups(gi).length" class="trait-picker-empty">没有匹配的特性，换个关键字试试</div>
                    <template v-for="grp in traitPickerGroups(gi)" :key="grp.title">
                      <div class="trait-picker-group">{{ grp.title }}</div>
                      <button
                        v-for="opt in grp.items"
                        :key="opt.key"
                        type="button"
                        class="trait-picker-item"
                        :class="{ selected: opt.selected }"
                        :disabled="opt.selected"
                        :title="opt.selected ? '这一组里已经有了' : (opt.usedElsewhere ? '另一个条件组里已经有（这里再加就是“且”）' : opt.key)"
                        @click.stop="pickCustomTrait(gi, opt.key)"
                      >
                        <span class="trait-picker-label">{{ opt.label }}</span>
                        <span class="trait-picker-key">{{ opt.key }}</span>
                        <span v-if="opt.selected" class="trait-picker-flag">已选</span>
                        <span v-else-if="opt.usedElsewhere" class="trait-picker-flag dim">其他组已有</span>
                      </button>
                    </template>
                    <div class="trait-picker-foot">
                      <span class="text-muted small">不用打字也能翻；冷门类别在这里展开</span>
                      <button type="button" class="secondary" @click.stop="customTraitAll = !customTraitAll">
                        {{ customTraitAll ? '只看常用类别' : '显示全部特性（场地 / Buff / 敌人）' }}
                      </button>
                    </div>
                  </div>
                </div>
                <button class="secondary" @click="customAddGroup">＋ 添加“或”条件组</button>
              </div>
            </template>
            <div class="custom-editor-actions">
              <button class="secondary" @click="customCancelEdit">取消</button>
              <button class="primary" @click="saveCustomCraft">保存礼装</button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 排除管理弹窗 -->
    <div v-if="exclusionModalVisible" class="modal-mask" @click.self="exclusionModalVisible = false">
      <div class="modal-panel box-modal exclusion-modal">
        <div class="overlay-head">
          <h2>排除管理（不修改导入数据，仅不参与自动计算）</h2>
          <button class="secondary" @click="exclusionModalVisible = false">✕</button>
        </div>
        <div class="filters">
          <button class="secondary" :class="{ active: exclusionTab === 'servant' }" @click="exclusionTab = 'servant'">排除从者</button>
          <button class="secondary" :class="{ active: exclusionTab === 'craft' }" @click="exclusionTab = 'craft'">排除礼装</button>
        </div>
        <div v-if="exclusionTab === 'servant'" class="filters">
          <input v-model="exclusionKeyword" placeholder="搜索从者" />
          <class-filter-menu v-model="exclusionClass"></class-filter-menu>
          <select v-model="exclusionRarity"><option value="all">全部星级</option><option v-for="n in [1,2,3,4,5]" :key="n" :value="n">{{ n }}★</option></select>
          <select v-model="exclusionMaxBond"><option value="all">牵绊筛选：全部</option><option value="max">满绊</option><option value="notMax">未满绊</option></select>
          <select v-model="exclusionSortBy" title="排序方式">
            <option value="collectionNo">按序号</option>
            <option value="bond">按牵绊数值</option>
          </select>
          <button class="secondary" @click="exclusionSortOrder = exclusionSortOrder === 'desc' ? 'asc' : 'desc'">{{ exclusionSortOrder === 'desc' ? '↓ 倒序' : '↑ 正序' }}</button>
        </div>
        <div v-else class="filters">
          <input v-model="exclusionCraftKeyword" placeholder="搜索礼装" />
        </div>
        <div style="display:flex;gap:8px;margin:8px 0">
          <button class="secondary" @click="selectAllExclusion">全选当前列表</button>
          <button class="secondary" @click="clearCurrentExclusion">取消当前选择</button>
          <span class="text-muted">已排除：{{ exclusionTab === 'servant' ? excludedServants.length : excludedCrafts.length }} 项</span>
        </div>
        <div v-if="exclusionTab === 'servant'" class="exclusion-grid servant-exclusion-grid">
          <div
            v-for="s in filteredExclusionServants"
            :key="s.id"
            class="box-cell exclusion-cell"
            :data-cell-id="s.id"
            :class="{ 'exclusion-active': cellState('exclusion', s.id) }"
            @mousedown="onCellDragStart($event, 'exclusion', s.id)"
            @touchstart="onCellTouchStart($event, 'exclusion', s.id)"
            @click="toggleExcludeServant(s.id)"
            :title="s.name"
          >
            <img v-if="!avatarMissingSet.has(String(s.id))" :src="avatarPath(s.id)" class="box-avatar" alt="" draggable="false" @error="markAvatarBroken(s.id)" />
            <div v-else class="box-avatar fallback">{{ s.name.charAt(0) }}</div>
            <div v-if="exclusionSortBy === 'bond' && servantBondInfo(s)" class="bond-badge exclusion-bond-badge" :class="servantBondInfo(s).kind" :title="servantBondInfo(s).text">{{ servantBondInfo(s).text }}</div>
            <div v-else-if="exclusionSortBy !== 'bond'" class="box-maxbond exclusion-maxbond" :class="{ active: box[s.id].maxBond && box[s.id].switch1, full: box[s.id].maxBond && !box[s.id].switch1 }" :title="box[s.id].maxBond ? (box[s.id].switch1 ? '满绊 · 参与25%全队加成' : '满绊 · 未启用25%加成') : '满绊标记'">绊</div>
            <div class="exclusion-check">{{ cellState('exclusion', s.id) ? '✓' : '' }}</div>
          </div>
          <div v-if="!filteredExclusionServants.length" class="empty">没有可排除的从者</div>
        </div>
        <div v-else class="exclusion-grid craft-exclusion-grid">
          <div
            v-for="c in filteredExclusionCrafts"
            :key="c.id"
            class="craft-cell exclusion-cell"
            :class="{ 'exclusion-active': isExcludedCraft(c.id) }"
            @click="toggleExcludeCraft(c.id)"
            :title="c.name + ' / ' + (c.detail || '')"
          >
            <img v-if="hasCraftImage(c)" :src="craftImagePath(c)" class="craft-img" alt="" />
            <div v-else class="craft-fallback">{{ c.name }}</div>
            <div class="exclusion-check">{{ isExcludedCraft(c.id) ? '✓' : '' }}</div>
          </div>
          <div v-if="!filteredExclusionCrafts.length" class="empty">没有可排除的礼装</div>
        </div>
      </div>
    </div>

    <!-- 冠位名单：戴冠战/冠位名代战 与 终章柱子战 各一份（EX 上限 4 / 2） -->
    <div v-if="crownRosterVisible" class="modal-mask" @click.self="closeCrownRoster">
      <div class="modal-panel box-modal exclusion-modal">
        <div class="overlay-head">
          <h2>冠位名单 · {{ crownRosterScope === 'pillar' ? '终章柱子战' : '戴冠战 / 冠位名代战' }}</h2>
          <button class="secondary" @click="closeCrownRoster">✕</button>
        </div>
        <div class="crown-scope-tabs">
          <button :class="{ active: crownRosterScope === 'crown' }" @click="crownRosterScope = 'crown'; crownRosterError = ''">
            戴冠战 / 冠位名代战
          </button>
          <button :class="{ active: crownRosterScope === 'pillar' }" @click="crownRosterScope = 'pillar'; crownRosterError = ''">
            终章柱子战
          </button>
        </div>
        <div class="filters">
          <input v-model="crownRosterKeyword" placeholder="搜索从者" />
          <span class="text-muted">{{ crownRosterSummary(crownRosterEditing(), crownRosterScope) }}</span>
        </div>
        <div class="text-muted" style="margin:4px 0 8px">
          只列你 Box 里已勾选的从者，按职阶分组。名单里的人放进队伍位置时自动勾成冠位（右键仍可取消），并保送进候选池。
        </div>
        <label class="crown-auto-row" :title="'开着：程序自己挑进队伍的名单成员也算冠位（多一个不占 Cost 的礼装位）。' + '关掉：只有你手动勾成冠位的位置才算。'">
          <input type="checkbox" :checked="crownAutoServants" @change="toggleCrownAuto" />
          名单里的从者被程序自动挑中时，也算冠位（多一个礼装位，不占 Cost）
        </label>
        <div v-if="crownRosterError" class="panel error" style="margin:6px 0">{{ crownRosterError }}</div>
        <div class="crown-roster">
          <div v-for="g in crownRosterGroups()" :key="g.key" class="crown-group">
            <div class="crown-group-head">
              <span class="crown-group-name">{{ g.label }}</span>
              <span v-if="g.extra" class="tag">EX</span>
              <span class="crown-group-status">
                <span v-if="g.pickedName" class="crown-group-picked">冠位：{{ g.pickedName }}</span>
                <span v-else class="crown-group-empty">未选</span>
              </span>
            </div>
            <div class="exclusion-grid crown-group-grid">
              <div
                v-for="s in g.rows"
                :key="s.id"
                class="box-cell exclusion-cell"
                :class="{ 'exclusion-active': s.checked }"
                :data-servant-id="s.id"
                @click="toggleCrownServant(s.id)"
                :title="s.name"
              >
                <img v-if="!avatarMissingSet.has(String(s.id))" :src="avatarPath(s.id)" class="box-avatar" alt="" draggable="false" @error="markAvatarBroken(s.id)" />
                <div v-else class="box-avatar fallback">{{ s.name.charAt(0) }}</div>
                <div class="exclusion-check">{{ s.checked ? '✓' : '' }}</div>
              </div>
            </div>
          </div>
          <div v-if="!crownRosterGroups().length" class="empty">当前 Box 里没有可选的从者</div>
        </div>
      </div>
    </div>

    <!-- 队伍配置弹窗 -->
    <div v-if="teamModalVisible" class="modal-mask" @click.self="teamModalVisible = false">
      <div class="modal-panel small">
        <div class="overlay-head"><h2>队伍配置</h2><button class="secondary" @click="teamModalVisible = false">✕</button></div>
        <div class="field"><label>Cost上限</label><input type="number" min="50" max="200" v-model.number="costLimit" /></div>
        <div class="field">
          <label>策略</label>
          <select v-model="strategy">
            <option value="total_max">总牵绊最大化</option>
            <option value="target_max">指定从者最大化</option>
            <option value="balanced">均衡模式</option>
          </select>
        </div>
        <div class="field">
          <label>计算质量 / 等待时间</label>
          <select v-model="qualityMode">
            <option value="fast">快速（约 35 秒上限）</option>
            <option value="standard">标准（约 60 秒上限）</option>
            <option value="balanced">平衡（默认，约 90 秒上限）</option>
            <option value="high">高质量（约 135 秒上限）</option>
            <option value="extreme">极限精算（约 300 秒上限，同高质量）</option>
          </select>
          <div class="text-muted">
            实际耗时主要看下面的「结果最多计算数量」；档位只决定引擎的搜索量和等待上限（算完就返回）。
          </div>
        </div>
        <div class="field">
          <label>结果最多计算数量</label>
          <select v-model.number="resultSettings.resultTopN" @change="persistResultSettings">
            <option :value="20">20 条（最快）</option>
            <option :value="50">50 条（快）</option>
            <option :value="100">100 条</option>
            <option :value="200">200 条（默认）</option>
            <option :value="500">500 条（慢）</option>
            <option :value="1000">1000 条（最慢）</option>
          </select>
          <div class="text-muted">
            这个数字也是引擎的"搜索止损线"：条数越多，剪枝生效得越晚 → 算得越慢（最多能差十几倍）。
            20~50 条几秒出结果；200 条约半分钟；500/1000 可能被时间预算截断。
          </div>
        </div>
        <div v-if="strategy === 'target_max'" class="field">
          <label>指定从者</label>
          <input v-model="targetServantKeyword" placeholder="搜索从者名称" />
          <div class="target-list">
            <button
              v-for="s in targetServantCandidates"
              :key="s.id"
              :class="{ active: targetServantId === s.id }"
              @click="targetServantId = s.id"
            >
              {{ s.name }}
              <span class="text-muted">{{ s.class }} / {{ s.rarity }}★ / {{ s.collectionNo }}</span>
            </button>
            <div v-if="!targetServantCandidates.length" class="empty">没有匹配从者</div>
          </div>
          <div v-if="targetServantId && servantMap[targetServantId]" class="text-muted" style="margin-top:6px">
            当前指定：{{ servantMap[targetServantId].name }}
          </div>
        </div>
      </div>
    </div>



    <!-- 保存预设弹窗 -->
    <div v-if="presetSaveVisible" class="modal-mask" @click.self="presetSaveVisible = false">
      <div class="modal-panel small">
        <div class="overlay-head"><h2>保存队伍</h2><button class="secondary" @click="presetSaveVisible = false">✕</button></div>
        <div class="field" style="margin:10px 0">
          <label>预设名称</label>
          <input v-model="presetName" placeholder="输入预设名称" @keyup.enter="confirmSavePreset" />
        </div>
        <label v-if="lastResultSnapshot" class="settings-row" style="margin:0 0 6px">
          <input type="checkbox" v-model="presetSaveWithResult" />
          <span>同时保存本次结果</span>
        </label>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button class="secondary" @click="presetSaveVisible = false">取消</button>
          <button class="primary" @click="confirmSavePreset">保存</button>
        </div>
      </div>
    </div>

    <!-- 预设面板 -->
    <div v-if="presetModalVisible" class="modal-mask" @click.self="presetModalVisible = false">
      <div class="modal-panel preset-panel">
        <div class="overlay-head"><h2>预设</h2><button class="secondary" @click="presetModalVisible = false">✕</button></div>
        <div v-if="!presets.length" class="empty">暂无预设</div>
        <div v-for="p in presets" :key="p.id" class="preset-item">
          <div class="preset-main">
            <input
              v-if="renamingPresetId === p.id"
              class="preset-rename-input"
              v-model="renameDraft"
              maxlength="40"
              placeholder="预设名称"
              @keyup.enter="confirmRenamePreset(p)"
              @keyup.esc="cancelRenamePreset"
              @blur="confirmRenamePreset(p)"
            />
            <template v-else>
              <div class="preset-name" :title="p.name">{{ p.name }}</div>
              <div class="preset-meta">
                <span class="badge-result" v-if="p.hasResult">含结果</span>
                <span class="preset-tag">{{ presetDateText(p) }}</span>
                <span class="preset-tag">{{ p.costLimit }} Cost</span>
                <span class="preset-tag" v-if="presetFixedText(p)">{{ presetFixedText(p) }}</span>
              </div>
            </template>
          </div>
          <button
            v-if="renamingPresetId !== p.id"
            class="preset-rename"
            @click="startRenamePreset(p)"
            title="重命名"
          >重命名</button>
          <button class="secondary" :disabled="renamingPresetId === p.id" @click="loadPreset(p)">加载</button>
          <button class="preset-del" @click="deletePreset(p)" title="删除">✕</button>
        </div>
      </div>
    </div>

    <!-- 启动时自动检测到新版本的提醒弹窗 -->
    <div v-if="updateNoticeVisible" class="modal-mask" @click.self="closeUpdateNotice">
      <div class="modal-panel small update-notice-panel">
        <div class="overlay-head">
          <h2>发现新版本</h2>
        </div>
        <p class="update-notice-text">
          有新版本 <strong>v{{ updateNoticeInfo && updateNoticeInfo.latest }}</strong> 可用（当前 v{{ updateNoticeInfo && updateNoticeInfo.current }}）。
        </p>
        <p class="update-notice-text text-muted">
          最新版本与下载入口发布在 B 站动态。选择「过段时间提醒我」后，3 天内不会再次自动弹出此提醒。
        </p>
        <div class="update-notice-actions">
          <button class="primary" @click="openUpdateNoticeLink">跳转更新链接</button>
          <button class="secondary" @click="openChangelog">查看更新内容</button>
          <button class="secondary" @click="snoozeUpdateReminder">过段时间提醒我</button>
          <button class="secondary" @click="closeUpdateNotice">关闭</button>
        </div>
      </div>
    </div>

    <!-- 更新数据弹窗 -->
    <div v-if="updateModalVisible" class="modal-mask" @click.self="closeUpdateModal">
      <div class="modal-panel box-modal update-modal">
        <div class="overlay-head">
          <h2>{{ updateTitle }}</h2>
          <button class="secondary" :disabled="updateRunning" @click="closeUpdateModal">✕</button>
        </div>
        <div v-if="updateTitle === '更新数据'" class="filters">
          <button class="secondary" :disabled="updateRunning" @click="runCheck()">检查刷新</button>
          <button class="secondary" :disabled="updateRunning" @click="runUpdate()">更新数据</button>
          <span class="text-muted" style="align-self:center">{{ updateStateText() }}</span>
        </div>
        <div v-if="updateTitle === '重置数据库'" class="text-muted" style="margin-bottom:10px">
          只重建静态数据（从者/礼装/特性/灵衣），账号 / Box / 排除 / 预设 / 自定义礼装都会保留；失败会自动回滚。
        </div>
        <!-- 版本与更新信息（点左上角「FGO牵绊推荐器」进入） -->
        <div v-if="updateTitle === '版本与更新信息'" class="version-panel">
          <div class="version-row">
            <span class="version-label">当前版本</span>
            <span>v{{ info && info.version ? info.version : '?' }}</span>
          </div>
          <div class="version-row">
            <span class="version-label">数据</span>
            <span class="text-muted">
              更新于 {{ info && info.dataUpdatedAt ? info.dataUpdatedAt : '未知' }}
              ｜ 数据区 {{ info && info.dataRegion ? info.dataRegion : 'JP' }}
            </span>
          </div>
          <div class="version-row" v-if="info && info.appRoot">
            <span class="version-label">程序目录</span>
            <span class="text-muted" style="word-break:break-all">{{ info.appRoot }}</span>
          </div>
          <div class="filters" style="margin-top:10px">
            <button class="secondary" :disabled="appUpdateChecking" @click="checkAppUpdate">
              {{ appUpdateChecking ? '正在检查…' : '🔍 检查软件更新' }}
            </button>
            <button class="secondary" @click="openChangelog">📜 更新日志</button>
          </div>
          <div v-if="appUpdateError" class="panel error" style="margin-top:8px">{{ appUpdateError }}</div>
          <div v-if="appUpdate" class="app-update-result" :class="appUpdate.hasUpdate ? 'newer' : 'latest'">
            <template v-if="!appUpdate.ok">
              <div>⚠️ {{ appUpdate.message }}</div>
            </template>
            <template v-else-if="appUpdate.hasUpdate">
              <div class="app-update-title">🎉 发现新版本 v{{ appUpdate.latest }}（当前 v{{ appUpdate.current }}）</div>
              <div class="filters" style="margin-top:8px">
                <button class="primary" @click="openExternalLink(appUpdate.bilibiliUrl)">📣 关注动态及更新信息</button>
              </div>
              <pre v-if="appUpdate.notes" class="app-update-notes">{{ appUpdate.notes }}</pre>
            </template>
            <template v-else>
              <div class="app-update-title">✅ 已经是最新版本（v{{ appUpdate.current }}）</div>
              <div class="filters" style="margin-top:8px">
                <button class="secondary" @click="openExternalLink(appUpdate.bilibiliUrl)">📣 关注动态及更新信息</button>
              </div>
            </template>
            <div v-if="appUpdate.androidNote" class="text-muted" style="margin-top:6px">{{ appUpdate.androidNote }}</div>
          </div>
        </div>
        <div v-if="updateError" class="panel error" style="margin-bottom:10px">{{ updateError }}</div>
        <div v-if="updateTitle !== '版本与更新信息'" class="update-items">
          <div v-for="item in updateItems" :key="item.key" class="update-item" :class="item.status">
            <div class="update-status">{{ item.status === 'done' ? '✅' : (item.status === 'running' ? '⏳' : (item.status === 'error' ? '❌' : '○')) }}</div>
            <div class="update-main">
              <div class="update-label">{{ item.label }}</div>
              <div v-if="item.detail" class="update-detail">{{ item.detail }}</div>
              <div v-if="item.status === 'running' && item.percent !== null" class="update-track">
                <div class="update-bar" :style="{ width: Math.max(0, Math.min(100, item.percent)) + '%' }"></div>
              </div>
            </div>
          </div>
        </div>
        <div v-if="updateResult && updateTitle !== '版本与更新信息'" class="update-result">
          <div class="text-muted" style="margin-bottom:4px">更新结果</div>
          <pre style="white-space:pre-wrap;font-size:12px;max-height:160px;overflow:auto">{{ JSON.stringify(updateResult, null, 2) }}</pre>
        </div>
      </div>
    </div>

    <!-- 更新日志（从 GitHub Releases 获取；只显示每版的更新内容） -->
    <div v-if="changelogVisible" class="modal-mask" @click.self="closeChangelog">
      <div class="modal-panel box-modal changelog-modal">
        <div class="overlay-head">
          <h2>更新日志</h2>
          <button class="secondary" @click="closeChangelog">✕</button>
        </div>
        <div class="changelog-toolbar">
          <span class="text-muted">来自 GitHub Releases，只显示各版本的更新内容</span>
          <span class="changelog-actions">
            <button class="secondary" :disabled="changelogLoading" @click="loadChangelog">刷新</button>
            <button class="secondary" @click="openExternalLink('https://github.com/NOBU1999/FGOBondApp/releases')">在 GitHub 查看</button>
          </span>
        </div>
        <div v-if="changelogLoading" class="changelog-state">正在获取更新日志…</div>
        <div v-else-if="changelogError" class="changelog-state error">
          <div>{{ changelogError }}</div>
          <button class="secondary" @click="loadChangelog">重试</button>
        </div>
        <div v-else class="changelog-list">
          <details v-for="(rel, idx) in changelogReleases" :key="rel.tag || rel.version" class="changelog-item" :open="idx === 0">
            <summary class="changelog-summary">
              <span class="changelog-version">v{{ rel.version }}</span>
              <span class="text-muted changelog-date">{{ changelogDate(rel.publishedAt) }}</span>
              <span v-if="rel.version === (info && info.version)" class="changelog-current">当前版本</span>
            </summary>
            <div class="changelog-notes" v-html="changelogNotesHtml(rel.notes)"></div>
          </details>
        </div>
      </div>
    </div>

    <!-- 从者详细设置 -->
    <div v-if="servantDetail.visible" class="modal-mask" @click.self="servantDetail.visible = false">
      <div class="modal-panel small">
        <div class="overlay-head">
          <h2>{{ servantDetail.servantId ? (servantMap[servantDetail.servantId] ? servantMap[servantDetail.servantId].name : '') : '' }} 设置</h2>
          <button class="secondary" @click="servantDetail.visible = false">✕</button>
        </div>
        <div v-if="servantDetail.servantId && box[servantDetail.servantId]" class="detail-form">
          <div v-if="servantDetail.slotIndex !== null" class="field">
            <label>固定阶段/灵衣</label>
            <select :value="slots[servantDetail.slotIndex].stage || ''" @change="setSlotStage(servantDetail.slotIndex, $event.target.value)">
              <option v-for="opt in servantStageOptions(servantDetail.slotIndex)" :key="opt.value || 'auto'" :value="opt.value">{{ opt.label }}</option>
            </select>
          </div>
          <div v-else class="text-muted" style="margin-bottom:8px">自由位/Box：灵基阶段与灵衣由引擎根据特性礼装自动选择</div>
          <div class="field">
            <label>头像阶段</label>
            <select :value="servantAvatarPreference(servantDetail.servantId)" @change="setServantAvatarPreference(servantDetail.servantId, $event.target.value)">
              <option value="">跟随全局（{{ avatarStageLabel(resultSettings.avatarStage) }}）</option>
              <option value="1">第 1 阶段</option>
              <option value="2" :disabled="!avatarExpansionReady()">第 2 阶段</option>
              <option value="3" :disabled="!avatarExpansionReady()">第 3 阶段</option>
              <option value="4" :disabled="!avatarExpansionReady()">第 4 阶段</option>
              <option v-for="opt in servantAvatarCostumeOptions(servantDetail.servantId)" :key="opt.value" :value="opt.value" :disabled="!avatarExpansionReady()">{{ opt.label }}</option>
            </select>
            <div class="text-muted" style="margin-top:2px">单独设置优先于全局；这里逐项列出该从者的全部灵衣（标「（简易）」的为简易灵衣）。全局「最新灵衣」会自动跳过简易灵衣。</div>
          </div>
          <div class="custom-fields-row">
            <div class="field">
              <label>当前牵绊等级</label>
              <input type="number" min="0" max="99" :value="box[servantDetail.servantId].bondRank || 0" @change="setBondRank(servantDetail.servantId, $event.target.value)" />
            </div>
            <div class="field">
              <label>牵绊等级上限</label>
              <input type="number" min="0" max="99" :value="box[servantDetail.servantId].bondMaxRank || 0" @change="setBondMaxRank(servantDetail.servantId, $event.target.value)" />
              <div class="text-muted" style="margin-top:2px">例如 10/10 填 10；15/15 填 15。</div>
            </div>
          </div>
          <div v-if="resultSettings.showBondRemainBattles" class="field">
            <label>距离牵绊升级还剩多少牵绊点数</label>
            <input type="number" min="0" step="1"
              :value="bondRemainInputValue(servantDetail.servantId)"
              :disabled="bondRemainLocked(servantDetail.servantId)"
              @change="setBondRemain(servantDetail.servantId, $event.target.value)" />
            <div class="text-muted" style="margin-top:2px">抓包导入会自动填入到下一级的剩余点数；结果默认在 10 级以下累计显示升到 10 级还差几把，计算设置里可改为 0~9 级累计。</div>
          </div>
          <div v-if="bondFlagsAuto(servantDetail.servantId)" class="text-muted" style="margin:4px 0 2px"
               title="Lv ≥ 15 ⇒ 给全队 25%；未达上限 ⇒ 自身照常计收益。想手勾请把等级填 0">
            按等级自动判定（Lv {{ box[servantDetail.servantId].bondRank }}/{{ box[servantDetail.servantId].bondMaxRank }}）
          </div>
          <div class="field">
            <label>满绊判定</label>
            <select :value="bondStateOverride(servantDetail.servantId)" @change="setBondStateOverride(servantDetail.servantId, $event.target.value)">
              <option value="">自动跟随等级和全局设置</option>
              <option value="max">视为满绊</option>
              <option value="notMax">视为非满绊</option>
            </select>
            <div class="text-muted" style="margin-top:2px">视为满绊：自身收益记 0；视为非满绊：自身照常计收益；Lv.15 以上给全队的 25% 仍按等级算。只影响计算，不改等级和 Box 里的标记。</div>
          </div>
          <label style="display:flex;gap:6px;margin:6px 0"><input type="checkbox" :checked="box[servantDetail.servantId].maxBond" :disabled="bondFlagsAuto(servantDetail.servantId)" @change="toggleMaxBond(servantDetail.servantId)" /> 满绊标记（达到当前牵绊上限）</label>
          <label style="display:flex;gap:6px;margin:6px 0"><input type="checkbox" :checked="box[servantDetail.servantId].switch1" :disabled="bondFlagsAuto(servantDetail.servantId) || !box[servantDetail.servantId].maxBond" @change="toggleSwitch1(servantDetail.servantId)" /> 全队25%加成（Lv 15 及以上）</label>
          <label style="display:flex;gap:6px;margin:6px 0"><input type="checkbox" :checked="box[servantDetail.servantId].switch2" :disabled="bondFlagsAuto(servantDetail.servantId) || !box[servantDetail.servantId].maxBond" @change="toggleSwitch2(servantDetail.servantId)" /> 开关二（满绊也计自身收益）</label>
          <div class="field">
            <label>个人加成（%）</label>
            <input type="number" min="0" step="0.01" :value="box[servantDetail.servantId].personalBonus" @change="setPersonal(servantDetail.servantId, $event.target.value)" />
          </div>
          <div v-if="Number(servantDetail.servantId) === 800100" class="field">
            <label>玛修全队光环（%）</label>
            <input v-if="mode !== 'pillar'" type="number" min="0" step="0.01" :value="box[servantDetail.servantId].auraBonus" @change="setAura(servantDetail.servantId, $event.target.value)" />
            <div class="text-muted" style="margin-top:2px">{{ mode === 'pillar'
              ? '终章柱子战模式下这 20% 由程序按“队里有没有玛修”自动计入，这里不参与计算（免得叠加成 40%）。'
              : '玛修在玩家队伍中时为全队提供该加成；作为助战时不生效。' }}</div>
          </div>
          <div v-if="Number(servantDetail.servantId) === 800100" class="field">
            <label>玛修的 Cost</label>
            <select
              :disabled="mode === 'pillar'"
              :value="mode === 'pillar' ? '16' : String(box[servantDetail.servantId].costOverride === null || box[servantDetail.servantId].costOverride === undefined ? 0 : box[servantDetail.servantId].costOverride)"
              @change="setCostOverride(servantDetail.servantId, $event.target.value)"
            >
              <option value="0">0（游戏里的默认值，不占 Cost 上限）</option>
              <option value="16">16（按 16 Cost 计算队伍）</option>
            </select>
            <div class="text-muted" style="margin-top:2px">{{ mode === 'pillar'
              ? '终章柱子战模式下玛修固定按 16 Cost 计算（本模式不可改；切回其他模式仍按你自己的设置）。'
              : '改动会立刻用于算 Cost 上限与推荐结果，并跟账号一起保存。' }}</div>
          </div>
          <div class="field" style="margin-top:8px;border-top:1px solid rgba(128,128,128,.25);padding-top:8px">
            <label>从活动导入该从者加成</label>
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
              <select v-model="servantDetailEventId" style="flex:1;min-width:200px">
                <option value="">请选择活动</option>
                <option v-for="ev in servantDetailEvents()" :key="ev.eventId" :value="ev.eventId">
                  {{ servantEventOptionLabel(ev, servantDetail.servantId) }}
                </option>
              </select>
              <button class="secondary" @click="applyServantDetailEventBonus">导入</button>
            </div>
            <div v-if="servantDetailEventId" class="text-muted" style="margin-top:4px">{{ servantDetailBonusText() }}</div>
          </div>
        </div>
      </div>
    </div>

    <!-- 从者属性查看（可切换阶段/灵衣） -->
    <div v-if="servantAttr.visible" class="modal-mask" @click.self="closeServantAttr">
      <div class="modal-panel small">
        <div class="overlay-head">
          <h2>{{ servantAttr.servantId ? (servantMap[servantAttr.servantId] ? servantMap[servantAttr.servantId].name : '') : '' }} 属性</h2>
          <button class="secondary" @click="closeServantAttr">✕</button>
        </div>
        <div class="field">
          <label>阶段 / 灵衣</label>
          <select v-model="servantAttr.stage" @change="loadServantAttrTraits">
            <option v-for="opt in servantAttrOptions()" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
          </select>
        </div>
        <div class="text-muted" style="margin-bottom:6px">服务器：{{ serverRegion === 'cn' ? '简中服' : '日服' }}</div>
        <div v-if="servantAttr.loading" class="empty">加载中...</div>
        <div v-else-if="!servantAttr.rows.length" class="empty">没有读取到属性</div>
        <div v-else class="trait-info">
          <div v-for="row in servantAttr.rows" :key="row.label" class="trait-chip">{{ traitLabel(row.label) }}</div>
        </div>
      </div>
    </div>

    <!-- 结果查看信息弹窗 -->
    <div v-if="resultInfo.visible" class="modal-mask" @click.self="closeResultInfo">
      <div class="modal-panel small">
        <div class="overlay-head">
          <h2>{{ resultInfo.title }}</h2>
          <button class="secondary" @click="closeResultInfo">✕</button>
        </div>
        <div class="text-muted" style="margin:4px 0 8px">{{ resultInfo.subtitle }}</div>
        <div v-if="resultInfo.mode === 'servant'" class="trait-info">
          <div class="text-muted" style="margin-bottom:6px">属性列表（红边 = 命中当前队伍特性礼装条件）</div>
          <div v-if="!resultInfo.rows.length" class="empty">没有读取到属性</div>
          <div v-for="row in resultInfo.rows" :key="row.label" class="trait-chip" :class="{ active: row.active }">{{ traitLabel(row.label) }}</div>
        </div>
        <div v-else class="craft-info">
          <div v-for="row in resultInfo.rows" :key="row.label" class="info-row">
            <div class="info-label">{{ row.label }}</div>
            <div class="info-value">{{ row.value }}</div>
          </div>
        </div>
        <div v-if="resultInfo.related && resultInfo.related.length" class="result-info-related">
          <div class="info-label">
            {{ resultInfo.mode === 'craft'
              ? '生效对象：' + resultInfo.related.length + ' 人吃到这件礼装'
              : '对这位从者生效的礼装：' + resultInfo.related.length + ' 件' }}
          </div>
          <div class="result-related-list">
            <div v-for="it in resultInfo.related" :key="it.key" class="result-related-item" :title="it.title || it.name">
              <img v-if="it.type === 'servant'" :src="it.img" class="related-avatar" alt="" />
              <img v-else-if="it.img" :src="it.img" class="related-craft" alt="" @error="markCraftFaceBroken(it.craftId)" />
              <div v-else class="related-noimg">无图</div>
              <div class="related-text">
                <span class="related-name">{{ it.name }}</span>
                <span v-if="it.sub" class="related-sub">{{ it.sub }}</span>
              </div>
            </div>
          </div>
        </div>
        <div v-else-if="resultInfo.mode === 'craft'" class="text-muted" style="margin-top:10px">
          队里没有从者满足它的触发条件，这件礼装当前不生效。
        </div>
      </div>
    </div>

    <!-- 账号管理（多账号：每个账号独立 Box + 排除列表） -->
    <div v-if="accountModalVisible" class="modal-mask" @click.self="accountModalVisible = false">
      <div class="modal-panel small account-modal">
        <div class="overlay-head">
          <h2>账号管理</h2>
          <button class="secondary" @click="accountModalVisible = false">✕</button>
        </div>
        <div class="text-muted" style="margin:2px 0 10px">
          一个账号 = 一套「用于计算的 Box + 排除列表」。切换账号后结果需要重新计算；
          固定队伍预设与自定义礼装为所有账号共享。
        </div>

        <div v-if="accountError" class="panel error" style="margin-bottom:8px">{{ accountError }}</div>

        <div class="account-list">
          <div
            v-for="a in accounts"
            :key="a.id"
            class="account-row"
            :class="{ active: a.id === activeAccountId }"
          >
            <div class="account-row-main">
              <template v-if="accountEditingId === a.id">
                <input v-model="accountEditingName" @keyup.enter="renameAccount(a)" @keyup.esc="cancelRenameAccount" />
              </template>
              <template v-else>
                <div class="account-row-name">
                  {{ a.name }}
                  <span v-if="a.id === activeAccountId" class="account-badge">当前</span>
                </div>
              </template>
              <div class="text-muted">{{ a.servantCount }} 名从者 · 排除 {{ a.exclusionCount }} 项</div>
            </div>
            <div class="account-row-actions">
              <template v-if="accountEditingId === a.id">
                <button class="secondary" @click="renameAccount(a)">保存</button>
                <button class="secondary" @click="cancelRenameAccount">取消</button>
              </template>
              <template v-else>
                <button v-if="a.id !== activeAccountId" class="secondary" @click="switchAccount(a.id)">切换</button>
                <button class="secondary" @click="startRenameAccount(a)">重命名</button>
              </template>
              <button class="secondary" @click="duplicateAccount(a)" title="复制该账号的 Box 与排除列表">复制</button>
              <button class="secondary" :disabled="accounts.length <= 1" @click="removeAccount(a)">删除</button>
            </div>
          </div>
        </div>

        <div class="account-create">
          <div class="field">
            <label>新建账号</label>
            <input v-model="newAccountName" placeholder="账号名称（留空自动命名）" @keyup.enter="createAccount" />
          </div>
          <label class="settings-row">
            <input type="checkbox" v-model="newAccountCopyFromCurrent" />
            <span>复制当前账号「{{ activeAccountName() }}」的 Box、排除列表与冠位名单</span>
          </label>
          <button :disabled="accountBusy" @click="createAccount">＋ 新建账号</button>
        </div>
      </div>
    </div>

    <!-- 设置（PC：左上角「设置 ▾」按分区打开；安卓：工具栏「设置」打开全部分区） -->
    <div v-if="settingsVisible" class="modal-mask" @click.self="closeSettings">
      <div class="modal-panel small">
        <div class="overlay-head">
          <h2>{{ settingsSection === 'calc' ? '计算设置' : (settingsSection === 'display' ? '结果显示设置' : (settingsSection === 'avatar' ? '从者头像' : (settingsSection === 'diag' ? '诊断日志' : (settingsSection === 'data' ? '数据备份与迁移' : (settingsSection === 'advanced' ? '高级' : '设置'))))) }}</h2>
          <button class="secondary" @click="closeSettings">✕</button>
        </div>
        <div v-if="settingsSection === 'all'" class="settings-group-title">计算设置（影响怎么算）</div>
        <div v-if="settingsSection === 'all' || settingsSection === 'calc'" class="settings-list">
          <label class="settings-row">
            <span>结果完整度</span>
            <select v-model="resultSettings.searchOrder" :disabled="superOn" @change="persistResultSettings">
              <option value="craft">更全（默认）</option>
              <option value="servant">更快</option>
            </select>
          </label>
          <div class="text-muted" style="margin:-4px 0 4px">
            默认的「更全」会多跑一趟"按礼装批次挑人"的搜索：专门捞那种"几个人一起吃同一批礼装"的队伍
            —— 按单人评分排不进候选池、很容易被漏掉。它不会改变第 1 名，只是让后面的推荐更完整；
            代价是大约多花 15% 时间，嫌慢可以切「更快」。
          </div>
          <label class="settings-row" title="打开后所有人都按「还能继续涨」算（自身收益不再记 0），用来估算梦火喂给谁最划算；牵绊 Lv.15 以上给全队的 25% 照常计算，不受影响">
            <input type="checkbox" v-model="resultSettings.ignoreMaxBond" @change="persistResultSettings" />
            <span>把 Box 里全部从者视为「非满绊」</span>
          </label>
          <label class="settings-row" title="开启后在从者设置里显示「距离牵绊升级还剩多少牵绊点数」输入框，并在结果详情的个人倍率栏中显示所需场次：默认 10 级以下累计显示升到 10 级；开启下面的 0~9 级选项后，0~8 级累计显示升到 9 级，9 级及以上显示距离下一级升级还差几把。">
            <input type="checkbox" v-model="resultSettings.showBondRemainBattles" @change="persistResultSettings" />
            <span>显示牵绊升级剩余点数与所需场次</span>
          </label>
          <label class="settings-row" title="默认：0~9 级累计显示升到 10 级还差几把。勾选后：0~8 级累计显示升到 9 级还差几把，9 级及以上显示距离下一级升级还差几把。">
            <input type="checkbox" v-model="resultSettings.bondRemainToNine" :disabled="!resultSettings.showBondRemainBattles" @change="persistResultSettings" />
            <span>牵绊场次按 0~9 级累计（9 级起按下一级）</span>
          </label>
          <div class="text-muted" style="margin:-4px 0 4px">
            默认关闭：0~9 级累计显示「升到 10 级牵绊还差 N 把」。勾选后：0~8 级累计显示「升到 9 级牵绊还差 N 把」；9 级及以上显示「距离牵绊升级还差 N 把」。
          </div>
          <label class="settings-row" title="按「账号 × 模式」各存一份编队：切模式、切账号、重启程序后自动恢复上次的编成与队伍配置。关掉则每次都从当前界面继续，不记忆。">
            <input type="checkbox" v-model="resultSettings.rememberTeamByMode" @change="persistResultSettings" />
            <span>记住每个账号 / 每个模式上次的编队</span>
          </label>
          <div class="text-muted" style="margin:-4px 0 4px">
            「普通 / 戴冠战 / 终章柱子战」各记各的，不同账号也各记各的；编队存在你自己的数据文件里，
            换机器导出个人数据时会一起带走。
          </div>
          <label class="settings-row" title="关掉后切换模式时保留当前计算结果，方便两种模式对照着看；打开则按老规矩清空（结果本来就是按模式算的）。">
            <input type="checkbox" v-model="resultSettings.clearResultsOnModeSwitch" @change="persistResultSettings" />
            <span>切换模式时清空当前计算结果</span>
          </label>
          <label class="settings-row" title="打开后，结果卡里每个礼装格下方会标「可换 N」：列出换成它这一行分数不变的其他 20% 特性礼装，点开就能替换（右上角 ⟲ 恢复）。只在最终结果上算一次，每次计算大约多花 1 秒。">
            <input type="checkbox" v-model="resultSettings.craftAlternatives" @change="persistResultSettings" />
            <span>列出可替换的同分礼装（每次计算约多 1 秒）</span>
          </label>
          <div class="text-muted" style="margin:-4px 0 4px">
            只换礼装、不换人：同分判定是拿整队重算的，所以只在这个模式下才有意义。改完下次计算生效。
          </div>
        </div>
        <div v-if="!isAndroidPlatform() && (settingsSection === 'all' || settingsSection === 'advanced')" class="settings-group-title">高级（仅桌面）</div>
        <div v-if="!isAndroidPlatform() && (settingsSection === 'all' || settingsSection === 'advanced')" class="settings-list">
          <label class="settings-row" title="打开后计算放到独立进程里跑：算得极端大时引擎自己崩掉也不会把界面带走，重试就行。代价是每次计算多几十毫秒启动时间。改完需要重启程序。">
            <input type="checkbox" v-model="engineIsolation" :disabled="engineIsolationBusy" @change="toggleEngineIsolation" />
            <span>计算引擎在独立进程中运行（改完需重启）</span>
          </label>
          <div class="text-muted" style="margin:-4px 0 4px">
            默认关闭 = 与程序共用内存（老行为）。如果计算规模很大、曾经整个程序闪退过，建议打开这一项。
          </div>
          <div class="text-muted">
            当前正在使用：{{ engineIsolationActive ? '独立进程' : '主进程内（默认）' }}
          </div>
          <div class="text-muted" v-if="engineIsolationNote">{{ engineIsolationNote }}</div>
        </div>
        <div v-if="settingsSection === 'all'" class="settings-group-title">结果显示设置（只影响显示）</div>
        <div v-if="settingsSection === 'all' || settingsSection === 'display'" class="settings-list">
          <label class="settings-row">
            <input type="checkbox" v-model="resultSettings.autoExpandFirst" @change="persistResultSettings" />
            <span>计算完成后自动展开第 1 个方案详情</span>
          </label>
          <label class="settings-row">
            <input type="checkbox" v-model="resultSettings.showSearchStats" @change="persistResultSettings" />
            <span>在结果区显示本次搜索统计（档位/耗时/处理组合数）</span>
          </label>
          <label class="settings-row">
            <input type="checkbox" v-model="resultSettings.showBonusFormula" @change="persistResultSettings" />
            <span>在详情里显示成员加成计算式</span>
          </label>
          <label class="settings-row">
            <input type="checkbox" v-model="resultSettings.showServantClass" @change="persistResultSettings" />
            <span>在编队和结果界面显示从者职阶</span>
          </label>
          <label class="settings-row">
            <input type="checkbox" v-model="resultSettings.hideEmptyCraftSlots" @change="persistResultSettings" />
            <span>隐藏空礼装槽</span>
          </label>
          <label class="settings-row">
            <input type="checkbox" v-model="resultSettings.hideSupport" @change="persistResultSettings" />
            <span>隐藏助战位</span>
          </label>
          <label class="settings-row">
            <input type="checkbox" v-model="resultSettings.compareMode" @change="persistResultSettings" />
            <span>开启方案对比模式（结果卡出现勾选框）</span>
          </label>
          <label class="settings-row">
            <span>每页显示数量</span>
            <select v-model.number="resultSettings.pageSize" @change="persistResultSettings">
              <option :value="20">20 条</option>
              <option :value="50">50 条</option>
              <option :value="100">100 条</option>
            </select>
          </label>
        </div>
        <div v-if="settingsSection === 'all' || settingsSection === 'avatar'" class="settings-group-title">从者头像</div>
        <div v-if="settingsSection === 'all' || settingsSection === 'avatar'" class="settings-list">
          <label class="settings-row">
            <span>全局头像阶段</span>
            <select v-model="resultSettings.avatarStage" @change="onAvatarStageChanged">
              <option value="1">第 1 阶段</option>
              <option value="2" :disabled="!avatarExpansionReady()">第 2 阶段</option>
              <option value="3" :disabled="!avatarExpansionReady()">第 3 阶段</option>
              <option value="4" :disabled="!avatarExpansionReady()">第 4 阶段</option>
              <option value="latest" :disabled="!avatarExpansionReady()">最新灵衣</option>
            </select>
          </label>
          <div class="text-muted" style="margin:-4px 0 4px">
            显示在编队、Box、结果等处的从者头像。可以在「从者设置」里单独覆盖；
            「最新灵衣」会跳过简易灵衣，取最新的普通灵衣；没有普通灵衣时显示第 4 阶段。
          </div>
          <div class="text-muted" v-if="!avatarExpansionReady() && !avatarExpansion.downloading">
            要选第 2~4 阶段或最新灵衣，请先下载下面的头像扩展（第 1 阶段已随包提供）。
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:4px">
            <button class="secondary" @click="downloadAvatarExpansion" :disabled="avatarExpansion.downloading">
              {{ avatarExpansion.downloading ? '正在下载…' : '下载全部头像扩展' }}
            </button>
            <button class="secondary" @click="deleteAvatarExpansion" :disabled="avatarExpansion.downloading || avatarExpansion.downloaded <= 0">删除头像扩展</button>
          </div>
          <div class="text-muted">{{ avatarExpansionSummary() }}</div>
          <div class="text-muted" v-if="avatarExpansion.error" style="color:#f0a0a0">{{ avatarExpansion.error }}</div>
          <div class="text-muted">头像扩展包含全部从者的第 1~4 阶段头像与所有灵衣头像（约 60–80 MB）；下载后可删除，个人数据不受影响。</div>
        </div>
        <div v-if="settingsSection === 'all' || settingsSection === 'data'" class="settings-group-title">数据备份与迁移</div>
        <div v-if="settingsSection === 'all' || settingsSection === 'data'" class="settings-list">
          <div class="text-muted">
            账号 / Box / 排除名单 / 冠位名单 / 预设 / 自定义礼装可以导出成一个文件；
            换手机或换电脑时，在新机器上导入这个文件即可。游戏数据（从者、礼装）不包含在里面。
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">
            <button class="secondary" @click="exportPersonalData" :disabled="personalImportBusy">导出个人数据</button>
            <button class="secondary" @click="triggerPersonalImport" :disabled="personalImportBusy">导入个人数据</button>
          </div>
          <input ref="personalImportInput" type="file" accept=".json,application/json" style="display:none" @change="onPersonalImportFile" />
          <div class="text-muted" v-if="personalImportBusy">正在导入，请不要关闭窗口…</div>
        </div>
        <div v-if="diagLogAvailable() && (settingsSection === 'all' || settingsSection === 'diag')" style="margin-top:16px;border-top:1px solid rgba(255,255,255,.12);padding-top:12px">
          <h4 style="margin:0 0 8px">诊断日志</h4>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <button class="secondary" @click="loadDiagnosticLog">读取</button>
            <button class="secondary" @click="copyDiagnosticLog" :disabled="!diagLogText">复制全部</button>
            <button class="secondary" @click="clearDiagnosticLog" :disabled="!diagLogText">清空</button>
            <span style="opacity:.75;font-size:12px">{{ diagLogNote || (diagLogLines ? '共 ' + diagLogLines + ' 行（只在本机，不会上传）' : (diagLogLoaded ? '日志是空的（暂时没有记录）' : '程序出错时这里会有记录')) }}</span>
          </div>
          <pre v-if="diagLogText" style="max-height:200px;overflow:auto;white-space:pre-wrap;font-size:12px;background:rgba(0,0,0,.28);padding:8px;border-radius:6px;margin:10px 0 0">{{ diagLogText }}</pre>
        </div>
        <div style="display:flex;justify-content:flex-end;margin-top:14px">
          <button class="primary" @click="closeSettings">完成</button>
        </div>
      </div>
    </div>

    <!-- 使用说明（应用内阅读：左侧目录 + 右侧正文；内容来自 使用说明.txt） -->
    <div v-if="manualVisible" class="modal-mask" @click.self="closeManual">
      <div class="modal-panel manual-panel">
        <button class="secondary manual-close" @click="closeManual" title="关闭">✕</button>
        <div class="manual-body">
          <nav class="manual-toc">
            <button
              v-for="(sec, i) in manualSections"
              :key="i"
              :class="{ active: manualActive === i }"
              @click="gotoManualSection(i)"
            >{{ sec.title }}</button>
          </nav>
          <div class="manual-content" ref="manualContent">
            <section v-for="(sec, i) in manualSections" :key="i" :data-sec="i">
              <h3>{{ sec.title }}</h3>
              <template v-for="(b, j) in sec.blocks" :key="j">
                <p v-if="b.kind === 'gap'" class="manual-gap"></p>
                <p
                  v-else
                  :class="b.kind === 'sub' ? 'manual-sub' : (b.kind === 'bullet' ? 'manual-li d' + b.depth : 'manual-p')"
                  v-html="manualInlineHtml(b.text)"
                ></p>
              </template>
            </section>
          </div>
        </div>
      </div>
    </div>

    <!-- 方案对比 -->
    <div v-if="compareVisible" class="modal-mask" @click.self="closeCompare">
      <div class="modal-panel compare-panel">
        <div class="overlay-head">
          <h2>方案对比（{{ compareResults.length }}）</h2>
          <button class="secondary" @click="closeCompare">✕</button>
        </div>
        <div class="compare-scroll">
          <table class="compare-table">
            <thead>
              <tr>
                <th>项目</th>
                <th v-for="r in compareResults" :key="r.rank">方案 #{{ r.rank }}</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>总倍率</td>
                <td v-for="r in compareResults" :key="'mult-' + r.rank">x{{ Number(r.totalMultiplier).toFixed(3) }}</td>
              </tr>
              <tr>
                <td>预计牵绊</td>
                <td v-for="r in compareResults" :key="'bp-' + r.rank">{{ r.totalBondPoints ? formatBondNumber(r.totalBondPoints) : "—" }}</td>
              </tr>
              <tr>
                <td>Cost</td>
                <td v-for="r in compareResults" :key="'cost-' + r.rank">{{ resultCostUsed(r) }}/{{ costLimit }}</td>
              </tr>
              <tr>
                <td>队伍</td>
                <td v-for="r in compareResults" :key="'team-' + r.rank">
                  <div v-for="m in visibleResultTeam(r)" :key="m.position" class="compare-member">
                    <div class="compare-member-name">{{ positionLabel(m.position) }}：{{ m.isSupport ? '助战 ' : '' }}{{ resultMemberName(m) }}</div>
                    <div class="text-muted compare-member-craft">{{ memberCraftsText(m) }}</div>
                    <div v-if="!m.isSupport" class="text-muted">x{{ Number(m.bonusDetail?.totalMultiplier || 0).toFixed(3) }}</div>
                  </div>
                </td>
              </tr>
              <tr>
                <td>特性覆盖</td>
                <td v-for="r in compareResults" :key="'trait-' + r.rank">
                  <span v-if="displayedTraitCoverage(r).length">{{ traitCoverageText(r) }}</span>
                  <span v-else class="text-muted">—</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- 悬停提示 -->
    <div v-if="hover.visible" class="hover-tip" :style="{ left: hover.x + 'px', top: hover.y + 'px' }">{{ hover.text }}</div>

    <!-- 右键菜单 -->
    <div v-if="contextMenu.visible" class="context-menu" :style="{ left: contextMenu.x + 'px', top: contextMenu.y + 'px' }" @click.stop>
      <template v-if="contextMenu.target === 'box'">
        <div class="ctx-item" @click="ctxDetail">⚙️ 从者设置</div>
        <div class="ctx-item" @click="ctxServantAttr">🔍 从者属性</div>
      </template>
      <template v-else-if="contextMenu.target === 'overlay-servant'">
        <div class="ctx-item" @click="ctxOverlayServantDetail">⚙️ 从者设置</div>
        <div class="ctx-item" @click="ctxOverlayServantAttr">🔍 从者属性</div>
      </template>
      <template v-else-if="contextMenu.target === 'result-servant'">
        <div class="ctx-item" @click="ctxSimpleExclude">🚫 简易排除</div>
        <div class="ctx-item" @click="ctxResultServantDetail">⚙️ 从者设置</div>
        <div class="ctx-item" @click="ctxResultInfo">ℹ️ 查看属性</div>
      </template>
      <template v-else-if="contextMenu.target === 'result-craft'">
        <div class="ctx-item" @click="ctxResultInfo">ℹ️ 查看信息</div>
      </template>
      <template v-else-if="contextMenu.target === 'verification-mode'">
        <div class="ctx-item" @click="setVerificationMode('repro')">
          {{ verificationMode === 'repro' ? '✅ ' : '' }}复现模式（默认，串较短）
        </div>
        <div class="ctx-item" @click="setVerificationMode('full')">
          {{ verificationMode === 'full' ? '✅ ' : '' }}完整模式（全量静态数据）
        </div>
      </template>
      <template v-else-if="contextMenu.target === 'craft-setting'">
        <div class="ctx-item" @click="ctxToggleCraftParticipation">
          {{ craftForMenu && isCraftParticipating(craftForMenu) ? '✅ ' : '' }}参与自动搜索
        </div>
        <div v-if="craftForMenu && hasGenericCraftLimit(craftForMenu)" class="ctx-item" @click="ctxOpenCraftLimit">
          ⚙️ 自动搜索布置上限…
        </div>
      </template>
      <template v-else-if="contextMenu.target === 'feedback-mode'">
        <div class="ctx-item" @click="setFeedbackMode('brief')">
          {{ resultSettings.feedbackMode === 'brief' ? '✅ ' : '' }}简短模式（只含选中方案）
        </div>
        <div class="ctx-item" @click="setFeedbackMode('full')">
          {{ resultSettings.feedbackMode === 'full' ? '✅ ' : '' }}完整模式（含 Box、礼装池、固定配置）
        </div>
      </template>
      <template v-else>
        <div v-if="contextMenu.target === 'servant' && contextMenu.slotIndex !== null && slots[contextMenu.slotIndex].servantId !== null" class="ctx-item" @click="ctxDetail">⚙️ 从者设置</div>
        <div v-if="contextMenu.target === 'servant' && contextMenu.slotIndex !== null && slots[contextMenu.slotIndex].servantId !== null" class="ctx-item" @click="ctxServantAttr">🔍 从者属性</div>
        <div v-if="crownModeOn && contextMenu.target === 'servant' && contextMenu.slotIndex !== null" class="ctx-item" @click="ctxCrown">
          {{ slots[contextMenu.slotIndex].isCrown ? '✴️ 取消冠位从者位' : '✴️ 设为冠位从者位' }}
        </div>
        <div class="ctx-item" @click="ctxSupport">
          {{ contextMenu.slotIndex !== null && slots[contextMenu.slotIndex].isSupport ? '取消助战' : '设为助战' }}
        </div>
        <div class="ctx-item" @click="ctxReplace">✏️ 更换{{ contextMenu.target === 'craft' && contextMenu.craftIndex === 1 ? '第二礼装' : '' }}</div>
        <div class="ctx-item" @click="ctxClear">🗑️ 清空{{ contextMenu.target === 'servant' ? '从者+礼装' : (contextMenu.craftIndex === 1 ? '第二礼装' : '礼装') }}</div>
      </template>
    </div>

    <!-- 通用礼装：自动搜索布置上限（右键菜单 →「自动搜索布置上限…」） -->
    <div v-if="craftLimitDialog.visible" class="modal-mask" @click.self="closeCraftLimitDialog">
      <div class="modal-panel" style="width:380px;max-width:92vw" @click.stop>
        <div class="overlay-head">
          <h2>自动搜索布置上限</h2>
          <button class="secondary" @click="closeCraftLimitDialog">✕</button>
        </div>
        <div class="field">
          <label>{{ craftLimitDialog.craftName }}</label>
          <p class="text-muted" style="margin:0 0 8px">
            自动搜索时同一张最多放几份（0 ~ {{ craftLimitDialog.max }}）；手动放到槽位上的礼装不受这个上限限制。
          </p>
          <input type="number" min="0" :max="craftLimitDialog.max" step="1" v-model.number="craftLimitDialog.value" />
          <div v-if="craftLimitDialog.error" class="text-muted" style="color:var(--danger);margin-top:4px">{{ craftLimitDialog.error }}</div>
        </div>
        <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:6px">
          <button class="secondary" @click="closeCraftLimitDialog">取消</button>
          <button class="primary" @click="saveCraftLimitDialog">保存</button>
        </div>
      </div>
    </div>
  </div>
  `,
};

const ProgressBar = {
  props: ["visible", "message"],
  template: `
    <div v-if="visible" class="progress-wrap">
      <div class="progress-bar"><div></div></div>
      <div class="text-muted" style="margin-top:4px">{{ message || '计算中...' }}</div>
    </div>
  `,
};

/**
 * 职阶筛选弹窗（2026-12-23）：替代原先的三个“职阶”下拉（选择从者 / Box 管理 / 排除管理）。
 * 图标两态：选中金卡、未选中铜卡（没有 hover 样式变化，也没有文字标签）。
 * 点开后可多选；空数组 = 全部职阶；EX1 / EX2 是快捷组（勾上 / 取消组内四个职阶）。
 */
const ClassFilterMenu = {
  name: "ClassFilterMenu",
  props: { modelValue: { type: Array, default: () => [] } },
  emits: ["update:modelValue"],
  data() { return { open: false, popStyle: {} }; },
  computed: {
    selected() { return Array.isArray(this.modelValue) ? this.modelValue : []; },
    classList() { return CLASSES; },
    label() { return this.selected.length ? "已选 " + this.selected.length + " 个职阶" : "全部职阶"; },
    allOn() { return this.selected.length === 0; },
  },
  methods: {
    iconSrc(key, on) { return "./assets/class-icons/" + (on ? "gold" : "bronze") + "-" + key + ".png"; },
    isOn(c) { return this.selected.includes(c); },
    groupOn(g) { return CLASS_FILTER_EX_GROUPS[g].every((c) => this.selected.includes(c)); },
    setSelected(list) { this.$emit("update:modelValue", list); },
    toggleOpen() {
      this.open = !this.open;
      if (!this.open) { this.popStyle = {}; return; }
      this.$nextTick(() => this.positionPopover());
    },
    // 浮层固定到视口，避免被弹窗的滚动容器裁掉；上下放不下时翻到按钮上方，左右夹进窗口。
    positionPopover() {
      if (!this.open) return;
      const trigger = this.$refs.trigger;
      const pop = this.$refs.popover;
      if (!trigger || !pop) return;
      const r = trigger.getBoundingClientRect();
      const edge = 8;
      const gap = 6;
      const vw = document.documentElement.clientWidth;
      const vh = document.documentElement.clientHeight;
      const left = Math.min(Math.max(edge, r.left), Math.max(edge, vw - pop.offsetWidth - edge));
      let top = r.bottom + gap;
      if (top + pop.offsetHeight > vh - edge) {
        const above = r.top - gap - pop.offsetHeight;
        top = above >= edge ? above : Math.max(edge, vh - pop.offsetHeight - edge);
      }
      const next = { left: left + "px", top: top + "px" };
      if (this.popStyle.left !== next.left || this.popStyle.top !== next.top) this.popStyle = next;
    },
    onViewportChange() { if (this.open) this.positionPopover(); },
    close() { this.open = false; this.popStyle = {}; },
    clearClasses() { this.setSelected([]); },
    toggleClass(c) {
      const set = new Set(this.selected);
      if (set.has(c)) set.delete(c); else set.add(c);
      this.setSelected(CLASSES.filter((x) => set.has(x)));
    },
    toggleGroup(g) {
      const group = CLASS_FILTER_EX_GROUPS[g];
      const set = new Set(this.selected);
      if (group.every((c) => set.has(c))) group.forEach((c) => set.delete(c));
      else group.forEach((c) => set.add(c));
      this.setSelected(CLASSES.filter((x) => set.has(x)));
    },
    onDocClick(e) { if (this.open && this.$el && !this.$el.contains(e.target)) this.close(); },
    // 右键（contextmenu）前先由 pointerdown 收起浮层，再打开从者右键菜单。
    onDocPointerDown(e) { if (this.open && this.$el && !this.$el.contains(e.target)) this.close(); },
    onDocKeydown(e) { if (e.key === "Escape") this.close(); },
  },
  mounted() {
    document.addEventListener("click", this.onDocClick);
    document.addEventListener("pointerdown", this.onDocPointerDown);
    document.addEventListener("keydown", this.onDocKeydown);
    window.addEventListener("resize", this.onViewportChange);
    document.addEventListener("scroll", this.onViewportChange, true);
  },
  // 选择职阶后候选列表会变长/变短，弹窗本身重新居中 ⇒ 按钮会移动，浮层要跟着重新定位。
  updated() { if (this.open) this.positionPopover(); },
  beforeUnmount() {
    document.removeEventListener("click", this.onDocClick);
    document.removeEventListener("pointerdown", this.onDocPointerDown);
    document.removeEventListener("keydown", this.onDocKeydown);
    window.removeEventListener("resize", this.onViewportChange);
    document.removeEventListener("scroll", this.onViewportChange, true);
  },
  template: `
    <div class="class-filter">
      <button ref="trigger" type="button" class="class-filter-trigger" :aria-expanded="open ? 'true' : 'false'" aria-haspopup="true" @click="toggleOpen">
        <span>{{ label }}</span>
        <span class="class-filter-caret" aria-hidden="true"></span>
      </button>
      <div v-if="open" ref="popover" class="class-filter-popover" :style="popStyle">
        <div class="class-filter-grid">
          <button type="button" class="class-filter-icon" :aria-pressed="allOn ? 'true' : 'false'" aria-label="全部职阶" @click="clearClasses">
            <img :src="iconSrc('all', allOn)" alt="" />
          </button>
          <button v-for="c in classList" :key="c" type="button" class="class-filter-icon" :aria-pressed="isOn(c) ? 'true' : 'false'" :aria-label="c" @click="toggleClass(c)">
            <img :src="iconSrc(c, isOn(c))" alt="" />
          </button>
          <button type="button" class="class-filter-icon" :aria-pressed="groupOn('ex1') ? 'true' : 'false'" aria-label="EX1（尺仇月盾）" @click="toggleGroup('ex1')">
            <img :src="iconSrc('ex1', groupOn('ex1'))" alt="" />
          </button>
          <button type="button" class="class-filter-icon" :aria-pressed="groupOn('ex2') ? 'true' : 'false'" aria-label="EX2（他外伪兽）" @click="toggleGroup('ex2')">
            <img :src="iconSrc('ex2', groupOn('ex2'))" alt="" />
          </button>
        </div>
      </div>
    </div>
  `,
};

App.components = { ProgressBar, ClassFilterMenu };
App.computed.stageOptions = () => STAGES;
App.computed.classOptions = () => CLASSES;

createApp(App).mount("#app");
