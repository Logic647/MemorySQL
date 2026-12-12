// 读取本机 MemorySQL 应用（桌面版）的会话库，供插件按用户勾选导入。
//
// 方向只有「应用库 → 插件库」：桌面应用全量扫描各 agent 自己的存储，而 magpie
// 插件只能看到经过网关的对话，所以应用库更全。这里只负责读：探测路径、列出
// 会话、按 id 读出消息；写回插件库由 embedded.mjs 用现有 importSession 口径完成。
//
// 应用库可能正被应用开着（WAL）：每次操作短暂开库、只读查询，busy_timeout 5s。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDatabase } from './sqlite.mjs'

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

/** 应用库的最小形状：projects / sessions / session_messages。 */
function appShape(db) {
  const names = tableNames(db)
  for (const table of ['projects', 'sessions', 'session_messages']) {
    if (!names.has(table)) {
      return { ok: false, error: '这个数据库不是 MemorySQL 应用库（缺少 projects/sessions/session_messages 表）' }
    }
  }
  return {
    ok: true,
    names,
    cols: {
      projects: tableColumns(db, 'projects'),
      sessions: tableColumns(db, 'sessions'),
      messages: tableColumns(db, 'session_messages')
    }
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
    const shape = appShape(db)
    if (!shape.ok) return { ok: false, path: dbPath, error: shape.error }
    const deleted = shape.cols.sessions.has('deleted') ? 'WHERE deleted = 0' : ''
    const sessions = Number(
      (db.prepare(`SELECT count(*) AS n FROM sessions ${deleted}`).get() ?? { n: 0 }).n
    )
    const messages = Number(
      (db.prepare('SELECT count(*) AS n FROM session_messages').get() ?? { n: 0 }).n
    )
    let schemaVersion = null
    if (shape.names.has('schema_migrations')) {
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

function sessionSelect(cols) {
  const pick = (name, alias = name) => (cols.sessions.has(name) ? `s.${name} AS ${alias}` : `NULL AS ${alias}`)
  return [
    's.id AS app_id',
    pick('agent_type', 'agent_type'),
    pick('external_id', 'external_id'),
    pick('title', 'title'),
    pick('summary', 'summary'),
    pick('cwd', 'cwd'),
    pick('raw_path', 'raw_path'),
    pick('started_at', 'started_at'),
    pick('ended_at', 'ended_at'),
    pick('last_message_at', 'last_message_at'),
    pick('message_count', 'message_count'),
    pick('is_subagent', 'is_subagent'),
    cols.projects.has('path') ? 'p.path AS project_path' : 'NULL AS project_path',
    cols.projects.has('name') ? 'p.name AS project_name' : 'NULL AS project_name'
  ].join(', ')
}

function rowToSession(row) {
  return {
    appId: Number(row.app_id),
    agent: row.agent_type ?? null,
    externalId: row.external_id ?? null,
    title: row.title ?? null,
    summary: row.summary ?? null,
    cwd: row.cwd ?? null,
    rawPath: row.raw_path ?? null,
    projectPath: row.project_path ?? null,
    projectName: row.project_name ?? null,
    startedAt: row.started_at ?? null,
    endedAt: row.ended_at ?? null,
    lastMessageAt: row.last_message_at ?? null,
    messageCount: Number(row.message_count ?? 0),
    isSubagent: row.is_subagent === 1
  }
}

/**
 * 列出应用库里的会话（默认按最后消息时间倒序）。
 * project 既可以是对应项目的路径（绝对路径），也可以是项目名。
 * 返回 filteredBy：project / name-like / all，页面据此提示用了哪种过滤。
 */
export async function listAppSessions({
  dbPath,
  project = '',
  agent = '',
  q = '',
  limit = 50,
  offset = 0
}) {
  if (!dbPath) return { ok: false, error: '没有配置应用数据库路径' }
  if (!fs.existsSync(dbPath)) return { ok: false, error: `应用数据库不存在：${dbPath}` }
  let db
  try {
    db = await openDatabase(dbPath)
  } catch (err) {
    return { ok: false, error: `打不开应用数据库：${err?.message ?? err}` }
  }
  try {
    const shape = appShape(db)
    if (!shape.ok) return { ok: false, error: shape.error }
    const cols = shape.cols
    const cap = Math.min(Math.max(Number(limit) || 50, 1), 100)
    const skip = Math.min(Math.max(Number(offset) || 0, 0), 100_000)
    const where = ['1 = 1']
    const params = []
    if (cols.sessions.has('deleted')) where.push('s.deleted = 0')
    if (agent) {
      where.push('s.agent_type = ?')
      params.push(agent)
    }
    if (q) {
      where.push("s.title LIKE ? ESCAPE '\\'")
      params.push(`%${String(q).replace(/[\\%_]/g, (c) => `\\${c}`)}%`)
    }
    const joins = 'LEFT JOIN projects p ON p.id = s.project_id'
    const order = cols.sessions.has('last_message_at')
      ? 'COALESCE(s.last_message_at, s.started_at, s.updated_at) DESC'
      : 'COALESCE(s.started_at, s.updated_at) DESC'
    const select = sessionSelect(cols)
    const run = (extraWhere, extraParams, filteredBy) => {
      const sql = `SELECT ${select} FROM sessions s ${joins}
        WHERE ${where.concat(extraWhere).join(' AND ')}
        ORDER BY ${order} LIMIT ? OFFSET ?`
      const rows = db.prepare(sql).all(...params, ...extraParams, cap, skip)
      const total = Number(
        (db
          .prepare(
            `SELECT count(*) AS n FROM sessions s ${joins} WHERE ${where.concat(extraWhere).join(' AND ')}`
          )
          .get(...params, ...extraParams) ?? { n: 0 }).n
      )
      return {
        ok: true,
        sessions: rows.map(rowToSession),
        total,
        filteredBy,
        limit: cap,
        offset: skip
      }
    }

    const projectText = String(project ?? '').trim()
    if (!projectText) return run([], [], 'all')
    if (path.isAbsolute(projectText)) {
      // Windows 上插件记的路径可能是 `/`，应用里是 `\`：两种写法都算同一个项目。
      if (process.platform === 'win32') {
        return run(
          [
            "(p.path = ? COLLATE NOCASE OR REPLACE(p.path, '/', '\\') = REPLACE(?, '/', '\\') COLLATE NOCASE)"
          ],
          [projectText, projectText],
          'project'
        )
      }
      return run(['p.path = ?'], [projectText], 'project')
    }
    const exact = run(['p.name = ?'], [projectText], 'project')
    if (exact.sessions.length > 0 || exact.total > 0) return exact
    return run(["p.name LIKE ? ESCAPE '\\'"], [`%${projectText.replace(/[\\%_]/g, (c) => `\\${c}`)}%`], 'name-like')
  } catch (err) {
    return { ok: false, error: `读取应用会话失败：${err?.message ?? err}` }
  } finally {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
}

/** 按应用库的会话 id 读出完整内容（含消息），供导入。 */
export async function readAppSessions({ dbPath, ids }) {
  if (!dbPath) return { ok: false, error: '没有配置应用数据库路径' }
  const wanted = [...new Set((Array.isArray(ids) ? ids : [ids]).map(Number).filter((n) => Number.isInteger(n) && n > 0))]
  if (wanted.length === 0) return { ok: false, error: '缺少应用库会话 id' }
  if (wanted.length > 200) return { ok: false, error: '一次最多导入 200 场会话' }
  if (!fs.existsSync(dbPath)) return { ok: false, error: `应用数据库不存在：${dbPath}` }
  let db
  try {
    db = await openDatabase(dbPath)
  } catch (err) {
    return { ok: false, error: `打不开应用数据库：${err?.message ?? err}` }
  }
  try {
    const shape = appShape(db)
    if (!shape.ok) return { ok: false, error: shape.error }
    const cols = shape.cols
    const marks = wanted.map(() => '?').join(',')
    const select = sessionSelect(cols)
    const rows = db
      .prepare(`SELECT ${select} FROM sessions s LEFT JOIN projects p ON p.id = s.project_id WHERE s.id IN (${marks})`)
      .all(...wanted)
    const found = new Set(rows.map((row) => Number(row.app_id)))
    const messageCols = ['seq', 'role', 'content']
    if (cols.messages.has('ts')) messageCols.push('ts')
    if (cols.messages.has('tool_name')) messageCols.push('tool_name')
    const stmtMessages = db.prepare(
      `SELECT ${messageCols.join(', ')} FROM session_messages WHERE session_id = ? ORDER BY seq`
    )
    const sessions = rows.map((row) => {
      const session = rowToSession(row)
      session.messages = stmtMessages.all(session.appId).map((message, index) => ({
        seq: Number.isInteger(message.seq) ? message.seq : index,
        role: message.role,
        content: message.content,
        ts: message.ts ?? null,
        toolName: message.tool_name ?? null
      }))
      return session
    })
    return {
      ok: true,
      sessions,
      missing: wanted.filter((id) => !found.has(id))
    }
  } catch (err) {
    return { ok: false, error: `读取应用会话失败：${err?.message ?? err}` }
  } finally {
    try {
      db.close()
    } catch {
      /* ignore */
    }
  }
}
