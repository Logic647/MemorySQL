# MemorySQL 插件 API

> 插件系统是 MemorySQL 的骨架:**所有内置功能都是插件**,外部插件与内置插件走同一套加载协议。本文件是插件开发者参考;内部实现见 `src/main/core/plugin-host.ts` 与 `src/main/index.ts`。

## 插件解剖

### 内置插件(`src/plugins/<id>/`)

```
src/plugins/my-plugin/
├── manifest.json   # 元数据(文档用途;内置插件的权威 manifest 在代码里)
└── index.ts        # 默认导出 MemorySQLPlugin 对象
```

```ts
import type { MemorySQLPlugin } from '../../main/core/plugin-host'

const plugin: MemorySQLPlugin = {
  manifest: {
    id: 'my-plugin',            // 全局唯一 [a-z0-9_-],IPC 通道前缀
    name: 'My Plugin',
    version: '0.1.0',
    requires: ['core-schema']   // 依赖的插件 id,宿主按此拓扑排序启动
  },
  isAvailable(settings) {
    // 可选:无显式 `plugin.<id>.enabled` 时由它决定默认启停(捕获类插件在源不存在时默认关)
    return true
  },
  init(ctx) { /* 注册 IPC / 服务 / MCP 工具 / DB 迁移;此时依赖插件已 init */ },
  start()  { /* 可选:启动期行为(watcher、HTTP 服务器);无头 CLI 命令不调 start */ },
  stop()   { /* 可选:反向顺序关闭 */ }
}
export default plugin
```

### 外部插件(`<dataDir>/plugins/<id>/`)

将目录放入 `<dataDir>/plugins/<id>/`(可在「设置 → 打开插件目录」直达),重启应用即自动加载:

```
<dataDir>/plugins/my-plugin/
├── manifest.json   # { "id": "my-plugin", "name": "My Plugin", "version": "0.1.0", "main": "main.js" }
└── main.js         # 单文件 CommonJS,module.exports(或 exports.default)导出插件对象
```

宿主安全与容错边界:
- 目录与入口文件均经 `withinRoot` 校验,拒绝越界软链与路径穿越;
- `manifest.json` 的 `id` 必须匹配 `^[a-z0-9_-]+$` 且与代码内 `plugin.manifest.id` 一致;
- `requires` 依赖成环、单插件 `init`/`start`/`stop` 抛错均被宿主隔离记录到 `loadErrors`(设置页可见),**绝不拖垮主应用或其他插件**。

生命周期:`load → init(按依赖序) → start(同序,仅 GUI 常驻进程) → stop(逆序) → unload`。

## PluginContext 与可选钩子

`init(ctx)` 提供全部能力,**插件不允许绕过它触碰宿主**:

| 能力 / 字段 | 说明 |
|---|---|
| `ctx.id` / `ctx.log` | 插件 id / 带前缀日志(`info` / `warn` / `error`) |
| `ctx.env` | 数据目录布局:`{ dataDir, dbPath, vaultDir, settingsPath, dataDirIsCustom }` |
| `ctx.headless` | `boolean`(可选):当前进程是否为无头一次性 CLI 命令(`--scan` / `--sync` / `--digest` 等)。无头命令只跑 `initAll()`、不跑 `startAll()`,且故意绕过单实例锁与托盘 GUI 并存;**任何事件驱动或定时后台任务(如自动总结、自动记忆整理)必须判断 `if (ctx.headless) return`**,防止与 GUI 实例重复跑 LLM |
| `ctx.db.migrate(migrations)` | 按插件命名空间跑 schema 迁移 `{version, up}[]`(记录于 `schema_migrations`) |
| `ctx.db.sqlite` | better-sqlite3 句柄(主进程内同步;写操作建议 `db.transaction`) |
| `ctx.settings.get/set` | 持久化键值(`<dataDir>/settings.json`),键自动加 `<id>:` 前缀 |
| `ctx.events.on/emit` | 全局事件总线(单监听器异常隔离);内置事件:`sessions:changed`、`digest:completed` 等 |
| `ctx.ipc.handle(name, h)` | 注册渲染进程可调用的处理器,完整通道 = `<id>:<name>` |
| `ctx.ipc.call(channel, payload)` | 调用其它插件已注册的通道 |
| `ctx.mcp.registerTool(def)` | 注册 MCP 工具 `{name, description, inputSchema, handler}`,由 `mcp-server` 统一对外;**name 只允许 `[a-zA-Z0-9_-]`**,跨插件查重 |
| `ctx.mcp.list()` | 列出当前全部已注册工具 |
| `ctx.watcher.watch(targets, onChange, opts)` | chokidar 封装;`opts.match` 正则、`opts.debounceMs`;返回反注册函数 |
| `ctx.summarizer.registerProvider(p)` | 注册摘要 provider(先注册且 `available()` 为真者优先) |
| `ctx.summarizer.pickActive()` / `activeProviders?()` | 当前首选 provider / 全部可用 provider 列表(按注册序,供首选失败时逐级降级) |
| `ctx.services.provide/use` | 插件间服务定位:`provide<T>(name, svc)` / `use<T>(name)`(依赖未就绪会抛错,靠 `requires` 保证顺序) |
| `plugin.isAvailable?(settings)` | `MemorySQLPlugin` 可选方法:用户未显式设置 `plugin.<id>.enabled` 时决定默认启用态(探测抛错兜底为 `true`) |

