import type { MemorySqlApi } from '../../preload/index'
import type { EarlyAgent } from '../../shared/agent-processes'
import type {
  CaptureStatus,
  MessageRow,
  SearchHit,
  SessionSummaryRow
} from '../../shared/types'

declare global {
  interface Window {
    memorysql: MemorySqlApi
  }
}

export interface SessionDetail {
  session: {
    id: number
    agent_type: string
    external_id: string
    title: string | null
    summary: string | null
    project: string | null
    cwd: string | null
    started_at: number | null
    ended_at: number | null
    last_message_at: number | null
    raw_path: string | null
    /** 子代理/子任务会话标记 + 父会话 id */
    is_subagent?: number
    parent_session_id?: number | null
    parent_external_id?: string | null
  }
  messages: MessageRow[]
  /** total messages in the session (may exceed the returned page) */
  total: number
  /** true when older messages exist above the returned page */
  hasMore: boolean
  /** seq of the first message in the returned page (cursor for load-more) */
  firstSeq: number | null
}

export interface Overview {
  byAgent: Array<{ agent_type: string; sessions: number; messages: number }>
  memories: number
}

// project-digest(项目滚动总结)
export interface DigestProjectState {
  projectId: number
  name: string
  status: string
  lastDigestAt: number | null
  lastError: string | null
  hasDigest: number
  uncovered: number
}

export interface DigestStatusInfo {
  enabled: boolean
  quietMinutes: number
  projects: DigestProjectState[]
}

export interface DigestLatest {
  projectId: number
  projectName: string
  summary: string
  recent: string
  perSession: Array<{ id: number; title: string; note: string }>
  todos: Array<{ content: string; status: string }>
  decisions: string[]
  model: string
  periodStart: number | null
  periodEnd: number | null
  sessionsCovered: number
  createdAt: number
}

// memory-core / core-schema 分层记忆与工作台交接卡
export type MemoryTier = 'core' | 'recall'

export interface MemoryRow {
  id: number
  kind: string
  content: string
  source: string | null
  status: string
  agentType: string | null
  tags?: string | null
  projectId: number | null
  projectName: string | null
  scope: 'global' | 'project'
  locked: number
  tier: MemoryTier
  topicKey: string | null
  supersededBy: number | null
  sourceSessionId: number | null
  curationBatchId: number | null
  memoryUid: string | null
  accessCount: number
  lastAccessAt: number | null
  updated_at: number
}

export interface HandoffRow {
  id: number
  handoffUid: string
  projectId: number | null
  projectName: string | null
  projectHint: string | null
  done: string
  nextSteps: string | null
  blockers: string | null
  touchedFiles: string | null
  agentType: string | null
  source: string | null
  sourceSessionId: number | null
  createdAt: number
  updatedAt: number
}

export interface CurationBatchRow {
  id: number
  scope: 'global' | 'project'
  projectId: number | null
  projectName: string | null
  model: string | null
  added: number
  updated: number
  archived: number
  revertedAt: number | null
  createdAt: number
}

// memory-curator(项目/全局记忆自动整理)
export interface CuratorProjectState {
  projectId: number
  name: string
  digestId: number | null
  lastRunAt: number | null
  lastError: string | null
  status: string
  memoryCount: number
  curated: boolean
}

export interface CuratorStatusInfo {
  enabled: boolean
  llmReady: boolean
  digestEnabled: boolean
  maxProject: number
  maxGlobal: number
  globalEveryHours: number
  projects: CuratorProjectState[]
  global: { lastRunAt: number | null; lastError: string | null; status: string; memoryCount: number }
}

