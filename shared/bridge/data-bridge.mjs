/**
 * 桥接层（界面 ↔ 宿主）的**共用语义**
 *
 * 用途：把 `window.fgo.*` 那 36 个方法里"平台无关的那部分语义"集中到这里，
 * 让 Windows（Electron ipc-handlers）与安卓（WebView boot）**共用同一份实现**，避免分叉。
 *
 * 语义来源：v0.1.10 的 main/ipc-handlers.js（阶段 5 抽出，逐行等价）。
 * 各平台的差异只在这三处，通过 `platform` 参数注入：
 *   1. getAppInfo 里的 appRoot / dbPath / version / platform 等平台字段
 *   2. 活动加成表（桌面读 db 同目录的 event_bond_bonus.json；安卓随包或返回空）
 *   3. 剪贴板、引擎、进度事件（不在本模块，属平台能力）
 *
 * 契约文档：shared/contracts/bridge-surface.md（v1）
 */

export function createDataBridge({ domain, platform = {} }) {
  const { meta, accounts, box, exclusions, crown, customCrafts, teams, staticData, backup } = domain;

  const P = {
    appRoot: platform.appRoot ?? null,
    dbPath: platform.dbPath ?? null,
    version: platform.version ?? "",
    platformName: platform.platformName ?? "unknown",
    getEventBondBonuses: platform.getEventBondBonuses || (() => []),
  };

  return {
    // ---------------- 应用信息 ----------------
    getAppInfo: () => ({
      appRoot: P.appRoot,
      dbPath: P.dbPath,
      version: P.version,
      platform: P.platformName,
      dataUpdatedAt: meta.getMetaValue("updated_at"),
      dataRegion: meta.getMetaValue("data_region"),
      serverRegion: meta.getServerRegion(),
      cnUnavailableBondCeIds: meta.getCnUnavailableBondCeIds(),
      cnUnavailableServantIds: meta.getCnUnavailableServantIds(),
      genericParticipatingCraftIds: meta.getGenericBondParticipation(),
      genericCraftLimits: meta.getGenericBondLimits(),
      nonParticipatingCraftIds: meta.getNonParticipatingCraftIds(),
      activeAccount: accounts.getActiveAccount(),
    }),

    // ---------------- 多账号 ----------------
    listAccounts: () => accounts.listAccounts(),
    createAccount: (payload = {}) => accounts.createAccount(payload.name, { copyFromId: payload.copyFromId }),
    renameAccount: (payload = {}) => accounts.renameAccount(payload.id, payload.name),
    duplicateAccount: (payload = {}) => accounts.duplicateAccount(payload.id, payload.name),
    deleteAccount: (id) => accounts.deleteAccount(id),
    setActiveAccount: (id) => accounts.setActiveAccount(id),

    // ---------------- 设置 ----------------
    setServerRegion: (region) => {
      // 与领域层一致：正常返回值原样透传（调用方不读它，界面只关心随后的重新加载）
      return meta.setServerRegion(region === "cn" ? "cn" : "jp");
    },
    setGenericBondParticipation: (ids) => {
      meta.setGenericBondParticipation(ids || []);
      return meta.getGenericBondParticipation();
    },
    setGenericBondLimits: (limits) => {
      meta.setGenericBondLimits(limits || {});
      return meta.getGenericBondLimits();
    },
    setNonParticipatingCraftIds: (ids) => {
      meta.setNonParticipatingCraftIds(ids || []);
      return meta.getNonParticipatingCraftIds();
    },

    // ---------------- 静态数据 ----------------
    // 注意：界面调用 listServants() 时可能不传区服 → 用当前设置的区服（与旧 ipc-handlers 一致）
    listServants: (region) => staticData.listServants(region || meta.getServerRegion()),
    getServant: (servantId) => staticData.getServant(servantId),
    getStageTraits: (servantId, stage, region) => staticData.getStageTraits(servantId, stage, region),
    getAllStageTraits: (servantId, region) => staticData.getAllStageTraits(servantId, region),
    getCostumeNames: () => staticData.getCostumeNames(),
    getCostumeKinds: () => staticData.getCostumeKinds(),
    listBondCrafts: () => staticData.listCrafts(true),
    listAllCrafts: () => staticData.listCrafts(false),
    getEventBondBonuses: () => P.getEventBondBonuses(),

    // ---------------- Box ----------------
    getUserBox: (accountId) => box.getUserBox(accountId),
    saveUserBox: (entries, accountId) => box.saveUserBox(entries, accountId),
    resetUserBox: (accountId) => box.resetUserBox(accountId),
    importCapture: (content, accountId) => box.importCaptureContent(content, accountId),

    // ---------------- 排除名单 ----------------
    getExclusions: (accountId) => exclusions.getExclusions(accountId),
    saveExclusions: (list, accountId) => exclusions.saveExclusions(list || {}, accountId),

    // ---------------- 冠位名单 ----------------
    // 只是 id 列表：默认冠位 / 保送进池 / 一致性提示都由界面用，引擎不读它。
    // 两套：crown = 戴冠战 / 冠位名代战（EX 上限 4）；pillar = 终章柱子战（EX 上限 2）
    getCrownServants: (accountId) => crown.getCrownServants(accountId),
    saveCrownServants: (list, accountId) => crown.saveCrownServants(list || [], accountId),
    getPillarCrownServants: (accountId) => crown.getPillarCrownServants(accountId),
    savePillarCrownServants: (list, accountId) => crown.savePillarCrownServants(list || [], accountId),

    // ---------------- 自定义礼装 ----------------
    listCustomCrafts: () => customCrafts.listCustomCrafts(),
    saveCustomCrafts: (items) => customCrafts.saveCustomCrafts(items || []),

    // ---------------- 终章柱子战冻结快照（2026-12-05） ----------------
    // 柱子战的从者/礼装连数值一起冻结：旧库没有快照表时内部退回主表
    listPillarServants: () => staticData.listPillarServants(),
    listPillarCrafts: (bondOnly) => staticData.listPillarCrafts(Boolean(bondOnly)),

    // ---------------- 队伍预设 ----------------
    listUserTeams: () => teams.listUserTeams(),
    saveUserTeam: (team) => teams.saveUserTeam(team),
    // 只改名字（不动配置与挂着的计算结果）
    renameUserTeam: (id, name) => teams.renameUserTeam(id, name),
    deleteUserTeam: (id) => teams.deleteUserTeam(id),
    // 预设挂着的计算结果（「保存计算结果」需求）：列表只带摘要，正文按需取
    getUserTeamResult: (teamId) => teams.getUserTeamResult(teamId),
    saveUserTeamResult: (payload) => teams.saveUserTeamResult(payload || {}),
    deleteUserTeamResult: (teamId) => teams.deleteUserTeamResult(teamId),
    // 编队记忆（v0.3.8）：按「账号 × 模式」自动记住当前编成，切模式 / 切账号 / 重启后恢复
    getTeamMemory: (accountId, mode) => teams.getTeamMemory(accountId, mode),
    saveTeamMemory: (payload) => teams.saveTeamMemory(payload || {}),

    // ---------------- 个人数据导出 / 导入（跨端迁移，v0.3.8） ----------------
    // 导出只读：返回 JSON 文本 + 各表行数 + 建议文件名，界面自己用 saveTextFile 落盘
    exportPersonalData: () => backup.exportPersonalData({ appVersion: P.version }),
    // 导入是**整份替换**：宿主在调用前备份当前个人库（桌面 ipc-handlers / 安卓 boot.js）
    importPersonalData: (text) => backup.importPersonalData(text),
  };
}

