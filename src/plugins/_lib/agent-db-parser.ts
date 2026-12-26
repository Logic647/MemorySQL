import type { RawMessage, RawSession } from '../../shared/types'
import { openForeignDb, ForeignDbOpenError } from '../../main/core/sqlite-ro.ts'

/**
 * opencode-lineage agents (opencode itself and its forks — ZCode CLI among
 * them) keep sessions in a SQLite store. Three layouts exist, and a store can
 * hold MORE THAN ONE of them at a time:
 *
 * legacy (zcode, mimocode, opencode ≤1.x):
 *   session(id, directory, title, time_created, time_updated)
 *   message(id, session_id, data JSON {role, time:{created}, …})
 *   part(id, message_id, data JSON {type: text|tool|reasoning|step-finish…})
 *
 * v2 inline (opencode 2.0 – 2.3, 2026-09): `session` is gone — replaced by
 *   session_v2(id, directory, title, time_created, time_updated, project_id…)
 *   session_message(id, session_id, type 'user'|'assistant'|…, seq, data JSON)
 * where the parts moved INSIDE the message data: assistant rows carry a
 * `content` array ({type: text|tool|reasoning}, tool parts as {name, state}),
 * user rows carry a plain `text`.
 *
 * v2 split (opencode ≥2.4, migration 20261029002625_session_part): the default
 * write path puts EACH assistant part in its own `session_part` row
 * (message_id, ordinal, type, data JSON) and empties `data.content` — reading
 * only `session_message` yields assistant turns with no text and no tool calls.
 * On upgrade from ≤1.x the legacy `session`/`message`/`part` tables are left in
 * place next to the new ones, so "legacy first" detection alone would keep
 * reading the frozen history and never see a new session.
 *
 * `directory` is the session cwd — the only reliable source for project
 * grouping. The db is normally locked by the running agent — openForeignDb
 * snapshots it. Layouts are detected per open and every one present is read
 * (deduped by session id, most messages wins); a store with none yields []
 * instead of throwing.
 */
interface SessionRow {
  id: string
  directory: string | null
  title: string | null
  time_created: number
  time_updated: number
  /** 子会话线索(列是否存在按 store 探测,见 sessionColumns) */
  parent_id?: string | null
  task_type?: string | null
  agent?: string | null
  /** 归档标记(opencode 系表里有;不存在时不导入归档语义) */
  time_archived?: number | null
}
interface MessageRow {
  id: string
  session_id: string
  data: string
}
interface V2MessageRow extends MessageRow {
  type: string
}
interface PartRow {
  id: string
  message_id: string
  data: string
}

type Db = ReturnType<typeof openForeignDb>['db']

function epoch(ms: unknown): number | undefined {
  return typeof ms === 'number' && Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined
}

/** content part shape — union of legacy part rows and v2 in-data content */
interface ContentPart {
  type?: unknown
  text?: unknown
  thinking?: unknown
  tool?: unknown
  name?: unknown
  state?: { input?: unknown }
}

/** role + message data (+ parts when the layout keeps them separate) → 0..n raw messages */
function messageToRaw(messageData: string, parts: PartRow[], forcedRole?: string): RawMessage[] {
  let role = ''
  let created: number | undefined
  let j: { time?: { created?: unknown }; text?: unknown; content?: unknown }
  try {
    j = JSON.parse(messageData) as typeof j
    if (forcedRole != null) role = forcedRole
    else if (typeof (j as { role?: unknown }).role === 'string') role = (j as { role: string }).role
    created = epoch(j.time?.created)
  } catch {
    return []
  }
  if (role !== 'user' && role !== 'assistant') return []

  const out: RawMessage[] = []
  let text = ''
  /** 思考/推理过程(只给界面折叠展示;读侧 MCP/摘要/FTS 会跳过 thinking) */
  const thinkings: string[] = []
  const eatPart = (pd: ContentPart): void => {
    if (pd.type === 'text' && typeof pd.text === 'string' && pd.text.trim()) {
      text += (text ? '\n' : '') + pd.text
    } else if (pd.type === 'reasoning') {
      const think = firstText(
        typeof pd.text === 'string' ? pd.text : undefined,
        typeof pd.thinking === 'string' ? pd.thinking : undefined
      )
      if (think) thinkings.push(think)
    } else if (pd.type === 'tool') {
      // legacy parts name the tool `tool`, v2 content parts name it `name`
      const toolName = typeof pd.tool === 'string' ? pd.tool : typeof pd.name === 'string' ? pd.name : null
      if (toolName) {
        out.push({
          role: 'tool',
          toolName,
          content: JSON.stringify(pd.state?.input ?? {}),
          ts: created
        })
      }
    }
    // step-finish / timeline … carry no displayable turn content
  }
  for (const p of parts) {
    try {
      eatPart(JSON.parse(p.data) as ContentPart)
    } catch {
      continue
    }
  }
  // v2: parts are embedded in the message data — assistant `content` array,
  // plain user `text` (only when the layout has no separate part rows).
  // Separate rows are eaten FIRST, so a row an older build wrote inline after
  // its parts were split reads as `[...parts, ...inline]` — the order the
  // upstream projector itself uses.
  if (Array.isArray(j.content)) {
    for (const c of j.content as ContentPart[]) eatPart(c)
  } else if (parts.length === 0 && typeof j.text === 'string' && j.text.trim()) {
    text = j.text
  }
  if (text.trim()) out.unshift({ role, content: text, ts: created })
  if (thinkings.length > 0) out.unshift({ role: 'thinking', content: thinkings.join('\n'), ts: created })
  return out
}

