import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CORE_MIGRATIONS } from '../src/plugins/core-schema/migrations'
import { createIngestService } from '../src/plugins/core-schema/ingest'
import memoryCore from '../src/plugins/memory-core/index'
import { EventBus } from '../src/main/core/event-bus'
import type { PluginContext } from '../src/main/core/plugin-host'

/**
 * 规则提炼的多条候选必须真的并存。
 *
 * 事故(2026-12-11 审计):一个会话最多产出 3 条候选,但 common 用同一个
 * `source = distill:<agent>:<sessionId>`,而 upsertMemory 以 source 为唯一键
 * 原地覆盖 → 一个会话最终只剩最后一条,而且被覆盖掉的往往是最具体的
 * 偏好/决策(画像句排在最后)。真库 171 个 distill source 对应 171 行,
 * 多候选从未并存过。
 */

let db: Database.Database
let events: EventBus

const pluginCtx = (handlers: Map<string, (payload: unknown) => unknown>): PluginContext => {
  const memories = createIngestService({ sqlite: db, getSummarizer: () => null, onIngest: () => {} })
  return {
    id: 'memory-core',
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

function seedSession(id: number, userMessages: string[]): void {
  db.prepare(
    `INSERT INTO sessions (id, agent_type, external_id, project_id, content_hash, updated_at, device_id)
     VALUES (?, 'zcode', ?, 1, 'h', 1, 'local')`
  ).run(id, `ext-${id}`)
  userMessages.forEach((content, i) => {
    db.prepare(
      `INSERT INTO session_messages (session_id, seq, role, content, ts) VALUES (?, ?, 'user', ?, ?)`
    ).run(id, i, content, 1000 + i)
  })
}

describe('规则提炼:每会话多候选并存', () => {
  it('会话后来才归属项目时,已提炼的候选跟着改 scope/project(不再永久停在 global)', () => {
    db.prepare(
      `INSERT INTO sessions (id, agent_type, external_id, project_id, content_hash, updated_at, device_id)
       VALUES (8, 'zcode', 'ext-8', NULL, 'h', 1, 'local')`
    ).run()
    db.prepare(
      `INSERT INTO session_messages (session_id, seq, role, content, ts) VALUES (8, 0, 'user', '记住:以后都先写测试。', 1)`
    ).run()
    events.emit('ingest:result', [8])
    const before = db
      .prepare(`SELECT scope, project_id FROM memories WHERE source LIKE 'distill:zcode:8:%'`)
      .all() as Array<{ scope: string; project_id: number | null }>
    expect(before.length).toBeGreaterThan(0)
    expect(before.every((r) => r.scope === 'global' && r.project_id == null)).toBe(true)

    db.prepare(`UPDATE sessions SET project_id = 1 WHERE id = 8`).run()
    events.emit('ingest:result', [8])

    const after = db
      .prepare(`SELECT scope, project_id FROM memories WHERE source LIKE 'distill:zcode:8:%'`)
      .all() as Array<{ scope: string; project_id: number | null }>
    expect(after.every((r) => r.scope === 'project' && r.project_id === 1)).toBe(true)
  })

  it('一个会话产出 3 条候选 → 落库 3 行,source 各带序号', () => {
    seedSession(7, [
      '决定:统一用 SQLite 存本地数据。',
      '记住:以后都先跑 typecheck 再提交。',
      '别啰嗦了',
      '好',
      '嗯',
      '继续',
      '行'
    ])
    events.emit('ingest:result', [7])

    const rows = db
      .prepare(`SELECT source, kind, content, status FROM memories WHERE source LIKE 'distill:%' ORDER BY source`)
      .all() as Array<{ source: string; kind: string; content: string; status: string }>
    expect(rows.length).toBeGreaterThanOrEqual(2)
    expect(rows.length).toBeLessThanOrEqual(3)
    expect(new Set(rows.map((r) => r.source)).size).toBe(rows.length)
    expect(rows.every((r) => r.status === 'candidate')).toBe(true)
    for (const r of rows) expect(r.source).toMatch(/^distill:zcode:7:\d+$/)

    // 再触发一次不会重复产出(按 source 前缀判定已蒸馏)
    events.emit('ingest:result', [7])
    const again = db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE source LIKE 'distill:%'`).get() as {
      n: number
    }
    expect(again.n).toBe(rows.length)
  })

  it('upsertMemory 遇到同 source 多行时按新行插入,不再原地改写(防御性)', () => {
    const memories = createIngestService({ sqlite: db, getSummarizer: () => null, onIngest: () => {} })
    // 存量数据里同一 source 已有多行(同步合并等路径可以造出来)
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

    // 同内容不重复插入
    const dup = memories.upsertMemory({ kind: 'fact', content: 'second', source: 'custom:same' })
    expect(dup.changed).toBe(false)
    expect(
      (db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE source = 'custom:same'`).get() as { n: number }).n
    ).toBe(3)

    // 同一 source 只有一行时,内容变了仍然原地更新(原语义不变)
    const e = memories.upsertMemory({ kind: 'fact', content: 'old', source: 'custom:single' })
    const f = memories.upsertMemory({ kind: 'fact', content: 'new', source: 'custom:single' })
    expect(f.id).toBe(e.id)
    expect((db.prepare(`SELECT content FROM memories WHERE id = ?`).get(e.id) as { content: string }).content).toBe(
      'new'
    )
  })
})
