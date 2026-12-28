<div align="center">

<img src="build/icon.png" width="96" alt="MemorySQL">

# MemorySQL

**面向个人开发者的本地优先知识库 —— agent 通过 MCP「连接即续接」**

[![CI](https://github.com/Logic647/MemorySQL/actions/workflows/ci.yml/badge.svg)](https://github.com/Logic647/MemorySQL/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Logic647/MemorySQL)](https://github.com/Logic647/MemorySQL/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-0078d4)

[官网](https://memorysql.top) · [下载安装包](https://github.com/Logic647/MemorySQL/releases/latest) · [快速开始](#-快速开始) · [Magpie 插件](#-magpie-插件) · [插件开发](#-插件开发规范) · [文档](#-文档)

</div>

---

> [!NOTE]
> **macOS 包未做 Apple 公证**(没有 Developer ID,使用 ad-hoc 签名,已通过
> `codesign --verify --deep --strict` 校验)。首次双击不会报「已损坏」,而是提示
> 「**Apple 无法验证“MemorySQL”是否包含恶意软件**」:点「完成」,再到
> **系统设置 → 隐私与安全性** 底部点「**仍要打开**」确认一次,之后正常双击启动。
> 想跳过这一步,也可以在终端执行一次:
> 
> ```bash
> xattr -dr com.apple.quarantine /Applications/MemorySQL.app
> ```
> 
> Apple Silicon 与 Intel Mac 都有对应安装包,认准文件名里的 `arm64` / `x64`。

你同时用三四个 AI agent(Codex / ZCode / Claude Code / Antigravity / Hermes …),换一个就得重新铺垫背景:项目讲到哪、你有什么偏好、踩过什么坑——全部重来。

**MemorySQL 解决这件事**:自动捕获所有 agent 的会话、维护你的记忆画像与项目状态,并在本机起一个 MCP 服务端。任何 agent 连上后一次 `memory_get_context` 调用,即可拿到完整上下文继续干活——连上一个 agent 干到哪、下一步是什么,都内联在返回里。

> **数据 100% 存本机**(SQLite,除 LLM API 外零服务器依赖);任何导出/分享路径强制过脱敏模块;语义检索用本地 ONNX 模型,全程离线。
> 
> ⚠️ 本机会以**明文**保存全部对话与记忆,并开一个**无鉴权**的本地 MCP 端点(仅绑 `127.0.0.1`)供 agent 读取。
> 完整的数据流向、信任假设与关闭方式见 **[隐私与安全说明](PRIVACY.md)**。

## 📸 界面一览

![Agent 终端里的 MCP 续接包](design/screenshots/01-context-handoff.png)

*新会话一句「续接 <项目名>」——画像、记忆、项目状态、最近会话、上一棒交接摘要,一次调用全部拉回*

![会话库](design/screenshots/02-sessions.png)

*25 家 agent 的会话自动捕获入库,按项目分组、全文本地可搜;每条并排显示「开始」与「最后」,一眼分出「上周开始、今早还在聊」和「上周就结束了」。子代理会话折叠在父会话下(「↳ N 个子代理会话」),不挤占列表*

![会话详情](design/screenshots/03-session-detail.png)

*完整消息时间线,用户 / 助手 / 工具分色,可按需回读更早的消息;「开始 / 最后」在头部并列*

![记忆库](design/screenshots/04-memories.png)

*三层认知记忆管理:L0 工作台交接卡、常驻核心 / 按需经验分层,支持画像 / 偏好 / 事实 / 决策 / 踩坑五类维护与自动整理一键撤销*

![浅色主题](design/screenshots/05-light-mode.png)

*深色 / 浅色 / 跟随系统,顶栏右上角一键切换;浅色不是简单反色,玻璃层次与文字对比度整套重调过*

## ✨ 特性

- **会话自动捕获** —— 25 家 agent 开箱支持(Codex / ZCode / Claude Code / Hermes / Gemini / Antigravity / Cursor / OpenCode / Qwen Code / Kimi CLI / CodeBuddy Code / WorkBuddy / Qoder / DeepSeek Harness / Goose / Droid / Cline CLI / Pi / omp / OmO / Grok Build / MiniMax Code / DevEco Code / MiMo Code / GitHub Copilot CLI),增量监听零手动操作,默认全开
- **最后一次对话时间** —— 每条会话并排显示「开始」与「最后」,一眼分出「上周开始、今早还在聊」和「上周就结束了」
- **子代理会话折叠** —— 会话里派生的子代理/子任务照常入库可搜,但默认折叠在父会话下(「↳ N 个子代理会话」),不再挤占会话列表
- **项目滚动总结** —— 每个项目定期把新会话总结成 摘要+待办+决策(hindsight 式),agent 用 `memory_get_project_digest` 读这一份即可接手,不必翻大量历史会话;**默认关闭**,开启后 LLM 素材先脱敏再发送,不配 LLM 也能纯本地规则总结
- **LLM 引擎聚合** —— 智谱 GLM / SiliconFlow / DeepSeek / MiMo / 本地反代一键预置,任意 OpenAI 兼容端点可自定义;支持推理模型思考块过滤、`reasoning_effort` 自适应与输出截断保护,不可用时自动降级本地规则
- **三层认知记忆 + MCP 续接包** —— L0 工作台交接卡(7 天有效,缺省自动回退最近会话改动文件快照)+ L1 常驻核心记忆(画像/偏好/核心决策,不衰减)+ L2 按需经验库(踩坑与规程/模块事实,传 `task` 按 RRF 混合召回),一次调用精准恢复上下文
- **可撤销的自动整理** —— 每次项目总结完成后,LLM 把总结提炼成全局/项目分层记忆(含 `pitfall` 踩坑规程与 `topic_key` 演进取代链),你编辑过的条目自动锁定不被覆盖,且每一批自动整理均可在记忆页「整理记录」一键撤销
- **短总结 + 详细交接** —— 项目总结的 `summary` 只留项目总览,「最近做了什么」单独成段并详细展开;注入时交接卡与记忆在前、总结在后
- **交接简报** —— `memory_get_project_brief` 自动汇编工作台交接卡、核心记忆、滚动总结与最近会话 tail,换 agent 接手零成本
- **混合检索与产出物索引** —— FTS5 + sqlite-vec 本地向量(`bge-small-zh`)双路 RRF 融合检索,并零 LLM 自动索引各会话读/改/写过的文件(`session_artifacts`)
- **工作台交接闭环** —— `memory_log_progress` 直写 L0 工作台交接卡(已完成 / 下一步 / 阻塞点 / 涉及文件),7 天内自动置顶注入下一次续接与交接简报
- **自动项目日志与按项目记忆分发** —— `vault/devlog/` 生成开发日志,`vault/dispatch/` 生成全局 `MEMORY.md` 与按项目拆分的 `projects/<slug>.md`(出口全量脱敏)
- **托盘常驻 + 全局秒搜** —— 关窗即驻留(MCP 保持在线),任意界面 `Alt+Shift+M` 唤起秒搜
- **记忆治理** —— 服务端分层页签(核心/经验/已归档)、一键置顶/移回、作用域感知 LLM 冲突检测、手动改名/归档/续接链管理
- **多机同步与整库归档** —— 支持文件夹增量同步(基于稳定 UID 合并、墓碑防复活、同步工作台交接卡并保留跨平台路径格式)与 `.msqlv` 整库归档导出/导入
- **深色 / 浅色主题** —— 深色适合长时间阅读,浅色适合白天/投屏/打印;可跟随系统,顶栏右上角一键切换,秒搜窗口同步换肤

## 📦 安装

| 方式         | 命令 / 链接                                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------ |
| **官网镜像**   | [memorysql.top/#download](https://memorysql.top/#download)(国内加速镜像,含 Windows / macOS / Linux)      |
| **winget** | `winget install Logic647.MemorySQL`                                                              |
| **scoop**  | `scoop bucket add logic647 https://github.com/Logic647/scoop-bucket && scoop install memorysql`  |
| **安装包**    | [Releases 最新版](https://github.com/Logic647/MemorySQL/releases/latest) 下载 `MemorySQL-Setup-*.exe` |
| **免安装**    | Release 附件或 CI Artifacts 中的便携版                                                                   |

> 包管理器清单:winget 源已同步至 **0.8.0**(装完能在应用内自动更新到最新);scoop bucket 当前为 **0.7.12**,装的是解包版(直接展开 electron-builder 载荷,不运行安装程序、不写系统卸载项)。

安装后应用自动驻留托盘;关闭窗口 = 最小化到托盘,MCP 服务保持在线。

## 🚀 快速开始

1. **启动 MemorySQL**(它就是 MCP 服务端,默认 `http://127.0.0.1:8642/mcp`)
2. **连接你的 agent**:设置 → 连接 Agent 向导 → 一键写入 MCP 配置(支持 22 家 agent,自动备份原配置并回读校验;全部 25 家均可一键写入使用规则);其余客户端也可直接手工填端点
3. **重启 agent,新会话说一句「续接 <项目名>」** —— 上下文就回来了

验证连通:`curl http://127.0.0.1:8642/health`

## 🧩 MCP 工具(9 个)

| 工具                          | 用途                                                          |
| --------------------------- | ----------------------------------------------------------- |
| `memory_get_context`        | 三层续接包:L0 交接卡/工作台快照 + L1 常驻核心记忆 + L2 `task` 混合召回 + 最近会话    |
| `memory_get_project_brief`  | 项目交接简报(置顶 L0 交接卡 + 核心记忆 + 滚动总结 + 上一棒 tail)                   |
| `memory_get_project_digest` | 项目滚动总结:总览 + 最近进展(详细)+ 待办 + 决策 + 覆盖范围(需用户在设置中开启)             |
| `memory_list_sessions`      | 会话枚举(项目/agent/时间过滤,带 id)                                    |
| `memory_get_session`        | 完整消息时间线回读(支持 `before_seq` 向前翻页、full 模式去截断,附触达文件列表)                  |
| `memory_search`             | FTS5 + 本地向量双路 RRF 混合检索会话/消息/记忆 + `session_artifacts` 文件索引   |
| `memory_write`              | 写入长期记忆(支持 `pitfall` 踩坑规程、`core/recall` 分层、`topic_key` 自动取代链) |
| `memory_manage`             | 维护已有记忆(`update` 演进取代 / `archive` / `restore` / `pin` / `unpin`) |
| `memory_log_progress`       | 写入 L0 工作台交接卡(已完成/下一步/阻塞点/涉及文件,7 天内续接置顶)                      |

## 🪶 Magpie 插件

不想单独装桌面应用?MemorySQL 同时以社区插件 `@magpie-community/tools-memorysql`(v0.9.0)合入 [magpie-community/plugins](https://github.com/magpie-community/plugins/tree/main/packages/memorysql)(本仓库 `magpiebranch` 分支的 `magpie-plugin/` 为开发源码)。插件自带本地 SQLite 知识库,在 [magpie](https://github.com/yetone/magpie) 窗口内即可管理会话、三层记忆、活动统计与项目总结,**无需另装桌面版**。

- **同步桌面端三层认知记忆**:内置 L0 工作台交接卡(7 天有效,缺失/过期自动回退最近会话快照)、L1 常驻核心(`core`)与 L2 按需经验(`recall`)、`pitfall` 踩坑分类、`topic_key` 取代链及零 LLM 确定性触达文件索引(`session_artifacts`),并支持 Google Antigravity(`antigravity` / `agy`)归因映射
- **11 个工具**(在 magpie 中带 `memorysql_` 前缀):覆盖桌面端全部 9 个工具(含新增 `manage`、`get_context` 按 `task` 动态召回、`search` 多词/两字中文/触达文件检索、`get_session` `before_seq` 翻页),并额外提供 `list_projects` 与 `stats`
- **网关自动续接与会话回写**:内置库默认将经 magpie 网关的对话回写进本地档案(`capture: false` 可关);网关「记忆注入」默认关闭,开启后可按 agent 勾选,仅在会话首次经过网关时注入续接包并复用缓存,不影响 prompt cache
- **项目总结、可撤销整理与记忆活动**:支持安静期 LLM 项目总结、定时/手动整理并可一键撤销上次整理(内置推理模型 `<think>` 剥除、`reasoningEffort` 自动降级与 `jsonMaxTokens` 截断保护)、近 7/30 天记忆活动与召回率趋势,以及多宿主共用 `dataDir` 的 SQLite 租约防重
- **与桌面版并存 / 按需导入**:默认 `backend: "embedded"` 独立运行;可将 `backend` 切为 `app` 复用桌面端 25 家全量捕获与本地语义检索,也可在记忆页展开「从 MemorySQL 应用导入」只读勾选桌面库会话,按来源幂等合并

```bash
magpie plugin add @magpie-community/tools-memorysql
```

> 需要 magpie `0.1.1531+`(首次安装插件时 magpie 会自动准备 Bun),也可直接在 magpie 的插件页搜索安装。完整选项与开发说明见社区仓库 [packages/memorysql/README.md](https://github.com/magpie-community/plugins/blob/main/packages/memorysql/README.md)。

## 🔌 插件开发规范

一切功能皆插件:核心能力与会话捕获、语义检索一样,都是跑在同一套协议上的插件。外部插件与内置插件**走完全相同的加载协议**。

**目录结构** —— 把插件放进 `<数据目录>/plugins/<id>/`(设置 → 打开插件目录),重启即加载:

```
plugins/my-plugin/
├── manifest.json        # { "id": "my-plugin", "name": "...", "version": "0.1.0" }
└── main.js              # 单文件 CommonJS,默认导出插件对象
```

**代码规范** —— `main.js` 必须是**单文件 CommonJS**,默认导出实现以下接口的对象:

```js
module.exports = {
  manifest: {
    id: 'my-plugin',           // 全局唯一 [a-z0-9_-],同时是 IPC 通道前缀
    name: 'My Plugin',
    version: '1.0.0',
    requires: ['core-schema']  // 依赖的插件,宿主按此拓扑排序
  },
  init(ctx) {
    // 注册能力;此时依赖插件已 init
    ctx.ipc.handle('hello', () => 'world')              // 渲染进程可调 my-plugin:hello
    ctx.mcp.registerTool({                               // 注册 MCP 工具(name 仅 [a-zA-Z0-9_-])
      name: 'my_tool', description: '...', inputSchema: { type: 'object' },
      handler: (args) => 'result'
    })
    ctx.db.migrate([{ version: 1, up: 'CREATE TABLE ...' }])  // 插件命名空间的 schema 迁移
    const unwatch = ctx.watcher.watch(['D:/proj'], onChange, { match: /\.md$/ })  // 文件监听
  },
  start() { /* 可选:启动期(服务器/watcher) */ },
  stop() { /* 可选:逆序清理 */ }
}
```

**能力一览**(`init(ctx)` 提供,插件不得绕过它触碰宿主):

| 能力                               | 说明                             |
| -------------------------------- | ------------------------------ |
| `ctx.db.migrate / ctx.db.sqlite` | 命名空间迁移 + better-sqlite3 句柄     |
| `ctx.settings.get/set`           | 持久化键值(键自动加 `<id>:` 前缀)         |
| `ctx.ipc.handle / call`          | 注册渲染端通道 / 调用其它插件               |
| `ctx.mcp.registerTool / list`    | 注册 / 列出 MCP 工具                 |
| `ctx.watcher.watch`              | chokidar 封装,返回反注册函数            |
| `ctx.services.provide / use`     | 插件间服务定位(靠 `requires` 保证顺序)     |
| `ctx.events.on / emit`           | 事件总线(`sessions:changed` 等内置事件) |
| `ctx.log / ctx.env / ctx.headless` | 带前缀日志 / 数据目录布局 / 无头一次性命令守卫     |

**生命周期**:`load → init(依赖序) → start → stop(逆序) → unload`。单个插件 init/start 异常被宿主隔离,不影响其它插件。

完整 API 见 [docs/plugins.md](docs/plugins.md)。

## 🛠 开发

```bash
npm install          # Node 24+
npm run dev          # 开发模式(热重载)
npm test             # vitest 单元测试
npm run typecheck    # tsc --noEmit
npm run dist         # 打包 Windows 安装包 + 免安装目录
npm run import:scan  # 无头扫描导入本机 agent 会话(验收用)
npm run upstream:check  # 上游契约黑盒检查:哪家 agent 改了格式导致捕获可能失效
```

技术栈:Electron + TypeScript(strict) + React + better-sqlite3(FTS5) + sqlite-vec。

**适配器维护**:25 家 agent 的存储布局、依赖的表/列与 MCP 配置必需键都在 `src/shared/upstream-agents.ts` 登记成台账(`upstream/ledger.json` 是导出件),`upstream/check.ts` 拿真实数据做黑盒比对。改任一 capture 插件或连接器的写入格式,**必须同步台账**,否则 `upstream-contract.test.ts` 会红。

## 📁 文档

| 文档                                           | 内容                                   |
| -------------------------------------------- | ------------------------------------ |
| [**PRIVACY.md**](PRIVACY.md)                 | **隐私与安全披露**(数据流向、MCP 端点信任假设、文件夹同步风险) |
| [docs/architecture.md](docs/architecture.md) | 架构、数据模型、全部决策记录                       |
| [docs/plugins.md](docs/plugins.md)           | 插件 API 完整参考                          |
| [docs/DEVLOG.md](docs/DEVLOG.md)             | 开发日志(追加式)                            |
| [docs/releases/](docs/releases/)             | 各版本更新日志(v0.5.3 起)                    |
| [docs/RELEASE.md](docs/RELEASE.md)           | 发版流程                                 |
| [docs/MCP_LISTING.md](docs/MCP_LISTING.md)   | MCP 目录登记素材                           |
| [AGENTS.md](AGENTS.md)                       | agent 接手开发的入口                        |

## 📄 License

[MIT](LICENSE)
