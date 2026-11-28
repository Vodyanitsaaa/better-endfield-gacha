# 那么，一切从这里开始吧。
### 如有 commit 变更，请同步在此说明更新。非必要可以**不读**该文件，阅读 [DEVELOPER.md](../DEVELOPER.md) 即可。只在你需要补充内容以及遇到困难要溯源时进行查证使用。否则就太占上下文了。
### 请在每次 commit 的开头标注 commit 提交的用户名（GitHub 用户名），时间，若 commit 为 AI 直接提交的，请一并输出 Agent 与模型底模（如你的系统提示词有明确告诉你你是什么模型，没有则不需要）的名字。
#### 如：`moton16,2026-9-13,Codex,GPT-6-Astra`
### 💡 组织说明：同一次任务/同一 Agent 连续提交的多个 commit 已按工作批次（如 `[C0–C7]`）合并整理，并提供了清晰的「涵盖提交」与「代码改动概况」；独立提交（如架构审查报告、重大发版节点、独立专项缺陷修复）继续单独成项，以兼顾溯源精度与阅读效率。
### ⚠️ 必须注意文档分工：面向普通用户的日常更新在根目录 [CHANGELOG.md](../../CHANGELOG.md)，必须用大白话只讲功能增减与体验，绝不允许写技术细节；所有的代码逻辑、实现细节与技术变更流水必须且只能写在本文档（`docs/dev_changelog/`）与 [DEVELOPER.md](../DEVELOPER.md)！

> 历史批次：`v0.1.x` 周期（M1 至 W5 及 `0.1.0-rc.1` 收口批次 `UI-V2`–`ANALYSIS-FREE-QUOTA`）已归档至 [v0.1.md](v0.1.md)。后续 `v0.1.0` 正式切版与下一版本变更请在下方 `## [Unreleased]` 按批次追加。

---

## [Unreleased]

### [DOC-PACK] — Vodyanitsaaa,2026-11-27,Antigravity,Claude Sonnet 5.5 — docs: 在 DEVELOPER.md 增补本机打包流程说明
- **`docs/DEVELOPER.md`**：在 §7「常见任务食谱」新增「本机打包流程（Windows CLI 便携版 / Tauri 桌面版）」，简述前置工具链、Tauri CLI 查找顺位（`BEG_TAURI_CLI` → `cargo-tauri` → `node_modules/.bin/tauri.cmd` → `D:\dependency\tauri-cli` → 全局 `tauri` → `npx`）、`scripts/pack.ps1` 与 `scripts/pack-tauri.ps1` 的阶段顺序、校验门禁、输出路径及临时目录清理约定。
- **验证**：纯文档改动，已核对 `docs/DEVELOPER.md` 维持 7 节结构且总行数 ≤ 800。

### [DATA-IO-UX] — Vodyanitsaaa,2026-11-27,Antigravity,Claude Sonnet 5.5 — fix: 空库导入离愁轩、导出落盘可见、备份可恢复
> **涵盖提交**：`5fc7663`（`fix(io,server,web,cli): support empty-library lcx import, disk export, and backup restore`）。

