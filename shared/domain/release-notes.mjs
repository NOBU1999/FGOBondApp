/**
 * GitHub Release 正文的整理（桌面宿主与安卓宿主共用）。
 *
 * 发布说明的末尾固定带一段通用杂项：升级与兼容 / 旧版更新器的残留 / 下载 / 安装说明 /
 * 隐私说明 / 校验方式。这些不属于某一版的更新内容；「更新日志」里只保留前面的更新分节。
 */

/** 一出现就说明「本版更新内容」已经结束的二级标题 */
const TRAILING_SECTION = /^(?:升级与兼容|升级说明|关于旧版更新器|旧版更新器|下载|安装说明|安装|隐私|校验)/;

/**
 * 从 Release 正文（Markdown）里截出更新内容；截掉第一个尾部分节的二级标题起的所有内容。
 * 代码块里的 `## ...` 不算标题。没有尾部分节时原样返回（去首尾空白）。
 */
export function extractReleaseNotes(body) {
  const text = String(body == null ? "" : body).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const out = [];
  let inFence = false;
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (!inFence) {
      const m = /^##\s+(.*?)\s*#*\s*$/.exec(line);
      if (m && TRAILING_SECTION.test(m[1])) break;
    }
    out.push(line);
  }
  return out.join("\n").trim();
}
