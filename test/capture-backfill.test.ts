import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SettingsStore } from '../src/main/core/settings'
import { createCapturePlugin, type CaptureSpec } from '../src/plugins/_lib/capture-factory'
import type { PluginContext } from '../src/main/core/plugin-host'
import type { RawSession } from '../src/shared/types'

/**
 * 解析器升版后的一次性全量回填(v0.7.11 起因 opencode ≥2.4 适配而加)。
 *
 * 事故:解析器修好了,但增量扫描只重读 `time_updated` 前进的会话 —— 已经升级到
 * 2.4 的用户那些「只读到用户消息」的会话内容没再变,靠增量永远等不到重读,升级
 * 应用也补不回来。所以 `parserVersion` 升号后必须忽略水位做一次全量。
 */

let tmp: string

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'msql-backfill-'))
})
afterEach(() => {
  fs.rmSync(tmp, { force: true, recursive: true })
})

const sess = (id: string): RawSession => ({
  agentType: 'opencode',
  externalId: id,
  title: id,
  messages: [{ role: 'user', content: `hello ${id}` }]
})

function harness(spec: Partial<CaptureSpec> = {}): {
  ctx: PluginContext
  settings: SettingsStore
  scan: () => Promise<unknown>
  calls: { full: number; since: number; ingested: number }
  failIngest: () => void
} {
  const settings = new SettingsStore({ settingsPath: path.join(tmp, 'settings.json') } as never)
  const calls = { full: 0, since: 0, ingested: 0 }
  const ipc = new Map<string, (payload: unknown) => unknown>()
  let fail = false
  const ingest = {
    ingestSessions: async (rows: RawSession[]) => {
      if (fail) throw new Error('ingest boom')
      calls.ingested += rows.length
      return { scanned: rows.length, imported: rows.length, updated: 0, skipped: 0 }
    }
  }
  const ctx = {
    settings,
    ipc: { handle: (name: string, fn: (payload: unknown) => unknown) => ipc.set(name, fn) },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    services: { use: (name: string) => (name === 'ingest' ? ingest : null) }
  } as unknown as PluginContext
  const plugin = createCapturePlugin({
    id: 'capture-fake',
    name: 'fake',
    agentType: 'opencode',
    defaultRoot: tmp,
    sourceExists: () => true,
    collect: () => {
      calls.full += 1
      return [sess('a'), sess('b')]
    },
    collectSince: (_root, sinceMs) => {
      calls.since += 1
      expect(sinceMs).toBeGreaterThan(0)
      return { sessions: [sess('c')], watermark: sinceMs + 1000 }
    },
    parserVersion: 1,
    ...spec
  })
  plugin.init(ctx)
  return {
    ctx,
    settings,
    scan: () => ipc.get('scanNow')!({}) as Promise<unknown>,
    calls,
    failIngest: () => {
      fail = true
    }
  }
}

describe('parserVersion:解析器升版后全量回填一次', () => {
  it('首轮全量;装上水位与版本号后走增量', async () => {
    const h = harness()
    await h.scan()
    expect(h.calls).toMatchObject({ full: 1, since: 0, ingested: 2 })
    // 全量读完即进入增量模式,并记下解析器版本
    expect(h.settings.get('fullScanDone', false)).toBe(true)
    expect(h.settings.get('parserVersion', 0)).toBe(1)
    // 首轮全量把 endedAt 写进水位;这里补一个水位模拟真实库
    h.settings.set('scanWatermark', 1_700_000_000_000)

    await h.scan()
    expect(h.calls).toMatchObject({ full: 1, since: 1 })
  })

  it('解析器升版(已入库的残缺会话不会再变)→ 忽略水位全量重读,成功后落盘新版本', async () => {
    const h = harness()
    h.settings.set('fullScanDone', true)
    h.settings.set('scanWatermark', 1_700_000_000_000)
    h.settings.set('parserVersion', 0) // 旧版应用留下的状态:已全量过、水位在、版本低

    await h.scan()
    expect(h.calls).toMatchObject({ full: 1, since: 0 })
    expect(h.settings.get('parserVersion', 0)).toBe(1)

    // 回填完就回到增量,不会每次扫描都全量
    await h.scan()
    expect(h.calls).toMatchObject({ full: 1, since: 1 })
  })

  it('全量读到 0 条(库被锁/布局不认识)不消耗回填窗口,下次仍全量重试', async () => {
    let fullCalls = 0
    const h = harness({
      collect: () => {
        fullCalls++
        return []
      }
    })
    h.settings.set('fullScanDone', true)
    h.settings.set('scanWatermark', 1_700_000_000_000)
    h.settings.set('parserVersion', 0)

    await h.scan()
    expect(fullCalls).toBe(1)
    // 源暂时读不出内容 ≠ 回填成功:版本号必须留在旧值
    expect(h.settings.get('parserVersion', 0)).toBe(0)

    await h.scan()
    expect(fullCalls).toBe(2)
  })

  it('回填失败不落版本号(下次还会重试全量)', async () => {
    const h = harness()
    h.settings.set('fullScanDone', true)
    h.settings.set('scanWatermark', 1_700_000_000_000)
    h.settings.set('parserVersion', 0)
    h.failIngest()

    await h.scan()
    expect(h.calls.full).toBe(1)
    expect(h.settings.get('parserVersion', 0)).toBe(0)

    await h.scan()
    expect(h.calls.full).toBe(2) // 仍全量
  })

  it('没声明 parserVersion 的适配器行为不变(已全量过就走增量)', async () => {
    const h = harness({ parserVersion: undefined })
    h.settings.set('fullScanDone', true)
    h.settings.set('scanWatermark', 1_700_000_000_000)
    await h.scan()
    expect(h.calls).toMatchObject({ full: 0, since: 1 })
  })

  it('版本号相等不比大小:同版本不会反复全量(0.9 → 1 的浮点比较也不出错)', async () => {
    const h = harness({ parserVersion: 1 })
    h.settings.set('fullScanDone', true)
    h.settings.set('scanWatermark', 1_700_000_000_000)
    h.settings.set('parserVersion', 2.5) // 比代码里的高:应用降级过,不再回填
    await h.scan()
    expect(h.calls).toMatchObject({ full: 0, since: 1 })
  })
})
