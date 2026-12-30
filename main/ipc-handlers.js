"use strict";

const { ipcMain, BrowserWindow, clipboard, app, shell } = require("electron");
const fs = require("fs");
const path = require("path");
const database = require("./database");
const appUpdate = require("./app-update-check");
const { createEngine } = require("./engine-factory");
const engineConfig = require("./engine-config");
const { getAppRoot, getDbPath, getGameDbPath } = require("./paths");
const { resetStaticData } = require("./db-reset");
const { diagLog, tailOf, readDiagLog, clearDiagLog } = require("./diag-log");
const avatars = require("./avatars");
const craftFaces = require("./craft-faces");
const { createDataBridge, BRIDGE_METHOD_NAMES } = require("../shared/bridge/data-bridge.mjs");

let activeEngine = null;
// 超级模式当前这次计算的"停止文件"路径（普通计算为 null）
let activeStopFile = null;

function stopActiveEngine() {
  if (activeEngine) {
    activeEngine.stop();
    activeEngine = null;
  }
}

/**
 * 超级模式的"停止"：不杀进程，而是写一个停止文件。
 * 引擎在自己的循环里发现它出现，就把当前搜索收尾、排序、返回已经算出来的结果
 * （`status: "partial"`）—— 用户点停止不再白算一场。
 */
function requestStopActiveEngine() {
  if (!activeEngine || !activeStopFile) return false;
  try {
    fs.writeFileSync(activeStopFile, "1");
    return true;
  } catch (err) {
    diagLog(`写停止文件失败：${(err && err.message) || err}`);
    return false;
  }
}

function superStopFilePath() {
  return path.join(app.getPath("userData"), "super-stop.flag");
}

/** 引擎失败时记日志：错误信息 + 引擎输出尾部（用户反馈时能看到真正原因） */
function logEngineFailure(what, err, engine) {
  const message = (err && err.message) || String(err);
  const tail = engine ? engine.stderrTail : "";
  diagLog(`${what}失败：${message}${tail ? `\n--- 引擎输出尾部 ---\n${tailOf(tail)}` : ""}`);
}

/** 运行时补齐缺失头像：失败只提示，绝不打断更新数据 */
async function backfillAvatars(event) {
  try {
    const result = await avatars.ensureAvatars({
      onProgress: (done, total) => sendProgress(event, `正在补齐缺失头像 ${done}/${total}`),
    });
    if (result.fetched) sendProgress(event, `已补齐缺失头像 ${result.fetched} 张`);
    if (result.failed.length) {
      sendProgress(event, `有 ${result.failed.length} 张头像没下到（不影响使用）`);
    }
    return result;
  } catch (err) {
    diagLog(`补齐缺失头像流程出错：${(err && err.message) || err}`);
    return null;
  }
}

function sendProgress(event, text) {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win && !win.isDestroyed()) {
    win.webContents.send("engine-progress", { message: text, timestamp: Date.now() });
  }
}

// ---------------------------------------------------------------------------
// 数据方法：统一交给共用桥接层（与安卓同一份语义）
//   实现见 shared/bridge/data-bridge.mjs，名字来自 BRIDGE_METHOD_NAMES（由实现推导，不会走偏）
//   平台差异只通过 platform 参数注入（路径 / 版本 / 区服无关的那点东西）
// ---------------------------------------------------------------------------

/** 平台字段注入：桌面能提供的那些（安卓对应 boot.js 里的 platform 对象） */
function desktopPlatform() {
  return {
    appRoot: getAppRoot(),
    dbPath: getDbPath(),
    version: require("../package.json").version,
    platformName: process.platform === "win32" ? "windows" : process.platform,
    getEventBondBonuses: () => database.getEventBondBonuses(getDbPath()),
  };
}

/**
 * 纯静态数据读取：只读「更新数据」建好的表，不必每次跑一遍建表检查（省几十毫秒）
 * 其余方法照旧先 ensureSchema（含坏库自愈 / 旧结构迁移）。
 */
const SKIP_SCHEMA_METHODS = new Set([
  "listServants",
  "getServant",
  "getStageTraits",
  "getAllStageTraits",
  "getCostumeNames",
  "getCostumeKinds",
  "listBondCrafts",
  "listAllCrafts",
  "getEventBondBonuses",
]);

/**
 * 导入个人数据前先备份当前个人库（db/backup/personal-before-import-*.db）。
 * 失败只记日志：导入本身有事务保护，不会写一半。
 */