/** 会改数据的桥接方法名（宿主据此决定是否持久化 / 是否需要事务） */
export const WRITE_METHODS = new Set([
  "createAccount",
  "renameAccount",
  "duplicateAccount",
  "deleteAccount",
  "setActiveAccount",
  "setServerRegion",
  "setGenericBondParticipation",
  "setGenericBondLimits",
  "setNonParticipatingCraftIds",
  "saveUserBox",
  "resetUserBox",
  "importCapture",
  "saveExclusions",
  "saveCrownServants",
  "savePillarCrownServants",
  "saveCustomCrafts",
  "saveUserTeam",
  "renameUserTeam",
  "deleteUserTeam",
  "saveUserTeamResult",
  "deleteUserTeamResult",
  // 整份替换个人数据（导入后必须落盘）
  "importPersonalData",
  // 编队记忆
  "saveTeamMemory",
]);

/**
 * 全部「数据方法」的名字（各平台据此注册通道 / 装代理，避免清单分叉）。
 *
 * 直接由 createDataBridge 的真实返回值推导 —— 加了方法就自动进清单，
 * 不存在"实现加了、清单忘了"的情况（这类分叉以前出过事：活动牵绊表在安卓端漏了）。
 */
const STUB_DOMAIN = {
  meta: {},
  accounts: {},
  box: {},
  exclusions: {},
  crown: {},
  customCrafts: {},
  teams: {},
  staticData: {},
  backup: {},
};
export const BRIDGE_METHOD_NAMES = Object.freeze(
  Object.keys(createDataBridge({ domain: STUB_DOMAIN }))
);
