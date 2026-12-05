# 对标笔记：记忆桥 MemoryBridge（jiabaobei/memory-bridge）

> 2026-11-12 · 只读对标，不改代码。目标：找出可借鉴点，以及**明确不该借**的部分。
> 对方版本 v0.33（Python / MIT / 513★），核心模块逐个读过：`dss.py` `heat.py` `injection.py`
> `handoff.py` `retrieval.py` `session_ingest.py` `schema.py` `privacy.py` + RFC-001/002 + 借鉴笔记。

## 0. 一句话对照

**两者不是竞品，是同一生态位上的两条互补路径。**

- 记忆桥：**「记忆跟着人走」**——用户/agent **显式写入**的记忆（`memory_add`），跨设备差分同步，
  库很小（一年约 1GB），强在检索、注入、同步、隐私分级。
- MemorySQL：**「开发过程自动捕获」**——**旁路抓取** 23 家 coding agent 的会话，库很大
  （56k 消息 / 185MB 真库），强在多源解析、FTS 检索、MCP 回读。

一句话：**它的"记忆"是手写的，我们的"记忆"是抓来的。** 它缺的采集矩阵我们有一整套；
我们缺的检索/注入工程它做了 33 个版本。

## 1. 能力矩阵

| 维度 | 记忆桥 | MemorySQL | 判断 |
|---|---|---|---|
| 数据进入 | 显式 `memory_add`（零 LLM 生成） | 23 家 agent 自动捕获 + MCP 写入 | **我方独有且更强** |
| 存储 | SQLite `nodes/edges/meta`，单库 | SQLite `sessions/messages/memories` + FTS5 + sqlite-vec | 平手，模型不同 |
| 检索 | 向量 + 关键词 + **图一跳** → **RRF 融合** + 相对阈值 | FTS5 为主，语义检索**只在字面命中不足时补位**，无融合 | **明显落后** |
| 记忆热度 | TMT：`e^(−αΔt) × (1+ln(1+访问数)) × 置信度` | 无访问计数、无衰减 | **缺失** |
| 注入 | Path A 上下文块 + token 预算 + 指针区 + **沉默契约** | 无注入；agent 主动调 `memory_get_context` | 形态不同，但有可借点 |
| 交接 | **交接卡**（goal/done/failed/next/refs）+ 工作台恒定在场 + 7 天过期 | `project_digest` 滚动总结 + `memory_log_progress` 候选记忆 | **它的"交接卡"更省更硬** |
| 跨设备 | 网盘通道 + E2E + 内容指纹差分（DSS） | `sync-folder` / `sync-archive`（手动导出导入） | 我方弱，但**不在当前定位内** |
| 隐私 | PAMS 三级（local/edge/cloud + 场景域） | 出口脱敏（`privacy-export`）+ 本地明文 | 各有取舍 |
| 库体检 | `doctor`（环境）+ `lint`（库结构四项确定性检查） | 无 | **缺失** |
| 缺口发现 | 零命中查询记本地，`doctor` 提示 | 无 | **缺失** |
| 产出物定位 | `session-ingest` 一行索引（日期+标题+产出文件名+会话 id） | 会话标题/摘要可搜，**产出文件名不可搜** | **可补，且我们数据更好** |

## 2. 值得借的（按 ROI 排序）

### 2.1 RRF 融合 + 相对阈值 —— 最高优先

**它的做法**（`retrieval.py`）：三路各取 rank，`score = Σ 1/(rank + 60)`，只看排名不看原始分数；
低于相对阈值的弱命中直接丢弃；同分按 `node_id` 定序保证**同输入恒同输出**。

**我们的现状**：`memory_search` 是「FTS 先跑，语义只在字面命中不足时补几条」（`mcp-tools.ts:675-728`）。
这不是融合，是串行补位——语义召回的排序完全不参与整体排名。

**落点**：`src/plugins/core-schema/mcp-tools.ts` 的 `memory_search` + `search.ts`。
两路各取 top-20 排名，`1/(rank+60)` 相加；语义相似度低于 top1 的 60% 直接丢。
**工作量小**（~80 行 + 测试），零新依赖，直接用现有两路。

### 2.2 产出物索引（artifact index）—— 最符合我们形态的独有增益

**它的动机是真实事故**：跨设备后问「岗位表在哪」，精确匹配 0 条——因为会话做完了却没进库。

**我们的优势**：我们**有全量会话**，而且 `session_messages` 里 `role='tool'` 的消息 content
就是工具入参 JSON（`agent-db-parser.ts:92`），文件路径本来就在库里，只是从没被单独索引。

**落点**：迁移加 `session_artifacts(session_id, path, tool, seq)`；ingest 时正则抽
`file_path|path|filename` 类字段（`.xlsx/.docx/.pdf/.md/.zip/.png` 等），去重入库；
`memory_search` 命中路径时标注「会话#N 产出」，会话详情页显示「产出 N 个文件」。
零 LLM、确定性、可回填（复用 `fullScanDone` 一次性回填）。

