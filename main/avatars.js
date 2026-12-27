"use strict";

/**
 * 运行时补齐缺失头像（第一再临头像）
 *
 * 背景：
 * - 头像随包发布（`renderer/assets/servantface/{id}.png`，打进 app.asar，只读）；
 * - 应用内「更新数据」会拉到更新的从者，但**不会**带来图片 → 新从者没有头像；
 * - 所以更新数据后（以及界面遇到坏图时）在这里按需下载，写到**可写目录**：
 *       <运行库目录>\avatars\{id}.png
 *   放在运行库旁边的原因：更新程序会保留 db 目录，升级不会丢。
 *
 * 只下载公开图片（按从者 id 取），不上传任何用户数据。
 * 源：static.atlasacademy.io/{区域}/Faces/f_{id}0.png
 *   默认日服（数据新）；日服拿不到时退回简中服。
 */

const fs = require("fs");
const path = require("path");
const database = require("./database");
const { getDbPath } = require("./paths");
const { diagLog } = require("./diag-log");
const {
  AVATAR_STAGES,
  normalizeAvatarVariant,
  avatarVariantFaceCode,
  avatarVariantFileName,
} = require("../shared/domain/avatar-variants.mjs");

const FACE_URL = "https://static.atlasacademy.io/{region}/Faces/f_{code}.png";
const REGIONS = ["JP", "CN"];
const TIMEOUT_MS = 15000;
const UA = "FGOBondApp/0.1";
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const EXPANSION_DIR_NAME = "avatars-expansion";
const EXPANSION_CONCURRENCY = 24;

/** 运行时头像目录（可写，随运行库保留） */
function avatarDir() {
  return path.join(path.dirname(getDbPath()), "avatars");
}

function avatarFile(id) {
  return path.join(avatarDir(), `${id}.png`);
}

/** 包内自带头像目录（在 app.asar 里，只读） */
function packedAvatarFile(id) {
  return path.join(__dirname, "..", "renderer", "assets", "servantface", `${id}.png`);
}

/** 可选下载的「头像扩展」（第 1~4 阶段 + 灵衣头像）目录；与基础头像目录分开，删除不会动基础头像 */
function expansionDir() {
  return path.join(path.dirname(getDbPath()), EXPANSION_DIR_NAME);
}

function expansionFile(servantId, variant) {
  const name = avatarVariantFileName(servantId, variant);
  return name ? path.join(expansionDir(), name) : "";
}

function expansionEntry(servantId, variant) {
  const v = normalizeAvatarVariant(variant);
  const faceCode = avatarVariantFaceCode(servantId, v);
  const file = avatarVariantFileName(servantId, v);
  return v && faceCode && file ? { servantId: Number(servantId), variant: v, faceCode, file } : null;
}

/** 当前静态库里应下载的全部头像变体：可列从者 × 4 阶段 + 灵衣表里的全部灵衣 */
function listAvatarExpansionEntries() {
  let db = null;
  try {
    db = database.open();
    const rows = database.all(db, "SELECT id FROM servants WHERE collection_no > 0 ORDER BY collection_no");
    const visible = new Set(rows.map((r) => Number(r.id)));
    const entries = [];
    for (const row of rows) {
      const id = Number(row.id);
      for (const stage of AVATAR_STAGES) {
        const e = expansionEntry(id, stage);
        if (e) entries.push(e);
      }
    }
    const costumes = database.all(
      db,
      "SELECT DISTINCT servant_id AS servantId, costume_id AS costumeId FROM servant_costume_traits ORDER BY servant_id, costume_id"
    );
    for (const c of costumes) {
      const sid = Number(c.servantId);
      const cid = Number(c.costumeId);
      if (!visible.has(sid) || !cid) continue;
      const e = expansionEntry(sid, `costume_${cid}`);
      if (e) entries.push(e);
    }
    return entries;
  } catch (err) {
    diagLog(`读取头像扩展清单失败：${(err && err.message) || err}`);
    return [];
  } finally {
    if (db) {
      try {
        db.close();
      } catch (_) {
        /* ignore */
      }
    }
  }
}

