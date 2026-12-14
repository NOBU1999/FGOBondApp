"use strict";
// 本地渲染层 e2e（真实 Electron + 真 preload + 真 IPC）的 npm 入口。
// 用例本体在 scripts/dev-tests/electron-renderer-e2e.cjs（本地开发目录，不随公开仓库分发）；
// 需要本地已有 .temp/smoke-app（一份运行库副本，不碰真实库）与 renderer 资源。
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const script = path.join(ROOT, "scripts", "dev-tests", "electron-renderer-e2e.cjs");
if (!fs.existsSync(script)) {
  console.log("[e2e] 本地渲染层 e2e 脚本不存在（scripts/dev-tests/ 不随公开仓库分发），跳过");
  process.exit(0);
}
const cli = path.join(ROOT, "node_modules", "electron", "cli.js");
if (!fs.existsSync(cli)) {
  console.error("[e2e] 找不到 electron：请先在仓库根目录 npm install");
  process.exit(1);
}
const env = { ...process.env };
// 本机 DSH 的 shell 会带 ELECTRON_RUN_AS_NODE=1，直接跑 electron 会退化成 node
delete env.ELECTRON_RUN_AS_NODE;
const r = spawnSync(process.execPath, [cli, script], { stdio: "inherit", env, cwd: ROOT });
process.exit(r.status === null ? 1 : r.status);
