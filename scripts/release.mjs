#!/usr/bin/env node
/**
 * 一键本地发版（Windows）：把「检查 → 测试 → bump → 备份 → 出包 → 独立核验 →
 * 回填测试库」串成一条可续跑的命令。**只动本地文件和 git 提交，不 push、不建 Release、不上传。**
 *
 * 纯机械步骤都放这里；留给人的只有：
 *   1) 把本版更新写进 --notes-file（说明正文 / 发布文案）
 *   2) 确认版本号、必要的开关
 *   发到 GitHub / 网盘仍然按自己的节奏另行处理。
 *
 * 用法：
 *   node scripts/release.mjs --version 0.4.7 --notes-file .temp\notes-v0.4.7.md
 *        [--dynamic-file .temp\动态文案-v0.4.7.txt]
 *        [--skip-tests] [--close-app]
 *        [--compatible-from 0.1.9]
 *   node scripts/release.mjs --version 0.4.7 --notes-file ... --check   # 只检查，不写文件
 *   node scripts/release.mjs --resume .temp\release-runs\v0.4.7-...      # 失败后续跑
 *
 * 说明：
 *   - --version 省略时自动把 package.json 的 patch +1。
 *   - --notes-file：手写的发布说明（标题 + 本版更新各节 + 升级与兼容 + 旧版更新器残留）。
 *     脚本把它放到 release/RELEASE_NOTES_v<ver>.md，build_all 会保留手写部分并补上
 *     「下载」表（真实文件名/大小/SHA-256）、安装说明、隐私与校验方式。
 *   - 测试目录的个人库（release/MyFGOApp/db/fgo_data.db）在出包前备份到本次运行目录，
 *     隐私核验完成后再回填并校验 hash；resources 里的 app.asar.bak-* 只移走、不删除。
 *   - 不写死本机路径：工具链走环境变量（可在 .temp/release-env.json 里放 JAVA_HOME、
 *     ANDROID_HOME、GRADLE_USER_HOME、npm_config_cache；该文件被 .gitignore 忽略）。
 *   - 每次运行都会在 .temp/release-runs/<ver>-<时间>/ 下留 state.json、report.json 和日志。
 *     退出码 0 = 成功；任何一步失败立即停止，并提示 --resume 的路径。
 *   - 不处理：提交前的代码改动（要求工作区干净）、发版文案的创作、git push / 上传、网盘 / B 站动态。
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { USER_TABLES, USER_META_KEYS } from "../shared/storage/schema.mjs";

const require = createRequire(import.meta.url);
const toolchain = require("./lib/toolchain.cjs");
const { DatabaseSync } = require("node:sqlite");

const ROOT = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const RELEASE_DIR = path.join(ROOT, "release");
const APP_DIR = path.join(RELEASE_DIR, "MyFGOApp");
const RUNS_DIR = path.join(ROOT, ".temp", "release-runs");
loadLocalEnv();
const SEVEN_ZIP = process.env.SEVEN_ZIP || "C:/Program Files/7-Zip/7z.exe";
// 同一把 Android 发布签名证书的 SHA-256 指纹；指纹变了就不能当成正常升级包发布。
const EXPECTED_ANDROID_CERT_SHA256 = "71c62c597afd0d8a0d9f93bee039723b15347e69c3f2f5e8f275491d92d22636";
const STAGE_ORDER = ["preflight", "tests", "bump", "backup", "notes", "build", "verify", "restore"];
const STAGE_LABEL = {
  preflight: "检查状态与输入",
  tests: "跑测试",
  bump: "升版本号并提交",
  backup: "备份测试库 / 移出 asar 备份",
  notes: "放入发布说明与动态文案",
  build: "build_all 出包（APK + 7z + zip）",
  verify: "核验产物（隐私 / 哈希 / 版本 / 共享层 / 签名）",
  restore: "回填测试目录个人库",
};

function loadLocalEnv() {
  const file = path.join(ROOT, ".temp", "release-env.json");
  if (!fs.existsSync(file)) return;
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) {
    throw new Error(`读取 ${file} 失败：${e.message}`);
  }
  for (const [k, v] of Object.entries(cfg || {})) {
    if (typeof v === "string" && v && process.env[k] === undefined) process.env[k] = v;
  }
}

function childEnv(extra = {}) {
  const env = { ...process.env, PYTHONIOENCODING: "utf-8", ...extra };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function log(...a) { console.log(...a); }
function sha256(buf) { return createHash("sha256").update(buf).digest("hex"); }
function sha256File(file) { return sha256(fs.readFileSync(file)); }
function pad2(n) { return String(n).padStart(2, "0"); }
function stamp() {
  const d = new Date();
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}
function readJson(file) { return JSON.parse(fs.readFileSync(file, "utf8")); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function escapeRegex(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
function bumpPatch(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v));
  if (!m) throw new Error(`package.json 的 version 不是 x.y.z：${v}`);
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}
function isNewer(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] > pb[i];
  return false;
}
function requireFile(file, label) {
  if (!fs.existsSync(file)) throw new Error(`找不到${label}：${file}`);
}
function writeFile(file, text) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, "utf8"); }
function readPkg() { return readJson(path.join(ROOT, "package.json")); }

function capture(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: ROOT, env: childEnv(opts.env), encoding: "utf8", windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    ...opts.spawn,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} 失败（exit ${r.status}）\n${((r.stderr || "") + (r.stdout || "")).trim().slice(-3000)}`);
  }
  return r.stdout || "";
}
function git(args, opts = {}) { return capture("git", args, opts).trim(); }

function runLogged(label, cmd, args, logFile) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const shown = [cmd, ...args].map((x) => /\s/.test(x) ? JSON.stringify(x) : x).join(" ");
  fs.appendFileSync(logFile, `\n\n===== ${label} =====\n$ ${shown}\n`, "utf8");
  log(`    … ${label}`);
  const fd = fs.openSync(logFile, "a");
  let r;
  try {
    r = spawnSync(cmd, args, { cwd: ROOT, env: childEnv(), stdio: ["ignore", fd, fd], windowsHide: true });
  } finally {
    fs.closeSync(fd);
  }
  if (r.error) throw r.error;
  if (r.status !== 0) {
    const tail = fs.readFileSync(logFile, "utf8").slice(-3500);
    throw new Error(`${label} 失败（exit ${r.status}）\n${tail}`);
  }
  return r;
}

// ---------------------------------------------------------------- 文案校验

const FORBIDDEN = /反馈者|那位|他算出来|20\d\d-\d\d|指纹|契约|验收|剪枝|上界|精算|粗筛|背包|等价阵容|深尾|羁绊|数据是最新|最新数据/g;

function copyIssues(text, version, { isDynamic = false } = {}) {
  const issues = [];
  const hits = [...new Set(text.match(FORBIDDEN) || [])];
  if (hits.length) issues.push(`出现禁用词：${hits.join("、")}`);
  if (!isDynamic) {
    if (!text.includes(`v${version}`)) issues.push(`没有出现 v${version}（是不是从旧版说明复制后忘了改版本？）`);
    if (!/(^|\n)##\s*一、/.test(text)) issues.push("缺少 `## 一、` 分节");
    if (!text.includes("旧版更新器的残留") || !text.includes("updater.exe")) issues.push("缺少「旧版更新器的残留」说明");
    if (text.includes("本文件是发布说明模板") || text.includes("（在这里写本版更新内容）")) issues.push("还是 build_all 的模板");
  }
  return issues;
}

function validateNotesFile(file, version) {
  requireFile(file, "发布说明");
  const text = fs.readFileSync(file, "utf8");
  const issues = copyIssues(text, version);
  if (issues.length) throw new Error(`发布说明不符合要求（${file}）：\n  - ${issues.join("\n  - ")}`);
  return text;
}
function validateDynamicFile(file, version) {
  if (!file) return null;
  requireFile(file, "动态文案");
  const text = fs.readFileSync(file, "utf8");
  const issues = copyIssues(text, version, { isDynamic: true });
  if (issues.length) throw new Error(`动态文案不符合要求（${file}）：\n  - ${issues.join("\n  - ")}`);
  return text;
}

function releaseBody(md) {
  const lines = String(md || "").replace(/^\uFEFF/, "").split(/\r?\n/);
  const i = lines.findIndex((l) => l.startsWith("## "));
  return (i >= 0 ? lines.slice(i) : lines).join("\n").trim();
}

// ---------------------------------------------------------------- 运行状态

function statePathOf(runDir) { return path.join(runDir, "state.json"); }
function saveState(state) {
  state.updatedAt = new Date().toISOString();
  writeFile(statePathOf(state.runDir), JSON.stringify(state, null, 2) + "\n");
}

function newState(version, fromVersion, opts) {
  const runDir = path.join(RUNS_DIR, `v${version}-${stamp()}`);
  fs.mkdirSync(path.join(runDir, "logs"), { recursive: true });
  const state = {
    version, fromVersion, runDir,
    startedAt: new Date().toISOString(),
    status: "running", steps: {},
    notesFile: path.resolve(opts.notesFile),
    dynamicFile: opts.dynamicFile ? path.resolve(opts.dynamicFile) : null,
    compatibleFrom: opts.compatibleFrom || "0.1.9",
    skipTests: !!opts.skipTests,
    closeApp: !!opts.closeApp,
  };
  saveState(state);
  return state;
}

// ---------------------------------------------------------------- 进程 / 应用关闭

function readProductName() { return readPkg().productName || "FGO牵绊推荐器"; }

function appProcessIds() {
  const exeName = `${readProductName()}.exe`;
  const r = spawnSync("tasklist", ["/FI", `IMAGENAME eq ${exeName}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true });
  if (r.error || r.status !== 0) return [];
  const pids = [];
  for (const line of String(r.stdout || "").split(/\r?\n/)) {
    const m = line.match(/^"[^"]*\.exe","(\d+)"/i);
    if (m) pids.push(Number(m[1]));
  }
  return [...new Set(pids)];
}

async function ensureAppClosed(closeIfRunning) {
  let pids = appProcessIds();
  if (!pids.length) return;
  if (!closeIfRunning) {
    throw new Error(`检测到「${readProductName()}.exe」正在运行（PID ${pids.join(", ")}）。\n请先完全退出应用再重试；或加 --close-app（脚本会尝试优雅关闭）。`);
  }
  for (const pid of pids) spawnSync("taskkill", ["/PID", String(pid), "/T"], { windowsHide: true });
  for (let i = 0; i < 30; i++) {
    await sleep(500);
    pids = appProcessIds();
    if (!pids.length) return;
  }
  throw new Error(`已发送关闭信号，但应用仍在运行（PID ${pids.join(", ")}）；请手动完全退出后重试。`);
}

// ---------------------------------------------------------------- 预检 / 备份 / 测试

function dirtyLines() {
  return git(["status", "--porcelain=v1"]).split(/\r?\n/).filter(Boolean);
}
function requireBranchAndClean() {
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch !== "main") throw new Error(`当前分支是 ${branch}，只允许在 main 上发版。`);
  const dirty = dirtyLines().filter((l) => l !== "?? $tmp/");
  if (dirty.length) throw new Error(`工作区不干净，先处理完再发版：\n${dirty.join("\n")}`);
}
function toolchainProblems() {
  const out = [];
  if (!toolchain.resolveJavaHome({ required: false })) out.push("找不到 JDK 21（JAVA_HOME）");
  if (!toolchain.resolveAndroidHome()) out.push("找不到 Android SDK（ANDROID_HOME）");
  if (!findBuildTool("aapt2")) out.push("找不到 Android SDK build-tools 的 aapt2");
  if (!findBuildTool("apksigner")) out.push("找不到 Android SDK build-tools 的 apksigner");
  if (!fs.existsSync(SEVEN_ZIP)) out.push(`找不到 7-Zip：${SEVEN_ZIP}`);
  return out;
}
function gitHead() { return git(["rev-parse", "HEAD"]); }
function gitSubject() { return git(["log", "-1", "--format=%s"]); }

async function preflight(state) {
  requireBranchAndClean();
  const pkg = readPkg();
  if (pkg.version !== state.fromVersion) {
    throw new Error(`package.json 现在是 ${pkg.version}，但本次运行开始时是 ${state.fromVersion}；是不是已经手工改过？请重新发起。`);
  }
  await ensureAppClosed(state.closeApp);
  const notesText = validateNotesFile(state.notesFile, state.version);
  if (state.dynamicFile) validateDynamicFile(state.dynamicFile, state.version);
  const problems = toolchainProblems();
  if (problems.length) throw new Error("构建工具链不完整：\n  - " + problems.join("\n  - "));
  requireFile(path.join(APP_DIR, "db", "fgo_data.db"), "测试目录个人库（release/MyFGOApp/db/fgo_data.db）");

  // 快照输入，避免运行中源文件被改；同时放到运行目录便于追溯。
  state.notesSource = path.join(state.runDir, "notes-source.md");
  writeFile(state.notesSource, notesText);
  if (state.dynamicFile) {
    state.dynamicSource = path.join(state.runDir, "dynamic-source.txt");
    writeFile(state.dynamicSource, fs.readFileSync(state.dynamicFile, "utf8"));
  }
  state.fromCommit = gitHead();
  state.aheadBefore = Number(git(["rev-list", "--count", "origin/main..HEAD"])) || 0;
  state.preflight = { branch: "main", product: pkg.productName, aheadBefore: state.aheadBefore };
  log(`    版本 ${state.fromVersion} → ${state.version}｜本地领先 origin/main ${state.aheadBefore} 笔`);
}

async function runTests(state) {
  if (state.skipTests) { log("    --skip-tests：跳过全部测试"); return; }
  const node = process.execPath;
  const logFile = path.join(state.runDir, "logs", "tests.log");
  const py = process.platform === "win32" ? "python" : "python3";
  const cmds = [
    ["node --check renderer/app.js", node, ["--check", "renderer/app.js"]],
    ["TS 类型检查", node, ["node_modules/typescript/bin/tsc", "-p", "engine-ts/tsconfig.json", "--noEmit"]],
    ["引擎单测", node, ["--max-old-space-size=6144", "engine-ts/tests/engine-units.ts"]],
    ["渲染层 e2e", node, ["scripts/run-renderer-e2e.cjs"]],
    ["契约", node, ["tests/run-contracts.mjs"]],
    ["宿主契约（Windows）", node, ["tests/run-contracts.mjs", "--suite", "bridge", "--host", "./tests/hosts/windows-bridge-host.mjs"]],
    ["宿主契约（Android）", node, ["tests/run-contracts.mjs", "--suite", "bridge", "--host", "./tests/hosts/android-bridge-host.mjs"]],
    ["平台泄漏检查", node, ["scripts/check_platform_leaks.mjs"]],
    ["手册生成物检查", node, ["scripts/make_manual_js.mjs", "--check"]],
    ["手册术语检查", node, ["scripts/check_manual_terms.mjs"]],
  ];
  const tpl = path.resolve(ROOT, "..", ".temp", "check-template-balance.py");
  if (fs.existsSync(tpl)) cmds.push(["Vue 模板配平", py, [tpl]]);
  for (const [label, cmd, args] of cmds) runLogged(label, cmd, args, logFile);
}

async function bump(state) {
  const pkgPath = path.join(ROOT, "package.json");
  const raw = fs.readFileSync(pkgPath, "utf8");
  const pkg = JSON.parse(raw);
  const msg = `chore: 版本号升到 ${state.version}`;
  if (pkg.version === state.version) {
    if (gitSubject() === msg) { log("    版本号已在本轮提交，跳过修改"); return; }
    throw new Error("package.json 已是目标版本，但不是本脚本提交的版本号提交；请检查后手工处理。");
  }
  if (pkg.version !== state.fromVersion) throw new Error(`package.json 版本已变成 ${pkg.version}，期望 ${state.fromVersion}`);
  const next = raw.replace(new RegExp(`("version"\\s*:\\s*")${escapeRegex(state.fromVersion)}(")`), `$1${state.version}$2`);
  if (next === raw || JSON.parse(next).version !== state.version) throw new Error("修改 package.json version 失败");
  if (next.charCodeAt(0) === 0xfeff) throw new Error("package.json 带 BOM，拒绝写入");
  fs.writeFileSync(pkgPath, next, "utf8");
  const msgFile = path.join(state.runDir, "commit-msg.txt");
  writeFile(msgFile, msg + "\n");
  git(["add", "package.json"]);
  git(["commit", "-F", msgFile]);
  const left = dirtyLines().filter((l) => l !== "?? $tmp/");
  if (left.length) throw new Error(`bump 提交后工作区仍不干净：\n${left.join("\n")}`);
  log(`    ${gitHead().slice(0, 12)} ${msg}`);
}

async function backup(state) {
  await ensureAppClosed(state.closeApp);
  const dbBackup = path.join(state.runDir, "db-backup");
  const asarBackup = path.join(state.runDir, "asar-backups");
  fs.mkdirSync(dbBackup, { recursive: true });
  fs.mkdirSync(asarBackup, { recursive: true });
  const dbDir = path.join(APP_DIR, "db");
  const dbPath = path.join(dbDir, "fgo_data.db");
  requireFile(dbPath, "测试目录个人库");
  const before = sha256File(dbPath);
  fs.cpSync(dbDir, dbBackup, { recursive: true, force: true });
  const copied = sha256File(path.join(dbBackup, "fgo_data.db"));
  if (copied !== before) throw new Error("个人库备份 hash 不一致，停止。");
  const resources = path.join(APP_DIR, "resources");
  const moved = [];
  if (fs.existsSync(resources)) {
    for (const n of fs.readdirSync(resources)) {
      if (!n.startsWith("app.asar.bak-")) continue;
      fs.renameSync(path.join(resources, n), path.join(asarBackup, n));
      moved.push(n);
    }
  }
  state.originalDbHash = before;
  state.dbBackupDir = dbBackup;
  state.asarBackupDir = asarBackup;
  state.asarBackupsMoved = moved;
  log(`    个人库已备份（SHA-256 ${before.slice(0, 12)}…）｜移出 ${moved.length} 个 asar.bak（只移动未删除）`);
}

async function writeNotes(state) {
  const destNotes = path.join(RELEASE_DIR, `RELEASE_NOTES_v${state.version}.md`);
  const srcNotes = fs.readFileSync(state.notesSource, "utf8");
  writeFile(destNotes, srcNotes);
  let dyn = null;
  if (state.dynamicSource) {
    dyn = path.join(RELEASE_DIR, `动态文案-v${state.version}.txt`);
    writeFile(dyn, fs.readFileSync(state.dynamicSource, "utf8"));
  }
  state.notesOutput = destNotes;
  state.dynamicOutput = dyn;
  log(`    说明 → ${path.relative(ROOT, destNotes)}${dyn ? "；动态文案已放入" : "（未提供动态文案）"}`);
}

// ---------------------------------------------------------------- 出包 / 核验

async function build(state) {
  await ensureAppClosed(state.closeApp);
  const logFile = path.join(state.runDir, "logs", "build.log");
  const args = ["scripts/build_all.mjs", "--with-zip", "--compatible-from", state.compatibleFrom, "--force-notes"];
  runLogged("build_all --with-zip", process.execPath, args, logFile);
  const mfFile = path.join(RELEASE_DIR, `release-manifest-v${state.version}.json`);
  requireFile(mfFile, "发布清单");
  const mf = readJson(mfFile);
  if (mf.version !== state.version) throw new Error(`发布清单版本是 ${mf.version}，不是 ${state.version}`);
  if (!Array.isArray(mf.artifacts) || mf.artifacts.length !== 3) throw new Error(`发布清单应有 3 个产物，实际 ${mf.artifacts && mf.artifacts.length}`);
  state.manifest = mf;
  state.head = gitHead();
  log(`    出包完成：${mf.artifacts.map((a) => a.file).join(" / ")}`);
}

function findBuildTool(name) {
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (!sdk) return null;
  const bt = path.join(sdk, "build-tools");
  if (!fs.existsSync(bt)) return null;
  const dirs = fs.readdirSync(bt).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).reverse();
  const exts = process.platform === "win32" ? [".exe", ".bat", ""] : [""];
  for (const d of dirs) for (const ext of exts) {
    const p = path.join(bt, d, name + ext);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function sevenExtract(archive, inside, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const r = spawnSync(SEVEN_ZIP, ["e", archive, inside, "-o" + outDir, "-y", "-sccUTF-8"], {
    cwd: ROOT, env: childEnv(), encoding: "utf8", windowsHide: true,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`7z 解不出 ${inside}（${archive}）：${(r.stderr || r.stdout || "").slice(-1000)}`);
  return path.join(outDir, path.basename(inside));
}

function listArchiveEntries(archive) {
  const text = capture(SEVEN_ZIP, ["l", "-slt", "-sccUTF-8", archive]);
  const marker = text.indexOf("\n----------");
  if (marker < 0) throw new Error(`7z 列表格式异常：${archive}`);
  return text
    .slice(marker + 1)
    .split(/\r?\n/)
    .filter((line) => line.startsWith("Path = "))
    .map((line) => line.slice("Path = ".length).trim().replace(/\\/g, "/"));
}

/** 发往用户的包内绝不能出现的个人 / 开发文件。 */
function isForbiddenArchiveEntry(entry) {
  const p = String(entry).replace(/\\/g, "/");
  return (
    /(^|\/)fgo_data\.db(?:$|[.-])/i.test(p) ||
    /(^|\/)backup(\/|$)/i.test(p) ||
    /(^|\/)app\.asar\.bak-/i.test(p) ||
    /\.log$/i.test(p) ||
    /\.md$/i.test(p)
  );
}

