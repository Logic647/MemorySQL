import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { OFFICIAL_UPDATE_FEED, resolveUpdaterFeed } from '../src/main/core/updater-feed'

/**
 * 更新检查改走官网(2026-12-13):只有「版本清单」走 memorysql.top,
 * 清单里的相对文件名必须被改写成 GitHub 绝对地址 —— 否则 electron-updater
 * 会去官网下载安装包(既慢又打不出统计口径)。
 */

describe('resolveUpdaterFeed', () => {
  const getter = (values: Record<string, unknown>) => (k: string, d: unknown) =>
    Object.prototype.hasOwnProperty.call(values, k) ? values[k] : d

  it('默认走官网(匿名统计开)', () => {
    expect(resolveUpdaterFeed(getter({}))).toBe(OFFICIAL_UPDATE_FEED)
    expect(resolveUpdaterFeed(getter({ 'updater:anonymousStats': true }))).toBe(OFFICIAL_UPDATE_FEED)
  })

  it('关掉匿名统计 → null(回到打包时的 GitHub provider)', () => {
    expect(resolveUpdaterFeed(getter({ 'updater:anonymousStats': false }))).toBeNull()
  })

  it('显式 updater:feed 优先级最高(自建镜像)', () => {
    expect(
      resolveUpdaterFeed(
        getter({ 'updater:feed': 'https://mirror.example.com/updates/', 'updater:anonymousStats': false })
      )
    ).toBe('https://mirror.example.com/updates')
    // 非法值忽略
    expect(resolveUpdaterFeed(getter({ 'updater:feed': 'not-a-url' }))).toBe(OFFICIAL_UPDATE_FEED)
  })
})

describe('update-manifest.mjs(absolutize + 平台)', () => {
  const mod = pathToFileURL(path.resolve('tools/website/update-manifest.mjs')).href
  const run = (body: string): unknown => {
    const code = `
      import(${JSON.stringify(mod)}).then((m) => {
        const fn = new Function('m', ${JSON.stringify(body)})
        console.log(JSON.stringify(fn(m)))
      }).catch((e) => { console.error(e); process.exit(1) })
    `
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf-8' })
    return JSON.parse(out.trim())
  }

  it('相对 url/path 改写成 GitHub 绝对地址,绝对地址与 sha512 不动', () => {
    const yml = [
      'version: 0.7.11',
      'files:',
      '  - url: MemorySQL-Setup-0.7.11.exe',
      '    sha512: ABC==',
      '    size: 123',
      '    url: https://already.example.com/x.exe',
      'path: MemorySQL-Setup-0.7.11.exe',
      'sha512: ABC==',
      'releaseDate: 2026-12-05T00:00:00.000Z'
    ].join('\n')
    const out = run(`
      const text = ${JSON.stringify(yml)}
      return { text: m.absolutizeManifest(text, 'v0.7.11') }
    `) as { text: string }
    expect(out.text).toContain(
      'url: https://github.com/Logic647/MemorySQL/releases/download/v0.7.11/MemorySQL-Setup-0.7.11.exe'
    )
    expect(out.text).toContain('url: https://already.example.com/x.exe')
    expect(out.text).toContain(
      'path: https://github.com/Logic647/MemorySQL/releases/download/v0.7.11/MemorySQL-Setup-0.7.11.exe'
    )
    expect(out.text).toContain('sha512: ABC==')
    expect(out.text).toContain('version: 0.7.11')
  })

  it('平台由清单文件名判定', () => {
    const out = run(`
      return {
        win: m.platformOfYml('latest.yml'),
        linux: m.platformOfYml('latest-linux.yml'),
        mac: m.platformOfYml('latest-mac.yml'),
        allowed: [...m.UPDATE_YMLS]
      }
    `) as { win: string; linux: string; mac: string; allowed: string[] }
    expect(out).toEqual({
      win: 'win',
      linux: 'linux',
      mac: 'mac',
      allowed: ['latest.yml', 'latest-linux.yml', 'latest-mac.yml']
    })
  })
})
