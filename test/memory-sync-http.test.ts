import Database from 'better-sqlite3'
import net from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginContext } from '../src/main/core/plugin-host'
import { CORE_MIGRATIONS } from '../src/plugins/core-schema/migrations'

vi.mock('electron', () => ({ app: { getVersion: () => '0.0.0-test' } }))

import plugin from '../src/plugins/mcp-server/index'

let db: Database.Database | null = null
let settingsMap = new Map<string, unknown>()
let handlers = new Map<string, (payload: unknown) => unknown>()
let logs: string[] = []
let emitted: string[] = []

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port
      srv.close(() => resolve(port))
    })
  })

function initPlugin(port: number, sqlite: Database.Database): void {
  settingsMap = new Map<string, unknown>([
    ['enabled', true],
    ['port', port],
    ['retryMs', 40]
  ])
  handlers = new Map()
  logs = []
  emitted = []
  const push =
    (level: string) =>
    (...args: unknown[]) =>
      logs.push(`${level} ${args.map(String).join(' ')}`)
  const ctx = {
    id: 'mcp-server',
    log: { info: push('INFO'), warn: push('WARN'), error: push('ERR') },
    settings: {
      get: <T,>(k: string, d: T): T => (settingsMap.has(k) ? (settingsMap.get(k) as T) : d),
      set: (k: string, v: unknown) => settingsMap.set(k, v)
    },
    ipc: {
      handle: (name: string, h: (payload: unknown) => unknown) => handlers.set(name, h),
      call: async () => {
        throw new Error('unused')
      }
    },
    events: {
      on: () => () => {},
      emit: (name: string) => emitted.push(name)
    },
    mcp: {
      registerTool: () => {},
      list: () => []
    },
    db: { migrate: () => {}, sqlite },
    env: {},
    watcher: {},
    summarizer: {},
    services: {}
  } as unknown as PluginContext
  plugin.init(ctx)
}

const waitHealth = async (port: number): Promise<Response> => {
  const deadline = Date.now() + 3000
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`)
      if (res.ok) return res
    } catch {
      /* not listening yet */
    }
    if (Date.now() > deadline) throw new Error('server did not start')
    await new Promise((r) => setTimeout(r, 20))
  }
}

afterEach(async () => {
  await plugin.stop?.()
  db?.close()
  db = null
})

describe('mcp-server /memory-sync 端点', () => {
  it('健康检查声明能力；POST 交换记忆/交接卡并广播 memories:changed；错误请求 400/405', async () => {
    db = new Database(':memory:')
    for (const m of CORE_MIGRATIONS) db.exec(m.up)
    const port = await freePort()
    initPlugin(port, db)
    await plugin.start?.()
    const health = await (await waitHealth(port)).json()
    expect(health).toMatchObject({ ok: true, server: 'memorysql-mcp', memorySync: 1 })

    const base = `http://127.0.0.1:${port}`
    const res = await fetch(`${base}/memory-sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 1,
        device: 'magpie-test',
        since: 0,
        memories: [
          {
            uid: 'http-uid-1',
            kind: 'decision',
            content: '记忆同步走本地 MCP 端点',
            source: 'agent:mcp',
            status: 'active',
            locked: 0,
            scope: 'global',
            tier: 'core',
            topicKey: 'sync',
            agentType: 'zcode',
            tags: null,
            confidence: 1,
            deleted: 0,
            createdAt: 1000,
            updatedAt: 2000,
            deviceId: 'magpie-test',
            projectPath: null,
            projectName: null
          }
        ],
        handoffs: [
          {
            uid: 'http-handoff-1',
            projectHint: 'Alpha',
            done: '接通双向同步端点',
            nextSteps: '插件侧轮询',
            blockers: null,
            touchedFiles: null,
            agentType: 'zcode',
            source: 'agent:mcp:log_progress',
            deleted: 0,
            createdAt: 1000,
            updatedAt: 2000,
            deviceId: 'magpie-test',
            projectPath: null,
            projectName: null
          }
        ]
      })
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      ok: boolean
      applied: { memories: number; handoffs: number }
      memories: Array<{ uid: string }>
      handoffs: Array<{ uid: string }>
    }
    expect(body.ok).toBe(true)
    expect(body.applied).toEqual({ memories: 1, handoffs: 1 })
    expect(body.memories.map((m) => m.uid)).toEqual(['http-uid-1'])
    expect(body.handoffs.map((h) => h.uid)).toEqual(['http-handoff-1'])
    expect(emitted).toContain('memories:changed')
    expect(emitted).toContain('sessions:changed')

    const row = db
      .prepare('SELECT memory_uid, content, status, tier, topic_key FROM memories')
      .get() as Record<string, unknown>
    expect(row).toMatchObject({
      memory_uid: 'http-uid-1',
      content: '记忆同步走本地 MCP 端点',
      status: 'active',
      tier: 'core',
      topic_key: 'sync'
    })
    // 应用 FTS 触发器可用
    const fts = db
      .prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'MCP'")
      .all() as Array<{ rowid: number }>
    expect(fts.length).toBe(1)

    // GET 405
    const getRes = await fetch(`${base}/memory-sync`)
    expect(getRes.status).toBe(405)
    // 坏 JSON 400
    const bad = await fetch(`${base}/memory-sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{'
    })
    expect(bad.status).toBe(400)
    expect(((await bad.json()) as { ok: boolean }).ok).toBe(false)
    // 不支持的协议版本 400
    const badVer = await fetch(`${base}/memory-sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ version: 99 })
    })
    expect(badVer.status).toBe(400)
    expect(logs.filter((l) => l.startsWith('ERR')).length).toBe(0)
  })
})