/** 头像扩展目录里实际存在的文件 → 字节数 */
function listExpansionFiles() {
  const map = new Map();
  try {
    for (const name of fs.readdirSync(expansionDir())) {
      try {
        const st = fs.statSync(path.join(expansionDir(), name));
        if (st.isFile()) map.set(name, st.size);
      } catch (_) {
        /* ignore one bad entry */
      }
    }
  } catch (_) {
    /* 目录还不存在 = 未下载 */
  }
  return map;
}

let expansionState = {
  downloading: false,
  total: 0,
  downloaded: 0,
  bytes: 0,
  failed: 0,
  startedAt: 0,
  finishedAt: 0,
  failedSamples: [],
};

function isServantId(value) {
  return /^\d+$/.test(String(value)) && Number(value) > 0;
}

/** 包内或运行时目录里已经有这张头像吗 */
function hasAvatar(id) {
  if (!isServantId(id)) return false;
  const key = String(id);
  try {
    if (fs.existsSync(avatarFile(key))) return true;
  } catch (_) {
    // ignore
  }
  try {
    return fs.existsSync(packedAvatarFile(key));
  } catch (_) {
    return false;
  }
}

/** 本地库里全部从者 id（读不到就返回空表，绝不抛错） */
function listServantIds() {
  let db = null;
  try {
    db = database.open();
    return database
      .all(db, "SELECT id FROM servants")
      .map((row) => Number(row.id))
      .filter((id) => Number.isFinite(id) && id > 0);
  } catch (err) {
    diagLog(`读取从者清单失败（补齐头像跳过）：${(err && err.message) || err}`);
    return [];
  } finally {
    if (db) {
      try {
        db.close();
      } catch (_) {
        // ignore
      }
    }
  }
}

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, file);
  } catch (_) {
    // Windows 下目标已存在时 rename 会失败，退回直接覆盖
    fs.writeFileSync(file, data);
    try {
      fs.rmSync(tmp, { force: true });
    } catch (_) {
      // ignore
    }
  }
}

/** 按 Atlas 头像编号（f_<faceCode>.png）下载一张头像；日服优先，失败退回简中服 */
async function downloadFaceCode(faceCode) {
  let lastError = null;
  for (const region of REGIONS) {
    const url = FACE_URL.replace("{region}", region).replace("{code}", String(faceCode));
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": UA },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        lastError = new Error(`${region} HTTP ${res.status}`);
        continue;
      }
      const data = Buffer.from(await res.arrayBuffer());
      if (data.length < 8 || !data.subarray(0, 4).equals(PNG_MAGIC)) {
        lastError = new Error(`${region} 返回的不是 PNG`);
        continue;
      }
      return { data, region };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error("下载失败");
}

/** 第 1 阶段基础头像（现有按需补图路径继续用它） */
async function downloadFace(id) {
  return downloadFaceCode(`${id}0`);
}

/** 读本地已有头像为 data URL（运行时目录优先，其次包内） */
function localAvatarDataUrl(id) {
  const key = String(id);
  for (const file of [avatarFile(key), packedAvatarFile(key)]) {
    try {
      const data = fs.readFileSync(file);
      if (data.length) return `data:image/png;base64,${data.toString("base64")}`;
    } catch (_) {
      // 这个位置没有，试下一个
    }
  }
  return null;
}

/**
 * 批量补齐：默认补全库里所有「包内和运行时目录都没有」的从者。
 * 单张失败不影响其它；全程不抛错（失败只记录并返回）。
 */