function assertArchiveEntriesClean(archive, label) {
  const entries = listArchiveEntries(archive);
  if (!entries.length) throw new Error(`${label} 归档没有可读条目，无法核验`);
  const bad = entries.filter(isForbiddenArchiveEntry);
  if (bad.length) throw new Error(`${label} 出现个人数据或开发文件：${bad.slice(0, 5).join(", ")}`);
  return entries.length;
}

function listFilesUnder(rootDir, suffix) {
  const out = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith(suffix)) out.push(path.relative(rootDir, full).replace(/\\/g, "/"));
    }
  };
  walk(rootDir);
  return out.sort();
}

/** 核对 APK 内共享数据层每个 .mjs 与仓库逐字节一致（防止 APK 或共享层是旧版）。 */
function verifyApkSharedSources(apkFile, extractRoot) {
  const shared = listFilesUnder(path.join(ROOT, "shared"), ".mjs");
  if (!shared.length) throw new Error("仓库 shared 目录为空，无法核对 APK 共享数据层");
  for (const [i, rel] of shared.entries()) {
    const got = sevenExtract(apkFile, `assets/public/shared/${rel}`, path.join(extractRoot, `apk-shared-${i}`));
    if (sha256File(got) !== sha256File(path.join(ROOT, "shared", rel))) {
      throw new Error(`APK 里的共享数据层 shared/${rel} 与仓库源不一致`);
    }
  }
  return shared.length;
}

