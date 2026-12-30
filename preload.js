"use strict";

const { contextBridge, ipcRenderer } = require("electron");

// Electron IPC 使用 structured clone；Vue 的 reactive Proxy 无法被克隆。
// 所有从 renderer 传入主进程的参数统一先转成普通 JSON 数据再发送。
function toPlain(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

// ---------------------------------------------------------------------------
// 数据方法：与共用桥接层 shared/bridge/data-bridge.mjs 的 BRIDGE_METHOD_NAMES 一一对应，
// 通道名统一是 data:<方法名>。清单一致性由 `npm run test:contracts` 的 surface 套件核对
// （安卓端同一份清单在 platforms/android/web-host/boot.js）。
// ---------------------------------------------------------------------------
const DATA_METHODS = [
  "getAppInfo",
  "setServerRegion",
  "setGenericBondParticipation",
  "setGenericBondLimits",
  "setNonParticipatingCraftIds",
  "getCostumeNames",
  "getCostumeKinds",
  "listServants",
  "getServant",
  "getStageTraits",
  "getAllStageTraits",
  "listBondCrafts",
  "listAllCrafts",
  "getUserBox",
  "saveUserBox",
  "resetUserBox",
  "importCapture",
  "getExclusions",
  "saveExclusions",
  "getCrownServants",
  "saveCrownServants",
  "getPillarCrownServants",
  "savePillarCrownServants",
  "listCustomCrafts",
  "saveCustomCrafts",
  "listPillarServants",
  "listPillarCrafts",
  "listUserTeams",
  "saveUserTeam",
  "renameUserTeam",
  "deleteUserTeam",
  "getUserTeamResult",
  "saveUserTeamResult",
  "deleteUserTeamResult",
  "exportPersonalData",
  "importPersonalData",
  "getTeamMemory",
  "saveTeamMemory",
  "getEventBondBonuses",
  "listAccounts",
  "createAccount",
  "renameAccount",
  "duplicateAccount",
  "deleteAccount",
  "setActiveAccount",
];

const dataApi = {};
for (const name of DATA_METHODS) {
  dataApi[name] = (...args) => ipcRenderer.invoke(`data:${name}`, ...args.map(toPlain));
}

contextBridge.exposeInMainWorld("fgo", {
  ...dataApi,

  // 平台能力（各平台自己实现；清单见 shared/bridge/surface.mjs）
  calculate: (payload) => ipcRenderer.invoke("engine:calculate", toPlain(payload)),
  checkDataUpdate: () => ipcRenderer.invoke("engine:check"),
  updateData: () => ipcRenderer.invoke("engine:update"),
  resetStaticData: () => ipcRenderer.invoke("db:reset-static"),
  cancelEngine: () => ipcRenderer.invoke("engine:cancel"),
  copyText: (text) => ipcRenderer.invoke("clipboard:write", toPlain(text)),
  ensureAvatars: () => ipcRenderer.invoke("avatars:ensure"),
  getAvatarData: (id, variant) => ipcRenderer.invoke("avatars:data", toPlain(id), toPlain(variant)),
  getAvatarExpansionStatus: () => ipcRenderer.invoke("avatars:expansion-status"),
  downloadAvatarExpansion: () => ipcRenderer.invoke("avatars:expansion-download"),
  deleteAvatarExpansion: () => ipcRenderer.invoke("avatars:expansion-delete"),
  getCraftFaceData: (id) => ipcRenderer.invoke("craftfaces:data", toPlain(id)),
  getDiagnosticLog: () => ipcRenderer.invoke("log:read"),
  clearDiagnosticLog: () => ipcRenderer.invoke("log:clear"),
  checkAppUpdate: () => ipcRenderer.invoke("app:check-update"),
  getChangelog: () => ipcRenderer.invoke("app:get-changelog"),
  // 引擎外壳（高级设置，需重启）
  getEngineIsolation: () => ipcRenderer.invoke("engine:isolation-get"),
  setEngineIsolation: (enabled) => ipcRenderer.invoke("engine:isolation-set", Boolean(enabled)),
  openExternal: (url) => ipcRenderer.invoke("app:open-external", toPlain(url)),
  /** 导出文本文件（保存对话框）→ { ok, path } / { ok:false, canceled } */
  saveTextFile: (payload) => ipcRenderer.invoke("file:save-text", toPlain(payload)),

  // 主进程推送事件
  onEngineProgress: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on("engine-progress", listener);
    return () => ipcRenderer.removeListener("engine-progress", listener);
  },
  onMenuAction: (callback) => {
    const channels = ["menu:settings", "menu:manual", "menu:version", "menu:update-data", "menu:reset-database"];
    const listeners = channels.map((channel) => {
      const listener = (_event, data) => callback(Object.assign({}, data || {}, { channel }));
      ipcRenderer.on(channel, listener);
      return [channel, listener];
    });
    return () => {
      for (const [channel, listener] of listeners) {
        ipcRenderer.removeListener(channel, listener);
      }
    };
  },
});
