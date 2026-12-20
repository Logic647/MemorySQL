import Database from 'better-sqlite3'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CORE_MIGRATIONS } from '../src/plugins/core-schema/migrations'
import { createIngestService, type IngestService } from '../src/plugins/core-schema/ingest'
import type { RawSession } from '../src/shared/types'

let db: Database.Database
let ingest: IngestService
let tmp: string
let projA: string
let projB: string

function session(over: Partial<RawSession> & { externalId: string }): RawSession {
  return {
    agentType: 'zcode',
    title: 'title-orig',
    cwd: projA,
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'world' }
    ],
    ...over
  }
}

beforeEach(() => {
  db = new Database(':memory:')
  for (const m of CORE_MIGRATIONS) db.exec(m.up)
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ingest-sync-'))
  projA = path.join(tmp, 'demo')
  projB = path.join(tmp, 'money')
  fs.mkdirSync(projA, { recursive: true })
  fs.mkdirSync(projB, { recursive: true })
  ingest = createIngestService({ sqlite: db, getSummarizer: () => null, onIngest: () => {} })
})

afterEach(() => {
  db.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

const get = (externalId: string): Record<string, unknown> =>
  db.prepare('SELECT * FROM sessions WHERE external_id = ?').get(externalId) as Record<string, unknown>

const projectOf = (externalId: string): { id: number; path: string; name: string } =>
  db
    .prepare(
      `SELECT p.id, p.path, p.name FROM sessions s JOIN projects p ON p.id = s.project_id
       WHERE s.external_id = ?`
    )
    .get(externalId) as { id: number; path: string; name: string }

describe('ingest rename/cwd sync (content_hash gate)', () => {
  it('imports once, then skips when nothing changed', async () => {
    const first = await ingest.ingestSessions([session({ externalId: 's1' })])
    expect(first).toMatchObject({ imported: 1, updated: 0, skipped: 0 })
    const second = await ingest.ingestSessions([session({ externalId: 's1' })])
    expect(second).toMatchObject({ imported: 0, updated: 0, skipped: 1 })
  })

  it('syncs external title rename even when messages are unchanged', async () => {
    await ingest.ingestSessions([session({ externalId: 's1', title: 'old name' })])
    const res = await ingest.ingestSessions([session({ externalId: 's1', title: 'new name' })])
    expect(res).toMatchObject({ updated: 1, skipped: 0 })
    expect(get('s1').title).toBe('new name')
    // FTS follows the title (trigram needs >=3 chars)
    const hit = db
      .prepare('SELECT rowid FROM sessions_fts WHERE sessions_fts MATCH ?')
      .get('new name') as { rowid: number } | undefined
    expect(hit?.rowid).toBe(get('s1').id)
  })

  /**
   * 内容没变但会话又被打开过:哈希相同的分支以前只刷新 last_message_at,
   * ended_at 会一直停在第一次入库时的值。
   */
  it('内容未变但适配器报了更晚的结束时间 → 刷新 ended_at(单调,不回退)', async () => {
    await ingest.ingestSessions([session({ externalId: 's1', startedAt: 100, endedAt: 200 })])
    expect(get('s1').ended_at).toBe(200)

    const res = await ingest.ingestSessions([session({ externalId: 's1', startedAt: 100, endedAt: 900 })])
    expect(res).toMatchObject({ updated: 1, skipped: 0 })
    expect(get('s1').ended_at).toBe(900)

    // 更早的结束时间不会把本地拉回去;没有别的变化 → 跳过
    const again = await ingest.ingestSessions([session({ externalId: 's1', startedAt: 100, endedAt: 300 })])
    expect(again).toMatchObject({ updated: 0, skipped: 1 })
    expect(get('s1').ended_at).toBe(900)
  })

  it('does not clobber a user-locked local title', async () => {
    const r = await ingest.ingestSessions([session({ externalId: 's1', title: 'external' })])
    const id = r.sessionIds[0]
    db.prepare('UPDATE sessions SET title = ?, title_locked = 1 WHERE id = ?').run('我的改名', id)
    await ingest.ingestSessions([session({ externalId: 's1', title: 'external renamed' })])
    expect(get('s1').title).toBe('我的改名')
  })

  it('adopts a renamed project folder instead of forking a duplicate group', async () => {
    await ingest.ingestSessions([session({ externalId: 's1', cwd: projA })])
    const oldProject = projectOf('s1')
    expect(oldProject.name).toBe('demo')

    // folder renamed on disk: old path gone, agent reports the new path
    fs.rmSync(projA, { recursive: true, force: true })
    const res = await ingest.ingestSessions([session({ externalId: 's1', cwd: projB })])
    expect(res).toMatchObject({ updated: 1 })

    const p = projectOf('s1')
    expect(p.path).toBe(projB)
    expect(p.name).toBe('money')
    // same row reused — no orphan "demo" project left behind
    expect(p.id).toBe(oldProject.id)
    const count = db.prepare('SELECT COUNT(*) AS n FROM projects WHERE deleted = 0').get() as { n: number }
    expect(count.n).toBe(1)
  })

  it('re-homes sibling sessions still on the old path when the folder is renamed', async () => {
    // two sessions under demo; only the second gets a fresh cwd from the agent
    await ingest.ingestSessions([
      session({ externalId: 'keep', cwd: projA }),
      session({ externalId: 'mover', cwd: projA })
    ])
    fs.rmSync(projA, { recursive: true, force: true })
    await ingest.ingestSessions([session({ externalId: 'mover', cwd: projB })])

    const keep = get('keep')
    expect(keep.cwd).toBe(projB)
    expect(keep.project_id).toBe(projectOf('mover').id)
    // subsequent scans with a stale agent cwd (old path gone) keep the re-homed path
    const again = await ingest.ingestSessions([session({ externalId: 'keep', cwd: projA })])
    expect(again.skipped + again.updated).toBe(1)
    expect(get('keep').cwd).toBe(projB)
  })

  it('keeps a live same-name project when a different folder shares the basename', async () => {
    const otherParent = path.join(tmp, 'elsewhere')
    fs.mkdirSync(otherParent, { recursive: true })
    const otherDemo = path.join(otherParent, 'demo')
    fs.mkdirSync(otherDemo, { recursive: true })
    await ingest.ingestSessions([session({ externalId: 's1', cwd: otherDemo })])

    // projA is a distinct live folder also named demo
    await ingest.ingestSessions([session({ externalId: 's2', cwd: projA })])
    const p1 = projectOf('s1')
    const p2 = projectOf('s2')
    expect(p1.id).not.toBe(p2.id)
    expect(p1.path).toBe(otherDemo)
    expect(p2.path).toBe(projA)
  })
})

describe('summary cache (content_hash gate)', () => {
  function countingIngest(): { svc: IngestService; calls: () => number } {
    let calls = 0
    const svc = createIngestService({
      sqlite: db,
      getSummarizer: () => ({
        id: 'fake',
        available: () => true,
        summarize: async () => {
          calls += 1
          return { title: `auto-${calls}`, summary: `sum-${calls}` }
        }
      }),
      onIngest: () => {}
    })
    return { svc, calls: () => calls }
  }

  it('summarizes a new session once, then reuses the stored title without calling the LLM', async () => {
    const { svc, calls } = countingIngest()
    const untitled = (messages?: RawSession['messages']): RawSession =>
      session({ externalId: 'cached-1', title: undefined, ...(messages ? { messages } : {}) })

    const first = await svc.ingestSessions([untitled()])
    expect(first).toMatchObject({ imported: 1 })
    expect(calls()).toBe(1)
    expect(get('cached-1').title).toBe('auto-1')

    // 内容没变:不再调 LLM,标题保持上次的结果(LLM 每次给的标题可能不同,
    // 过去就是这点让每次扫描都把 90+ 条会话重新 update 一遍)
    const second = await svc.ingestSessions([untitled()])
    expect(second).toMatchObject({ imported: 0, updated: 0, skipped: 1 })
    expect(calls()).toBe(1)
    expect(get('cached-1').title).toBe('auto-1')

    // 内容变了:允许重新总结
    const grown = [
      { role: 'user' as const, content: 'hello' },
      { role: 'assistant' as const, content: 'world' },
      { role: 'user' as const, content: 'more' }
    ]
    const third = await svc.ingestSessions([untitled(grown)])
    expect(third).toMatchObject({ updated: 1 })
    expect(calls()).toBe(2)
    expect(get('cached-1').title).toBe('auto-2')

    // 再扫一次同样的内容:仍然只用了 2 次
    await svc.ingestSessions([untitled(grown)])
    expect(calls()).toBe(2)
  })
})

describe('fallbackTitle (无 LLM 时的兜底标题)', () => {
  // 走 fallbackTitle = 不带 summarizer 的基础 ingest(getSummarizer: () => null)
  it('跳过 harness 注入的首条 user,拿真实输入当标题;全噪声回落 externalId', async () => {
    const env = '# Environment\nYou have been invoked in the following environment: \n - Primary working directory: C:\\'
    const imported = await ingest.ingestSessions([
      session({
        externalId: 'noise-first',
        title: undefined,
        messages: [
          { role: 'user', content: env },
          { role: 'assistant', content: '好的' },
          { role: 'user', content: '帮我把语义检索默认关掉' }
        ]
      }),
      session({
        externalId: 'noise-only',
        title: undefined,
        messages: [
          { role: 'user', content: env },
          { role: 'assistant', content: 'ok' }
        ]
      })
    ])
    expect(imported.imported).toBe(2)
    expect(get('noise-first').title).toBe('帮我把语义检索默认关掉')
    // 全噪声 → 与旧行为一致回落 externalId,绝不把系统上下文写成标题
    expect(get('noise-only').title).toBe('noise-only')
  })
})

/**
 * 铁律 3「LLM 不可用时自动降级回规则」的完整含义:
 * 过去只覆盖「没配置」(available()=false),「配置了但调用失败」会直接落到
 * 最粗糙的 fallbackTitle,summary 为空串,而 content_hash 不变后也不再补总结 ——
 * 一次网络故障就永久丢掉这批会话的摘要。
 */
describe('LLM 摘要调用失败 → 继续尝试下一个可用 provider', () => {
  it('首个 provider 抛错时用规则摘要器,而不是空摘要 + 首行标题', async () => {
    const svc = createIngestService({
      sqlite: db,
      getSummarizer: () => ({
        id: 'llm',
        available: () => true,
        summarize: async () => {
          throw new Error('connect ECONNREFUSED')
        }
      }),
      getFallbackSummarizers: () => [
        {
          id: 'llm',
          available: () => true,
          summarize: async () => {
            throw new Error('dup')
          }
        },
        {
          id: 'rules',
          available: () => true,
          summarize: () => ({ title: '规则标题', summary: '目标: 演示\n结果: 完成' })
        }
      ],
      onIngest: () => {}
    })

    await svc.ingestSessions([session({ externalId: 'fb-1', title: undefined })])
    const row = get('fb-1')
    expect(row.title).toBe('规则标题')
    expect(row.summary).toBe('目标: 演示\n结果: 完成')
  })

  it('所有 provider 都失败才回落 fallbackTitle(行为不变)', async () => {
    const svc = createIngestService({
      sqlite: db,
      getSummarizer: () => ({
        id: 'llm',
        available: () => true,
        summarize: () => null
      }),
      getFallbackSummarizers: () => [{ id: 'rules', available: () => true, summarize: () => null }],
      onIngest: () => {}
    })

    await svc.ingestSessions([
      session({ externalId: 'fb-2', title: undefined, messages: [{ role: 'user', content: '首行就是标题' }] })
    ])
    const row = get('fb-2')
    expect(row.title).toBe('首行就是标题')
    expect(row.summary).toBe('')
  })
})

describe('device_id:不再恒为 local', () => {
  it('入库的会话与消息都带真实设备 id(同步时能区分来源)', async () => {
    const svc = createIngestService({
      sqlite: db,
      getSummarizer: () => null,
      getDeviceId: () => 'dev-test123',
      onIngest: () => {}
    })
    await svc.ingestSessions([session({ externalId: 'dev-1' })])
    const s = get('dev-1') as { id: number; device_id: string }
    expect(s.device_id).toBe('dev-test123')
    const msgs = db
      .prepare(`SELECT device_id, updated_at FROM session_messages WHERE session_id = ?`)
      .all(s.id) as Array<{ device_id: string; updated_at: number }>
    expect(msgs.length).toBeGreaterThan(0)
    expect(msgs.every((m) => m.device_id === 'dev-test123')).toBe(true)
    expect(msgs.every((m) => m.updated_at > 0)).toBe(true)
  })
})
