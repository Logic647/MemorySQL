// 与 MemorySQL 应用（桌面版）的会话库同步。
//
// 方向只有「插件库 → 应用库」：插件捕获的是经 magpie 网关的对话，应用捕获的是
// 本机 agent 自己的存储，两边会话集不同。用户勾选后把选中的会话合并进应用库，
// 应用侧按 (agent_type, external_id) 去重，重复同步是幂等的 —— 不会每次追加一份。
//
// 应用库可能正被 MemorySQL 应用开着（WAL）：这里每次同步短暂开库、一个会话一个
// 事务、busy_timeout 5s；某一场失败只影响它自己，其他照常写入。
//
// 写入口径刻意跟应用自己的 ingest 对齐（examples: content_hash、last_message_at、
// 消息级 FTS），这样应用下次扫描同一会话时不会把内容当成「新内容」再重写一遍。
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDatabase } from './sqlite.mjs'

const CONTENT_CAP = 100_000

/** 与应用 ingest.ts 的 hashSession 同构；应用用它判断内容是否变化。 */
function hashAppSession({ agentType, externalId, messages }) {
  const h = crypto.createHash('sha256')
  h.update(String(agentType ?? ''))
  h.update('\0')
  h.update(String(externalId ?? ''))
  h.update('\0')
  for (const m of messages) {
    const content = String(m.content ?? '')
    h.update(String(m.role ?? ''))
    h.update('\0')
    h.update(
      content.length > CONTENT_CAP ? `${content.slice(0, CONTENT_CAP)}\n…[truncated]` : content
    )
    h.update('\0')
  }
  return h.digest('hex')
}

/** 应用默认数据目录（Electron userData/data）。找不到就返回候选列表给页面展示。 */
export function appDbCandidates() {
  const home = os.homedir()
  const out = []
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
    for (const name of ['memorysql', 'MemorySQL']) {
      out.push(path.join(appData, name, 'data', 'memory.db'))
    }
  } else if (process.platform === 'darwin') {
    for (const name of ['memorysql', 'MemorySQL']) {
      out.push(path.join(home, 'Library', 'Application Support', name, 'data', 'memory.db'))
    }
  } else {
    const base = process.env.XDG_CONFIG_HOME || path.join(home, '.config')
    for (const name of ['memorysql', 'MemorySQL']) {
      out.push(path.join(base, name, 'data', 'memory.db'))
    }
  }
  return [...new Set(out)]
}

/**
 * 把用户填的路径归一成 memory.db：
 * - 空 = 自动探测默认位置
 * - 目录 = 目录下的 memory.db，或目录下 data/memory.db
 * - 文件 = 直接用
 */
export function resolveAppDbPath(input) {
  const raw = String(input ?? '').trim()
  if (!raw) {
    const candidates = appDbCandidates()
    const hit = candidates.find((candidate) => fs.existsSync(candidate))
    if (hit) return { path: hit, candidates }
    return {
      error: `没有找到 MemorySQL 应用数据库（默认位置：${candidates.join(' / ')}）`,
      candidates
    }
  }
  if (!path.isAbsolute(raw)) return { error: '请填绝对路径：应用数据目录，或 memory.db 的完整路径' }
  try {
    if (fs.statSync(raw).isDirectory()) {
      for (const candidate of [path.join(raw, 'memory.db'), path.join(raw, 'data', 'memory.db')]) {
        if (fs.existsSync(candidate)) return { path: candidate, candidates: [candidate] }
      }
      return { error: `目录里没有 memory.db：${raw}`, candidates: [raw] }
    }
    return { path: raw, candidates: [raw] }
  } catch {
    return { error: `路径不存在：${raw}`, candidates: [raw] }
  }
}

function tableNames(db) {
  try {
    return new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')")
        .all()
        .map((row) => String(row.name))
    )
  } catch {
    return new Set()
  }
}

function tableColumns(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name)))
  } catch {
    return new Set()
  }
}

