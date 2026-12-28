import Database from 'better-sqlite3'
import { beforeEach, describe, expect, it } from 'vitest'
import { CORE_MIGRATIONS } from '../src/plugins/core-schema/migrations'
import { mergeBundle, type SyncBundle } from '../src/plugins/sync-folder/sync-merge'

/**
 * 记忆分层(2026-11-12)与 sync-folder 的交叉验证:
 * bundle 必须携带 scope/项目/锁定/状态,否则项目记忆在另一台机器上
 * 会落成 global、retired 会复活、locked 会被 curator 覆盖。
 */
let db: Database.Database

const bundle = (memories: SyncBundle['memories'], projects: SyncBundle['projects'] = []): SyncBundle => ({
  device: 'dev-A',
  exportedAt: Date.now(),
  since: 0,
  sessions: [],
  messages: [],
  memories,
  projects
})

const localMemory = (content: string): Record<string, unknown> | undefined =>
  db
    .prepare(
      `SELECT kind, content, source, status, locked, scope, project_id, agent_type FROM memories WHERE content = ?`
    )
    .get(content) as Record<string, unknown> | undefined

beforeEach(() => {
  db = new Database(':memory:')
  for (const m of CORE_MIGRATIONS) db.exec(m.up)
})

describe('sync-folder memory scope merge', () => {
  it('项目记忆按 path 落到本地项目,locked/status/agent 随包携带', () => {
    const projectId = Number(
      db
        .prepare(`INSERT INTO projects (path, name, updated_at, device_id) VALUES (?, ?, ?, 'local')`)
        .run('H:\\work\\alpha', 'alpha', Date.now()).lastInsertRowid
    )
    const r = mergeBundle(db, bundle(
      [
        {
          kind: 'fact',
          content: 'alpha 项目使用 SQLite',
          source: 'llm-curator:project:1',
          updated_at: 1000,
          device_id: 'dev-A',
          scope: 'project',
          status: 'active',
          locked: 1,
          agent_type: null,
          project_path: 'H:\\work\\alpha',
          project_name: 'alpha'
        },
        {
          kind: 'fact',
          content: '旧版事实已被取代',
          source: 'project-digest:1',
          updated_at: 900,
          device_id: 'dev-A',
          scope: 'project',
          status: 'retired',
          locked: 0,
          agent_type: null,
          project_path: 'H:\\work\\alpha',
          project_name: 'alpha'
        }
      ],
      [{ path: 'H:\\work\\alpha', name: 'alpha', tech_stack: null, updated_at: 1000 }]
    ))
    expect(r.memoriesAdded).toBe(2)
    expect(r.projectsAdded).toBe(0)

    const kept = localMemory('alpha 项目使用 SQLite')
    expect(kept).toMatchObject({ scope: 'project', project_id: projectId, locked: 1, status: 'active' })
    const retired = localMemory('旧版事实已被取代')
    expect(retired?.status).toBe('retired')
    // retired 不得在对端复活后参与注入/检索
    const fts = db
      .prepare(`SELECT COUNT(*) AS n FROM memories WHERE status = 'active' AND content = '旧版事实已被取代'`)
      .get() as { n: number }
    expect(fts.n).toBe(0)
  })

  it('bundle.projects 段没带的项目按 path 兜底创建', () => {
    const r = mergeBundle(db, bundle([
      {
        kind: 'preference',
        content: 'beta 项目偏好中文注释',
        source: 'llm-curator:project:9',
        updated_at: 1000,
        device_id: 'dev-A',
        scope: 'project',
        status: 'active',
        locked: 0,
        agent_type: null,
        project_path: 'H:\\work\\beta',
        project_name: 'beta'
      }
    ]))
    expect(r.memoriesAdded).toBe(1)
    expect(r.projectsAdded).toBe(1)
    const proj = db
      .prepare(`SELECT id, name FROM projects WHERE path = ?`)
      .get('H:\\work\\beta') as { id: number; name: string }
    expect(proj.name).toBe('beta')
    expect(localMemory('beta 项目偏好中文注释')).toMatchObject({ scope: 'project', project_id: proj.id })
  })

  it('旧版 bundle(无 scope 字段)仍按 global/active 合并,不丢数据', () => {
    const r = mergeBundle(db, bundle([
      {
        kind: 'persona',
        content: '旧版全局画像',
        source: 'manual',
        updated_at: 1000,
        device_id: 'dev-A'
      }
    ]))
    expect(r.memoriesAdded).toBe(1)
    expect(r.projectsAdded).toBe(0)
    expect(localMemory('旧版全局画像')).toMatchObject({ scope: 'global', status: 'active', locked: 0 })
  })

  it('内容相同的记忆不重复写入(content union 不变)', () => {
    db.prepare(
      `INSERT INTO projects (id, path, name, updated_at, device_id) VALUES (1, 'H:\\work\\gamma', 'gamma', 500, 'local')`
    ).run()
    db.prepare(
      `INSERT INTO memories (kind, content, source, status, updated_at, device_id, scope, project_id)
       VALUES ('fact', '同一句话', 'manual', 'active', 500, 'local', 'project', 1)`
    ).run()
    const r = mergeBundle(db, bundle([
      {
        kind: 'fact',
        content: '同一句话',
        source: 'llm-curator:project:1',
        updated_at: 1000,
        device_id: 'dev-A',
        scope: 'project',
        status: 'active',
        locked: 0,
        agent_type: null,
        project_path: 'H:\\work\\gamma',
        project_name: 'gamma'
      }
    ]))
    expect(r.memoriesAdded).toBe(0)
    expect(
      (db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE content = '同一句话'`).get() as { n: number }).n
    ).toBe(1)
  })
})

/**
 * 2026-11-23 测试报告 P3-12:跨设备同步只合并内容,标题变更被静默丢弃。
 * 现在内容哈希相同时按 updated_at 做 LWW 合并标题/摘要,并尊重本地 title_locked。
 */
describe('sync-folder 会话标题 LWW', () => {
  const sess = (over: Partial<import('../src/plugins/sync-folder/sync-merge').BundleSession>) => ({
    agent_type: 'zcode',
    external_id: 'ext-1',
    cwd: null,
    started_at: 1,
    ended_at: 2,
    title: '远端新标题',
    summary: null,
    content_hash: 'h1',
    message_count: 2,
    tool_call_count: 0,
    updated_at: 2000,
    ...over
  })
  const localSession = (title: string, locked: number, updatedAt: number): void => {
    db.prepare(
      `INSERT INTO sessions (agent_type, external_id, title, title_locked, content_hash,
         message_count, tool_call_count, updated_at, started_at, ended_at)
       VALUES ('zcode', 'ext-1', ?, ?, 'h1', 2, 0, ?, 1, 2)`
    ).run(title, locked, updatedAt)
  }
  const bundleWith = (s: ReturnType<typeof sess>): SyncBundle => ({
    device: 'dev-B',
    exportedAt: 3000,
    since: 0,
    sessions: [s],
    messages: [],
    memories: [],
    projects: []
  })

  it('内容相同但标题更新 → 采用远端标题(LWW),并同步 FTS', () => {
    localSession('本机旧标题', 0, 1000)
    const res = mergeBundle(db, bundleWith(sess({})))
    expect(res.sessionsUpdated).toBe(1)
    const row = db.prepare(`SELECT title FROM sessions WHERE external_id = 'ext-1'`).get() as {
      title: string
    }
    expect(row.title).toBe('远端新标题')
    const fts = db.prepare(`SELECT title FROM sessions_fts`).get() as { title: string }
    expect(fts.title).toBe('远端新标题')
  })

  it('本地 title_locked → 用户改过的名字不被覆盖', () => {
    localSession('用户手改', 1, 1000)
    // sessionsUpdated 可能因活动时间补齐而 +1(本机这行没有 last_message_at,包里有);
    // 这条用例只关心**标题**不被覆盖
    mergeBundle(db, bundleWith(sess({})))
    const row = db.prepare(`SELECT title FROM sessions WHERE external_id = 'ext-1'`).get() as {
      title: string
    }
    expect(row.title).toBe('用户手改')
  })

  it('远端更旧 → 不改动', () => {
    localSession('本机较新', 0, 5000)
    const res = mergeBundle(db, bundleWith(sess({ updated_at: 2000 })))
    expect(res.sessionsUpdated).toBe(0)
    const row = db.prepare(`SELECT title FROM sessions WHERE external_id = 'ext-1'`).get() as {
      title: string
    }
    expect(row.title).toBe('本机较新')
  })

  /**
   * 内容哈希相同 ≠ 活动时间没变:另一台机器上又打开了这场会话(ended_at 前进)是常态。
   * 这条分支以前只合并标题/摘要,本地的活动时间会一直停在旧值,直到内容真的变了为止。
   */
  it('内容相同但远端活动时间更新 → 刷新 last_message_at / ended_at(单调,不回退)', () => {
    localSession('本机标题', 0, 1000)
    const res = mergeBundle(db, bundleWith(sess({ title: '本机标题', ended_at: 5000 })))
    expect(res.sessionsUpdated).toBe(1)
    const row = db
      .prepare(`SELECT title, ended_at, last_message_at FROM sessions WHERE external_id = 'ext-1'`)
      .get() as { title: string; ended_at: number; last_message_at: number }
    expect(row.title).toBe('本机标题')
    expect(row.ended_at).toBe(5000)
    // 包里没带消息 → last_message_at 回落到包里的 ended_at
    expect(row.last_message_at).toBe(5000)

    // 远端报了更早的时间:不把本地拉回去,也不算一次更新
    const again = mergeBundle(
      db,
      bundleWith(sess({ title: '本机标题', ended_at: 3, updated_at: 9000 }))
    )
    expect(again.sessionsUpdated).toBe(0)
    const after = db
      .prepare(`SELECT ended_at, last_message_at FROM sessions WHERE external_id = 'ext-1'`)
      .get() as { ended_at: number; last_message_at: number }
    expect(after.ended_at).toBe(5000)
    expect(after.last_message_at).toBe(5000)
  })
})
