import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let electronMockState = {
  isPackaged: false,
  loginItems: new Map<string, boolean>(),
  externalOpened: [] as string[],
  mainSent: [] as Array<{ channel: string; args: unknown[] }>,
  winDestroyed: false
}

vi.mock('electron', () => {
  const keyFor = (opts?: { path?: string; args?: string[] }): string =>
    `${opts?.path ?? process.execPath}::${(opts?.args ?? []).join(' ')}`
  return {
    app: {
      get isPackaged() {
        return electronMockState.isPackaged
      },
      getVersion: () => '0.7.12-test',
      getPath: (name: string) => path.join(os.tmpdir(), `msql-mock-${name}`),
      getAppPath: () => process.cwd(),
      getLoginItemSettings: (opts?: { path?: string; args?: string[] }) => {
        const active = electronMockState.loginItems.get(keyFor(opts)) ?? false
        return {
          openAtLogin: active,
          executableWillLaunchAtLogin: active,
          launchItems: []
        }
      },
      setLoginItemSettings: (opts: { openAtLogin: boolean; path?: string; args?: string[] }) => {
        const k = keyFor(opts)
        if (opts.openAtLogin) electronMockState.loginItems.set(k, true)
        else electronMockState.loginItems.delete(k)
      },
      on: () => {},
      once: () => {},
      quit: () => {},
      relaunch: () => {},
      exit: () => {}
    },
    BrowserWindow: class {
      private visible = false
      webContents = {
        setWindowOpenHandler: () => {},
        on: () => {},
        send: () => {}
      }
      setAlwaysOnTop(): void {}
      loadURL(): Promise<void> {
        return Promise.resolve()
      }
      loadFile(): Promise<void> {
        return Promise.resolve()
      }
      on(): void {}
      isDestroyed(): boolean {
        return false
      }
      isVisible(): boolean {
        return this.visible
      }
      getSize(): [number, number] {
        return [680, 460]
      }
      setPosition(): void {}
      show(): void {
        this.visible = true
      }
      hide(): void {
        this.visible = false
      }
      focus(): void {}
      destroy(): void {}
    },
    globalShortcut: {
      register: () => true,
      unregister: () => {}
    },
    Menu: {
      buildFromTemplate: () => ({})
    },
    nativeImage: {
      createFromPath: () => ({ isEmpty: () => false }),
      createEmpty: () => ({ isEmpty: () => true })
    },
    nativeTheme: {
      shouldUseDarkColors: true,
      themeSource: 'system'
    },
    screen: {
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } })
    },
    shell: {
      openExternal: async (url: string) => {
        electronMockState.externalOpened.push(url)
      },
      openPath: async () => ''
    },
    Tray: class {
      setToolTip(): void {}
      setContextMenu(): void {}
      on(): void {}
      destroy(): void {}
    }
  }
})

import { resolveCustomDataDir } from '../src/main/core/env'
import {
  isTrustedRendererUrl,
  isWithin,
  listWithin,
  parseDevRendererUrl,
  resolveAllowedOpenDir,
  walkWithin
} from '../src/main/core/safe-path'
import { SettingsStore } from '../src/main/core/settings'
import { parseCliArgs } from '../src/main/core/cli-args'
import { PluginHost } from '../src/main/core/plugin-host'
import mcpServerPlugin from '../src/plugins/mcp-server'
import coreLauncherPlugin from '../src/plugins/core-launcher'
import { setupSpotlight } from '../src/main/spotlight'

const tmps: string[] = []
function makeTmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tmps.push(d)
  return d
}

beforeEach(() => {
  electronMockState = {
    isPackaged: false,
    loginItems: new Map(),
    externalOpened: [],
    mainSent: [],
    winDestroyed: false
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  for (const d of tmps.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true })
  }
})

