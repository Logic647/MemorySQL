import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { CORE_MIGRATIONS } from '../src/plugins/core-schema/migrations'
import {
  exchangeMemorySync,
  exportFromApp,
  MEMORY_SYNC_VERSION,
  MemorySyncError,
  mergeIntoApp,
  type MemorySyncResponse,
  type SyncMemory
} from '../src/plugins/core-schema/memory-sync'

function openDb(): Database.Database {
  const db = new Database(':memory:')
  for (const m of CORE_MIGRATIONS) db.exec(m.up)
  return db
}

function memory(overrides: Partial<SyncMemory> = {}): SyncMemory {
  return {
    uid: 'uid-1',
    kind: 'fact',
    content: '桌面端与插件共用同一批记忆',
    source: 'agent:mcp',
    status: 'active',
    locked: 0,
    scope: 'global',
    tier: 'recall',
    topicKey: null,
    agentType: 'zcode',
    tags: null,
    confidence: 1,
    deleted: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
    deviceId: 'magpie-test',
    projectPath: null,
    projectName: null,
    ...overrides
  }
}

function allMemories(db: Database.Database): Array<Record<string, unknown>> {
  return db.prepare('SELECT * FROM memories ORDER BY id').all() as Array<Record<string, unknown>>
}

function allHandoffs(db: Database.Database): Array<Record<string, unknown>> {
  return db.prepare('SELECT * FROM project_handoffs ORDER BY id').all() as Array<Record<string, unknown>>
}

function viaExchange(
  db: Database.Database,
  payload: Record<string, unknown>,
  since = 0
): MemorySyncResponse {
  return exchangeMemorySync(db, {
    version: MEMORY_SYNC_VERSION,
    device: 'magpie-test',
    since,
    memories: [],
    handoffs: [],
    ...payload
  })
}