/** 核对 Windows app.asar 内 main / shared 全量源文件与关心的界面文件都和仓库一致。 */
function verifyWindowsAsarSources(asarFile) {
  const asar = require("@electron/asar");
  const rels = [
    ...listFilesUnder(path.join(ROOT, "shared"), ".mjs").map((r) => `shared/${r}`),
    ...listFilesUnder(path.join(ROOT, "main"), ".js").map((r) => `main/${r}`),
    "preload.js",
    "renderer/app.js",
    "renderer/style.css",
    "renderer/manual.js",
    "renderer/bond-math.js",
    "renderer/index.html",
  ];
  for (const rel of rels) {
    const buf = asar.extractFile(asarFile, rel.replace(/\//g, "\\"));
    if (sha256(buf) !== sha256File(path.join(ROOT, rel))) {
      throw new Error(`app.asar 的 ${rel} 与仓库源不一致`);
    }
  }
  return rels.length;
}

/** 校验 APK 签名，并确认证书指纹仍是固定的发布证书（指纹不对不算通过）。 */
function verifyApkCertificate(apkFile) {
  const apksigner = findBuildTool("apksigner");
  if (!apksigner) throw new Error("找不到 apksigner：无法核对 APK 签名证书。");
  const r = spawnSync(apksigner, ["verify", "--print-certs", apkFile], {
    encoding: "utf8", windowsHide: true, shell: /\.(bat|cmd)$/i.test(apksigner),
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`apksigner 校验失败：${((r.stderr || "") + (r.stdout || "")).slice(-1500)}`);
  const m = /Signer #1 certificate SHA-256 digest:\s*([0-9a-f]{64})/i.exec((r.stdout || "") + "\n" + (r.stderr || ""));
  if (!m) throw new Error("apksigner 没有返回签名证书 SHA-256 指纹");
  const got = m[1].toLowerCase();
  if (got !== EXPECTED_ANDROID_CERT_SHA256) {
    throw new Error(`APK 签名证书指纹不一致：${got}，期望 ${EXPECTED_ANDROID_CERT_SHA256}`);
  }
  return got;
}

function inspectGameDb(dbFile, label, vlog) {
  const probeDir = path.join(path.dirname(vlog), "db-probe", label.replace(/[^\w.-]+/g, "_"));
  fs.mkdirSync(probeDir, { recursive: true });
  const probe = path.join(probeDir, "game.db");
  fs.copyFileSync(dbFile, probe);
  const db = new DatabaseSync(probe, { readOnly: true });
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
    const bad = USER_TABLES.filter((t) => tables.has(t));
    if (bad.length) throw new Error(`${label}: 静态库出现个人表：${bad.join(", ")}`);
    const meta = new Set(db.prepare("SELECT key FROM app_meta").all().map((r) => r.key));
    const leaked = USER_META_KEYS.filter((k) => meta.has(k));
    if (leaked.length) throw new Error(`${label}: app_meta 残留个人设置：${leaked.join(", ")}`);
    const servants = Number(db.prepare("SELECT COUNT(*) AS c FROM servants").get().c);
    const crafts = Number(db.prepare("SELECT COUNT(*) AS c FROM crafts").get().c);
    if (!(servants > 0 && crafts > 0)) throw new Error(`${label}: 静态数据为空（从者 ${servants} / 礼装 ${crafts}）`);
    fs.appendFileSync(vlog, `  [ok] ${label}: 个人表均不存在；静态数据 从者 ${servants} / 礼装 ${crafts}\n`, "utf8");
    console.log(`    ✓ ${label}: 无个人表，静态 ${servants} 名从者 / ${crafts} 张礼装`);
  } finally {
    db.close();
  }
}

function checkFinalNotes(state, version) {
  const file = path.join(RELEASE_DIR, `RELEASE_NOTES_v${version}.md`);
  requireFile(file, "最终发布说明");
  const md = fs.readFileSync(file, "utf8");
  const issues = copyIssues(md, version);
  if (md.includes("（在这里写本版更新内容）") || md.includes("本文件是发布说明模板")) issues.push("仍是 build_all 模板");
  for (const a of state.manifest.artifacts) {
    if (!md.includes(a.file) || !md.includes(a.sha256)) issues.push(`下载表缺少 ${a.file} 或其 SHA-256`);
  }
  if (!md.includes("## 下载")) issues.push("缺少下载表");
  const body = releaseBody(md);
  if (!body.startsWith("## 一、")) issues.push("发布说明正文不是从 `## 一、` 开始");
  if (issues.length) throw new Error("最终发布说明不符合要求：\n  - " + [...new Set(issues)].join("\n  - "));
  return md;
}

async function verify(state) {
  const version = state.version;
  const mfFile = path.join(RELEASE_DIR, `release-manifest-v${version}.json`);
  const mf = readJson(mfFile);
  if (mf.version !== version) throw new Error(`清单版本 ${mf.version} ≠ ${version}`);
  const artifacts = mf.artifacts;
  if (artifacts.length !== 3) throw new Error("清单产物不是 3 个");
  for (const a of artifacts) {
    const file = path.join(RELEASE_DIR, a.file);
    requireFile(file, "发布产物");
    const st = fs.statSync(file);
    if (st.size !== a.bytes) throw new Error(`${a.file} 大小 ${st.size} ≠ 清单 ${a.bytes}`);
    const h = sha256File(file);
    if (h !== a.sha256) throw new Error(`${a.file} SHA-256 与清单不一致（${h}）`);
    if (!/[a-f0-9]{64}/i.test(h)) throw new Error("SHA-256 格式异常");
  }
  state.manifest = mf;
  const apk = artifacts.find((a) => a.file.toLowerCase().endsWith(".apk"));
  const seven = artifacts.find((a) => a.file.endsWith(".7z"));
  const zip = artifacts.find((a) => a.file.endsWith(".zip"));
  if (!apk || !seven || !zip) throw new Error("产物缺少 apk / 7z / zip 之一");

  const vlog = path.join(state.runDir, "logs", "verify-deep.log");
  fs.mkdirSync(path.dirname(vlog), { recursive: true });
  const note = (s) => { fs.appendFileSync(vlog, s + "\n", "utf8"); console.log(s); };

  // 1) 官方 verify_package + privacy_clean（出包后、回填个人库前）
  const offLog = path.join(state.runDir, "logs", "verify-official.log");
  runLogged("verify_package --app-dir", process.execPath, ["scripts/verify_package.cjs", "--app-dir", APP_DIR], offLog);
  runLogged("verify_package --archive 7z", process.execPath, ["scripts/verify_package.cjs", "--archive", path.join(RELEASE_DIR, seven.file)], offLog);
  runLogged("verify_package --archive zip", process.execPath, ["scripts/verify_package.cjs", "--archive", path.join(RELEASE_DIR, zip.file)], offLog);
  const privacy = path.join(ROOT, "scripts", "privacy_clean.py");
  if (fs.existsSync(privacy)) runLogged("privacy_clean --check", process.platform === "win32" ? "python" : "python3", [privacy, "--check"], offLog);

  // 2) 三个包的文件清单先查：不得混入个人库 / 备份 / 日志 / 文档。
  const apkFile = path.join(RELEASE_DIR, apk.file);
  const sevenFile = path.join(RELEASE_DIR, seven.file);
  const zipFile = path.join(RELEASE_DIR, zip.file);
  const ex = path.join(state.runDir, "extract");
  state.archiveEntryCounts = {};
  for (const [label, file] of [["APK", apkFile], ["7z", sevenFile], ["zip", zipFile]]) {
    const count = assertArchiveEntriesClean(file, label);
    state.archiveEntryCounts[label] = count;
    fs.appendFileSync(vlog, `  [ok] ${label} 条目 ${count} 条：无个人库 / 备份 / 日志 / Markdown\n`, "utf8");
    note(`    ✓ ${label} 条目 ${count}：无个人库、备份、日志或文档`);
  }

  // 3) APK 里必须是本仓库的界面 / 共享数据层 / 当前引擎，不能是旧产物。
  const apkApp = path.join(ex, "apk-app");
  for (const [rel, src] of [
    ["assets/public/app.js", "renderer/app.js"],
    ["assets/public/style.css", "renderer/style.css"],
    ["assets/public/manual.js", "renderer/manual.js"],
    ["assets/public/bond-math.js", "renderer/bond-math.js"],
  ]) {
    const got = sevenExtract(apkFile, rel, apkApp);
    if (sha256File(got) !== sha256File(path.join(ROOT, src))) {
      throw new Error(`APK 里的 ${rel} 与仓库源不一致`);
    }
    fs.appendFileSync(vlog, `  [ok] APK ${rel} 与仓库源逐字节一致\n`, "utf8");
    note(`    ✓ APK ${rel} 与仓库源一致`);
  }
  const apkSharedCount = verifyApkSharedSources(apkFile, ex);
  fs.appendFileSync(vlog, `  [ok] APK 共享数据层 ${apkSharedCount} 个 .mjs 与仓库逐字节一致\n`, "utf8");
  note(`    ✓ APK 共享数据层 ${apkSharedCount} 个文件与仓库一致`);
  const apkEngine = sevenExtract(apkFile, "assets/public/engine-ts/web.js", path.join(ex, "apk-engine"));
  if (sha256File(apkEngine) !== sha256File(path.join(ROOT, "dist", "engine-ts", "web.js"))) {
    throw new Error("APK 里的 engine-ts/web.js 与仓库 dist 不一致（可能又打进了旧引擎）");
  }
  fs.appendFileSync(vlog, "  [ok] APK assets/public/engine-ts/web.js 与 dist 一致\n", "utf8");
  note("    ✓ APK 引擎 web.js 与仓库 dist 一致（含本轮改动）");

  // 4) APK 版本号 / 签名证书。
  const aapt2 = findBuildTool("aapt2");
  if (!aapt2) throw new Error("找不到 aapt2：无法核对 APK 版本。");
  {
    const r = spawnSync(aapt2, ["dump", "badging", apkFile], { encoding: "utf8", windowsHide: true });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error("aapt2 dump badging 失败");
    const m = /versionCode='(\d+)' versionName='([^']+)'/.exec(r.stdout || "");
    if (!m || Number(m[1]) !== Number(mf.androidVersionCode) || m[2] !== mf.androidVersionName) {
      throw new Error(`APK 版本与清单不一致：badging=${m && m[1] + "/" + m[2]} manifest=${mf.androidVersionCode}/${mf.androidVersionName}`);
    }
    fs.appendFileSync(vlog, `  [ok] aapt2: versionCode=${m[1]} versionName=${m[2]}\n`, "utf8");
    note(`    ✓ APK 版本 ${m[2]} / ${m[1]}`);
  }
  const certSha256 = verifyApkCertificate(apkFile);
  state.androidCertSha256 = certSha256;
  fs.appendFileSync(vlog, `  [ok] APK 签名证书 SHA-256 ${certSha256}\n`, "utf8");
  note(`    ✓ APK 签名校验通过，证书指纹 ${certSha256.slice(0, 8)}…${certSha256.slice(-8)}`);

  // 5) APK / Windows 的静态库体检（用 schema 的完整 USER_TABLES，不只官方脚本里那 5 张）。
  const apkDb = sevenExtract(apkFile, "assets/public/db/game.db", path.join(ex, "apk-db"));
  inspectGameDb(apkDb, "APK game.db", vlog);
  inspectGameDb(path.join(APP_DIR, "db", "game.db"), "Windows game.db", vlog);

  // 6) Windows asar：版本、main / shared 全量源文件与界面文件哈希、无个人/开发文件。
  const asar = require("@electron/asar");
  const asarFile = path.join(APP_DIR, "resources", "app.asar");
  requireFile(asarFile, "app.asar");
  const asarNames = asar.listPackage(asarFile).map((n) => n.replace(/\\/g, "/"));
  const badNames = asarNames.filter(isForbiddenArchiveEntry);
  if (badNames.length) throw new Error(`app.asar 出现可疑文件：${badNames.slice(0, 5).join(", ")}`);
  const asarPkg = JSON.parse(asar.extractFile(asarFile, "package.json").toString("utf8"));
  if (asarPkg.version !== version) throw new Error(`app.asar package.json version=${asarPkg.version}，期望 ${version}`);
  const asarSourceCount = verifyWindowsAsarSources(asarFile);
  fs.appendFileSync(vlog, `  [ok] app.asar ${asarNames.length} 条，version=${version}，main / shared 全量及界面 ${asarSourceCount} 个源文件与仓库逐字节一致\n`, "utf8");
  note(`    ✓ Windows app.asar 版本、${asarSourceCount} 个源文件与仓库一致`);

  // 7) Windows dist/engine-ts 与仓库 dist 一致（worker + 安卓 web 两份）。
  for (const f of ["worker.mjs", "web.js", "web.mjs"]) {
    const a = path.join(APP_DIR, "dist", "engine-ts", f);
    const b = path.join(ROOT, "dist", "engine-ts", f);
    if (!fs.existsSync(a) || sha256File(a) !== sha256File(b)) throw new Error(`Windows dist/${f} 与仓库 dist 不一致`);
  }
  fs.appendFileSync(vlog, "  [ok] Windows dist/engine-ts/{worker.mjs,web.js,web.mjs} 与仓库 dist 一致\n", "utf8");
  note("    ✓ Windows 引擎三份产物与仓库 dist 一致");

  // 8) zip / 7z 的 app.asar、game.db 与目录哈希一致（防压错旧目录）。
  for (const [label, art] of [["7z", seven], ["zip", zip]]) {
    const out = path.join(ex, `${label}-compare`);
    const a = sevenExtract(path.join(RELEASE_DIR, art.file), "MyFGOApp/resources/app.asar", out);
    if (sha256File(a) !== sha256File(asarFile)) throw new Error(`${label} 里的 app.asar 与 Windows 目录不一致`);
    const g = sevenExtract(path.join(RELEASE_DIR, art.file), "MyFGOApp/db/game.db", out);
    if (sha256File(g) !== sha256File(path.join(APP_DIR, "db", "game.db"))) throw new Error(`${label} 里的 game.db 与 Windows 目录不一致`);
    fs.appendFileSync(vlog, `  [ok] ${label} app.asar / game.db 与目录一致\n`, "utf8");
    note(`    ✓ ${label} 内 app.asar / game.db 与目录一致`);
  }

  // 9) 最终发布说明：手写部分保留、下载表已按真实清单补齐。
  checkFinalNotes(state, version);
  fs.appendFileSync(vlog, "  [ok] 最终 RELEASE_NOTES 下载表与清单一致，无禁用词\n", "utf8");
  note("    ✓ 最终发布说明与清单一致");
}

