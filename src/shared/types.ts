// Shared types between main, plugins, and renderer.

// Known agents get literal typing; `(string & {})` keeps autocomplete while
// allowing user-registered custom agents (capture-watcher 登记式).
export type AgentType =
  | 'codex'
  | 'zcode'
  | 'hermes'
  | 'claudecode'
  | 'gemini'
  | 'cursor'
  | 'opencode'
  | 'qwencode'
  | 'kimicli'
  | 'codebuddy'
  | 'workbuddy'
  | 'qoder'
  | 'dsh'
  | 'goose'
  | 'droid'
  | 'cline'
  | 'pi'
  | 'omp'
  | 'omo'
  | 'grok'
  | 'minimax'
  | 'deveco'
  | 'mimocode'
  | 'copilot'
  | 'antigravity'
  | (string & {})
/**
 * 会话消息角色。
 * `thinking` = 模型的思考/推理过程(适配器从源里单独抓出、原文可含敏感内容):
 * **只给界面展示**(会话详情默认折叠);MCP 给 agent 读会话、搜索索引、摘要/总结
 * 素材一律跳过它 —— 保持 agent 调用口径不变(见 core-schema 读侧过滤)。
 */
export type MessageRole = 'user' | 'assistant' | 'tool' | 'system' | 'thinking'

/** Normalized message produced by capture adapters. */
export interface RawMessage {
  role: MessageRole
  content: string
  ts?: number // unix epoch seconds
  /** tool name for role === 'tool' / tool call records */
  toolName?: string
  meta?: Record<string, unknown>
}

/** Normalized session produced by capture adapters — the ingest contract. */
export interface RawSession {
  /** agent-native stable id (deduped per agentType) */
  externalId: string
  agentType: AgentType
  cwd?: string
  startedAt?: number
  endedAt?: number
  title?: string
  messages: RawMessage[]
  /** source file/db reference for traceability */
  rawPath?: string
  /**
   * 子会话(Task/子代理)标记。zcode 的 `task_type != 'interactive'`、
   * opencode 的 `parent_id` 都在源库里明确标了,不 import 就等于丢数据,
   * import 又会把会话列表挤爆 —— 所以入库但默认不在列表里占位。
   */
  isSubagent?: boolean
  /** 父会话的 agent 原生 id(同 agentType 内解析成 parent_session_id) */
  parentExternalId?: string
  /**
   * 源库里的归档标记(zcode/opencode 的 time_archived)。opencode 2.2.6 起
   * `--archived` 会把脚本化/CI 会话直接建成归档态 —— 跟随源的语义:照常入库
   * (可搜),但列表默认不显示。单调:源只能把它置 1,取消归档只能由用户在
   * MemorySQL 里做,否则每次重扫都会把用户的选择翻回去。
   */
  archived?: boolean
}

export interface SessionSummaryRow {
  id: number
  agentType: AgentType
  externalId: string
  title: string | null
  summary: string | null
  project: string | null
  startedAt: number | null
  endedAt: number | null
  /** 最后一次对话时间(最新消息的 ts,秒);与开始时间并排显示,便于分辨久未续聊的会话 */
  lastMessageAt: number | null
  messageCount: number
  toolCallCount: number
  titleLocked?: number
  archived?: number
  similarTo?: number | null
  sortKey?: number | null
  projectId?: number | null
  /** 该会话本身是子代理/子任务会话 */
  isSubagent?: number
  /** 指向父会话(已解析;父未入库时为空) */
  parentSessionId?: number | null
  /** 该会话派生的子代理会话数(仅父会话上有值) */
  subagentCount?: number
}

export interface MessageRow {
  id: number
  seq: number
  role: MessageRole
  content: string
  ts: number | null
  toolName: string | null
  /**
   * harness 注入的「非用户输入」(系统上下文/运行时提醒/后台事件),读侧标注、
   * 库内不清洗 —— 详情页降权展示,真实用户输入不被淹没。见 shared/harness-noise.ts
   */
  system?: boolean
}

export interface SearchHit {
  kind: 'session' | 'message' | 'memory'
  id: number
  sessionId?: number
  agentType?: AgentType
  title?: string | null
  snippet: string
  rank: number
  /** memory hits: global = 跨项目,project = 绑定到 projectId */
  scope?: 'global' | 'project'
  projectId?: number | null
}

/**
 * 捕获健康度。关键区分:「agent 没装」与「agent 装了但我们读不懂」——前者无需
 * 动作,后者需要适配发版。历史事故:上游改 schema 后增量解析持续失败,而状态面板
 * 一直显示正常(失败只落在日志里),导致问题长期无人察觉。
 */
export type CaptureHealth =
  | 'unknown' // 尚未扫描过
  | 'healthy' // 有成功记录且无连续失败
  | 'suspect' // 1~2 次连续增量失败 —— 可能偶发(文件写入中/权限)
  | 'failing' // ≥3 次连续失败 —— 极可能是上游格式漂移,需要适配

export interface CaptureStatus {
  pluginId: string
  agentType: AgentType
  sourceRoot: string
  /** 源目录是否存在(仅表示「装没装」,不代表「读不读得懂」) */
  available: boolean
  sessionsFound: number
  /** imported + updated(界面历史口径,兼容旧字段) */
  sessionsImported: number
  /** 其中**真正新增**的会话数(updated 不算);旧版本状态可能没有该字段 */
  sessionsNew?: number
  lastScanAt: number | null
  /** 最近一次「手动/启动扫描」的错误;增量 watcher 的失败见 health 相关字段 */
  lastError: string | null
  health: CaptureHealth
  /** 连续增量捕获失败次数;任意一次成功即归零 */
  consecutiveFailures: number
  lastFailureAt: number | null
  /** 最近一次增量失败的原始信息(截断),便于用户/维护者定位 */
  lastFailureDetail: string | null
  /** 最近一次成功捕获(扫描或增量)时间 */
  lastSuccessAt: number | null
}

/** Data flowing through IPC. Channels are `<pluginId>:<name>`. */
export interface IpcRequest {
  channel: string
  payload?: unknown
}