export const api = {
  // 外观主题(主进程是真相源;写入后主进程会把结果广播给所有窗口)
  theme: (): Promise<{ setting: 'dark' | 'light' | 'system'; effective: 'dark' | 'light' }> =>
    window.memorysql.invoke('memorysql:host:theme') as Promise<{
      setting: 'dark' | 'light' | 'system'
      effective: 'dark' | 'light'
    }>,
  setTheme: (
    theme: 'dark' | 'light' | 'system'
  ): Promise<{ setting: 'dark' | 'light' | 'system'; effective: 'dark' | 'light' }> =>
    window.memorysql.invoke('memorysql:host:theme', { theme }) as Promise<{
      setting: 'dark' | 'light' | 'system'
      effective: 'dark' | 'light'
    }>,
  listSessions: (
    agentType: string,
    opts?: { archived?: boolean; limit?: number; offset?: number; includeSubagents?: boolean }
  ): Promise<SessionSummaryRow[]> =>
    window.memorysql.invoke('core-schema:sessions:list', {
      agentType,
      limit: opts?.limit ?? 200,
      offset: opts?.offset ?? 0,
      archived: opts?.archived ?? false,
      includeSubagents: opts?.includeSubagents ?? false
    }) as Promise<SessionSummaryRow[]>,
  /** 父会话下的子代理会话(列表默认不展示,展开时才拉) */
  subagents: (parentId: number): Promise<SessionSummaryRow[]> =>
    window.memorysql.invoke('core-schema:sessions:subagents', { parentId }) as Promise<
      SessionSummaryRow[]
    >,
  renameSession: (id: number, title: string): Promise<{ ok: boolean; title: string }> =>
    window.memorysql.invoke('core-schema:sessions:rename', { id, title }) as Promise<{
      ok: boolean
      title: string
    }>,
  archiveSession: (id: number, archived: boolean): Promise<{ ok: boolean }> =>
    window.memorysql.invoke('core-schema:sessions:archive', { id, archived }) as Promise<{ ok: boolean }>,
  moveSession: (
    id: number,
    opts: { projectId?: number | null; prevId?: number | null; nextId?: number | null }
  ): Promise<{ ok: boolean; sortKey: number | null }> =>
    window.memorysql.invoke('core-schema:sessions:move', {
      id,
      projectId: opts.projectId ?? null,
      prevId: opts.prevId ?? null,
      nextId: opts.nextId ?? null
    }) as Promise<{ ok: boolean; sortKey: number | null }>,
  assignProject: (id: number, projectName: string): Promise<{ ok: boolean; projectId: number; project: string }> =>
    window.memorysql.invoke('core-schema:sessions:assignProject', { id, projectName }) as Promise<{
      ok: boolean
      projectId: number
      project: string
    }>,
  setRelay: (id: number, targetId: number | null): Promise<{ ok: boolean }> =>
    window.memorysql.invoke('core-schema:sessions:setRelay', { id, targetId }) as Promise<{ ok: boolean }>,
  getSession: (id: number, opts?: { beforeSeq?: number }): Promise<SessionDetail> =>
    window.memorysql.invoke(
      'core-schema:sessions:get',
      opts?.beforeSeq != null ? { id, beforeSeq: opts.beforeSeq } : { id }
    ) as Promise<SessionDetail>,
  search: (q: string): Promise<SearchHit[]> =>
    window.memorysql.invoke('core-schema:search:all', { q, limit: 50 }) as Promise<SearchHit[]>,
  overview: (): Promise<Overview> =>
    window.memorysql.invoke('core-schema:stats:overview') as Promise<Overview>,
  memories: (opts?: {
    limit?: number
    offset?: number
    scope?: 'global' | 'project'
    projectId?: number
    kind?: string
    status?: string
    tier?: MemoryTier
    includeArchived?: boolean
  }): Promise<MemoryRow[]> =>
    window.memorysql.invoke('core-schema:memories:list', opts ?? {}) as Promise<MemoryRow[]>,
  memoriesProjects: (): Promise<Array<{ id: number; name: string; count: number }>> =>
    window.memorysql.invoke('core-schema:memories:projects') as Promise<
      Array<{ id: number; name: string; count: number }>
    >,
  handoffsList: (opts?: { projectId?: number | null; limit?: number }): Promise<HandoffRow[]> =>
    window.memorysql.invoke('core-schema:handoffs:list', opts ?? {}) as Promise<HandoffRow[]>,
  handoffsSave: (input: {
    id?: number
    projectId?: number | null
    done: string
    nextSteps?: string | null
    blockers?: string | null
    touchedFiles?: string[] | null
  }): Promise<{ id: number; handoffUid?: string }> =>
    window.memorysql.invoke('core-schema:handoffs:save', input) as Promise<{ id: number; handoffUid?: string }>,
  handoffsDelete: (id: number): Promise<{ ok: boolean }> =>
    window.memorysql.invoke('core-schema:handoffs:delete', { id }) as Promise<{ ok: boolean }>,
  memoriesSetLocked: (id: number, locked: boolean): Promise<{ ok: boolean }> =>
    window.memorysql.invoke('memory-core:setLocked', { id, locked }) as Promise<{ ok: boolean }>,
  memoriesSetTier: (id: number, tier: MemoryTier): Promise<{ ok: boolean }> =>
    window.memorysql.invoke('memory-core:setTier', { id, tier }) as Promise<{ ok: boolean }>,
  // memory-curator(从项目总结自动整理全局/项目记忆)
  curatorStatus: (): Promise<CuratorStatusInfo> =>
    window.memorysql.invoke('memory-curator:status') as Promise<CuratorStatusInfo>,
  curatorRun: (projectId: number): Promise<{ ok: boolean; queued?: boolean }> =>
    window.memorysql.invoke('memory-curator:runNow', { projectId }) as Promise<{
      ok: boolean
      queued?: boolean
    }>,
  curatorRunAll: (): Promise<{ ok: boolean; queued?: number }> =>
    window.memorysql.invoke('memory-curator:runAll') as Promise<{ ok: boolean; queued?: number }>,
  curatorRunGlobal: (): Promise<{ ok: boolean; queued?: boolean }> =>
    window.memorysql.invoke('memory-curator:runGlobal') as Promise<{ ok: boolean; queued?: boolean }>,
  curatorBatches: (opts?: { projectId?: number | null; limit?: number }): Promise<CurationBatchRow[]> =>
    window.memorysql.invoke('memory-curator:batches', opts ?? {}) as Promise<CurationBatchRow[]>,
  curatorUndoBatch: (batchId: number): Promise<{ ok: boolean; restored: number; message: string }> =>
    window.memorysql.invoke('memory-curator:undoBatch', { batchId }) as Promise<{
      ok: boolean
      restored: number
      message: string
    }>,
  captureStatus: (pluginId: string): Promise<CaptureStatus> =>
    window.memorysql.invoke(`${pluginId}:status`) as Promise<CaptureStatus>,
  scanNow: (pluginId: string): Promise<CaptureStatus> =>
    window.memorysql.invoke(`${pluginId}:scanNow`) as Promise<CaptureStatus>,
  generateDevlog: (project?: string): Promise<{ files: string[]; message?: string }> =>
    window.memorysql.invoke('project-devlog:generate', { project }) as Promise<{
      files: string[]
      message?: string
    }>,
  // project-digest(项目滚动总结)
  digestStatus: (): Promise<DigestStatusInfo> =>
    window.memorysql.invoke('project-digest:status') as Promise<DigestStatusInfo>,
  digestRun: (projectId: number): Promise<{ ok: boolean; queued?: boolean }> =>
    window.memorysql.invoke('project-digest:runNow', { projectId }) as Promise<{
      ok: boolean
      queued?: boolean
    }>,
  digestQueueAll: (): Promise<{ ok: boolean; queued?: number; message?: string }> =>
    window.memorysql.invoke('project-digest:queueAll') as Promise<{
      ok: boolean
      queued?: number
      message?: string
    }>,
  digestLatest: (projectId: number): Promise<DigestLatest | null> =>
    window.memorysql.invoke('project-digest:latest', { projectId }) as Promise<DigestLatest | null>,
  onDigestChanged: (cb: (p: { projectId: number }) => void): (() => void) =>
    window.memorysql.on('push:digest', (...args: unknown[]) => {
      cb((args[0] ?? {}) as { projectId: number })
    }),
  onSessionsChanged: (cb: () => void): (() => void) => window.memorysql.on('push:sessions:changed', cb),
  onOpenMemories: (cb: () => void): (() => void) => window.memorysql.on('push:open-memories', cb),
  // core-launcher (开机自启动)
  launcherGet: (): Promise<{ supported: boolean; openAtLogin: boolean; launchHidden: boolean }> =>
    window.memorysql.invoke('core-launcher:get') as Promise<{
      supported: boolean
      openAtLogin: boolean
      launchHidden: boolean
    }>,
  launcherSet: (enabled: boolean, launchHidden: boolean): Promise<{ ok: boolean; openAtLogin: boolean; launchHidden: boolean }> =>
    window.memorysql.invoke('core-launcher:set', { enabled, launchHidden }) as Promise<{
      ok: boolean
      openAtLogin: boolean
      launchHidden: boolean
    }>,
  // privacy-export
  exportSession: (sessionId: number): Promise<{ saved: boolean; filePath?: string; redactions?: number }> =>
    window.memorysql.invoke('privacy-export:exportSession', { sessionId }) as Promise<{
      saved: boolean
      filePath?: string
      redactions?: number
    }>,
  // sync-archive
  exportArchive: (): Promise<{ path: string; bytes: number }> =>
    window.memorysql.invoke('sync-archive:export') as Promise<{ path: string; bytes: number }>,
  importArchive: (): Promise<{ relaunched: boolean; reason?: string }> =>
    window.memorysql.invoke('sync-archive:import') as Promise<{ relaunched: boolean; reason?: string }>,
  // mcp-server
  /** listeningSince / earlyAgents:MCP 开始监听时回头看进程表的结果,见 shared/agent-processes.ts */
  mcpStatus: (): Promise<{
    enabled: boolean
    port: number
    requestedPort?: number
    running: boolean
    toolCount: number
    portNote?: string | null
    listeningSince?: number | null
    earlyAgents?: EarlyAgent[]
  }> =>
    window.memorysql.invoke('mcp-server:status') as Promise<{
      enabled: boolean
      port: number
      requestedPort?: number
      running: boolean
      toolCount: number
      portNote?: string | null
      listeningSince?: number | null
      earlyAgents?: EarlyAgent[]
    }>,
  /**
   * 立刻重启 MCP 监听。
   *
   * 存在的意义是让「关闭/开启端点」这个开关**当场生效**,而不必重启应用 ——
   * 插件里 `startServer()` 本来就尊重 `mcp-server:enabled`,而 ipc 早有
   * stop+start 的 restart 通道,只是从来没被界面用上。
   *
   * 关闭时:restart 先 stopServer,startServer 再读到 enabled=false 而拒绝启动,
   * 于是端口不再监听 —— 这才是这个开关的意义(本机任何进程都读不到你的记忆库)。
   * 插件本身仍加载着,所以还能再打开。
   */
  mcpRestart: (): Promise<{ ok: boolean; running: boolean }> =>
    window.memorysql.invoke('mcp-server:restart') as Promise<{ ok: boolean; running: boolean }>,
  // memory-core
  memoriesSave: (input: {
    id?: number
    kind: string
    content: string
    scope?: 'global' | 'project'
    projectId?: number | null
    locked?: boolean
    tier?: MemoryTier
    topicKey?: string | null
    supersedesId?: number | null
  }): Promise<{ id: number }> =>
    window.memorysql.invoke('memory-core:save', input) as Promise<{ id: number }>,
  memoriesDelete: (id: number): Promise<{ ok: boolean }> =>
    window.memorysql.invoke('memory-core:delete', { id }) as Promise<{ ok: boolean }>,
  memoriesSetStatus: (id: number, status: string): Promise<{ ok: boolean }> =>
    window.memorysql.invoke('memory-core:setStatus', { id, status }) as Promise<{ ok: boolean }>,
  memoriesDetectConflicts: (opts?: {
    scope?: 'all' | 'global' | 'project'
    projectId?: number | null
  }): Promise<{
    ok: boolean
    message: string
    conflicts: Array<{ aId: number; bId: number; reason: string; aExcerpt: string; bExcerpt: string }>
  }> =>
    window.memorysql.invoke('memory-core:detectConflicts', opts ?? {}) as Promise<{
      ok: boolean
      message: string
      conflicts: Array<{ aId: number; bId: number; reason: string; aExcerpt: string; bExcerpt: string }>
    }>,
  semanticStatus: (): Promise<{
    enabled: boolean
    available: boolean
    reason?: string
    model?: string
    dims?: number
    rows?: number
    runtimeMissing?: boolean
    modelMissing?: boolean
  }> =>
    window.memorysql.invoke('semantic-search:status') as Promise<{
      enabled: boolean
      available: boolean
      reason?: string
      model?: string
      dims?: number
      rows?: number
      runtimeMissing?: boolean
      modelMissing?: boolean
    }>,
  semanticDownloadModel: (): Promise<{
    ok: boolean
    message?: string
    source?: string
    downloaded?: string[]
    modelDir?: string
  }> =>
    window.memorysql.invoke('semantic-search:downloadModel') as Promise<{
      ok: boolean
      message?: string
      source?: string
      downloaded?: string[]
      modelDir?: string
    }>,
  semanticInstallRuntime: (): Promise<{ ok: boolean; message?: string; available?: boolean; version?: string }> =>
    window.memorysql.invoke('semantic-search:installRuntime') as Promise<{
      ok: boolean
      message?: string
      available?: boolean
      version?: string
    }>,
  semanticReindex: (): Promise<{ embedded: number; removed: number; rows: number; ok: boolean }> =>
    window.memorysql.invoke('semantic-search:reindex') as Promise<{
      embedded: number
      removed: number
      rows: number
      ok: boolean
    }>,
  // memory-dispatch
  dispatchGenerate: (): Promise<{ files: string[] }> =>
    window.memorysql.invoke('memory-dispatch:generate') as Promise<{ files: string[] }>,
  // summarizer-llm
  llmGetConfig: (): Promise<Record<string, unknown>> =>
    window.memorysql.invoke('summarizer-llm:getConfig') as Promise<Record<string, unknown>>,
  llmSetConfig: (patch: Record<string, unknown>): Promise<{ ok: boolean }> =>
    window.memorysql.invoke('summarizer-llm:setConfig', patch) as Promise<{ ok: boolean }>,
  llmListModels: (
    cfg?: Record<string, unknown>
  ): Promise<{ ok: true; models: string[] } | { ok: false; message: string }> =>
    window.memorysql.invoke('summarizer-llm:listModels', cfg) as Promise<
      { ok: true; models: string[] } | { ok: false; message: string }
    >,
  llmTestConnection: (cfg?: Record<string, unknown>): Promise<{ ok: boolean; message: string; ms?: number }> =>
    window.memorysql.invoke('summarizer-llm:testConnection', cfg) as Promise<{
      ok: boolean
      message: string
      ms?: number
    }>,
  // storage relocation
  hostDataDir: (dir?: string, reset?: boolean): Promise<{ ok: boolean; relaunching?: boolean }> =>
    window.memorysql.invoke('memorysql:host:dataDir', { dir, reset }) as Promise<{
      ok: boolean
      relaunching?: boolean
    }>,
  // 连接向导
  agentConnect: (agent: string): Promise<{
    id: string
    label: string
    detected: boolean
    configured: boolean
    configPath: string | null
    snippet: string
    verifyError: string | null
  }> =>
    window.memorysql.invoke('memorysql:host:agentConnect', { agent }) as Promise<{
      id: string
      label: string
      detected: boolean
      configured: boolean
      configPath: string | null
      snippet: string
      verifyError: string | null
    }>,
  agentSnippet: (agent: string): Promise<{ snippet: string; detected: boolean }> =>
    window.memorysql.invoke('memorysql:host:agentSnippet', { agent }) as Promise<{
      snippet: string
      detected: boolean
    }>,
  // 「写入使用规则」:目标路径由台账 rules 字段决定;projectDir 给项目级 agent 用
  rulesTargets: (
    agent: string,
    projectDir?: string
  ): Promise<{
    agentId: string
    project: { file: string; existed: boolean } | null
    user: { file: string; existed: boolean } | null
    evidence: string
    note?: string
    error?: string
  }> =>
    window.memorysql.invoke('memorysql:host:rulesTargets', { agent, projectDir }) as Promise<{
      agentId: string
      project: { file: string; existed: boolean } | null
      user: { file: string; existed: boolean } | null
      evidence: string
      note?: string
      error?: string
    }>,
  rulesRemove: (
    agent: string,
    projectDir?: string
  ): Promise<{ ok: boolean; removed: string[]; skipped: string[]; error?: string }> =>
    window.memorysql.invoke('memorysql:host:rulesRemove', { agent, projectDir }) as Promise<{
      ok: boolean
      removed: string[]
      skipped: string[]
      error?: string
    }>,
  rulesWrite: (
    agent: string,
    projectDir?: string
  ): Promise<{ ok: boolean; written: string[]; skipped: string[]; backups: string[]; error?: string }> =>
    window.memorysql.invoke('memorysql:host:rulesWrite', { agent, projectDir }) as Promise<{
      ok: boolean
      written: string[]
      skipped: string[]
      backups: string[]
      error?: string
    }>,
  // sync-folder
  syncStatus: (): Promise<{ deviceId: string; folder: string; lastSyncAt: number; plaintextAck: boolean }> =>
    window.memorysql.invoke('sync-folder:status') as Promise<{
      deviceId: string
      folder: string
      lastSyncAt: number
      plaintextAck: boolean
    }>,
  syncConfigure: (folder: string): Promise<{ folder: string }> =>
    window.memorysql.invoke('sync-folder:configure', { folder }) as Promise<{ folder: string }>,
  syncNow: (): Promise<{ pushed: string; filesPulled: number; sessionsAdded: number; sessionsUpdated: number; memoriesAdded: number }> =>
    window.memorysql.invoke('sync-folder:syncNow') as Promise<{
      pushed: string
      filesPulled: number
      sessionsAdded: number
      sessionsUpdated: number
      memoriesAdded: number
    }>,
  // capture-watcher (登记式自定义 agent)
  watcherList: (): Promise<{ entries: Array<{ agent: string; root: string; patterns: string }> }> =>
    window.memorysql.invoke('capture-watcher:list') as Promise<{
      entries: Array<{ agent: string; root: string; patterns: string }>
    }>,
  watcherAdd: (agent: string, root: string, patterns: string): Promise<{ entries: Array<{ agent: string; root: string; patterns: string }> }> =>
    window.memorysql.invoke('capture-watcher:add', { agent, root, patterns }) as Promise<{
      entries: Array<{ agent: string; root: string; patterns: string }>
    }>,
  watcherRemove: (agent: string, root: string): Promise<{ entries: Array<{ agent: string; root: string; patterns: string }> }> =>
    window.memorysql.invoke('capture-watcher:remove', { agent, root }) as Promise<{
      entries: Array<{ agent: string; root: string; patterns: string }>
    }>,
  // host-level plugin management
  hostPlugins: (): Promise<{
    plugins: Array<{ id: string; name: string; version: string; enabled: boolean; external: boolean }>
    skipped: string[]
    loadErrors?: string[]
    pluginsDir?: string
  }> =>
    window.memorysql.invoke('memorysql:host:plugins') as Promise<{
      plugins: Array<{ id: string; name: string; version: string; enabled: boolean; external: boolean }>
      skipped: string[]
      loadErrors?: string[]
      pluginsDir?: string
    }>,
  hostPluginEnable: (id: string, enabled: boolean): Promise<{ ok: boolean; restartNeeded: boolean }> =>
    window.memorysql.invoke('memorysql:host:pluginEnable', { id, enabled }) as Promise<{
      ok: boolean
      restartNeeded: boolean
    }>,
  hostPluginSetting: (id: string, key: string, value: unknown): Promise<{ ok: boolean; restartNeeded: boolean }> =>
    window.memorysql.invoke('memorysql:host:pluginSetting', { id, key, value }) as Promise<{
      ok: boolean
      restartNeeded: boolean
    }>,
  // ---- about page / curated paths ---------------------------------------
  paths: (): Promise<{ dataDir: string; backupsDir: string; dispatchDir: string; devlogDir: string; pluginsDir: string }> =>
    window.memorysql.invoke('memorysql:host:paths') as Promise<{
      dataDir: string
      backupsDir: string
      dispatchDir: string
      devlogDir: string
      pluginsDir: string
    }>,
  openPath: (path: string): Promise<{ ok: boolean }> =>
    window.memorysql.invoke('memorysql:host:openPath', { path }) as Promise<{ ok: boolean }>,
  openExternal: (url: string): Promise<{ ok: boolean }> =>
    window.memorysql.invoke('memorysql:host:openExternal', { url }) as Promise<{ ok: boolean }>,
  appInfo: (): Promise<{ version: string; electron: string; packaged: boolean }> =>
    window.memorysql.invoke('memorysql:host:appInfo') as Promise<{
      version: string
      electron: string
      packaged: boolean
    }>,
  checkUpdate: (): Promise<{ available: boolean; version?: string; reason?: string }> =>
    window.memorysql.invoke('memorysql:host:checkUpdate') as Promise<{
      available: boolean
      version?: string
      reason?: string
    }>,
  updateStatus: (): Promise<{
    available?: boolean
    version?: string
    downloaded?: boolean
    error?: string
    checkedAt?: number
    progress?: { percent: number; transferred: number; total: number }
  }> =>
    window.memorysql.invoke('memorysql:host:updateStatus') as Promise<{
      available?: boolean
      version?: string
      downloaded?: boolean
      error?: string
      checkedAt?: number
      progress?: { percent: number; transferred: number; total: number }
    }>,
  onUpdateStatus: (
    cb: (s: {
      available?: boolean
      version?: string
      downloaded?: boolean
      error?: string
      checkedAt?: number
      progress?: { percent: number; transferred: number; total: number }
    }) => void
  ): (() => void) =>
    window.memorysql.on('push:update-status', (...args: unknown[]) => {
      cb((args[0] ?? {}) as Parameters<typeof cb>[0])
    }),
  importChat: (input: {
    text: string
    title?: string
    source?: string
  }): Promise<{ sessionId: number | null; messages: number; imported: number; skipped: number }> =>
    window.memorysql.invoke('import-chat:import', input as unknown as Record<string, unknown>) as Promise<{
      sessionId: number | null
      messages: number
      imported: number
      skipped: number
    }>,
  updateNow: (): Promise<{ ok: boolean; downloading?: boolean; reason?: string }> =>
    window.memorysql.invoke('memorysql:host:updateNow') as Promise<{
      ok: boolean
      downloading?: boolean
      reason?: string
    }>,
  /** quit the app and run the downloaded installer (asks first in the UI) */
  updateInstallNow: (): Promise<{ ok: boolean; installing?: boolean }> =>
    window.memorysql.invoke('memorysql:host:updateInstallNow') as Promise<{
      ok: boolean
      installing?: boolean
    }>,
  releases: (): Promise<{ releases: Array<{ tag: string; date: string | null; notes: string }>; error?: string }> =>
    window.memorysql.invoke('memorysql:host:releases') as Promise<{
      releases: Array<{ tag: string; date: string | null; notes: string }>
      error?: string
    }>,
}