async function restore(state) {
  requireFile(path.join(state.dbBackupDir, "fgo_data.db"), "个人库备份");
  const target = path.join(APP_DIR, "db", "fgo_data.db");
  fs.copyFileSync(path.join(state.dbBackupDir, "fgo_data.db"), target);
  for (const suffix of ["-wal", "-shm"]) {
    const src = path.join(state.dbBackupDir, `fgo_data.db${suffix}`);
    if (fs.existsSync(src)) fs.copyFileSync(src, target + suffix);
  }
  const ev = path.join(state.dbBackupDir, "event_bond_bonus.json");
  if (fs.existsSync(ev)) fs.copyFileSync(ev, path.join(APP_DIR, "db", "event_bond_bonus.json"));
  const bk = path.join(state.dbBackupDir, "backup");
  if (fs.existsSync(bk)) fs.cpSync(bk, path.join(APP_DIR, "db", "backup"), { recursive: true, force: true });
  const got = sha256File(target);
  if (got !== state.originalDbHash) throw new Error(`回填后的个人库 hash ${got} 与原 hash ${state.originalDbHash} 不一致！`);
  state.restoredDbHash = got;
  log(`    已回填个人库（SHA-256 ${got.slice(0, 12)}…，与出包前一致）`);
}

// ---------------------------------------------------------------- 检查模式与报告

