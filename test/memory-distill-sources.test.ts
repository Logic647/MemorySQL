import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CORE_MIGRATIONS } from '../src/plugins/core-schema/migrations'
import { createIngestService } from '../src/plugins/core-schema/ingest'
import memoryCore from '../src/plugins/memory-core/index'
import { EventBus } from '../src/main/core/event-bus'
import type { PluginContext } from '../src/main/core/plugin-host'

let db: Database.Database
let events: EventBus

const pluginCtx = (handlers: Map<string, (payload: unknown) => unknown>): PluginContext => {
  const memories = createIngestService({ sqlite: db, getSummarizer: () => null, onIngest: () => {} })
  return {
    id: 'memory-core',
    headless: true,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    db: { migrate: () => {}, sqlite: db },
    settings: { get: (_k: string, d: unknown) => d, set: () => {} },
    events,
    ipc: {
      handle: (name: string, h: (payload: unknown) => unknown) => handlers.set(name, h),
      call: async () => {}
    },
    mcp: { registerTool: () => {}, list: () => [] },
    watcher: { watch: () => () => {} },
    summarizer: { registerProvider: () => {}, pickActive: () => null },
    services: { provide: () => {}, use: (name: string) => (name === 'memories' ? memories : null) }
  } as unknown as PluginContext
}

beforeEach(() => {
  db = new Database(':memory:')
  for (const m of CORE_MIGRATIONS) db.exec(m.up)
  db.prepare(`INSERT INTO projects (id, path, name, updated_at) VALUES (1, 'C:\\demo', 'demo', 1)`).run()
  events = new EventBus()
  memoryCore.init(pluginCtx(new Map()))
})

afterEach(() => db.close())

describe('session_artifacts 入库索引、source_session_id 项目同步与 upsertMemory', () => {
  it('会话后来才归属项目时,关联了 source_session_id 的记忆同步归入该项目', () => {
    db.prepare(
      `INSERT INTO sessions (id, agent_type, external_id, project_id, content_hash, updated_at, device_id)
       VALUES (8, 'zcode', 'ext-8', NULL, 'h', 1, 'local')`
    ).run()
    db.prepare(
      `INSERT INTO memories (kind, content, source, source_session_id, status, scope, project_id, updated_at, device_id)
       VALUES ('pitfall', '迁移脚本不能写死绝对路径', 'agent:mcp', 8, 'active', 'global', NULL, 1, 'local')`
    ).run()

    db.prepare(`UPDATE sessions SET project_id = 1 WHERE id = 8`).run()
    events.emit('ingest:result', [8])

    const row = db
      .prepare(`SELECT scope, project_id FROM memories WHERE source_session_id = 8`)
      .get() as { scope: string; project_id: number | null }
    expect(row.scope).toBe('project')
    expect(row.project_id).toBe(1)
  })

  it('ingestSessions 自动写入 session_artifacts,旧正则不再向 memories 灌入垃圾候选', async () => {
    const ingest = createIngestService({
      sqlite: db,
      getSummarizer: () => null,
      onIngest: (ids) => events.emit('ingest:result', ids)
    })
    await ingest.ingestSessions([
      {
        agentType: 'codex',
        externalId: 'art-1',
        cwd: 'C:\\demo',
        messages: [
          { role: 'user', content: '决定:重构记忆层,顺便记住别再跑旧正则提炼。' },
          {
            role: 'tool',
            toolName: 'edit_file',
            content: '{"Path":"C:\\\\demo\\\\src\\\\core\\\\memory.ts"}'
          },
          { role: 'assistant', content: '已修改完成。' }
        ]
      }
    ])

    // 旧正则 distill 已下线:不应往 memories 表写任何 distill:* 行
    const distillCount = (
      db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE source LIKE 'distill:%'`).get() as { n: number }
    ).n
    expect(distillCount).toBe(0)

    // 确定性工程信号 session_artifacts 已自动建立索引
    const arts = db
      .prepare(
        `SELECT a.path, a.basename, a.action, s.project_id
           FROM session_artifacts a
           JOIN sessions s ON s.id = a.session_id
          WHERE a.deleted = 0`
      )
      .all() as Array<{ path: string; basename: string; action: string; project_id: number | null }>
    expect(arts).toHaveLength(1)
    expect(arts[0]).toMatchObject({
      path: 'C:\\demo\\src\\core\\memory.ts',
      basename: 'memory.ts',
      action: 'edit',
      project_id: 1
    })
  })

  it('upsertMemory 遇到同 source 多行时按新行插入,不再原地改写(防御性)', () => {
    const memories = createIngestService({ sqlite: db, getSummarizer: () => null, onIngest: () => {} })
    db.prepare(
      `INSERT INTO memories (kind, content, source, status, updated_at, device_id) VALUES
         ('fact', 'first', 'custom:same', 'active', 1, 'local'),
         ('fact', 'second', 'custom:same', 'active', 2, 'local')`
    ).run()

    const c = memories.upsertMemory({ kind: 'fact', content: 'third', source: 'custom:same' })
    const rows = db
      .prepare(`SELECT content FROM memories WHERE source = 'custom:same' ORDER BY id`)
      .all() as Array<{ content: string }>
    expect(rows.map((r) => r.content)).toEqual(['first', 'second', 'third'])
    expect(c.changed).toBe(true)

    const dup = memories.upsertMemory({ kind: 'fact', content: 'second', source: 'custom:same' })
    expect(dup.changed).toBe(false)
    expect(
      (db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE source = 'custom:same'`).get() as { n: number }).n
    ).toBe(3)

    const e = memories.upsertMemory({ kind: 'fact', content: 'old', source: 'custom:single' })
    const f = memories.upsertMemory({ kind: 'fact', content: 'new', source: 'custom:single' })
    expect(f.id).toBe(e.id)
    expect((db.prepare(`SELECT content FROM memories WHERE id = ?`).get(e.id) as { content: string }).content).toBe(
      'new'
    )
  })
})
