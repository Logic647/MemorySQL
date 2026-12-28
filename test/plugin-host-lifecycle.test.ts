import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PluginHost, type MemorySQLPlugin } from '../src/main/core/plugin-host'
import { SettingsStore } from '../src/main/core/settings'

/**
 * 宿主生命周期隔离:
 *  - 插件依赖成环 → 只跳过涉事插件,不能 app.exit(1)(一个外部插件写错
 *    manifest.requires 就打不开应用,与 init/start 的逐插件隔离也不一致);
 *  - stopAll → 单个插件 stop 抛错不能带走其余插件与 watcher 清理(无头路径
 *    stopAll 一抛,app.exit(0) 永远执行不到,import:scan 会挂住)。
 */

const tmps: string[] = []
function makeSettings(): SettingsStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msql-host-lifecycle-'))
  tmps.push(dir)
  return new SettingsStore({ settingsPath: path.join(dir, 'settings.json') } as never)
}
afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { force: true, recursive: true })
})

function makeHost(plugins: MemorySQLPlugin[]): PluginHost {
  const host = new PluginHost({} as never, {} as never, makeSettings(), {} as never)
  for (const p of plugins) host.add(p)
  return host
}

const plugin = (id: string, extra: Partial<MemorySQLPlugin> = {}): MemorySQLPlugin => ({
  manifest: { id, name: id, version: '0.0.0' },
  init: () => {},
  ...extra
})

describe('依赖成环:降级为跳过插件', () => {
  it('自环不会抛错,其余插件照常 init,并记一条 load error', async () => {
    const inited: string[] = []
    const host = makeHost([
      plugin('looper', {
        manifest: { id: 'looper', name: 'looper', version: '0.0.0', requires: ['looper'] },
        init: () => {
          inited.push('looper')
        }
      }),
      plugin('ok', {
        init: () => {
          inited.push('ok')
        }
      })
    ])

    await expect(host.initAll()).resolves.toBeUndefined()
    expect(inited).toEqual(['ok'])
    expect(host.skippedPlugins().join()).toMatch(/looper/)
    expect(host.loadErrors().join()).toMatch(/成环/)
  })

  it('两节点互指(A↔B)同样只跳过 A/B,不牵连无关插件', async () => {
    const inited: string[] = []
    const host = makeHost([
      plugin('a', {
        manifest: { id: 'a', name: 'a', version: '0.0.0', requires: ['b'] },
        init: () => {
          inited.push('a')
        }
      }),
      plugin('b', {
        manifest: { id: 'b', name: 'b', version: '0.0.0', requires: ['a'] },
        init: () => {
          inited.push('b')
        }
      }),
      plugin('c', {
        init: () => {
          inited.push('c')
        }
      })
    ])

    await host.initAll()
    expect(inited).toEqual(['c'])
    expect(host.skippedPlugins().map((s) => s.split(' ')[0]).sort()).toEqual(['a', 'b'])
  })

  it('成环插件的依赖方也被跳过(依赖未满足),但应用不炸', async () => {
    const inited: string[] = []
    const host = makeHost([
      plugin('a', { manifest: { id: 'a', name: 'a', version: '0.0.0', requires: ['a'] } }),
      plugin('dependent', {
        manifest: { id: 'dependent', name: 'dependent', version: '0.0.0', requires: ['a'] },
        init: () => {
          inited.push('dependent')
        }
      }),
      plugin('free', {
        init: () => {
          inited.push('free')
        }
      })
    ])

    await host.initAll()
    expect(inited).toEqual(['free'])
    expect(host.skippedPlugins().join()).toMatch(/dependent/)
  })
})

describe('stopAll:逐插件隔离', () => {
  it('一个插件 stop 抛错不影响其余插件,watcher 仍被清理', async () => {
    const stopped: string[] = []
    const host = makeHost([
      plugin('boom', {
        stop: () => {
          throw new Error('stop exploded')
        }
      }),
      plugin('fine', {
        stop: () => {
          stopped.push('fine')
        }
      })
    ])
    await host.initAll()

    let unwatched = 0
    ;(host as unknown as { unwatchers: Array<() => void> }).unwatchers.push(() => {
      unwatched++
    })

    await expect(host.stopAll()).resolves.toBeUndefined()
    expect(stopped).toContain('fine')
    expect(unwatched).toBe(1)
    expect(host.loadErrors().join()).toMatch(/stop 失败/)
  })

  it('unwatcher 自己抛错也不阻断后续清理', async () => {
    const host = makeHost([plugin('p')])
    await host.initAll()
    let unwatched = 0
    const list = (host as unknown as { unwatchers: Array<() => void> }).unwatchers
    list.push(() => {
      throw new Error('unwatch boom')
    })
    list.push(() => {
      unwatched++
    })

    await expect(host.stopAll()).resolves.toBeUndefined()
    expect(unwatched).toBe(1)
  })
})

/**
 * 无头命令(--scan / --sync / --digest …)故意绕过单实例锁,会和 GUI 实例并存。
 * 宿主把 headless 标在 ctx 上,插件里事件驱动的后台任务据此跳过
 * (magpie 插件 issue #2617 的同一类问题:两个进程对同一份数据各跑一遍 LLM)。
 */
describe('headless 标记', () => {
  it('构造参数 headless → ctx.headless === true;不带时为 false(GUI 与单测的默认)', async () => {
    const seen: string[] = []
    const make = (headless?: boolean): PluginHost => {
      const host = new PluginHost({} as never, {} as never, makeSettings(), {} as never, { headless })
      host.add(
        plugin('probe', {
          init: (ctx) => {
            seen.push(`${ctx.id}:${ctx.headless === true}`)
          }
        })
      )
      return host
    }
    await make().initAll()
    await make(true).initAll()
    await make(false).initAll()
    expect(seen).toEqual(['probe:false', 'probe:true', 'probe:false'])
  })
})