function printHelp() {
  console.log(`FGO牵绊推荐器 一键本地发版（不 push、不上传）

用法：
  node scripts/release.mjs --version 0.4.7 --notes-file .temp\\notes-v0.4.7.md
       [--dynamic-file .temp\\动态文案-v0.4.7.txt]
       [--skip-tests] [--close-app] [--compatible-from 0.1.9]
  node scripts/release.mjs --check --version 0.4.7 --notes-file ...
  node scripts/release.mjs --resume .temp\\release-runs\\v0.4.7-YYYYMMDD-HHMMSS

流程：检查 → 测试 → bump 提交 → 备份个人库/移走 asar.bak → 放发布说明 → build_all →
      独立核验 → 回填测试库（结束）。不执行 git push，不建 GitHub Release，不上传任何东西。

--version 省略时，把 package.json 的 patch 版本 +1。
--notes-file 是手写说明（# 标题、> 摘要可选、## 一、…、升级与兼容、旧版更新器的残留）；
  build_all 会保留手写部分并补「下载 / 安装 / 隐私 / 校验」；脚本会检查禁用词。
--dynamic-file 可选：B 站动态文案（复制成 release/动态文案-v<ver>.txt）。
--skip-tests 跳过测试（明确知道刚跑过时用）；--close-app 允许脚本优雅关闭正在运行的应用。
--check 只做前置检查，不写文件、不提交、不出包。
--resume <运行目录> 从 state.json 里最后成功的步骤之后继续；每一步幂等，失败不用从头再来。

环境：可选 .temp/release-env.json（被 .gitignore 忽略）放本机工具链：
  {"JAVA_HOME":"…","ANDROID_HOME":"…","GRADLE_USER_HOME":"…","npm_config_cache":"…"}
日志与状态：.temp/release-runs/<ver>-<时间>/{state.json,report.json,logs/}。`);
}