- **问题**：① 空库导入离愁轩 JSON 被强制「先选目标账号」，但此时根本没有账号；② 导出走 blob 下载，桌面壳（WebView2）里无任何可见反馈，用户不知文件在哪；③ 备份只能生成 `.sqlite`，没有任何恢复入口（导入只认 JSON）。
- **`core/io/lcx.ts`**：新增 `readLcxMeta`（只读 `data.uid/nickName/server/serverId`，UID 限 `[A-Za-z0-9_-]{1,64}`）与 `resolveLcxAccount`（先匹配 `roleId`/`bindingUid`/`accountKey` 相同的已有账号，否则按 `server` 含 `bili` 判渠道 2/1 新建 `cn` 国服 `source=import` 账号）。
- **`core/io/restore.ts`（新）**：`listBackups`/`resolveBackupFile`/`planRestore`/`applyRestore`，合并式恢复（见 §4 `io/*` 行）。
- **`server/routes/importexport.ts`**：`POST /api/import` 新增 `createAccount: true`（未传 `account` 时自动匹配/新建；仍不传则 400，旧契约不变；预览返回 `createdAccount` 与警告）；新增 `POST /api/export/save`（写入 `<dataDir>/exports/beg-export-<时间戳>.<ext>`，`wx` 防覆盖，返回 `file/dir/bytes/accounts/records`）、`POST /api/open-folder`（`target` 仅 `exports|backups`，`AppDeps.openFolder` 可注入便于测试）、`GET /api/backups`、`POST /api/backup/restore`（`apply` 默认干跑，坏文件返 `400 bad_backup`）；`GET /api/export` 保持兼容。
- **`GachaStore.open`**：构造失败时关闭句柄后再抛错。
- **CLI**：`import --new-account`（lcx 无 `--account` 时的自动匹配/新建）；新增 `restore`（`--in <备份名或路径>`，不带 `--in` 列备份，默认干跑，`--apply` 写入）。
- **前端 `DataDialog.tsx`**：导出按钮直接落盘并显示文件名与目录、提供「打开导出文件夹」；导入目标账号默认「自动」，去掉离愁轩必选账号的拦截；新增「备份与恢复」区（备份列表、预览恢复→确认恢复、打开备份文件夹）；错误提示置顶；mock 同步新增接口。
- **局部验证**：`tests/data-io.test.ts` 与 `tests/web-ui.test.tsx` 局部测试通过。

### [POLICY-MIN-TEST] — Vodyanitsaaa,2026-11-27,Antigravity,Gemini 4 Hydrogen — docs/chore: 确立非发版严禁全量测试规范并收口打包脚本门禁
- **`AGENTS.md` / `docs/DEVELOPER.md`**：新增第 6 条致命红线与 §6/§7 规范——全量测试（`pnpm test` / `cargo test`）**仅在正式发版（`BEG_RELEASE=1`）时运行**，非正式发版期间绝对严禁跑全量测试，普通开发/修复仅运行与改动直接相关的局部最小测试及 `pnpm typecheck`。
- **`scripts/pack.ps1` / `scripts/pack-tauri.ps1`**：默认跳过全量 `pnpm test`（仅在 `BEG_RELEASE=1`/`true` 或显式 `-WithTests` 时执行全量测试），同时两者统一支持 `-SkipChecks`（`BEG_RELEASE=1` 时禁止 `-SkipChecks`）。
- **`CHANGELOG.md` / `QUICKSTART.md` / `docs/DEVELOPER.md`**：同步补充 `[DATA-IO-UX]` 的用户向更新日志、使用指南与 §4 模块表条目。
- **局部验证**：运行 `tests/tauri-shell.test.ts`、`tests/version-guard.test.ts` 与 `scripts/pack*.ps1` PowerShell AST 校验（仅局部最小测试，未跑全量）。

### [CO-AUTHORS] — Vodyanitsaaa,2026-11-27,Antigravity,Gemini 4 Hydrogen — chore: 在提交历史中补录 Codex / Gemini / Claude 协同贡献者
- **`docs/dev_changelog/unreleased.md`**：通过最小文档增量提交附带 `Co-authored-by` 署名（`codex`、`gemini-code-assist`、`claude`），以便 GitHub Contributors 列表收录三位协同 AI 贡献者；工作区原有未暂存业务改动未受影响。

