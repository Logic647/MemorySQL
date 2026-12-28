# 发版清单(Release Checklist)

> v0.4.0 起适用。前置:CI 已接入(推送 main 自动 typecheck/test/build + 打包校验,不建草稿 Release;推送 `v*` tag 才创建草稿并上传四平台资产);
> 自动更新已接线(`electron-updater` 默认经 `https://memorysql.top/updates` 检查版本清单、安装包仍从 GitHub Releases 下载;官网不可达时自动回退 GitHub Releases)。

## 更新日志(release notes)写法

**只写用户视角、只写本应用。** `docs/releases/vX.Y.Z-notes.md` 是给装机用户看的,
不是给维护者看的 —— 维护侧的一切(NAS 探针、云端看板、CI/发版流水线、服务器部署、
内部脚本与测试数量)都只进 `docs/DEVLOG.md`,不进更新日志。

写:

- 用户**感知得到**的变化:修复了什么故障、新增/改了什么功能与行为、隐私/安全相关披露、
  兼容性与升级注意事项(哪个平台、哪个 agent、要不要先升/后升)。
- 每条说清「原来会怎样 → 现在会怎样」;根因一句话带过即可,不需要贴表名、迁移号、代码路径。
- 顶部三行摘要(本版最重要的 1–3 件事)+ 按「修复 / 新增 / 变更」分节 + 末尾「升级」段。

不写:

- NAS 探针、看板与监控、CI/发布流水线、服务端运维、测试条数与内部脚手架;
- 内部实现细节(表名、迁移 id、函数名、脚本参数)—— 需要留档就写进 DEVLOG;
- 与本应用无关的第三方项目自身更新。

历史条目不改写;发现旧版 notes 混入维护内容时,后续版本起按本规范执行。

## 标准发版流程

1. **版本号**:`package.json` bump(如 0.4.0 → 0.5.0),MCP serverInfo 自动跟随(`app.getVersion()`)
2. **本地验证**:`npm run typecheck && npm test && npm run dist`(需 `ELECTRON_MIRROR` / `ELECTRON_BUILDER_BINARIES_MIRROR`,见 AGENTS.md)
3. **烟测**:`./dist/win-unpacked/MemorySQL.exe` 启动 → `curl http://127.0.0.1:8642/health` → 任一语义查询验证 `·语义` 召回
4. **提交 + 先推 main 等绿再打 tag**:
   > ⚠️ **严禁 `git add -A`**:工作区可能含宣传草稿、临时排查文件或本地配置,必须按显式文件清单暂存!
   ```bash
   git add package.json docs/releases/vX.Y.Z-notes.md docs/DEVLOG.md AGENTS.md  # 按实际改动逐项列出
   git commit -m "chore: release vX.Y.Z"
   git push origin main
   # 等 GitHub Actions 的 ci + 四平台 package 全部绿后再打 tag(避免挪 tag)
   git tag vX.Y.Z && git push origin vX.Y.Z
   ```
5. **补齐 macOS 合并清单并转正 GitHub Release**:
   - `v*` tag 跑完后,CI 的 `electron-builder --publish always` 会建好 **draft release**,并由 `scripts/attach-runtime-assets.mjs` 自动补挂 4 份 `native-runtime-<platform>-<arch>.zip`。
   - ⚠️ **不要对草稿跑 `gh release upload <tag>`**:新版 `gh` 按 `/releases/tags/<tag>` 解析目标,**草稿在该端点返回 404**(`release not found`)。若需向草稿补传语义组件或文件,用 `GH_TOKEN=... node scripts/attach-runtime-assets.mjs vX.Y.Z dist`(列 releases 取草稿 `id` + `uploads.github.com` 直传)。
   - 先合并 macOS 双架构 `latest-mac.yml`(见下一节),再跑 `scripts/publish-release.mjs` 校验全部必备资产并一键转正(先转正、后删重复草稿):
   ```bash
   node scripts/publish-release.mjs vX.Y.Z "MemorySQL vX.Y.Z" docs/releases/vX.Y.Z-notes.md
   ```

   三个平台各自的必传件(`scripts/publish-release.mjs` 的 `validateReleaseAssets` 会逐项断言,缺任一件均拒绝转正):

   | 平台 | 安装包 | 更新载荷 | updater 索引 | 语义检索原生组件 |
   |---|---|---|---|---|
   | Windows | `MemorySQL-Setup-X.Y.Z.exe` | `.exe.blockmap` | `latest.yml` | `native-runtime-win32-x64.zip` |
   | Linux | `.AppImage` / `.deb` / `.tar.gz` | — | `latest-linux.yml` | `native-runtime-linux-x64.zip` |
   | macOS | `MemorySQL-X.Y.Z-{arm64,x64}.dmg` | `MemorySQL-X.Y.Z-{arm64,x64}.zip` | `latest-mac.yml`(**双架构合并后的一份**,见下) | `native-runtime-darwin-{arm64,x64}.zip` |