function firstText(a?: string, b?: string): string {
  const v = (a ?? b ?? '').trim()
  return v
}

/** which of the three layouts this store carries (several can coexist — see the header) */
interface Layouts {
  legacy: boolean
  v2: boolean
  /** `session_part` exists → assistant parts live in their own rows (opencode ≥2.4) */
  splitParts: boolean
}

function detectLayouts(db: Db): Layouts {
  const tables = new Set(
    (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map(
      (r) => r.name
    )
  )
  return {
    legacy: tables.has('session') && tables.has('message') && tables.has('part'),
    v2: tables.has('session_v2') && tables.has('session_message'),
    splitParts: tables.has('session_part')
  }
}

/**
 * 子会话判定所需的列在不同代/不同 fork 里并不一致:
 *   zcode     : session.parent_id + session.task_type('interactive'|'subagent_child'|'workflow_child'|'selection_side_chat')
 *   opencode  : session.parent_id (+ agent='explore' 之类)
 *   session_v2: 可能两者都没有 —— 有就取,没有就当顶层会话
 * 所以先按 PRAGMA 探测列,再拼 SELECT;表名只可能是上面两个常量。
 */
function sessionColumns(db: Db, table: 'session' | 'session_v2'): Set<string> {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
    return new Set(rows.map((r) => r.name))
  } catch {
    return new Set()
  }
}

/** 一次 SELECT 的列清单:基础列 + 探测到的子会话线索列 + 归档列 */
function sessionSelectList(columns: Set<string>): string {
  const extra: string[] = []
  if (columns.has('parent_id')) extra.push('parent_id')
  if (columns.has('task_type')) extra.push('task_type')
  if (columns.has('agent')) extra.push('agent')
  if (columns.has('time_archived')) extra.push('time_archived')
  return ['id', 'directory', 'title', 'time_created', 'time_updated', ...extra].join(', ')
}

/** 某一张会话表的行,按 id / 水位过滤(两个布局共用同一套过滤语义) */
function readSessionRows(db: Db, table: 'session' | 'session_v2', onlySessionId?: string, since?: number | null): SessionRow[] {
  const cols = sessionSelectList(sessionColumns(db, table))
  if (onlySessionId) {
    return db.prepare(`SELECT ${cols} FROM ${table} WHERE id = ?`).all(onlySessionId) as SessionRow[]
  }
  if (since != null && since > 0) {
    return db
      .prepare(`SELECT ${cols} FROM ${table} WHERE time_updated > ? ORDER BY time_updated`)
      .all(since) as SessionRow[]
  }
  return db.prepare(`SELECT ${cols} FROM ${table} ORDER BY time_updated`).all() as SessionRow[]
}

/** 是否子代理/子任务会话(源库标注,不靠猜标题) */
function subagentOf(row: SessionRow): boolean {
  if (typeof row.parent_id === 'string' && row.parent_id.trim() !== '') return true
  const taskType = typeof row.task_type === 'string' ? row.task_type.trim() : ''
  return taskType !== '' && taskType !== 'interactive'
}

/** 源库归档标记(opencode 2.2.6 起 --archived 会把脚本化/CI 会话直接建成归档态) */
function archivedOf(row: SessionRow): boolean {
  return row.time_archived != null
}

function toSession(s: SessionRow, messages: RawMessage[], dbPath: string, agentType: RawSession['agentType']): RawSession {
  const isSubagent = subagentOf(s)
  return {
    externalId: s.id,
    agentType,
    cwd: s.directory ?? undefined,
    startedAt: epoch(s.time_created) ?? epoch(s.time_updated),
    endedAt: epoch(s.time_updated) ?? epoch(s.time_created),
    title: s.title ?? undefined,
    messages,
    rawPath: dbPath,
    ...(isSubagent
      ? { isSubagent: true, parentExternalId: typeof s.parent_id === 'string' ? s.parent_id : undefined }
      : {}),
    ...(archivedOf(s) ? { archived: true } : {})
  }
}