describe('resolveCustomDataDir:存储目录迁移跨重启持久化', () => {
  it('第 1 次启动消费 .datadir-pending 写入 .datadir.json,第 2 次启动继续留在新目录,reset 恢复默认', () => {
    const defaultDir = makeTmp('msql-default-')
    const customDir = makeTmp('msql-relocated-')

    // 写入迁移标记
    fs.writeFileSync(
      path.join(defaultDir, '.datadir-pending'),
      JSON.stringify({ target: customDir }),
      'utf-8'
    )

    // Launch #1:消费 pending 并持久化到 .datadir.json
    const boot1 = resolveCustomDataDir(defaultDir)
    expect(boot1).toEqual({ dataDir: customDir, custom: true })
    expect(fs.existsSync(path.join(defaultDir, '.datadir-pending'))).toBe(false)
    expect(fs.existsSync(path.join(defaultDir, '.datadir.json'))).toBe(true)

    // Launch #2:没有 pending,仍从 .datadir.json 读到新目录(不再回退默认目录!)
    const boot2 = resolveCustomDataDir(defaultDir)
    expect(boot2).toEqual({ dataDir: customDir, custom: true })

    // MEMORYSQL_DATA_DIR 环境变量优先级高于 .datadir.json
    const envDir = makeTmp('msql-env-override-')
    expect(resolveCustomDataDir(defaultDir, envDir)).toEqual({ dataDir: envDir, custom: true })

    // Reset:写入 { target: null } → 删除 .datadir.json 并恢复 defaultDir
    fs.writeFileSync(
      path.join(defaultDir, '.datadir-pending'),
      JSON.stringify({ target: null }),
      'utf-8'
    )
    const boot3 = resolveCustomDataDir(defaultDir)
    expect(boot3).toEqual({ dataDir: defaultDir, custom: false })
    expect(fs.existsSync(path.join(defaultDir, '.datadir.json'))).toBe(false)

    // Launch #4:保持默认目录
    expect(resolveCustomDataDir(defaultDir)).toEqual({ dataDir: defaultDir, custom: false })
  })
})

describe('渲染层 URL 与 IPC 来源校验(isTrustedRendererUrl / parseDevRendererUrl)', () => {
  it('拦截非 http/https 的 ELECTRON_RENDERER_URL', () => {
    expect(parseDevRendererUrl(undefined)).toBeNull()
    expect(parseDevRendererUrl('')).toBeNull()
    expect(() => parseDevRendererUrl('javascript:alert(1)')).toThrow(/http\/https/)
    expect(() => parseDevRendererUrl('file:///C:/index.html')).toThrow(/http\/https/)
    expect(() => parseDevRendererUrl('not a url')).toThrow(/不是合法 URL/)
    expect(parseDevRendererUrl('http://localhost:5173')?.origin).toBe('http://localhost:5173')
  })

  it('只信任 renderer 目录内的 file: URL(含 ?spotlight=1)或同源开发 URL', () => {
    const outDir = makeTmp('msql-out-')
    const rendererDir = path.join(outDir, 'renderer')
    const preloadDir = path.join(outDir, 'preload')
    fs.mkdirSync(rendererDir, { recursive: true })
    fs.mkdirSync(preloadDir, { recursive: true })
    const indexHtml = path.join(rendererDir, 'index.html')
    fs.writeFileSync(indexHtml, '<html></html>')

    const validFileUrl = pathToFileURL(indexHtml).href
    expect(isTrustedRendererUrl(validFileUrl, rendererDir, '')).toBe(true)
    expect(isTrustedRendererUrl(`${validFileUrl}?spotlight=1#top`, rendererDir, '')).toBe(true)

    // 同级目录或外部 file: URL 一律拒绝
    const preloadUrl = pathToFileURL(path.join(preloadDir, 'index.cjs')).href
    expect(isTrustedRendererUrl(preloadUrl, rendererDir, '')).toBe(false)
    expect(isTrustedRendererUrl('https://evil.example/phish', rendererDir, '')).toBe(false)

    // 开发模式下允许同源 http URL,拒绝异源
    expect(
      isTrustedRendererUrl('http://127.0.0.1:5173/?spotlight=1', rendererDir, 'http://127.0.0.1:5173')
    ).toBe(true)
    expect(
      isTrustedRendererUrl('http://evil.example:5173/', rendererDir, 'http://127.0.0.1:5173')
    ).toBe(false)
  })
})