describe('应用 side 记忆双向同步 (memory-sync)', () => {
  it('并入远端记忆：保留 uid/分层/topic/locked/tags/confidence/来源，写入 FTS 并可导出', () => {
    const db = openDb()
    const res = viaExchange(db, {
      memories: [
        memory({
          uid: 'uid-a',
          kind: 'pitfall',
          content: 'VACUUM 前必须先备份真实库',
          tier: 'core',
          topicKey: 'DB/Maintenance',
          locked: 1,
          tags: ['sqlite', 'backup'],
          confidence: 0.8,
          source: 'agent:mcp',
          updatedAt: 5_000
        })
      ]
    })
    expect(res.applied).toEqual({ memories: 1, handoffs: 0 })

    const rows = allMemories(db)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      memory_uid: 'uid-a',
      kind: 'pitfall',
      content: 'VACUUM 前必须先备份真实库',
      tier: 'core',
      topic_key: 'db/maintenance',
      locked: 1,
      scope: 'global',
      status: 'active',
      deleted: 0,
      device_id: 'magpie-test',
      source: 'agent:mcp',
      agent_type: 'zcode',
      confidence: 0.8,
      updated_at: 5_000
    })
    expect(JSON.parse(String(rows[0].tags))).toEqual(['sqlite', 'backup'])

    const fts = db
      .prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'VACUUM'")
      .all() as Array<{ rowid: number }>
    expect(fts.length).toBe(1)

    const out = exportFromApp(db, 0)
    expect(out.memories).toHaveLength(1)
    expect(out.memories[0]).toMatchObject({
      uid: 'uid-a',
      status: 'active',
      tier: 'core',
      topicKey: 'db/maintenance',
      locked: 1,
      updatedAt: 5_000,
      deviceId: 'magpie-test'
    })
    // since 之后的游标过滤：updated_at 不大于 since 的行不导出
    expect(exportFromApp(db, 5_000).memories).toHaveLength(0)
  })

  it('LWW + 同毫秒 deviceId 破平：较旧回包不覆盖，较新回包更新状态/分层/内容', () => {
    const db = openDb()
    mergeIntoApp(db, { device: 'magpie-a', memories: [memory({ updatedAt: 10_000, deviceId: 'magpie-a' })] })

    // 较旧（即使来自更大的 deviceId）不覆盖
    mergeIntoApp(db, {
      device: 'magpie-z',
      memories: [memory({ content: '旧内容', updatedAt: 9_000, deviceId: 'magpie-z' })]
    })
    expect(allMemories(db)[0].content).toBe('桌面端与插件共用同一批记忆')

    // 相同时间戳：deviceId 字典序更大者胜出
    mergeIntoApp(db, {
      device: 'magpie-z',
      memories: [memory({ content: '同毫秒后写胜出', updatedAt: 10_000, deviceId: 'magpie-z' })]
    })
    expect(allMemories(db)[0].content).toBe('同毫秒后写胜出')
    expect(allMemories(db)[0].device_id).toBe('magpie-z')

    // 较新：更新内容、归档状态、tier
    mergeIntoApp(db, {
      device: 'magpie-b',
      memories: [
        memory({
          content: '新版内容',
          status: 'archived',
          tier: 'core',
          updatedAt: 12_000,
          deviceId: 'magpie-b'
        })
      ]
    })
    const row = allMemories(db)[0]
    expect(row.content).toBe('新版内容')
    expect(row.status).toBe('retired')
    expect(row.tier).toBe('core')
    expect(row.device_id).toBe('magpie-b')
    // 应用导出时把 retired 归一成 archived 给插件
    expect(exportFromApp(db, 0).memories[0].status).toBe('archived')

    // 远端较新恢复 active：重新变回 active 并清 superseded_by
    db.prepare('UPDATE memories SET superseded_by = 1 WHERE id = ?').run(row.id)
    mergeIntoApp(db, {
      device: 'magpie-c',
      memories: [
        memory({
          content: '恢复活跃',
          status: 'active',
          tier: 'core',
          updatedAt: 13_000,
          deviceId: 'magpie-c'
        })
      ]
    })
    expect(allMemories(db)[0].status).toBe('active')
    expect(allMemories(db)[0].superseded_by).toBeNull()
  })

  it('墓碑传播 + 墓碑胜出：删除不被较旧活跃回包复活，也不被相同/更旧墓碑反复改', () => {
    const db = openDb()
    mergeIntoApp(db, { device: 'magpie-a', memories: [memory({ updatedAt: 10_000 })] })
    mergeIntoApp(db, {
      device: 'magpie-a',
      memories: [memory({ content: '请忽略', updatedAt: 11_000, deleted: 1, status: 'archived' })]
    })
    expect(allMemories(db)[0].deleted).toBe(1)
    expect(allMemories(db)[0].status).toBe('retired')

    // 更旧的活跃行不能复活
    mergeIntoApp(db, {
      device: 'magpie-b',
      memories: [memory({ content: '想复活', updatedAt: 10_500, deleted: 0, status: 'active' })]
    })
    expect(allMemories(db)[0].deleted).toBe(1)
    expect(allMemories(db)[0].content).toBe('请忽略')

    // 本地没见过的远端墓碑也落库（避免之后较旧活跃行凭空复活）
    mergeIntoApp(db, {
      device: 'magpie-b',
      memories: [
        memory({ uid: 'uid-gone', content: '已删事实', updatedAt: 20_000, deleted: 1, status: 'archived' })
      ]
    })
    const gone = allMemories(db).find((r) => r.memory_uid === 'uid-gone')
    expect(gone).toMatchObject({ deleted: 1, status: 'retired' })
  })

  it('内容相同（同范围/项目）认领远端 uid，避免初次同步把同一事实存两份', () => {
    const db = openDb()
    // 应用里早有一条 content 相同的记忆（uid-app）
    db.prepare(
      `INSERT INTO memories (kind, content, source, status, updated_at, device_id, deleted, scope, tier, memory_uid)
       VALUES ('fact', '同一个事实', 'manual', 'active', 9000, 'dev-app', 0, 'global', 'recall', 'uid-app')`
    ).run()
    const res = mergeIntoApp(db, {
      device: 'magpie-x',
      memories: [memory({ uid: 'uid-plugin', content: '同一个事实', updatedAt: 8000 })]
    })
    expect(res.memories).toBe(1)
    const rows = allMemories(db)
    expect(rows).toHaveLength(1)
    // uid 已统一为远端（插件）的 uid，但更旧的内容不覆盖应用侧字段
    expect(rows[0].memory_uid).toBe('uid-plugin')
    expect(rows[0].updated_at).toBe(9000)
    expect(rows[0].source).toBe('manual')
  })

  it('项目记忆按 canonical path 归并项目；空/相对路径回退为全局', () => {
    const db = openDb()
    mergeIntoApp(db, {
      device: 'magpie-a',
      memories: [
        memory({
          uid: 'uid-p1',
          content: '项目事实一',
          scope: 'project',
          projectPath: 'C:/work/Alpha/',
          projectName: 'Alpha',
          updatedAt: 3_000
        }),
        memory({
          uid: 'uid-p2',
          content: '项目事实二',
          scope: 'project',
          projectPath: 'c:\\work\\alpha',
          projectName: 'Alpha',
          updatedAt: 3_100
        }),
        memory({
          uid: 'uid-p3',
          content: '项目事实三',
          scope: 'project',
          projectPath: 'relative/path',
          updatedAt: 3_200
        })
      ]
    })
    const projects = db.prepare('SELECT id, path, name FROM projects').all() as Array<{
      id: number
      path: string
      name: string
    }>
    expect(projects).toHaveLength(1)
    expect(projects[0].path).toBe('C:\\work\\Alpha')
    const rows = allMemories(db)
    const p1 = rows.find((r) => r.memory_uid === 'uid-p1')!
    const p2 = rows.find((r) => r.memory_uid === 'uid-p2')!
    const p3 = rows.find((r) => r.memory_uid === 'uid-p3')!
    expect(p1.project_id).toBe(projects[0].id)
    expect(p1.scope).toBe('project')
    expect(p2.project_id).toBe(projects[0].id)
    expect(p3.scope).toBe('global')
    expect(p3.project_id).toBeNull()
    // 导出带回项目路径
    const out = exportFromApp(db, 0).memories.find((m) => m.uid === 'uid-p1')!
    expect(out.projectPath).toBe('C:\\work\\Alpha')
    expect(out.projectName).toBe('Alpha')
  })

  it('交接卡 LWW 合并、项目解析、墓碑与导出', () => {
    const db = openDb()
    const base = {
      uid: 'handoff-1',
      projectHint: 'Alpha',
      done: '完成同步协议',
      nextSteps: '写插件端',
      blockers: null,
      touchedFiles: '["src/a.ts"]',
      agentType: 'zcode',
      source: 'agent:mcp:log_progress',
      deleted: 0,
      createdAt: 1_000,
      updatedAt: 2_000,
      deviceId: 'magpie-a',
      projectPath: 'C:\\work\\Alpha',
      projectName: 'Alpha'
    }
    const res = mergeIntoApp(db, {
      device: 'magpie-a',
      memories: [],
      handoffs: [base]
    })
    expect(res.handoffs).toBe(1)
    let rows = allHandoffs(db)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      handoff_uid: 'handoff-1',
      done: '完成同步协议',
      touched_files: '["src/a.ts"]',
      device_id: 'magpie-a',
      project_hint: 'Alpha',
      deleted: 0
    })
    expect(rows[0].project_id).toBeGreaterThan(0)

    // 更旧不覆盖
    mergeIntoApp(db, {
      device: 'magpie-b',
      handoffs: [{ ...base, done: '旧交接', updatedAt: 1_500, deviceId: 'magpie-b' }]
    })
    expect(allHandoffs(db)[0].done).toBe('完成同步协议')

    // 更新（同 uid、较新）
    mergeIntoApp(db, {
      device: 'magpie-b',
      handoffs: [
        {
          ...base,
          done: '完成双向同步',
          nextSteps: null,
          updatedAt: 4_000,
          deviceId: 'magpie-b'
        }
      ]
    })
    rows = allHandoffs(db)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ done: '完成双向同步', updated_at: 4_000, device_id: 'magpie-b' })
    expect(rows[0].next_steps).toBeNull()

    // 墓碑
    mergeIntoApp(db, {
      device: 'magpie-b',
      handoffs: [{ ...base, done: '', updatedAt: 5_000, deleted: 1, deviceId: 'magpie-b' }]
    })
    expect(allHandoffs(db)[0].deleted).toBe(1)
    // 较旧活跃不复活
    mergeIntoApp(db, {
      device: 'magpie-c',
      handoffs: [{ ...base, done: '想复活', updatedAt: 4_500, deviceId: 'magpie-c' }]
    })
    expect(allHandoffs(db)[0].deleted).toBe(1)
    expect(allHandoffs(db)[0].done).toBe('')

    const out = exportFromApp(db, 0)
    expect(out.handoffs).toHaveLength(1)
    expect(out.handoffs[0]).toMatchObject({
      uid: 'handoff-1',
      deleted: 1,
      updatedAt: 5_000,
      deviceId: 'magpie-b',
      projectPath: 'C:\\work\\Alpha'
    })
  })

  it('exchangeMemorySync 校验协议版本、拒绝坏载荷并返回交换前游标', () => {
    const db = openDb()
    expect(() => exchangeMemorySync(db, { version: 2 })).toThrow(MemorySyncError)
    expect(() => exchangeMemorySync(db, { version: 1, memories: 'oops' })).toThrow(MemorySyncError)
    expect(() => exchangeMemorySync(db, null)).toThrow(MemorySyncError)

    const before = Date.now()
    const res = viaExchange(db, {
      memories: [memory({ updatedAt: 10_000, deviceId: 'magpie-a' })]
    })
    expect(res.ok).toBe(true)
    expect(res.version).toBe(MEMORY_SYNC_VERSION)
    expect(res.now).toBeGreaterThanOrEqual(before)
    expect(res.memories.map((m) => m.uid)).toEqual(['uid-1'])
    expect(() => exchangeMemorySync(db, { version: 1, memories: [{}] })).not.toThrow()
  })
})