function backupPersonalDbBeforeImport() {
  const dbPath = getDbPath();
  try {
    const db = database.open(dbPath, { attachGame: false });
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }
    const dir = path.join(path.dirname(dbPath), "backup");
    // 备份目录位置被同名文件占住时先改名让位（同 runtime-db 的 ensureDir，踩过 EEXIST）
    try {
      if (!fs.statSync(dir).isDirectory()) fs.renameSync(dir, `${dir}-file-${Date.now()}`);
    } catch (_) {
      /* 不存在 */
    }
    fs.mkdirSync(dir, { recursive: true });
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    const stamp =
      `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
      `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    fs.copyFileSync(dbPath, path.join(dir, `personal-before-import-${stamp}.db`));
  } catch (err) {
    console.warn("[ipc] 导入前备份个人库失败（继续导入）：", (err && err.message) || err);
  }
}

/** 每次调用开一次库（与重构前一致）：打开 → 建表 → 跑桥接方法 → 关库 */
async function withDataBridge(name, run) {
  // 导入个人数据是「整份替换」：调用前先留一份当前库，导错了还能换回来
  if (name === "importPersonalData") backupPersonalDbBeforeImport();
  const db = database.open(getDbPath());
  try {
    if (!SKIP_SCHEMA_METHODS.has(name)) database.ensureSchema(db);
    const bridge = createDataBridge({ domain: database.getDomain(db), platform: desktopPlatform() });
    // await：桥接方法里可能有异步（例如读活动牵绊表），要等它完成再关库
    return await run(bridge);
  } finally {
    try {
      db.close();
    } catch (_) {
      /* ignore */
    }
  }
}

/** 注册数据方法通道：data:<方法名>（与 preload.js 里的调用名一一对应） */
function registerDataChannels() {
  for (const name of BRIDGE_METHOD_NAMES) {
    ipcMain.handle(`data:${name}`, async (_event, ...args) =>
      withDataBridge(name, (bridge) => bridge[name](...args))
    );
  }
}