describe('safe-path:盘符根、符号链接/联接点逃逸防御与目录打开白名单', () => {
  it('正确处理盘符根目录与同名前缀兄弟目录', () => {
    if (process.platform === 'win32') {
      expect(isWithin('C:\\', 'C:\\Users\\test')).toBe(true)
      expect(isWithin('C:\\data', 'D:\\data\\sub')).toBe(false)
      expect(isWithin('C:\\Data', 'c:\\data\\sub')).toBe(true)
    } else {
      expect(isWithin('/', '/tmp/test')).toBe(true)
    }
    const base = makeTmp('msql-root-')
    expect(isWithin(base, `${base}-evil`)).toBe(false)
    expect(isWithin(base, path.join(base, '..hidden-inside'))).toBe(true)
    expect(isWithin(base, path.join(base, '..', 'escape'))).toBe(false)
  })

  it('拦截指向根目录之外的符号链接/NTFS junction(含尚未创建的子路径、listWithin 与 walkWithin)', () => {
    const root = makeTmp('msql-safe-root-')
    const outside = makeTmp('msql-outside-')
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP_SECRET')
    fs.mkdirSync(path.join(root, 'inside'), { recursive: true })
    fs.writeFileSync(path.join(root, 'inside', 'ok.txt'), 'OK')

    const linkPath = path.join(root, 'escape-link')
    // Windows 下 'junction' 无需管理员权限即可创建目录联接点
    fs.symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')

    expect(isWithin(root, linkPath)).toBe(false)
    expect(isWithin(root, path.join(linkPath, 'secret.txt'))).toBe(false)
    expect(isWithin(root, path.join(linkPath, 'not-created-yet.txt'))).toBe(false)

    const listed = listWithin(root, root).map((e) => e.name)
    expect(listed).toEqual(['inside'])

    const walked: string[] = []
    walkWithin(root, root, (f) => walked.push(path.relative(root, f)))
    expect(walked).toEqual([path.join('inside', 'ok.txt')])
  })

  it('walkWithin 遵守 maxDepth 深度限制', () => {
    const root = makeTmp('msql-depth-')
    const deep = path.join(root, 'a', 'b', 'c')
    fs.mkdirSync(deep, { recursive: true })
    fs.writeFileSync(path.join(root, 'top.txt'), '0')
    fs.writeFileSync(path.join(root, 'a', 'lvl1.txt'), '1')
    fs.writeFileSync(path.join(deep, 'lvl3.txt'), '3')

    const seenDepth1: string[] = []
    walkWithin(root, root, (f) => seenDepth1.push(path.basename(f)), 1)
    expect(seenDepth1.sort()).toEqual(['lvl1.txt', 'top.txt'])
  })

  it('resolveAllowedOpenDir:支持自定义备份/分发目录、按需创建默认子目录、拒绝普通文件与越界目录', () => {
    const dataDir = makeTmp('msql-open-data-')
    const vaultDir = path.join(dataDir, 'vault')
    fs.mkdirSync(vaultDir, { recursive: true })
    const customBackupDir = makeTmp('msql-custom-backup-')
    const outsideDir = makeTmp('msql-untrusted-dir-')

    // 默认子目录不存在时自动建出
    const backups = path.join(dataDir, 'backups')
    expect(fs.existsSync(backups)).toBe(false)
    expect(resolveAllowedOpenDir(backups, { dataDir, vaultDir })).toBe(path.resolve(backups))
    expect(fs.existsSync(backups)).toBe(true)

    // 允许打开自定义备份目录
    expect(
      resolveAllowedOpenDir(customBackupDir, { dataDir, vaultDir, customBackupDir })
    ).toBe(path.resolve(customBackupDir))

    // 拒绝普通文件(防止 shell.openPath 执行二进制/脚本)
    const dbFile = path.join(dataDir, 'memory.db')
    fs.writeFileSync(dbFile, '')
    expect(() => resolveAllowedOpenDir(dbFile, { dataDir, vaultDir })).toThrow(/仅允许打开目录/)

    // 拒绝越界目录
    expect(() => resolveAllowedOpenDir(outsideDir, { dataDir, vaultDir })).toThrow(/越界/)
  })
})