6. **官网缓存同步与验收自动更新**:
   - 更新 `website/releases.json`(`node scripts/gen-releases-json.mjs`),跑 `node scripts/sync-downloads.mjs` 并同步到官网 `DL_CACHE_DIR`。
   - 确认 `https://memorysql.top/updates/latest.yml` 返回新版本且 URL 已改写为 GitHub 绝对地址;已安装旧版的机器启动应用验证更新提示与下载。

## macOS 发布注意事项

- **无 Apple 证书,但有完整 ad-hoc 签名** ⚠️(2026-11-28 Apple Silicon 实测后补)
  目前没有 Apple Developer ID,`electron-builder.yml` 里 `mac.identity: null` +
  CI 的 `CSC_IDENTITY_AUTO_DISCOVERY: 'false'` 让 electron-builder **完全跳过签名**。
  这会产生一个致命组合:产物 `Contents/` 下缺 `_CodeSignature`,而 Electron 可执行文件
  仍带编译期的残缺 `adhoc,linker-signed` 头 → `codesign --verify --deep --strict` 报
  「code has no resources but signature indicates they must be present」;新版 macOS
  会把「quarantine + 残缺签名」判成**「已损坏,应移到废纸篓」**,连
  「系统设置 → 隐私与安全性 → 仍要打开」的入口都不给。

  现在由 `afterPack: ./scripts/adhoc-sign-mac.mjs` 在打包后补做**完整的 ad-hoc 签名**
  (逐个签 `app.asar.unpacked` 里的 `.node`/`.dylib` → `codesign --force --deep --sign -` 整个 .app),
  **并立即 `codesign --verify --deep --strict` 校验,失败即让 mac job 失败** ——
  残缺包不会再发出去。用户侧看到的是正常的「Apple 无法验证」提示,可在图形界面点「仍要打开」。
  README 顶部已写明;`xattr -dr com.apple.quarantine /Applications/MemorySQL.app` 仍是终端捷径。
  - **绝对不要给 ad-hoc 包加 `--options runtime`(Hardened Runtime)**:
    运行时加载 `better-sqlite3`、`sqlite-vec`(vec0.dylib)与动态下载的
    `native-runtime-darwin-*.zip`(onnxruntime-node),没有
    `com.apple.security.cs.disable-library-validation` 会直接崩在动态库加载。
- **dmg 与 zip 缺一不可**:dmg 给人装,**zip 才是 electron-updater 替换用的载荷**。
  只发 dmg 的话 mac 用户装上之后再也收不到自动更新,且**没有任何报错**。
- **两个架构分别出包**:`macos-15`(arm64)与 `macos-15-intel`(x64)各出一个,不做 universal。
  原因是原生模块按架构分发(`sqlite-vec-darwin-{arm64,x64}`),universal 要合并两套。
- **`latest-mac.yml` 必须合并,不能各传各的 ⚠️ 这是最容易发出去一个坏更新的地方**

  两个 CI job **各自都会产出一份叫 `latest-mac.yml` 的清单**,而一个 release 只能有一个同名文件,
  后上传的覆盖先上传的。而 electron-updater 读的是**这一份**清单,再从里面的 `files:` 列表
  按架构过滤(`MacUpdater.filterFilesForArch`,`node_modules/electron-updater/out/MacUpdater.js:30`)。
  实测行为:

  | 清单里只有 | Apple Silicon 装到 | Intel 装到 |
  |---|---|---|
  | arm64 条目 | ✅ arm64 | 空 → `ERR_UPDATER_ZIP_FILE_NOT_FOUND` |
  | x64 条目 | ⚠️ **Intel 版** | ✅ x64 |

  第二行是要命的:**Apple Silicon 会下载并安装 Intel 版**,而 `sqlite-vec` / `onnxruntime`
  都是按架构编译的原生模块,换架构即损坏 —— 而且不报任何错,直到用到那个功能才崩。

  所以发版时**先下载两个架构的清单、合并、再传**:

  ```bash
  gh run download <run-id> -n MemorySQL-macOS-arm64-<sha>  -D mac/arm64
  gh run download <run-id> -n MemorySQL-macOS-x64-<sha>    -D mac/x64
  # 两个目录里各有一份 latest-mac.yml,重名 —— 先改名
  mv mac/arm64/latest-mac.yml mac/arm64.yml
  mv mac/x64/latest-mac.yml   mac/x64.yml
  node scripts/merge-mac-manifest.mjs mac/latest-mac.yml mac/arm64.yml mac/x64.yml
  # ⚠ 草稿转正前不要用 `gh release upload <tag>`(草稿在 /releases/tags/<tag> 返 404):
  # 按草稿 release id 经 uploads.github.com 替换 latest-mac.yml 后再跑 publish-release.mjs 转正;
  # 若是对已转正的正式版覆盖清单,才可用 `gh release upload <tag> mac/latest-mac.yml --clobber`
  ```

  合并脚本会用 **electron-updater 自己的函数**校验「两个架构都能解析到 zip」,
  校验不过就拒绝输出 —— 所以拼错不会发出去,只会在发版时立刻失败。
  (两个架构的 zip/dmg 本来就是不同文件,直接原样上传即可,只有清单需要合并。)

  `scripts/publish-release.mjs` 目前按各平台逐个上传,**mac 的清单要走上面这几步**。
  Intel runner 排不到队时,可以先只发 arm64 —— 但**此时不要把 x64 的清单传上去**,
  那会覆盖成只有 x64 条目,正好是最危险的方向。

