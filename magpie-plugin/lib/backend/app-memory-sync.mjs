// 与 MemorySQL 桌面应用双向同步记忆与 L0 交接卡。
//
// 协议走应用本地 MCP HTTP 端点 POST /memory-sync（应用侧 mcp-server 路由
// → core-schema/memory-sync.ts）：插件发起请求，带上自己自上次游标以来变化的
// 记忆/交接卡；应用先并按 LWW 并入自己的库，再把应用侧自 since 以来变化的行
// 回给插件合并。两边各自只写自己的 SQLite，不跨进程直写对方的库文件。
//
// 字段与合并口径两边保持一致：
//   - 身份：memories.memory_uid / project_handoffs.handoff_uid（不传本地数字 id）
//   - 时间：updated_at（毫秒），后写胜出；同毫秒按 deviceId 字典序破平
//   - 墓碑：deleted=1 传播删除；本地已删的行不被较旧活跃行复活
//   - 状态：active / archived（插件 archived/superseded 对外都归一为 archived）
//   - 项目：附带 projectPath/projectName，按规范化路径（win32 小写、
//     反斜杠转斜杠）在目标库解析或建档
import crypto from 'node:crypto'

export const MEMORY_SYNC_VERSION = 1
export const MEMORY_SYNC_PATH = '/memory-sync'

const MAX_CONTENT = 100_000
const MAX_TEXT = 4_000
const OVERLAP_MS = 60_000

const str = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '')
const nullableStr = (value, max) => {
  const s = str(value, max)
  return s ? s : null
}
const finiteMs = (value, fallback = 0) => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}
const flag = (value) => (value === 1 || value === true ? 1 : 0)

/** 与应用侧 shared/project-path 的路径键口径对齐：Windows 大小写不敏感、两种分隔符等价。 */
export function pathKey(value) {
  if (!value) return ''
  let s = String(value).trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (process.platform === 'win32') s = s.toLowerCase()
  return s
}

function isAbsolutePath(p) {
  return /^[A-Za-z]:[\\/]/.test(p) || /^\\\\/.test(p) || p.startsWith('/') || /^[A-Za-z]:$/.test(p)
}

function basenameOf(p) {
  return String(p).split(/[\\/]/).filter(Boolean).pop() || String(p)
}

function normalizeIncomingMemory(raw, fallbackDevice) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const uid = str(raw.uid, 200)
  const content = typeof raw.content === 'string' ? raw.content.slice(0, MAX_CONTENT) : ''
  if (!uid || !content.trim()) return null
  const updatedAt = finiteMs(raw.updatedAt)
  if (!updatedAt) return null
  const deleted = flag(raw.deleted)
  let tags = null
  if (Array.isArray(raw.tags)) {
    const list = raw.tags
      .map((t) => str(t, 100))
      .filter(Boolean)
      .slice(0, 10)
    tags = list.length ? JSON.stringify(list) : null
  } else if (typeof raw.tags === 'string' && raw.tags.trim()) {
    tags = raw.tags.trim().slice(0, 2_000)
  }
  const topicKey = nullableStr(raw.topicKey, 80)
  const confidenceRaw = Number(raw.confidence)
  return {
    uid,
    kind: str(raw.kind, 40) || 'fact',
    content,
    source: nullableStr(raw.source, 200),
    status: raw.status === 'active' && !deleted ? 'active' : 'archived',
    locked: flag(raw.locked),
    scope: raw.scope === 'project' ? 'project' : 'global',
    tier: raw.tier === 'core' ? 'core' : 'recall',
    topicKey: topicKey ? topicKey.toLowerCase() : null,
    agentType: nullableStr(raw.agentType, 80),
    tags,
    confidence: Number.isFinite(confidenceRaw) ? Math.min(1, Math.max(0, confidenceRaw)) : 1,
    deleted,
    createdAt: finiteMs(raw.createdAt, updatedAt),
    updatedAt,
    deviceId: nullableStr(raw.deviceId, 100) || fallbackDevice || null,
    projectPath: nullableStr(raw.projectPath, 1_024),
    projectName: nullableStr(raw.projectName, 200)
  }
}

