// 内置知识库后端：不依赖 MemorySQL 桌面应用，插件自己用 SQLite 存
// 记忆/会话/项目，并提供与 MemorySQL MCP 同名同形状的 10 个工具。
//
// 设计取舍：
// - 只覆盖「续接」需要的那部分：记忆、会话档案、项目、FTS 检索；
//   不做 LLM 滚动总结/curator（那是 MemorySQL 应用的能力，接 app 后端时才有）。
// - 时间口径跟 MemorySQL 一致：sessions 秒，memories/projects.updated_at 毫秒。
// - 所有查询同步执行；写操作走事务，消息级 diff 只重写变化的尾部。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDatabase } from './sqlite.mjs'
import { localDay, migrate } from './schema.mjs'
import {
  appDbCandidates,
  clearAppReadCache,
  listAppSessions,
  readAppSessions,
  resolveAppDbPath
} from './app-sync.mjs'
import { agentTypeOf } from '../agent-map.mjs'
import {
  chat as llmChat,
  jsonFrom,
  listModels as llmListModels,
  magpieMemoryModel,
  resolveModel as llmResolveModel
} from '../llm.mjs'

const KIND_ORDER = ['persona', 'preference', 'fact', 'decision']
const KIND_LABEL = { persona: '画像', preference: '偏好', fact: '事实', decision: '决策' }
const KIND_QUOTA = { persona: 6, preference: 8, fact: 10, decision: 8 }
const VALID_KINDS = new Set(['fact', 'preference', 'persona', 'decision'])
const MAX_CAPTURE_MESSAGES = 5000

// 版本只从 package.json 读，避免 status() 与发布版本各说各话。
let VERSION = '0.0.0'
try {
  VERSION = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version || VERSION
} catch {
  /* 打包/测试环境读不到就保留占位 */
}

