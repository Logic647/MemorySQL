import type Database from 'better-sqlite3'
import { normalizeTopicKey } from './artifacts'
import { canonicalProjectPath, projectPathKey } from '../../shared/project-path'

/**
 * 桌面应用 ↔ magpie 插件的内置库双向记忆同步。
 *
 * 传输走本地 MCP HTTP 端点（POST /memory-sync）：插件发起请求，带上自己自上次
 * 游标以来变化的记忆/交接卡，应用先按同一套 LWW 规则并入自己的库，再把应用侧
 * 自 since 以来变化的行回给插件合并。不碰对方的库文件本身——应用库只由应用进程
 * 写，插件库只由插件进程写，避免跨进程直写 SQLite 破坏 WAL/触发器和「应用库只读」。
 *
 * 口径：
 * - 身份用 `memory_uid`（记忆）/ `handoff_uid`（交接卡），不传本地数字 id；
 * - 时间用毫秒 `updated_at`，后写胜出；时间完全相同按 deviceId 字典序破平；
 * - 删除用墓碑（deleted=1）传播，本地已是墓碑的行不被较旧活跃行复活；
 * - 状态归一为 active / archived（桌面应用存 retired，插件存 archived/superseded）；
 * - 项目按 canonical path（projectPathKey）在目标库解析/建档；
 * - 内容+范围+项目相同的旧行认领远端 uid，避免第一次同步把两边同一事实算两份。
 */

export const MEMORY_SYNC_VERSION = 1
export const MEMORY_SYNC_PATH = '/memory-sync'

const MAX_ARRAY = 50_000
const MAX_CONTENT = 100_000
const MAX_TEXT = 4_000
const MAX_UID = 200

export interface SyncMemory {
  uid: string
  kind: string
  content: string
  source: string | null
  status: 'active' | 'archived'
  locked: number
  scope: 'global' | 'project'
  tier: 'core' | 'recall'
  topicKey: string | null
  agentType: string | null
  tags: string | string[] | null
  confidence: number
  deleted: number
  createdAt: number
  updatedAt: number
  deviceId: string | null
  projectPath: string | null
  projectName: string | null
}

export interface SyncHandoff {
  uid: string
  projectHint: string | null
  done: string
  nextSteps: string | null
  blockers: string | null
  touchedFiles: string | null
  agentType: string | null
  source: string | null
  deleted: number
  createdAt: number
  updatedAt: number
  deviceId: string | null
  projectPath: string | null
  projectName: string | null
}

export interface MemorySyncRequest {
  version?: number
  device?: string
  since?: number
  memories?: unknown
  handoffs?: unknown
}

export interface MemorySyncApplied {
  memories: number
  handoffs: number
}

export interface MemorySyncResponse {
  ok: true
  version: number
  now: number
  applied: MemorySyncApplied
  memories: SyncMemory[]
  handoffs: SyncHandoff[]
}

export class MemorySyncError extends Error {}

const str = (value: unknown, max: number): string => {
  const s = typeof value === 'string' ? value.trim() : ''
  return s.length > max ? s.slice(0, max) : s
}

const nullableStr = (value: unknown, max: number): string | null => {
  if (value === null || value === undefined) return null
  const s = typeof value === 'string' ? value.trim() : ''
  return s ? s.slice(0, max) : null
}

const finiteMs = (value: unknown, fallback = 0): number => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

const flag = (value: unknown): number => (value === 1 || value === true ? 1 : 0)

function parseIncomingMemory(raw: unknown, fallbackDevice: string): SyncMemory | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const uid = str(r.uid, MAX_UID)
  const content = typeof r.content === 'string' ? r.content.slice(0, MAX_CONTENT) : ''
  if (!uid || !content.trim()) return null
  const updatedAt = finiteMs(r.updatedAt)
  if (!updatedAt) return null
  const createdAt = finiteMs(r.createdAt, updatedAt)
  const kind = str(r.kind, 40) || 'fact'
  const deleted = flag(r.deleted)
  const status = r.status === 'active' && !deleted ? 'active' : 'archived'
  const scope = r.scope === 'project' ? 'project' : 'global'
  const tier = r.tier === 'core' ? 'core' : 'recall'
  const confidenceRaw = Number(r.confidence)
  const confidence = Number.isFinite(confidenceRaw)
    ? Math.min(1, Math.max(0, confidenceRaw))
    : 1
  let tags: string | null = null
  if (Array.isArray(r.tags)) {
    const list = r.tags
      .map((t) => str(t, 100))
      .filter(Boolean)
      .slice(0, 10)
    tags = list.length ? JSON.stringify(list) : null
  } else if (typeof r.tags === 'string' && r.tags.trim()) {
    tags = r.tags.trim().slice(0, 2_000)
  }
  return {
    uid,
    kind,
    content,
    source: nullableStr(r.source, 200),
    status,
    locked: flag(r.locked),
    scope,
    tier,
    topicKey: normalizeTopicKey(r.topicKey),
    agentType: nullableStr(r.agentType, 80),
    tags,
    confidence,
    deleted,
    createdAt,
    updatedAt,
    deviceId: nullableStr(r.deviceId, 100) || fallbackDevice || null,
    projectPath: nullableStr(r.projectPath, 1_024),
    projectName: nullableStr(r.projectName, 200)
  }
}