function normalizeIncomingHandoff(raw, fallbackDevice) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const uid = str(raw.uid, 200)
  const updatedAt = finiteMs(raw.updatedAt)
  if (!uid || !updatedAt) return null
  const deleted = flag(raw.deleted)
  const done = typeof raw.done === 'string' ? raw.done.slice(0, MAX_TEXT) : ''
  if (!deleted && !done.trim()) return null
  return {
    uid,
    projectHint: nullableStr(raw.projectHint, 200),
    done,
    nextSteps: nullableStr(raw.nextSteps, MAX_TEXT),
    blockers: nullableStr(raw.blockers, MAX_TEXT),
    touchedFiles: nullableStr(raw.touchedFiles, MAX_TEXT),
    agentType: nullableStr(raw.agentType, 80),
    source: nullableStr(raw.source, 200),
    deleted,
    createdAt: finiteMs(raw.createdAt, updatedAt),
    updatedAt,
    deviceId: nullableStr(raw.deviceId, 100) || fallbackDevice || null,
    projectPath: nullableStr(raw.projectPath, 1_024),
    projectName: nullableStr(raw.projectName, 200)
  }
}

function remoteWins(remoteUpdatedAt, remoteDeviceId, localUpdatedAt, localDeviceId) {
  if (remoteUpdatedAt !== localUpdatedAt) return remoteUpdatedAt > localUpdatedAt
  return String(remoteDeviceId ?? '') > String(localDeviceId ?? '')
}

function metaGet(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
  return row ? String(row.value) : ''
}

function metaSet(db, key, value) {
  db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(key, String(value ?? ''))
}

/** 插件库自己的设备标识（仅用于同步来源/同毫秒破平；首次生成后固定存在 meta）。 */
export function pluginDeviceId(db) {
  let id = metaGet(db, 'plugin_device_id')
  if (!id) {
    id = `magpie-${crypto.randomBytes(4).toString('hex')}`
    metaSet(db, 'plugin_device_id', id)
  }
  return id
}

export function appSyncConfig(db) {
  const enabledRaw = metaGet(db, 'app_sync_enabled')
  const lastAt = Number(metaGet(db, 'app_sync_last_at')) || 0
  let lastResult = null
  try {
    const raw = metaGet(db, 'app_sync_last_result')
    lastResult = raw ? JSON.parse(raw) : null
  } catch {
    lastResult = null
  }
  return {
    enabled: enabledRaw === '1',
    lastAt,
    lastResult,
    lastError: metaGet(db, 'app_sync_last_error') || ''
  }
}

export function saveAppSyncConfig(db, patch = {}) {
  if (typeof patch.enabled === 'boolean') {
    metaSet(db, 'app_sync_enabled', patch.enabled ? '1' : '0')
  }
  if (typeof patch.lastAt === 'number' && Number.isFinite(patch.lastAt)) {
    metaSet(db, 'app_sync_last_at', String(Math.max(0, Math.floor(patch.lastAt))))
  }
  if (patch.lastResult !== undefined) {
    metaSet(db, 'app_sync_last_result', patch.lastResult ? JSON.stringify(patch.lastResult) : '')
  }
  if (typeof patch.lastError === 'string') {
    metaSet(db, 'app_sync_last_error', patch.lastError)
  }
  return appSyncConfig(db)
}

