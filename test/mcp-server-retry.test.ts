import net from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginContext } from '../src/main/core/plugin-host'

vi.mock('electron', () => ({ app: { getVersion: () => '0.0.0-test' } }))

import plugin from '../src/plugins/mcp-server/index'

/**
 * 回归(对应 magpie 社区插件 #2833 的同类问题):MCP 服务连续 11 个端口
 * (配置端口 + 顺延 10 个)全被占时,以前直接 running=false 永久放弃 ——
 * 之后端口空出来也不会再监听。现在先让本次 start 结束(宿主 startAll 不能被
 * 吊住),再在后台按 retryMs 重试,直到绑定成功或 stop/restart。
 */

let handlers = new Map<string, (payload: unknown) => unknown>()
let settingsMap = new Map<string, unknown>()
let logs: string[] = []
let blockers: net.Server[] = []

const listenOn = (port: number): Promise<net.Server> =>
  new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(port, '127.0.0.1', () => resolve(s))
  })

const closeSrv = (s: net.Server): Promise<void> =>
  new Promise((resolve) => {
    try {
      s.close(() => resolve())
    } catch {
      resolve()
    }
  })

async function occupy11(): Promise<{ base: number; servers: net.Server[] }> {
  for (let base = 40100; base < 44000; base += 19) {
    const servers: net.Server[] = []
    let ok = true
    for (let i = 0; i < 11; i++) {
      try {
        servers.push(await listenOn(base + i))
      } catch {
        ok = false
        break
      }
    }
    if (ok) return { base, servers }
    for (const s of servers) await closeSrv(s)
  }
  throw new Error('no free 11 consecutive ports for test')
}

function initPlugin(port: number, retryMs = 40): void {
  handlers = new Map()
  settingsMap = new Map<string, unknown>([
    ['enabled', true],
    ['port', port],
    ['retryMs', retryMs]
  ])
  logs = []
  const push = (level: string) => (...args: unknown[]) => logs.push(`${level} ${args.map(String).join(' ')}`)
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
    events: { on: () => () => {}, emit: () => {} },
    mcp: {
      registerTool: () => {},
      list: () => [{ name: 't', description: '', inputSchema: {}, handler: () => '' }]
    },
    db: {},
    env: {},
    watcher: {},
    summarizer: {},
    services: {}
  } as unknown as PluginContext
  plugin.init(ctx)
}

const status = async (): Promise<{ running: boolean; port: number; portNote: string | null }> =>
  (await handlers.get('status')!(undefined)) as { running: boolean; port: number; portNote: string | null }

afterEach(async () => {
  await plugin.stop?.()
  for (const s of blockers.splice(0)) await closeSrv(s)
})

describe('mcp-server 端口被占后的后台重试', () => {
  it('连续 11 个端口全被占:start 立即结束(不吊住宿主),端口释放后后台重试接管', async () => {
    const { base, servers } = await occupy11()
    blockers = servers
    initPlugin(base, 40)

    const t0 = Date.now()
    await plugin.start?.()
    expect(Date.now() - t0).toBeLessThan(2000)
    expect((await status()).running).toBe(false)
    // 进入后台重试只告警一次、没有 error
    expect(logs.filter((l) => l.includes('转后台')).length).toBe(1)
    expect(logs.filter((l) => l.startsWith('ERR')).length).toBe(0)

    // 释放全部端口 → 下一轮后台重试应绑回配置端口
    for (const s of servers.splice(0)) await closeSrv(s)
    let ok = false
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${base}/health`)
        if (res.ok) {
          const j = (await res.json()) as { ok: boolean; port: number; tools: number }
          expect(j).toMatchObject({ ok: true, port: base, tools: 1 })
          ok = true
          break
        }
      } catch {
        /* not yet listening */
      }
      await new Promise((r) => setTimeout(r, 30))
    }
    expect(ok).toBe(true)
    expect(await status()).toMatchObject({ running: true, port: base, portNote: null })
  })

  it('后台等待期间 stop:取消重试,端口释放后也不会复活', async () => {
    const { base, servers } = await occupy11()
    blockers = servers
    initPlugin(base, 50)
    await plugin.start?.()
    expect((await status()).running).toBe(false)

    await plugin.stop?.() // 取消挂起的后台重试
    for (const s of servers.splice(0)) await closeSrv(s)
    await new Promise((r) => setTimeout(r, 300)) // 超过两轮 retryMs

    // 端口应保持空闲:我们还能自己绑上它(服务没有在后台复活)
    const probe = await listenOn(base)
    await closeSrv(probe)
    expect(logs.filter((l) => l.includes('MCP server on')).length).toBe(0)
  })
})