async function ensureAvatars({ ids, onProgress } = {}) {
  const all = Array.isArray(ids) && ids.length ? ids.map(Number) : listServantIds();
  const valid = all.filter((id) => Number.isFinite(id) && id > 0);
  const missing = valid.filter((id) => !hasAvatar(id));
  const result = { total: valid.length, missing: missing.length, fetched: 0, failed: [], regions: {} };
  if (!missing.length) return result;

  if (typeof onProgress === "function") onProgress(0, missing.length);

  for (let i = 0; i < missing.length; i += 1) {
    const id = missing[i];
    try {
      const { data, region } = await downloadFace(id);
      writeAtomic(avatarFile(id), data);
      result.fetched += 1;
      result.regions[region] = (result.regions[region] || 0) + 1;
    } catch (err) {
      const message = (err && err.message) || String(err);
      result.failed.push({ id, error: message });
      diagLog(`头像下载失败 ${id}：${message}`);
    }
    if (typeof onProgress === "function") {
      onProgress(result.fetched + result.failed.length, missing.length);
    }
  }

  diagLog(
    `补齐缺失头像：缺 ${result.missing}，成功 ${result.fetched}，失败 ${result.failed.length}` +
      (result.failed.length ? `（失败 id：${result.failed.map((f) => f.id).join(",")}）` : "")
  );
  return result;
}

/** 头像扩展里某一张的 data URL（只读本地，不触发下载） */
function localExpansionDataUrl(id, variant) {
  const file = expansionFile(id, variant);
  if (!file) return null;
  try {
    const data = fs.readFileSync(file);
    if (data.length) return `data:image/png;base64,${data.toString("base64")}`;
  } catch (_) {
    /* 还没下载 */
  }
  return null;
}

/**
 * 取一张头像的数据：
 *   - 不传 variant / variant="1"：第 1 阶段基础头像，本地没有 → 现下并落盘（老行为）
 *   - 其他 variant：只读头像扩展；没有就返回 missing（不会偷偷联网下载）
 * 返回 { ok, dataUrl?, cached?, missing?, error? }，不抛错。
 */
async function getAvatarData(id, variant) {
  if (!isServantId(id)) return { ok: false, error: "无效的从者 ID" };
  const key = String(id);
  const v = normalizeAvatarVariant(variant);
  if (!v) return { ok: false, error: "无效的头像阶段" };

  if (v !== "1") {
    const expanded = localExpansionDataUrl(key, v);
    if (expanded) return { ok: true, dataUrl: expanded, cached: true };
    return { ok: false, missing: true, error: "这张头像还没下载，请先在设置里下载从者头像扩展" };
  }

  const cached = localAvatarDataUrl(key);
  if (cached) return { ok: true, dataUrl: cached, cached: true };
  const expandedBase = localExpansionDataUrl(key, "1");
  if (expandedBase) return { ok: true, dataUrl: expandedBase, cached: true };

  try {
    const { data } = await downloadFace(key);
    try {
      writeAtomic(avatarFile(key), data);
    } catch (err) {
      diagLog(`头像落盘失败 ${key}：${(err && err.message) || err}`);
    }
    return { ok: true, dataUrl: `data:image/png;base64,${data.toString("base64")}`, cached: false };
  } catch (err) {
    const message = (err && err.message) || String(err);
    diagLog(`头像获取失败 ${key}：${message}`);
    return { ok: false, error: message };
  }
}

/** 头像扩展下载/删除/统计：界面会轮询它显示进度 */
function getAvatarExpansionStatus() {
  const entries = listAvatarExpansionEntries();
  if (expansionState.downloading) {
    return {
      ok: true,
      downloading: true,
      installed: false,
      total: expansionState.total,
      downloaded: expansionState.downloaded,
      bytes: expansionState.bytes,
      failed: expansionState.failed,
      startedAt: expansionState.startedAt,
      finishedAt: 0,
    };
  }
  const files = listExpansionFiles();
  let downloaded = 0;
  let bytes = 0;
  for (const e of entries) {
    if (!files.has(e.file)) continue;
    downloaded += 1;
    bytes += files.get(e.file) || 0;
  }
  return {
    ok: true,
    downloading: false,
    installed: entries.length > 0 && downloaded === entries.length,
    total: entries.length,
    downloaded,
    bytes,
    failed: expansionState.failed,
    startedAt: expansionState.startedAt,
    finishedAt: expansionState.finishedAt,
  };
}