function registerIpcHandlers() {
  registerDataChannels();

  // ---------------- 平台能力：剪贴板 ----------------
  ipcMain.handle("clipboard:write", (_e, text) => {
    clipboard.writeText(String(text ?? ""));
    return { ok: true };
  });

  // ---------------- 平台能力：诊断日志（界面「诊断日志」面板） ----------------
  ipcMain.handle("log:read", () => readDiagLog());
  ipcMain.handle("log:clear", () => clearDiagLog());

  // ---------------- 引擎外壳（高级设置，需重启生效） ----------------
  ipcMain.handle("engine:isolation-get", () => engineConfig.getEngineIsolation());
  ipcMain.handle("engine:isolation-set", (_event, enabled) =>
    engineConfig.setEngineIsolated(Boolean(enabled))
  );

  // ---------------- 检查软件更新（只查版本号，不下载、不安装） ----------------
  ipcMain.handle("app:check-update", async () => {
    try {
      const result = await appUpdate.checkAppUpdate();
      diagLog(
        `检查软件更新：current=${result.current} latest=${result.latest || "?"} ` +
          `source=${(result.source && result.source.label) || "无"} hasUpdate=${result.hasUpdate}`
      );
      return result;
    } catch (err) {
      const message = (err && err.message) || String(err);
      diagLog(`检查软件更新失败：${message}`);
      return { ok: false, current: "", message, checks: [] };
    }
  });

  // 更新日志：从 GitHub Releases 取最近 20 个版本的更新说明（去掉下载/校验等尾部杂项）
  ipcMain.handle("app:get-changelog", async () => {
    const result = await appUpdate.getChangelog();
    diagLog(
      result.ok
        ? `读取更新日志：${(result.releases || []).length} 个版本`
        : `读取更新日志失败：${result.message || "未知原因"}`
    );
    return result;
  });

  // 用系统浏览器打开链接（只放行白名单里的站点，见 main/app-update-check.js）
  ipcMain.handle("app:open-external", (_event, url) => appUpdate.openExternal(url));

  // ---------------- Python 引擎 ----------------
  ipcMain.handle("engine:calculate", async (event, payload) => {
    stopActiveEngine();
    // 超级模式：给引擎一个"停止文件"路径 —— 用户点停止时写它，引擎收尾后正常返回结果
    activeStopFile = null;
    if (payload && Number(payload.superMode) > 1) {
      activeStopFile = superStopFilePath();
      try {
        fs.rmSync(activeStopFile, { force: true });
      } catch (_) {
        // 残留文件删不掉也没关系：下面会先清一次，引擎只在本次计算期间读它
      }
      payload.stopFile = activeStopFile;
    }
    const engine = createEngine({ dbPath: getGameDbPath(), mode: "calculate" });
    activeEngine = engine;
    engine.on("progress", (text) => sendProgress(event, text));
    try {
      const result = await engine.calculate(payload);
      return result;
    } catch (err) {
      logEngineFailure("引擎计算", err, engine);
      throw err;
    } finally {
      if (activeEngine === engine) activeEngine = null;
      activeStopFile = null;
    }
  });

  // 只检查远程是否有新数据（HEAD，不下载、不重建）
  ipcMain.handle("engine:check", async (event) => {
    stopActiveEngine();
    const engine = createEngine({ dbPath: getGameDbPath(), mode: "check" });
    activeEngine = engine;
    engine.on("progress", (text) => sendProgress(event, text));
    try {
      const result = await engine.check();
      diagLog(`数据检查结束：status=${result && result.status}`);
      return result;
    } catch (err) {
      logEngineFailure("数据检查", err, engine);
      throw err;
    } finally {
      if (activeEngine === engine) activeEngine = null;
    }
  });

  // 全量重建静态数据（保留个人数据）
  ipcMain.handle("engine:update", async (event) => {
    stopActiveEngine();
    const engine = createEngine({ dbPath: getGameDbPath(), mode: "update" });
    activeEngine = engine;
    engine.on("progress", (text) => sendProgress(event, text));
    try {
      const result = await engine.update();
      diagLog(`数据更新结束：status=${result && result.status} updated=${result && result.updated}`);
      // 顺手补齐新从者的头像（下载失败只提示，不影响更新数据本身）
      const avatarResult = await backfillAvatars(event);
      if (result && typeof result === "object" && avatarResult) {
        result.avatars = {
          missing: avatarResult.missing,
          fetched: avatarResult.fetched,
          failed: avatarResult.failed.length,
        };
      }
      return result;
    } catch (err) {
      logEngineFailure("数据更新", err, engine);
      throw err;
    } finally {
      if (activeEngine === engine) activeEngine = null;
    }
  });

  // ---------------- 缺失头像（界面遇到坏图时单张补齐 / 批量补齐） ----------------
  ipcMain.handle("avatars:ensure", async (event) => backfillAvatars(event));

  ipcMain.handle("avatars:data", async (_event, id, variant) => avatars.getAvatarData(id, variant));
  ipcMain.handle("avatars:expansion-status", () => avatars.getAvatarExpansionStatus());
  ipcMain.handle("avatars:expansion-download", async () => avatars.downloadAvatarExpansion());
  ipcMain.handle("avatars:expansion-delete", async () => avatars.deleteAvatarExpansion());

  // ---------------- 缺失的牵绊礼装卡面（更新数据后新礼装没有图，界面按需补） ----------------
  ipcMain.handle("craftfaces:data", async (_event, id) => craftFaces.getCraftFaceData(id));

  // ---------------- 重置数据库（只重建静态数据，个人数据保留） ----------------
  ipcMain.handle("db:reset-static", async (event) => {
    stopActiveEngine();
    try {
      return await resetStaticData({
        onProgress: (text) => sendProgress(event, text),
      });
    } finally {
      stopActiveEngine();
    }
  });

  ipcMain.handle("engine:cancel", () => {
    // 超级模式：先请求"体面停止"（引擎收尾、保住已算出的结果）；
    // 若一段时间后还没结束，再兜底杀掉，保证这个按钮一定有效。
    if (requestStopActiveEngine()) {
      const engine = activeEngine;
      setTimeout(() => {
        if (activeEngine === engine) stopActiveEngine();
      }, 20000);
      return { ok: true, graceful: true };
    }
    stopActiveEngine();
    return { ok: true, graceful: false };
  });

  // ---------------- 导出文本文件（导出 JSON / 反馈摘要） ----------------
  // 走主进程的保存对话框：安卓 WebView 不支持 <a download>，两条路径要一致地"有反应"。
  ipcMain.handle("file:save-text", async (event, payload) => {
    const { dialog } = require("electron");
    const safeName = String((payload && payload.name) || "export.json").replace(/[\\/:*?"<>|]/g, "_");
    const text = String((payload && payload.text) ?? "");
    let win = null;
    try {
      win = BrowserWindow.fromWebContents(event.sender);
    } catch (_) {
      win = null;
    }
    const res = await dialog.showSaveDialog(win || undefined, {
      title: "导出",
      defaultPath: path.join(app.getPath("downloads"), safeName),
      filters: [
        { name: "JSON", extensions: ["json"] },
        { name: "文本", extensions: ["txt"] },
      ],
    });
    if (!res || res.canceled || !res.filePath) return { ok: false, canceled: true };
    try {
      fs.writeFileSync(res.filePath, text, "utf8");
      diagLog(`导出文件：${res.filePath}`);
      return { ok: true, path: res.filePath };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  });
}

module.exports = {
  registerIpcHandlers,
  stopActiveEngine,
  withDataBridge,
  desktopPlatform,
};