/** 只读检查：是不是应用库、里有多少会话、core-schema 迁移到了第几版。 */
export async function inspectAppDb(dbPath) {
  if (!dbPath) return { ok: false, error: '没有配置应用数据库路径' }
  if (!fs.existsSync(dbPath)) return { ok: false, path: dbPath, error: `文件不存在：${dbPath}` }
  let db
  try {
    db = await openDatabase(dbPath)
  } catch (err) {
    return { ok: false, path: dbPath, error: `打不开应用数据库：${err?.message ?? err}` }
  }
  try {
    const names = tableNames(db)
    for (const table of ['projects', 'sessions', 'session_messages']) {
      if (!names.has(table)) {
        return {
          ok: false,
          path: dbPath,
          error: '这个数据库不是 MemorySQL 应用库（缺少 projects/sessions/session_messages 表）'
        }
      }
    }
    const sessionCols = tableColumns(db, 'sessions')
    const deleted = sessionCols.has('deleted') ? 'WHERE deleted = 0' : ''
    const sessions = Number(
      (db.prepare(`SELECT count(*) AS n FROM sessions ${deleted}`).get() ?? { n: 0 }).n
    )
    const messages = Number(
      (db.prepare('SELECT count(*) AS n FROM session_messages').get() ?? { n: 0 }).n
    )
    let schemaVersion = null
    if (names.has('schema_migrations')) {
      const row = db
        .prepare("SELECT max(version) AS v FROM schema_migrations WHERE plugin = 'core-schema'")
        .get()
      schemaVersion = row?.v ?? null
    }
    return { ok: true, path: dbPath, sessions, messages, schemaVersion }
  } catch (err) {
    return { ok: false, path: dbPath, error: `读取应用数据库失败：${err?.message ?? err}` }
  } finally {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
}

function insertSql(table, columns) {
  const cols = [...columns]
  return `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
}

function toolCallCount(messages) {
  return messages.filter((m) => m.role === 'tool').length
}

function syncOneSession(db, session, names, cols) {
  const messages = Array.isArray(session.messages) ? session.messages : []
  const now = Date.now()
  const contentHash = hashAppSession({
    agentType: session.agentType,
    externalId: session.externalId,
    messages
  })
  return db.tx(() => {
    const exists = db
      .prepare('SELECT * FROM sessions WHERE agent_type = ? AND external_id = ?')
      .get(session.agentType, session.externalId)
    // 内容没变就不动消息（应用自己的 ingest 也是这个口径）；标题/项目等
    // 元数据的变化交给下一次真正有内容变化时一起写。
    if (exists && exists.content_hash === contentHash) {
      return {
        id: session.id,
        ok: true,
        outcome: 'unchanged',
        appSessionId: Number(exists.id),
        messages: messages.length
      }
    }

    let projectId = null
    const projectPath = String(session.projectPath ?? session.cwd ?? '').trim()
    if (projectPath) {
      const findSql =
        process.platform === 'win32'
          ? 'SELECT id FROM projects WHERE path = ? COLLATE NOCASE'
          : 'SELECT id FROM projects WHERE path = ?'
      const found = db.prepare(findSql).get(projectPath)
      if (found) {
        projectId = Number(found.id)
      } else {
        const insertCols = ['path', 'name', 'updated_at']
        const values = [
          projectPath,
          session.projectName || path.basename(projectPath) || projectPath,
          now
        ]
        if (cols.projects.has('tech_stack')) {
          insertCols.push('tech_stack')
          values.push(null)
        }
        if (cols.projects.has('device_id')) {
          insertCols.push('device_id')
          values.push('local')
        }
        const result = db.prepare(insertSql('projects', insertCols)).run(...values)
        projectId = Number(result.lastInsertRowid)
      }
    }

    const title =
      exists && exists.title_locked
        ? exists.title || session.title || ''
        : session.title || exists?.title || ''
    const summary = exists?.summary ? exists.summary : session.summary || ''

    let sessionId
    if (exists) {
      sessionId = Number(exists.id)
      const set = []
      const values = []
      const put = (column, value) => {
        if (!cols.sessions.has(column) || value === undefined) return
        set.push(`${column} = ?`)
        values.push(value)
      }
      put('project_id', projectId ?? exists.project_id ?? null)
      put('cwd', session.cwd ?? exists.cwd ?? null)
      put('started_at', session.startedAt ?? exists.started_at ?? null)
      put('ended_at', session.endedAt ?? exists.ended_at ?? null)
      put('last_message_at', session.lastMessageAt ?? exists.last_message_at ?? null)
      put('title', title)
      put('summary', summary)
      put('content_hash', contentHash)
      put('raw_path', session.rawPath ?? exists.raw_path ?? null)
      put('message_count', messages.length)
      put('tool_call_count', toolCallCount(messages))
      put('updated_at', now)
      if (set.length > 0) {
        db.prepare(`UPDATE sessions SET ${set.join(', ')} WHERE id = ?`).run(...values, sessionId)
      }
    } else {
      const fields = {
        agent_type: session.agentType,
        external_id: session.externalId,
        project_id: projectId,
        cwd: session.cwd ?? null,
        started_at: session.startedAt ?? null,
        ended_at: session.endedAt ?? null,
        last_message_at: session.lastMessageAt ?? null,
        title,
        summary,
        raw_path: session.rawPath ?? null,
        content_hash: contentHash,
        message_count: messages.length,
        tool_call_count: toolCallCount(messages),
        updated_at: now,
        device_id: 'local',
        deleted: 0,
        archived: 0,
        is_subagent: 0,
        parent_external_id: null
      }
      const insertCols = Object.keys(fields).filter((column) => cols.sessions.has(column))
      const result = db
        .prepare(insertSql('sessions', insertCols))
        .run(...insertCols.map((column) => fields[column]))
      sessionId = Number(result.lastInsertRowid)
    }

    // 消息整段替换：应用侧 session_messages 没有外部内容 FTS，
    // 旧行删掉前必须先把 messages_fts 的 rowid 一起删。
    const hasMsgFts = names.has('messages_fts')
    const old = db.prepare('SELECT id FROM session_messages WHERE session_id = ?').all(sessionId)
    if (hasMsgFts) {
      const delFts = db.prepare('DELETE FROM messages_fts WHERE rowid = ?')
      for (const row of old) delFts.run(Number(row.id))
    }
    db.prepare('DELETE FROM session_messages WHERE session_id = ?').run(sessionId)

    const messageCols = ['session_id', 'seq', 'role', 'content', 'ts', 'tool_name']
    if (cols.messages.has('meta')) messageCols.push('meta')
    const insertMessage = db.prepare(insertSql('session_messages', messageCols))
    const insertMsgFts = hasMsgFts
      ? db.prepare('INSERT INTO messages_fts (rowid, content) VALUES (?, ?)')
      : null
    for (let i = 0; i < messages.length; i += 1) {
      const message = messages[i]
      const content = String(message.content ?? '')
      const params = [
        sessionId,
        Number.isInteger(message.seq) ? message.seq : i,
        String(message.role ?? 'user'),
        content,
        Number.isFinite(Number(message.ts)) && Number(message.ts) > 0 ? Number(message.ts) : null,
        message.toolName ?? message.tool_name ?? null
      ]
      if (cols.messages.has('meta')) params.push(null)
      const result = insertMessage.run(...params)
      insertMsgFts?.run(Number(result.lastInsertRowid), content)
    }

    if (names.has('sessions_fts')) {
      db.prepare('DELETE FROM sessions_fts WHERE rowid = ?').run(sessionId)
      db.prepare('INSERT INTO sessions_fts (rowid, title, summary) VALUES (?, ?, ?)').run(
        sessionId,
        title,
        summary
      )
    }

    return {
      id: session.id,
      ok: true,
      outcome: exists ? 'updated' : 'created',
      appSessionId: sessionId,
      messages: messages.length
    }
  })
}

/**
 * 把若干插件会话写进应用库。sessions 形状：
 * { id, agentType, externalId, title, summary, cwd, projectPath, projectName,
 *   startedAt, endedAt, lastMessageAt, rawPath, messages: [{ seq, role, content, ts, toolName }] }
 *
 * 返回 { ok, results }；单场失败不抛错，记在 results[i].error。
 */
export async function syncSessionsToApp({ dbPath, sessions }) {
  if (!dbPath) return { ok: false, error: '没有配置应用数据库路径' }
  if (!fs.existsSync(dbPath)) return { ok: false, error: `应用数据库不存在：${dbPath}` }
  let db
  try {
    db = await openDatabase(dbPath)
  } catch (err) {
    return { ok: false, error: `打不开应用数据库：${err?.message ?? err}` }
  }
  try {
    const names = tableNames(db)
    for (const table of ['projects', 'sessions', 'session_messages']) {
      if (!names.has(table)) {
        return {
          ok: false,
          error: '这个数据库不是 MemorySQL 应用库（缺少 projects/sessions/session_messages 表）'
        }
      }
    }
    const cols = {
      projects: tableColumns(db, 'projects'),
      sessions: tableColumns(db, 'sessions'),
      messages: tableColumns(db, 'session_messages')
    }
    const results = []
    for (const session of sessions) {
      try {
        results.push(syncOneSession(db, session, names, cols))
      } catch (err) {
        results.push({
          id: session.id,
          ok: false,
          error: String(err?.message ?? err).slice(0, 300)
        })
      }
    }
    return { ok: true, results }
  } finally {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
}
