# 桥接接口清单（界面 ↔ 宿主）· v1

> **契约版本：1**（2026-09-18 阶段 3 固化）。版本号只在本文件与 `engine-protocol.md` 里维护；
> 破坏性变更（改名 / 改参数 / 改错误文案）→ 版本 +1，并同步改所有平台实现与 `renderer/`。
> 事实来源：`preload.js`（当前唯一实现 = Electron 版）。
> 界面调用的 42 个方法 = `renderer/app.js` 实测（另外几个定义了但界面没用）。

## 0. 怎么验证这份契约

```bash
npm run test:contracts -- --suite bridge     # 桥接用例全部跑一遍（不写条数，跟着 json 走）
```

- 用例文件：`tests/contracts/bridge-cases.json`（**改行为就要改这里**，别只改代码）
- 运行器：`tests/run-contracts.mjs`；换平台宿主：`--host <模块>`（导出 `createHost({dbPath})`）
- 已验证的错误文案（**以实际为准**）：
  - `账号名称不能为空` · `账号不存在` · `至少保留一个账号`
  - `账号不存在或已被删除，请重新选择账号`（写入时账号已失效）
- 错误传递方式：方法**抛异常** ⇒ 桥接层 reject（`invoke` 的 Promise 失败）；界面 catch 后展示 `err.message`。
  正常返回值**原样**透传，不做包装（`{ok:true,...}` 只是部分方法自己的返回结构，不是统一信封）。

## 1. 铁律

界面（`renderer/`，将来是 `shared/ui/`）**只能**通过 `window.fgo.<方法>` 与宿主说话：

- 不许 `require`、不许 `ipcRenderer`、不许直接读文件 / 起进程 / 弹系统菜单
- 违规由 `npm run check:platform` 拦下（扫 `shared/`、`renderer/`）

**归属**三类：

| 标记 | 含义 | 阶段 1 怎么处理 |
|---|---|---|
| 🟢 共用逻辑 | 与平台无关 | 搬进 `shared/domain/`，各平台共用 |
| 🔵 平台能力 | 只有系统 / 宿主能做 | 各平台写一份实现（Windows 现成的挪到平台层） |
| 🟡 混合 | 参数或返回值里混了两者 | 拆成「共用部分 + 平台部分」，界面看到的方法名保持不变 |

> 方法名与参数**不改**：界面代码不用动，这是阶段 1 能「发一次版本就验证」的前提。

## 2. 方法清单（35 个数据方法 + 13 个平台能力 + 2 个订阅）

### 2.1 基础信息与设置（4）

| 方法 | 参数 | 用途 | 归属 | 网页 / 安卓注意 |
|---|---|---|---|---|
| `getAppInfo` | – | 版本号、数据版本、应用路径、种子库状态等 | 🟡 | 版本号改为构建期注入常量；路径类字段去掉或置空 |
| `setServerRegion` | `region: "jp" \| "cn"` | 切换游戏数据区服 | 🟡 | 存本地库即可（共用校验逻辑） |
| `setGenericBondParticipation` | `ids: number[]` | 「通用牵绊」参与计算的从者 | 🟢 | |
| `setNonParticipatingCraftIds` | `ids: number[]` | 不参与计算的礼装 | 🟢 | |

### 2.2 静态游戏数据（8）

| 方法 | 参数 | 用途 | 归属 | 网页 / 安卓注意 |
|---|---|---|---|---|
| `listServants` | `region` | 从者总表 | 🟡 | 改读随包静态库（WASM SQLite / JSON） |
| `getServant` | `id` | 单个从者详情 | 🟡 | ⚠️ 界面当前**未使用** |
| `getStageTraits` | `id, stage, region` | 某从者某阶段的特性 | 🟡 | |
| `getAllStageTraits` | `id, region` | 某从者全部阶段特性 | 🟡 | ⚠️ 界面当前**未使用** |
| `listBondCrafts` | – | 牵绊礼装表 | 🟡 | |
| `listAllCrafts` | – | 礼装总表 | 🟡 | |
| `getCostumeNames` | – | 灵衣名对照表 | 🟢 | 只读本地 JSON |
| `getEventBondBonuses` | – | 活动牵绊加成表 | 🟢 | |

### 2.3 个人数据（17，按账号隔离）

| 方法 | 参数 | 用途 | 归属 | 网页 / 安卓注意 |
|---|---|---|---|---|
| `getUserBox` | `accountId` | 读 Box | 🟡 | 桌面 SQLite ↔ 浏览器本地库 |
| `saveUserBox` | `entries, accountId` | 存 Box | 🟡 | 同上 |
| `resetUserBox` | `accountId` | 清空 Box | 🟡 | ⚠️ 界面当前**未使用** |
| `importCapture` | `content, accountId` | 导入抓包文本，解析成 Box | 🟡 | 解析逻辑共用，落库走适配器 |
| `getExclusions` | `accountId` | 读排除名单 | 🟡 | |
| `saveExclusions` | `exclusions, accountId` | 存排除名单 | 🟡 | |
| `getCrownServants` | `accountId` | 读冠位名单（终章柱子战） | 🟡 | 返回 `{servants: int[], accountId}`；**引擎不读它** |
| `saveCrownServants` | `servants, accountId` | 存冠位名单（去重、只留正整数） | 🟡 | 合法性（各职阶 1 人）**由界面保证**，桥接层不硬拦 |
| `listCustomCrafts` | – | 自定义礼装表 | 🟡 | |
| `saveCustomCrafts` | `items` | 存自定义礼装 | 🟡 | |
| `listUserTeams` | – | 已保存队伍（带 `hasResult` / `resultDataRevision` 摘要，**不含结果正文**） | 🟡 | |
| `saveUserTeam` | `team` | 存队伍；`team.result` 存在时**同时挂一份计算结果** | 🟡 | 结果存 `saved_results` |
| `renameUserTeam` | `id, name` | 只改预设名字（**不动配置、不动挂着的计算结果**） | 🟡 | 空名 / 不存在 → 报错 |
| `deleteUserTeam` | `id` | 删队伍（**连挂着的计算结果一起删**） | 🟡 | |
| `getUserTeamResult` | `teamId` | 取该预设挂着的计算结果（打开预设用，**不重算**） | 🟡 | 没挂结果 → `null` |
| `saveUserTeamResult` | `{teamId, result, request?, dataRevision?}` | 给已有预设挂/更新结果（同一预设只留最新一份） | 🟡 | |
| `deleteUserTeamResult` | `teamId` | 只清结果、保留预设 | 🟡 | |