function clip(text, max) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max)}…` : t
}

// 命中片段：以关键词为中心裁一段，给页面显示（否则消息开头往往与查询无关）。
function snippet(text, query, before = 40, after = 100) {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!raw) return ''
  const needle = String(query ?? '').trim()
  const at = needle ? raw.toLowerCase().indexOf(needle.toLowerCase()) : -1
  if (at < 0) return clip(raw, before + after)
  const start = Math.max(0, at - before)
  const end = Math.min(raw.length, at + needle.length + after)
  return `${start > 0 ? '…' : ''}${raw.slice(start, end)}${end < raw.length ? '…' : ''}`
}

function fmtDate(seconds) {
  return seconds ? new Date(seconds * 1000).toLocaleDateString('zh-CN') : '未知日期'
}

function fmtTime(seconds) {
  return seconds ? new Date(seconds * 1000).toLocaleString('zh-CN', { hour12: false }) : ''
}

function sinceCutoffSec(days) {
  return Math.floor(Date.now() / 1000) - days * 86400
}

function normPath(value) {
  if (!value) return ''
  let s = String(value).trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (process.platform === 'win32') s = s.toLowerCase()
  return s
}

function firstLine(text) {
  const line = String(text ?? '')
    .split('\n')
    .find((l) => l.trim().length > 0)
  return (line ?? '').trim()
}

// 多行记忆在续接包里保持换行：首行跟在 "- " 后，后续行缩进两格，
// 仍是一条列表项（用户手写几行，就按几行交给 agent）。
function indentLines(text, pad = '  ') {
  const lines = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .trim()
    .split('\n')
  return lines.map((line, i) => (i > 0 && line.trim() ? pad + line.trimEnd() : line)).join('\n')
}

function clipBlock(text, max) {
  const t = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .trim()
  return t.length > max ? `${t.slice(0, max)}…` : t
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (c) => `\\${c}`)
}

function resolveDataDir(options) {
  const raw = typeof options.dataDir === 'string' ? options.dataDir.trim() : ''
  if (raw) return raw
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
  return path.join(base, 'magpie', 'memorysql')
}

// magpie 自己识别到的 agent：Agents 页的状态缓存（state.agents）。
// 读不到就返回 []，页面回落到已捕获会话里的 agent_type。
// options.agentsState 只给测试注入。
function detectedAgents(options = {}) {
  let list = options.agentsState
  if (!Array.isArray(list)) {
    // magpie 的缓存不是各平台同路径：Linux 走 XDG，macOS 在 ~/Library/Caches。
    const bases = []
    if (process.env.XDG_CACHE_HOME) bases.push(process.env.XDG_CACHE_HOME)
    bases.push(path.join(os.homedir(), '.cache'))
    if (process.platform === 'darwin') bases.push(path.join(os.homedir(), 'Library', 'Caches'))
    list = []
    for (const base of bases) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(base, 'magpie', 'agents-state.json'), 'utf8'))
        list = raw?.state?.agents
        if (Array.isArray(list)) break
      } catch {
        /* try the next candidate */
      }
    }
    if (!Array.isArray(list)) list = []
  }
  if (!Array.isArray(list)) return []
  const out = []
  const seen = new Set()
  for (const item of list) {
    const name = String(item?.name ?? item?.id ?? '').trim()
    if (!name) continue
    const id = agentTypeOf(name)
    if (seen.has(id)) continue
    seen.add(id)
    out.push({ id, name })
  }
  return out
}

function sessionLine(row) {
  const summary = row.summary ? clip(String(row.summary).split('\n')[0] ?? '', 120) : ''
  const started = row.started_at ?? row.last_message_at ?? null
  const last =
    typeof row.last_message_at === 'number' && row.last_message_at !== started
      ? ` [最后 ${fmtDate(row.last_message_at)}]`
      : ''
  return `#${row.id} [${row.agent_type ?? '?'}] [${fmtDate(started)}]${last} ${
    row.title ?? '(无标题)'
  }${typeof row.message_count === 'number' ? ` (${row.message_count} 条消息)` : ''}${
    summary ? ` — ${summary}` : ''
  }`
}

export async function createEmbeddedBackend(options = {}) {
  const dataDir = resolveDataDir(options)
  const inMemory = dataDir === ':memory:' || options.memory === true
  if (!inMemory) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    // mkdir 的 mode 只对新目录生效；老目录收紧一次。
    try {
      fs.chmodSync(dataDir, 0o700)
    } catch {
      /* Windows 不认 POSIX 权限位 */
    }
  }
  const file = inMemory ? ':memory:' : path.join(dataDir, 'memory.db')
  // 应用库没开时先复制一份到这里读，避免在应用目录里创建 -wal/-shm。
  const appReadCacheDir = inMemory ? null : path.join(dataDir, 'app-read-cache')
  if (!inMemory) {
    // SQLite 建库默认按 umask（常见 0644）；先建 0600 再打开。
    try {
      const fd = fs.openSync(file, 'a', 0o600)
      fs.closeSync(fd)
      fs.chmodSync(file, 0o600)
    } catch {
      /* 文件系统不支持 mode 时继续，数据仍只在本机 */
    }
  }
  const db = await openDatabase(file)
  migrate(db)

  function secureFile(target) {
    try {
      fs.chmodSync(target, 0o600)
    } catch {
      /* 同上 */
    }
  }
  function secureDbFiles() {
    if (inMemory) return
    for (const suffix of ['', '-wal', '-shm']) secureFile(`${file}${suffix}`)
  }
  secureDbFiles()

  const all = (sql, ...params) => db.prepare(sql).all(...params)
  const get = (sql, ...params) => db.prepare(sql).get(...params)
  const run = (sql, ...params) => db.prepare(sql).run(...params)

  // ----- 记忆活动 ---------------------------------------------------------
  // 只存计数，从不存记忆正文。按本地日期逐日累加，用来回答「记忆在做多少、
  // 被 agent 用到多少、整理掉多少」。页面自己的搜索不计入召回率。
  function note(metric, n = 1, origin = '') {
    const value = Math.floor(Number(n))
    if (!Number.isFinite(value) || value <= 0) return
    try {
      run(
        `INSERT INTO memory_stats(day, metric, origin, n) VALUES (?, ?, ?, ?)
         ON CONFLICT(day, metric, origin) DO UPDATE SET n = n + excluded.n`,
        localDay(),
        metric,
        String(origin ?? ''),
        value
      )
    } catch {
      /* 计数失败绝不能影响被计数的操作 */
    }
  }

  // 回填「开始统计之前」的新增：按记忆自己的 created_at 归类。
  // llm-tidy 合并出来的不是新增（那是整理），不参与回填。
  function createdOriginOf(source) {
    const s = String(source ?? '')
    if (s === 'user') return 'user'
    if (s.startsWith('llm-distill')) return 'inferred'
    if (s.startsWith('llm-tidy')) return ''
    if (s.startsWith('agent')) return 'agent'
    return 'imported'
  }

  function dayRange(days) {
    const now = new Date()
    const out = []
    for (let i = days - 1; i >= 0; i -= 1) {
      out.push(localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i).getTime()))
    }
    return out
  }

  function addCount(map, key, n) {
    const k = String(key ?? '')
    if (!k) return
    map[k] = (map[k] ?? 0) + Number(n || 0)
  }

  function activity(daysArg = 7) {
    const days = Math.min(Math.max(Math.floor(Number(daysArg) || 7), 1), 400)
    const keys = dayRange(days)
    const first = keys[0]
    const today = keys[keys.length - 1]
    const since = get("SELECT value FROM meta WHERE key = 'stats_since'")?.value ?? today

    const counts = new Map()
    for (const row of all(
      `SELECT day, metric, origin, n FROM memory_stats WHERE day >= ? AND day <= ?`,
      first,
      today
    )) {
      let day = counts.get(row.day)
      if (!day) {
        day = { created: {}, updated: 0, cleaned: {}, searches: 0, found: 0, recalled: 0, injected: 0 }
        counts.set(row.day, day)
      }
      const n = Number(row.n) || 0
      if (row.metric === 'created') addCount(day.created, row.origin, n)
      else if (row.metric === 'cleaned') addCount(day.cleaned, row.origin, n)
      else if (row.metric in day) day[row.metric] += n
    }

    // 开始统计之前：只有「新增」能从记忆自身的日期回填，其余指标没有历史。
    const made = new Map()
    if (first < since) {
      const sinceStart = new Date(`${since}T00:00:00`).getTime()
      for (const row of all(
        `SELECT created_at, source FROM memories
          WHERE deleted = 0 AND created_at < ? ORDER BY created_at ASC`,
        sinceStart
      )) {
        const origin = createdOriginOf(row.source)
        if (!origin) continue
        const day = localDay(row.created_at)
        if (day < first || day >= since) continue
        let originMap = made.get(day)
        if (!originMap) {
          originMap = {}
          made.set(day, originMap)
        }
        addCount(originMap, origin, 1)
      }
    }

    const series = []
    const totals = {
      created: 0,
      updated: 0,
      cleaned: 0,
      searches: 0,
      found: 0,
      recalled: 0,
      injected: 0,
      createdBy: {},
      cleanedBy: {}
    }
    for (const day of keys) {
      const rec = counts.get(day)
      const before = day < since
      const created = before ? made.get(day) ?? {} : rec?.created ?? {}
      const cleaned = rec?.cleaned ?? {}
      const item = {
        day,
        recorded: !before,
        backfilled: before && Object.keys(created).length > 0,
        created,
        updated: rec?.updated ?? 0,
        cleaned,
        searches: rec?.searches ?? 0,
        found: rec?.found ?? 0,
        recalled: rec?.recalled ?? 0,
        injected: rec?.injected ?? 0
      }
      series.push(item)
      for (const [origin, n] of Object.entries(item.created)) {
        totals.created += n
        addCount(totals.createdBy, origin, n)
      }
      for (const [by, n] of Object.entries(item.cleaned)) {
        totals.cleaned += n
        addCount(totals.cleanedBy, by, n)
      }
      totals.updated += item.updated
      totals.searches += item.searches
      totals.found += item.found
      totals.recalled += item.recalled
      totals.injected += item.injected
    }

    const count = (sql, ...params) => Number(get(sql, ...params)?.n ?? 0)
    const startMs = new Date(`${first}T00:00:00`).getTime()
    return {
      days,
      today,
      since,
      series,
      totals,
      active: count("SELECT count(*) AS n FROM memories WHERE deleted = 0 AND status = 'active'"),
      candidate: count("SELECT count(*) AS n FROM memories WHERE deleted = 0 AND status = 'candidate'"),
      archived: count(
        "SELECT count(*) AS n FROM memories WHERE deleted = 0 AND status IN ('archived','superseded')"
      ),
      used: count(
        `SELECT count(*) AS n FROM memories
          WHERE deleted = 0 AND status = 'active' AND last_access_at >= ?`,
        startMs
      )
    }
  }

  function noteInjection() {
    note('injected', 1)
  }

  // ----- 项目 -------------------------------------------------------------
  // cwd 属于哪个项目根：有 .git 就用仓库根，否则用 cwd 本身。
  // 不能把「最长祖先项目」当成 cwd 的项目——一个 $HOME 项目会把所有子目录吞掉。
  function projectRootFor(cwd) {
    if (!cwd) return null
    const raw = String(cwd).trim()
    if (!raw) return null
    let dir = path.resolve(raw)
    for (;;) {
      try {
        if (fs.existsSync(path.join(dir, '.git'))) return dir
      } catch {
        /* 路径不可读就按 cwd 本身 */
      }
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    return raw
  }

  function projectsByCwd(cwd) {
    const target = normPath(cwd)
    if (!target) return []
    const home = normPath(os.homedir())
    const isHomeOrRoot = (value) =>
      value === home ||
      value === '/' ||
      /^[a-z]:$/.test(value) ||
      path.dirname(value) === value
    const rows = all('SELECT id, name, path FROM projects WHERE deleted = 0 AND path IS NOT NULL')
    let best = null
    let bestLen = -1
    for (const row of rows) {
      const p = normPath(row.path)
      if (!p) continue
      // 祖先匹配只在项目不是 $HOME / 盘符根时成立；否则一个家目录项目会吞掉所有仓库。
      if (target === p || (target.startsWith(`${p}/`) && !isHomeOrRoot(p))) {
        if (p.length > bestLen) {
          best = row
          bestLen = p.length
        }
      }
    }
    return best ? [best] : []
  }

  function projectsByKeyword(keyword) {
    const like = `%${keyword}%`
    const byName = all(
      'SELECT id, name, path FROM projects WHERE deleted = 0 AND name LIKE ? ORDER BY updated_at DESC',
      like
    )
    if (byName.length > 0) return byName
    return all(
      'SELECT id, name, path FROM projects WHERE deleted = 0 AND path LIKE ? ORDER BY updated_at DESC',
      like
    )
  }

  function resolveProjects({ project, cwd } = {}) {
    if (cwd && cwd.trim()) {
      const byCwd = projectsByCwd(cwd)
      if (byCwd.length > 0) return byCwd
    }
    return project && project.trim() ? projectsByKeyword(project.trim()) : []
  }

  function activeProject() {
    return get(
      `SELECT p.id, p.name, p.path, MAX(COALESCE(s.last_message_at, s.started_at, s.ended_at)) AS lastActive
         FROM projects p JOIN sessions s ON s.project_id = p.id AND s.deleted = 0
        WHERE p.deleted = 0
        GROUP BY p.id
        ORDER BY lastActive DESC LIMIT 1`
    )
  }

  function findProject({ project, cwd } = {}) {
    const explicit = Boolean((cwd && cwd.trim()) || (project && project.trim()))
    const strict = findProjectStrict({ project, cwd })
    // 给了 cwd/project 却没命中：返回 null，让调用方只给全局记忆；
    // 只有完全没指定时才回落到最近活跃项目。
    if (strict || explicit) return strict
    return activeProject()
  }

  /** 写记忆/收工汇报用：给了 project/cwd 就必须命中，不能落到最近活跃项目。 */
  function findProjectStrict({ project, cwd } = {}) {
    if (cwd && cwd.trim()) {
      const byCwd = projectsByCwd(cwd)
      if (byCwd[0]) return byCwd[0]
    }
    if (project && project.trim()) {
      const byName = projectsByKeyword(project.trim())
      if (byName[0]) return byName[0]
    }
    return null
  }

  function ensureProject(cwd) {
    if (!cwd) return null
    const wanted = normPath(cwd)
    const rows = all('SELECT id, path FROM projects WHERE path IS NOT NULL')
    const existing = rows.find((row) => normPath(row.path) === wanted)
    if (existing) return existing.id
    const name = path.basename(cwd) || cwd
    return Number(run('INSERT INTO projects (path, name, updated_at) VALUES (?, ?, ?)', cwd, name, Date.now()).lastInsertRowid)
  }

  // ----- 记忆 -------------------------------------------------------------
  function loadMemories(scope, projectIds, agent) {
    const where = ['deleted = 0', `status = 'active'`, 'scope = ?']
    const params = [scope]
    if (scope === 'project') {
      if (!projectIds || projectIds.length === 0) return []
      where.push(`project_id IN (${projectIds.map(() => '?').join(',')})`)
      params.push(...projectIds)
    }
    if (agent) {
      where.push("(kind = 'persona' OR agent_type IS NULL OR agent_type = ?)")
      params.push(agent)
    }
    return all(
      `SELECT id, kind, content, scope, project_id AS projectId, locked, confidence,
              updated_at, access_count AS accessCount, last_access_at AS lastAccessAt, agent_type
         FROM memories WHERE ${where.join(' AND ')}
        ORDER BY locked DESC, updated_at DESC LIMIT 240`,
      ...params
    )
  }

  function renderMemoryBlock(heading, rows, budget) {
    const byKind = new Map()
    for (const row of rows) {
      const list = byKind.get(row.kind) ?? []
      list.push(row)
      byKind.set(row.kind, list)
    }
    const lines = [`\n${heading}`]
    const ids = []
    const seen = new Set()
    let used = 0
    outer: for (const kind of KIND_ORDER) {
      const list = (byKind.get(kind) ?? [])
        .filter((r) => {
          const key = `${r.kind}|${r.content}`
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
        .sort((a, b) => (b.locked ?? 0) - (a.locked ?? 0) || b.updated_at - a.updated_at)
        .slice(0, KIND_QUOTA[kind] ?? 8)
      if (list.length === 0) continue
      lines.push(`### ${KIND_LABEL[kind] ?? kind}`)
      for (const row of list) {
        const line = `- ${indentLines(clipBlock(row.content, 220))}`
        if (used + line.length > budget) break outer
        lines.push(line)
        used += line.length
        ids.push(row.id)
      }
    }
    if (ids.length === 0) lines.push('(暂无 — 可调用 memorysql_write 写入)')
    return { text: lines.join('\n'), ids }
  }

  function touchMemories(ids) {
    if (!ids || ids.length === 0) return
    const unique = [...new Set(ids)]
    try {
      run(
        `UPDATE memories SET access_count = access_count + 1, last_access_at = ?
          WHERE id IN (${unique.map(() => '?').join(',')}) AND deleted = 0`,
        Date.now(),
        ...unique
      )
    } catch {
      /* 热度只是排序增强 */
    }
  }

  // ----- 会话 -------------------------------------------------------------
  function recentSessions(projectIds, limit = 5) {
    const order = 'COALESCE(s.last_message_at, s.started_at, s.updated_at) DESC'
    if (projectIds && projectIds.length > 0) {
      return all(
        `SELECT s.id, s.title, s.summary, s.started_at, s.last_message_at, s.agent_type, s.message_count
           FROM sessions s
          WHERE s.deleted = 0 AND s.project_id IN (${projectIds.map(() => '?').join(',')})
          ORDER BY ${order} LIMIT ?`,
        ...projectIds,
        limit
      )
    }
    return all(
      `SELECT s.id, s.title, s.summary, s.started_at, s.last_message_at, s.agent_type, s.message_count
         FROM sessions s WHERE s.deleted = 0 ORDER BY ${order} LIMIT ?`,
      limit
    )
  }

  function renderTail(sessionId, maxMessages = 6, clipLen = 500) {
    const rows = all(
      `SELECT role, content, ts, tool_name FROM session_messages
        WHERE session_id = ? ORDER BY seq DESC LIMIT ?`,
      sessionId,
      maxMessages
    ).reverse()
    return rows
      .map((m) => {
        const label = m.role === 'tool' ? `TOOL(${m.tool_name ?? 'tool'})` : String(m.role).toUpperCase()
        const when = fmtTime(m.ts)
        return `- ${label}${when ? ` ${when}` : ''}: ${clip(m.content, clipLen)}`
      })
      .join('\n')
  }

  // ----- 工具 -------------------------------------------------------------
  function context(args = {}) {
    const keyword = typeof args.project === 'string' ? args.project : undefined
    const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined
    const agent = typeof args.agent === 'string' && args.agent.trim() ? args.agent.trim() : undefined
    const explicit = Boolean((cwd && cwd.trim()) || (keyword && keyword.trim()))
    const matched = resolveProjects({ project: keyword, cwd })
    const active = explicit ? null : activeProject()
    const project = matched[0] ?? active
    const projectIds = matched.length > 0 ? matched.map((p) => p.id) : active ? [active.id] : null
    const globalRows = loadMemories('global', null, agent)
    const projectRows = projectIds ? loadMemories('project', projectIds, agent) : []
    // 指定了 cwd/project 却没命中：只给全局记忆，绝不把最近活跃项目塞进来。
    const sessions = explicit && !project ? [] : recentSessions(projectIds, 5)
    // 全新库：没有项目/记忆/会话时返回空，网关钩子据此跳过注入
    if (!project && globalRows.length === 0 && sessions.length === 0) return ''
    const globalBlock = renderMemoryBlock('## 全局记忆', globalRows, 2200)
    const projectBlock = projectIds
      ? renderMemoryBlock(`## 项目记忆: ${project?.name ?? '(未指定)'}`, projectRows, 2600)
      : null
    touchMemories([...globalBlock.ids, ...(projectBlock?.ids ?? [])])

    const parts = ['# MemorySQL 续接上下文\n']
    if (agent) parts.push(`> 记忆按 agent 过滤: ${agent}(含全局记忆)\n`)
    parts.push(globalBlock.text)
    if (project) {
      parts.push(`\n## 项目: ${project.name}`)
      if (project.path) parts.push(`- 路径: ${project.path}`)
    }
    if (projectBlock) parts.push(projectBlock.text)
    if (sessions.length > 0) {
      parts.push('- 最近会话:')
      for (const s of sessions) parts.push(`  - ${sessionLine(s)}`)
    } else if (project) {
      parts.push('- (该项目暂无会话记录)')
    }
    if (args.include_last_session === true && sessions.length > 0) {
      parts.push(`\n## 上一棒交接摘要(最近会话 #${sessions[0].id} tail)`)
      parts.push(renderTail(sessions[0].id))
    }
    parts.push(
      '\n> 项目自带的 AGENTS.md / CLAUDE.md 等指令文件和文档优先于这里的记忆；两者冲突时以项目文件为准，并指出哪条记忆过时。项目内的规则、约定写进这些文件，记忆只放跨项目仍然成立的事实。'
    )
    parts.push(
      '\n> 深读某条会话用 memorysql_get_session({id});需要更多历史用 memorysql_list_sessions 或 memorysql_search({query});拿到新结论/偏好用 memorysql_write({kind, content, project?}) 记录;收工时用 memorysql_log_progress 汇报进度。'
    )
    return parts.join('\n')
  }

  function projectProgress(projectIds, agent, limit = 5) {
    const where = ["status = 'candidate'", 'deleted = 0', "source LIKE 'agent:mcp:log_progress%'"]
    const params = []
    if (agent) {
      where.push('(agent_type IS NULL OR agent_type = ?)')
      params.push(agent)
    }
    if (projectIds && projectIds.length > 0) {
      where.push(`project_id IN (${projectIds.map(() => '?').join(',')})`)
      params.push(...projectIds)
    } else {
      where.push('1 = 0')
    }
    return all(
      `SELECT id, content FROM memories WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`,
      ...params,
      limit
    )
  }

  function brief(args = {}) {
    const keyword = typeof args.project === 'string' ? args.project : undefined
    const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined
    const agent = typeof args.agent === 'string' && args.agent.trim() ? args.agent.trim() : undefined
    const explicit = Boolean((cwd && cwd.trim()) || (keyword && keyword.trim()))
    const project = findProject({ project: keyword, cwd })
    const matched = resolveProjects({ project: keyword, cwd })
    const projectIds = matched.length > 0 ? matched.map((p) => p.id) : project ? [project.id] : null
    const sessions = explicit && !project ? [] : recentSessions(projectIds, 8)
    const globalRows = loadMemories('global', null, agent)
    const projectRows = projectIds ? loadMemories('project', projectIds, agent) : []
    const globalBlock = renderMemoryBlock('## 全局记忆', globalRows, 2200)
    const projectBlock = projectIds
      ? renderMemoryBlock(`## 项目记忆: ${project?.name ?? '(未指定)'}`, projectRows, 2600)
      : null
    touchMemories([...globalBlock.ids, ...(projectBlock?.ids ?? [])])

    const parts = [`# 项目交接简报: ${project?.name ?? '(未指定项目)'}`, '']
    if (project?.path) parts.push(`- 路径: ${project.path}`)
    if (agent) parts.push(`- 面向 agent: ${agent}(记忆含全局)`)
    parts.push(globalBlock.text)
    if (projectBlock) parts.push(projectBlock.text)

    parts.push('\n## 最近会话(接棒上下文)')
    if (sessions.length > 0) for (const s of sessions) parts.push(`- ${sessionLine(s)}`)
    else parts.push('(该项目暂无会话记录)')
    if (sessions.length > 0) {
      parts.push(`\n## 上一棒进行到哪(最近会话 #${sessions[0].id} tail)`)
      parts.push(renderTail(sessions[0].id))
    }
    const progress = projectProgress(projectIds, agent)
    parts.push('\n## 待确认进度(收工汇报候选)')
    if (progress.length > 0) for (const p of progress) parts.push(`- #${p.id} ${clip(p.content, 200)}`)
    else parts.push('(暂无 — agent 收工时用 memorysql_log_progress 汇报)')
    parts.push(
      '\n> 本简报由内置存储从会话与记忆汇编。深读历史: memorysql_get_session({id});收工汇报: memorysql_log_progress({project, done, next?, issues?})。'
    )
    return parts.join('\n')
  }

  function digest(args = {}) {
    const project = findProject({ project: args.project, cwd: args.cwd })
    if (!project) return '(库中还没有项目)'
    // LLM 滚动总结优先；没有就退回规则汇编
    const saved = latestDigest(project.id)
    if (saved) {
      const todos = (() => {
        try {
          const a = JSON.parse(saved.todos || '[]')
          return Array.isArray(a) ? a : []
        } catch {
          return []
        }
      })()
      const parts = [
        `# 项目总结: ${project.name}(${saved.model || '模型'} · ${fmtDate(
          Math.floor((saved.created_at || 0) / 1000)
        )})`,
        project.path ? `- 路径: ${project.path}` : '',
        `- 覆盖 ${saved.sessions_covered} 个会话`,
        saved.summary || '',
        saved.recent ? `\n## 最近进展\n${saved.recent}` : '',
        todos.length ? `\n## 待办\n${todos.map((t) => `- ${t}`).join('\n')}` : ''
      ].filter(Boolean)
      return parts.join('\n')
    }
    const sessions = recentSessions([project.id], 8)
    const total = (
      get('SELECT count(*) AS n FROM sessions WHERE project_id = ? AND deleted = 0', project.id) ?? { n: 0 }
    ).n
    const memories = loadMemories('project', [project.id])
    const progress = projectProgress([project.id], undefined)
    const todos = []
    for (const p of progress) {
      for (const line of String(p.content).split('\n')) {
        if (/^-\s*(下一步|问题)\s*[:：]/.test(line.trim())) todos.push(line.replace(/^\s*-\s*/, '').trim())
      }
    }
    const last = sessions[0]?.last_message_at ?? sessions[0]?.started_at ?? null
    const parts = [
      `# 项目总结: ${project.name}(内置存储 · 规则汇编)`,
      project.path ? `- 路径: ${project.path}` : '',
      `- 会话: ${total} · 最近活跃: ${fmtDate(last)} · 项目记忆: ${memories.length}`,
      '\n## 最近会话'
    ].filter(Boolean)
    if (sessions.length === 0) parts.push('(暂无会话)')
    else for (const s of sessions) parts.push(`- ${sessionLine(s)}`)
    parts.push('\n## 待办(来自收工汇报)')
    if (todos.length === 0) parts.push('(暂无)')
    else for (const t of todos.slice(0, 12)) parts.push(`- ${t}`)
    parts.push('\n> 内置存储不调用 LLM,这里是规则汇编;接入 MemorySQL 应用(app 后端)后是滚动总结。')
    return parts.join('\n')
  }

  function listProjects(args = {}) {
    const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 100)
    const includeEmpty = args.includeEmpty === true
    const rows = all(
      `SELECT p.id, p.name, p.path, p.updated_at AS updatedAt,
              COUNT(s.id) AS sessions,
              MAX(COALESCE(s.last_message_at, s.started_at, s.ended_at)) AS lastActive
         FROM projects p
         LEFT JOIN sessions s ON s.project_id = p.id AND s.deleted = 0
        WHERE p.deleted = 0
        GROUP BY p.id
        ${includeEmpty ? '' : 'HAVING sessions > 0'}
        ORDER BY COALESCE(lastActive, p.updated_at / 1000) DESC
        LIMIT ?`,
      limit
    )
    if (rows.length === 0) return '知识库里还没有项目。'
    if (args.format === 'json') {
      return JSON.stringify(rows.map((r) => ({ ...r, digest: null })), null, 2)
    }
    const lines = rows.map((r, i) => {
      const bits = [`${r.sessions} 个会话`]
      if (r.lastActive) bits.push(`最后活跃 ${fmtDate(r.lastActive)}`)
      return `${i + 1}. #${r.id} ${r.name}${r.path ? ` — ${r.path}` : ''}\n   ${bits.join(' · ')}`
    })
    return `# 项目列表(共 ${rows.length} 个)\n${lines.join('\n')}\n\n> 看某个项目: memorysql_get_project_brief({project}) 或 memorysql_get_context({project})。`
  }

  function listSessions(args = {}) {
    const keyword = typeof args.project === 'string' ? args.project : undefined
    const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined
    const agent = typeof args.agent === 'string' && args.agent.trim() ? args.agent.trim() : undefined
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100)
    const offset = Math.max(Number(args.offset) || 0, 0)
    const since = Number(args.since)
    const matched = resolveProjects({ project: keyword, cwd })
    if ((keyword || cwd) && matched.length === 0) return `未找到与"${keyword ?? cwd}"匹配的项目。`
    const where = ['s.deleted = 0']
    const params = []
    if (matched.length > 0) {
      where.push(`s.project_id IN (${matched.map(() => '?').join(',')})`)
      params.push(...matched.map((p) => p.id))
    }
    if (agent) {
      where.push('s.agent_type = ?')
      params.push(agent)
    }
    if (since > 0) {
      where.push('COALESCE(s.last_message_at, s.started_at, s.updated_at) >= ?')
      params.push(sinceCutoffSec(since))
    }
    const rows = all(
      `SELECT s.id, s.title, s.summary, s.started_at, s.last_message_at, s.agent_type, s.message_count,
              p.name AS project
         FROM sessions s LEFT JOIN projects p ON p.id = s.project_id
        WHERE ${where.join(' AND ')}
        ORDER BY COALESCE(s.last_message_at, s.started_at, s.updated_at) DESC
        LIMIT ? OFFSET ?`,
      ...params,
      limit,
      offset
    )
    if (rows.length === 0) return args.format === 'json' ? '[]' : '没有符合条件的会话。'
    if (args.format === 'json') {
      return JSON.stringify(
        rows.map((s) => ({
          id: s.id,
          title: s.title,
          summary: s.summary,
          agent: s.agent_type ?? null,
          project: s.project ?? null,
          startedAt: s.started_at ?? null,
          lastMessageAt: s.last_message_at ?? null,
          messageCount: s.message_count ?? null
        })),
        null,
        2
      )
    }
    return rows.map((s, i) => `${i + 1}. ${sessionLine(s)}`).join('\n')
  }

  function getSession(args = {}) {
    const id = Number(args.id)
    if (!id || Number.isNaN(id)) return '参数错误:需要数字 id'
    const session = get(
      'SELECT title, agent_type, started_at, last_message_at, summary FROM sessions WHERE id = ? AND deleted = 0',
      id
    )
    if (!session) return `未找到会话 #${id}`
    const total = (
      get('SELECT count(*) AS n FROM session_messages WHERE session_id = ?', id) ?? { n: 0 }
    ).n
    const tail = Number(args.tail)
    const messages = (
      tail > 0
        ? all(
            'SELECT role, content, ts, tool_name FROM session_messages WHERE session_id = ? ORDER BY seq DESC LIMIT ?',
            id,
            tail
          ).reverse()
        : all(
            'SELECT role, content, ts, tool_name FROM session_messages WHERE session_id = ? ORDER BY seq',
            id
          )
    )
    const omitted = tail > 0 && total > messages.length ? total - messages.length : 0
    const perMessage = args.full === true ? 20000 : 2000
    const totalCap = args.full === true ? 80000 : 40000
    const sep = '\n\n---\n\n'
    let budget = totalCap
    const kept = []
    let capped = false
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]
      const label = m.role === 'tool' ? `TOOL(${m.tool_name ?? 'tool'})` : String(m.role).toUpperCase()
      const line = `**${label}** ${fmtTime(m.ts)}\n${
        m.content.length > perMessage ? `${m.content.slice(0, perMessage)}…[截断]` : m.content
      }`
      const extra = line.length + (kept.length > 0 ? sep.length : 0)
      if (extra > budget) {
        capped = true
        break
      }
      kept.push(line)
      budget -= extra
    }
    kept.reverse()
    const head = `# ${session.title ?? `会话 #${id}`}\n- id: ${id}\n- agent: ${session.agent_type}\n- 开始: ${fmtTime(
      session.started_at
    )}\n- 最后: ${fmtTime(session.last_message_at)}\n- 消息数: ${total}${
      omitted > 0 ? `(本次取最后 ${messages.length} 条,已省略前 ${omitted} 条 — 用 tail 调整)` : ''
    }\n`
    const capNote = capped
      ? `\n\n> [输出已达 ${totalCap} 字符上限,保留了最近 ${kept.length}/${messages.length} 条(最早 ${
          messages.length - kept.length
        } 条未显示)。要看更早内容:tail=N 取最近 N 条]`
      : ''
    return `${head}\n${
      session.summary ? `> 摘要: ${clip(session.summary, 200)}\n\n` : ''
    }${kept.join(sep)}${capNote}`
  }

  function ftsExpr(query) {
    const tokens = query.split(/\s+/).filter((t) => t.length >= 3)
    if (tokens.length > 1) return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' AND ')
    return `"${query.replace(/"/g, '""')}"`
  }

  function search(args = {}, callOptions = {}) {
    const internal = callOptions.internal === true
    const query = String(args.query ?? '').trim()
    if (!query) return '参数错误:query 不能为空'
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100)
    const kind = typeof args.kind === 'string' ? args.kind : undefined
    if (kind && !['session', 'message', 'memory'].includes(kind)) {
      return '参数错误:kind 必须是 session/message/memory'
    }
    const agent = typeof args.agent === 'string' && args.agent.trim() ? args.agent.trim() : undefined
    const keyword = typeof args.project === 'string' && args.project.trim() ? args.project.trim() : undefined
    const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined
    let projectIds
    if (keyword || cwd) {
      const matched = resolveProjects({ project: keyword, cwd })
      if (matched.length === 0) return `未找到与"${keyword ?? cwd}"匹配的项目 — 项目过滤后无结果。可去掉 project 参数全库搜索。`
      projectIds = matched.map((p) => p.id)
    }
    const since = Number(args.since) > 0 ? sinceCutoffSec(Number(args.since)) : undefined
    const expr = ftsExpr(query)
    const hits = []

    const memoryWhere = ['m.deleted = 0', "m.status IN ('active','candidate')"]
    const memoryParams = []
    if (agent) {
      memoryWhere.push("(m.kind = 'persona' OR m.agent_type IS NULL OR m.agent_type = ?)")
      memoryParams.push(agent)
    }
    if (projectIds) {
      memoryWhere.push(`(m.scope = 'global' OR m.project_id IN (${projectIds.map(() => '?').join(',')}))`)
      memoryParams.push(...projectIds)
    }
    if (since) {
      memoryWhere.push('m.updated_at >= ?')
      memoryParams.push(since * 1000)
    }

    const sessionWhere = ['s.deleted = 0']
    const sessionParams = []
    if (agent) {
      sessionWhere.push('s.agent_type = ?')
      sessionParams.push(agent)
    }
    if (projectIds) {
      sessionWhere.push(`s.project_id IN (${projectIds.map(() => '?').join(',')})`)
      sessionParams.push(...projectIds)
    }
    if (since) {
      sessionWhere.push('COALESCE(s.last_message_at, s.started_at, s.updated_at) >= ?')
      sessionParams.push(since)
    }

    const messageWhere = ['s.deleted = 0']
    const messageParams = []
    if (agent) {
      messageWhere.push('s.agent_type = ?')
      messageParams.push(agent)
    }
    if (projectIds) {
      messageWhere.push(`s.project_id IN (${projectIds.map(() => '?').join(',')})`)
      messageParams.push(...projectIds)
    }
    if (since) {
      messageWhere.push('COALESCE(s.last_message_at, s.started_at, s.updated_at) >= ?')
      messageParams.push(since)
    }

    const searchFts = (sql, params) => {
      try {
        return all(sql, ...params)
      } catch {
        return []
      }
    }

    if (!kind || kind === 'memory') {
      const rows = searchFts(
        `SELECT m.id, m.content, m.kind, m.scope, m.agent_type, m.updated_at, bm25(memories_fts) AS score
           FROM memories_fts JOIN memories m ON m.id = memories_fts.rowid
          WHERE memories_fts MATCH ? AND ${memoryWhere.join(' AND ')}
          ORDER BY score LIMIT ?`,
        [expr, ...memoryParams, limit]
      )
      for (const row of rows) {
        hits.push({
          kind: 'memory',
          score: row.score ?? 0,
          memoryId: row.id,
          agent: row.agent_type ?? null,
          scope: row.scope ?? null,
          updatedAt: row.updated_at ?? null,
          snippet: snippet(row.content, query),
          line: `[memory·${row.scope === 'project' ? '项目' : '全局'}/${row.agent_type ?? '全局'}] [${row.kind}]\n   ${clip(
            row.content,
            160
          )}`
        })
      }
    }
    if (!kind || kind === 'session') {
      const rows = searchFts(
        `SELECT s.id, s.title, s.summary, s.agent_type, s.last_message_at, bm25(sessions_fts) AS score
           FROM sessions_fts JOIN sessions s ON s.id = sessions_fts.rowid
          WHERE sessions_fts MATCH ? AND ${sessionWhere.join(' AND ')}
          ORDER BY score LIMIT ?`,
        [expr, ...sessionParams, limit]
      )
      for (const row of rows) {
        const first = row.summary ? clip(String(row.summary).split('\n')[0] ?? '', 120) : ''
        hits.push({
          kind: 'session',
          score: row.score ?? 0,
          sessionId: row.id,
          title: row.title ?? '',
          agent: row.agent_type ?? null,
          lastMessageAt: row.last_message_at ?? null,
          snippet: snippet(`${row.title ?? ''}\n${row.summary ?? ''}`, query),
          line: `[session 会话#${row.id}/${row.agent_type}] ${row.title ?? '(无标题)'}${
            first ? ` — ${first}` : ''
          }`
        })
      }
    }
    if (!kind || kind === 'message') {
      const rows = searchFts(
        `SELECT m.id, m.session_id, m.content, s.title, s.agent_type, s.last_message_at,
                bm25(messages_fts) AS score
           FROM messages_fts JOIN session_messages m ON m.id = messages_fts.rowid
           JOIN sessions s ON s.id = m.session_id
          WHERE messages_fts MATCH ? AND ${messageWhere.join(' AND ')}
          ORDER BY score LIMIT ?`,
        [expr, ...messageParams, limit]
      )
      for (const row of rows) {
        hits.push({
          kind: 'message',
          score: row.score ?? 0,
          sessionId: row.session_id,
          title: row.title ?? '',
          agent: row.agent_type ?? null,
          lastMessageAt: row.last_message_at ?? null,
          snippet: snippet(row.content, query),
          line: `[message 会话#${row.session_id}/${row.agent_type}] ${row.title ?? '(无标题)'}\n   ${clip(
            row.content,
            200
          )}`
        })
      }
    }

    // trigram 对 <3 字符查询没有命中（中文两字词很常见）→ LIKE 兜底
    if (hits.length === 0) {
      const like = `%${escapeLike(query)}%`
      if (!kind || kind === 'memory') {
        const rows = all(
          `SELECT id, content, kind, scope, agent_type, updated_at FROM memories
            WHERE deleted = 0 AND status IN ('active','candidate') AND content LIKE ? ESCAPE '\\'
              ${agent ? "AND (kind = 'persona' OR agent_type IS NULL OR agent_type = ?)" : ''}
              ${projectIds ? `AND (scope = 'global' OR project_id IN (${projectIds.map(() => '?').join(',')}))` : ''}
              ${since ? 'AND updated_at >= ?' : ''}
            ORDER BY updated_at DESC LIMIT ?`,
          like,
          ...(agent ? [agent] : []),
          ...(projectIds ?? []),
          ...(since ? [since * 1000] : []),
          limit
        )
        for (const row of rows) {
          hits.push({
            kind: 'memory',
            score: 0,
            memoryId: row.id,
            agent: row.agent_type ?? null,
            scope: row.scope ?? null,
            updatedAt: row.updated_at ?? null,
            snippet: snippet(row.content, query),
            line: `[memory·${row.scope === 'project' ? '项目' : '全局'}/${row.agent_type ?? '全局'}] [${
              row.kind
            }]\n   ${clip(row.content, 160)}`
          })
        }
      }
      if (!kind || kind === 'session') {
        const rows = all(
          `SELECT s.id, s.title, s.summary, s.agent_type, s.last_message_at FROM sessions s
            WHERE s.deleted = 0 AND (s.title LIKE ? ESCAPE '\\' OR s.summary LIKE ? ESCAPE '\\')
              ${agent ? 'AND s.agent_type = ?' : ''}
              ${projectIds ? `AND s.project_id IN (${projectIds.map(() => '?').join(',')})` : ''}
              ${since ? 'AND COALESCE(s.last_message_at, s.started_at, s.updated_at) >= ?' : ''}
            ORDER BY COALESCE(s.last_message_at, s.started_at, s.updated_at) DESC LIMIT ?`,
          like,
          like,
          ...(agent ? [agent] : []),
          ...(projectIds ?? []),
          ...(since ? [since] : []),
          limit
        )
        for (const row of rows) {
          const first = row.summary ? clip(String(row.summary).split('\n')[0] ?? '', 120) : ''
          hits.push({
            kind: 'session',
            score: 0,
            sessionId: row.id,
            title: row.title ?? '',
            agent: row.agent_type ?? null,
            lastMessageAt: row.last_message_at ?? null,
            snippet: snippet(`${row.title ?? ''}\n${row.summary ?? ''}`, query),
            line: `[session 会话#${row.id}/${row.agent_type}] ${row.title ?? '(无标题)'}${
              first ? ` — ${first}` : ''
            }`
          })
        }
      }
      if (!kind || kind === 'message') {
        const rows = all(
          `SELECT m.session_id, m.content, s.title, s.agent_type, s.last_message_at FROM session_messages m
             JOIN sessions s ON s.id = m.session_id
            WHERE s.deleted = 0 AND m.content LIKE ? ESCAPE '\\'
              ${agent ? 'AND s.agent_type = ?' : ''}
              ${projectIds ? `AND s.project_id IN (${projectIds.map(() => '?').join(',')})` : ''}
              ${since ? 'AND COALESCE(s.last_message_at, s.started_at, s.updated_at) >= ?' : ''}
            ORDER BY m.id DESC LIMIT ?`,
          like,
          ...(agent ? [agent] : []),
          ...(projectIds ?? []),
          ...(since ? [since] : []),
          limit
        )
        for (const row of rows) {
          hits.push({
            kind: 'message',
            score: 0,
            sessionId: row.session_id,
            title: row.title ?? '',
            agent: row.agent_type ?? null,
            lastMessageAt: row.last_message_at ?? null,
            snippet: snippet(row.content, query),
            line: `[message 会话#${row.session_id}/${row.agent_type}] ${row.title ?? '(无标题)'}\n   ${clip(
              row.content,
              200
            )}`
          })
        }
      }
    }

    if (hits.length === 0) {
      if (args.format === 'json') return '[]'
      return `未找到与"${query}"相关的记录。`
    }
    hits.sort((a, b) => a.score - b.score)
    const top = hits.slice(0, limit)
    // 页面自己的搜索只是翻看，不算「被召回」，也不推高记忆热度。
    if (!internal) {
      touchMemories(top.filter((h) => h.memoryId).map((h) => h.memoryId))
    }
    // agent 的整库检索算一次「搜索」；页面自己的搜索不计入，
    // 否则召回率会被用户翻记忆页的行为冲淡。
    if (!internal && (!kind || kind === 'memory')) {
      const recalled = top.filter((h) => h.kind === 'memory').length
      note('searches', 1)
      if (recalled > 0) {
        note('found', 1)
        note('recalled', recalled)
      }
    }
    if (args.format === 'json') {
      return JSON.stringify(
        top.map(({ line, ...rest }) => rest),
        null,
        2
      )
    }
    return top.map((h, i) => `${i + 1}. ${h.line}`).join('\n')
  }

  function write(args = {}) {
    const kind = String(args.kind ?? 'fact')
    const content = String(args.content ?? '').trim()
    if (!VALID_KINDS.has(kind)) return '写入失败:kind 必须是 fact/preference/persona/decision'
    if (!content) return '写入失败:content 不能为空'
    const dup = get('SELECT id FROM memories WHERE content = ? AND deleted = 0 LIMIT 1', content)
    if (dup) return `已存在相同内容的记忆 #${dup.id},未重复写入。如需补充请合并进那条记忆。`
    const agent = typeof args.agent === 'string' && args.agent.trim() ? args.agent.trim() : undefined
    const hasProjectArg = Boolean(args.project || args.cwd)
    const project = hasProjectArg ? findProjectStrict({ project: args.project, cwd: args.cwd }) : null
    const scopeArg = args.scope === 'project' || args.scope === 'global' ? args.scope : undefined
    // 给了 project/cwd 就应当写成项目记忆；没命中就报错，不能悄悄落到全局。
    const scope = scopeArg ?? (hasProjectArg ? 'project' : 'global')
    if (scope === 'project' && !project) {
      return `写入失败:未找到项目「${args.project ?? args.cwd ?? ''}」,无法写入项目记忆(可先不带 project 写成全局记忆)`
    }
    const tags = (Array.isArray(args.tags) ? args.tags : [])
      .map((t) => String(t).trim())
      .filter(Boolean)
      .slice(0, 10)
    const now = Date.now()
    const id = Number(
      run(
        `INSERT INTO memories (kind, content, source, agent_type, status, scope, project_id, tags,
                               locked, created_at, updated_at, deleted)
         VALUES (?, ?, 'agent:mcp', ?, 'active', ?, ?, ?, 0, ?, ?, 0)`,
        kind,
        content,
        agent ?? null,
        scope,
        scope === 'project' ? project?.id ?? null : null,
        tags.length ? JSON.stringify(tags) : null,
        now,
        now
      ).lastInsertRowid
    )
    note('created', 1, 'agent')
    secureDbFiles()
    const bits = [`kind=${kind}`, `scope=${scope}`]
    if (agent) bits.push(`agent=${agent}`)
    if (project) bits.push(`project=${project.name}`)
    if (tags.length) bits.push(`tags=${tags.join(',')}`)
    return `已写入记忆 #${id} (${bits.join(', ')})`
  }

  function logProgress(args = {}) {
    const projectName = String(args.project ?? '').trim()
    const done = String(args.done ?? '').trim()
    if (!projectName) return '写入失败:project 不能为空'
    if (!done) return '写入失败:done 不能为空'
    const next = String(args.next ?? '').trim()
    const issues = String(args.issues ?? '').trim()
    const agent = typeof args.agent === 'string' && args.agent.trim() ? args.agent.trim() : undefined
    const matched = findProjectStrict({ project: projectName, cwd: args.cwd })
    const lines = [`[进度] 项目「${projectName}」`, `- 完成: ${done}`]
    if (next) lines.push(`- 下一步: ${next}`)
    if (issues) lines.push(`- 问题: ${issues}`)
    const now = Date.now()
    const id = Number(
      run(
        `INSERT INTO memories (kind, content, source, agent_type, status, scope, project_id,
                               locked, created_at, updated_at, deleted)
         VALUES ('fact', ?, 'agent:mcp:log_progress', ?, 'candidate', ?, ?, 0, ?, ?, 0)`,
        lines.join('\n'),
        agent ?? null,
        matched ? 'project' : 'global',
        matched?.id ?? null,
        now,
        now
      ).lastInsertRowid
    )
    note('created', 1, 'agent')
    secureDbFiles()
    const bits = [`#${id}`]
    if (matched) bits.push(`关联项目 ${matched.name}`)
    else bits.push('项目未匹配,未关联')
    return `已记录收工进度(${bits.join(', ')})。该条为候选记忆:会出现在交接简报的「待确认进度」并作为项目总结素材。`
  }

  function stats() {
    const count = (sql) => Number(get(sql)?.n ?? 0)
    let dbBytes = null
    if (!inMemory) {
      try {
        dbBytes = fs.statSync(file).size
      } catch {
        /* not written yet */
      }
    }
    return JSON.stringify(
      {
        sessions: count('SELECT count(*) AS n FROM sessions WHERE deleted = 0'),
        subagentSessions: 0,
        messages: count('SELECT count(*) AS n FROM session_messages'),
        projects: count('SELECT count(*) AS n FROM projects WHERE deleted = 0'),
        memories: count('SELECT count(*) AS n FROM memories WHERE deleted = 0'),
        activeMemories: count("SELECT count(*) AS n FROM memories WHERE deleted = 0 AND status = 'active'"),
        lastSessionAt:
          get(
            'SELECT MAX(COALESCE(last_message_at, started_at, ended_at)) AS ts FROM sessions WHERE deleted = 0'
          )?.ts ?? null,
        dbBytes
      },
      null,
      2
    )
  }

  function insertMessages(sessionId, list, startSeq) {
    for (let i = 0; i < list.length; i += 1) {
      const m = list[i]
      run(
        'INSERT INTO session_messages (session_id, seq, role, content, ts, tool_name) VALUES (?, ?, ?, ?, ?, ?)',
        sessionId,
        startSeq + i,
        m.role,
        m.content,
        m.ts ?? null,
        m.toolName ?? null
      )
    }
  }

  function messageStats(sessionId) {
    const row = get(
      `SELECT count(*) AS n, max(ts) AS lastTs FROM session_messages WHERE session_id = ?`,
      sessionId
    )
    const tools = get(
      "SELECT count(*) AS n FROM session_messages WHERE session_id = ? AND role = 'tool'",
      sessionId
    )
    return {
      count: Number(row?.n ?? 0),
      lastTs: row?.lastTs ?? null,
      toolCalls: Number(tools?.n ?? 0)
    }
  }

  // 只追加，不因为客户端压缩/裁剪视图就删除已存历史。
  //
  // 对齐口径：网关回写的历史只有 user/assistant（没有 tool 行），也没有 ts；
  // 而从应用导入的会话可能带 tool 行和 ts。所以：
  // - 比较对齐时只看 role + content；
  // - 跳过已存的 tool 行（网关 capture 从来不带它们）。
  // 否则导入过的会话经网关续写时，会把整段历史再追加一遍。
  function syncMessages(sessionId, messages, { replace = false } = {}) {
    if (replace) {
      run('DELETE FROM session_messages WHERE session_id = ?', sessionId)
      insertMessages(sessionId, messages, 0)
      return messageStats(sessionId)
    }
    const stored = all(
      'SELECT seq, role, content, ts, tool_name FROM session_messages WHERE session_id = ? ORDER BY seq',
      sessionId
    )
    if (stored.length === 0) {
      insertMessages(sessionId, messages, 0)
      return messageStats(sessionId)
    }
    const incomingHasTool = messages.some((m) => m.role === 'tool')
    const visible = incomingHasTool ? stored : stored.filter((m) => m.role !== 'tool')
    const same = (a, b) => {
      if (!a || !b) return false
      if (a.role !== b.role || a.content !== b.content) return false
      // 带 tool 的导入（非网关回写）仍按完整字段比较；网关侧没有 ts。
      if (!incomingHasTool) return true
      return (a.ts ?? null) === (b.ts ?? null) && (a.tool_name ?? null) === (b.toolName ?? null)
    }
    const last = stored[stored.length - 1]
    const nextSeq = Number(last.seq) + 1
    const visibleLast = visible[visible.length - 1]

    // 纯追加：客户端把已存的最后一条原样带回来了（tool 行不参与对齐）。
    if (messages.length > visible.length && same(visibleLast, messages[visible.length - 1])) {
      insertMessages(sessionId, messages.slice(visible.length), nextSeq)
      return messageStats(sessionId)
    }
    // 客户端这次没有更多内容（压缩后的历史以同一条结尾）：不动档案。
    if (messages.length <= visible.length && same(visibleLast, messages[messages.length - 1])) {
      return messageStats(sessionId)
    }

    // 压缩/改写：找「已存可见历史的最长后缀」在客户端历史里出现的位置，
    // 只追加它后面的新消息。摘要等新前缀不写档案（它只是已有内容的压缩）。
    const tail = visible.slice(-200)
    let overlap = 0
    let at = -1
    let candidates = 0
    for (let j = messages.length - 1; j >= 0 && candidates < 20; j -= 1) {
      if (!same(visibleLast, messages[j])) continue
      candidates += 1
      let k = 1
      while (
        k < tail.length &&
        j - k >= 0 &&
        same(tail[tail.length - 1 - k], messages[j - k])
      ) {
        k += 1
      }
      if (k > overlap) {
        overlap = k
        at = j - k + 1
      }
      if (overlap === tail.length) break
    }
    if (overlap > 0) {
      const start = at + overlap
      if (start < messages.length) {
        insertMessages(sessionId, messages.slice(start), nextSeq)
      }
      return messageStats(sessionId)
    }
    // 客户端发的是档案的前缀（跳过 tool 行后）：没有新内容。
    if (messages.length <= visible.length) {
      if (visible.slice(0, messages.length).every((m, i) => same(m, messages[i]))) {
        return messageStats(sessionId)
      }
    }
    // 完全对不上：追加全部，宁可多一条，也不删已经存下的历史。
    insertMessages(sessionId, messages, nextSeq)
    return messageStats(sessionId)
  }

  function importSession(args = {}) {
    const agent = String(args.agent ?? '').trim()
    const externalId = String(args.externalId ?? '').trim()
    if (!agent) return '导入失败:agent 不能为空'
    if (!externalId) return '导入失败:externalId 不能为空'
    const incoming = Array.isArray(args.messages) ? args.messages : []
    if (incoming.length === 0) return '导入失败:messages 不能为空'
    if (incoming.length > MAX_CAPTURE_MESSAGES) {
      return `导入失败:单次最多 ${MAX_CAPTURE_MESSAGES} 条消息(请分页/只传尾部)`
    }
    const roles = new Set(['user', 'assistant', 'tool', 'system'])
    const messages = []
    for (let i = 0; i < incoming.length; i += 1) {
      const m = incoming[i] && typeof incoming[i] === 'object' ? incoming[i] : {}
      const role = String(m.role ?? '')
      const content = typeof m.content === 'string' ? m.content : ''
      if (!roles.has(role)) return `导入失败:messages[${i}].role 必须是 user/assistant/tool/system`
      if (!content) continue
      const msg = { role, content }
      const ts = Number(m.ts)
      if (Number.isFinite(ts) && ts > 0) msg.ts = Math.floor(ts)
      if (typeof m.toolName === 'string' && m.toolName) msg.toolName = m.toolName
      messages.push(msg)
    }
    if (messages.length === 0) return '导入失败:没有有效消息'

    const existing = get(
      'SELECT id, message_count, raw_path, cwd, project_id, title, deleted FROM sessions WHERE agent_type = ? AND external_id = ?',
      agent,
      externalId
    )
    if (existing && existing.deleted === 1 && args.revive !== true) {
      return JSON.stringify({ id: existing.id, outcome: 'skipped-deleted', messages: 0 })
    }
    if (existing && existing.message_count > messages.length) {
      const gatewayOwned = String(existing.raw_path ?? '').startsWith('magpie-gateway:')
      if (!gatewayOwned) {
        return `已存在更完整的会话 #${existing.id}(${existing.message_count} 条,来自源文件),跳过网关回写。`
      }
      // 网关捕获的会话允许变短：syncMessages 只追加，不删已存历史。
    }

    const titleArg = typeof args.title === 'string' ? args.title.trim() : ''
    const firstUser = messages.find((m) => m.role === 'user')?.content ?? ''
    const title = titleArg || firstLine(firstUser) || externalId
    const startedAt = Number(args.startedAt)
    const endedAt = Number(args.endedAt)
    const cwdArg = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined
    // 项目按仓库根（有 .git）或精确 cwd 建；不要复用最长祖先项目，
    // 否则一次 $HOME 会话会把所有子目录都记到 $HOME 项目里。
    const cwd = cwdArg
    const projectId = cwdArg ? ensureProject(projectRootFor(cwdArg)) : null
    let lastMessageAt = null
    for (const m of messages) {
      if (m.ts && (lastMessageAt == null || m.ts > lastMessageAt)) lastMessageAt = m.ts
    }
    if (lastMessageAt == null && Number.isFinite(endedAt) && endedAt > 0) lastMessageAt = Math.floor(endedAt)
    const toolCalls = messages.filter((m) => m.role === 'tool').length
    const now = Date.now()
    const rawPath = `magpie-gateway:${agent}`
    const result = { count: messages.length }

    const outcome = db.tx(() => {
      let sessionId
      if (existing) {
        sessionId = existing.id
        const sync = syncMessages(sessionId, messages, { replace: args.replace === true })
        run(
          `UPDATE sessions SET project_id = COALESCE(?, project_id), cwd = COALESCE(?, cwd),
             started_at = COALESCE(?, started_at), ended_at = COALESCE(?, ended_at),
             last_message_at = COALESCE(?, last_message_at), title = ?, raw_path = ?,
             message_count = ?, tool_call_count = ?, updated_at = ?, deleted = 0
           WHERE id = ?`,
          projectId,
          cwd ?? null,
          Number.isFinite(startedAt) && startedAt > 0 ? Math.floor(startedAt) : null,
          Number.isFinite(endedAt) && endedAt > 0 ? Math.floor(endedAt) : null,
          sync.lastTs ?? lastMessageAt,
          existing.title || titleArg || title,
          rawPath,
          sync.count,
          sync.toolCalls,
          now,
          sessionId
        )
        result.count = sync.count
        return 'updated'
      }
      sessionId = Number(
        run(
          `INSERT INTO sessions (agent_type, external_id, project_id, cwd, started_at, ended_at,
             last_message_at, title, summary, raw_path, message_count, tool_call_count, updated_at, deleted)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, 0)`,
          agent,
          externalId,
          projectId,
          cwd ?? null,
          Number.isFinite(startedAt) && startedAt > 0 ? Math.floor(startedAt) : null,
          Number.isFinite(endedAt) && endedAt > 0 ? Math.floor(endedAt) : null,
          lastMessageAt,
          title,
          rawPath,
          messages.length,
          toolCalls,
          now
        ).lastInsertRowid
      )
      insertMessages(sessionId, messages, 0)
      return 'imported'
    })
    const row = get('SELECT id FROM sessions WHERE agent_type = ? AND external_id = ?', agent, externalId)
    secureDbFiles()
    return JSON.stringify({ id: row?.id ?? null, outcome, messages: result.count })
  }

  // ----- LLM 项目总结与整理 ------------------------------------------------
  //
  // 模型走 magpie 网关（loopback 免 key）：默认用 magpie 记忆蒸馏上次的
  // lastModel，页面上可以改。蒸馏/整理都在后台跑，页面轮询进度，不占工具
  // 调用的 55s 超时。
  const llm = {
    chat: (messages, opts) =>
      options.llm?.chat ? options.llm.chat(messages, opts) : llmChat(options, messages, opts),
    models: () => (options.llm?.models ? options.llm.models() : llmListModels(options)),
    resolveModel: (preferred) =>
      options.llm?.resolveModel ? options.llm.resolveModel(preferred) : llmResolveModel(options, preferred)
  }

  const UI_KINDS = ['persona', 'preference', 'fact', 'decision']
  const statePath = inMemory ? null : path.join(dataDir, 'distill.json')
  let stateWritable = true
  const defaultState = () => ({
    // 旧「从对话学习」状态保留（手动 API 仍可用），页面不再暴露
    on: false,
    model: typeof options.model === 'string' ? options.model.trim() : '',
    days: 7,
    autoDigest: false,
    // 项目总结：会话安静 quiet 分钟后用 LLM 生成/更新
    digestOn: false,
    digestQuietMinutes: 30,
    digestLast: 0,
    digestAdded: 0,
    digestModel: '',
    digestError: '',
    // 整理记忆：每 dreamEveryHours 小时一次
    dream: false,
    dreamEveryHours: 24,
    dreamSince: 0,
    dreamt: 0,
    dreamError: '',
    changes: [],
    // 最近一次「撤销整理」的结果（页面用它解释为什么没有可撤销记录）
    dreamUndoAt: 0,
    dreamUndoRestored: 0,
    dreamUndoKept: 0,
    // 记忆注入：默认关；injectAll=true 注入全部，否则只注入 injectAgents
    inject: false,
    injectAll: true,
    injectAgents: [],
    last: 0,
    lastModel: '',
    added: 0,
    error: ''
  })
  function loadState() {
    const base = defaultState()
    if (!statePath) return base
    try {
      const loaded = { ...base, ...JSON.parse(fs.readFileSync(statePath, 'utf8')) }
      loaded.inject = loaded.inject === true
      loaded.injectAgents = Array.isArray(loaded.injectAgents)
        ? loaded.injectAgents.map((v) => String(v).trim().toLowerCase()).filter(Boolean)
        : []
      if (typeof loaded.injectAll !== 'boolean') loaded.injectAll = loaded.injectAgents.length === 0
      const int = (value, fallback, min, max) => {
        const n = Number(value)
        return Number.isFinite(n) ? Math.min(Math.max(Math.floor(n), min), max) : fallback
      }
      loaded.digestOn = loaded.digestOn === true
      loaded.digestQuietMinutes = int(loaded.digestQuietMinutes, 30, 1, 1440)
      loaded.dreamEveryHours = int(loaded.dreamEveryHours, 24, 1, 720)
      loaded.dreamSince = Number(loaded.dreamSince) || 0
      try {
        fs.chmodSync(statePath, 0o600)
      } catch {
        /* Windows 不认 POSIX 权限位 */
      }
      return loaded
    } catch (err) {
      // 读坏了 ≠ 没有设置：先把坏文件留一份，别让下一次 saveState 悄悄覆盖。
      if (err?.code !== 'ENOENT') {
        try {
          const bad = `${statePath}.bad-${Date.now()}`
          fs.renameSync(statePath, bad)
          base.stateRecovery = `设置文件无法读取，已备份为 ${path.basename(bad)}（当前用默认设置）`
        } catch {
          stateWritable = false
          base.stateRecovery = '设置文件无法读取（当前用默认设置，原文件未改动）'
        }
      }
      return base
    }
  }
  const distill = loadState()
  distill.running = false
  distill.job = ''
  distill.doing = 0
  distill.of = 0
  distill.left = 0
  if (!distill.model) distill.model = magpieMemoryModel() || ''
  importLegacyTidyChanges()
  // distill.json 坏了但库里还有撤销记录：把展示用的 changes 补回来。
  if (distill.stateRecovery) {
    const pending = tidyChanges()
    if (pending.length > 0) distill.changes = pending
  }

  function saveState() {
    if (!statePath || !stateWritable) return
    const data = { ...distill }
    delete data.running
    delete data.job
    delete data.doing
    delete data.of
    delete data.left
    delete data.stateRecovery
    try {
      const tmp = `${statePath}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
      try {
        fs.chmodSync(tmp, 0o600)
      } catch {
        /* Windows */
      }
      fs.renameSync(tmp, statePath)
      try {
        fs.chmodSync(statePath, 0o600)
      } catch {
        /* Windows */
      }
    } catch {
      /* 状态文件只是展示用 */
    }
  }

  function tagList(value) {
    try {
      const arr = JSON.parse(value || '[]')
      return Array.isArray(arr) ? arr : []
    } catch {
      return []
    }
  }

  function projectNameOf(id) {
    if (!id) return null
    return get('SELECT name FROM projects WHERE id = ?', id)?.name ?? null
  }

  function memoryRow(row) {
    return {
      id: row.id,
      kind: row.kind,
      text: row.content,
      scope: row.scope,
      projectId: row.project_id ?? null,
      project: projectNameOf(row.project_id),
      agent: row.agent_type ?? null,
      status: row.status,
      tags: tagList(row.tags),
      locked: row.locked === 1,
      why: row.why ?? '',
      source: row.source ?? '',
      sourceSessionId: row.source_session_id ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      accessCount: row.access_count ?? 0,
      lastAccessAt: row.last_access_at ?? null
    }
  }

  function listMemories(args = {}) {
    const status = args.status === 'candidate' ? 'candidate' : args.status === 'archived' ? 'archived' : 'active'
    const statusSql =
      status === 'archived' ? "status IN ('archived','superseded')" : `status = '${status}'`
    const where = ['deleted = 0', statusSql]
    const params = []
    const scope = typeof args.scope === 'string' ? args.scope : ''
    if (scope === 'global') where.push("scope = 'global'")
    else if (scope === 'project') where.push("scope = 'project'")
    else if (scope.startsWith('project:')) {
      const id = Number(scope.slice('project:'.length))
      if (Number.isInteger(id)) {
        where.push('project_id = ?')
        params.push(id)
      }
    }
    const q = String(args.q ?? '').trim()
    if (q) {
      where.push("(content LIKE ? ESCAPE '\\' OR why LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')")
      const like = `%${escapeLike(q)}%`
      params.push(like, like, like)
    }
    const limit = Math.min(Math.max(Number(args.limit) || 200, 1), 500)
    const rows = all(
      `SELECT id, kind, content, scope, project_id, agent_type, status, tags, locked, why, source,
              source_session_id, created_at, updated_at, access_count, last_access_at
         FROM memories WHERE ${where.join(' AND ')}
        ORDER BY locked DESC, updated_at DESC LIMIT ?`,
      ...params,
      limit
    )
    const count = (sql) => Number(get(sql)?.n ?? 0)
    return {
      memories: rows.map(memoryRow),
      counts: {
        active: count("SELECT count(*) AS n FROM memories WHERE deleted = 0 AND status = 'active'"),
        candidate: count("SELECT count(*) AS n FROM memories WHERE deleted = 0 AND status = 'candidate'"),
        archived: count(
          "SELECT count(*) AS n FROM memories WHERE deleted = 0 AND status IN ('archived','superseded')"
        )
      },
      projects: all('SELECT id, name FROM projects WHERE deleted = 0 ORDER BY updated_at DESC'),
      status,
      scope
    }
  }

  function saveMemory(args = {}) {
    const id = Number(args.id)
    const text = String(args.text ?? '').trim()
    if (!text) return { ok: false, error: '内容不能为空' }
    if (text.length > 4000) return { ok: false, error: '内容太长（最多 4000 字）' }
    const kind = UI_KINDS.includes(args.kind) ? args.kind : 'fact'
    const scope = args.scope === 'project' ? 'project' : 'global'
    let projectId = null
    if (scope === 'project') {
      projectId = Number(args.projectId)
      if (!Number.isInteger(projectId) || !get('SELECT id FROM projects WHERE id = ? AND deleted = 0', projectId)) {
        return { ok: false, error: '项目记忆需要选择一个项目' }
      }
    }
    const tags = (Array.isArray(args.tags) ? args.tags : [])
      .map((t) => String(t).trim())
      .filter(Boolean)
      .slice(0, 10)
    const why = String(args.why ?? '').trim().slice(0, 500)
    const now = Date.now()
    if (id) {
      const before = get(
        'SELECT content, kind, scope, project_id, tags, why, locked FROM memories WHERE id = ? AND deleted = 0',
        id
      )
      if (!before) {
        return { ok: false, error: '记忆不存在' }
      }
      const tagsJson = tags.length ? JSON.stringify(tags) : null
      run(
        `UPDATE memories SET content=?, kind=?, scope=?, project_id=?, tags=?, why=?, locked=1, updated_at=?
          WHERE id=?`,
        text,
        kind,
        scope,
        projectId,
        tagsJson,
        why || null,
        now,
        id
      )
      // 编辑记忆算「更新」；只点保存、什么都没改就不计。
      const changed =
        before.content !== text ||
        before.kind !== kind ||
        before.scope !== scope ||
        (before.project_id ?? null) !== projectId ||
        (before.tags ?? null) !== tagsJson ||
        (before.why ?? null) !== (why || null) ||
        Number(before.locked) !== 1
      if (changed) note('updated', 1)
      secureDbFiles()
      return { ok: true, id }
    }
    const dup = get('SELECT id FROM memories WHERE content = ? AND deleted = 0 LIMIT 1', text)
    if (dup) return { ok: false, error: `已存在相同内容的记忆 #${dup.id}` }
    const newId = Number(
      run(
        `INSERT INTO memories (kind, content, source, agent_type, status, scope, project_id, tags,
                               locked, confidence, access_count, why, created_at, updated_at, deleted)
         VALUES (?, ?, 'user', NULL, 'active', ?, ?, ?, 1, 1.0, 0, ?, ?, ?, 0)`,
        kind,
        text,
        scope,
        projectId,
        tags.length ? JSON.stringify(tags) : null,
        why || null,
        now,
        now
      ).lastInsertRowid
    )
    note('created', 1, 'user')
    secureDbFiles()
    return { ok: true, id: newId }
  }

  function setMemoryStatus(args = {}) {
    const ids = (Array.isArray(args.ids) ? args.ids : [])
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0)
    const status = ['active', 'candidate', 'archived'].includes(args.status) ? args.status : ''
    if (ids.length === 0 || !status) return { ok: false, error: '参数错误' }
    const marks = ids.map(() => '?').join(',')
    const before = all(`SELECT id, status FROM memories WHERE id IN (${marks}) AND deleted = 0`, ...ids)
    const res = run(
      `UPDATE memories SET status=?, updated_at=? WHERE id IN (${marks}) AND deleted=0`,
      status,
      Date.now(),
      ...ids
    )
    // 从「使用中/待确认」变成归档 = 一条记忆离开使用；归档→归档、恢复都不计。
    const leaving =
      status === 'archived'
        ? before.filter((row) => row.status === 'active' || row.status === 'candidate').length
        : 0
    if (leaving) note('cleaned', leaving, 'you')
    return { ok: true, count: Number(res.changes ?? ids.length) }
  }

  function removeMemories(args = {}) {
    const ids = (Array.isArray(args.ids) ? args.ids : [])
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0)
    if (ids.length === 0) return { ok: false, error: '参数错误' }
    const marks = ids.map(() => '?').join(',')
    // 只有还在使用的记忆被删才算「清理」；删已归档的不重复计。
    const live = get(
      `SELECT count(*) AS n FROM memories
        WHERE id IN (${marks}) AND deleted = 0 AND status IN ('active','candidate')`,
      ...ids
    )
    const res = run(
      `UPDATE memories SET deleted=1, updated_at=? WHERE id IN (${marks})`,
      Date.now(),
      ...ids
    )
    if (Number(live?.n) > 0) note('cleaned', Number(live.n), 'you')
    return { ok: true, count: Number(res.changes ?? ids.length) }
  }

  function pinMemory(args = {}) {
    const id = Number(args.id)
    if (!Number.isInteger(id) || id <= 0) return { ok: false, error: '参数错误' }
    const before = get('SELECT locked FROM memories WHERE id = ? AND deleted = 0', id)
    if (!before) return { ok: false, error: '记忆不存在' }
    const locked = args.pinned ? 1 : 0
    run('UPDATE memories SET locked = ?, updated_at = ? WHERE id = ? AND deleted = 0', locked, Date.now(), id)
    if (Number(before.locked) !== locked) note('updated', 1)
    return { ok: true }
  }

  // 页面「删除会话」：打 tombstone（deleted=1），之后不再出现在列表/搜索/续接包。
  // 网关回写遇到 deleted=1 的会话默认跳过（见 importSession），否则下一轮心跳会把它复活。
  function deleteSessions(args = {}) {
    const input = Array.isArray(args.ids) ? args.ids : [args.id]
    const ids = [...new Set(input.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 200)
    if (ids.length === 0) return { ok: false, error: '缺少会话 id' }
    const marks = ids.map(() => '?').join(',')
    const rows = all(`SELECT id FROM sessions WHERE id IN (${marks}) AND deleted = 0`, ...ids)
    if (rows.length === 0) return { ok: false, error: '会话不存在或已删除' }
    run(`UPDATE sessions SET deleted = 1, updated_at = ? WHERE id IN (${marks})`, Date.now(), ...ids)
    return { ok: true, count: rows.length, ids: rows.map((r) => r.id) }
  }

  // 页面重命名会话标题：只改插件库里的 title（FTS 由触发器同步），
  // 不改各 agent 自己的存储；同一会话后续回写默认保留这个标题。
  function renameSession(args = {}) {
    const id = Number(args.id)
    if (!Number.isInteger(id) || id <= 0) return { ok: false, error: '缺少会话 id' }
    const title = typeof args.title === 'string' ? args.title.trim().replace(/\s+/g, ' ') : ''
    if (!title) return { ok: false, error: '标题不能为空' }
    if (title.length > 200) return { ok: false, error: '标题最长 200 个字符' }
    const row = get('SELECT id, title FROM sessions WHERE id = ? AND deleted = 0', id)
    if (!row) return { ok: false, error: '会话不存在或已删除' }
    if (row.title === title) return { ok: true, id, title, unchanged: true }
    run('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?', title, Date.now(), id)
    return { ok: true, id, title }
  }

  // ----- 从 MemorySQL 应用导入 -------------------------------------------
  // 桌面应用全量扫描各 agent 自己的存储，而插件只能看到经过 magpie 网关的
  // 对话，所以方向是「应用库 → 插件库」：页面列出应用里的会话，用户勾选后
  // 按 (agent_type, external_id) 合并进插件库。只读应用库，从不写它。
  // 是否开启、应用数据目录存 meta（跟 distill.json 的 LLM 设置分开）。
  function appImportConfig() {
    const read = (key, fallback = '') => {
      const row = get('SELECT value FROM meta WHERE key = ?', key)
      return row ? String(row.value) : fallback
    }
    return {
      enabled: read('app_import_enabled', '0') === '1',
      dataDir: read('app_import_data_dir', '')
    }
  }

  function saveAppImportConfig(config) {
    run(
      "INSERT OR REPLACE INTO meta(key, value) VALUES ('app_import_enabled', ?)",
      config.enabled ? '1' : '0'
    )
    run(
      "INSERT OR REPLACE INTO meta(key, value) VALUES ('app_import_data_dir', ?)",
      config.dataDir || ''
    )
  }

  function setAppImport(args = {}) {
    const config = appImportConfig()
    if (typeof args.enabled === 'boolean') config.enabled = args.enabled
    if (typeof args.dataDir === 'string') {
      const raw = args.dataDir.trim()
      if (raw && !path.isAbsolute(raw)) {
        return { ok: false, error: '应用数据目录必须是绝对路径（目录或 memory.db）' }
      }
      config.dataDir = raw
    }
    saveAppImportConfig(config)
    return { ok: true, ...config }
  }

  async function appImportStatus() {
    const config = appImportConfig()
    const total = Number(
      (get('SELECT count(*) AS n FROM sessions WHERE deleted = 0') ?? { n: 0 }).n
    )
    const base = {
      ok: true,
      enabled: config.enabled,
      dataDir: config.dataDir,
      total,
      defaultPaths: appDbCandidates()
    }
    // 导入没开启时完全不碰应用库；开启后状态也只做文件级检查（读 16 字节头），
    // 不打开数据库 —— 只读连接也可能在 WAL 库旁边创建 -wal/-shm。
    if (!config.enabled) {
      return { ...base, available: null, dbPath: '', app: null, error: '' }
    }
    const resolved = resolveAppDbPath(config.dataDir)
    if (resolved.error) return { ...base, available: false, error: resolved.error }
    if (!sqliteHeaderOK(resolved.path)) {
      return {
        ...base,
        available: false,
        dbPath: resolved.path,
        app: null,
        error: `不是 SQLite 数据库：${resolved.path}`
      }
    }
    return { ...base, available: true, dbPath: resolved.path, app: null, error: '' }
  }

  /** 只读 16 字节魔数：不打开数据库，不会在应用目录里创建 -wal/-shm。 */
  function sqliteHeaderOK(file) {
    try {
      const fd = fs.openSync(file, 'r')
      const buf = Buffer.alloc(16)
      const read = fs.readSync(fd, buf, 0, 16, 0)
      fs.closeSync(fd)
      return read === 16 && buf.toString('utf8') === 'SQLite format 3\u0000'
    } catch {
      return false
    }
  }

  async function listAppImportSessions(args = {}) {
    const config = appImportConfig()
    if (!config.enabled) return { ok: false, error: '先在页面上开启「从 MemorySQL 应用导入」' }
    const resolved = resolveAppDbPath(config.dataDir)
    if (resolved.error) return { ok: false, error: resolved.error }
    const project = typeof args.project === 'string' ? args.project.trim() : ''
    const cwd = typeof args.cwd === 'string' ? args.cwd.trim() : ''
    const agent = typeof args.agent === 'string' ? args.agent.trim() : ''
    const out = await listAppSessions({
      dbPath: resolved.path,
      project: project || cwd,
      agent,
      q: args.q,
      limit: args.limit,
      offset: args.offset,
      cacheDir: appReadCacheDir
    })
    if (!out.ok) return out
    // 已导入：插件库里已有同一 (agent_type, external_id)；再导入只做合并。
    const sessions = out.sessions.map((session) => {
      const existing = session.agent
        ? get(
            'SELECT id, message_count FROM sessions WHERE agent_type = ? AND external_id = ? AND deleted = 0',
            session.agent,
            session.externalId
          )
        : undefined
      return {
        ...session,
        imported: Boolean(existing),
        pluginId: existing?.id ?? null,
        pluginMessages: existing?.message_count ?? 0
      }
    })
    return { ...out, dbPath: resolved.path, sessions }
  }

  function importOneAppSession(session) {
    const agent = String(session.agent ?? '').trim()
    const externalId = String(session.externalId ?? '').trim()
    if (!agent || !externalId) {
      return { appId: session.appId, ok: false, error: '应用会话缺少 agent/external_id' }
    }
    const messages = Array.isArray(session.messages) ? session.messages : []
    const projectId = session.projectPath
      ? ensureProject(session.projectPath)
      : session.cwd
        ? ensureProject(projectRootFor(session.cwd))
        : null
    const existing = get(
      `SELECT id, title, summary, message_count, tool_call_count, last_message_at, raw_path
         FROM sessions WHERE agent_type = ? AND external_id = ?`,
      agent,
      externalId
    )
    const firstUser = messages.find((m) => m.role === 'user')?.content ?? ''
    const title =
      session.title || existing?.title || firstLine(firstUser) || externalId
    const summary = session.summary || existing?.summary || ''
    let lastMessageAt = Number(existing?.last_message_at ?? 0) || 0
    for (const message of messages) {
      const ts = Number(message.ts)
      if (Number.isFinite(ts) && ts > lastMessageAt) lastMessageAt = ts
    }
    const fromApp = Number(session.lastMessageAt)
    if (Number.isFinite(fromApp) && fromApp > lastMessageAt) lastMessageAt = fromApp
    const fallbackEnded = Number(session.endedAt)
    if (lastMessageAt === 0 && Number.isFinite(fallbackEnded) && fallbackEnded > 0) {
      lastMessageAt = fallbackEnded
    }
    lastMessageAt = lastMessageAt > 0 ? Math.floor(lastMessageAt) : null
    const now = Date.now()

    const result = db.tx(() => {
      let id
      let outcome
      let finalCount
      if (existing) {
        id = existing.id
        const stored = all(
          'SELECT seq, role, content FROM session_messages WHERE session_id = ? ORDER BY seq',
          id
        )
        // 应用是全量扫描，通常更全；只在「插件已有内容是应用内容的前缀」时
        // 追加尾部。内容分叉时保留插件原文（绝不因为导入删除已存历史）。
        const prefixOK =
          stored.length <= messages.length &&
          stored.every(
            (m, i) => m.role === messages[i]?.role && m.content === messages[i]?.content
          )
        if (messages.length > stored.length && prefixOK) {
          insertMessages(id, messages.slice(stored.length), stored.length)
          outcome = 'merged'
        } else if (messages.length > stored.length) {
          outcome = 'kept-divergent'
        } else {
          outcome = 'kept'
        }
        const counts = get(
          "SELECT count(*) AS n, sum(CASE WHEN role = 'tool' THEN 1 ELSE 0 END) AS tools FROM session_messages WHERE session_id = ?",
          id
        )
        finalCount = Number(counts?.n ?? 0)
        const rawPath =
          outcome === 'merged'
            ? session.rawPath || existing.raw_path || `memorysql-app:${agent}`
            : existing.raw_path ?? session.rawPath ?? `memorysql-app:${agent}`
        run(
          `UPDATE sessions SET project_id = COALESCE(?, project_id), cwd = COALESCE(?, cwd),
             started_at = COALESCE(?, started_at), ended_at = COALESCE(?, ended_at),
             last_message_at = ?, title = ?, summary = ?, raw_path = ?,
             message_count = ?, tool_call_count = ?, updated_at = ?, deleted = 0
           WHERE id = ?`,
          projectId,
          session.cwd ?? null,
          Number.isFinite(Number(session.startedAt)) && session.startedAt > 0
            ? Math.floor(Number(session.startedAt))
            : null,
          Number.isFinite(Number(session.endedAt)) && session.endedAt > 0
            ? Math.floor(Number(session.endedAt))
            : null,
          lastMessageAt,
          title,
          summary,
          rawPath,
          finalCount,
          Number(counts?.tools ?? 0),
          now,
          id
        )
      } else {
        const toolCalls = messages.filter((m) => m.role === 'tool').length
        id = Number(
          run(
            `INSERT INTO sessions (agent_type, external_id, project_id, cwd, started_at, ended_at,
               last_message_at, title, summary, raw_path, message_count, tool_call_count, updated_at, deleted)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
            agent,
            externalId,
            projectId,
            session.cwd ?? null,
            Number.isFinite(Number(session.startedAt)) && session.startedAt > 0
              ? Math.floor(Number(session.startedAt))
              : null,
            Number.isFinite(Number(session.endedAt)) && session.endedAt > 0
              ? Math.floor(Number(session.endedAt))
              : null,
            lastMessageAt,
            title,
            summary,
            session.rawPath || `memorysql-app:${agent}`,
            messages.length,
            toolCalls,
            now
          ).lastInsertRowid
        )
        insertMessages(id, messages, 0)
        outcome = 'imported'
        finalCount = messages.length
      }
      return { appId: session.appId, ok: true, pluginId: id, outcome, messages: finalCount }
    })
    return result
  }

  async function importAppSessions(args = {}) {
    const config = appImportConfig()
    if (!config.enabled) return { ok: false, error: '先在页面上开启「从 MemorySQL 应用导入」' }
    const resolved = resolveAppDbPath(config.dataDir)
    if (resolved.error) return { ok: false, error: resolved.error }
    const ids = [
      ...new Set(
        (Array.isArray(args.ids) ? args.ids : [args.ids])
          .map(Number)
          .filter((n) => Number.isInteger(n) && n > 0)
      )
    ].slice(0, 200)
    if (ids.length === 0) return { ok: false, error: '缺少应用库会话 id' }
    // 逐场读取 + 逐场导入，并在每场之间让出事件循环：bun:sqlite 是同步的，
    // 不能一口气导入 200 场把共享插件宿主（网关钩子也跑在这里）卡住。
    const results = []
    const missing = []
    for (const id of ids) {
      const one = await readAppSessions({
        dbPath: resolved.path,
        ids: [id],
        cacheDir: appReadCacheDir
      })
      if (!one.ok) {
        results.push({ appId: id, ok: false, error: one.error })
      } else {
        missing.push(...one.missing)
        for (const session of one.sessions) {
          try {
            results.push(importOneAppSession(session))
          } catch (err) {
            results.push({
              appId: session.appId,
              ok: false,
              error: String(err?.message ?? err).slice(0, 300)
            })
          }
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    const imported = results.filter((r) => r.ok).length
    return {
      ok: true,
      imported,
      failed: results.length - imported,
      missing,
      dbPath: resolved.path,
      results
    }
  }

  function bare(text) {
    return String(text ?? '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '')
  }

  function cut(text, max) {
    const s = String(text ?? '')
    return s.length > max ? `${s.slice(0, max)}…` : s
  }

  function sessionTranscript(sessionId) {
    const rows = all(
      'SELECT role, content FROM session_messages WHERE session_id = ? ORDER BY seq',
      sessionId
    )
    const lines = []
    let userText = ''
    let turns = 0
    for (const row of rows) {
      if (row.role !== 'user' && row.role !== 'assistant') continue
      const content = String(row.content ?? '').trim()
      if (!content) continue
      if (row.role === 'user') {
        turns += 1
        userText += `\n${content}`
        lines.push(`User: ${cut(content, 4000)}`)
      } else {
        lines.push(`Assistant: ${cut(content, 1200)}`)
      }
    }
    let text = lines.join('\n\n')
    if (text.length > 24_000) {
      text = `${text.slice(0, 8000)}\n\n[…]\n\n${text.slice(-16_000)}`
    }
    return { text, userText, turns }
  }

  function knownMemories(session) {
    const rows = all(
      `SELECT content FROM memories
        WHERE deleted = 0 AND status IN ('active','candidate')
          AND (scope = 'global' OR project_id = ?)
        ORDER BY updated_at DESC LIMIT 40`,
      session.project_id ?? null
    )
    return rows.map((r) => `- ${clip(r.content, 160)}`)
  }

  function distillRequest(session, text, known) {
    const project = session.project_id
      ? get('SELECT name FROM projects WHERE id = ?', session.project_id)?.name
      : null
    const parts = []
    if (project) parts.push(`Project: ${project}`)
    parts.push('Already known:')
    parts.push(known.length ? known.join('\n') : '(nothing)')
    parts.push('\nConversation:\n')
    parts.push(text)
    return parts.join('\n')
  }

  const DISTILL_PROMPT = `You read a conversation between a user and a coding assistant and write down what is worth remembering in later conversations, with this user or in this project.

Keep only what stays true beyond this conversation and that a later assistant couldn't learn by reading the code:
- persona: who the user is (role, languages they speak, what they know)
- preference: how the user wants things done, stated or shown by a correction
- decision: a decision that was made, and why
- fact: something true of the project that the code doesn't say

Each item rests on words the user wrote in this conversation: quote them exactly. Leave out what only the assistant said, such as rules it follows from its own instructions or notes.
A rule or convention of one project belongs in the project's own instruction files and docs: leave it out unless it is about how this user works everywhere. Never keep an item that disagrees with what the project's files say in the conversation.
Leave out: the task itself and its progress, anything about this conversation alone, code details visible in the repository, what the project's instruction files or docs say, secrets (keys, tokens, passwords), and anything already in "Already known". When nothing is worth keeping, answer [].

Answer with a JSON array alone, at most 5 items:
[{"text":"one short sentence, in the language the user wrote in","kind":"persona|preference|decision|fact","scope":"global or project","why":"what in the conversation shows it","quote":"the user's own words that show it, copied exactly, short"}]
scope is "project" when it holds only in this project, "global" when it holds for the user everywhere.`

  const DIGEST_PROMPT = `You maintain a rolling handoff summary for a coding project, so another assistant can take over without reading every conversation. Write in the language the user writes in.

Answer with a JSON object alone:
{"summary":"at most 1200 characters: what the project is, its current state and the key decisions","recent":"at most 800 characters: what was done recently, and why","todos":["short next steps, at most 12"]}

Use only the conversations. No secrets, no invented facts. If nothing changed, keep the existing summary.`

  const DREAM_PROMPT = `You tidy a list of memories. Merge memories that say the same thing, and set aside ones that are no longer true. Never merge unrelated memories. Only the memories listed may be changed; their numbers are given.

Answer with a JSON object alone:
{"merge":[{"ids":[1,2],"text":"the one memory kept","kind":"persona|preference|decision|fact"}],"archive":[{"id":3,"why":"why it is no longer true"}]}

Leave out anything you would not change. If nothing should change, answer {}.`

  function dueSessions() {
    const quiet = Math.floor(Date.now() / 1000) - 30 * 60
    const days = Number(distill.days)
    const since = days > 0 ? Math.floor(Date.now() / 1000) - days * 86400 : 0
    const where = [
      'deleted = 0',
      '(distilled_at IS NULL OR message_count > COALESCE(distilled_count, 0))',
      'last_message_at IS NOT NULL',
      'last_message_at <= ?',
      'message_count >= 2'
    ]
    const params = [quiet]
    if (since) {
      where.push('last_message_at >= ?')
      params.push(since)
    }
    return all(
      `SELECT id, agent_type, project_id, cwd, title, message_count
         FROM sessions WHERE ${where.join(' AND ')}
        ORDER BY last_message_at ASC LIMIT 20`,
      ...params
    )
  }

  const KIND_MAP = {
    persona: 'persona',
    profile: 'persona',
    preference: 'preference',
    rule: 'fact',
    procedure: 'fact',
    reference: 'fact',
    fact: 'fact',
    decision: 'decision',
    episode: 'decision'
  }

  function parseDistilled(content, userText) {
    let items = jsonFrom(content, 'array')
    if (!items) {
      const obj = jsonFrom(content, 'object')
      if (obj && Array.isArray(obj.memories)) items = obj.memories
    }
    if (!Array.isArray(items)) return []
    const said = bare(userText)
    const seen = new Set()
    const out = []
    for (const raw of items.slice(0, 5)) {
      if (!raw || typeof raw !== 'object') continue
      const text = String(raw.text ?? '').trim().slice(0, 500)
      if (!text || seen.has(text)) continue
      const quote = String(raw.quote ?? '').trim()
      const q = bare(quote)
      if (q.length < 2 || !said.includes(q)) continue
      const kind = KIND_MAP[String(raw.kind ?? '').toLowerCase()] ?? 'fact'
      const scope = String(raw.scope ?? '').toLowerCase() === 'project' ? 'project' : 'global'
      out.push({
        text,
        kind,
        scope,
        why: String(raw.why ?? '').trim().slice(0, 300) || quote.slice(0, 300)
      })
      seen.add(text)
    }
    return out
  }

  function insertCandidate(session, item) {
    const projectId = item.scope === 'project' && session.project_id ? session.project_id : null
    const scope = projectId ? 'project' : 'global'
    const dup = get(
      'SELECT id FROM memories WHERE content = ? AND deleted = 0 AND scope = ? AND project_id IS ?',
      item.text,
      scope,
      projectId
    )
    if (dup) return 0
    const now = Date.now()
    run(
      `INSERT INTO memories (kind, content, source, agent_type, status, scope, project_id, tags,
                             locked, confidence, access_count, source_session_id, why,
                             created_at, updated_at, deleted)
       VALUES (?, ?, ?, ?, 'candidate', ?, ?, NULL, 0, 1.0, 0, ?, ?, ?, ?, 0)`,
      item.kind,
      item.text,
      `llm-distill:${session.id}`,
      session.agent_type,
      scope,
      projectId,
      session.id,
      item.why,
      now,
      now
    )
    note('created', 1, 'inferred')
    return 1
  }

  function markDistilled(session) {
    run(
      'UPDATE sessions SET distilled_at = ?, distilled_count = message_count WHERE id = ?',
      Date.now(),
      session.id
    )
  }

  async function runDistillJob() {
    if (distill.running) return
    const due = dueSessions()
    distill.running = true
    distill.job = 'distill'
    distill.of = due.length
    distill.doing = 0
    distill.left = due.length
    distill.added = 0
    distill.error = ''
    saveState()
    const touched = new Set()
    try {
      const model = await llm.resolveModel(distill.model)
      if (!model) throw new Error('没有可用模型：请先在 magpie 里配置模型')
      distill.model = model
      for (const session of due) {
        const { text, userText, turns } = sessionTranscript(session.id)
        if (turns < 1 || !text.trim()) {
          markDistilled(session)
          distill.doing += 1
          distill.left -= 1
          saveState()
          continue
        }
        const known = knownMemories(session)
        const reply = await llm.chat(
          [
            { role: 'system', content: DISTILL_PROMPT },
            { role: 'user', content: distillRequest(session, text, known) }
          ],
          { model, maxTokens: 1400 }
        )
        const items = parseDistilled(reply.content, userText)
        for (const item of items) {
          distill.added += insertCandidate(session, item)
        }
        distill.lastModel = reply.model || model
        if (session.project_id) touched.add(session.project_id)
        markDistilled(session)
        distill.doing += 1
        distill.left -= 1
        saveState()
      }
      distill.last = Date.now()
      if (distill.autoDigest && touched.size > 0) {
        let n = 0
        for (const projectId of touched) {
          if (n >= 3) break
          try {
            await generateDigestById(projectId)
          } catch {
            /* 一个项目的总结失败不影响蒸馏结果 */
          }
          n += 1
        }
      }
    } catch (err) {
      distill.error = String(err?.message ?? err).slice(0, 400)
      distill.left = Math.max(0, distill.of - distill.doing)
    } finally {
      distill.running = false
      distill.job = ''
      distill.doing = 0
      saveState()
    }
  }

  function latestDigest(projectId) {
    return get(
      `SELECT id, summary, recent, todos, model, sessions_covered, created_at, updated_at
         FROM project_digests WHERE project_id = ? AND deleted = 0
        ORDER BY created_at DESC LIMIT 1`,
      projectId
    )
  }

  async function generateDigestById(projectId) {
    const project = get('SELECT id, name, path FROM projects WHERE id = ? AND deleted = 0', projectId)
    if (!project) throw new Error('项目不存在')
    const sessions = all(
      `SELECT id, title, summary, last_message_at FROM sessions
        WHERE project_id = ? AND deleted = 0
        ORDER BY COALESCE(last_message_at, started_at, updated_at) DESC LIMIT 10`,
      projectId
    )
    if (sessions.length === 0) return { ok: false, error: '项目还没有会话' }
    const total = Number(
      get('SELECT count(*) AS n FROM sessions WHERE project_id = ? AND deleted = 0', projectId)?.n ??
        sessions.length
    )
    const existing = latestDigest(projectId)
    let text = sessions
      .map((s) => {
        const t = sessionTranscript(s.id)
        return `## ${s.title || `会话 #${s.id}`}\n${t.text}`
      })
      .join('\n\n')
    if (text.length > 20_000) {
      text = `${text.slice(0, 6600)}\n\n[…]\n\n${text.slice(-13_400)}`
    }
    const model = await llm.resolveModel(distill.model)
    if (!model) throw new Error('没有可用模型')
    const reply = await llm.chat(
      [
        { role: 'system', content: DIGEST_PROMPT },
        {
          role: 'user',
          content: `Project: ${project.name}\nPath: ${project.path || ''}\n\nExisting summary:\n${
            existing?.summary || '(none)'
          }\n\nExisting recent:\n${existing?.recent || '(none)'}\n\nConversations:\n\n${text}`
        }
      ],
      { model, maxTokens: 1600 }
    )
    const obj = jsonFrom(reply.content, 'object')
    if (!obj) throw new Error('模型输出无法解析为项目总结 JSON')
    const summary = String(obj.summary ?? '').trim()
    if (!summary) throw new Error('模型没有给出 summary')
    const recent = String(obj.recent ?? '').trim()
    const todos = Array.isArray(obj.todos)
      ? obj.todos.map((x) => String(x).trim()).filter(Boolean).slice(0, 12)
      : []
    const now = Date.now()
    run(
      `INSERT INTO project_digests (project_id, summary, recent, todos, model, sessions_covered,
                                    created_at, updated_at, deleted)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      projectId,
      summary,
      recent,
      JSON.stringify(todos),
      reply.model || model,
      total,
      now,
      now
    )
    return { ok: true, summary, recent, todos, model: reply.model || model }
  }

  async function generateDigest(args = {}) {
    const project = findProject({ project: args.project, cwd: args.cwd })
    if (!project) return { ok: false, error: '没有匹配的项目' }
    return generateDigestById(project.id)
  }

  // ----- 整理撤销记录 -----------------------------------------------------
  // 每一步和合并/归档在同一个事务里写进 tidy_changes：后面的作用域失败、
  // 宿主重启、distill.json 损坏都拆不开「改了什么」和「怎么撤」。
  function parseJson(value, fallback) {
    try {
      return JSON.parse(value)
    } catch {
      return fallback
    }
  }

  function recordTidyMerge(runId, ids, from, text, newId, at) {
    run(
      `INSERT INTO tidy_changes(run_id, action, ids, from_json, text, new_id, at)
       VALUES (?, 'merge', ?, ?, ?, ?, ?)`,
      runId,
      JSON.stringify(ids),
      JSON.stringify(from),
      text,
      newId,
      at
    )
  }

  function recordTidyArchive(runId, id, from, why, at) {
    run(
      `INSERT INTO tidy_changes(run_id, action, memory_id, from_json, why, at)
       VALUES (?, 'archive', ?, ?, ?, ?)`,
      runId,
      id,
      String(from ?? 'active'),
      String(why ?? ''),
      at
    )
  }

  // 最近一次还没撤销的整理；没有 runId 时取最新 run。
  function tidyChanges(runId = null) {
    const target =
      runId ??
      get("SELECT run_id FROM tidy_changes WHERE undone = 0 ORDER BY id DESC LIMIT 1")?.run_id
    if (!target) return []
    return all(
      `SELECT run_id, action, memory_id, new_id, ids, from_json, text, why, at
         FROM tidy_changes WHERE run_id = ? AND undone = 0 ORDER BY id`,
      target
    ).map((row) => {
      if (row.action === 'merge') {
        return {
          runId: row.run_id,
          action: 'merge',
          ids: parseJson(row.ids, []),
          from: parseJson(row.from_json, []),
          text: row.text ?? '',
          newId: row.new_id,
          at: row.at
        }
      }
      return {
        runId: row.run_id,
        action: 'archive',
        id: row.memory_id,
        from: row.from_json ?? 'active',
        why: row.why ?? '',
        at: row.at
      }
    })
  }

  // 0.7.0 的撤销记录只在 distill.json 里；升级后搬进库里一次。
  function importLegacyTidyChanges() {
    const existing = Number(get('SELECT count(*) AS n FROM tidy_changes')?.n ?? 0)
    if (existing > 0) return
    const legacy = (Array.isArray(distill.changes) ? distill.changes : []).filter((c) =>
      Number.isFinite(c?.at)
    )
    if (legacy.length === 0) return
    const runId = `legacy-${legacy[0].at}`
    try {
      db.tx(() => {
        for (const c of legacy) {
          if (c.action === 'merge' && Array.isArray(c.ids) && c.ids.length >= 2) {
            recordTidyMerge(runId, c.ids, c.from ?? [], c.text ?? '', c.newId, c.at)
          } else if (c.action === 'archive' && Number.isFinite(Number(c.id))) {
            recordTidyArchive(runId, Number(c.id), c.from ?? 'active', c.why ?? '', c.at)
          }
        }
      })
    } catch {
      /* 旧记录搬不过来不影响新整理 */
    }
  }

  async function runDreamJob() {
    if (distill.running) return
    distill.running = true
    distill.job = 'dream'
    distill.dreamError = ''
    distill.dreamUndoAt = 0
    distill.dreamUndoRestored = 0
    distill.dreamUndoKept = 0
    saveState()
    const runId = `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    let changes = []
    try {
      const model = await llm.resolveModel(distill.model)
      if (!model) throw new Error('没有可用模型')
      const scopes = [{ scope: 'global', projectId: null, name: '全局' }]
      for (const p of all('SELECT id, name FROM projects WHERE deleted = 0 ORDER BY updated_at DESC LIMIT 3')) {
        scopes.push({ scope: 'project', projectId: p.id, name: p.name })
      }
      for (const sc of scopes) {
        const rows = all(
          `SELECT id, kind, content, status, updated_at, created_at, access_count FROM memories
            WHERE deleted = 0 AND status IN ('active','candidate') AND locked = 0 AND scope = ?
              ${sc.scope === 'project' ? 'AND project_id = ?' : ''}
            ORDER BY updated_at DESC LIMIT 120`,
          ...(sc.scope === 'project' ? [sc.scope, sc.projectId] : [sc.scope])
        )
        if (rows.length < 2) continue
        const list = rows
          .map(
            (r, i) =>
              `${i + 1} | ${r.kind} | ${fmtDate(Math.floor((r.created_at || 0) / 1000))} | used ${
                r.access_count || 0
              }× | ${clip(r.content, 180)}`
          )
          .join('\n')
        const reply = await llm.chat(
          [
            { role: 'system', content: DREAM_PROMPT },
            { role: 'user', content: `Scope: ${sc.name}\n\nMemories:\n${list}` }
          ],
          { model, maxTokens: 1400 }
        )
        const obj = jsonFrom(reply.content, 'object')
        if (!obj) continue
        const byNum = new Map(rows.map((r, i) => [i + 1, r]))
        const merges = Array.isArray(obj.merge) ? obj.merge : []
        const archives = Array.isArray(obj.archive) ? obj.archive : []
        const applied = []
        db.tx(() => {
          for (const m of merges) {
            const ids = [
              ...new Set((Array.isArray(m.ids) ? m.ids : []).map(Number).filter((n) => byNum.has(n)))
            ]
            if (ids.length < 2) continue
            const text = String(m.text ?? '').trim()
            if (!text) continue
            const kind = UI_KINDS.includes(m.kind) ? m.kind : 'fact'
            // LLM 想事情的这段时间，用户可能归档/删除/改过某条；只合并全都没动过的。
            const members = ids.map((n) => {
              const before = byNum.get(n)
              return {
                before,
                now: get(
                  'SELECT status, updated_at, locked, deleted FROM memories WHERE id = ?',
                  before.id
                )
              }
            })
            const untouched = members.every(
              (item) =>
                item.now &&
                item.now.deleted === 0 &&
                Number(item.now.locked) === 0 &&
                (item.now.status === 'active' || item.now.status === 'candidate') &&
                item.now.updated_at === item.before.updated_at
            )
            if (!untouched) continue
            const now = Date.now()
            const newId = Number(
              run(
                `INSERT INTO memories (kind, content, source, status, scope, project_id, locked,
                                       confidence, access_count, created_at, updated_at, deleted)
                 VALUES (?, ?, 'llm-tidy', 'active', ?, ?, 0, 1.0, 0, ?, ?, 0)`,
                kind,
                text,
                sc.scope,
                sc.projectId,
                now,
                now
              ).lastInsertRowid
            )
            const from = []
            for (const item of members) {
              const res = run(
                `UPDATE memories SET status='superseded', updated_at=?
                  WHERE id=? AND locked=0 AND status=? AND updated_at=?`,
                now,
                item.before.id,
                item.before.status,
                item.before.updated_at
              )
              if (Number(res?.changes) === 0) {
                throw new Error('记忆在整理期间被修改，本次合并已回滚')
              }
              from.push({ id: item.before.id, status: item.before.status })
              note('cleaned', 1, 'tidy')
            }
            note('updated', 1)
            recordTidyMerge(runId, ids.map((n) => byNum.get(n).id), from, text, newId, now)
            applied.push({
              action: 'merge',
              ids: ids.map((n) => byNum.get(n).id),
              from,
              text,
              newId,
              at: now
            })
          }
          for (const a of archives) {
            const n = Number(a.id)
            const row = byNum.get(n)
            if (!row) continue
            const now = Date.now()
            const res = run(
              `UPDATE memories SET status='archived', updated_at=?
                WHERE id=? AND locked=0 AND status=? AND updated_at=?`,
              now,
              row.id,
              row.status,
              row.updated_at
            )
            if (Number(res?.changes) === 0) continue
            note('cleaned', 1, 'tidy')
            recordTidyArchive(runId, row.id, row.status, String(a.why ?? '').slice(0, 300), now)
            applied.push({
              action: 'archive',
              id: row.id,
              from: row.status,
              why: String(a.why ?? '').slice(0, 300),
              at: now
            })
          }
        })
        changes.push(...applied)
      }
      distill.dreamt = Date.now()
    } catch (err) {
      distill.dreamError = String(err?.message ?? err).slice(0, 400)
    } finally {
      // 失败前已经提交的作用域也保留在 changes/DB 里，仍可撤销。
      distill.changes = changes
      distill.running = false
      distill.job = ''
      saveState()
    }
  }

  // 撤销最近一次整理：合并出来的新记忆删掉、被合并/归档的恢复使用中。
  // 只撤销「整理之后没人动过」的条目：用户改过、置顶、删掉或又归档过的，
  // 原样保留（宁可少恢复，也不覆盖用户之后的决定）。
  function undoDream() {
    if (distill.running) return { ok: false, error: '整理正在进行，等它结束再撤销' }
    const changes = tidyChanges()
    if (changes.length === 0) return { ok: false, error: '没有可撤销的整理记录' }
    let restored = 0
    let removed = 0
    let kept = 0
    db.tx(() => {
      for (const c of [...changes].reverse()) {
        if (!c.at) {
          kept += 1
          continue
        }
        if (c.action === 'archive') {
          const row = get(
            'SELECT id, status, updated_at, locked, deleted FROM memories WHERE id = ?',
            c.id
          )
          if (
            !row ||
            row.deleted ||
            Number(row.locked) !== 0 ||
            row.status !== 'archived' ||
            row.updated_at !== c.at
          ) {
            kept += 1
            continue
          }
          const back = c.from === 'candidate' ? 'candidate' : 'active'
          run('UPDATE memories SET status=?, updated_at=? WHERE id=?', back, Date.now(), row.id)
          restored += 1
          continue
        }
        if (c.action === 'merge') {
          const merged = get(
            'SELECT id, status, updated_at, locked, deleted, source FROM memories WHERE id = ?',
            c.newId
          )
          const members = (Array.isArray(c.ids) ? c.ids : []).map((id) =>
            get('SELECT id, status, updated_at, locked, deleted FROM memories WHERE id = ?', id)
          )
          const untouched =
            merged &&
            !merged.deleted &&
            Number(merged.locked) === 0 &&
            merged.status === 'active' &&
            merged.updated_at === c.at &&
            String(merged.source) === 'llm-tidy' &&
            members.length >= 2 &&
            members.every(
              (m) =>
                m &&
                !m.deleted &&
                Number(m.locked) === 0 &&
                m.status === 'superseded' &&
                m.updated_at === c.at
            )
          if (!untouched) {
            kept += 1
            continue
          }
          const now = Date.now()
          const from = new Map(
            (Array.isArray(c.from) ? c.from : []).map((item) => [Number(item.id), item.status])
          )
          run('UPDATE memories SET deleted=1, updated_at=? WHERE id=?', now, merged.id)
          for (const m of members) {
            const back = from.get(m.id) === 'candidate' ? 'candidate' : 'active'
            run('UPDATE memories SET status=?, updated_at=? WHERE id=?', back, now, m.id)
          }
          removed += 1
          restored += members.length
          continue
        }
        kept += 1
      }
      // 只标记本次 run；更早的撤销记录保留，必要时还能继续往前撤。
      const runId = changes[0]?.runId
      if (runId) run('UPDATE tidy_changes SET undone = 1 WHERE run_id = ?', runId)
    })
    distill.changes = []
    distill.dreamUndoAt = Date.now()
    distill.dreamUndoRestored = restored
    distill.dreamUndoKept = kept
    saveState()
    return { ok: true, restored, removed, kept }
  }

  async function distillState() {
    let models = []
    try {
      models = await llm.models()
    } catch {
      /* 网关没起来：返回空列表，页面仍能看状态 */
    }
    const agentRows = all(
      `SELECT agent_type AS id, count(*) AS sessions,
              max(COALESCE(last_message_at, started_at)) AS lastAt
         FROM sessions WHERE deleted = 0
        GROUP BY agent_type
        ORDER BY lastAt DESC, sessions DESC`
    )
    const counts = new Map(agentRows.map((row) => [row.id, row]))
    const agents = []
    const seen = new Set()
    // magpie 识别到的 agent 优先（哪怕还没有会话），显示名用 magpie 的
    for (const agent of detectedAgents(options)) {
      const row = counts.get(agent.id)
      agents.push({
        id: agent.id,
        name: agent.name,
        magpie: true,
        sessions: Number(row?.sessions ?? 0),
        lastAt: row?.lastAt ?? null
      })
      seen.add(agent.id)
    }
    // 会话里出现、但 magpie 状态缓存里没有的（内部调用等）放在后面；
    // bun/node/magpie 是宿主运行时，不作为可注入的 agent
    const IGNORED_AGENTS = new Set(['bun', 'node', 'magpie'])
    for (const row of agentRows) {
      if (seen.has(row.id) || IGNORED_AGENTS.has(row.id)) continue
      agents.push({
        id: row.id,
        name: row.id,
        magpie: false,
        sessions: Number(row.sessions ?? 0),
        lastAt: row.lastAt ?? null
      })
    }
    return {
      ...distill,
      models,
      agents,
      // 撤销记录在库里：即使 distill.json 丢了、后面的作用域失败，也还能撤。
      undoCount: tidyChanges().length,
      defaultModel: distill.model || magpieMemoryModel() || ''
    }
  }

  async function setDistill(args = {}) {
    if (typeof args.on === 'boolean') distill.on = args.on
    if (typeof args.autoDigest === 'boolean') distill.autoDigest = args.autoDigest
    if (typeof args.dream === 'boolean') {
      if (args.dream && !distill.dream) distill.dreamSince = Date.now()
      distill.dream = args.dream
    }
    if (args.dreamEveryHours !== undefined) {
      const n = Number(args.dreamEveryHours)
      if (Number.isFinite(n)) distill.dreamEveryHours = Math.min(Math.max(Math.floor(n), 1), 720)
    }
    if (typeof args.digestOn === 'boolean') distill.digestOn = args.digestOn
    if (args.digestQuietMinutes !== undefined) {
      const n = Number(args.digestQuietMinutes)
      if (Number.isFinite(n)) distill.digestQuietMinutes = Math.min(Math.max(Math.floor(n), 1), 1440)
    }
    if (typeof args.inject === 'boolean') distill.inject = args.inject
    if (typeof args.injectAll === 'boolean') distill.injectAll = args.injectAll
    if (Array.isArray(args.injectAgents)) {
      const picked = []
      for (const value of args.injectAgents) {
        const raw = String(value ?? '').trim()
        if (!raw) continue
        // 允许页面/API 传 magpie 显示名（Claude Code）或 agent_type（claudecode）
        const id = agentTypeOf(raw)
        if (!id || picked.includes(id)) continue
        picked.push(id)
      }
      distill.injectAgents = picked.slice(0, 100)
      // 兼容旧调用：只传列表时，空列表 = 全部，非空 = 指定
      if (typeof args.injectAll !== 'boolean') distill.injectAll = picked.length === 0
    }
    if (typeof args.model === 'string') distill.model = args.model.trim()
    if (args.days !== undefined) {
      const days = Number(args.days)
      if ([7, 30, 90, 365, -1].includes(days)) distill.days = days
    }
    if ((distill.on || distill.digestOn || distill.dream) && !distill.model) {
      distill.model = (await llm.resolveModel('')) || ''
    }
    saveState()
    return distillState()
  }

  function runDistill() {
    if (distill.running) return { ok: false, running: true }
    void runDistillJob()
    return { ok: true, started: true }
  }

  function runDream() {
    if (distill.running) return { ok: false, running: true }
    void runDreamJob()
    return { ok: true, started: true }
  }

  // 项目总结：会话安静 quiet 分钟、且上次总结之后有新会话的项目，最多 3 个/轮。
  function digestCandidates() {
    const quiet = Math.floor(Date.now() / 1000) - distill.digestQuietMinutes * 60
    return all(
      `SELECT * FROM (
         SELECT p.id, p.name,
           (SELECT max(COALESCE(s.last_message_at, s.started_at)) FROM sessions s
             WHERE s.project_id = p.id AND s.deleted = 0) AS lastAt,
           (SELECT max(d.created_at) FROM project_digests d
             WHERE d.project_id = p.id AND d.deleted = 0) AS digestAt
         FROM projects p
         WHERE p.deleted = 0
           AND EXISTS (SELECT 1 FROM sessions s WHERE s.project_id = p.id AND s.deleted = 0)
       )
       WHERE lastAt IS NOT NULL AND lastAt <= ?
         AND (digestAt IS NULL OR digestAt < lastAt * 1000)
       ORDER BY lastAt DESC`,
      quiet
    )
  }

  async function runDigestJob() {
    if (distill.running) return
    distill.running = true
    distill.job = 'digest'
    distill.digestError = ''
    saveState()
    let done = 0
    let firstError = ''
    try {
      const model = await llm.resolveModel(distill.model)
      if (!model) throw new Error('没有可用模型')
      for (const project of digestCandidates().slice(0, 3)) {
        try {
          const result = await generateDigestById(project.id)
          if (result?.ok) {
            done += 1
            distill.digestModel = result.model || model
          }
        } catch (err) {
          if (!firstError) firstError = String(err?.message ?? err).slice(0, 300)
        }
      }
      distill.digestLast = Date.now()
      distill.digestAdded = done
      if (firstError) distill.digestError = firstError
    } catch (err) {
      distill.digestLast = Date.now()
      distill.digestAdded = 0
      distill.digestError = String(err?.message ?? err).slice(0, 400)
    } finally {
      distill.running = false
      distill.job = ''
      saveState()
    }
  }

  function runDigest() {
    if (distill.running) return { ok: false, running: true }
    void runDigestJob()
    return { ok: true, started: true }
  }

  function dueDream() {
    if (!distill.dream) return false
    const every = distill.dreamEveryHours * 3600_000
    const since = distill.dreamt || distill.dreamSince || 0
    if (!since) return true
    return Date.now() - since >= every
  }

  // 网关钩子每次请求问一次：是否注入、全部还是指定的 agent。
  // 状态在内存里，setDistill 已经更新，不需要读文件。
  function recallConfig() {
    return {
      inject: distill.inject === true,
      all: distill.injectAll !== false,
      agents: Array.isArray(distill.injectAgents) ? [...distill.injectAgents] : []
    }
  }

  let tickTimeout = null
  let tickInterval = null
  if (!inMemory) {
    const tick = () => {
      try {
        if (distill.running) return
        if (distill.digestOn && digestCandidates().length > 0) {
          void runDigestJob()
          return
        }
        if (dueDream()) void runDreamJob()
      } catch {
        /* 定时器不能把宿主带崩 */
      }
    }
    tickTimeout = setTimeout(tick, 60_000)
    tickTimeout.unref?.()
    tickInterval = setInterval(tick, 10 * 60_000)
    tickInterval.unref?.()
  }

  const ui = {
    listMemories,
    saveMemory,
    setMemoryStatus,
    removeMemories,
    pinMemory,
    deleteSessions,
    renameSession,
    appImportStatus,
    setAppImport,
    listAppImportSessions,
    importAppSessions,
    distillState,
    setDistill,
    runDistill,
    runDream,
    undoDream,
    runDigest,
    generateDigest,
    activity
  }

  const handlers = {
    memory_get_context: context,
    memory_get_project_brief: brief,
    memory_get_project_digest: digest,
    memory_list_projects: listProjects,
    memory_list_sessions: listSessions,
    memory_get_session: getSession,
    memory_search: search,
    memory_write: write,
    memory_log_progress: logProgress,
    memory_stats: stats,
    memory_import_session: importSession
  }

  return {
    kind: 'embedded',
    dataDir,
    file,
    ui,
    recallConfig,
    // 网关钩子成功注入一次续接包时调用（同一会话复用缓存块不重复计）
    noteInjection,
    async call(name, args = {}, callOptions = {}) {
      const handler = handlers[name]
      if (!handler) throw new Error(`内置存储不支持工具 ${name}`)
      return handler(args, callOptions)
    },
    async status() {
      let statsValue = null
      try {
        statsValue = JSON.parse(stats())
      } catch {
        /* ignore */
      }
      return {
        ok: true,
        backend: 'embedded',
        version: VERSION,
        port: null,
        tools: Object.keys(handlers).length,
        stats: statsValue
      }
    },
    close() {
      if (tickTimeout) clearTimeout(tickTimeout)
      if (tickInterval) clearInterval(tickInterval)
      tickTimeout = null
      tickInterval = null
      if (appReadCacheDir) clearAppReadCache(appReadCacheDir)
      db.close()
    }
  }
}