function parseIncomingHandoff(raw: unknown, fallbackDevice: string): SyncHandoff | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const uid = str(r.uid, MAX_UID)
  const updatedAt = finiteMs(r.updatedAt)
  if (!uid || !updatedAt) return null
  const done = typeof r.done === 'string' ? r.done.slice(0, MAX_TEXT) : ''
  const deleted = flag(r.deleted)
  if (!deleted && !done.trim()) return null
  const createdAt = finiteMs(r.createdAt, updatedAt)
  return {
    uid,
    projectHint: nullableStr(r.projectHint, 200),
    done,
    nextSteps: nullableStr(r.nextSteps, MAX_TEXT),
    blockers: nullableStr(r.blockers, MAX_TEXT),
    touchedFiles: nullableStr(r.touchedFiles, MAX_TEXT),
    agentType: nullableStr(r.agentType, 80),
    source: nullableStr(r.source, 200),
    deleted,
    createdAt,
    updatedAt,
    deviceId: nullableStr(r.deviceId, 100) || fallbackDevice || null,
    projectPath: nullableStr(r.projectPath, 1_024),
    projectName: nullableStr(r.projectName, 200)
  }
}

/** 后写胜出：时间大者胜；时间相同按 deviceId 字典序（两侧同一规则，保证收敛）。 */
function remoteWins(
  remoteUpdatedAt: number,
  remoteDeviceId: string | null | undefined,
  localUpdatedAt: number,
  localDeviceId: string | null | undefined
): boolean {
  if (remoteUpdatedAt !== localUpdatedAt) return remoteUpdatedAt > localUpdatedAt
  return String(remoteDeviceId ?? '') > String(localDeviceId ?? '')
}

const isAbsolutePath = (p: string): boolean =>
  /^[A-Za-z]:[\\/]/.test(p) || /^\\\\/.test(p) || p.startsWith('/')

const basename = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() || p

export interface MergeReport {
  memories: number
  handoffs: number
  projectsCreated: number
}

interface LocalMemoryRow {
  id: number
  memory_uid: string | null
  updated_at: number
  device_id: string | null
  deleted: number
}

interface LocalHandoffRow {
  id: number
  updated_at: number
  device_id: string | null
  deleted: number
}

/**
 * 把远端的记忆/交接卡并入桌面应用库。调用方负责在事务外包好事务或直接调用
 * （内部用 db.transaction 保证一批要么全进要么全不进）。
 */