describe('SettingsStore:跨进程不回退水位 + 瞬态文件锁恢复不丢密钥', () => {
  it('移除永久 dirty 重放:GUI 后续改其它键不会把无头进程刚推进的水位覆盖回旧值', () => {
    const dir = makeTmp('msql-settings-dirty-')
    const settingsPath = path.join(dir, 'settings.json')
    const gui = new SettingsStore({ settingsPath } as never)
    const headless = new SettingsStore({ settingsPath } as never)

    gui.set('capture-zcode:scanWatermark', 100)
    // 无头扫描把水位推进到 200
    headless.set('capture-zcode:scanWatermark', 200)
    // GUI 稍后只改主题 —— 不得把 scanWatermark 重放回 100
    gui.set('ui:theme', 'light')

    const onDisk = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>
    expect(onDisk['capture-zcode:scanWatermark']).toBe(200)
    expect(onDisk['ui:theme']).toBe('light')
  })

  it('磁盘读取持续遇 EBUSY 时回退到内存 this.data,绝不以 {} 洗空 API key 与 deviceId', () => {
    const dir = makeTmp('msql-settings-ebusy-')
    const settingsPath = path.join(dir, 'settings.json')
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ 'summarizer-llm:openaiKey': 'sk-precious', 'core:deviceId': 'dev-abc' }),
      'utf-8'
    )
    const store = new SettingsStore({ settingsPath } as never)

    const origRead = fs.readFileSync
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (String(p) === settingsPath) {
        const err = Object.assign(new Error('resource busy'), { code: 'EBUSY' })
        throw err
      }
      return (origRead as (...a: unknown[]) => unknown)(p, ...rest)
    }) as typeof fs.readFileSync)

    store.set('ui:theme', 'dark')
    spy.mockRestore()

    const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as Record<string, unknown>
    expect(saved['summarizer-llm:openaiKey']).toBe('sk-precious')
    expect(saved['core:deviceId']).toBe('dev-abc')
    expect(saved['ui:theme']).toBe('dark')
  })
})

describe('cli-args:缺参数或坏路径记录 CLI_PARSE_ERROR 而不顶层抛错', () => {
  it('拦截缺失或以 -- 开头的路径参数,以及不存在的目录', () => {
    expect(parseCliArgs(['node', 'app', '--sync']).cliParseError).toMatch(/--sync/)
    expect(parseCliArgs(['node', 'app', '--sync', '--scan']).cliParseError).toMatch(/--sync/)
    expect(parseCliArgs(['node', 'app', '--export-archive']).cliParseError).toMatch(/--export-archive/)
    expect(parseCliArgs(['node', 'app', '--export-archive', '--devlog']).cliParseError).toMatch(
      /--export-archive/
    )

    const missing = path.join(os.tmpdir(), `msql-missing-dir-${Date.now()}`)
    expect(parseCliArgs(['node', 'app', '--sync', missing]).cliParseError).toMatch(/目录不存在/)

    const validDir = makeTmp('msql-cli-ok-')
    const ok = parseCliArgs([
      'node',
      'app',
      '--sync',
      validDir,
      '--export-archive',
      path.join(validDir, 'backup.msqlv')
    ])
    expect(ok.cliParseError).toBeNull()
    expect(ok.syncFolder).toBe(path.resolve(validDir))
    expect(ok.exportArchiveDest).toBe(path.resolve(validDir, 'backup.msqlv'))
  })
})