### [ANALYSIS-RATING] — Vodyanitsaaa,2026-11-27,Antigravity,Gemini 4 Hydrogen — feat(analysis,web): 重构六级欧非称号模型（按池期望抽数加权与歪率 Z 偏移）
- **`src/core/analysis/rating.ts`（新） / `summary.ts` / `src/web/lib/bar.ts` / `tsconfig.web.json`**：将原先按小保底水位的称号逻辑抽离为 Core 与 Web 共用的 `computeRating`，按池期望抽数（角色 50 / 武器 19）加权计算综合出货指数，对限定/复刻/武器池已知 UP ≥ 4 的付费 6★ 应用歪率标准差偏移 $Z$（`±1` 升降一档），并对 `< 5` 付费 6★ 启用小样本极端档位保护。
- **夹具与文档**：同步更新 `docs/DEVELOPER.md`、`src/web/mock/analysis.sample.json`、`tests/fixtures/server/analysis.json`、`tests/analysis.test.ts`、`tests/web-bar.test.tsx`、`tests/web-ui.test.tsx`。
- **局部验证**：`tsc -p tsconfig.json`、`tsc -p tsconfig.web.json` 与 `vitest run tests/analysis.test.ts tests/web-bar.test.tsx tests/web-ui.test.tsx`（36 passed）。

### [DATA-IO-ONECLICK] — Vodyanitsaaa,2026-11-27,Antigravity,Gemini 4 Hydrogen — fix(web): 合并 DataDialog 导入与恢复为单步操作，消除前置干跑门控
- **`src/web/components/DataDialog.tsx`**：移除「预览导入（干跑）」→「确认导入」与「预览恢复」→「确认恢复」的两步禁用门控，统一简化为单枚「导入」主按钮与各备份条目的单枚「恢复」按钮，点击后直接 `apply: true` 写入（后端仍自动在操作前备份 `.sqlite` 且官方记录永不覆盖）并展示结果明细（总计/新增/重复/冲突/跳过/警告/未识别卡池/自动备份文件名）。
- **文档与局部测试**：更新 `tests/web-ui.test.tsx`、`docs/DEVELOPER.md`、`CHANGELOG.md`、`QUICKSTART.md`；仅跑 `tsc` 与局部相关测试 `tests/web-ui.test.tsx`。

### [UI-POOL-HEADER] — moton16,2026-11-27,Antigravity — fix(web): 回调角色横幅右移与武器柔和头图，移除头栏大保底余提示
- **改动文件**：`src/web/components/PoolSection.tsx`、`src/web/styles/components.css`、`tests/web-media.test.tsx`、`tests/web-bar.test.tsx`、`docs/DEVELOPER.md`。
- **代码改动概况**：
  1. `resolveHeaderArt` 恢复角色池优先走 `bannerFor(poolId)` 横幅（无横幅池回退 `chars/` 头像）；`.pool-head-art-box` 置于 `z-index: 0`，位于 `.pool-head-backdrop`（`z-index: 1`）下方与背景融合。
  2. 角色横幅定位至 `left: 38%; right: 0`（配套左缘渐变羽化与背景遮罩 `37.5% -> 60%`），人物正脸露在右侧亮区且不与左侧文字相撞；无横幅池回退 `96px` 柔和头像。
  3. 武器头图放大至 `113px × 113px` 并右移至 `left: 49%`，以 `opacity: 0.65`、`filter: blur(0.9px) saturate(0.9)` 与径向羽化融入 `.theme-weapon` 暖橙渐层；同时移除头栏多余的 `大保底余 xx`。
- **局部验证**：`pnpm typecheck`、`vitest run tests/web-media.test.tsx tests/web-bar.test.tsx` 与 `pnpm web:build` 通过。

### [CI-FIX] — Vodyanitsaaa,2026-11-27,Antigravity,Gemini 4 Hydrogen — fix(ci): 修复 pnpm 版本冲突并将全量测试收敛至正式发版 Tag
- **`.github/workflows/ci.yml`**：
  - 移除 `pnpm/action-setup@v4` 重复的 `with: version: 11`，改为单一读取 `package.json` 的 `packageManager` 字段，解决 `Error: Multiple versions of pnpm specified`。
  - 为 `pnpm test` 增加条件 `if: startsWith(github.ref, 'refs/tags/v') && !contains(github.ref, '-')`（固定 `BEG_RELEASE: "1"`），使常规分支与 PR 仅运行 `typecheck` + `build` + 产物校验，仅正式版 Tag 触发全量测试。