/** 把插件库自 since（毫秒）以来变化的记忆/交接卡（含墓碑）导出为同步载荷。 */
export function exportPluginChanges(db, sinceMs, deviceId) {
  const since = Number.isFinite(Number(sinceMs)) && Number(sinceMs) > 0 ? Math.floor(Number(sinceMs)) : 0
  const dev = deviceId || pluginDeviceId(db)
  const memRows = db
    .prepare(
      `SELECT m.memory_uid AS uid, m.kind, m.content, m.source, m.status, m.locked, m.scope,
              COALESCE(m.tier, 'recall') AS tier, m.topic_key AS topicKey,
              m.agent_type AS agentType, m.tags, m.confidence, m.deleted,
              COALESCE(m.created_at, m.updated_at) AS createdAt, m.updated_at AS updatedAt,
              m.device_id AS deviceId, p.path AS projectPath, p.name AS projectName
         FROM memories m
         LEFT JOIN projects p ON p.id = m.project_id
        WHERE m.updated_at > ?
          AND m.memory_uid IS NOT NULL AND m.memory_uid != ''
        ORDER BY m.updated_at ASC, m.id ASC`
    )
    .all(since)
  const handoffRows = db
    .prepare(
      `SELECT h.handoff_uid AS uid, h.project_hint AS projectHint, h.done,
              h.next_steps AS nextSteps, h.blockers, h.touched_files AS touchedFiles,
              h.agent_type AS agentType, h.source, h.created_at AS createdAt,
              h.updated_at AS updatedAt, h.device_id AS deviceId, h.deleted,
              p.path AS projectPath, p.name AS projectName
         FROM project_handoffs h
         LEFT JOIN projects p ON p.id = h.project_id
        WHERE h.updated_at > ?
          AND h.handoff_uid IS NOT NULL AND h.handoff_uid != ''
        ORDER BY h.updated_at ASC, h.id ASC`
    )
    .all(since)

  const memories = memRows
    .filter((r) => r.uid)
    .map((r) => {
      const updatedAt = finiteMs(r.updatedAt)
      return {
        uid: String(r.uid),
        kind: String(r.kind || 'fact'),
        content: String(r.content ?? ''),
        source: r.source ?? null,
        status: r.status === 'active' && !r.deleted ? 'active' : 'archived',
        locked: flag(r.locked),
        scope: r.scope === 'project' ? 'project' : 'global',
        tier: r.tier === 'core' ? 'core' : 'recall',
        topicKey: r.topicKey ?? null,
        agentType: r.agentType ?? null,
        tags: r.tags ?? null,
        confidence: Number.isFinite(Number(r.confidence)) ? Number(r.confidence) : 1,
        deleted: flag(r.deleted),
        createdAt: finiteMs(r.createdAt, updatedAt),
        updatedAt,
        deviceId: r.deviceId || dev,
        projectPath: r.projectPath ?? null,
        projectName: r.projectName ?? null
      }
    })
  const handoffs = handoffRows
    .filter((r) => r.uid)
    .map((r) => {
      const updatedAt = finiteMs(r.updatedAt)
      return {
        uid: String(r.uid),
        projectHint: r.projectHint ?? null,
        done: String(r.done ?? ''),
        nextSteps: r.nextSteps ?? null,
        blockers: r.blockers ?? null,
        touchedFiles: r.touchedFiles ?? null,
        agentType: r.agentType ?? null,
        source: r.source ?? null,
        deleted: flag(r.deleted),
        createdAt: finiteMs(r.createdAt, updatedAt),
        updatedAt,
        deviceId: r.deviceId || dev,
        projectPath: r.projectPath ?? null,
        projectName: r.projectName ?? null
      }
    })
  return { memories, handoffs }
}

/**
 * 把应用返回的记忆/交接卡按同一套 LWW + 墓碑规则并入插件库。
 * 返回本次实际改动的条数。
 */
