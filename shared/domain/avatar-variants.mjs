/**
 * 从者头像变体的命名约定（桌面宿主与安卓宿主共用）。
 *
 * 变体取值：
 *   "1" / "2" / "3" / "4"   —— 第 1~4 阶段头像（Atlas Faces/f_{id}{阶段-1}.png）
 *   "costume_<costumeId>"   —— 某件灵衣的头像（Atlas Faces/f_{costumeId}0.png）
 *
 * 「最新灵衣」不是宿主的取值：界面先按当前区服把“最新灵衣”解析成具体的 costume_<id>，
 * 没有灵衣时退回 "4"，宿主只接收具体变体。
 */

export const AVATAR_STAGES = Object.freeze(["1", "2", "3", "4"]);

/** 把界面/调用方传来的值归一成宿主认识的变体；不认识返回空字符串。 */
export function normalizeAvatarVariant(value) {
  const s = String(value === undefined || value === null || value === "" ? "1" : value).trim();
  if (s === "1" || s === "2" || s === "3" || s === "4") return s;
  const m = /^costume_(\d+)$/.exec(s);
  if (!m) return "";
  const cid = Number(m[1]);
  if (!Number.isSafeInteger(cid) || cid <= 0) return "";
  return "costume_" + cid;
}

/** Atlas 头像文件名里的编号：f_<faceCode>.png */
export function avatarVariantFaceCode(servantId, variant) {
  const sid = Number(servantId);
  if (!Number.isSafeInteger(sid) || sid <= 0) return "";
  const v = normalizeAvatarVariant(variant);
  if (!v) return "";
  if (v.startsWith("costume_")) {
    const cid = Number(v.slice("costume_".length));
    return String(cid) + "0";
  }
  return String(sid) + String(Number(v) - 1);
}

/** 头像扩展目录里的文件名（不含目录） */
export function avatarVariantFileName(servantId, variant) {
  const sid = Number(servantId);
  const v = normalizeAvatarVariant(variant);
  if (!Number.isSafeInteger(sid) || sid <= 0 || !v) return "";
  if (v.startsWith("costume_")) {
    return `${sid}_c${Number(v.slice("costume_".length))}.png`;
  }
  return `${sid}_s${v}.png`;
}