- **文档**：同步更新 `docs/DEVELOPER.md` §2 与 §7 说明。

### [RELEASE-RC2] — Vodyanitsaaa,2026-11-27,Antigravity,Gemini 4 Hydrogen — chore(release): 推进发布候选版本至 0.1.0-rc.2 并产出分发包
- **版本锚点与文档**：`package.json`、`src/version.ts`、`README.md`、`CHANGELOG.md`、`docs/DEVELOPER.md` 同步升级至 `0.1.0-rc.2`（`src-tauri/Cargo.toml` 与 `src-tauri/tauri.conf.json` 保持 `0.1.0` 三段式以兼容 Windows 安装器）。
- **局部校验与打包**：通过 `tsc`、`tests/{version-guard,tauri-shell,web-build}.test.ts`、`cargo check --all-targets`，并运行 `scripts/pack.ps1` 与 `scripts/pack-tauri.ps1` 构建 `0.1.0-rc.2` CLI 便携包、NSIS 安装包及 Desktop 便携包（附 `.sha256`）后发布 GitHub Pre-release `v0.1.0-rc.2`。

### [SELF-UPDATE-HOTMEDIA] — Vodyanitsaaa,2026-11-27,Antigravity,Gemini 4 Hydrogen — feat(update,server,web,tauri,cli): 实现手动检查更新、镜像快捷升级与免重装热更图包
- **`src/core/update/*`（新） & `src/core/analysis/up.ts`**：
  - `mirrors.ts`：定义纯后端镜像与仓库清单解析（`auto`/`ghfast`/`ghproxy`/`ghproxy_org`/`jsdelivr`(仅静态 raw)/`direct`/`custom`），严格校验自定义 `https://` 镜像阻断凭证与内网 SSRF，状态持久至 `<dataDir>/update-settings.json`。
  - `semver.ts` / `checker.ts`：实现 SemVer 解析对比与免 API 限流的 GitHub `releases.atom` 检查（支持预览版 RC 开关与 `.sha256` 解析）。
  - `zip.ts` / `media-sync.ts` / `up.ts`：内置零依赖 `node:zlib` ZIP 解包器（阻断目录穿越、符号链接与体积炸弹）；增量比对并校验 `RIFF...WEBP` 头下载缺漏图鉴至 `<dataDir>/media-override/`，同时支持离线 `.zip` 导入与热更 `up-map.json` 落至 `<dataDir>/media-override/up-map.json`（优先度仅次于用户手工 `<dataDir>/up-map.override.json`，互不覆盖）。
  - `runtime.ts` / `installer.ts`：识别 `tauri-nsis` / `tauri-portable` / `cli-portable` / `source` 运行态；先校验 `.sha256` 再下载安装包，更新执行前强制 `createBackup` 备份 SQLite，安装版拉起 `setup.exe`，便携版经独立 JSON 传参 PowerShell 跳板脚本等待进程退出、清理并替换程序/runtime 后自动重启，严格保留 `data/`。
- **`src/server/` & `src-tauri/` & `src/cli/commands/{serve,update}.ts`**：
  - `static.ts` / `server/index.ts`：新增 `serveMediaOverlay` 优先响应 `<dataDir>/media-override/` 静态图与动态合并 `/media/manifest.json`；`routes/update.ts` 暴露 `/api/update/*` 与 `/api/media/*` 路由；`open-window.ts` 通过 `$env:BEG_TARGET_URL` 无注入打开官方 Releases 页。
  - `sidecar.rs` / `lib.rs` / `serve.ts`：Sidecar 注入 `BEG_INSTALL_ROOT`/`BEG_TAURI_EXE`，服务在 `store.close()` 后输出 `[BEG_APP_EXIT]` 触发 Tauri `app.exit(0)`，实现无 WAL 锁干净重启升级。
  - CLI 新增 `beg update [--check|--media|--media-zip|--apply|--mirror]`。