> 这条比记忆桥自己的版本更有价值：他们有索引但只有一行文字，我们有原始工具调用可回溯。

### 2.3 热度（TMT 简化版）—— 排名质量

**它的公式**：`heat = e^(−0.5·Δt_h) × (1 + ln(1+access_count)) × confidence`，α 单位小时。

**我们的现状**：`memories` 有 `confidence`，但**没有 `last_access_at` / `access_count`**。

**落点**：迁移加两列；`memory_search` 命中记忆时自增；用作
①`memories:list` 的二级排序（默认仍按时间）②RRF 同分时的次级键。
**不做**「按热度删除/归档」——那是它跨设备预加载的场景，我们没有。

### 2.4 `lint` 库体检（确定性四项）—— 低成本产品感

**它的四项**：悬空边 / 孤立节点 / 陈旧记忆 / 凭证泄露（纯正则，零 LLM，只报告）。

**我们的对应物**（语义平移）：
- 孤立会话：`project_id IS NULL` 且无 cwd
- 陈旧总结：`project_digest_state.last_covered_ts` 落后于该项目的 `MAX(last_message_at)` 超 N 天
- 凭证泄露：扫 `memories.content` / 会话正文里的 key 形态（复用 `privacy-export` 的模式表）
- 失效产物：`session_artifacts.path` 指向的文件已不存在

**落点**：新插件 `core-lint`（铁律 1：一切功能皆插件），IPC `lint:run` + 设置页「库体检」按钮。
**只报告不自动修**（除悬空 artifact 可 `--fix`）。

### 2.5 交接卡（handover）语义 —— 比 project_digest 更省的补位

**它的三条纪律**：①最新一张卡自动取代旧卡（**取代是推导出来的，零状态位**）
②超 7 天降级为普通记忆（过期工作台比没有更危险）③只读解析，不改写原文。

**与我们的关系**：`project_digest` 是**机器总结**（LLM 滚动，重）；`memory_log_progress`
是**agent 收工汇报**（轻，但只是候选记忆，不会"恒定在场"）。

**可借点**：给 `memory_log_progress` 加一个可选 `handoff` 形态，`memory_get_context`
把「本项目最新未过期交接卡」顶到最前——**它不走相关性检索，是状态声明**。
这是最贴合"续接"定位的一块，且不用新表（复用 memories + `kind='handover'`）。

### 2.6 缺口发现 —— 一行成本

零命中查询写 `search_gaps(query, ts, count)`，`memory_get_project_brief` 尾部附
「最近 7 天 X 个查询无结果」。让 agent 知道"知识库这块是空的"，而不是以为"没有这件事"。

> 记忆桥自己的原话：the real incident 就是「当时错误结论是"没有文件"，而线索一直躺在会话归档里」。

## 3. 明确不借（逐条给理由）

| 不借 | 理由 |
|---|---|
| 网盘通道 + E2E + DSS 差分同步 | 我们的定位是**本机知识库**，跨设备不是当前需求；`sync-folder` 手动导出已够。真要做也该走 `device_id`/tombstone 的既有设计，不是搬网盘文件协议 |
| SAN 图 + `edges` + 整簇预加载 | **v0.6.0 已经下线图谱**（用户判断实用性不高），不要绕回去 |
| 「服务端零 LLM」教条 | 我们已有 digest/summarizer，且**原文永远保留**——LLM 只产派生视图，不冲突。不必为教条砍功能 |
| Path A 自动注入 / hook 安装 | 我们是 MCP 工具模型（agent 主动调），不做宿主侧注入；`AGENTS.md` 的 MCP 段就是这个位置 |
| 容器 schema 对账（`schema.py --peer`） | 只在多端同步时才有意义；我们单机 |
| 通道密钥「源码种子派生」 | 它的前提是仓库公开且通道不敏感；我们不需要跨端口令 |

**注意一个反向事实**：它的 `session_ingest`（会话索引）是我们**已经做深十层**的东西——
它只认 WorkBuddy/CodeBuddy 的 jsonl，我们有 23 家、结构化消息、工具调用、时间线。
这一块是它该来对标我们。

## 4. 方法论层面可抄的一点

它的 `docs/design-notes/hindsight-borrowings.md` 结构值得照搬：
**事实核查 → 硬冲突 → 借什么（带落点/量级/状态）→ 明确不借（逐条理由）→ 原则核验 → 落地顺序**。

我们和 hindsight 对比过（会话 #286）但只留在对话里，没落成文档。
以后每次对标都按这个模板写一份进 `docs/design-notes/`，比"我记得它比我们强"可靠得多。

## 5. 建议落地顺序

1. **RRF 融合 + 相对阈值**（检索质量，无新依赖，~80 行）
2. **产出物索引**（我们独有的数据优势，用户可感知）
3. **交接卡形态**（贴合"续接"定位，复用 memories 表）
4. **`core-lint` 体检 + 缺口发现**（产品感，低成本）
5. **热度两列**（排名质量，可最后做）

前两项做完，我们和它在**检索层**的差距基本抹平，而**采集层**它永远追不上。
