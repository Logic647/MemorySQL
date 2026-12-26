# MemorySQL for magpie

把「跨 agent 会话档案 + 项目交接」装进 [magpie](https://github.com/yetone/magpie)。

插件自带本地 SQLite 知识库：记录会话、整理记忆、按安静期生成项目总结，并在需要时把上下文注入给指定的 agent。**不需要另装 MemorySQL 桌面应用**；如果你已经在用 MemorySQL，也可以把后端切到 `app`，复用它的完整会话捕获与项目总结。

- **11 个工具**（对齐 MemorySQL 0.8.0 三层认知记忆架构）：`memorysql_get_context`（支持 `task` 动态召回）、`search`（支持多词/2 字中文/触达文件）、`list_sessions`、`get_session`（支持 `before_seq` 向前翻页）、`list_projects`、`get_project_brief`、`get_project_digest`、`write`（含 `pitfall`、`tier`、`topic_key`、`supersedes_id`）、`manage`（更新取代/归档/恢复/置顶核心/移回经验）、`log_progress`（写 L0 工作台交接卡）、`stats`
- **三层认知记忆（L0 / L1 / L2）**：
  - **L0 工作台交接卡**：`log_progress` 写入 7 天有效交接卡（已完成/下一步/阻塞/涉及文件），在新会话续接与项目简报首屏置顶；无交接卡或过期时自动回退最近会话工作台快照；
  - **L1 常驻核心（`core`）与 L2 按需经验（`recall`）**：画像/偏好/核心决策/手写锁定进入常驻核心不衰减；踩坑教训（`pitfall`）与细粒度事实进入按需经验，支持 `topic_key` 主题取代链与 `task` 精准召回；
  - **确定性触达文件索引（`session_artifacts`）**：导入含 `tool` 消息的会话时零 LLM 提取读/改/写文件路径，支持按文件名搜会话；
  - **Google Antigravity 映射**：支持 `antigravity` / `agy` agent 归因与过滤；
- **网关自动续接（默认关）**：会话第一次经过 magpie 时，把「续接包」注入第一条用户消息；同一会话后续请求复用同一份，prompt cache 不受影响。在记忆页打开「记忆注入」后生效
- **按 agent 注入**：可以注入到全部 agent，也可以只选某几个（默认全部）；列表复用 magpie 已识别的 agent（含还没会话的）
- **会话回写（默认开）**：内置存储默认把本机每个经 magpie 网关的 agent 对话（user/assistant 文本）写进本地会话档案；app 后端默认关，避免和 MemorySQL 自己的文件捕获双写。数据只在本机，不需要时可在插件选项 `capture: false` 关掉
- **从 MemorySQL 应用导入（默认关，可选）**：桌面应用全量扫描各 agent，插件只看得到经 magpie 网关的对话；在记忆页的「从 MemorySQL 应用导入」折叠区打开开关后，可浏览应用库里的会话，勾选导入到插件库。按 `(agent_type, external_id)` 合并，重复导入不追加；应用更全时补尾部，内容分叉时保留插件原文
- **与应用双向同步记忆（默认关，可选）**：在记忆页的「与应用双向同步记忆」折叠区打开开关后，插件与正在运行的 MemorySQL 应用按 `memory_uid`/`handoff_uid` 双向合并记忆与工作台交接卡（`updated_at` 后写胜出、删除用墓碑传播）；应用不在运行时自动等待重试。走应用本地 MCP 端点 `POST /memory-sync`，两套库各自只写自己的 SQLite
- **给 agent 的使用指引**：记忆页的「给 agent 的使用指引」折叠区有一段可直接复制的系统提示词，只讲「需要查阅记忆时主动调用」（`get_context` 传 `task` / `search` 按内容或文件名 / `get_project_brief` / `get_project_digest` / `list_sessions` / `get_session` 传 `before_seq`），让 agent 自己知道何时翻历史
- **记忆页**：L0 工作台交接卡管理区、五分段视图（全部有效 / 常驻核心 / 按需经验 / 待确认 / 已归档）、搜索（内容/主题键/标签/原因）/作用域筛选、逐条编辑（含 `pitfall` 踩坑与主题键）/升为核心/移回经验/确认/归档/删除；多行记忆折叠显示首行、展开按原样换行，并显示被召回次数与取代链
- **记忆活动**：近 7 / 30 天的新增、召回率、更新率、清理率和注入会话数，带每日趋势；页面自己的搜索不计入召回率
- **LLM 项目总结**：会话安静达到「安静期」（默认 30 分钟）后，用 magpie 里已配置的模型自动生成/更新项目滚动总结；也可以点「立即生成」
- **整理记忆**：按设定的间隔（默认每 24 小时）用同一个模型合并重复、归档过时（手写/置顶不动），状态行显示上次整理时间；**可撤销上次整理**（你之后改过/置顶的条目保持不动）
- **magpie 窗口里的页面**：状态、记忆、记忆活动、项目、续接包、项目总结、会话（显示会话 id、可改名、可删除）、跨 agent 搜索
- **agent 行菜单**：「在 MemorySQL 里看会话」

> 定位：MemorySQL 记「谁在哪个项目做到哪一步」——会话档案、项目交接、项目总结与收工汇报。

---

## 安装

需要：

- magpie **0.1.1531+**（网关钩子与页面服务）
- Bun（magpie 第一次装插件时会自动下载）

```sh
# npm（发布后）
magpie plugin add @magpie-community/tools-memorysql

# 本地开发：文件夹就地加载（在本目录）
magpie plugin add .
```

然后：

```sh
magpie plugin          # 应看到 MemorySQL 的工具与页面
magpie plugin dump     # 看钩子/选项
```

在 magpie 窗口的 **插件 → 已安装** 里可以改选项；页面在侧栏的插件分组里。

> **工具名前缀**：从 npm 安装时短名是 `memorysql`（`memorysql_search`）。从本地文件夹安装时 magpie 用**文件夹名**做短名，例如文件夹叫 `magpie-plugin` 就是 `magpie-plugin_search`。只影响名字，不影响功能。

---

## 数据存在哪

默认：

| 平台 | 路径 |
|---|---|
| Windows / macOS / Linux | `~/.config/magpie/memorysql/memory.db`（尊重 `XDG_CONFIG_HOME`） |

- 插件第一次用到时自动建库（SQLite + FTS5 trigram）。
- 目录里只有 `memory.db`（及 WAL 文件）；备份整个 `memorysql/` 目录即可。
- 选项 `dataDir` 可以改到别处；`dataDir: ":memory:"` 只用于测试。
- 开启「从 MemorySQL 应用导入」后，会读取应用自己的 `memory.db`，把勾选的会话写进插件库；
  应用库本身不会被修改；不开就完全不碰应用数据。
- 会话内容与记忆都是本机数据，插件不上传任何东西。

---

## 工作方式

### 1. 自动续接

`hooks.mjs` 的 `onRequest`：

1. 只对本机请求（`origin` 为 `local` / `magpie-key`）生效；远程默认关。
2. **记忆注入默认关**：记忆页的「记忆注入」开关打开后才注入；可以只注入指定的 agent（空列表 = 全部）。
3. 按 `ctx.session`（没有就用 `cwd + 第一条用户消息` 的哈希）缓存续接包。
4. 调 `memory_get_context({ cwd, agent })`，裁剪到 `maxBytes`，包在
   `<memorysql-context>…</memorysql-context>` 里，追加到**第一条用户消息**。
5. 同一 session 后续请求复用缓存块；首条用户消息在客户端历史里始终存在，前缀稳定。
6. 任何失败/超时/空结果都 **fail open**：请求原样放行；全新库没有内容时直接跳过。
7. 续接包里声明：项目自带的 `AGENTS.md` / `CLAUDE.md` 等指令文件和文档优先；冲突时以项目文件为准，并指出哪条记忆过时。
8. 只有「第一次为某个会话取到并注入」才计入记忆活动里的「注入会话」，复用缓存块不重复计。

跳过：`skipAgents` 里的 agent、子代理请求（`skipSubagents`，默认 true）、magpie 内部请求（`memory` / `title` / `classifier` 等）。

### 2. 会话回写

`onResponse` 把「请求里的 user/assistant 文本 + 本轮回复」写进会话档案：

- 按 `(agent, externalId)` 去重；`externalId` 优先用 agent 的原生 session id。
- 消息级 diff：后续轮次只追加新尾部。
- 客户端压缩/裁剪历史时只追加新尾部，**绝不删已存消息**；压缩摘要不覆盖原文（`replace: true` 才显式整场重写）。
- 捕获的是客户端自己的历史，**不含**注入的续接包。
- 工具调用不写入，保持档案精简。

**默认值**：`backend: "embedded"` 时 **开**（这是会话档案的唯一来源）；`backend: "app"` 时 **关**（MemorySQL 自己会捕获文件）。

**删除会话**（项目页 → 会话 → 删除）：打 tombstone（`deleted=1`），之后不再出现在列表、搜索、续接包和蒸馏候选里。
同一 `(agent, externalId)` 的后续回写默认返回 `skipped-deleted`，不会把用户删掉的会话复活；
确实要恢复时传 `revive: true`（消息变少还要 `replace: true`）。

### 2.5 从 MemorySQL 应用导入（可选）

桌面应用会全量扫描各 agent 自己的存储；经 magpie 网关的对话只是其中一部分。已经有应用时，可以把应用里更全的历史导入插件库：

1. 记忆页 → 展开「从 MemorySQL 应用导入」，打开开关。
2. 默认列出应用库里**全部项目**最近的会话（最多 50 场）；勾选后点「导入所选」。
3. 应用数据目录默认自动探测（Windows `%APPDATA%\memorysql\data`、macOS `~/Library/Application Support/memorysql/data`、Linux `~/.config/memorysql/data`）；装到别处时在输入框填目录或 `memory.db` 的完整路径。

口径：

- **单向**：只读应用库，不写它；导入只落到插件库。**导入关闭时连打开都不会打开应用库**；应用没开时先复制一份快照到插件缓存再读，不在应用目录里创建 `-wal/-shm`。
- **幂等**：按 `(agent_type, external_id)` 合并；应用内容比插件多时只追加尾部；应用内容被改写/分叉时保留插件已有原文（不删历史），列表里标 `已导入 · 可补全`。
- **失败隔离**：一场会话读取/写入失败只影响它自己，结果里逐条返回错误。
- 应用正开着也能读（WAL + `busy_timeout` 5s）；应用库不存在时状态行会显示探测到的默认路径。
- 导入后会话立刻出现在插件页、搜索和续接包里。

### 2.6 与应用双向同步记忆（可选，默认关）

想让内置库与 MemorySQL 桌面应用长期保持同一份记忆（而不是二选一），在记忆页展开「与应用双向同步记忆」打开开关即可：

1. 需要 MemorySQL 应用正在运行，并在设置里开启「MCP 服务」（默认开启；插件会自动探测 `127.0.0.1:8642` 及顺延端口，也可用插件选项 `port` / `endpoint` 指定）。
2. 打开开关会立刻同步一次；之后插件本地写入/编辑/归档/整理记忆或交接卡约 1.5 秒后自动推一次，后台每 60 秒拉一次应用侧变化。也可以随时点「立即同步」。
3. 状态行显示上次同步时间与计数（推送插件变更、从应用读取、应用内合并），应用未运行时提示并在下次重试。

同步口径：

- **双向**：应用里新增/整理/归档/恢复/删除的记忆与工作台交接卡会合并进插件库；插件里通过工具、页面、整理/撤销产生的记忆与交接卡也会写回应用。
- **只写各自的库**：插件不直接打开应用库写文件；交换走应用本地 MCP HTTP 端点 `POST /memory-sync`（应用侧并入后再把应用自上次游标以来的变化回给插件）。
- **冲突**：按 `memory_uid` / `handoff_uid` 对齐，`updated_at` 毫秒时间戳后写胜出，同毫秒按设备 ID 字典序破平；`deleted=1` 墓碑传播删除，本地已删的行不被较旧活跃行复活；内容相同（同范围/项目）的旧行认领远端 uid，避免初次同步重复。
- **字段**：kind、content、scope、项目（按规范化路径在目标库解析/建档）、tier（core/recall）、topic_key、locked、tags、confidence、状态（active / archived）、agent 类型、来源；应用 `retired` 与插件 `archived`/`superseded` 对外统一按 archived 同步。`superseded_by` 数字引用是本地关系，不跨库。
- **首次升级**：插件库 schema 自动升到 v6（记忆加 `memory_uid`/`device_id`，交接卡加 `handoff_uid`/`device_id`，存量行自动回填，插入触发器自动补新 uid）。
- `backend: "app"` 时页面与工具直接读应用数据，不需要本同步（开关仅在内置存储后端可用）。

### 3. 记忆页、项目总结、整理

**记忆页**：

- **L0 工作台交接卡**：折叠区查看/新增/删除 7 天内工作台交接卡（已完成/下一步/阻塞/涉及文件）
- 五分段视图（全部有效 / 常驻核心 / 按需经验 / 待确认 / 已归档）、搜索（内容/主题键/标签/原因）、作用域筛选、逐条展开编辑（支持 `pitfall` 踩坑分类、`core`/`recall` 分层与 `topic_key` 主题键）
- 每条可以一键升为核心 / 移回经验 / 确认 / 归档 / 恢复 / 删除；模型整理出来的可以置顶（锁定，之后整理不再动它）
- 手动添加的记忆标为「手写」，整理和 `memorysql_manage` 都不会误改
- 多行记忆折叠时显示第一行 + `…`，展开后按原样换行；行内显示 `#id`、主题键、取代关系、被 agent 召回的次数和最近时间
- 折叠区里另有「从 MemorySQL 应用导入」（见 2.5）、「与应用双向同步记忆」（见 2.6）与「给 agent 的使用指引」（一段可复制的系统提示词）

**记忆活动**（记忆页第二块）：

- 近 7 / 30 天的五个指标：新增记忆（条/天）、召回率、更新率、清理率、注入会话数；每个指标带每日趋势，点开看每日柱子
- **召回率**只算 agent 的 `memory_search`（至少找到一条的占比），页面自己的搜索和翻看不计，避免把指标冲淡
- **注入会话**只算「第一次把续接包注入某个会话」；同一会话后续请求复用缓存块不重复计
- 统计只存计数、不存记忆内容，留在本机；升级前只有「新增」按记忆自身的日期回填，其余指标从开始统计那天起算

**项目总结**（页面第一行）：

- 会话安静达到「安静期」（默认 30 分钟，可改）后，自动为有新会话的项目生成/更新滚动总结（总览 / 最近进展 / 待办），一次最多 3 个项目
- 点「立即生成」立刻跑一轮；开关关闭时只手动
- 模型复用 magpie 里配置好的：页面选择 > 插件 `model` > magpie 记忆蒸馏上次的 `lastModel`（`~/.config/magpie/distill.json`）> `/v1/models` 第一个；请求走本机网关 `POST /v1/chat/completions`（loopback 免 key）
- 状态行显示上次生成时间和更新了几个项目；项目页仍可对单个项目点「用模型生成总结」

**整理记忆**：按「间隔」（默认每 24 小时，可改，从上一次整理算起）或点「立即整理」，用同一个模型合并说同一件事的记忆、归档过时记忆；手写/置顶（`locked`）不动。状态行始终显示**上一次整理时间**（关闭时也显示），例如「关闭 · 上次整理 3 小时前 · 合并 1 条 / 归档 2 条」。

整理完可以点「撤销上次整理」：合并出来的新记忆删掉、被合并/归档的恢复原状态（候选仍回候选）。只撤销整理之后没人动过的条目——你改过、置顶、删掉或又归档过的会保留，并在状态行说明保留了几项。撤销记录存在库里的 `tidy_changes`（和每次合并/归档同一事务），后面的作用域失败或宿主重启都还能撤；`distill.json` 只放展示状态，读坏时先备份成 `.bad-<时间>` 再用默认值，不会悄悄覆盖。

整理/项目总结的 JSON 输出必须完整：输出达到 token 上限（`finish_reason=length`）、没有可解析的 JSON 或结构不符合约定时会明确报错，**不推进成功时间**（下一轮再试）；只有合法的 `{}` 才算无需修改。推理模型默认自动用最低可用推理档位（`reasoning_effort=low`，若服务商不支持该参数会自动降级重试一次），自动剥离 `<think>`/`<thinking>` 思考块，JSON 任务输出预算默认 4096 token（`jsonMaxTokens`，`reasoningEffort` 可覆盖）。

多个宿主（桌面端 + 多个 `magpie web`）共用同一个 `dataDir` 时：调度定时任务用 SQLite 租约选一个宿主执行，租约正常关闭即释放、过期可接管；任务租约阻止两个宿主同时整理；`distill.json` 合并写回（没改过的字段以磁盘为准），旧宿主的后台任务不会用旧模型覆盖页面刚改的设置。

### 4. 工具

工具只在「插件工具」这个内置插件开着时提供（有工具插件时它自动开）。它们也会自动成为 Library 里的一个 MCP 服务器，可按 agent 开关，或走 MCP 路由（名字变成 `memorysql__search` 这种）。

| 工具 | 用途 |
|---|---|
| `get_context` | 分层续接包：L0 工作台交接 + L1 核心记忆 + L2 按 `task` 动态召回的经验与文件 + 总结 + 最近会话 |
| `get_project_brief` | 项目交接简报：L0 工作台交接 + 核心记忆 + 项目总结 + 最近会话 + 上一棒 tail |
| `get_project_digest` | 项目总结（LLM 滚动总结优先；没有则基于交接卡与会话规则汇编） |
| `list_projects` | 项目清单（会话数/最近活跃） |
| `list_sessions` | 按项目/agent/时间列会话 |
| `get_session` | 按 id 深读会话（支持 `tail` / `before_seq` 翻页 / `full`，附触达文件索引） |
| `search` | 跨 agent 全文检索（会话/消息/记忆/触达文件；支持多词、2 字中文与主题键） |
| `write` | 写长期记忆：5 类（含 `pitfall`）、`core`/`recall` 分层、`topic_key` 与 `supersedes_id` 取代链（`readOnly: true` 时隐藏） |
| `manage` | 维护已有记忆：`update` / `archive` / `restore` / `pin` / `unpin`，保护手写锁定规则（`readOnly: true` 时隐藏） |
| `log_progress` | 写 L0 工作台交接卡（已完成/下一步/阻塞/涉及文件，`readOnly: true` 时隐藏） |
| `stats` | 知识库规模（含核心/经验记忆、交接卡与触达文件计数） |

`get_context` / `get_project_brief` / `list_sessions` / `search` / `write` / `log_progress` 都支持 `cwd`（绝对路径）：按最长路径前缀匹配项目，agent 在子目录里启动也能回到项目根。

### 5. 页面

`page/index.html` 是「带路页」：magpie 的插件页面在 sandbox 里（`connect-src 'none'`），
所以它只负责接住 agent 行菜单的 action，然后把框架导航到插件自己的本地服务
（`127.0.0.1:<pagePort>`，默认 3517）。真正的 UI 由 `service.mjs` 提供：

- 记忆：状态分段、搜索、作用域、添加/编辑/确认/归档/删除/置顶、多行展开
- 记忆活动：7 / 30 天的新增、召回率、更新率、清理率、注入趋势
- 项目总结（安静期）/ 整理记忆（间隔，可撤销） / 记忆注入 / 手动添加
- **记忆注入**：默认关；打开后选「全部 agent」或逐个勾选要注入的 agent。列表来自 magpie 已识别的 agent（Agents 页状态，含还没会话的），Bun/Node 等宿主运行时不在列表里
- 整理状态行显示上一次整理时间（关闭时也显示），按设定的间隔执行；撤销后显示恢复/保留了几条
- 注入的续接包会声明：项目自带的 AGENTS.md / CLAUDE.md 等指令文件和文档优先，冲突时以项目文件为准
- 图标沿用 MemorySQL 应用图标（`page/icon.png`；`magpie.icon` 里是可离线用的 data URI）
- 项目列表 → 续接包 / 项目总结（可点「用模型生成总结」）/ 会话
- 会话列表显示 `#id`，可点开看最近 200 条；「改名」只改插件库标题（搜索立即可用），两步确认删除（tombstone：不再出现在列表/搜索/续接包；同一会话后续回写默认不复活）
- 跨 agent 搜索：会话标题、消息、记忆一起搜；结果带命中片段高亮与「看会话」，同一会话最多先展示 3 条消息（可「显示全部」），范围可选项目
- 所有按钮/下拉都有悬停说明（`title`），页面顶部有用法提示
- `?agent=` 过滤（从 agent 行菜单进来时）

记忆页可编辑，项目页可删会话，搜索只读。服务只绑 `127.0.0.1`，校验 Host / Origin，拒绝非本服务的来源。
magpie 的插件页面是 sandbox iframe，`Origin` 是 `null`：API 响应显式回
`Access-Control-Allow-Origin: null`（并处理 `OPTIONS` 预检），否则浏览器会把
同 URL 的 `fetch` 当跨源拦掉。每次宿主启动生成一个随机 token，注入页面 HTML 的
`<meta name="memorysql-token">`；API 必须带 `x-memorysql-token`。静态 HTML 刻意不带
CORS，别的站点就算嵌一个 sandbox 也读不到 token，不能直连 loopback 读记忆。
`magpie web` 下优先使用桥接给的 `magpie.service` 地址；没有时回落到 `127.0.0.1:<pagePort>`。

---

## 选项

| 选项 | 默认 | 说明 |
|---|---|---|
| `backend` | `embedded` | `embedded` = 插件内置 SQLite（不需要装 MemorySQL）；`app` = 代理本机正在运行的 MemorySQL 应用 |
| `dataDir` | `""` | 内置库目录；空 = `~/.config/magpie/memorysql` |
| `model` | `""` | 项目总结/整理记忆用的模型；空 = 页面选择 > magpie `distill.json` 的 `lastModel` > `/v1/models` 第一个 |
| `gateway` | `""` | magpie 网关地址；空 = 读 `~/.config/magpie/gateway.json`，再回落到 `127.0.0.1:3425` |
| `readOnly` | `false` | 隐藏 `write` / `manage` / `log_progress`（不影响回写） |
| `recall` | `false` | 网关自动续接的兜底默认值；内置存储以记忆页「记忆注入」开关为准，app 后端用这个选项 |
| `capture` | 随后端 | embedded 默认开，app 默认关；显式 `true/false` 覆盖 |
| `maxBytes` | `6000` | 注入块上限（字符） |
| `gatewayTimeoutMs` | `1500` | magpie 给钩子的预算；内部查询留 250ms 余量 |
| `skipAgents` | `[]` | 不注入/不回写的 agent（magpie 显示名，大小写/空格/标点不敏感） |
| `skipSubagents` | `true` | 跳过子代理请求 |
| `recallRemote` | `false` | 远程/网关密钥请求也注入 |
| `captureRemote` | `false` | 远程/网关密钥请求也回写 |
| `pagePort` | `3517` | 页面服务端口 |
| `reasoningEffort` | `""` | 整理/蒸馏/总结的推理档位（`reasoning_effort`）；空 = 推理模型自动用最低可用档位（通常 `low`），也可填 `low`/`medium`/`high`/`none` |
| `jsonMaxTokens` | `4096` | 整理/蒸馏/项目总结这类 JSON 任务的输出 token 上限（512–32768）；输出被截断（`finish_reason=length`）会报错且不推进成功时间 |
| `port` / `endpoint` | `8642` / `""` | 定位本机 MemorySQL 应用：`backend: "app"` 代理它；内置存储的「与应用双向同步记忆」也用它（默认自动发现） |

### 什么时候用 `backend: "app"`

如果你已经装了 MemorySQL 桌面应用，并且想要：

- 它已有的 **25 家 agent 文件捕获**（含 Google Antigravity、Claude Code、Codex、ZCode 等完整历史与工具调用）
- 记忆 curator / 语义检索 / 同步 / 夜间整理
- 已经在 MemorySQL 应用里积累的会话与记忆

把 `backend` 改成 `app`，并让 MemorySQL 在托盘运行即可。注意两套数据默认是分开的：
内置库 `~/.config/magpie/memorysql/memory.db` 与 MemorySQL 的 `memory.db` 不会自动合并；
切换后页面/工具看到的是 app 的数据，app 模式下记忆页只读（管理在 MemorySQL 应用里）。
如果想两套数据保持一致，用内置存储并在记忆页开启「与应用双向同步记忆」（见 2.6）。

---

## 隐私

- 内置库只在本机；插件不向任何外部服务上传记忆/会话。
- **会话回写默认开启**：本机每个经 magpie 网关的 agent 对话（user/assistant 文本）都会写进 `memory.db`，这是插件的会话档案来源；不想归档就在插件选项里设 `capture: false`（app 后端默认关）。归档内容只在本机。
- **自动续接会把本地记忆/会话摘要随请求发给模型厂商**（和 magpie 自己的 Memory 注入 instructions 一样），但**默认关闭**，要在记忆页打开「记忆注入」并选择 agent 后才会发生。magpie 的 masking 在请求出口处执行，注入内容也会被一起脱敏。
- **项目总结/整理记忆会把会话或记忆文本发给 magpie 网关背后的模型厂商**（默认用 magpie 记忆蒸馏的模型）；不想发就关掉这两个开关。
- 不想让某个 agent 看到记忆：把它加进 `skipAgents`；不想让远程请求看到：保持 `recallRemote` / `captureRemote` 为 false。
- 记忆活动只存每日计数（新增/更新/清理/搜索/注入），不存记忆正文；只在本机库里。
- 开启「与应用双向同步记忆」时，插件只与本机 `127.0.0.1` 上运行的 MemorySQL 应用交换记忆/交接卡，不经过任何外部服务；两套 SQLite 各自由自己的进程写入。
- 记忆页可编辑；服务只绑 loopback，API 还要每次启动的随机 token（HTML 里注入，别的站点读不到）。

---

## 开发

```sh
node --test        # 95 项单测（Windows 跳过 1 项 POSIX 文件权限）：三层记忆与 memorysql_manage、
                   # L0 工作台交接卡、确定性 session_artifacts、多词/短词与 topic_key 检索、
                   # before_seq 分页、schema v4→v5→v6 无损迁移与自愈、 thinking 剥除与 reasoning_effort 降级、
                   # 多宿主调度/任务租约、应用库 v10+ 只读导入、与应用双向记忆同步（LWW/墓碑/uid 认领/FTS）、
                   # 11 工具契约、记忆活动统计、整理撤销、项目总结、协议注入、钩子召回/捕获、
                   # 页面服务与 token/CORS、页面服务端口占用后台重试与 stop 取消
bun test           # 同一套测试也能跑在 magpie 的 Bun 宿主里（CI 用）
magpie plugin add .   # 加载到本机 magpie
magpie plugin         # 看工具/钩子/页面是否都在
```

内嵌存储用 `node:sqlite`（Node 24+）跑单测，magpie 宿主里用 `bun:sqlite`，两边 schema/查询一致。
LLM 单测注入 mock 模型；真实模型 E2E 用 magpie 网关上的 `workbuddy/glm-5.3-flash` 验证过（4 条候选 + 项目总结）。

### 发布

1. 包在 [magpie-community/plugins](https://github.com/magpie-community/plugins) 的 `packages/memorysql`；版本推到 `main` 后由仓库的发布流程打 tarball（`dist` 分支）并按需发布 npm，不需要手动 `npm publish`
2. 上游开发副本在 [Logic647/MemorySQL](https://github.com/Logic647/MemorySQL) 的 `magpie-plugin/`
3. GitHub 仓库可加 topic `magpie-plugin` → Discover → 非官方插件；进官方列表仍走 community 仓库的 registry PR

---

## 限制

- 内置存储不做 25 家 agent 的文件捕获；需要完整历史时用 `backend: "app"`（或在记忆页按需从应用库导入）。
- LLM 项目总结/整理需要 magpie 里至少一个可用模型；没有时状态行会提示，不影响续接与工具。
- 项目总结一次最多 3 个项目（按最近活跃），避免一轮占用太久；整理一次每个作用域最多 120 条。
- 网关钩子默认只有 1s 预算（`gatewayTimeoutMs` 可调）；内置查询通常毫秒级，app 后端冷启动可能超时，失败开放。
- 插件以你的权限运行（和 magpie 的其他插件一样）；只安装你信任的代码。
