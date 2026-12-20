# MCP 目录登记素材

> 用于 PulseMCP、mcp.so 等目录的登记提交。**数据与 `src/plugins/core-schema/mcp-tools.ts` 及 `src/plugins/project-digest/index.ts` 逐一核对**(2026-12-20 更新:9 个 MCP 工具、25 家 agent 自动捕获、三平台安装包),发新版本后重新核对工具数与 schema。目录提交状态与各目录即贴表单见文末。

## 基本信息

- **名称**:MemorySQL
- **一句话**:面向个人开发者的本地优先知识库——25 家 agent 会话自动捕获 + 记忆画像 + 项目滚动总结 + 「连接即续接」,除 LLM API 外零服务器依赖
- **官网**:https://memorysql.top · **仓库**:https://github.com/Logic647/MemorySQL
- **License**:MIT
- **Transport**:Streamable HTTP(stateless),默认 `http://127.0.0.1:8642/mcp`,仅监听 127.0.0.1;stdio agent 用随包分发的 `scripts/mcp-bridge.mjs` 桥接
- **平台**:Windows(`exe` 安装包 / winget / scoop / 免安装版)、macOS(`arm64` + `x64` dmg 与 updater zip)、Linux(`AppImage` / `deb` / `tar.gz`)

## 工具清单(9 个)

| 工具 | 说明 |
|---|---|
| `memory_get_context(project?, agent?, task?, include_last_session?)` | 三层续接包:L0 工作台交接卡(或最近会话快照)+ L1 常驻核心记忆 + L2 `task` RRF 混合召回 + 项目滚动总结 + 最近会话 |
| `memory_get_project_brief(project?, agent?)` | 项目交接简报:L0 交接卡置顶、核心记忆、滚动总结引用、最近会话与上一棒 tail |
| `memory_get_project_digest(project?)` | 项目滚动总结:项目总览 + 最近进展(详细)+ 待办 + 决策 + 覆盖范围(需在设置中开启或手动触发) |
| `memory_list_sessions(project?, agent?, since?, include_subagents?, limit?, offset?)` | 会话枚举(带 id,默认折叠子代理会话并提示数量) |
| `memory_get_session(id, tail?, before_seq?, full?)` | 完整消息时间线回读(支持子代理会话、向前翻页、full 模式与触达文件列表) |
| `memory_search(query, kind?, agent?, project?, since?, limit?)` | FTS5 trigram + 本地语义双路 RRF 混合检索会话/消息/记忆 + `session_artifacts` 文件路径索引 |
| `memory_write(kind, content, scope?, project?, tier?, topic_key?, supersedes_id?, agent?, tags?)` | 写入分层长期记忆(含 `pitfall` 踩坑规程、`core/recall`、`topic_key` 自动取代链、默认锁定) |
| `memory_manage(action, id, content?, kind?, tier?, topic_key?, reason?)` | 维护已有记忆:`update`(演进取代旧版本)/`archive`/`restore`/`pin`/`unpin`(保护手写锁定记忆) |
| `memory_log_progress(project, done, next?, issues?, files?, agent?)` | 结构化收工交接 → 写入 L0 `project_handoffs` 工作台交接卡(7 天内续接置顶可见) |

## 一键连接(向导内置)

连接向导支持 **22 家** agent 一键写入 MCP 配置(Codex CLI / ZCode / Claude Code / Gemini CLI / Antigravity / Cursor / OpenCode / Hermes / Qwen Code / Kimi CLI / CodeBuddy / WorkBuddy / Qoder / DeepSeek Harness / Goose / Copilot CLI / Cline / Pi / omp / OmO / DevEco Code / MiMo Code,写入前自动备份并回读校验),并支持为全部 **25 家**已适配 agent 写入/移除使用规则;HTTP 直连片段:

```json
{ "mcpServers": { "memorysql": { "url": "http://127.0.0.1:8642/mcp" } } }
```

## 隐私要点(目录页建议高亮)

