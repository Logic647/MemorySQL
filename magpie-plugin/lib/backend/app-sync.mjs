// 读取本机 MemorySQL 应用（桌面版）的会话库，供插件按用户勾选导入。
//
// 方向只有「应用库 → 插件库」：桌面应用全量扫描各 agent 自己的存储，而 magpie
// 插件只能看到经过网关的对话，所以应用库更全。这里只负责读：探测路径、列出
// 会话、按 id 读出消息；写回插件库由 embedded.mjs 用现有 importSession 口径完成。
//
// 应用库可能正被应用开着（WAL）：只读查询、busy_timeout 500ms。
//
// 只读连接在 WAL 库旁边仍可能创建 `-wal/-shm`。应用正在跑时这两个文件本来就在，
// 原地只读；应用没开（没有 -wal + -shm）时先复制一份到插件自己的缓存目录再读，
// 保证应用目录一个字节、一个文件都不会多。
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDatabase } from './sqlite.mjs'

// 单场最多导入多少条：与 capture 一致，取最新的一段。
const MAX_IMPORT_MESSAGES = 5000

/**
 * 选一个可读的数据库路径：
 * - 应用正在跑（-wal 与 -shm 都在）：直接读原库，不会新增文件；
 * - 应用没开（或只有残留 wal）：复制到 cacheDir 下的快照再读。
 * 缓存按「源文件 size + mtime」失效；同一路径重复打开不会反复拷 400MB。
 */
function appReadTarget(dbPath, cacheDir) {
  const hasWal = fs.existsSync(`${dbPath}-wal`)
  const hasShm = fs.existsSync(`${dbPath}-shm`)
  if (hasWal && hasShm) return { path: dbPath, readonly: true, cacheDir: null }

  const root = cacheDir || path.join(os.tmpdir(), 'msql-app-read')
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  const stat = fs.statSync(dbPath)
  const stamp = `${stat.size}-${Math.floor(stat.mtimeMs)}`
  const digest = crypto.createHash('sha1').update(dbPath).digest('hex').slice(0, 12)
  const dir = path.join(root, digest)
  const target = path.join(dir, 'memory.db')
  const metaFile = path.join(dir, 'meta.json')
  let cached = null
  try {
    cached = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
  } catch {
    /* no cache yet */
  }
  if (!cached || cached.stamp !== stamp || !fs.existsSync(target)) {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.copyFileSync(dbPath, target)
    if (hasWal) fs.copyFileSync(`${dbPath}-wal`, `${target}-wal`)
    // 热 journal 需要写恢复，复制后允许 SQLite 在副本里回滚。
    const hasJournal = fs.existsSync(`${dbPath}-journal`)
    if (hasJournal) fs.copyFileSync(`${dbPath}-journal`, `${target}-journal`)
    fs.writeFileSync(metaFile, JSON.stringify({ stamp, at: Date.now() }))
    // copyFileSync 保留源文件的 mode（应用库常见 0644）；快照里统一收紧到 0600。
    for (const suffix of ['', '-wal', '-journal']) {
      try {
        fs.chmodSync(`${target}${suffix}`, 0o600)
      } catch {
        /* Windows 不认 POSIX 权限位 */
      }
    }
  }
  return {
    path: target,
    readonly: !fs.existsSync(`${target}-journal`),
    cacheDir: dir
  }
}

/** 插件关闭时清掉快照缓存；下次开启会按源文件重新拷。 */
export function clearAppReadCache(cacheDir) {
  if (!cacheDir) return
  try {
    fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  } catch {
    /* 缓存删不掉不影响正确性 */
  }
}

async function openAppDb(dbPath, cacheDir) {
  const target = appReadTarget(dbPath, cacheDir)
  const db = await openDatabase(target.path, {
    readonly: target.readonly,
    busyTimeoutMs: 500
  })
  return { db, target }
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
export async function inspectAppDb(dbPath, cacheDir) {
  if (!dbPath) return { ok: false, error: '没有配置应用数据库路径' }
  if (!fs.existsSync(dbPath)) return { ok: false, path: dbPath, error: `文件不存在：${dbPath}` }
  let db
  try {
    ;({ db } = await openAppDb(dbPath, cacheDir))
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
    const msgDeleted = shape.cols.messages.has('deleted') ? 'WHERE deleted = 0' : ''
    const messages = Number(
      (db.prepare(`SELECT count(*) AS n FROM session_messages ${msgDeleted}`).get() ?? { n: 0 }).n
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
  offset = 0,
  cacheDir
}) {
  if (!dbPath) return { ok: false, error: '没有配置应用数据库路径' }
  if (!fs.existsSync(dbPath)) return { ok: false, error: `应用数据库不存在：${dbPath}` }
  let db
  try {
    ;({ db } = await openAppDb(dbPath, cacheDir))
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
export async function readAppSessions({ dbPath, ids, cacheDir }) {
  if (!dbPath) return { ok: false, error: '没有配置应用数据库路径' }
  const wanted = [...new Set((Array.isArray(ids) ? ids : [ids]).map(Number).filter((n) => Number.isInteger(n) && n > 0))]
  if (wanted.length === 0) return { ok: false, error: '缺少应用库会话 id' }
  if (wanted.length > 200) return { ok: false, error: '一次最多导入 200 场会话' }
  if (!fs.existsSync(dbPath)) return { ok: false, error: `应用数据库不存在：${dbPath}` }
  let db
  try {
    ;({ db } = await openAppDb(dbPath, cacheDir))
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
    // 与 capture 的上限一致：单场只取最新 5000 条，避免一次导入把宿主内存打满。
    const msgFilter = cols.messages.has('deleted') ? 'AND deleted = 0' : ''
    const stmtMessages = db.prepare(
      `SELECT ${messageCols.join(', ')} FROM session_messages
        WHERE session_id = ? ${msgFilter} ORDER BY seq DESC LIMIT ?`
    )
    const sessions = rows.map((row) => {
      const session = rowToSession(row)
      const latest = stmtMessages.all(session.appId, MAX_IMPORT_MESSAGES + 1)
      const truncated = latest.length > MAX_IMPORT_MESSAGES
      const ascending = (truncated ? latest.slice(0, MAX_IMPORT_MESSAGES) : latest).reverse()
      session.messages = ascending.map((message, index) => ({
        seq: Number.isInteger(message.seq) ? message.seq : index,
        role: message.role,
        content: message.content,
        ts: message.ts ?? null,
        toolName: message.tool_name ?? null
      }))
      if (truncated) session.truncated = true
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