export function mergeFromApp(db, payload, fallbackDevice = 'memorysql-app') {
  const rawMemories = Array.isArray(payload?.memories) ? payload.memories : []
  const rawHandoffs = Array.isArray(payload?.handoffs) ? payload.handoffs : []
  const device = str(payload?.device, 100) || fallbackDevice
  const memories = rawMemories
    .map((r) => normalizeIncomingMemory(r, device))
    .filter(Boolean)
  const handoffs = rawHandoffs
    .map((r) => normalizeIncomingHandoff(r, device))
    .filter(Boolean)
  if (memories.length === 0 && handoffs.length === 0) return { memories: 0, handoffs: 0 }

  const applied = { memories: 0, handoffs: 0 }
  db.txImmediate(() => {
    const projects = db.prepare('SELECT id, path FROM projects WHERE path IS NOT NULL').all()
    const byKey = new Map()
    for (const row of projects) {
      const key = pathKey(row.path)
      if (key && !byKey.has(key)) byKey.set(key, row.id)
    }
    const insertProject = db.prepare(
      'INSERT INTO projects (path, name, updated_at) VALUES (?, ?, ?)'
    )
    const resolveProject = (rawPath, rawName, updatedAt) => {
      if (!rawPath) return null
      const raw = String(rawPath).trim()
      const key = pathKey(raw)
      if (!key || !isAbsolutePath(raw)) return null
      const existing = byKey.get(key)
      if (existing !== undefined) return existing
      const id = Number(
        insertProject.run(raw, rawName || basenameOf(raw), Math.max(1, updatedAt)).lastInsertRowid
      )
      byKey.set(key, id)
      return id
    }

    const findByUid = db.prepare(
      `SELECT id, memory_uid, updated_at, device_id, deleted
         FROM memories WHERE memory_uid = ? LIMIT 1`
    )
    const findByContent = db.prepare(
      `SELECT id, memory_uid, updated_at, device_id, deleted
         FROM memories
        WHERE deleted = 0 AND content = ? AND scope = ? AND IFNULL(project_id, -1) = IFNULL(?, -1)
        ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, updated_at DESC, id DESC
        LIMIT 1`
    )
    const adoptUid = db.prepare('UPDATE memories SET memory_uid = ? WHERE id = ?')
    const insertMemory = db.prepare(
      `INSERT INTO memories
         (kind, content, source, agent_type, status, scope, project_id, tags, locked, tier,
          topic_key, confidence, created_at, updated_at, deleted, memory_uid, device_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    const updateMemory = db.prepare(
      `UPDATE memories
          SET kind = ?, content = ?, source = ?, agent_type = ?, status = ?, scope = ?,
              project_id = ?, tags = ?, locked = ?, tier = ?, topic_key = ?, confidence = ?,
              deleted = ?, updated_at = ?, device_id = ?, memory_uid = ?,
              superseded_by = CASE WHEN ? = 'active' THEN NULL ELSE superseded_by END
        WHERE id = ?`
    )

    const findHandoff = db.prepare(
      'SELECT id, updated_at, device_id, deleted FROM project_handoffs WHERE handoff_uid = ? LIMIT 1'
    )
    const insertHandoff = db.prepare(
      `INSERT INTO project_handoffs
         (handoff_uid, project_id, project_hint, done, next_steps, blockers, touched_files,
          agent_type, source, created_at, updated_at, deleted, device_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    const updateHandoff = db.prepare(
      `UPDATE project_handoffs
          SET project_id = COALESCE(?, project_id), project_hint = COALESCE(?, project_hint),
              done = ?, next_steps = ?, blockers = ?, touched_files = ?, agent_type = ?,
              source = COALESCE(?, source), deleted = ?, updated_at = ?, device_id = ?
        WHERE id = ?`
    )

    for (const m of memories) {
      let scope = m.scope
      let projectId = null
      if (scope === 'project') {
        projectId = resolveProject(m.projectPath, m.projectName, m.updatedAt)
        if (projectId == null) scope = 'global'
      }
      let local = findByUid.get(m.uid)
      let uidAdopted = false
      if (!local && !m.deleted) {
        const same = findByContent.get(m.content, scope, projectId)
        if (same) {
          if (same.memory_uid !== m.uid) {
            adoptUid.run(m.uid, same.id)
            uidAdopted = true
          }
          local = { ...same, memory_uid: m.uid }
        }
      }
      if (local) {
        if (local.deleted === 1) continue
        if (!remoteWins(m.updatedAt, m.deviceId, local.updated_at, local.device_id)) {
          if (uidAdopted) applied.memories++
          continue
        }
        updateMemory.run(
          m.kind,
          m.content,
          m.source,
          m.agentType,
          m.deleted ? 'archived' : m.status,
          scope,
          projectId,
          m.tags,
          m.locked,
          m.tier,
          m.topicKey,
          m.confidence,
          m.deleted,
          m.updatedAt,
          m.deviceId,
          m.uid,
          m.status,
          local.id
        )
        applied.memories++
        continue
      }
      insertMemory.run(
        m.kind,
        m.content,
        m.source,
        m.agentType,
        m.deleted ? 'archived' : m.status,
        scope,
        projectId,
        m.tags,
        m.locked,
        m.tier,
        m.topicKey,
        m.confidence,
        m.createdAt,
        m.updatedAt,
        m.deleted,
        m.uid,
        m.deviceId
      )
      applied.memories++
    }

    for (const h of handoffs) {
      const local = findHandoff.get(h.uid)
      if (local) {
        if (local.deleted === 1) continue
        if (!remoteWins(h.updatedAt, h.deviceId, local.updated_at, local.device_id)) continue
        const projectId = resolveProject(h.projectPath, h.projectName, h.updatedAt)
        updateHandoff.run(
          projectId,
          h.projectHint,
          h.done,
          h.nextSteps,
          h.blockers,
          h.touchedFiles,
          h.agentType,
          h.source,
          h.deleted,
          h.updatedAt,
          h.deviceId,
          local.id
        )
        applied.handoffs++
        continue
      }
      const projectId = resolveProject(h.projectPath, h.projectName, h.updatedAt)
      insertHandoff.run(
        h.uid,
        projectId,
        h.projectHint,
        h.done,
        h.nextSteps,
        h.blockers,
        h.touchedFiles,
        h.agentType,
        h.source ?? 'agent:mcp',
        h.createdAt,
        h.updatedAt,
        h.deleted,
        h.deviceId
      )
      applied.handoffs++
    }
  })
  return applied
}

/**
 * 向运行中的 MemorySQL 应用发起一次同步交换。
 * endpoint.baseUrl 来自 endpoint.mjs 的 getEndpoint（已探活 /health）。
 */
export async function exchangeWithApp(db, endpoint, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') throw new Error('当前运行时没有 fetch')
  const deviceId = options.deviceId || pluginDeviceId(db)
  const sinceMs = Number.isFinite(Number(options.sinceMs)) && Number(options.sinceMs) > 0 ? Math.floor(Number(options.sinceMs)) : 0
  const changes = exportPluginChanges(db, sinceMs, deviceId)
  const body = {
    version: MEMORY_SYNC_VERSION,
    device: deviceId,
    since: sinceMs,
    memories: changes.memories,
    handoffs: changes.handoffs
  }
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 20_000)
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(new Error('timeout')), timeoutMs)
  timer.unref?.()
  let res
  try {
    res = await fetchImpl(`${endpoint.baseUrl}${MEMORY_SYNC_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctl.signal
    })
  } finally {
    clearTimeout(timer)
  }
  if (res.status === 404) {
    throw new Error('MemorySQL 应用版本过旧（不支持 /memory-sync），升级应用后再同步')
  }
  if (!res.ok) {
    let detail = ''
    try {
      const errBody = await res.json()
      detail = errBody?.error ? `：${errBody.error}` : ''
    } catch {
      /* ignore body */
    }
    throw new Error(`MemorySQL 应用返回 HTTP ${res.status}${detail}`)
  }
  const data = await res.json()
  if (!data || data.ok !== true || !Array.isArray(data.memories) || !Array.isArray(data.handoffs)) {
    throw new Error('MemorySQL 应用返回了无法识别同步结果')
  }
  const pulled = {
    memories: data.memories.length,
    handoffs: data.handoffs.length
  }
  const applied = mergeFromApp(db, data, 'memorysql-app')
  const serverNow = finiteMs(data.now, Date.now())
  return {
    ok: true,
    now: serverNow,
    pushed: { memories: changes.memories.length, handoffs: changes.handoffs.length },
    pulled,
    applied
  }
}

/** 下次请求带重叠窗口，避免两端时钟/并发写入导致边界行漏拉。 */
export function nextSince(lastAt) {
  const n = Number(lastAt)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.max(0, Math.floor(n) - OVERLAP_MS)
}