会话与记忆 100% 存本机 SQLite(`memory.db`),项目日志/记忆分发/总结文件作为生成件写入 `vault/` Markdown 目录;任何导出/分享与发往 LLM 的素材强制过脱敏模块;语义检索用本地 ONNX 模型(`bge-small-zh`),推理全程离线。

---

## 目录提交状态与表单

### ① mcp.so —— ✅ 初版已提交(2026-09-13),最新登记模板如下

初版已于 2026-09-13 在 [chatmcp/mcpso Issue #1](https://github.com/chatmcp/mcpso/issues/1) 提交([评论链接](https://github.com/chatmcp/mcpso/issues/1#issuecomment-5653232123))。后续更新/新目录提交统一复制以下最新文案:

```markdown
**Name**: MemorySQL
**Website**: https://memorysql.top
**GitHub Repo**: https://github.com/Logic647/MemorySQL
**One-liner**: Local-first knowledge base for personal developers — auto-captures sessions
from 25 AI coding agents, maintains three-tier cognitive memories & working handoffs, and exposes
9 MCP tools so any agent can "connect and continue" with full context.
**Description**: MemorySQL is a local-first desktop app (Windows, macOS arm64/x64, Linux)
for personal developers. It auto-captures sessions from 25 AI coding agents (Codex, ZCode,
Claude Code, Gemini, Antigravity, Cursor, OpenCode, Hermes, Qwen Code, Kimi CLI, CodeBuddy,
WorkBuddy, Qoder, DeepSeek Harness, Copilot CLI, Goose, Droid, Cline, Pi, omp, OmO, Grok
Build, MiniMax Code, MiMo Code, DevEco Code), maintains persona + global/project memories +
rolling project digests, and runs a local MCP server (`http://127.0.0.1:8642/mcp`, Streamable
HTTP; stdio agents via bundled `mcp-bridge.mjs`).
9 MCP tools: `memory_get_context` (L0 handoff + L1 core + L2 task-aware RRF recall),
`memory_get_project_brief`, `memory_get_project_digest`, `memory_list_sessions`,
`memory_get_session`, `memory_search` (FTS5 trigram + offline sqlite-vec RRF hybrid search +
`session_artifacts`), `memory_write` (tiered + `pitfall` + `topic_key` supersession),
`memory_manage`, `memory_log_progress`.
Sessions and memories live on-device in SQLite (`memory.db`), generated devlogs/dispatches/digests
are written to `vault/` Markdown, and export/LLM paths pass through mandatory redaction. MIT.
**Transport**: Streamable HTTP (stateless), localhost-only (+ stdio bridge)
**License**: MIT
```

### ② PulseMCP —— ⏸ 暂缓,盯重开

官网公告:新收录与变更**暂停受理**(正在重构收录流程,见 pulsemcp.com 首页横幅)。重开后按其提交表单填写,字段直接取下方「通用字段」。

### ③ Smithery —— ⚠️ 形态不匹配,暂缓

Smithery 的发布模型面向**可通过 CLI 安装/托管的可分发 server**(npm 包 + `smithery.yaml`)。MemorySQL 是本地桌面应用,端点只监听 `127.0.0.1`,由应用进程随启随停——用 `scripts/mcp-bridge.mjs` stdio 桥硬套 Smithery 的安装流程体验会很差(装完 server 却没有主应用)。**结论:等有官方决定(如拆出可独立分发的 server 包)再评估,现阶段不提交。**

### 通用字段(任何目录都用到,直接复制)

- **名称**:MemorySQL
- **分类**:Developer Tools / Knowledge Base / Memory
- **标签**:mcp, local-first, knowledge-base, memory, agent, sqlite, windows, macos, linux
- **Transport**:Streamable HTTP(stateless),`http://127.0.0.1:8642/mcp`,仅监听 127.0.0.1;stdio agent 走 `scripts/mcp-bridge.mjs` 桥接
- **平台**:Windows / macOS(Apple Silicon + Intel)/ Linux 安装包与免安装版
- **License**:MIT
- **长描述**:见上方表单 Description 段
- **一键连接片段**:

```json
{ "mcpServers": { "memorysql": { "url": "http://127.0.0.1:8642/mcp" } } }
```