function preflightSummaryIssues(version, notesFile, dynamicFile) {
  const issues = [];
  try { requireBranchAndClean(); } catch (e) { issues.push(e.message); }
  const problems = toolchainProblems();
  if (problems.length) issues.push(...problems);
  try { requireFile(notesFile, "发布说明"); validateNotesFile(notesFile, version); } catch (e) { issues.push(e.message); }
  if (dynamicFile) { try { validateDynamicFile(dynamicFile, version); } catch (e) { issues.push(e.message); } }
  if (!fs.existsSync(path.join(APP_DIR, "db", "fgo_data.db"))) issues.push("找不到测试目录个人库（release/MyFGOApp/db/fgo_data.db）");
  return issues;
}

async function checkOnly(opts) {
  const cur = readPkg().version;
  const version = opts.version || bumpPatch(cur);
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`版本号格式不对：${version}`);
  if (!isNewer(version, cur)) throw new Error(`新版本 ${version} 必须高于当前 ${cur}`);
  if (!opts.notesFile) throw new Error("--check 需要 --notes-file");
  const notesFile = path.resolve(opts.notesFile);
  const issues = preflightSummaryIssues(version, notesFile, opts.dynamicFile ? path.resolve(opts.dynamicFile) : null);
  const pids = appProcessIds();
  if (pids.length && !opts.closeApp) issues.push(`应用正在运行（PID ${pids.join(", ")}）；实际运行前请先退出或加 --close-app`);
  if (issues.length) {
    console.log("检查未通过：");
    for (const x of issues) console.log("  ✗ " + x);
    process.exitCode = 1;
    return;
  }
  console.log("检查通过（没有修改文件、没有提交、没有出包、没有上传）：");
  console.log(`  当前 ${cur} → 目标 ${version}`);
  console.log(`  工作区干净，分支 main；本机工具链齐全`);
  console.log(`  发布说明：${notesFile}`);
  console.log(`  应用进程：${pids.length ? "运行中（--close-app 会关闭）" : "未运行"}`);
  console.log("  将执行：" + STAGE_ORDER.join(" → "));
  console.log("  不会 push，也不会创建 GitHub Release / 上传资产。");
}