- **`src/web/`**：`Header.tsx` 新增「更新」入口，`UpdateDialog.tsx` 与 `media.ts` (`refreshMediaManifest`) 实现镜像切换、一键热补新图/卡池 UP、离线资源包导入与一键下载升级（严守打包产物零外链红线），`mock.ts` 同步覆盖模拟接口。
- **局部验证**：`pnpm typecheck`、`pnpm build`（非媒体包体 `~164 KB < 200 KB` 且零外链）、局部 Vitest（`tests/{update-core,update-server,up-override,version-guard,web-update,web-build,web-ui,web-media}.test.*`，38 passed）、`cargo check --all-targets` 与单测 `app_exit_marker_matches_exact_line_only` 通过（未跑全量测试）；同步补充 `README.md`、`CHANGELOG.md`、`QUICKSTART.md` 与 `docs/DEVELOPER.md` §5 未实测声明。

### [BRAND-ICONS] — Vodyanitsaaa,2026-11-27,Antigravity,Gemini 4 Hydrogen — style(branding): 更新桌面端图标与网页端内嵌 favicon
- **`src-tauri/icons/*` & `src/web/index.html`**：纳入新版桌面应用图标（`32x32.png`、`128x128.png`、`128x128@2x.png`、`icon.png`、`icon.ico`）与更新后的内联 SVG `data:image/svg+xml` favicon。
- **校验**：沿用上一步已在工作区带该图标状态下完成的 `pnpm build`、`tests/web-build.test.ts` 与 `cargo check --manifest-path src-tauri/Cargo.toml --all-targets` 验证。

### [ANDROID-SELF-UPDATE] — Vodyanitsaaa,2026-11-28,Antigravity,Gemini 4 Hydrogen — feat(update,mobile,android): 移动端完整接入多镜像软件更新、APK 校验安装与免重装热更图鉴/UP规则
- **纯 TS 更新核心拆分（`src/core/update/`）**：
  - 拆分无 `node:fs` 的 `mirrors-pure.ts` 与 `media-pure.ts`，并将 `expectedAssetNameForMode` / `runtimeModeLabel` 下沉至 `semver.ts`（新增 `"android-apk"` 运行模式），让 `checker.ts` 与规则归一化被桌面端与移动端共享复用；
  - `checkAppUpdate` 按 `mode === "android-apk"` 严格区分 `android-v*` 与桌面 `v*` 标签，避免跨平台误匹配；`mirrors-pure.ts` 支持注入移动端仓库（`vite.mobile.config.ts` 通过 `GITHUB_REPOSITORY` 注入）。
- **移动端热更路由与原生桥接（`src/mobile/*` & `android/.../BegUpdateManager.kt`）**：
  - `src/mobile/main.tsx` 启用 `hasSelfUpdate: true` 并注入 `MobileUpdateBridge`；`src/mobile/router.ts` 实现 `/api/update/{info,settings,check,download,apply,open-release}` 与 `/api/media/{check,sync,import}`，热更后的 `up-map.json` 立即在 `/api/accounts/:key/analysis` 生效；
  - `BegUpdateManager.kt` & `MainActivity.kt`：WebView `shouldInterceptRequest` 优先挂载 `filesDir/media-override/` 图片并合并 `manifest.json`（实现免重装实时热补新图）；内置 `ZipInputStream` 解析离线 `.zip` 资源包（含路径穿越/总解压大小/WebP 魔数校验）；流式下载 APK + `.sha256` 校验并经 `FileProvider` + `REQUEST_INSTALL_PACKAGES` 调起系统安装器，同时严格约束公网 HTTPS 白名单与自定义镜像防 SSRF。
