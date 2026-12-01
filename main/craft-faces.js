"use strict";

/**
 * 运行时补齐缺失的**牵绊礼装卡面**（equipFace，150×68 横版）
 *
 * 背景（与从者头像同一个问题，做法也照抄 `main/avatars.js`）：
 * - 卡面随包发布（`renderer/assets/craftface/{id}.png`，打进 app.asar，只读）；
 * - 应用内「更新数据」只会换静态库，**不会**带来图片 ⇒ 新礼装没有卡面；
 * - 界面的 `CRAFT_IMAGE_IDS` 是写死的清单，新礼装不在里面就只能显示名字。
 *
 * 所以这里按需下载，写到**可写目录**：`<运行库目录>\db\craftface\{id}.png`
 * （和运行库放一起，升级程序时保留）。
 *
 * 只服务「牵绊礼装」：通用系列（-10 / -20 / -21 / -22）、自定义礼装、其他礼装
 * 都不走这里 —— 前者没有卡面，后者不在牵绊礼装列表里。
 * 只下载公开图片（按礼装 id 取），不上传任何用户数据。
 * 源：static.atlasacademy.io/{区域}/EquipFaces/f_{id}0.png
 *   默认日服（数据新）；日服拿不到时退回简中服。
 */

const fs = require("fs");
const path = require("path");
const { getDbPath } = require("./paths");
const { diagLog } = require("./diag-log");

const FACE_URL = "https://static.atlasacademy.io/{region}/EquipFaces/f_{id}0.png";
const REGIONS = ["JP", "CN"];
const TIMEOUT_MS = 15000;
const UA = "FGOBondApp/0.1";
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

/** 运行时卡面目录（可写，随运行库保留） */
function craftFaceDir() {
  return path.join(path.dirname(getDbPath()), "craftface");
}

function craftFaceFile(id) {
  return path.join(craftFaceDir(), `${id}.png`);
}

/** 包内自带卡面目录（在 app.asar 里，只读） */
function packedCraftFaceFile(id) {
  return path.join(__dirname, "..", "renderer", "assets", "craftface", `${id}.png`);
}

/** 只接受正整数 id（通用系列 / 自定义礼装的 id 不在这个范围，天然被挡掉） */
function isCraftId(value) {
  return /^\d+$/.test(String(value)) && Number(value) > 0;
}

function hasCraftFace(id) {
  if (!isCraftId(id)) return false;
  const key = String(id);
  for (const file of [craftFaceFile(key), packedCraftFaceFile(key)]) {
    try {
      if (fs.existsSync(file)) return true;
    } catch (_) {
      // 这个位置读不了，试下一个
    }
  }
  return false;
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

/** 读本地已有卡面为 data URL（运行时目录优先，其次包内） */
function localCraftFaceDataUrl(id) {
  const key = String(id);
  for (const file of [craftFaceFile(key), packedCraftFaceFile(key)]) {
    try {
      const data = fs.readFileSync(file);
      if (data.length) return `data:image/png;base64,${data.toString("base64")}`;
    } catch (_) {
      // 这个位置没有，试下一个
    }
  }
  return null;
}

/** 下载一张卡面；日服优先，失败退回简中服 */
async function downloadFace(id) {
  let lastError = null;
  for (const region of REGIONS) {
    const url = FACE_URL.replace("{region}", region).replace("{id}", String(id));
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

/**
 * 取一张卡面的数据（界面遇到坏图时调用）：
 * 本地有（运行时目录 / 包内）→ 直接返回；没有 → 现下，顺手落盘。
 * 返回 { ok, dataUrl?, cached?, error? }，不抛错。
 */
async function getCraftFaceData(id) {
  if (!isCraftId(id)) return { ok: false, error: "无效的礼装 ID" };
  const key = String(id);

  const cached = localCraftFaceDataUrl(key);
  if (cached) return { ok: true, dataUrl: cached, cached: true };

  try {
    const { data, region } = await downloadFace(key);
    try {
      writeAtomic(craftFaceFile(key), data);
    } catch (err) {
      diagLog(`礼装卡面落盘失败 ${key}：${(err && err.message) || err}`);
    }
    diagLog(`礼装卡面补齐 ${key}（${region}）`);
    return { ok: true, dataUrl: `data:image/png;base64,${data.toString("base64")}`, cached: false };
  } catch (err) {
    const message = (err && err.message) || String(err);
    diagLog(`礼装卡面获取失败 ${key}：${message}`);
    return { ok: false, error: message };
  }
}

module.exports = {
  craftFaceDir,
  craftFaceFile,
  hasCraftFace,
  getCraftFaceData,
};