### 2.4 多账号（6）

| 方法 | 参数 | 用途 | 归属 |
|---|---|---|---|
| `listAccounts` | – | 账号列表 | 🟡 |
| `createAccount` | `payload` | 新建账号 | 🟡 |
| `renameAccount` | `payload` | 改名 | 🟡 |
| `duplicateAccount` | `payload` | 复制账号（含 Box / 排除） | 🟡 |
| `deleteAccount` | `id` | 删除账号 | 🟡 |
| `setActiveAccount` | `id` | 切换当前账号 | 🟡 |

### 2.5 计算引擎（5）

| 方法 | 参数 | 用途 | 归属 | 网页 / 安卓注意 |
|---|---|---|---|---|
| `calculate` | `payload`（见 `engine-protocol.md`） | 算出 Top N 队伍 | 🔵 | 桌面 = 起子进程；网页 / 安卓 = Worker + WASM，**同一份 JSON** |
| `cancelEngine` | – | 取消正在跑的计算 | 🔵 | 桌面 = kill 子进程；网页 = Worker 终止 |
| `checkDataUpdate` | – | 检查远程是否有新数据（只比对版本，不下载） | 🔵 | 桌面查 Atlas；安卓查云端预建数据分支的 manifest（不下载游戏库） |
| `updateData` | – | 全量重建游戏数据（**保留个人数据**） | 🔵 | 桌面下 Atlas 并建库；安卓下载预建的 game.db + 活动表，校验后只替换实时静态表 |
| `resetStaticData` | – | 重建静态数据 | 🔵 | 网页 / 安卓不适用或随包重置 |

### 2.6 系统能力与事件（6）

| 方法 | 参数 | 用途 | 归属 | 网页 / 安卓注意 |
|---|---|---|---|---|
| `copyText` | `text` | 写剪贴板（复制验证串 / 队伍） | 🔵 | `navigator.clipboard.writeText`，需降级方案 |
| `checkAppUpdate` | – | 检查**软件**是否有新版本（只查版本号，不下载、不安装） | 🔵 | 桌面按「清华 GitHub 镜像 → GitHub Releases → jsDelivr CDN」依次试；安卓同链（安卓只提示去下载新 APK） |
| `getChangelog` | – | 读取 GitHub Releases 最近 20 个版本的更新说明（只保留更新内容，去掉下载 / 安装 / 校验等尾部杂项） | 🔵 | 桌面主进程 HTTPS；安卓 WebView `fetch`，都请求同一 GitHub API |
| `openExternal` | `url` | 用系统浏览器打开链接（发布页 / B 站动态） | 🔵 | 桌面 = `shell.openExternal`＋**站点白名单**；安卓 = WebView 外链 |
| `onEngineProgress` | `callback` | 订阅引擎进度 | 🟢 抽象 / 🔵 传输 | 桌面 = IPC 推送；网页 = Worker `postMessage` |
| `onMenuAction` | `callback` | 订阅系统菜单动作 | 🔵 | **网页没有系统菜单** → 界面里要有自己的入口按钮（设置 / 更新数据 / 重置） |

`onMenuAction` 的通道名：`menu:settings`、`menu:update-data`、`menu:reset-database`。

## 3. 平台能力最小集（各平台都必须提供这些，否则功能缺块）

| 能力 | 桌面实现 | 网页 / 安卓实现 |
|---|---|---|
| 键值 / 数据存储 | SQLite（`db/fgo_data.db`） | 浏览器本地库（IndexedDB / OPFS）或原生 SQLite |
| 引擎执行 | 子进程 → 现为 `worker_threads` 里的 TS 引擎 | Web Worker + WASM（同一份 TS 代码） |
| 进度推送 | IPC 事件 | `postMessage` |
| 剪贴板 | Electron `clipboard` | `navigator.clipboard` + 兜底（选中文本提示用户手动复制） |
| 文件导入 | 对话框 / 粘贴文本 | `<input type="file">` / 粘贴 |
| 文件导出 | 保存对话框 | 浏览器下载（Blob） |
| 联网更新数据 | TS 数据管线（`engine-ts/src/dataFetch.ts`） | 下载 GitHub Actions 预建的静态数据包（`data` 分支）；手机上不建库 |
| 自更新 | 解压覆盖程序目录（程序内只提供"检查更新"） | APK 覆盖安装；网页不涉及 |

## 4. 变更流程（阶段 3 之后生效）

1. 新增 / 修改桥接方法 → 先改本文件（名字、参数、返回、归属、错误），再改实现。
2. 版本号：`contracts/` 里每个文档头部标注版本（当前 `v0 初稿`）。
3. 破坏性变更（改名字 / 改参数）→ 必须同步改所有平台实现 + `renderer/`，并在提交说明里点名。
4. 一致性测试夹具先放本地（不进版本库），稳定后再挪进 `tests/`。