- **验证**：`tsc -p tsconfig{,.web,.mobile,.build}.json`、`vite build`（`dist-web/` 与 `dist-mobile/`）、局部 Vitest（`tests/{update-core,mobile-core,web-build,web-ui,version-guard}.test.*`）。

### [ANDROID-LOGIN-UX] — Vodyanitsaaa,2026-11-28,Antigravity,Gemini 4 Hydrogen — fix(android,web,mobile): 修复通行证切号自动重登问题，精简移动端登录界面并移除无效森空岛外链跳转
- **`android/.../PassportLoginActivity.kt`**：打开登录页与完成提取时，按通行证相关域名清理 `WebStorage.deleteOrigin(...)` 并异步等待 `CookieManager.removeAllCookies` 冲刷后再加载登录页（保留 `MainActivity` 本地 `localStorage` 状态不丢失），修复登录 A 账号后再次打开仍自动沿用 A 登录态而无法登录 B 账号的问题；同时补充 Android 15 系统栏 `WindowInsets` 边距适配。
- **`src/web/components/SyncDialog.tsx` & 原生桥接清理**：
  - 验证官方 `gen_scan/login` 返回自定义 `hypergryph://scan_login?scanId=...`（森空岛客户端未向外部应用暴露该 scheme 的 `ACTION_VIEW` Activity，`startActivity` 抛出 `ActivityNotFoundException`），因此彻底移除无响应的 `launchExternalUri` / 「尝试跳转森空岛授权」死代码与移动端扫码面板；
  - 移动端将 `服务区` 置于上方，下方改以并列双页签 **「登录鹰角通行证」** 与 **「手动输入 hytoken」** 承接全部登录入口（复用底部「已保存的会话」切换与清除）；桌面端布局与 `dist-web/` 体积预算不受影响。
- **验证**：`tsc -p tsconfig{,.web,.mobile,.build}.json`、`vite build`（`dist-web/` 与 `dist-mobile/`）、局部 Vitest（`tests/{mobile-core,web-build,web-ui,version-guard}.test.*`）。

### [ANDROID-MOBILE] — Vodyanitsaaa,2026-11-27,Antigravity,Gemini 4 Hydrogen — feat(core,web,mobile,android,ci): 搭建移动端隔离底座、触屏优化与 Android APK 云端打包
- **零冲突核心解耦（`src/core/`）**：
  - `redact.ts` 改为纯 TS 同步 SHA-256（去 `node:crypto`）；`analysis/{up-resolver.ts,engine.ts}` 与 `io/plan.ts` 剥离 `node:fs` 供浏览器端直接复用，`up.ts`、`analysis/index.ts` 与 `importer.ts` 保持桌面端原 API 不变；
  - `storage/types.ts` 抽出 `GachaStoreLike` 接口（`GachaStore`、`route-b.ts`、`sync.ts` 对齐），`types.ts` 收拢 `EfRegion` 与 `CHANNEL_NAMES` 解除 `route-b.ts` 对 `route-a.ts` 的依赖；`io/{v1.ts,lcx.ts}` 改用 `TextEncoder` 计算 UTF-8 字节长度。
- **移动端隔离底座（`src/mobile/`、`vite.mobile.config.ts`、`tsconfig.mobile.json`）**：
  - 实现 `MobileStore`（内存 + 沙盒快照持久化钩子）、`MobileVault`、`createMobileTransport`（应用内 `/api/*` 路由，仅放行路线 B `passport`）、`createAndroidNativeBridge`（对接 `BegNativeAndroid`）与独立入口 `src/mobile/main.tsx`（版本 `0.1.0`）；独立构建输出至 `dist-mobile/`，与桌面 `dist/` 和 `dist-web/` 完全隔离。