export function mergeIntoApp(
  db: Database.Database,
  payload: MemorySyncRequest,
  fallbackDevice = 'plugin'
): MergeReport {
  const rawMemories = payload.memories ?? []
  const rawHandoffs = payload.handoffs ?? []
  if (!Array.isArray(rawMemories) || !Array.isArray(rawHandoffs)) {
    throw new MemorySyncError('memories 与 handoffs 必须是数组')
  }
  if (rawMemories.length > MAX_ARRAY || rawHandoffs.length > MAX_ARRAY) {
    throw new MemorySyncError('单次同步条数过多')
  }
  const device = str(payload.device, 100) || fallbackDevice
  const memories = rawMemories
    .map((raw) => parseIncomingMemory(raw, device))
    .filter((row): row is SyncMemory => Boolean(row))
  const handoffs = rawHandoffs
    .map((raw) => parseIncomingHandoff(raw, device))
    .filter((row): row is SyncHandoff => Boolean(row))

  const report: MergeReport = { memories: 0, handoffs: 0, projectsCreated: 0 }

  const projectRows = db
    .prepare('SELECT id, path, deleted FROM projects WHERE path IS NOT NULL ORDER BY deleted ASC, id ASC')
    .all() as Array<{ id: number; path: string; deleted: number }>
  const projectsByKey = new Map<string, number>()
  for (const row of projectRows) {
    const key = projectPathKey(row.path)
    if (key && !projectsByKey.has(key)) projectsByKey.set(key, row.id)
  }
  const insertProject = db.prepare(
    'INSERT INTO projects (path, name, updated_at, device_id) VALUES (?, ?, ?, ?)'
  )
  const resolveProject = (
    rawPath: string | null,
    rawName: string | null,
    updatedAt: number,
    deviceId: string | null
  ): number | null => {
    if (!rawPath) return null
    const canonical = canonicalProjectPath(rawPath)
    if (!canonical || !isAbsolutePath(canonical)) return null
    const key = projectPathKey(canonical)
    const existing = projectsByKey.get(key)
    if (existing !== undefined) return existing
    const name = rawName || basename(canonical)
    const id = Number(
      insertProject.run(canonical, name, Math.max(1, updatedAt), deviceId ?? null).lastInsertRowid
    )
    projectsByKey.set(key, id)
    report.projectsCreated++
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
       (kind, content, source, source_session_id, confidence, status, updated_at, device_id,
        deleted, agent_type, tags, project_id, scope, locked, tier, topic_key, memory_uid)
     VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  const updateMemory = db.prepare(
    `UPDATE memories
        SET kind = ?, content = ?, source = ?, confidence = ?, status = ?, locked = ?,
            scope = ?, project_id = ?, tier = ?, topic_key = ?, agent_type = ?, tags = ?,
            deleted = ?, updated_at = ?, device_id = ?, memory_uid = ?,
            superseded_by = CASE WHEN ? = 'active' THEN NULL ELSE superseded_by END
      WHERE id = ?`
  )

  const findByHandoffUid = db.prepare(
    'SELECT id, updated_at, device_id, deleted FROM project_handoffs WHERE handoff_uid = ? LIMIT 1'
  )
  const insertHandoff = db.prepare(
    `INSERT INTO project_handoffs
       (handoff_uid, project_id, project_hint, done, next_steps, blockers, touched_files,
        agent_type, source, created_at, updated_at, device_id, deleted)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  const updateHandoff = db.prepare(
    `UPDATE project_handoffs
        SET project_id = COALESCE(?, project_id), project_hint = COALESCE(?, project_hint),
            done = ?, next_steps = ?, blockers = ?, touched_files = ?, agent_type = ?,
            source = COALESCE(?, source), deleted = ?, updated_at = ?, device_id = ?
      WHERE id = ?`
  )

  const run = db.transaction(() => {
    for (const m of memories) {
      // 项目归属：项目记忆必须能落到路径；没有合法路径时退回全局，不让记忆丢在悬空 project_id 上
      let scope: 'global' | 'project' = m.scope
      let projectId: number | null = null
      if (scope === 'project') {
        projectId = resolveProject(m.projectPath, m.projectName, m.updatedAt, m.deviceId)
        if (projectId == null) scope = 'global'
      }
      let local = findByUid.get(m.uid) as LocalMemoryRow | undefined
      let uidAdopted = false
      if (!local && !m.deleted) {
        const same = findByContent.get(m.content, scope, projectId) as LocalMemoryRow | undefined
        if (same) {
          if (same.memory_uid !== m.uid) {
            adoptUid.run(m.uid, same.id)
            uidAdopted = true
          }
          local = { ...same, memory_uid: m.uid }
        }
      }
      if (local) {
        // 墓碑胜出：本地已删的行不被远端较旧/相同活跃行复活（远端墓碑本身也无需重复写）
        if (local.deleted === 1) continue
        if (!remoteWins(m.updatedAt, m.deviceId, local.updated_at, local.device_id)) {
          if (uidAdopted) report.memories++
          continue
        }
        updateMemory.run(
          m.kind,
          m.content,
          m.source,
          m.confidence,
          m.status === 'active' ? 'active' : 'retired',
          m.locked,
          scope,
          projectId,
          m.tier,
          m.topicKey,
          m.agentType,
          m.tags,
          m.deleted,
          m.updatedAt,
          m.deviceId,
          m.uid,
          m.status,
          local.id
        )
        report.memories++
        continue
      }
      insertMemory.run(
        m.kind,
        m.content,
        m.source,
        m.confidence,
        m.deleted ? 'retired' : m.status === 'active' ? 'active' : 'retired',
        m.updatedAt,
        m.deviceId,
        m.deleted,
        m.agentType,
        m.tags,
        projectId,
        scope,
        m.locked,
        m.tier,
        m.topicKey,
        m.uid
      )
      report.memories++
    }

    for (const h of handoffs) {
      const local = findByHandoffUid.get(h.uid) as LocalHandoffRow | undefined
      if (local) {
        if (local.deleted === 1) continue
        if (!remoteWins(h.updatedAt, h.deviceId, local.updated_at, local.device_id)) continue
        const projectId = resolveProject(h.projectPath, h.projectName, h.updatedAt, h.deviceId)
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
        report.handoffs++
        continue
      }
      const projectId = resolveProject(h.projectPath, h.projectName, h.updatedAt, h.deviceId)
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
        h.deviceId,
        h.deleted
      )
      report.handoffs++
    }
  })

  run()
  return report
}

/** 导出桌面应用自 since（毫秒，含墓碑）以来变化的记忆/交接卡，附带项目路径便于对端落地。 */
export function exportFromApp(db: Database.Database, sinceMs: number): {
  memories: SyncMemory[]
  handoffs: SyncHandoff[]
} {
  const since = Number.isFinite(sinceMs) && sinceMs > 0 ? Math.floor(sinceMs) : 0
  const memRows = db
    .prepare(
      `SELECT m.memory_uid AS uid, m.kind, m.content, m.source, m.status, m.locked, m.scope,
              COALESCE(m.tier, 'recall') AS tier, m.topic_key AS topicKey,
              m.agent_type AS agentType, m.tags, m.confidence, m.deleted,
              m.updated_at AS updatedAt, m.device_id AS deviceId,
              p.path AS projectPath, p.name AS projectName
         FROM memories m
         LEFT JOIN projects p ON p.id = m.project_id
        WHERE m.updated_at > ?
          AND m.memory_uid IS NOT NULL AND m.memory_uid != ''
        ORDER BY m.updated_at ASC, m.id ASC`
    )
    .all(since) as Array<Record<string, unknown>>

  const memories: SyncMemory[] = memRows.map((r) => {
    const updatedAt = finiteMs(r.updatedAt)
    return {
      uid: String(r.uid ?? ''),
      kind: String(r.kind ?? 'fact'),
      content: String(r.content ?? ''),
      source: (r.source as string | null) ?? null,
      status: r.status === 'active' && !r.deleted ? 'active' : 'archived',
      locked: flag(r.locked),
      scope: r.scope === 'project' ? 'project' : 'global',
      tier: r.tier === 'core' ? 'core' : 'recall',
      topicKey: (r.topicKey as string | null) ?? null,
      agentType: (r.agentType as string | null) ?? null,
      tags: (r.tags as string | null) ?? null,
      confidence: Number.isFinite(Number(r.confidence)) ? Number(r.confidence) : 1,
      deleted: flag(r.deleted),
      createdAt: updatedAt,
      updatedAt,
      deviceId: (r.deviceId as string | null) ?? null,
      projectPath: (r.projectPath as string | null) ?? null,
      projectName: (r.projectName as string | null) ?? null
    }
  })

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
        ORDER BY h.updated_at ASC, h.id ASC`
    )
    .all(since) as Array<Record<string, unknown>>

  const handoffs: SyncHandoff[] = handoffRows.map((r) => {
    const updatedAt = finiteMs(r.updatedAt)
    return {
      uid: String(r.uid ?? ''),
      projectHint: (r.projectHint as string | null) ?? null,
      done: String(r.done ?? ''),
      nextSteps: (r.nextSteps as string | null) ?? null,
      blockers: (r.blockers as string | null) ?? null,
      touchedFiles: (r.touchedFiles as string | null) ?? null,
      agentType: (r.agentType as string | null) ?? null,
      source: (r.source as string | null) ?? null,
      deleted: flag(r.deleted),
      createdAt: finiteMs(r.createdAt, updatedAt),
      updatedAt,
      deviceId: (r.deviceId as string | null) ?? null,
      projectPath: (r.projectPath as string | null) ?? null,
      projectName: (r.projectName as string | null) ?? null
    }
  })

  return { memories, handoffs }
}

/**
 * 一次同步交换：并入插件推来的变更 → 导出应用自 since 以来的变更。
 * 响应带回交换前的 now 游标，调用方下次带重叠窗口请求即可，不会漏掉并发写入。
 */
export function exchangeMemorySync(
  db: Database.Database,
  payload: unknown,
  fallbackDevice = 'plugin'
): MemorySyncResponse {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new MemorySyncError('请求体必须是 JSON 对象')
  }
  const body = payload as MemorySyncRequest
  if (body.version !== undefined && Number(body.version) !== MEMORY_SYNC_VERSION) {
    throw new MemorySyncError(`不支持的同步协议版本：${String(body.version)}`)
  }
  const sinceRaw = Number(body.since)
  const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : 0
  const now = Date.now()
  const applied = mergeIntoApp(db, body, fallbackDevice)
  const changes = exportFromApp(db, since)
  return {
    ok: true,
    version: MEMORY_SYNC_VERSION,
    now,
    applied: { memories: applied.memories, handoffs: applied.handoffs },
    ...changes
  }
}
