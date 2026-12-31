/**
 * 安卓（WebView）宿主启动脚本 —— 经典脚本，必须在 app.js **之前**加载
 *
 * 做三件事：
 *   1. 先给界面装一个「排队代理」：app.js 可以立刻调用 window.fgo.*，调用会排队等待
 *   2. 异步初始化：sql.js（WASM SQLite）+ 载入数据库 + 用 shared/domain 组装领域层
 *   3. 就绪后切到真实实现，并处理持久化（把内存库写回应用数据目录）
 *
 * 用法（由 scripts/android/build-web-bundle.mjs 组装到 index.html）：
 *   <script src="./vendor/sqljs/sql-wasm.js"></script>   <!-- 提供 window.initSqlJs -->
 *   <script src="./platforms/android/web-host/boot.js"></script>
 *   <script src="./app.js"></script>                     <!-- 界面，会调用 window.fgo.* -->
 *
 * 注意：本文件依赖 window.initSqlJs、window.Capacitor（可选）以及同目录的 ESM 模块。
 */

(function () {
  "use strict";

  // ---- 与 preload.js 完全一致的数据方法名 ----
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
    // 个人数据导出 / 导入（跨端迁移）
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

  const progressCallbacks = [];
  const pendingCalls = [];
  let realBridge = null;
  let initError = null;

  // -------------------------------------------------------------------------
  // 计算引擎：TypeScript Worker（与桌面同一份代码）—— **没有回退**
  //   · Worker 的 sql.js / wasm 从随包 `vendor/sqljs/` 取，库字节由主线程 `db.export()` 交过去
  //   · Worker 当「一次性」用：初始化失败、计算报错或被强制停止后直接 terminate 丢弃，
  //     下一次计算重新建一个（以前初始化失败会把 tsEngineFailure 焊死，整个会话都不能再算）。
  //     注意：这只是线程级隔离——Worker 和界面仍在同一个 WebView 渲染进程里。
  // -------------------------------------------------------------------------
  const TS_ENGINE_ENTRY = "./platforms/android/web-host/engine-worker.js";
  const TS_ENGINE_READY_TIMEOUT_MS = 15000; // 首次加载 sql.js + 引擎；真机慢，别设太紧
  const TS_CANCEL_GRACE_MS = 10000; // 点「停止」后等引擎体面收尾的时限；超时强制终止 Worker
  let tsEngineWorker = null;
  let tsEngineReady = null; // Promise：Worker 报 ready 之后 resolve
  let tsPending = null; // { resolve, reject, onDone }：同一时刻只允许一个计算
  let tsQueue = Promise.resolve();
  let tsCancelTimer = null;

  function tsErrText(err) {
    return (err && err.message) || String(err);
  }

  /** 丢弃当前 Worker（终止线程）；旧 Worker 之后的消息一概不再处理 */
  function dropTsEngine() {
    const worker = tsEngineWorker;
    tsEngineWorker = null;
    tsEngineReady = null;
    if (tsCancelTimer) {
      clearTimeout(tsCancelTimer);
      tsCancelTimer = null;
    }
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      try {
        worker.terminate();
      } catch (_) {
        /* 已经死了就无所谓 */
      }
    }
  }

  /** 当前 Worker 出事了：丢弃它并让等待中的计算立刻失败；下次计算会重新建一个 */
  function failTsEngine(worker, err) {
    if (!worker || worker !== tsEngineWorker) return;
    dropTsEngine();
    settlePending(err instanceof Error ? err : new Error(tsErrText(err)));
  }

  /** 建 Worker 并等它把 sql.js + 引擎都加载完；失败就丢弃并 reject（下次调用会重试） */
  function ensureTsEngine() {
    if (tsEngineWorker && tsEngineReady) return tsEngineReady;
    let worker;
    try {
      worker = new Worker(TS_ENGINE_ENTRY);
    } catch (err) {
      const e = new Error(tsErrText(err));
      e.tsInit = true;
      return Promise.reject(e);
    }
    tsEngineWorker = worker;
    tsEngineReady = new Promise((resolve, reject) => {
      let ready = false;
      let timer = null;
      const fail = (err) => {
        const e = err instanceof Error ? err : new Error(String(err));
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (ready) {
          failTsEngine(worker, e);
          return;
        }
        // 还没就绪：丢弃这个 Worker，下一次 ensureTsEngine 重新建
        if (worker === tsEngineWorker) dropTsEngine();
        else {
          try {
            worker.terminate();
          } catch (_) {
            /* ignore */
          }
        }
        e.tsInit = true;
        reject(e);
      };
      worker.onerror = (event) => {
        const message = (event && event.message) || "TS 引擎 Worker 出错";
        pushDiag("error", "TS 引擎 Worker 出错：" + message);
        fail(new Error(message));
      };
      worker.onmessage = (event) => {
        if (worker !== tsEngineWorker) return; // 已丢弃的旧 Worker
        const msg = event && event.data;
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "ready") {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          ready = true;
          pushDiag("info", "TS 引擎 Worker 已就绪");
          resolve(true);
          return;
        }
        if (msg.type === "progress") {
          emitProgress(msg.line);
          noteCalcProgress(msg.line);
          return;
        }
        if (msg.type === "result") {
          settlePending(null, msg.payload);
          return;
        }
        if (msg.type === "error") {
          const err = new Error(msg.message || "计算失败");
          if (!ready) fail(err);
          else failTsEngine(worker, err); // 这次计算失败后 Worker 不再复用
        }
      };
      // 15 秒还没 ready 就当不可用（真机上几千毫秒都可能，别设太紧）；下次点计算会重建
      timer = setTimeout(() => fail(new Error("TS 引擎 Worker 启动超时")), TS_ENGINE_READY_TIMEOUT_MS);
    });
    tsEngineReady.catch(() => {}); // 没人 await 时不要变成 unhandledrejection
    return tsEngineReady;
  }

  function settlePending(err, payload) {
    const pending = tsPending;
    tsPending = null;
    if (tsCancelTimer) {
      clearTimeout(tsCancelTimer);
      tsCancelTimer = null;
    }
    if (!pending) return;
    pending.done = true;
    if (err) pending.reject(err);
    else pending.resolve(payload);
    for (const cb of pending.onDone) {
      try {
        cb();
      } catch (_) {
        /* 通知失败不影响结果 */
      }
    }
  }

  /** 一次计算：库字节交过去，进度走 emitProgress，结果原样返回（与桌面同结构）。
   *  排队轮到自己时才确保 Worker 可用：前一个计算把 Worker 弄坏了，这里会重新建一个。 */
  function tsCalculate(payload) {
    // 串行化：界面会连着调（主结果 + 各个种子预设），Worker 侧一次只算一个
    const run = tsQueue.then(async () => {
      await ensureTsEngine();
      return await new Promise((resolve, reject) => {
        // 引擎只读静态数据：直接给随包 game.db 的一份副本（不再把 15MB 的整库导出来）
        const gameBytes = window.__fgoGameBytes;
        if (!gameBytes) {
          reject(new Error("静态数据还没就绪"));
          return;
        }
        const bytes = new Uint8Array(gameBytes.length);
        bytes.set(gameBytes);
        tsPending = { resolve, reject, onDone: [], done: false };
        try {
          tsEngineWorker.postMessage(
            { type: "calc", dbBytes: bytes.buffer, request: payload },
            [bytes.buffer],
          );
        } catch (err) {
          tsPending = null;
          dropTsEngine(); // 发不出去也不复用这个 Worker
          reject(err);
        }
      });
    });
    tsQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** 取消：TS Worker 走"置标志"（引擎让步时读到）；超过宽限期还没收尾就强制终止 Worker */
  function cancelTsEngine() {
    const worker = tsEngineWorker;
    const pending = tsPending;
    if (!worker || !pending) return false;
    try {
      worker.postMessage({ type: "cancel" });
    } catch (err) {
      failTsEngine(worker, new Error("无法通知计算线程停止：" + tsErrText(err)));
      return true;
    }
    if (tsCancelTimer) clearTimeout(tsCancelTimer);
    tsCancelTimer = setTimeout(() => {
      tsCancelTimer = null;
      if (tsPending !== pending) return; // 已经正常收尾
      pushDiag("warn", `已请求停止，但 ${TS_CANCEL_GRACE_MS / 1000} 秒内计算未收尾，强制终止计算线程`);
      failTsEngine(worker, new Error("计算已停止（长时间没有响应，已强制终止计算线程）。可重新点「开始计算」。"));
    }, TS_CANCEL_GRACE_MS);
    return true;
  }

  // -------------------------------------------------------------------------
  // 诊断日志（本地文件 + 内存环形缓冲，界面设置里可读取/复制）
  //   记：脚本报错、未处理的 Promise、初始化失败、引擎报错、头像下载失败、保存失败
  //   注意：安卓没有"程序目录"给用户翻，所以不做成文件给用户找，而是让界面能直接复制
  // -------------------------------------------------------------------------
  const DIAG_FILE = "fgobond-log.txt";
  const DIAG_MAX_LINES = 200;
  const diagLines = [];
  let diagSaveTimer = null;
  let diagRestoredPromise = null;

  /**
   * 启动时把上一次会话的诊断日志读进内存。以前 diagLines 每次从空数组开始，第一次落盘
   * 就把上一次闪退留下的日志整份覆盖掉了（用户 2026-12-27 反馈「闪退再打开完全重置」）。
   * 只保留最近 200 行；新会话的行通过 unshift 排在旧行后面，落盘时一起写回。
   */
  function ensureDiagRestored() {
    if (diagRestoredPromise) return diagRestoredPromise;
    diagRestoredPromise = (async () => {
      const fs = getFilesystem();
      if (!fs) return;
      try {
        const res = await fs.readFile({ path: DIAG_FILE, directory: "DATA" });
        if (res && typeof res.data === "string" && res.data) {
          const oldLines = res.data.split(/\r?\n/).filter((s) => s.length > 0).slice(-DIAG_MAX_LINES);
          if (oldLines.length) diagLines.unshift(...oldLines);
          if (diagLines.length > DIAG_MAX_LINES) diagLines.splice(0, diagLines.length - DIAG_MAX_LINES);
        }
      } catch (_) {
        /* 没有旧文件 / 读不到都当首次启动 */
      }
    })();
    return diagRestoredPromise;
  }

  function pushDiag(level, message) {
    let line;
    try {
      line = `[${new Date().toISOString()}] ${level}: ${message}`;
      diagLines.push(line);
      if (diagLines.length > DIAG_MAX_LINES) diagLines.splice(0, diagLines.length - DIAG_MAX_LINES);
      console.log("[diag]", line);
    } catch (_) {
      return;
    }
    scheduleDiagSave();
  }

  function scheduleDiagSave() {
    if (diagSaveTimer) return;
    diagSaveTimer = setTimeout(async () => {
      diagSaveTimer = null;
      await ensureDiagRestored(); // 先读回旧日志再写，绝不能用新会话内容覆盖上一次的记录
      const fs = getFilesystem();
      if (!fs) return;
      try {
        const p = fs.writeFile({
          path: DIAG_FILE,
          directory: "DATA",
          data: diagLines.join("\n"),
          recursive: true,
        });
        if (p && typeof p.catch === "function") p.catch(() => {});
      } catch (_) {
        /* ignore */
      }
    }, 800);
  }

  // 计算过程的工作记录：写进同一份持久化诊断日志。计算把 WebView 的 Worker 打崩时，
  // 不会有 catch / onerror 可写；重启后至少能看到「开始计算 + 最后一次进度」。
  let lastCalcDiagProgressAt = 0;
  function calcBriefForDiag(payload) {
    try {
      const p = payload || {};
      const parts = [
        `mode=${p.mode || "normal"}`,
        `box=${Array.isArray(p.box) ? p.box.length : "?"}`,
        `sort=${p.sortMode || "-"}`,
        `baseBond=${Number(p.baseBond || 0)}`,
        `costLimit=${p.costLimit ?? "-"}`,
        `topN=${p.topN ?? "-"}`,
        `super=${Number(p.superMode || 0)}`,
        `timeoutMs=${p.timeoutMs ?? "-"}`,
      ];
      if (p.strategy) parts.push(`strategy=${p.strategy}`);
      if (p.searchOrder) parts.push(`searchOrder=${p.searchOrder}`);
      if (p.neighborhood) parts.push(`neighborhood=${p.neighborhood}`);
      return parts.join(" ");
    } catch (_) {
      return "";
    }
  }
  function noteCalcProgress(line) {
    try {
      const now = Date.now();
      if (now - lastCalcDiagProgressAt < 5000) return;
      lastCalcDiagProgressAt = now;
      const s = String(line == null ? "" : line).replace(/\s+/g, " ").trim().slice(0, 180);
      if (s) pushDiag("info", "计算进度：" + s);
    } catch (_) {
      /* 诊断不能影响计算 */
    }
  }

  window.addEventListener("error", (event) => {
    const where = event && event.filename ? ` @ ${event.filename}:${event.lineno}` : "";
    pushDiag("error", `${(event && event.message) || "脚本错误"}${where}`);
  });
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event && event.reason;
    pushDiag("rejection", (reason && (reason.message || reason)) || "未处理的 Promise 拒绝");
  });

  function emitProgress(text) {
    for (const cb of progressCallbacks) {
      try {
        cb(String(text ?? ""));
      } catch (_) {
        /* ignore */
      }
    }
  }

  function makeDeferred(methodName) {
    return function deferredMethod(...args) {
      return new Promise((resolve, reject) => {
        if (realBridge) {
          try {
            resolve(realBridge[methodName](...args));
          } catch (err) {
            reject(err);
          }
          return;
        }
        if (initError) {
          reject(initError);
          return;
        }
        pendingCalls.push({ methodName, args, resolve, reject });
      });
    };
  }

  // ---- 先装代理，界面可以马上用 ----
  const api = {};
  for (const name of DATA_METHODS) api[name] = makeDeferred(name);

  // 平台能力：安卓版暂不支持的部分给出明确提示（而不是静默失败）
  api.calculate = makeDeferred("calculate");
  api.cancelEngine = () => {
    // TS 引擎：置标志，引擎在搜索循环里让步时读到 ⇒ 超级模式体面收尾、普通模式抛「已取消」；
    // 10 秒还没收尾（或者引擎卡死读不到标志）就由 cancelTsEngine 里的定时器强制终止 Worker。
    // 等本次计算真正结束再 resolve：界面在算完停止前一直保持「正在终止计算…」，也不会紧接着再点计算。
    const pending = tsPending;
    if (!cancelTsEngine()) return Promise.resolve({ ok: true });
    if (!pending) return Promise.resolve({ ok: true, graceful: true });
    return new Promise((resolve) => {
      if (pending.done) {
        resolve({ ok: true, graceful: true });
        return;
      }
      pending.onDone.push(() => resolve({ ok: true, graceful: true }));
    });
  };
  // 安卓「更新数据」：下载项目云端预建好的静态数据包（见下方「游戏数据更新」）。
  api.checkDataUpdate = () => androidCheckDataUpdate();
  api.updateData = () => androidUpdateData();
  api.resetStaticData = () =>
    Promise.reject(new Error("安卓版暂不支持重置静态数据；可卸载重装以恢复初始数据"));
  // ---- 检查软件更新：安卓本来就没有桌面那套更新器（更新＝覆盖安装 APK），只查最新版本号并给链接 ----
  const UPDATE_SOURCES = [
    {
      key: "jsdelivr",
      label: "jsDelivr CDN",
      url: "https://fastly.jsdelivr.net/gh/NOBU1999/FGOBondApp@main/package.json",
      kind: "package",
    },
    {
      key: "jsdelivr-tags",
      label: "jsDelivr 版本列表",
      url: "https://data.jsdelivr.com/v1/packages/gh/NOBU1999/FGOBondApp",
      kind: "jsversions",
    },
    {
      key: "github",
      label: "GitHub Releases",
      url: "https://api.github.com/repos/NOBU1999/FGOBondApp/releases/latest",
      kind: "github",
    },
    {
      key: "tuna",
      label: "清华 GitHub 镜像",
      url: "https://mirrors.tuna.tsinghua.edu.cn/github-release/NOBU1999/FGOBondApp/LatestRelease/",
      kind: "html",
    },
  ];
  const GITHUB_RELEASES_URL = "https://github.com/NOBU1999/FGOBondApp/releases";
  const GITHUB_RELEASES_API = "https://api.github.com/repos/NOBU1999/FGOBondApp/releases?per_page=20";
  const BILIBILI_DYNAMIC_URL = "https://space.bilibili.com/431124482/dynamic";

  function parseVersion(text) {
    const m = String(text || "").match(/(\d+)\.(\d+)\.(\d+)/);
    return m ? { raw: m[0], parts: [Number(m[1]), Number(m[2]), Number(m[3])] } : null;
  }

  function versionNewer(a, b) {
    const pa = parseVersion(a);
    const pb = parseVersion(b);
    if (!pa || !pb) return false;
    for (let i = 0; i < 3; i += 1) {
      if (pa.parts[i] !== pb.parts[i]) return pa.parts[i] > pb.parts[i];
    }
    return false;
  }

  /**
   * 当前版本号。安卓没有 version.json、也没有 Electron 的 app.getVersion()，
   * 只能用打包时注入的 `window.__FGO_APP_VERSION`（形如 `0.3.1+261025`，尾巴是构建日期）。
   * ⚠️ 2026-10-27 修：这里原来读的是 `api.info.version`，而 `api.info` 从来没被赋值过
   * ⇒ 「检查更新」一直显示 V0.0.0。
   */
  function currentAppVersion() {
    const raw = String((typeof window !== "undefined" && window.__FGO_APP_VERSION) || "").trim();
    const v = parseVersion(raw);
    if (v) return v.raw; // "0.3.1+261025" → "0.3.1"
    return raw || "0.0.0";
  }

  api.checkAppUpdate = async () => {
    const current = currentAppVersion();
    const checks = [];
    const candidates = [];
    let extractNotes = (text) => String(text || "").slice(0, 500);
    try {
      ({ extractReleaseNotes: extractNotes } = await import("../../../shared/domain/release-notes.mjs"));
    } catch (_) {
      /* 兜底：共用截取模块没加载到就仍显示前 500 字 */
    }
    for (const source of UPDATE_SOURCES) {
      try {
        const resp = await fetch(source.url, { cache: "no-store" });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const text = await resp.text();
        if (source.kind === "package") {
          const data = JSON.parse(text);
          const v = parseVersion(data.version);
          if (!v) throw new Error("没有版本号");
          checks.push({ key: source.key, label: source.label, ok: true, version: v.raw });
          candidates.push({ version: v.raw, releaseUrl: GITHUB_RELEASES_URL, notes: "", source });
        } else if (source.kind === "jsversions") {
          const data = JSON.parse(text);
          let bestVersion = null;
          for (const item of Array.isArray(data.versions) ? data.versions : []) {
            const raw = typeof item === "string" ? item : item && item.version;
            const v = parseVersion(raw);
            if (v && (!bestVersion || versionNewer(v.raw, bestVersion))) bestVersion = v.raw;
          }
          if (!bestVersion) throw new Error("版本列表里没有版本号");
          checks.push({ key: source.key, label: source.label, ok: true, version: bestVersion });
          candidates.push({ version: bestVersion, releaseUrl: GITHUB_RELEASES_URL, notes: "", source });
        } else if (source.kind === "github") {
          const data = JSON.parse(text);
          const v = parseVersion(data.tag_name || data.name);
          if (!v) throw new Error("没有版本号");
          checks.push({ key: source.key, label: source.label, ok: true, version: v.raw });
          candidates.push({
            version: v.raw,
            releaseUrl: data.html_url || GITHUB_RELEASES_URL,
            notes: extractNotes(data.body || ""),
            source,
          });
        } else {
          const v = parseVersion(text);
          if (!v) throw new Error("镜像页里没有版本号");
          checks.push({ key: source.key, label: source.label, ok: true, version: v.raw });
          candidates.push({ version: v.raw, releaseUrl: GITHUB_RELEASES_URL, notes: "", source });
        }
      } catch (err) {
        checks.push({
          key: source.key,
          label: source.label,
          ok: false,
          detail: String((err && err.message) || err),
        });
      }
    }
    // 各源都拿完后取最高版本，别被 CDN 的旧缓存卡住；同版本优先用 GitHub Releases（带更新说明）
    let found = null;
    for (const c of candidates) {
      const better = !found || versionNewer(c.version, found.version);
      const sameGithub = !!found && c.version === found.version && c.source.kind === "github" && found.source.kind !== "github";
      if (better || sameGithub) found = c;
    }
    if (!found) {
      return {
        ok: false,
        current,
        checks,
        message: "所有更新源都连不上（可能是网络问题）",
        githubUrl: GITHUB_RELEASES_URL,
        bilibiliUrl: BILIBILI_DYNAMIC_URL,
      };
    }
    return {
      ok: true,
      current,
      latest: found.version,
      hasUpdate: versionNewer(found.version, current),
      source: { key: found.source.key, label: found.source.label },
      releaseUrl: found.releaseUrl || GITHUB_RELEASES_URL,
      notes: found.notes || "",
      checks,
      githubUrl: GITHUB_RELEASES_URL,
      bilibiliUrl: BILIBILI_DYNAMIC_URL,
      androidNote: "安卓版请下载新版 APK 覆盖安装（个人数据保留）",
    };
  };
  // 更新日志：取 GitHub Releases 列表（最近 20 个正式发布），每版只保留更新内容。
  api.getChangelog = async () => {
    const current = currentAppVersion();
    try {
      const resp = await fetch(GITHUB_RELEASES_API, {
        cache: "no-store",
        headers: { Accept: "application/vnd.github+json" },
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      if (!Array.isArray(data)) throw new Error("GitHub 返回的格式不对");
      const { extractReleaseNotes } = await import("../../../shared/domain/release-notes.mjs");
      const releases = data
        .filter((r) => r && !r.draft && !r.prerelease)
        .map((r) => {
          const v = parseVersion(r.tag_name || r.name);
          if (!v) return null;
          const notes = extractReleaseNotes(r.body || "");
          if (!notes) return null;
          return {
            version: v.raw,
            tag: String(r.tag_name || `v${v.raw}`),
            publishedAt: r.published_at || "",
            url: r.html_url || GITHUB_RELEASES_URL,
            notes,
          };
        })
        .filter(Boolean)
        .sort((a, b) => (versionNewer(a.version, b.version) ? -1 : versionNewer(b.version, a.version) ? 1 : 0));
      if (!releases.length) throw new Error("没有可显示的更新日志");
      return { ok: true, current, releases };
    } catch (err) {
      return { ok: false, current, releases: [], message: String((err && err.message) || err) };
    }
  };
  // 用系统浏览器打开链接（安卓走 WebView 的外链处理）
  api.openExternal = async (url) => {
    const target = String(url || "");
    if (!/^https:\/\//i.test(target)) throw new Error("不允许打开的链接");
    window.open(target, "_blank");
    return { ok: true, url: target };
  };
  // ---- 导出文本文件（导出 JSON / 反馈摘要） ----
  //   安卓 WebView 不处理 <a download>，所以「点了没反应」——这里改成：
  //   ① 写进系统的「文档」目录（文件管理器能看到）；② 没权限就落到应用数据目录；
  //   ③ 都不行就复制到剪贴板，保证一定有反馈。
  api.saveTextFile = async (payload) => {
    const rawName = String((payload && payload.name) || "export.json");
    const name = rawName.replace(/[\\/:*?"<>|\s]+/g, "_");
    const text = String((payload && payload.text) ?? "");
    const fs = getFilesystem();
    if (fs) {
      try {
        const r = await fs.writeFile({
          path: name,
          data: text,
          directory: "DOCUMENTS",
          encoding: "utf8",
          recursive: true,
        });
        return { ok: true, path: "文档/" + name, uri: (r && r.uri) || "" };
      } catch (_) {
        /* 没有存储权限时继续往下走 */
      }
      try {
        const r = await fs.writeFile({
          path: name,
          data: text,
          directory: "DATA",
          encoding: "utf8",
          recursive: true,
        });
        return { ok: true, path: "应用数据目录/" + name, uri: (r && r.uri) || "", fallback: true };
      } catch (_) {
        /* 继续往下走 */
      }
    }
    try {
      await api.copyText(text);
      return { ok: true, copied: true, path: "剪贴板" };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  };
  api.copyText = async (text) => {
    const value = String(text ?? "");
    try {
      await navigator.clipboard.writeText(value);
      return { ok: true };
    } catch (_) {
      // 兜底：选中提示
      try {
        const ta = document.createElement("textarea");
        ta.value = value;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        document.body.removeChild(ta);
        return { ok };
      } catch (err) {
        throw new Error("复制失败：请长按手动选择复制");
      }
    }
  };
  // ---- 头像：包内没有时按需下载（只下公开图片，不上传任何数据） ----
  //   包内的头像与随包数据库同一次构建产出，正常不会缺；缺了（例如出包时没网）
  //   就在这里补一张，写到应用数据目录，下次还在。
  //   另可选下载「头像扩展」（4 个阶段 + 全部灵衣），放 DATA/avatars-expansion 独立目录。
  const AVATAR_CDN = "https://static.atlasacademy.io/{region}/Faces/f_{code}.png";
  const AVATAR_REGIONS = ["JP", "CN"];
  const AVATAR_EXPANSION_DIR = "avatars-expansion";
  const AVATAR_EXPANSION_CONCURRENCY = 32;
  let avatarExpansionState = {
    downloading: false,
    total: 0,
    downloaded: 0,
    bytes: 0,
    failed: 0,
    startedAt: 0,
    finishedAt: 0,
  };

  function isPngBytes(bytes) {
    return !!bytes && bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  }

  function avatarVariantTools() {
    return window.__fgoAvatarVariants || null;
  }

  async function readAvatarFileDataUrl(relativePath) {
    const fs = getFilesystem();
    if (!fs) return null;
    try {
      const res = await fs.readFile({ path: relativePath, directory: "DATA" });
      const data = res && res.data;
      if (typeof data === "string" && data) return `data:image/png;base64,${data}`;
    } catch (_) {
      /* 还没下载过，属正常 */
    }
    return null;
  }

  async function readAvatarFromDataDir(id) {
    return await readAvatarFileDataUrl(`avatars/${id}.png`);
  }

  async function readAvatarVariantFromDataDir(id, variant) {
    const tools = avatarVariantTools();
    if (!tools) return null;
    const file = tools.avatarVariantFileName(id, variant);
    if (!file) return null;
    return await readAvatarFileDataUrl(`${AVATAR_EXPANSION_DIR}/${file}`);
  }

  async function downloadAvatarFaceBytes(faceCode) {
    let lastError = null;
    for (const region of AVATAR_REGIONS) {
      const url = AVATAR_CDN.replace("{region}", region).replace("{code}", String(faceCode));
      try {
        const resp = await fetch(url, { cache: "no-store" });
        if (!resp.ok) {
          lastError = new Error(`${region} HTTP ${resp.status}`);
          continue;
        }
        const bytes = new Uint8Array(await resp.arrayBuffer());
        if (!isPngBytes(bytes)) {
          lastError = new Error(`${region} 返回的不是 PNG`);
          continue;
        }
        return { bytes, region };
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error("下载失败");
  }

  async function downloadAvatar(id) {
    const { bytes } = await downloadAvatarFaceBytes(`${id}0`);
    const fs = getFilesystem();
    if (fs) {
      try {
        await fs.writeFile({
          path: `avatars/${id}.png`,
          directory: "DATA",
          data: bytesToBase64(bytes),
          recursive: true,
        });
      } catch (err) {
        pushDiag("warn", `头像落盘失败 ${id}：${(err && err.message) || err}`);
      }
    }
    return `data:image/png;base64,${bytesToBase64(bytes)}`;
  }

  /** 当前静态库应下载的全部头像变体（可列从者 × 4 阶段 + 全部灵衣） */
  function listAvatarExpansionEntries() {
    const tools = avatarVariantTools();
    if (!tools || !window.__fgoDb) return [];
    const entries = [];
    const visible = new Set();
    try {
      const res = window.__fgoDb.exec("SELECT id FROM servants WHERE collection_no > 0 ORDER BY collection_no");
      const rows = (res && res[0] && res[0].values) || [];
      for (const row of rows) {
        const sid = Number(row[0]);
        if (!Number.isSafeInteger(sid) || sid <= 0) continue;
        visible.add(sid);
        for (const stage of tools.AVATAR_STAGES) {
          const v = tools.normalizeAvatarVariant(stage);
          const faceCode = tools.avatarVariantFaceCode(sid, v);
          const file = tools.avatarVariantFileName(sid, v);
          if (v && faceCode && file) entries.push({ servantId: sid, variant: v, faceCode, file });
        }
      }
    } catch (err) {
      pushDiag("warn", "读取头像扩展从者清单失败：" + ((err && err.message) || err));
      return [];
    }
    try {
      const res = window.__fgoDb.exec(
        "SELECT DISTINCT servant_id, costume_id FROM servant_costume_traits ORDER BY servant_id, costume_id"
      );
      const rows = (res && res[0] && res[0].values) || [];
      for (const row of rows) {
        const sid = Number(row[0]);
        const cid = Number(row[1]);
        if (!visible.has(sid) || !Number.isSafeInteger(cid) || cid <= 0) continue;
        const v = tools.normalizeAvatarVariant(`costume_${cid}`);
        const faceCode = tools.avatarVariantFaceCode(sid, v);
        const file = tools.avatarVariantFileName(sid, v);
        if (v && faceCode && file) entries.push({ servantId: sid, variant: v, faceCode, file });
      }
    } catch (err) {
      pushDiag("warn", "读取头像扩展灵衣清单失败：" + ((err && err.message) || err));
    }
    return entries;
  }

  async function listAvatarExpansionFiles() {
    const fs = getFilesystem();
    const map = new Map();
    if (!fs || typeof fs.readdir !== "function") return map;
    try {
      const res = await fs.readdir({ path: AVATAR_EXPANSION_DIR, directory: "DATA" });
      for (const f of (res && res.files) || []) {
        if (f && f.type !== "directory") map.set(String(f.name), Number(f.size) || 0);
      }
    } catch (_) {
      /* 目录不存在 = 还没下载 */
    }
    return map;
  }

  api.getAvatarExpansionStatus = async () => {
    if (avatarExpansionState.downloading) {
      return {
        ok: true,
        downloading: true,
        installed: false,
        total: avatarExpansionState.total,
        downloaded: avatarExpansionState.downloaded,
        bytes: avatarExpansionState.bytes,
        failed: avatarExpansionState.failed,
        startedAt: avatarExpansionState.startedAt,
        finishedAt: 0,
      };
    }
    const entries = listAvatarExpansionEntries();
    const files = await listAvatarExpansionFiles();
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
      failed: avatarExpansionState.failed,
      startedAt: avatarExpansionState.startedAt,
      finishedAt: avatarExpansionState.finishedAt,
    };
  };

  api.downloadAvatarExpansion = async () => {
    if (avatarExpansionState.downloading) throw new Error("正在下载头像扩展，请稍候");
    const fs = getFilesystem();
    if (!fs) throw new Error("安卓文件系统不可用");
    const entries = listAvatarExpansionEntries();
    if (!entries.length) throw new Error("读不到从者名单，无法下载头像扩展");
    const files = await listAvatarExpansionFiles();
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
    avatarExpansionState = {
      downloading: true,
      total: entries.length,
      downloaded,
      bytes,
      failed: 0,
      startedAt,
      finishedAt: 0,
    };
    pushDiag("info", `开始下载从者头像扩展：需下载 ${pending.length} 张，已有 ${downloaded}/${entries.length}`);
    let next = 0;
    let failed = 0;
    let downloadedNow = 0;
    try {
      const worker = async () => {
        for (;;) {
          const i = next;
          next += 1;
          if (i >= pending.length) return;
          const e = pending[i];
          try {
            const { bytes: data } = await downloadAvatarFaceBytes(e.faceCode);
            await fs.writeFile({
              path: `${AVATAR_EXPANSION_DIR}/${e.file}`,
              directory: "DATA",
              data: bytesToBase64(data),
              recursive: true,
            });
            avatarExpansionState.downloaded += 1;
            avatarExpansionState.bytes += data.length;
            downloadedNow += 1;
          } catch (err) {
            avatarExpansionState.failed += 1;
            failed += 1;
            pushDiag("warn", `头像扩展下载失败 ${e.servantId}/${e.variant}：${(err && err.message) || err}`);
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(AVATAR_EXPANSION_CONCURRENCY, pending.length) }, worker)
      );
    } finally {
      avatarExpansionState.downloading = false;
      avatarExpansionState.finishedAt = Date.now();
    }
    const after = await listAvatarExpansionFiles();
    let afterDownloaded = 0;
    let afterBytes = 0;
    for (const e of entries) {
      if (!after.has(e.file)) continue;
      afterDownloaded += 1;
      afterBytes += after.get(e.file) || 0;
    }
    avatarExpansionState.downloaded = afterDownloaded;
    avatarExpansionState.bytes = afterBytes;
    const installed = afterDownloaded === entries.length;
    pushDiag(
      "info",
      `从者头像扩展下载结束：${afterDownloaded}/${entries.length}，新下 ${downloadedNow}，失败 ${failed}，共 ${(afterBytes / 1048576).toFixed(1)}MB`
    );
    return {
      ok: installed,
      total: entries.length,
      downloaded: afterDownloaded,
      downloadedNow,
      failed,
      bytes: afterBytes,
      startedAt,
      finishedAt: avatarExpansionState.finishedAt,
    };
  };

  api.deleteAvatarExpansion = async () => {
    if (avatarExpansionState.downloading) throw new Error("正在下载头像扩展，请稍候再删除");
    const fs = getFilesystem();
    if (!fs) throw new Error("安卓文件系统不可用");
    const files = await listAvatarExpansionFiles();
    let freedBytes = 0;
    for (const size of files.values()) freedBytes += size || 0;
    try {
      await fs.rmdir({ path: AVATAR_EXPANSION_DIR, directory: "DATA", recursive: true });
    } catch (err) {
      const msg = (err && err.message) || String(err);
      if (!/not exist|no such file|not found/i.test(msg)) throw err;
    }
    avatarExpansionState = {
      downloading: false,
      total: 0,
      downloaded: 0,
      bytes: 0,
      failed: 0,
      startedAt: 0,
      finishedAt: 0,
    };
    pushDiag("info", `已删除从者头像扩展：${files.size} 个文件，${(freedBytes / 1048576).toFixed(1)}MB`);
    return { ok: true, removed: files.size, freedBytes };
  };

  api.getAvatarData = async (id, variant) => {
    const key = String(id == null ? "" : id).replace(/[^0-9]/g, "");
    if (!key) return { ok: false, error: "无效的从者 ID" };
    const tools = avatarVariantTools();
    const v = tools ? tools.normalizeAvatarVariant(variant) : (!variant ? "1" : "");
    if (!v) return { ok: false, error: "无效的头像阶段" };
    try {
      if (v !== "1") {
        const local = await readAvatarVariantFromDataDir(key, v);
        if (local) return { ok: true, dataUrl: local, cached: true };
        return { ok: false, missing: true, error: "这张头像还没下载，请先在设置里下载从者头像扩展" };
      }
      const local = await readAvatarFromDataDir(key);
      if (local) return { ok: true, dataUrl: local, cached: true };
      const expandedBase = await readAvatarVariantFromDataDir(key, "1");
      if (expandedBase) return { ok: true, dataUrl: expandedBase, cached: true };
      const dataUrl = await downloadAvatar(key);
      return { ok: true, dataUrl, cached: false };
    } catch (err) {
      const message = (err && err.message) || String(err);
      pushDiag("warn", `头像获取失败 ${key}：${message}`);
      return { ok: false, error: message };
    }
  };

  // ---- 牵绊礼装卡面：更新数据带来的新礼装没有图时按需下载（与头像同一套做法） ----
  //   只服务牵绊礼装（通用系列 / 自定义 / 其他礼装都不走这里）。
  const CRAFT_FACE_CDN = "https://static.atlasacademy.io/{region}/EquipFaces/f_{id}0.png";

  async function readCraftFaceFromDataDir(id) {
    const fs = getFilesystem();
    if (!fs) return null;
    try {
      const res = await fs.readFile({ path: `craftface/${id}.png`, directory: "DATA" });
      const data = res && res.data;
      if (typeof data === "string" && data) return `data:image/png;base64,${data}`;
    } catch (_) {
      /* 还没下载过，属正常 */
    }
    return null;
  }

  async function downloadCraftFace(id) {
    let lastError = null;
    for (const region of AVATAR_REGIONS) {
      const url = CRAFT_FACE_CDN.replace("{region}", region).replace("{id}", String(id));
      try {
        const resp = await fetch(url, { cache: "no-store" });
        if (!resp.ok) {
          lastError = new Error(`${region} HTTP ${resp.status}`);
          continue;
        }
        const bytes = new Uint8Array(await resp.arrayBuffer());
        if (!isPngBytes(bytes)) {
          lastError = new Error(`${region} 返回的不是 PNG`);
          continue;
        }
        const fs = getFilesystem();
        if (fs) {
          try {
            await fs.writeFile({
              path: `craftface/${id}.png`,
              directory: "DATA",
              data: bytesToBase64(bytes),
              recursive: true,
            });
          } catch (err) {
            pushDiag("warn", `礼装卡面落盘失败 ${id}：${(err && err.message) || err}`);
          }
        }
        return `data:image/png;base64,${bytesToBase64(bytes)}`;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error("下载失败");
  }

  api.getCraftFaceData = async (id) => {
    const key = String(id == null ? "" : id).replace(/[^0-9]/g, "");
    if (!key || key === "0") return { ok: false, error: "无效的礼装 ID" };
    try {
      const local = await readCraftFaceFromDataDir(key);
      if (local) return { ok: true, dataUrl: local, cached: true };
      const dataUrl = await downloadCraftFace(key);
      return { ok: true, dataUrl, cached: false };
    } catch (err) {
      const message = (err && err.message) || String(err);
      pushDiag("warn", `礼装卡面获取失败 ${key}：${message}`);
      return { ok: false, error: message };
    }
  };

  // ---- 诊断日志读取/清空（初始化失败时也能用，所以不走排队代理） ----
  api.getDiagnosticLog = async () => {
    await ensureDiagRestored();
    const fs = getFilesystem();
    // 先强制刷一次：落盘是防抖的，直接读文件可能缺最新几行（而最新那几行往往就是要看的）
    if (fs) {
      try {
        await fs.writeFile({
          path: DIAG_FILE,
          directory: "DATA",
          data: diagLines.join("\n"),
          recursive: true,
        });
      } catch (_) {
        /* 刷不进去也无妨，下面读内存 */
      }
    }
    let persisted = "";
    if (fs) {
      try {
        const res = await fs.readFile({ path: DIAG_FILE, directory: "DATA" });
        if (res && typeof res.data === "string") persisted = res.data;
      } catch (_) {
        /* 没有文件就是还没记过 */
      }
    }
    return {
      ok: true,
      text: persisted || diagLines.join("\n"),
      path: `DATA/${DIAG_FILE}`,
    };
  };

  api.clearDiagnosticLog = async () => {
    await ensureDiagRestored();
    diagLines.length = 0;
    const fs = getFilesystem();
    if (fs) {
      try {
        await fs.writeFile({ path: DIAG_FILE, directory: "DATA", data: "", recursive: true });
      } catch (_) {
        /* ignore */
      }
    }
    return { ok: true };
  };

  api.onEngineProgress = (cb) => {
    if (typeof cb === "function") progressCallbacks.push(cb);
    return () => {
      const i = progressCallbacks.indexOf(cb);
      if (i >= 0) progressCallbacks.splice(i, 1);
    };
  };
  api.onMenuAction = () => () => {}; // 安卓没有系统菜单

  // 引擎外壳设置：手机端本来就把计算放在独立 Web Worker 里，没有可切换的选项
  api.getEngineIsolation = async () => ({ ok: true, isolated: false, supported: false, restartRequired: false });
  api.setEngineIsolation = async () => ({
    ok: false,
    error: "手机端的计算本来就跑在独立的 Worker 里，不需要这个选项",
  });

  window.fgo = api;

  // ---- 异步初始化 ----
  // v0.3.8：两个库
  //   随包 game.db      静态数据（从者 / 礼装 / 特性 / 灵衣）—— APK 里只读，换版自然跟着换
  //   DATA/fgo_data.db  个人数据（账号 / Box / 排除 / 冠位名单 / 预设 / 自定义礼装）—— 只写这一个
  // 两侧口径一致（桌面见 shared/storage/schema.mjs）：包内的静态数据永远优先，
  // 个人数据只存在自己的小文件里 ⇒ 覆盖安装不可能丢 Box，也不用再「搬个人表」。
  const DB_FILE_IN_APP = "fgo_data.db";
  const GAME_DB_FILE_IN_APP = "game.db";
  const DB_FILE_IN_PACKAGE = "./db/game.db";
  // 老版本单库里同时也存着静态数据：拆分时留一份原始备份（只留一次）
  const LEGACY_BACKUP_FILE = "fgo_data-before-0.3.8.db";
  const USER_META_KEYS = [
    "active_account_id",
    "server_region",
    "generic_bond_participation",
    "generic_bond_limits",
    "non_participating_craft_ids",
  ];
  const WRITE_METHODS = new Set([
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
    // 编队记忆（写库 + 落盘）
    "saveTeamMemory",
    // 导入个人数据 = 整份替换，必须立刻落盘（不防抖）
    "importPersonalData",
  ]);

  function base64ToBytes(b64) {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function bytesToBase64(bytes) {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function getFilesystem() {
    const cap = window.Capacitor;
    if (cap && cap.Plugins && cap.Plugins.Filesystem) return cap.Plugins.Filesystem;
    return null;
  }

  /** 读一个 app_meta 值；读不到返回空串（老库没有这个键也算"没有版本"） */
  function readMetaValue(db, key) {
    try {
      const res = db.exec(
        `SELECT value FROM app_meta WHERE key = '${String(key).replace(/'/g, "''")}'`
      );
      const row = res && res[0] && res[0].values && res[0].values[0];
      const value = row && row[0];
      return value === undefined || value === null ? "" : String(value);
    } catch (_) {
      return "";
    }
  }

  /** 读单个标量值（sql.js 的 exec 返回 [ { columns, values } ]） */
  function oneValue(db, sql) {
    const res = db.exec(sql);
    const row = res && res[0] && res[0].values && res[0].values[0];
    return row ? row[0] : null;
  }

  function staticTableExists(db, table) {
    try {
      const res = db.exec(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = '${String(table).replace(/'/g, "''")}'`
      );
      return !!(res && res[0] && res[0].values && res[0].values.length);
    } catch (_) {
      return false;
    }
  }

  function listTableColumns(db, table) {
    try {
      const res = db.exec('PRAGMA table_info("' + table + '")');
      const rows = (res && res[0] && res[0].values) || [];
      return rows.map((row) => String(row[1]));
    } catch (_) {
      return [];
    }
  }

  function readTableRows(db, table, columns) {
    const cols = columns || listTableColumns(db, table);
    if (!cols.length) return { columns: [], rows: [] };
    // ⚠️ 必须按列名取：`SELECT *` 在「源库列比目标库多」时会让插入的行宽对不上
    //    （老单库的 user_teams 有 result_id，新结构由 ALTER 加的列顺序也不一样）
    const list = cols.map((c) => '"' + c + '"').join(", ");
    const res = db.exec("SELECT " + list + ' FROM main."' + table + '"');
    return { columns: cols, rows: (res && res[0] && res[0].values) || [] };
  }

  function insertTableRows(db, table, data) {
    const rows = (data && data.rows) || [];
    if (!rows.length) return;
    const columns = data.columns;
    const placeholders = columns.map(() => "?").join(", ");
    const stmt = db.prepare(
      'INSERT INTO main."' + table + '" (' + columns.map((c) => '"' + c + '"').join(", ") +
        ") VALUES (" + placeholders + ")"
    );
    try {
      for (const row of rows) stmt.run(row);
    } finally {
      if (stmt && typeof stmt.free === "function") stmt.free();
    }
  }

  /** 把旧库的个人数据按列名搬进新库（列取交集，兼容旧版本缺列） */
  function carryUserTables(target, source, tables) {
    let carried = 0;
    for (const table of tables) {
      if (!staticTableExists(target, table) || !staticTableExists(source, table)) continue;
      const targetCols = listTableColumns(target, table);
      const sourceCols = listTableColumns(source, table);
      const shared = targetCols.filter((c) => sourceCols.indexOf(c) >= 0);
      if (!shared.length) continue;
      try {
        const payload = readTableRows(source, table, shared);
        if (!payload.rows.length) continue;
        target.exec('BEGIN');
        try {
          target.exec('DELETE FROM main."' + table + '"');
          insertTableRows(target, table, payload);
          target.exec("COMMIT");
        } catch (err) {
          target.exec("ROLLBACK");
          throw err;
        }
        carried += payload.rows.length;
      } catch (err) {
        pushDiag("warn", `静态数据刷新：搬移 ${table} 失败（已跳过该表）：${err && err.message ? err.message : err}`);
      }
    }
    // 修正 AUTOINCREMENT 序列，避免搬运后新插入的 id 冲突
    try {
      for (const table of tables) {
        if (!staticTableExists(target, table)) continue;
        const res = target.exec('SELECT COALESCE(MAX(rowid), 0) FROM main."' + table + '"');
        const maxRowId = Number((res && res[0] && res[0].values && res[0].values[0] && res[0].values[0][0]) || 0);
        target.exec("DELETE FROM main.sqlite_sequence WHERE name = '" + table + "'");
        target.exec("INSERT INTO main.sqlite_sequence(name, seq) VALUES('" + table + "', " + maxRowId + ")");
      }
    } catch (_) {
      /* 没有 sqlite_sequence 时忽略 */
    }
    return carried;
  }

  /** 读随包（assets）里的静态库原始字节 */
  async function loadPackageBytes() {
    const resp = await fetch(DB_FILE_IN_PACKAGE);
    if (!resp.ok) throw new Error("读不到随包数据库：" + DB_FILE_IN_PACKAGE);
    return new Uint8Array(await resp.arrayBuffer());
  }

  /** 读应用数据目录里的个人库（没有就是首次运行） */
  async function loadPersonalBytes() {
    const fs = getFilesystem();
    if (!fs) return null;
    try {
      const res = await fs.readFile({ path: DB_FILE_IN_APP, directory: "DATA" });
      const data = res && res.data;
      if (typeof data === "string") return base64ToBytes(data);
      if (data && typeof data.text === "function") return new Uint8Array(await data.arrayBuffer());
      return null;
    } catch (_) {
      return null;
    }
  }

  /** 老单库只备份一次（拆分前那份，里面同时有静态与个人数据） */
  async function backupLegacyOnce(bytes) {
    const fs = getFilesystem();
    if (!fs) return;
    try {
      const res = await fs.readFile({ path: LEGACY_BACKUP_FILE, directory: "DATA" });
      if (res && res.data) return; // 已经备份过
    } catch (_) {
      /* 没有备份文件 → 下面写一份 */
    }
    try {
      await fs.writeFile({
        path: LEGACY_BACKUP_FILE,
        directory: "DATA",
        data: bytesToBase64(bytes),
        recursive: true,
      });
      pushDiag("info", "已备份老版本数据库：" + LEGACY_BACKUP_FILE);
    } catch (err) {
      pushDiag("warn", "备份老版本数据库失败（继续）：" + ((err && err.message) || err));
    }
  }

  /**
   * 组装运行时数据库：以随包 game.db 为基底（静态数据永远用包内那份），
   * 再把个人库里的个人表搬进来。老单库只搬个人表，静态部分直接丢弃。
   */
  async function buildRuntimeDb(SQL, schema, gameBytes, personalBytes) {
    const db = new SQL.Database(gameBytes);
    db.exec(schema.PERSONAL_DDL);
    if (!personalBytes) return db;
    const pdb = new SQL.Database(personalBytes);
    try {
      if (staticTableExists(pdb, "servants")) {
        // 0.3.7 及以前的单库：静态部分交给随包 game.db，这里只取个人数据
        await backupLegacyOnce(personalBytes);
      }
      carryUserTables(db, pdb, schema.USER_TABLES);
      for (const key of schema.USER_META_KEYS) {
        const value = readMetaValue(pdb, key);
        if (!value) continue;
        try {
          db.exec(
            "INSERT OR REPLACE INTO main.app_meta(key, value) VALUES('" + key + "', '" +
              String(value).replace(/'/g, "''") + "')"
          );
        } catch (_) {
          /* 该键不存在时忽略 */
        }
      }
    } finally {
      try {
        pdb.close();
      } catch (_) {
        /* ignore */
      }
    }
    return db;
  }

  /** 从运行时库抽出「只有个人数据」的那一份（保存时写它，文件很小） */
  function personalBytesFrom(db, schema) {
    const SQL = window.__fgoSql;
    if (!SQL) throw new Error("sql.js 还没就绪");
    const out = new SQL.Database();
    try {
      out.exec(schema.PERSONAL_DDL);
      carryUserTables(out, db, schema.USER_TABLES);
      for (const key of schema.USER_META_KEYS) {
        const value = readMetaValue(db, key);
        if (!value) continue;
        try {
          out.exec(
            "INSERT OR REPLACE INTO main.app_meta(key, value) VALUES('" + key + "', '" +
              String(value).replace(/'/g, "''") + "')"
          );
        } catch (_) {
          /* 忽略 */
        }
      }
      return out.export();
    } finally {
      try {
        out.close();
      } catch (_) {
        /* ignore */
      }
    }
  }

  // =========================================================================
  // 游戏数据更新：云端预建数据包（GitHub Actions 的 data 分支）
  //   手机不做「下载大 JSON → 解析 → 建库」，只下载 10MB 左右的 game.db + 活动表；
  //   随包数据是基线；应用内更新的数据放 DATA，并用 APK_BUILD_ID 判断是否仍属于当前安装包。
  //   装新版 APK 后（BUILD_ID 变了）旧的 DATA 更新自动失效，随包数据重新优先。
  // =========================================================================
  const DATA_REPO = "NOBU1999/FGOBondApp";
  const DATA_BRANCH = "data";
  const DATA_COMMIT_API = `https://api.github.com/repos/${DATA_REPO}/branches/${DATA_BRANCH}`;
  const STATIC_MARKER_FILE = "static-update.json";
  const STATIC_EVENT_FILE = "event_bond_bonus.json";
  const APK_BUILD_ID = String(window.__FGO_APK_BUILD_ID || window.__FGO_APP_VERSION || "dev");
  const BUNDLED_DATA_REVISION = String(window.__FGO_BUNDLED_DATA_REVISION || "");
  let activeDataRevision = BUNDLED_DATA_REVISION;
  let usesUpdatedStatic = false;
  let dataUpdateBusy = false;

  function dataBasesForRef(ref) {
    return [
      `https://fastly.jsdelivr.net/gh/${DATA_REPO}@${ref}`,
      `https://cdn.jsdelivr.net/gh/${DATA_REPO}@${ref}`,
      `https://raw.githubusercontent.com/${DATA_REPO}/${ref}`,
    ];
  }

  async function dataFetchWithTimeout(url, options, timeoutMs) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const opts = Object.assign({}, options || {});
      if (controller) opts.signal = controller.signal;
      return await fetch(url, opts);
    } catch (err) {
      if (err && err.name === "AbortError") throw new Error("网络超时");
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 先取 data 分支最新 commit（CDN 用 SHA 固定缓存），取不到再用分支名。 */
  async function resolveDataRefs() {
    let sha = "";
    try {
      const resp = await dataFetchWithTimeout(DATA_COMMIT_API, { cache: "no-store" }, 12000);
      if (resp.ok) {
        const data = await resp.json();
        const got = data && data.commit && data.commit.sha;
        if (typeof got === "string" && /^[0-9a-f]{40}$/i.test(got)) sha = got;
      }
    } catch (_) {
      /* GitHub API 慢/限流 → 退回分支名 */
    }
    const bases = [];
    for (const ref of sha ? [sha, DATA_BRANCH] : [DATA_BRANCH]) {
      for (const base of dataBasesForRef(ref)) {
        if (bases.indexOf(base) < 0) bases.push(base);
      }
    }
    return bases;
  }

  function validateDataManifest(data) {
    if (!data || data.schema !== 1) throw new Error("数据清单格式不正确");
    if (!/^[0-9a-f]{64}$/i.test(String(data.revision || ""))) throw new Error("数据清单缺少 revision");
    const files = data.files || {};
    for (const [key, name] of [["gameDb", "game.db"], ["eventBondBonus", "event_bond_bonus.json"]]) {
      const f = files[key];
      if (!f || f.name !== name) throw new Error("数据清单缺少文件：" + name);
      if (!/^[0-9a-f]{64}$/i.test(String(f.sha256 || ""))) throw new Error("数据清单缺少 sha256：" + name);
      if (!Number.isFinite(Number(f.bytes)) || Number(f.bytes) <= 0) throw new Error("数据清单大小不正确：" + name);
    }
    return data;
  }

  async function fetchDataManifest() {
    const bases = await resolveDataRefs();
    let lastError = null;
    for (const base of bases) {
      try {
        const resp = await dataFetchWithTimeout(`${base}/manifest.json?t=${Date.now()}`, { cache: "no-store" }, 15000);
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        const manifest = validateDataManifest(await resp.json());
        return { manifest, bases: [base].concat(bases.filter((b) => b !== base)) };
      } catch (err) {
        lastError = err;
      }
    }
    throw new Error("获取更新数据清单失败：" + ((lastError && lastError.message) || lastError));
  }

  async function readResponseBytesWithProgress(resp, expectedBytes, onPercent) {
    const headerTotal = Number(resp.headers.get("content-length") || 0);
    const total = headerTotal > 0 ? headerTotal : expectedBytes > 0 ? expectedBytes : 0;
    if (!resp.body || typeof resp.body.getReader !== "function") {
      const out = new Uint8Array(await resp.arrayBuffer());
      if (onPercent) onPercent(100);
      return out;
    }
    const reader = resp.body.getReader();
    const chunks = [];
    let received = 0;
    let lastPct = -1;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      const chunk = part.value;
      if (!chunk || !chunk.length) continue;
      chunks.push(chunk);
      received += chunk.length;
      if (total > 0 && onPercent) {
        const pct = Math.min(99, Math.floor((received * 100) / total));
        if (pct !== lastPct) {
          lastPct = pct;
          onPercent(pct);
        }
      }
    }
    const out = new Uint8Array(received);
    let off = 0;
    for (const chunk of chunks) {
      out.set(chunk, off);
      off += chunk.length;
    }
    if (onPercent) onPercent(100);
    return out;
  }

  async function sha256HexBytes(bytes) {
    const subtle = window.crypto && window.crypto.subtle;
    if (!subtle || typeof subtle.digest !== "function") {
      throw new Error("当前环境无法校验数据（SHA-256 不可用）");
    }
    const digest = await subtle.digest("SHA-256", bytes);
    const view = new Uint8Array(digest);
    let out = "";
    for (let i = 0; i < view.length; i += 1) out += view[i].toString(16).padStart(2, "0");
    return out;
  }

  async function fetchDataFile(bases, manifest, fileKey, onPercent) {
    const info = manifest.files[fileKey];
    const urlName = encodeURIComponent(info.name);
    let lastError = null;
    for (const base of bases) {
      try {
        const url = `${base}/${urlName}?v=${encodeURIComponent(manifest.revision)}`;
        const resp = await dataFetchWithTimeout(url, { cache: "no-store" }, 5 * 60 * 1000);
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        const bytes = await readResponseBytesWithProgress(resp, Number(info.bytes), onPercent);
        if (bytes.length !== Number(info.bytes)) {
          throw new Error(`大小不一致（收到 ${bytes.length}，应为 ${info.bytes}）`);
        }
        const got = await sha256HexBytes(bytes);
        if (got.toLowerCase() !== String(info.sha256).toLowerCase()) throw new Error("SHA-256 校验失败");
        return bytes;
      } catch (err) {
        lastError = err;
        pushDiag("warn", `下载数据文件 ${info.name} 失败（${base}）：${(err && err.message) || err}`);
      }
    }
    throw new Error(`下载数据文件 ${info.name} 失败：${(lastError && lastError.message) || lastError}`);
  }

  function parseEventBonusesJson(text) {
    const data = JSON.parse(String(text || ""));
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.events)) return data.events;
    throw new Error("活动牵绊表格式不正确");
  }

  async function readDataText(name) {
    const fs = getFilesystem();
    if (!fs) return "";
    try {
      const res = await fs.readFile({ path: name, directory: "DATA", encoding: "utf8" });
      return res && typeof res.data === "string" ? res.data : "";
    } catch (_) {
      return "";
    }
  }

  async function writeDataText(name, text) {
    const fs = getFilesystem();
    if (!fs) throw new Error("安卓文件系统不可用");
    await fs.writeFile({
      path: name,
      directory: "DATA",
      data: String(text),
      encoding: "utf8",
      recursive: true,
    });
  }

  async function readStaticMarker() {
    const text = await readDataText(STATIC_MARKER_FILE);
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (_) {
      return null;
    }
  }

  async function loadActiveEventBonuses() {
    try {
      if (usesUpdatedStatic) {
        const text = await readDataText(STATIC_EVENT_FILE);
        if (text) return parseEventBonusesJson(text);
      }
      const resp = await fetch("./db/event_bond_bonus.json", { cache: "no-store" });
      if (!resp.ok) return [];
      return parseEventBonusesJson(await resp.text());
    } catch (_) {
      return [];
    }
  }

  /** 启动时：若 DATA 里的更新数据属于「当前这个 APK」，就用它；否则回落到随包数据。 */
  async function tryLoadUpdatedStatic(SQL) {
    const fs = getFilesystem();
    if (!fs) return null;
    const marker = await readStaticMarker();
    if (!marker || marker.buildId !== APK_BUILD_ID || !marker.revision) {
      if (marker && marker.buildId && marker.buildId !== APK_BUILD_ID) {
        pushDiag("info", "检测到新版安装包：改用随包游戏数据");
      }
      return null;
    }
    try {
      const res = await fs.readFile({ path: GAME_DB_FILE_IN_APP, directory: "DATA" });
      if (!res || typeof res.data !== "string" || !res.data) return null;
      const bytes = base64ToBytes(res.data);
      const probe = new SQL.Database(bytes);
      try {
        const res2 = probe.exec("SELECT COUNT(*) FROM servants");
        const count = (res2 && res2[0] && res2[0].values && res2[0].values[0] && res2[0].values[0][0]) || 0;
        if (!count) throw new Error("静态库为空");
      } finally {
        probe.close();
      }
      return { bytes, revision: String(marker.revision) };
    } catch (err) {
      pushDiag("warn", "读取应用内更新过的游戏数据失败，改用随包数据：" + ((err && err.message) || err));
      return null;
    }
  }

  /** 把 source 的 7 张实时静态表和静态元数据复制进 target（先清后写，事务内）。 */
  function applyLiveStaticTables(target, source, schema) {
    const live = schema.STATIC_TABLES.filter((t) => !t.startsWith("pillar_"));
    const esc = (v) => String(v).replace(/'/g, "''");
    target.exec("BEGIN");
    try {
      for (const table of live) {
        if (staticTableExists(target, table)) target.exec('DELETE FROM main."' + table + '"');
      }
      for (const table of live.slice().reverse()) {
        if (!staticTableExists(target, table) || !staticTableExists(source, table)) continue;
        const targetCols = listTableColumns(target, table);
        const sourceCols = listTableColumns(source, table);
        const shared = targetCols.filter((c) => sourceCols.indexOf(c) >= 0);
        if (!shared.length) continue;
        const payload = readTableRows(source, table, shared);
        insertTableRows(target, table, payload);
      }
      for (const key of schema.STATIC_META_KEYS) {
        target.exec("DELETE FROM main.app_meta WHERE key = '" + esc(key) + "'");
      }
      for (const key of schema.STATIC_META_KEYS) {
        const value = readMetaValue(source, key);
        if (!value) continue;
        target.exec(
          "INSERT OR REPLACE INTO main.app_meta(key, value) VALUES('" + esc(key) + "', '" + esc(value) + "')"
        );
      }
      target.exec("COMMIT");
    } catch (err) {
      try {
        target.exec("ROLLBACK");
      } catch (_) {
        /* 保留原始错误 */
      }
      throw err;
    }
  }

  async function androidCheckDataUpdate() {
    try {
      const got = await fetchDataManifest();
      const available = got.manifest.revision !== activeDataRevision;
      const localUpdatedAt = window.__fgoDb ? readMetaValue(window.__fgoDb, "updated_at") : "";
      return {
        status: available ? "update_available" : "no_change",
        updated: false,
        update_available: available,
        region: got.manifest.region || "JP",
        local_etag: activeDataRevision,
        remote_etag: got.manifest.revision,
        local_updated_at: localUpdatedAt,
        remote_generated_at: got.manifest.generatedAt || "",
        reasons: available ? ["游戏数据有更新"] : [],
        message: available ? "游戏数据有更新" : "数据已经是最新版本",
      };
    } catch (err) {
      const message = (err && err.message) || String(err);
      pushDiag("warn", "检查数据更新失败：" + message);
      throw new Error(message);
    }
  }

  /** 下载并应用数据包：校验 → 写 DATA → 覆盖内存运行库中的实时静态表（个人表不动）。 */
  async function androidUpdateData() {
    if (dataUpdateBusy) throw new Error("正在更新数据，请稍候");
    if (tsPending) throw new Error("正在计算，请先等待计算结束或停止后再更新数据");
    const SQL = window.__fgoSql;
    const schema = window.__fgoSchema;
    const fs = getFilesystem();
    if (!SQL || !schema || !fs) throw new Error("本地数据库还没就绪");
    dataUpdateBusy = true;
    const startedAt = Date.now();
    let fresh = null;
    try {
      pushDiag("info", "开始从云端更新游戏数据");
      emitProgress("正在检查数据更新...");
      emitProgress("正在获取最新数据清单...");
      const got = await fetchDataManifest();
      const manifest = got.manifest;
      emitProgress("正在下载游戏数据 0%");
      const gameDbBytes = await fetchDataFile(got.bases, manifest, "gameDb", (pct) =>
        emitProgress(`正在下载游戏数据 ${pct}%`),
      );
      const eventBytes = await fetchDataFile(got.bases, manifest, "eventBondBonus");
      const eventText = new TextDecoder("utf-8").decode(eventBytes);
      const eventBonuses = parseEventBonusesJson(eventText);

      fresh = new SQL.Database(gameDbBytes);
      if (!staticTableExists(fresh, "servants") || !staticTableExists(fresh, "crafts")) {
        throw new Error("数据包缺少静态表");
      }
      for (const table of schema.USER_TABLES) {
        if (staticTableExists(fresh, table)) throw new Error("数据包异常：混入了个人表");
      }
      const servantCount = Number(oneValue(fresh, "SELECT COUNT(*) FROM servants") || 0);
      const craftCount = Number(oneValue(fresh, "SELECT COUNT(*) FROM crafts") || 0);
      if (!servantCount || !craftCount) throw new Error("数据包为空（从者/礼装数量为 0）");

      emitProgress("正在写入本地数据...");
      // 以当前静态库为基底，只替换「更新数据会改写的 7 张表 + 静态元数据」；
      // 柱子战的冻结表保留本机 APK 带来的那份（与桌面端 update 只改实时表一致）。
      const merged = new SQL.Database(window.__fgoGameBytes);
      let mergedBytes;
      try {
        applyLiveStaticTables(merged, fresh, schema);
        mergedBytes = merged.export();
      } finally {
        try {
          merged.close();
        } catch (_) {
          /* ignore */
        }
      }

      // 先让旧 marker 失效；任何一步中断，下次启动都回到随包数据而不是半更新状态。
      await writeDataText(STATIC_MARKER_FILE, "");
      await fs.writeFile({
        path: GAME_DB_FILE_IN_APP,
        directory: "DATA",
        data: bytesToBase64(mergedBytes),
        recursive: true,
      });
      await writeDataText(STATIC_EVENT_FILE, eventText);
      await writeDataText(
        STATIC_MARKER_FILE,
        JSON.stringify({
          schema: 1,
          buildId: APK_BUILD_ID,
          revision: manifest.revision,
          updatedAt: new Date().toISOString(),
        }),
      );

      applyLiveStaticTables(window.__fgoDb, fresh, schema);
      window.__fgoGameBytes = mergedBytes;
      window.__fgoGameDbFile = GAME_DB_FILE_IN_APP;
      usesUpdatedStatic = true;
      activeDataRevision = manifest.revision;

      const result = {
        status: "success",
        updated: true,
        region: manifest.region || "JP",
        revision: manifest.revision,
        generated_at: manifest.generatedAt || "",
        servants: servantCount,
        crafts: craftCount,
        event_bonus_events: eventBonuses.length,
        game_db_bytes: mergedBytes.length,
      };
      const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
      emitProgress("数据更新完成");
      pushDiag("info", `游戏数据更新完成：revision=${manifest.revision} 用时 ${elapsed}s`);
      return result;
    } catch (err) {
      const message = (err && err.message) || String(err);
      pushDiag("error", "游戏数据更新失败：" + message);
      throw new Error(message);
    } finally {
      if (fresh) {
        try {
          fresh.close();
        } catch (_) {
          /* ignore */
        }
      }
      dataUpdateBusy = false;
    }
  }

  /** 把内存库写回应用数据目录（只写个人库；静态数据随包或单独保存在 DATA/game.db） */
  let saveTimer = null;
  async function persistNow(dbOverride) {
    const fs = getFilesystem();
    const db = dbOverride || window.__fgoDb;
    const schema = window.__fgoSchema;
    if (!fs || !db || !schema) return { ok: false };
    try {
      const bytes = personalBytesFrom(db, schema);
      await fs.writeFile({
        path: DB_FILE_IN_APP,
        directory: "DATA",
        data: bytesToBase64(bytes),
        recursive: true,
      });
      return { ok: true, size: bytes.length };
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      pushDiag("warn", "保存本地数据失败：" + message);
      return { ok: false, error: message };
    }
  }

  /** 导入个人数据前留一份当前库（同目录，覆盖上一次的） */
  async function backupPersonalBeforeImport() {
    const fs = getFilesystem();
    const db = window.__fgoDb;
    const schema = window.__fgoSchema;
    if (!fs || !db || !schema) return;
    const bytes = personalBytesFrom(db, schema);
    await fs.writeFile({
      path: "fgo_data-before-import.db",
      directory: "DATA",
      data: bytesToBase64(bytes),
      recursive: true,
    });
  }

  function schedulePersist() {
    if (saveTimer) return;
    saveTimer = setTimeout(async () => {
      saveTimer = null;
      const res = await persistNow();
      if (res && res.ok === false && res.error) emitProgress("保存本地数据失败：" + res.error);
    }, 600);
  }

  /** 初始化/结构升级后立刻落盘（不等防抖） */
  function schedulePersistNow(dbOverride) {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    return persistNow(dbOverride);
  }

  async function init() {
    await ensureDiagRestored(); // 先把上一次（可能是闪退前）的诊断日志读回来，后续才写入新会话
    if (typeof window.initSqlJs !== "function") {
      throw new Error("sql.js 未加载（vendor/sqljs/sql-wasm.js 缺失）");
    }
    emitProgress("正在载入本地数据库...");
    pushDiag("info", `开始载入本地数据库（v${window.__FGO_APP_VERSION || "?"}）`);
    const SQL = await window.initSqlJs({ locateFile: (file) => "./vendor/sqljs/" + file });
    // 结构定义与桌面共用一份（shared/storage/schema.mjs）
    const schema = await import("../../../shared/storage/schema.mjs");
    const packageBytes = await loadPackageBytes();
    let gameBytes = packageBytes;
    // 应用内「更新数据」的结果优先（仅当它仍属于当前 APK）；装新版 APK 后自动回到随包数据。
    const updatedStatic = await tryLoadUpdatedStatic(SQL);
    if (updatedStatic) {
      gameBytes = updatedStatic.bytes;
      activeDataRevision = updatedStatic.revision;
      usesUpdatedStatic = true;
      pushDiag("info", `游戏数据：使用应用内更新版本（${String(updatedStatic.revision).slice(0, 12)}…）`);
    }
    const personalBytes = await loadPersonalBytes();
    const db = await buildRuntimeDb(SQL, schema, gameBytes, personalBytes);
    window.__fgoDb = db;
    window.__fgoSql = SQL;
    // 引擎只读静态数据：直接拿静态 game.db 的字节，不再导出整库
    window.__fgoGameBytes = gameBytes;
    window.__fgoSchema = schema;
    window.__fgoGameDbFile = GAME_DB_FILE_IN_APP;
    // 首次运行 / 老库拆分 / 结构升级：立刻落一份「只有个人数据」的库
    await schedulePersistNow(db);

    const [{ createWebHost }, { createDataBridge }, avatarVariantTools] = await Promise.all([
      import("./create-host.mjs"),
      // 注意层级：本文件在 public/platforms/android/web-host/ → 上三级才是 public/
      import("../../../shared/bridge/data-bridge.mjs"),
      import("../../../shared/domain/avatar-variants.mjs"),
    ]);
    window.__fgoAvatarVariants = avatarVariantTools;

    // 与桌面一致：首次运行要保证账号表存在（内含旧数据迁移逻辑）
    const host = createWebHost({ db });
    host.domain.accounts.ensureAccountSchema();

    const bridge = createDataBridge({
      domain: host.domain,
      platform: {
        appRoot: "(android)",
        dbPath: DB_FILE_IN_APP,
        version: window.__FGO_APP_VERSION || "",
        platformName: "android",
        // 应用内更新过的活动牵绊表在 DATA；没有就用随包那份。
        getEventBondBonuses: () => loadActiveEventBonuses(),
      },
    });

    pushDiag("info", "计算引擎：TypeScript Worker");

    // 引擎：只有 TS Worker 一条路（与桌面同一份代码），没有回退。
    // Worker 用坏了（启动失败 / 报错 / 被强制终止）会在下一次 tsCalculate 里重建，不再整场会话作废。
    bridge.calculate = async (payload) => {
      emitProgress("正在计算...");
      lastCalcDiagProgressAt = 0;
      const calcStartedAt = Date.now();
      // 闪退时这段「开始计算」+ 下面的「计算进度」就是留在盘上的最后线索
      pushDiag("info", `开始计算：${calcBriefForDiag(payload)}`);
      try {
        const result = await tsCalculate(payload);
        pushDiag("info", `计算结束：status=${(result && result.status) || "success"} elapsed=${result && result._elapsed != null ? result._elapsed : "?"}s processed=${result && result._processed != null ? result._processed : "?"} rows=${((result && result.top20) || []).length} 总耗时=${((Date.now() - calcStartedAt) / 1000).toFixed(1)}s`);
        return result;
      } catch (err) {
        const message = (err && err.message) || String(err);
        pushDiag("error", `引擎计算失败（${((Date.now() - calcStartedAt) / 1000).toFixed(1)}s）：${message}`);
        if (err && err.tsInit) {
          throw new Error(`计算引擎启动失败（${message}）。已重置，可再点一次「开始计算」重试。`);
        }
        throw err instanceof Error ? err : new Error(message);
      }
    };

    // 写操作后持久化
    const wrapped = {};
    for (const key of Object.keys(bridge)) {
      const fn = bridge[key];
      if (key === "importPersonalData") {
        // 导入前先留一份当前个人库（导错了还能换回来），导入后立刻落盘
        wrapped[key] = async (...args) => {
          try {
            await backupPersonalBeforeImport();
          } catch (err) {
            pushDiag("warn", "导入前备份失败（继续导入）：" + ((err && err.message) || err));
          }
          const out = fn(...args);
          const res = await schedulePersistNow();
          if (res && res.ok === false) {
            pushDiag("warn", "导入后保存失败：" + (res.error || "未知原因"));
          }
          return out;
        };
        continue;
      }
      wrapped[key] = WRITE_METHODS.has(key)
        ? (...args) => {
            const out = fn(...args);
            schedulePersist();
            return out;
          }
        : fn;
    }

    realBridge = wrapped;
    emitProgress("就绪");
    pushDiag("info", "本地数据库已就绪");
  }

  init()
    .then(() => {
      for (const call of pendingCalls.splice(0)) {
        try {
          call.resolve(realBridge[call.methodName](...call.args));
        } catch (err) {
          call.reject(err);
        }
      }
    })
    .catch((err) => {
      initError = err instanceof Error ? err : new Error(String(err));
      console.error("[android-host] 初始化失败：", initError);
      pushDiag("error", "初始化失败：" + initError.message);
      for (const call of pendingCalls.splice(0)) call.reject(initError);
    });
})();