- **Web 桥接与触屏专项优化（`src/web/` & `src/mobile/mobile.css`）**：
  - 新增 `src/web/api/errors.ts` 与 `src/web/lib/platform.ts`，`client.ts` 增加 `setApiTransport`，`App.tsx`/`SyncDialog.tsx`/`DataDialog.tsx` 按端隐藏桌面专属入口（桌面 `dist-web/` 维持 `~165 KB < 200 KB` 与零外链）；
  - 修复 `SummaryCards.tsx` 仅在 `e.pointerType === "mouse"` 时接管横向拖拽（避免与手机原生惯性滚动冲突），并在 `src/mobile/mobile.css` 补充安全区适配、触控热区扩展、16px 输入防缩放与禁用粘滞悬停态。
- **纯 Kotlin Android 壳与云端构建（`android/` & `.github/workflows/android-apk.yml`）**：
  - 构建 `io.github.betterendfieldgacha`（`versionName = "0.1.0"`）：`MainActivity`（`WebViewAssetLoader`、`onShowFileChooser`、`OkHttp` 白名单代理、原子快照、系统分享导出、受限 `hypergryph://`/`skland://` 外部拉起）、`PassportLoginActivity`（跨子域 Cookie 轮询直取 `hytoken`）与 `BegVaultStore`（`EncryptedSharedPreferences` + Keystore）；
  - `.github/workflows/android-apk.yml` 在 `ubuntu-latest` 自动构建签名 APK（支持仓库 Secrets 或临时自签名密钥兜底）并上传 Artifact / `android-v*` Release；同步更新 `docs/DEVELOPER.md`、`README.md`、`CHANGELOG.md`、`QUICKSTART.md` 与 `.gitignore`。
- **局部验证**：`tsc -p tsconfig{,.web,.mobile,.build}.json` 全通过；局部 Vitest `tests/{mobile-core,web-build,web-ui,route-b}.test.*`（26 passed）通过（未跑全量 `pnpm test`；Kotlin/Gradle 实编交由 GitHub Actions 云端执行）。

### [ACCOUNT-DELETE] — Vodyanitsaaa,2026-11-27,Antigravity,Gemini 4 Hydrogen — feat(storage,server,web): 新增当前角色删除与撞车选项消歧
- **`src/core/storage/store.ts`**：新增 `GachaStore.deleteAccount(accountKey)`，在 SQLite 事务内级联清理指定账号的 `records`、`rerun_counts`、`account_prefs` 与 `accounts` 行，同时保留其余账号及全局 `pools` 表（未提交的移动端底座 `MobileStore`/`createMobileTransport` 亦在工作区同步适配）。
- **`src/server/routes/accounts.ts`**：新增 `DELETE /api/accounts/:key` 路由；不存在返回 `404`，同步任务运行中返回 `409` 拦截，非 `:memory:` 磁盘模式在删除前强制调用 `createBackup` 生成 `.sqlite` 快照后再执行级联删除。
- **`src/web/`**：
  - `components/Header.tsx` 与 `styles/components.css`：在 `.player-channel-row` 新增 `.channel-delete-btn`（「删除」入口）。
  - `components/DeleteAccountDialog.tsx`（新）与 `App.tsx`：展示待删角色脱敏/明文摘要、记录数与官方 90 天保留风险提示，二次确认后请求删除、清除 `localStorage` 头像缓存并自动切换或回落空库引导。
  - `lib/bar.ts`、`components/DataDialog.tsx`、`api/types.ts`、`api/mock.ts`：抽取 `formatAccountOptionLabel` / `formatAccountSource`，当多账号同渠道且尾号撞车时自动附加来源与抽数消歧；Mock 同步支持删除与状态隔离。
- **文档与局部验证**：同步更新 `docs/DEVELOPER.md`、`CHANGELOG.md`、`QUICKSTART.md`；通过 `tsc` 类型检查与局部 Vitest（`tests/server.test.ts`、`tests/web-ui.test.tsx`、`tests/web-build.test.ts`），工作区原有未暂存 Android/移动端改动保持原样留存。