function writeReport(state) {
  const manifest = readJson(path.join(RELEASE_DIR, `release-manifest-v${state.version}.json`));
  const report = {
    version: state.version,
    head: state.head || gitHead(),
    localOnly: true,
    pushed: false,
    uploaded: false,
    artifacts: manifest.artifacts.map((a) => ({ file: a.file, bytes: a.bytes, sha256: a.sha256 })),
    androidVersionName: manifest.androidVersionName,
    androidVersionCode: manifest.androidVersionCode,
    androidCertSha256: state.androidCertSha256 || null,
    archiveEntryCounts: state.archiveEntryCounts || null,
    restoredDbHash: state.restoredDbHash,
    originalDbHash: state.originalDbHash,
    dbBackupDir: state.dbBackupDir,
    asarBackupDir: state.asarBackupDir,
    notes: state.notesOutput,
    dynamic: state.dynamicOutput,
    runDir: state.runDir,
    logs: path.join(state.runDir, "logs"),
  };
  writeFile(path.join(state.runDir, "report.json"), JSON.stringify(report, null, 2) + "\n");
  return report;
}

// ------------------------------------------------------------------ 主流程

function parseArgs(argv) {
  const key = {
    "--version": "version", "--notes-file": "notesFile", "--dynamic-file": "dynamicFile",
    "--resume": "resume", "--compatible-from": "compatibleFrom",
  };
  const bool = {
    "--help": "help", "-h": "help", "--skip-tests": "skipTests", "--close-app": "closeApp",
    "--check": "check",
  };
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (bool[a]) { out[bool[a]] = true; continue; }
    if (key[a]) {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} 缺参数值`);
      out[key[a]] = v; continue;
    }
    throw new Error(`未知参数 ${a}（--help 查看用法）`);
  }
  return out;
}

async function main() {
  loadLocalEnv();
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { printHelp(); return; }
  if (opts.resume && opts.check) throw new Error("--resume 与 --check 不能同时用");
  if (opts.check) { await checkOnly(opts); return; }

  let state;
  if (opts.resume) {
    const runDir = path.resolve(process.cwd(), opts.resume);
    const sp = statePathOf(runDir);
    if (!fs.existsSync(sp)) throw new Error(`找不到续跑状态：${sp}`);
    state = readJson(sp);
    state.runDir = runDir;
    if (opts.version && opts.version !== state.version) throw new Error(`--version ${opts.version} 与本次运行 ${state.version} 不一致`);
    state.closeApp = state.closeApp || !!opts.closeApp;
    if (opts.skipTests) state.skipTests = true;
    if (!state.steps.preflight) {
      if (opts.notesFile) state.notesFile = path.resolve(opts.notesFile);
      if (opts.dynamicFile) state.dynamicFile = path.resolve(opts.dynamicFile);
    }
  } else {
    const pkg = readPkg();
    const current = pkg.version;
    const version = opts.version || bumpPatch(current);
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`版本号格式不对：${version}`);
    if (!isNewer(version, current)) throw new Error(`新版本 ${version} 必须高于当前 ${current}`);
    if (!opts.notesFile) throw new Error("缺少 --notes-file（本版发布说明）");
    state = newState(version, current, opts);
    log(`运行目录：${state.runDir}`);
    log(`目标：${current} → ${version}`);
  }

  const runStage = async (name, fn) => {
    if (state.steps[name]) { log(`  · 跳过 ${name}（已完成）`); return; }
    const label = STAGE_LABEL[name] || name;
    log(`\n▶ ${label}`);
    const t0 = Date.now();
    try {
      await fn(state);
    } catch (e) {
      state.status = "failed";
      state.failedStage = name;
      state.error = String(e && e.message ? e.message : e);
      saveState(state);
      throw e;
    }
    state.status = "running";
    state.steps[name] = { at: new Date().toISOString(), seconds: Math.round((Date.now() - t0) / 1000) };
    saveState(state);
    log(`  ✓ ${label}（${Math.round((Date.now() - t0) / 1000)}s）`);
  };

  try {
    await runStage("preflight", preflight);
    await runStage("tests", runTests);
    await runStage("bump", bump);
    await runStage("backup", backup);
    await runStage("notes", writeNotes);
    await runStage("build", build);
    await runStage("verify", verify);
    await runStage("restore", restore);
    state.status = "done";
    state.finishedAt = new Date().toISOString();
    saveState(state);
    const report = writeReport(state);
    console.log(`\n✓ v${state.version} 本地出包完成，尚未 push、未创建 Release、未上传。`);
    console.log("产物：");
    for (const a of report.artifacts) console.log(`  ${a.file}  ${a.bytes} B  ${a.sha256}`);
    console.log(`\n运行记录：${state.runDir}`);
    console.log(`  state.json / report.json / logs/`);
  } catch (e) {
    console.error(`\n✗ ${e && e.message ? e.message : e}`);
    if (state && state.runDir) {
      console.error(`\n运行目录：${state.runDir}`);
      console.error(`修好后续跑：node scripts/release.mjs --resume "${state.runDir}"`);
    }
    process.exitCode = 1;
  }
}

const IS_MAIN = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (IS_MAIN) {
  main().catch((e) => { console.error(e && e.stack ? e.stack : e); process.exitCode = 1; });
}

export {
  bumpPatch, isNewer, releaseBody, copyIssues, findBuildTool, inspectGameDb, sevenExtract,
  listArchiveEntries, isForbiddenArchiveEntry, assertArchiveEntriesClean,
  verifyApkSharedSources, verifyWindowsAsarSources, verifyApkCertificate,
};
