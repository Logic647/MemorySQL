import { app, BrowserWindow, globalShortcut, Menu, nativeImage, nativeTheme, screen, Tray } from 'electron'
import path from 'node:path'
import type { SettingsStore } from './core/settings'
import { THEME_KEY, normalizeThemeSetting, resolveTheme, themeBackground } from './core/theme'
import { withinRoot } from './core/safe-path'

export interface SpotlightController {
  toggle(): void
  hide(): void
  /** show the main window and push a session-open request into it */
  openSessionInMain(id: number): void
  dispose(): void
}

export const SPOTLIGHT_DEFAULT_HOTKEY = 'Alt+Shift+M'

function trayIcon(): Electron.NativeImage {
  // packaged: extraResources copies build/icon.png to resources/icon.png
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, 'icon.png'), path.join(app.getAppPath(), 'build/icon.png')]
    : [path.join(app.getAppPath(), 'build/icon.png')]
  for (const p of candidates) {
    const img = nativeImage.createFromPath(p)
    if (!img.isEmpty()) return img
  }
  return nativeImage.createEmpty()
}

/**
 * Tray residency + global-hotkey spotlight search. Closing the main window
 * hides it (the tray keeps the MCP server alive); real quit goes through the
 * tray menu or app lifecycle, flagged via before-quit. The spotlight window
 * reuses the renderer bundle with ?spotlight=1 (see SpotlightView).
 */
export function setupSpotlight(deps: {
  win: BrowserWindow
  settings: SettingsStore
}): SpotlightController {
  const { win, settings } = deps
  let isQuitting = false
  let spotlight: BrowserWindow | null = null

  app.on('before-quit', () => {
    isQuitting = true
  })

  // tray residency: closing the main window only hides it
  win.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault()
      win.hide()
    }
  })

  const showMain = (): void => {
    if (win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }

  const getSpotlight = (): BrowserWindow => {
    if (spotlight && !spotlight.isDestroyed()) return spotlight
    spotlight = new BrowserWindow({
      width: 680,
      height: 460,
      frame: false,
      resizable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      title: 'MemorySQL 秒搜',
      backgroundColor: themeBackground(
        resolveTheme(
          normalizeThemeSetting(settings.get(THEME_KEY, 'system')),
          nativeTheme.shouldUseDarkColors
        )
      ),
      webPreferences: {
        preload: withinRoot(
          path.dirname(import.meta.dirname),
          path.join(path.dirname(import.meta.dirname), 'preload', 'index.cjs'),
          '预加载脚本'
        ),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false
      }
    })
    spotlight.setAlwaysOnTop(true, 'screen-saver')
    if (process.env.ELECTRON_RENDERER_URL) {
      // 开发模式的渲染服务地址来自环境变量:必须是 http/https,且不能指向
      // 环回/私网地址(只允许本机开发端口)
      const url = process.env.ELECTRON_RENDERER_URL
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        throw new Error(`ELECTRON_RENDERER_URL 不是合法 URL: ${url}`)
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`ELECTRON_RENDERER_URL 只允许 http/https: ${parsed.protocol}`)
      }
      spotlight
        .loadURL(`${parsed.origin}/?spotlight=1`)
        .catch((err) => console.error('[spotlight] loadURL 失败:', err))
    } else {
      // 渲染层入口在构建产物目录内(out/renderer/index.html),以模块所在目录
      // 为基准校验,不做任何用户输入拼接
      const outDir = path.dirname(import.meta.dirname)
      const indexFile = withinRoot(
        outDir,
        path.join(outDir, 'renderer', 'index.html'),
        '渲染层入口'
      )
      spotlight
        .loadFile(indexFile, { query: { spotlight: '1' } })
        .catch((err) => console.error('[spotlight] loadFile 失败:', err))
    }
    spotlight.on('blur', () => {
      if (spotlight?.isVisible()) spotlight.hide()
    })
    spotlight.on('closed', () => {
      spotlight = null
    })
    return spotlight
  }

  const toggle = (): void => {
    const sp = getSpotlight()
    if (sp.isVisible()) {
      sp.hide()
      return
    }
    const anchor = win.isDestroyed() ? screen.getPrimaryDisplay().workArea : win.getBounds()
    const display = screen.getDisplayNearestPoint({
      x: Math.round(anchor.x + anchor.width / 2),
      y: Math.round(anchor.y + anchor.height / 2)
    })
    const wa = display.workArea
    const [w] = sp.getSize()
    sp.setPosition(
      Math.round(wa.x + (wa.width - w) / 2),
      Math.round(wa.y + Math.min(140, wa.height * 0.18))
    )
    sp.show()
    sp.focus()
    if (!sp.isDestroyed()) sp.webContents.send('push:spotlight-shown')
  }

  const openSessionInMain = (id: number): void => {
    if (!id || Number.isNaN(id)) return
    showMain()
    if (!win.isDestroyed()) win.webContents.send('push:open-session', id)
    spotlight?.hide()
  }

  // ---- tray -------------------------------------------------------------
  const hotkey = String(settings.get('spotlight:hotkey', SPOTLIGHT_DEFAULT_HOTKEY))
  const tray = new Tray(trayIcon())
  tray.setToolTip(`MemorySQL — MCP 服务运行中(秒搜 ${hotkey})`)
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开 MemorySQL', click: () => showMain() },
      { label: `全局秒搜 (${hotkey})`, click: () => toggle() },
      { type: 'separator' },
      {
        label: '退出',
        click: () => {
          isQuitting = true
          app.quit()
        }
      }
    ])
  )
  tray.on('click', () => showMain())

  // ---- global hotkey ----------------------------------------------------
  if (!globalShortcut.register(hotkey, toggle)) {
    console.warn(
      `[spotlight] 全局热键 ${hotkey} 注册失败(可能被占用),可在 settings.json 的 spotlight:hotkey 修改后重启`
    )
  }

  return {
    toggle,
    hide: () => spotlight?.hide(),
    openSessionInMain,
    dispose: () => {
      globalShortcut.unregister(hotkey)
      tray.destroy()
      spotlight?.destroy()
    }
  }
}
