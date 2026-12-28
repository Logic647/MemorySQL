import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SettingsStore } from '../src/main/core/settings'

/**
 * 多进程并存是明确支持的(GUI + 无头 import:scan/--sync 不抢单实例锁)。
 * 过去 set() 用启动时的旧快照整份覆盖文件:另一个进程刚写的键被静默还原
 * (GUI 的插件开关/LLM key 消失;水位被回退导致下次全量重扫)。
 */

let dir: string
let file: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'msql-settings-'))
  file = path.join(dir, 'settings.json')
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

const make = (): SettingsStore => new SettingsStore({ settingsPath: file } as never)
const disk = (): Record<string, unknown> => JSON.parse(fs.readFileSync(file, 'utf-8'))

describe('SettingsStore read-modify-write', () => {
  it('两个进程各写自己的键,互不覆盖', () => {
    const gui = make()
    const headless = make() // 与 GUI 同时启动:快照里还没有对方的键

    headless.set('capture-zcode:scanWatermark', 123)
    gui.set('plugin.memory-core.enabled', false)

    const s = disk()
    expect(s['capture-zcode:scanWatermark']).toBe(123)
    expect(s['plugin.memory-core.enabled']).toBe(false)
  })

  it('本进程连续写多个键都保住(不因读盘丢失自己刚写的)', () => {
    const store = make()
    store.set('a', 1)
    store.set('b', 2)
    expect(disk()).toMatchObject({ a: 1, b: 2 })
    // get 也看得到
    expect(store.get('a', 0)).toBe(1)
  })

  it('同一键后写者赢(per-key LWW)', () => {
    const a = make()
    const b = make()
    a.set('theme', 'dark')
    b.set('theme', 'light')
    expect(disk().theme).toBe('light')
    a.set('theme', 'system')
    expect(disk().theme).toBe('system')
  })

  it('文件不存在时首次写正常落盘', () => {
    const store = make()
    store.set('x', 'y')
    expect(disk()).toEqual({ x: 'y' })
  })

  it('磁盘上没有本进程快照里的键时不被旧快照带回(只写自己那个键)', () => {
    fs.writeFileSync(file, JSON.stringify({ keep: 'disk' }))
    const stale = make() // 快照里有 keep
    fs.writeFileSync(file, JSON.stringify({ keep: 'disk2' })) // 另一进程更新
    stale.set('mine', true)
    expect(disk()).toMatchObject({ keep: 'disk2', mine: true })
  })
})