/**
 * Parse the whole store (or a single session when onlySessionId is given).
 * Sessions without any parseable turns are skipped.
 *
 * `opts.since` (epoch ms) restricts a full scan to sessions whose
 * `time_updated` is newer — the startup scan used to re-parse every session
 * (788 ms for 73 zcode sessions / 30k messages) even when nothing changed.
 */
export function parseAgentSqliteSessions(
  dbPath: string,
  agentType: RawSession['agentType'],
  onlySessionId?: string,
  opts?: { since?: number }
): RawSession[] {
  let db: Db
  let cleanup: () => void
  try {
    ;({ db, cleanup } = openForeignDb(dbPath))
  } catch (err) {
    // 文件不存在 = 该 agent 没装/没数据,返回空数组是正确答案;
    // 文件在但打不开(被锁/写坏/快照撕裂)必须抛出去 —— 过去两者一起吞成
    // 「没有会话」,捕获静默失效而健康度还是绿的。
    if (err instanceof ForeignDbOpenError && err.reason === 'missing') return []
    throw err
  }
  try {
    const layouts = detectLayouts(db)
    if (!layouts.legacy && !layouts.v2) return [] // unknown schema — never throw "no such table"

    const since = !onlySessionId && opts?.since && opts.since > 0 ? opts.since : null
    const byId = new Map<string, RawSession>()
    const add = (list: RawSession[]): void => {
      for (const s of list) {
        const prev = byId.get(s.externalId)
        if (!prev) {
          byId.set(s.externalId, s)
          continue
        }
        // 同一 id 两张表都有(opencode ≤1.x 升级到 ≥2.x 时旧三表原地保留)。
        // 不能按「消息多」选:旧表在升级那一刻冻结,而 v2 侧 compaction 行被
        // 跳过 → 旧表条数反而更多,按条数去重会永久选中旧表,升级后写进
        // session_message 的新消息在「升版回填」全量重扫里全部丢失。
        // 判定活表的依据是 time_updated(→ endedAt):v2 继续增长,legacy 不动。
        const sTs = s.endedAt ?? 0
        const pTs = prev.endedAt ?? 0
        if (sTs > pTs || (sTs === pTs && s.messages.length > prev.messages.length)) {
          byId.set(s.externalId, s)
        }
      }
    }

    if (layouts.legacy) {
      const msgStmt = db.prepare('SELECT id, session_id, data FROM message WHERE session_id = ? ORDER BY rowid')
      const partStmt = db.prepare('SELECT id, message_id, data FROM part WHERE message_id = ? ORDER BY rowid')
      const list: RawSession[] = []
      for (const s of readSessionRows(db, 'session', onlySessionId, since)) {
        const messages: RawMessage[] = []
        for (const m of msgStmt.all(s.id) as MessageRow[]) {
          messages.push(...messageToRaw(m.data, partStmt.all(m.id) as PartRow[]))
        }
        if (messages.length > 0) list.push(toSession(s, messages, dbPath, agentType))
      }
      add(list)
    }

    if (layouts.v2) {
      const msgStmt = db.prepare('SELECT id, session_id, type, data FROM session_message WHERE session_id = ? ORDER BY seq')
      // opencode ≥2.4: assistant 的每个 part 单独一行 session_part(按 ordinal)。
      // 没有这张表 = 旧 v2,parts 仍在 session_message.data.content 里。
      // 整个会话一次取回再按 message 分组(走 session_id 前缀索引),别逐消息查。
      const splitStmt = layouts.splitParts
        ? db.prepare('SELECT message_id, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal')
        : null
      const partsByMessage = (sessionId: string): Map<string, string[]> => {
        const map = new Map<string, string[]>()
        if (!splitStmt) return map
        for (const r of splitStmt.all(sessionId) as Array<{ message_id: string; data: string }>) {
          const list = map.get(r.message_id)
          if (list) list.push(r.data)
          else map.set(r.message_id, [r.data])
        }
        return map
      }
      const list: RawSession[] = []
      for (const s of readSessionRows(db, 'session_v2', onlySessionId, since)) {
        const split = partsByMessage(s.id)
        const messages: RawMessage[] = []
        for (const m of msgStmt.all(s.id) as V2MessageRow[]) {
          const parts: PartRow[] = (split.get(m.id) ?? []).map((data, i) => ({
            id: `${m.id}#${i}`,
            message_id: m.id,
            data
          }))
          // v2 roles come from the type column; legacy from the data JSON
          messages.push(...messageToRaw(m.data, parts, m.type))
        }
        if (messages.length > 0) list.push(toSession(s, messages, dbPath, agentType))
      }
      add(list)
    }

    return [...byId.values()]
  } finally {
    cleanup()
  }
}
