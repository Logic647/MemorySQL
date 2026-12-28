import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type Database from 'better-sqlite3'
import type { RawMessage, RawSession } from '../../shared/types'
import { firstRealUserMessage } from '../../shared/harness-noise'
import { canonicalProjectPath, isWindowsProjectPath, projectPathKey } from '../../shared/project-path'
import type { SummarizerProvider } from '../../main/core/plugin-host'
import { extractArtifactsFromMessages, normalizeTopicKey } from './artifacts'

const CONTENT_CAP = 100_000

/**
 * 单次入库等待摘要的预算。LLM 端点变慢/挂掉时不能把整次扫描堵在几十个
 * 会话的串行请求上(provider 自己的 45s 超时 × N 会变成分钟级)。
 * 超预算就先用规则标题入库;会话内容后续变化时会重新尝试总结(内容哈希未变
 * 则沿用库里的标题,不再重复调用)。
 */
const SUMMARY_BUDGET_MS = 15_000

/** stored content is capped before hashing, else >100KB-message sessions re-hash every scan */
function cap(text: string): string {
  return text.length > CONTENT_CAP ? `${text.slice(0, CONTENT_CAP)}\n…[truncated]` : text
}

function hashSession(s: RawSession, opts?: { ignoreThinking?: boolean }): string {
  const h = crypto.createHash('sha256')
  h.update(s.agentType)
  h.update('\0')
  h.update(s.externalId)
  h.update('\0')
  for (const m of s.messages) {
    // ignoreThinking 用于「思考过程是后加的」兼容判断:旧库 content_hash 没有
    // thinking 行,解析器升版补捕思考后哈希必然变化 —— 但这不代表对话内容
    // 变了,不应因此重新调一遍 LLM 摘要
    if (opts?.ignoreThinking && m.role === 'thinking') continue
    h.update(m.role)
    h.update('\0')
    h.update(cap(m.content))
    h.update('\0')
  }
  return h.digest('hex')
}

export interface IngestResult {
  scanned: number
  imported: number
  updated: number
  skipped: number
  sessionIds: number[]
}

export type MemoryTier = 'core' | 'recall'

export interface HandoffInput {
  projectId: number | null
  projectHint?: string | null
  done: string
  nextSteps?: string | null
  blockers?: string | null
  touchedFiles?: string[] | null
  agentType?: string | null
  source?: string
  sourceSessionId?: number | null
}

export interface IngestService {
  ingestSessions(sessions: RawSession[]): Promise<IngestResult>
  upsertMemory(input: {
    kind: string
    content: string
    source: string
    agentType?: string
    status?: string
    tags?: string[]
    projectId?: number | null
    /** 缺省按 projectId 推断:有项目 = project,否则 = global */
    scope?: 'global' | 'project'
    locked?: boolean
    tier?: MemoryTier
    topicKey?: string | null
    sourceSessionId?: number | null
    curationBatchId?: number | null
  }): { id: number; changed: boolean }
  addMemory(input: {
    kind: string
    content: string
    source: string
    agentType?: string
    status?: string
    projectId?: number | null
    tags?: string[]
    scope?: 'global' | 'project'
    locked?: boolean
    tier?: MemoryTier
    topicKey?: string | null
    supersedesId?: number | null
    sourceSessionId?: number | null
    curationBatchId?: number | null
  }): { id: number; deduped?: boolean; supersededIds?: number[] }
  saveHandoff(input: HandoffInput): { id: number; uid: string }
}

export interface IngestDeps {
  sqlite: Database.Database
  getSummarizer: () => SummarizerProvider | null
  /** 本机设备 id(同步用);缺省 'local' 保留单机语义与测试替身 */
  getDeviceId?: () => string
  /**
   * 其余可用 provider(按注册顺序)。首个 provider(通常是 LLM)调用失败时
   * 继续尝试下一个(规则摘要器)—— 铁律 3 的「LLM 不可用时自动降级回规则」
   * 过去只覆盖「未配置」,「配置了但调用失败」会直接落到最粗糙的 fallbackTitle。
   */
  getFallbackSummarizers?: () => SummarizerProvider[]
  onIngest: (sessionIds: number[]) => void
}

/**
 * Newest message timestamp, in epoch seconds — the "last conversation time".
 *
 * `ts` of 0 is treated as absent, not as a real epoch: some adapters hand back
 * a 0 for a missing field, and storing it would (a) suppress the ended_at
 * fallback and (b) render as 1970 everywhere.
 */