- **blockmap 缺失不影响正确性**:mac 产物里没有 `.blockmap`,只是退回全量下载
  (differential download 失效),`latest-mac.yml` 里的 `sha512` 仍然校验下载完整性。
- **本地无法验证 mac 构建**:electron-builder 硬性要求在 macOS 上构建,
  在 Windows 上跑 `--mac` 直接报 "supported only on macOS"。
  **唯一验证途径是 CI** —— 推 main 后看 package job 的两个 mac runner 是否绿。
- **要转正式签名 + 公证**:需 Apple Developer Program(US$99/年),然后
  1. 仓库 Settings → Secrets 配 `CSC_LINK`(Developer ID Application 导出的 .p12,base64)、
     `CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`
  2. `electron-builder.yml` 删掉 `identity: null`,补 `notarize: true` 与 `hardenedRuntime: true`
  3. CI 里去掉 `CSC_IDENTITY_AUTO_DISCOVERY: 'false'`
     (`scripts/adhoc-sign-mac.mjs` 检测到 `CSC_LINK` 会自动跳过,不用改钩子)

  ⚠️ 开启 `hardenedRuntime: true` 时**必须同时提供 `build/entitlements.mac.plist`**,
  至少包含:`com.apple.security.cs.allow-jit`、
  `com.apple.security.cs.allow-unsigned-executable-memory`、
  `com.apple.security.cs.disable-library-validation`。否则运行时加载 `vec0.dylib`
  与动态下载的 `native-runtime` 会被 Hardened Runtime 拦截闪退。

  转完后 mac 用户双击即开,不再有 Gatekeeper 提示。

## winget 提交(首次发版后)
- ✅ **v0.4.0 已提交**:PR https://github.com/microsoft/winget-pkgs/pull/426778
  (fork `Logic647/winget-pkgs` 分支 `winget-memorysql-0.4.0`,路径 `manifests/l/Logic647/MemorySQL/0.4.0/` 三件套,
  通过 GitHub Contents API 上传——本机无法 clone 大仓库也能提交)
- **后续版本更新流程**:同一分支模式,改 3 个 yaml 的版本号/URL/SHA256 后往同一 PR 追加,或按 winget-pkgs 惯例每个版本一个 PR
- **bot 反馈迭代**:validation pipeline 结果直接评论在 PR 上;如报 manifest 错误,改 `/tmp/winget/*.yaml` 后用同样的 Contents API PUT 到分支即可
- 本机直连 github.com:443 被墙时的完整提交路径见 DEVLOG 2026-08-31 条目(fork/branch/contents 全走 api.github.com)
- manifest 内容模板见 git 历史(本文件不保留副本,以 PR 分支为准)

## scoop 提交(可选,更轻)

- 建一个个人 bucket 仓库(如 `Logic647/scoop-bucket`),放 JSON manifest:

```json
{
  "version": "0.4.0",
  "url": "https://github.com/Logic647/MemorySQL/releases/download/v0.4.0/MemorySQL-Setup-0.4.0.exe",
  "hash": "<Get-FileHash SHA256>",
  "installer": { "script": "Start-Process \"$dir\\$fname\" /S | Wait-Process" },
  "bin": "MemorySQL.exe",
  "shortcuts": [["MemorySQL.exe", "MemorySQL"]],
  "checkver": "github",
  "autoupdate": { "url": "https://github.com/Logic647/MemorySQL/releases/download/v{$version}/MemorySQL-Setup-{$version}.exe" }
}
```
- 用户侧:`scoop bucket add logic647 https://github.com/Logic647/scoop-bucket && scoop install memorysql`

## MCP 生态登记(发布后)

- [PulseMCP](https://www.pulsemcp.com/submit) / [MCP Servers 目录](https://github.com/modelcontextprotocol/servers) PR:登记 `memory_get_context` 等 8 工具与 stdio 桥用法
- 中文社区发布素材:README 首屏截图 + 60 秒 demo 脚本(Codex 干到一半 → 换 Hermes → `memory_get_context` 无缝续接)