/** 下载全部从者头像扩展：四阶段 + 全部灵衣；已有的文件跳过，失败的可再点一次补齐。 */
async function downloadAvatarExpansion() {
  if (expansionState.downloading) throw new Error("正在下载头像扩展，请稍候");
  const entries = listAvatarExpansionEntries();
  if (!entries.length) throw new Error("读不到从者名单，无法下载头像扩展");
  const files = listExpansionFiles();
  const pending = [];
  let downloaded = 0;
  let bytes = 0;
  for (const e of entries) {
    if (files.has(e.file)) {
      downloaded += 1;
      bytes += files.get(e.file) || 0;
    } else {
      pending.push(e);
    }
  }
  const startedAt = Date.now();
  expansionState = {
    downloading: true,
    total: entries.length,
    downloaded,
    bytes,
    failed: 0,
    startedAt,
    finishedAt: 0,
    failedSamples: [],
  };
  let next = 0;
  const failed = [];
  diagLog(`开始下载从者头像扩展：需下载 ${pending.length} 张，已有 ${downloaded}/${entries.length}`);
  try {
    const worker = async () => {
      for (;;) {
        const i = next;
        next += 1;
        if (i >= pending.length) return;
        const e = pending[i];
        try {
          const { data } = await downloadFaceCode(e.faceCode);
          writeAtomic(expansionFile(e.servantId, e.variant), data);
          expansionState.downloaded += 1;
          expansionState.bytes += data.length;
        } catch (err) {
          const msg = (err && err.message) || String(err);
          expansionState.failed += 1;
          if (failed.length < 20) failed.push({ servantId: e.servantId, variant: e.variant, error: msg });
          diagLog(`头像扩展下载失败 ${e.servantId}/${e.variant}：${msg}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(EXPANSION_CONCURRENCY, pending.length) }, worker));
  } finally {
    expansionState.downloading = false;
    expansionState.finishedAt = Date.now();
  }

  // 以磁盘实际结果为准（防止下载过程中有外部改动）
  const after = listExpansionFiles();
  let afterDownloaded = 0;
  let afterBytes = 0;
  for (const e of entries) {
    if (!after.has(e.file)) continue;
    afterDownloaded += 1;
    afterBytes += after.get(e.file) || 0;
  }
  expansionState.downloaded = afterDownloaded;
  expansionState.bytes = afterBytes;
  expansionState.failedSamples = failed;
  const installed = afterDownloaded === entries.length;
  diagLog(
    `从者头像扩展下载结束：${afterDownloaded}/${entries.length}，新下 ${pending.length - failed.length}，失败 ${failed.length}，` +
      `共 ${(afterBytes / 1048576).toFixed(1)}MB`
  );
  return {
    ok: installed,
    total: entries.length,
    downloaded: afterDownloaded,
    downloadedNow: pending.length - failed.length,
    failed: failed.length,
    bytes: afterBytes,
    startedAt,
    finishedAt: expansionState.finishedAt,
    failedSamples: failed,
  };
}

/** 删除全部头像扩展（只删 avatars-expansion，不动基础第 1 阶段头像） */
function deleteAvatarExpansion() {
  if (expansionState.downloading) throw new Error("正在下载头像扩展，请稍候再删除");
  const files = listExpansionFiles();
  let freedBytes = 0;
  for (const size of files.values()) freedBytes += size || 0;
  const dir = expansionDir();
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  expansionState = {
    downloading: false,
    total: 0,
    downloaded: 0,
    bytes: 0,
    failed: 0,
    startedAt: 0,
    finishedAt: 0,
    failedSamples: [],
  };
  diagLog(`已删除从者头像扩展：${files.size} 个文件，${(freedBytes / 1048576).toFixed(1)}MB`);
  return { ok: true, removed: files.size, freedBytes };
}

module.exports = {
  avatarDir,
  avatarFile,
  hasAvatar,
  listServantIds,
  listAvatarExpansionEntries,
  getAvatarExpansionStatus,
  downloadAvatarExpansion,
  deleteAvatarExpansion,
  ensureAvatars,
  getAvatarData,
};