function latestMessageTs(s: RawSession): number | null {
  let max: number | null = null
  for (const m of s.messages) {
    const ts = m.ts ?? 0
    if (ts > 0 && (max == null || ts > max)) max = ts
  }
  return max
}

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max)}…` : t
}

function fallbackTitle(s: RawSession): string {
  // 首条 harness 注入(# Environment 系统上下文)不是用户说的话,拿它当标题
  // 会产出「# Environment You have been invoked…」这种废标题;先找真实输入
  const firstUser = firstRealUserMessage(s.messages) ?? ''
  return clip(firstLine(firstUser) || s.externalId, 80)
}

function firstLine(text: string): string {
  return text.split('\n').find((l) => l.trim().length > 0)?.trim() ?? ''
}

export function createIngestService(deps: IngestDeps): IngestService {
  const { sqlite, getSummarizer, getFallbackSummarizers, onIngest } = deps
  const deviceIdOf = (): string => deps.getDeviceId?.() ?? 'local'
  const now = () => Date.now()
  // serializes concurrent ingest invocations across their await boundaries
  let ingestRunning: Promise<void> | null = null

  // Windows 盘符/UNC 路径大小写不敏感;POSIX 路径保持区分大小写
  const stmtProjectFindNocase = sqlite.prepare('SELECT id FROM projects WHERE path = ? COLLATE NOCASE')
  const stmtProjectFindExact = sqlite.prepare('SELECT id FROM projects WHERE path = ?')
  const findProjectRow = (canonical: string): { id: number } | undefined => {
    const nocase =
      isWindowsProjectPath(canonical) || (process.platform === 'win32' && !canonical.startsWith('/'))
    return (nocase ? stmtProjectFindNocase.get(canonical) : stmtProjectFindExact.get(canonical)) as
      | { id: number }
      | undefined
  }
  const stmtProjectIns = sqlite.prepare(
    'INSERT INTO projects (path, name, updated_at, device_id) VALUES (?, ?, ?, ?)'
  )
  const stmtProjectAdopt = sqlite.prepare(
    'UPDATE projects SET path = ?, name = ?, updated_at = ? WHERE id = ?'
  )
  const stmtProjectCandidates = sqlite.prepare(
    'SELECT id, path, name FROM projects WHERE deleted = 0 AND path IS NOT NULL AND path != ?'
  )
  const stmtSessionsRecwd = sqlite.prepare(
    'UPDATE sessions SET cwd = ?, project_id = ?, updated_at = ? WHERE cwd = ? AND deleted = 0'
  )
  const stmtSessionFind = sqlite.prepare(
    `SELECT id, content_hash, title_locked, title, cwd, project_id, summary, last_message_at,
            ended_at, is_subagent, parent_external_id, parent_session_id, archived
     FROM sessions WHERE agent_type = ? AND external_id = ?`
  )
  const stmtSessionIns = sqlite.prepare(`
    INSERT INTO sessions (agent_type, external_id, project_id, cwd, started_at, ended_at,
                          last_message_at, title, summary, raw_path, content_hash,
                          message_count, tool_call_count, updated_at, device_id,
                          is_subagent, parent_external_id, archived)
    VALUES (@agent_type, @external_id, @project_id, @cwd, @started_at, @ended_at,
            @last_message_at, @title, @summary, @raw_path, @content_hash,
            @message_count, @tool_call_count, @updated_at, @device_id,
            @is_subagent, @parent_external_id, @archived)
  `)
  const stmtSessionUpdate = sqlite.prepare(`
    UPDATE sessions SET project_id = @project_id, cwd = @cwd, started_at = @started_at,
      ended_at = @ended_at, last_message_at = @last_message_at, title = @title, summary = @summary,
      content_hash = @content_hash, message_count = @message_count, tool_call_count = @tool_call_count,
      updated_at = @updated_at, raw_path = COALESCE(@raw_path, raw_path),
      is_subagent = @is_subagent, parent_external_id = @parent_external_id,
      parent_session_id = @parent_session_id,
      archived = MAX(archived, @archived)
    WHERE id = @id
  `)
  // 父会话可能比子会话晚入库(首次全量导入、或父会话先被删再恢复),
  // 所以每次入库后做一次廉价回填 —— (agent_type, external_id) 有唯一索引。
  const stmtReconcileParents = sqlite.prepare(`
    UPDATE sessions
       SET parent_session_id = (
             SELECT p.id FROM sessions p
              WHERE p.agent_type = sessions.agent_type
                AND p.external_id = sessions.parent_external_id
                AND p.deleted = 0
              LIMIT 1)
     WHERE is_subagent = 1 AND parent_session_id IS NULL AND parent_external_id IS NOT NULL
  `)
  // hash unchanged: only project/cwd/title/last_message_at/ended_at may still need a refresh
  const stmtSessionMeta = sqlite.prepare(`
    UPDATE sessions SET project_id = @project_id, cwd = @cwd, title = @title,
      last_message_at = @last_message_at, ended_at = @ended_at, updated_at = @updated_at,
      is_subagent = @is_subagent, parent_external_id = @parent_external_id,
      parent_session_id = @parent_session_id,
      archived = @archived
    WHERE id = @id
  `)
  // message-level diff: compare the stored prefix against the freshly parsed
  // session and only rewrite the tail that actually changed. A long session
  // appending one message used to delete+reinsert every row (and every FTS
  // trigram entry) — measured at ~1.4 s for a 7.3k-message session.
  const stmtMsgCount = sqlite.prepare('SELECT count(*) AS n FROM session_messages WHERE session_id = ?')
  const stmtMsgIter = sqlite.prepare(
    'SELECT id, seq, role, content, ts, tool_name, meta FROM session_messages WHERE session_id = ? ORDER BY seq'
  )
  const stmtMsgTailIds = sqlite.prepare(
    'SELECT id FROM session_messages WHERE session_id = ? AND seq >= ? ORDER BY seq'
  )
  const stmtMsgDelTail = sqlite.prepare(
    'DELETE FROM session_messages WHERE session_id = ? AND seq >= ?'
  )
  const stmtMsgIns = sqlite.prepare(`
    INSERT INTO session_messages (session_id, seq, role, content, ts, tool_name, meta, updated_at, device_id)
    VALUES (@session_id, @seq, @role, @content, @ts, @tool_name, @meta, @updated_at, @device_id)
  `)
  const stmtFtsSessionDel = sqlite.prepare('DELETE FROM sessions_fts WHERE rowid = ?')
  const stmtFtsSessionIns = sqlite.prepare(
    'INSERT INTO sessions_fts (rowid, title, summary) VALUES (?, ?, ?)'
  )
  const stmtFtsMsgDel = sqlite.prepare('DELETE FROM messages_fts WHERE rowid = ?')
  const stmtFtsMsgIns = sqlite.prepare('INSERT INTO messages_fts (rowid, content) VALUES (?, ?)')

  const pathExists = (p: string): boolean => {
    try {
      return fs.existsSync(p)
    } catch {
      return false
    }
  }
  const pathDirname = (p: string): string => (isWindowsProjectPath(p) ? path.win32.dirname(p) : path.posix.dirname(p))
  const pathBasename = (p: string): string => (isWindowsProjectPath(p) ? path.win32.basename(p) : path.posix.basename(p))
  const sameDir = (a: string, b: string): boolean => {
    try {
      return projectPathKey(pathDirname(a)) === projectPathKey(pathDirname(b))
    } catch {
      return false
    }
  }

  /**
   * Resolve cwd → project row. A folder rename/move leaves the old row with a
   * path that no longer exists; when exactly one such orphan shares the new
   * path's parent (or its display name), adopt that row instead of forking a
   * duplicate project group, and re-point every session still on the old path.
   */
  const ensureProject = (cwd?: string): number | null => {
    if (!cwd) return null
    // 项目身份 = 归一后的路径(分隔符/大小写/尾斜杠),否则同一目录会被
    // `H:\x` 与 `H:/x` 拆成两个项目(2026-11-23 测试报告 P2-5)
    const canonical = canonicalProjectPath(cwd)
    const existing = findProjectRow(canonical)
    if (existing) return existing.id
    const name = pathBasename(canonical) || canonical
    const candidates = (stmtProjectCandidates.all(canonical) as Array<{ id: number; path: string; name: string }>).filter(
      (p) => sameDir(p.path, canonical)
    )
    const orphans = candidates.filter((p) => !pathExists(p.path))
    const adopt = orphans.find((p) => p.name === name) ?? (orphans.length === 1 ? orphans[0] : undefined)
    if (adopt) {
      stmtProjectAdopt.run(canonical, name, now(), adopt.id)
      stmtSessionsRecwd.run(canonical, adopt.id, now(), adopt.path)
      return adopt.id
    }
    return Number(
      (stmtProjectIns.run(canonical, name, now(), deviceIdOf()) as { lastInsertRowid: number | bigint })
        .lastInsertRowid
    )
  }

  /** 超时返回 null(调用方降级);不负责取消 provider 自己的请求 */
  async function withinBudget<T>(p: Promise<T> | T, ms: number): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        Promise.resolve(p),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), ms)
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  const summarizeSession = async (
    s: RawSession
  ): Promise<{ title: string; summary: string }> => {
    // adapter-supplied titles are authoritative, and zero-message sessions
    // (e.g. Claude Desktop metadata) have nothing to summarize — no LLM spend
    if (s.title || s.messages.length === 0) {
      return { title: s.title ?? fallbackTitle(s), summary: '' }
    }
    /**
     * 内容没变时沿用库里已有的标题/摘要。
     *
     * 过去这里对**所有**无标题会话都调一次 LLM:claudecode 一次扫描 108 条里
     * 94 条会被「重新总结」,LLM 每次给的标题还不一样 → 94 次 update + 94 次
     * 联网,新会话的入库排在它们后面,用户看到的就是「点了扫描一直转」。
     * 会话消息哈希没变就没有重新总结的理由;用户改名(title_locked)也由
     * ingestOne 保留。
     */
    const existing = stmtSessionFind.get(s.agentType, s.externalId) as
      | { title: string | null; summary: string | null; content_hash: string }
      | undefined
    if (
      existing?.title &&
      (existing.content_hash === hashSession(s) ||
        existing.content_hash === hashSession(s, { ignoreThinking: true }))
    ) {
      return { title: existing.title, summary: existing.summary ?? '' }
    }
    // 逐个可用 provider 尝试:LLM 配置了但调用失败/超时,继续用规则摘要器。
    // 只试第一个会让「LLM 端点连不上」这种最常见的故障形态退化成空摘要
    // (content_hash 不变后也不再补总结,损失是永久的)。
    const candidates: SummarizerProvider[] = []
    const primary = getSummarizer()
    if (primary) candidates.push(primary)
    for (const p of getFallbackSummarizers?.() ?? []) {
      if (!candidates.includes(p)) candidates.push(p)
    }
    for (const provider of candidates) {
      try {
        const out = await withinBudget(
          provider.summarize({
            agentType: s.agentType,
            cwd: s.cwd,
            // 思考过程不进摘要素材(与 agent 读侧同口径:摘要只看对话正文与工具)
            messages: s.messages.filter((m) => m.role !== 'thinking'),
            currentTitle: s.title
          }),
          SUMMARY_BUDGET_MS
        )
        if (out) return out
        console.warn(`[core-schema] summarizer "${provider.id}" 超时或无结果,尝试下一个`)
      } catch (err) {
        console.error(`[core-schema] summarizer "${provider.id}" 失败,尝试下一个`, err)
      }
    }
    return { title: s.title ?? fallbackTitle(s), summary: '' }
  }

  const ingestOne = (
    s: RawSession,
    summary: { title: string; summary: string }
  ): { outcome: 'imported' | 'updated' | 'skipped'; id?: number } => {
    const contentHash = hashSession(s)
    const existing = stmtSessionFind.get(s.agentType, s.externalId) as
      | {
          id: number
          content_hash: string
          title_locked: number
          title: string | null
          cwd: string | null
          project_id: number | null
          summary: string | null
          last_message_at: number | null
          ended_at: number | null
          is_subagent: number
          parent_external_id: string | null
          parent_session_id: number | null
          archived: number
        }
      | undefined

    // 子会话标记(源库标注)。老库升级后这一列是默认 0,内容哈希又没变,
    // 所以下面「哈希相同」的早退里也要比对它,否则历史子会话永远不会被标上。
    const isSubagent = s.isSubagent ? 1 : 0
    const parentExternalId = s.isSubagent ? (s.parentExternalId ?? null) : null
    // 若不再是子代理或父 external_id 变了,先清掉旧的 parent_session_id,交由 reconcile 重建
    const keepParentSessionId =
      existing &&
      isSubagent === 1 &&
      parentExternalId != null &&
      parentExternalId === (existing.parent_external_id ?? null)
        ? existing.parent_session_id
        : null
    // 归档语义是**单调**的:源只能把它置 1(源库里用户归档了它);
    // 取消归档只能由用户在 MemorySQL 里做 —— 不然每次重扫都会翻回去。
    const archived = s.archived ? 1 : 0

    // a user-renamed title survives re-ingest (auto summaries never clobber it)
    const lockedTitle =
      existing?.title_locked && existing.title ? existing.title : undefined
    const nextTitle = lockedTitle ?? summary.title

    // trust the adapter's cwd only when it points at something real — a
    // renamed-away folder must not clobber a project we just re-homed
    // 先归一(cwd 进库前就统一分隔符,避免同一目录裂成两个项目)
    const incomingCwd = s.cwd != null && s.cwd.trim() !== '' ? canonicalProjectPath(s.cwd) : null
    const effectiveCwd =
      incomingCwd != null && (pathExists(incomingCwd) || !existing?.cwd)
        ? incomingCwd
        : (existing?.cwd ?? incomingCwd)

    if (existing && existing.content_hash === contentHash) {
      // messages unchanged — title/cwd/project may still have moved
      const nextProjectId = ensureProject(effectiveCwd ?? undefined)
      const needTitle = nextTitle !== existing.title
      const needCwd = effectiveCwd !== existing.cwd
      const needProject = nextProjectId !== existing.project_id
      // content_hash covers only role+content, so an adapter that reports a
      // newer activity time for identical messages (Claude Desktop metadata:
      // no messages at all, endedAt = the file's lastActivityAt) would never
      // refresh last_message_at here. Keep it monotonic and refresh it too.
      const lastMessageAt = latestMessageTs(s) ?? s.endedAt ?? null
      const needLast = lastMessageAt != null && lastMessageAt > (existing.last_message_at ?? 0)
      // ended_at 同理:内容没变但会话又被打开过(适配器报了更晚的结束时间)。
      // 这条分支过去只刷新 last_message_at,ended_at 会一直停在第一次入库时的值
      // (同步合并的同一分支也是,见 sync-merge.ts)。
      const endedAt = s.endedAt ?? null
      const needEnded = endedAt != null && endedAt > (existing.ended_at ?? 0)
      const needSub =
        isSubagent !== existing.is_subagent ||
        parentExternalId !== (existing.parent_external_id ?? null) ||
        keepParentSessionId !== existing.parent_session_id
      // 归档只升不降(MAX),所以仅当源标记了归档且本地还是 0 时才算"需要动"
      const needArch = archived === 1 && existing.archived === 0
      if (!needTitle && !needCwd && !needProject && !needLast && !needEnded && !needSub && !needArch) {
        return { outcome: 'skipped' }
      }
      stmtSessionMeta.run({
        id: existing.id,
        project_id: nextProjectId,
        cwd: effectiveCwd,
        title: nextTitle,
        last_message_at: needLast ? lastMessageAt : existing.last_message_at,
        ended_at: needEnded ? endedAt : existing.ended_at,
        updated_at: now(),
        is_subagent: isSubagent,
        parent_external_id: parentExternalId,
        parent_session_id: keepParentSessionId,
        archived: needArch ? 1 : existing.archived
      })
      if (needTitle) {
        stmtFtsSessionDel.run(existing.id)
        stmtFtsSessionIns.run(existing.id, nextTitle, existing.summary ?? '')
      }
      stmtReconcileParents.run()
      return { outcome: 'updated', id: existing.id }
    }

    const projectId = ensureProject(effectiveCwd ?? undefined)
    const { title, summary: summaryText } = { title: nextTitle, summary: summary.summary }
    const toolCalls = s.messages.filter((m) => m.role === 'tool').length
    const counts = {
      // 与 session_messages 行数/详情页 total 一致(thinking 也是入库的行);
      // 读侧(MCP/搜索/摘要)另外过滤 thinking,不受这个计数影响
      message_count: s.messages.length,
      tool_call_count: toolCalls
    }
    // "last conversation time" = newest message timestamp; adapters that
    // report no per-message ts fall back to the session's ended_at
    const lastMessageAt = latestMessageTs(s) ?? s.endedAt ?? null

    if (existing) {
      const sessionId = existing.id
      const tx = sqlite.transaction(() => {
        stmtSessionUpdate.run({
          id: sessionId,
          project_id: projectId,
          cwd: effectiveCwd,
          started_at: s.startedAt ?? null,
          ended_at: s.endedAt ?? null,
          last_message_at: lastMessageAt,
          title,
          summary: summaryText,
          content_hash: contentHash,
          raw_path: s.rawPath ?? null,
          is_subagent: isSubagent,
          parent_external_id: parentExternalId,
          parent_session_id: keepParentSessionId,
          archived,
          ...counts,
          updated_at: now()
        })
        syncMessages(sessionId, s)
        syncArtifacts(sessionId, s)
        stmtFtsSessionDel.run(sessionId)
        stmtFtsSessionIns.run(sessionId, title, summaryText)
      })
      tx()
      stmtReconcileParents.run()
      return { outcome: 'updated', id: sessionId }
    }

    let newId = 0
    const tx = sqlite.transaction(() => {
      newId = Number(
        (stmtSessionIns.run({
          agent_type: s.agentType,
          external_id: s.externalId,
          project_id: projectId,
          cwd: effectiveCwd,
          started_at: s.startedAt ?? null,
          ended_at: s.endedAt ?? null,
          last_message_at: lastMessageAt,
          title,
          summary: summaryText,
          raw_path: s.rawPath ?? null,
          content_hash: contentHash,
          ...counts,
          updated_at: now(),
          device_id: deviceIdOf(),
          is_subagent: isSubagent,
          parent_external_id: parentExternalId,
          archived
        }) as { lastInsertRowid: number | bigint }).lastInsertRowid
      )
      insertMessages(newId, s)
      syncArtifacts(newId, s)
      stmtFtsSessionIns.run(newId, title, summaryText)
    })
    tx()
    stmtReconcileParents.run()
    return { outcome: 'imported', id: newId }
  }

  interface StoredMessage {
    id: number
    seq: number
    role: string
    content: string
    ts: number | null
    tool_name: string | null
    meta: string | null
  }

  /** Field-for-field comparison against what insertMessages would have stored. */
  function sameMessage(row: StoredMessage, m: RawMessage, expectedSeq: number): boolean {
    return (
      row.seq === expectedSeq &&
      row.role === m.role &&
      row.content === cap(m.content) &&
      (row.ts ?? null) === (m.ts ?? null) &&
      (row.tool_name ?? null) === (m.toolName ?? null) &&
      (row.meta ?? null) === (m.meta ? JSON.stringify(m.meta) : null)
    )
  }

  /**
   * Rewrite only the messages that changed.
   *
   * Adapters re-parse the whole source file, so the overwhelmingly common case
   * is "old messages are a prefix of the new ones". Walk the stored rows in
   * `seq` order, stop at the first mismatch, and delete + reinsert from there.
   * Appending one message to a 7.3k-message session therefore touches one row
   * instead of deleting and re-inserting 7.3k rows (FTS trigram maintenance was
   * 94% of the old cost).
   */
  function syncMessages(sessionId: number, s: RawSession): void {
    const oldCount = (stmtMsgCount.get(sessionId) as { n: number }).n
    let keep = 0
    for (const row of stmtMsgIter.iterate(sessionId) as IterableIterator<StoredMessage>) {
      if (keep >= s.messages.length) break
      if (!sameMessage(row, s.messages[keep], keep)) break
      keep++
    }
    if (keep === oldCount && keep === s.messages.length) return
    if (keep < oldCount) {
      for (const r of stmtMsgTailIds.all(sessionId, keep) as Array<{ id: number }>) {
        stmtFtsMsgDel.run(r.id)
      }
      stmtMsgDelTail.run(sessionId, keep)
    }
    insertMessages(sessionId, s, keep)
  }

  function insertMessages(sessionId: number, s: RawSession, from = 0): void {
    for (let seq = from; seq < s.messages.length; seq++) {
      const m = s.messages[seq]
      const res = stmtMsgIns.run({
        session_id: sessionId,
        seq,
        role: m.role,
        content: cap(m.content),
        ts: m.ts ?? null,
        tool_name: m.toolName ?? null,
        meta: m.meta ? JSON.stringify(m.meta) : null,
        updated_at: now(),
        device_id: deviceIdOf()
      }) as { lastInsertRowid: number | bigint }
      // index meaningful content only; skip empty/tool-argument noise bodies
      // and thinking(模型思考过程不参与 messages_fts —— 搜索口径不变)
      if (m.content.trim().length > 0 && m.role !== 'thinking') {
        stmtFtsMsgIns.run(Number(res.lastInsertRowid), cap(m.content))
      }
    }
  }

  const ingestTx = sqlite.transaction(
    (sessions: RawSession[], summaries: Array<{ title: string; summary: string }>) => {
      const result: IngestResult = { scanned: 0, imported: 0, updated: 0, skipped: 0, sessionIds: [] }
      for (let i = 0; i < sessions.length; i++) {
        result.scanned++
        const { outcome, id } = ingestOne(sessions[i], summaries[i])
        if (outcome !== 'skipped' && id !== undefined) result.sessionIds.push(id)
        if (outcome === 'imported') result.imported++
        else if (outcome === 'updated') result.updated++
        else result.skipped++
      }
      return result
    }
  )

  const hasTable = (name: string): boolean =>
    Boolean(sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(name))
  const memCols = new Set(
    (sqlite.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).map((c) => c.name)
  )
  const hasTier = memCols.has('tier')
  const hasArtifacts = hasTable('session_artifacts')
  const hasHandoffs = hasTable('project_handoffs')

  const stmtArtifactDel = hasArtifacts
    ? sqlite.prepare('DELETE FROM session_artifacts WHERE session_id = ?')
    : null
  const stmtArtifactUpsert = hasArtifacts
    ? sqlite.prepare(
        `INSERT INTO session_artifacts (session_id, path, basename, action, tool_name, seq, updated_at, device_id, deleted)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT(session_id, path) DO UPDATE SET
           basename = excluded.basename,
           action = excluded.action,
           tool_name = excluded.tool_name,
           seq = excluded.seq,
           updated_at = excluded.updated_at,
           device_id = excluded.device_id,
           deleted = 0`
      )
    : null

  function syncArtifacts(sessionId: number, s: RawSession): void {
    if (!stmtArtifactDel || !stmtArtifactUpsert) return
    const items = extractArtifactsFromMessages(s.messages)
    stmtArtifactDel.run(sessionId)
    if (items.length === 0) return
    const ts = now()
    const dev = deviceIdOf()
    for (const a of items) {
      stmtArtifactUpsert.run(sessionId, a.path, a.basename, a.action, a.toolName, a.seq, ts, dev)
    }
  }

  function inferDefaultTier(input: {
    tier?: MemoryTier
    kind: string
    source: string
    locked?: boolean
  }): MemoryTier {
    if (input.tier === 'core' || input.tier === 'recall') return input.tier
    if (
      input.locked ||
      input.source === 'manual' ||
      input.source === 'agent:mcp' ||
      input.source.startsWith('hermes:') ||
      input.kind === 'persona' ||
      input.kind === 'preference'
    ) {
      return 'core'
    }
    return 'recall'
  }

  // deleted rows stay found: user deletion must not be resurrected by a re-import
  const memoryFind = sqlite.prepare('SELECT id, content, deleted FROM memories WHERE source = ?')
  // 同内容去重(同 kind / scope / project;已归档/退休的不算重复,便于重新记一条)
  const memoryFindDuplicate = sqlite.prepare(
    hasTier
      ? `SELECT id, tier, locked FROM memories
          WHERE deleted = 0 AND status = 'active' AND kind = ? AND content = ?
            AND IFNULL(project_id, -1) = IFNULL(?, -1) AND scope = ?
          LIMIT 1`
      : `SELECT id, 'recall' AS tier, locked FROM memories
          WHERE deleted = 0 AND status != 'retired' AND kind = ? AND content = ?
            AND IFNULL(project_id, -1) = IFNULL(?, -1) AND scope = ?
          LIMIT 1`
  )
  const memoryFindByTopic = hasTier
    ? sqlite.prepare(
        `SELECT id, kind, content, tier, locked FROM memories
          WHERE deleted = 0 AND status = 'active' AND scope = ?
            AND IFNULL(project_id, -1) = IFNULL(?, -1) AND topic_key = ?`
      )
    : null
  const memorySupersedeStmt = hasTier
    ? sqlite.prepare(
        `UPDATE memories
            SET status = 'retired', superseded_by = ?, updated_at = ?
          WHERE id = ? AND deleted = 0 AND status = 'active'`
      )
    : null
  const memoryPromoteStmt = hasTier
    ? sqlite.prepare(
        `UPDATE memories
            SET tier = ?, locked = CASE WHEN ? = 1 THEN 1 ELSE locked END,
                topic_key = COALESCE(?, topic_key), updated_at = ?
          WHERE id = ? AND deleted = 0`
      )
    : null

  const memoryIns = hasTier
    ? sqlite.prepare(
        `INSERT INTO memories
           (kind, content, source, source_session_id, updated_at, device_id, agent_type, status, tags,
            project_id, scope, locked, tier, topic_key, curation_batch_id, memory_uid)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
    : sqlite.prepare(
        `INSERT INTO memories
           (kind, content, source, updated_at, device_id, agent_type, status, tags, project_id, scope, locked)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
  const memoryUpdate = hasTier
    ? sqlite.prepare(
        'UPDATE memories SET kind = ?, content = ?, agent_type = ?, tier = COALESCE(?, tier), topic_key = COALESCE(?, topic_key), updated_at = ? WHERE id = ?'
      )
    : sqlite.prepare(
        'UPDATE memories SET kind = ?, content = ?, agent_type = ?, updated_at = ? WHERE id = ?'
      )

  function insertMemoryRow(input: {
    kind: string
    content: string
    source: string
    agentType?: string
    status?: string
    tags?: string[]
    projectId?: number | null
    scope?: string
    locked?: boolean
    tier?: MemoryTier
    topicKey?: string | null
    sourceSessionId?: number | null
    curationBatchId?: number | null
  }): number {
    const scope = input.scope ?? (input.projectId != null ? 'project' : 'global')
    const tier = inferDefaultTier(input)
    const topicKey = normalizeTopicKey(input.topicKey)
    // Legacy compatibility: normalize deprecated 'candidate' to 'active' in v11+
    const status = hasTier && input.status === 'candidate' ? 'active' : (input.status ?? 'active')
    if (hasTier) {
      return Number(
        (
          memoryIns.run(
            input.kind,
            input.content,
            input.source,
            input.sourceSessionId ?? null,
            now(),
            deviceIdOf(),
            input.agentType ?? null,
            status,
            input.tags && input.tags.length > 0 ? JSON.stringify(input.tags.slice(0, 10)) : null,
            input.projectId ?? null,
            scope,
            input.locked ? 1 : 0,
            tier,
            topicKey,
            input.curationBatchId ?? null,
            crypto.randomUUID()
          ) as { lastInsertRowid: number | bigint }
        ).lastInsertRowid
      )
    }
    return Number(
      (memoryIns.run(
        input.kind,
        input.content,
        input.source,
        now(),
        deviceIdOf(),
        input.agentType ?? null,
        status,
        input.tags && input.tags.length > 0 ? JSON.stringify(input.tags.slice(0, 10)) : null,
        input.projectId ?? null,
        scope,
        input.locked ? 1 : 0
      ) as {
        lastInsertRowid: number | bigint
      }).lastInsertRowid
    )
  }

  return {
    async ingestSessions(sessions: RawSession[]): Promise<IngestResult> {
      while (ingestRunning) await ingestRunning
      let resolveLock: () => void = () => {}
      ingestRunning = new Promise<void>((r) => (resolveLock = r))
      try {
        const summaries: Array<{ title: string; summary: string }> = []
        for (const s of sessions) summaries.push(await summarizeSession(s))
        const res = ingestTx(sessions, summaries)
        if (res.imported + res.updated > 0) onIngest(res.sessionIds)
        return res
      } finally {
        resolveLock()
        ingestRunning = null
      }
    },

    upsertMemory(input): { id: number; changed: boolean } {
      const rows = memoryFind.all(input.source) as Array<{ id: number; content: string; deleted: number }>
      const live = rows.filter((r) => !r.deleted)
      if (live.length === 0) {
        if (rows.length > 0) return { id: rows[0].id, changed: false } // tombstone wins
        return { id: insertMemoryRow(input), changed: true }
      }
      if (live.length === 1) {
        const existing = live[0]
        if (existing.content === input.content) return { id: existing.id, changed: false }
        if (hasTier) {
          memoryUpdate.run(
            input.kind,
            input.content,
            input.agentType ?? null,
            input.tier ?? null,
            normalizeTopicKey(input.topicKey),
            now(),
            existing.id
          )
        } else {
          memoryUpdate.run(input.kind, input.content, input.agentType ?? null, now(), existing.id)
        }
        return { id: existing.id, changed: true }
      }
      const same = live.find((r) => r.content === input.content)
      if (same) return { id: same.id, changed: false }
      return { id: insertMemoryRow(input), changed: true }
    },

    addMemory(input): { id: number; deduped?: boolean; supersededIds?: number[] } {
      const MEMORY_CAP = 4000
      const content =
        input.content.length > MEMORY_CAP
          ? `${input.content.slice(0, MEMORY_CAP)}\n…[truncated]`
          : input.content
      const scope = input.scope ?? (input.projectId != null ? 'project' : 'global')
      const projectId = scope === 'global' ? null : (input.projectId ?? null)
      const tier = inferDefaultTier(input)
      const topicKey = normalizeTopicKey(input.topicKey)

      const dup = memoryFindDuplicate.get(input.kind, content, projectId, scope) as
        | { id: number; tier: string; locked: number }
        | undefined
      if (dup) {
        if (
          memoryPromoteStmt &&
          ((tier === 'core' && dup.tier !== 'core') || (input.locked && !dup.locked) || topicKey)
        ) {
          memoryPromoteStmt.run(
            tier === 'core' ? 'core' : dup.tier,
            input.locked ? 1 : 0,
            topicKey,
            now(),
            dup.id
          )
        }
        return { id: dup.id, deduped: true }
      }

      const addTx = sqlite.transaction(() => {
        const toSupersede = new Set<number>()
        if (hasTier && input.supersedesId && input.supersedesId > 0) {
          const target = sqlite
            .prepare(
              `SELECT id, locked, source FROM memories
                WHERE id = ? AND deleted = 0 AND status = 'active'
                  AND scope = ? AND IFNULL(project_id, -1) = IFNULL(?, -1)`
            )
            .get(input.supersedesId, scope, projectId) as
            | { id: number; locked: number; source: string | null }
            | undefined
          if (target) toSupersede.add(target.id)
        }
        if (hasTier && topicKey && memoryFindByTopic) {
          const topicRows = memoryFindByTopic.all(scope, projectId, topicKey) as Array<{
            id: number
            kind: string
            content: string
            tier: string
            locked: number
          }>
          for (const tr of topicRows) {
            // Auto-curator does not supersede user-locked memories via topic_key;
            // explicit user/MCP writes can evolve their own topic slot.
            const isAutoCurator = input.source.startsWith('llm-curator')
            if (isAutoCurator && tr.locked === 1) continue
            toSupersede.add(tr.id)
          }
        }

        const newId = insertMemoryRow({
          ...input,
          content,
          scope,
          projectId,
          tier,
          topicKey
        })
        const supersededIds: number[] = []
        if (memorySupersedeStmt && toSupersede.size > 0) {
          const ts = now()
          for (const oldId of toSupersede) {
            if (oldId === newId) continue
            const r = memorySupersedeStmt.run(newId, ts, oldId)
            if (r.changes > 0) supersededIds.push(oldId)
          }
        }
        return { id: newId, ...(supersededIds.length > 0 ? { supersededIds } : {}) }
      })
      return addTx()
    },

    saveHandoff(input: HandoffInput): { id: number; uid: string } {
      const done = input.done.trim().slice(0, 3000)
      if (!done) throw new Error('handoff done 不能为空')
      if (!hasHandoffs) {
        const fallback = this.addMemory({
          kind: 'fact',
          content: `[进度] ${done}`,
          source: input.source ?? 'agent:mcp:log_progress',
          agentType: input.agentType ?? undefined,
          projectId: input.projectId,
          scope: input.projectId != null ? 'project' : 'global',
          tier: 'core'
        })
        return { id: fallback.id, uid: `legacy-${fallback.id}` }
      }
      const uid = crypto.randomUUID()
      const ts = now()
      const files =
        input.touchedFiles && input.touchedFiles.length > 0
          ? JSON.stringify(input.touchedFiles.map((f) => f.trim()).filter(Boolean).slice(0, 30))
          : null
      const res = sqlite
        .prepare(
          `INSERT INTO project_handoffs
             (handoff_uid, project_id, project_hint, done, next_steps, blockers, touched_files,
              agent_type, source, source_session_id, created_at, updated_at, device_id, deleted)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
        )
        .run(
          uid,
          input.projectId ?? null,
          input.projectHint?.trim() || null,
          done,
          input.nextSteps?.trim().slice(0, 2000) || null,
          input.blockers?.trim().slice(0, 2000) || null,
          files,
          input.agentType?.trim() || null,
          input.source ?? 'agent:mcp',
          input.sourceSessionId ?? null,
          ts,
          ts,
          deviceIdOf()
        ) as { lastInsertRowid: number | bigint }
      return { id: Number(res.lastInsertRowid), uid }
    }
  }
}