describe('mcp-server / plugin-host / core-launcher / spotlight 行为加固', () => {
  it('mcp-server:restart 等待监听就绪后返回真实 running 状态,stop 彻底释放连接与端口状态', async () => {
    const dir = makeTmp('msql-mcp-')
    const settings = new SettingsStore({ settingsPath: path.join(dir, 'settings.json') } as never)
    // 选一个空闲高端口供测试绑定
    const freePort = await new Promise<number>((resolve, reject) => {
      const probe = http.createServer()
      probe.listen(0, '127.0.0.1', () => {
        const addr = probe.address()
        const p = typeof addr === 'object' && addr ? addr.port : 0
        probe.close(() => resolve(p))
      })
      probe.on('error', reject)
    })
    settings.set('mcp-server:port', freePort)

    const host = new PluginHost({} as never, {} as never, settings, {} as never)
    host.add(mcpServerPlugin)
    await host.initAll()
    await host.startAll()

    try {
      const st1 = (await host.invoke('mcp-server:status')) as { running: boolean; port: number }
      expect(st1.running).toBe(true)
      expect(st1.port).toBe(freePort)

      const restarted = (await host.invoke('mcp-server:restart')) as { ok: boolean; running: boolean }
      expect(restarted).toEqual({ ok: true, running: true })
    } finally {
      await host.stopAll()
    }
    const stAfter = (await host.invoke('mcp-server:status').catch(() => ({ running: false }))) as {
      running: boolean
    }
    expect(stAfter.running).toBe(false)
  })

  it('plugin-host watcher:隔离 onChange 同步抛错与异步 rejection', async () => {
    const watchDir = makeTmp('msql-watch-')
    const settings = new SettingsStore({ settingsPath: path.join(watchDir, 'settings.json') } as never)
    const warnings: string[] = []
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    })

    const host = new PluginHost({} as never, {} as never, settings, {} as never)
    host.add({
      manifest: { id: 'watch-test', name: 'watch-test', version: '0.0.0' },
      init(ctx) {
        ctx.watcher.watch(
          [watchDir],
          async () => {
            throw new Error('async handler boom')
          },
          { debounceMs: 30 }
        )
      }
    })
    await host.initAll()
    try {
      await new Promise((r) => setTimeout(r, 100))
      fs.writeFileSync(path.join(watchDir, 'a.txt'), 'hello')
      await new Promise((r) => setTimeout(r, 250))
      expect(warnings.some((w) => w.includes('watcher handler failed:'))).toBe(true)
    } finally {
      warnSpy.mockRestore()
      await host.stopAll()
    }
  })

  it('core-launcher:开发模式 supported=false;打包态在 win32 正确读写 --hidden 并双清注册表参数', async () => {
    const handlers: Record<string, (p?: unknown) => unknown> = {}
    coreLauncherPlugin.init({
      ipc: { handle: (name: string, fn: (p?: unknown) => unknown) => (handlers[name] = fn) }
    } as never)

    electronMockState.isPackaged = false
    expect(handlers['get']()).toEqual({ supported: false, openAtLogin: false, launchHidden: false })

    electronMockState.isPackaged = true
    if (process.platform === 'win32') {
      const enabledRes = handlers['set']({ enabled: true, launchHidden: true })
      expect(enabledRes).toEqual({ ok: true, openAtLogin: true, launchHidden: true })
      expect(handlers['get']()).toEqual({ supported: true, openAtLogin: true, launchHidden: true })

      const disabledRes = handlers['set']({ enabled: false })
      expect(disabledRes).toEqual({ ok: true, openAtLogin: false, launchHidden: false })
      expect(electronMockState.loginItems.size).toBe(0)
    }
  })

  it('spotlight:openSessionInMain(0) 推送 push:open-memories 而不被 !id 吞掉', () => {
    const dir = makeTmp('msql-spot-')
    const settings = new SettingsStore({ settingsPath: path.join(dir, 'settings.json') } as never)
    const sent: Array<{ ch: string; args: unknown[] }> = []
    const fakeWin = {
      on: () => {},
      isDestroyed: () => false,
      isMinimized: () => false,
      restore: () => {},
      show: () => {},
      focus: () => {},
      getBounds: () => ({ x: 0, y: 0, width: 1000, height: 700 }),
      webContents: {
        send: (ch: string, ...args: unknown[]) => sent.push({ ch, args })
      }
    }
    const ctl = setupSpotlight({ win: fakeWin as never, settings })
    ctl.openSessionInMain(0)
    expect(sent).toEqual([{ ch: 'push:open-memories', args: [] }])

    ctl.openSessionInMain(42)
    expect(sent[1]).toEqual({ ch: 'push:open-session', args: [42] })
    ctl.dispose()
  })
})