## 内置插件清单(41 个)

| 插件 | 职责 | 提供能力 |
|---|---|---|
| `summarizer-llm` | 可选 LLM 引擎(智谱/SiliconFlow/DeepSeek/MiMo/OpenAI/Anthropic/Ollama/自定义兼容端点) | summarizer provider(注册在 rules 前)+ `llm-refine` 服务 |
| `summarizer-rules` | 本地规则摘要(永远可用,零外发兜底) | summarizer provider |
| `core-schema` | 核心表 + 摄取管道 + trigram FTS5 + 设备 ID | services: `ingest` / `search` / `memories` / `device-id`;MCP 工具 ×7 |
| `core-launcher` | 会话关联外部终端/目录唤起与概览辅助 | IPC `core-launcher:*` |
| `capture-<agent>`(×25) | 25 家 agent 会话只读导入 + 增量监听(`codex`、`zcode`、`hermes`、`claudecode`、`qwencode`、`kimicli`、`codebuddy`、`workbuddy`、`qoder`、`gemini`、`cursor`、`opencode`、`dsh`、`goose`、`droid`、`cline`、`pi`、`omp`、`omo`、`grok`、`minimax`、`deveco`、`mimocode`、`copilot`、`antigravity`) | `isAvailable` 按本机源探测默认启停;IPC `<id>:status / scanNow` |
| `capture-watcher` | 项目目录 `AGENTS.md` / `CLAUDE.md` / `MEMORY.md` 只读导入 | IPC `capture-watcher:*` |
| `import-chat` | 通用对话导出文件(ChatGPT/Claude 等 JSON/MD)手动导入 | IPC `import-chat:*` |
| `mcp-server` | MCP Streamable HTTP(`127.0.0.1:8642`,端口占用自动顺延 + 早启 agent 检测) | IPC `mcp-server:status / setPort / setEnabled / restart` |
| `privacy-export` | 出口脱敏 + 单会话导出 Markdown | service `redact`;IPC `exportSession` |
| `sync-archive` | `.msqlv` 整库归档导出 / 暂存导入 | IPC `export / import` |
| `memory-core` | 记忆治理 CRUD(全局/项目 scope、锁定、候选转正、续接链、冲突检测) | IPC `list / save / delete / setStatus / ...` |
| `memory-dispatch` | 记忆分发文件(`vault/dispatch/`) | IPC `generate` |
| `sync-folder` | 文件夹增量同步(同步包 v3,自然键 + LWW) | IPC `status / configure / syncNow` |
| `project-devlog` | 按项目生成开发日志(`vault/devlog/`) | IPC `generate / list` |
| `project-digest` | 项目滚动总结(`project_digests` + `vault/digest/`,默认关闭) | MCP 工具 `memory_get_project_digest`;IPC `project-digest:*` |
| `memory-curator` | 总结完成后自动提炼/更新项目与全局记忆(锁定项保护) | 监听 `digest:completed`;IPC `memory-curator:*` |
| `semantic-search` | sqlite-vec + 本地 ONNX(`bge-small-zh`)语义检索补足 | 按需加载 `native-runtime`;IPC `semantic-search:*` |

## 关键约定

1. **一切业务逻辑皆插件** —— 宿主(`src/main/`)只保留基础设施(`env`/`settings`/`event-bus`/`db`/`plugin-host`/`mcp-protocol`/`redact`/`native-runtime`/`agent-connect`/`rules-writer`)
2. **本地明文,出口脱敏** —— 任何对外导出与发往 LLM 的素材必须经过脱敏模块
3. **原始文件只读** —— 适配器永不修改外部 agent 数据目录(只读 SQLite 在缺 `-shm` 且存在 `-wal` 时自动走临时快照,绝不往外部目录写 `-shm`);生成文件只进 `vault/`
4. **同步三件套** —— 业务表必须带 `updated_at / device_id / deleted`(tombstone)
5. **无头隔离** —— 事件驱动的后台任务在 `init` 中挂载时必须检查 `ctx.headless`
6. **渲染进程访问** —— preload 暴露 `window.memorysql.invoke(channel, payload)`,通道必须是已注册的 `<pluginId>:<name>`

## 最小示例:写一个外部插件

```js
// <dataDir>/plugins/hello/main.js
module.exports = {
  manifest: { id: 'hello', name: 'Hello', version: '0.1.0', requires: ['core-schema'] },
  init(ctx) {
    ctx.ipc.handle('greet', (p) => `你好, ${String(p?.name ?? '世界')}`)
    ctx.mcp.registerTool({
      name: 'hello_greet',
      description: '打招呼',
      inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
      handler: (args) => `你好, ${String(args.name ?? '世界')}`
    })
  }
}
```

渲染进程:`await window.memorysql.invoke('hello:greet', { name: 'MemorySQL' })`;
agent 侧:`tools/call hello_greet`。内置插件另需加入 `src/main/index.ts` 的 `BUILTIN_PLUGINS` 与 `src/shared/builtin-plugins.ts`。
