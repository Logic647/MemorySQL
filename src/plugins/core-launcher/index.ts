import { app } from 'electron'
import path from 'node:path'
import type { MemorySQLPlugin } from '../../main/core/plugin-host'

/**
 * 开机自启动(设置页「通用 · 启动」):通过 app.setLoginItemSettings 写入
 * 登录项,Windows 落注册表 Run 键,macOS 落系统登录项,即时生效无需重启。
 * Linux 上 Electron setLoginItemSettings 是空操作,按 supported=false 如实返回。
 * `--hidden` 参数让开机后只驻留托盘(托盘点击/全局热键唤起),MCP 服务照常可用。
 */
const plugin: MemorySQLPlugin = {
  manifest: {
    id: 'core-launcher',
    name: 'Launch at Login',
    version: '0.1.0'
  },

  init(ctx) {
    // dev 模式注册的是 electron.exe,且 Electron 仅在 Windows/macOS 支持登录项 API
    const supported = (): boolean =>
      app.isPackaged && (process.platform === 'win32' || process.platform === 'darwin')

    const isLoginItemActive = (s: Electron.LoginItemSettings): boolean =>
      Boolean(
        s.openAtLogin ||
          (s as { executableWillLaunchAtLogin?: boolean }).executableWillLaunchAtLogin
      )

    const readLoginState = (): { openAtLogin: boolean; launchHidden: boolean } => {
      if (process.platform === 'win32') {
        // Windows 的 getLoginItemSettings 按 path+args 精确比对注册表 Run 命令行
        const hiddenSettings = app.getLoginItemSettings({
          path: process.execPath,
          args: ['--hidden']
        })
        if (isLoginItemActive(hiddenSettings)) {
          return { openAtLogin: true, launchHidden: true }
        }
        const plainSettings = app.getLoginItemSettings({
          path: process.execPath,
          args: []
        })
        if (isLoginItemActive(plainSettings)) {
          return { openAtLogin: true, launchHidden: false }
        }
        const item = (plainSettings.launchItems ?? []).find(
          (it) => path.normalize(it.path ?? '').toLowerCase() === process.execPath.toLowerCase()
        )
        if (item) {
          return { openAtLogin: true, launchHidden: (item.args ?? []).includes('--hidden') }
        }
        return { openAtLogin: false, launchHidden: false }
      }
      const s = app.getLoginItemSettings()
      return { openAtLogin: Boolean(s.openAtLogin), launchHidden: false }
    }

    ctx.ipc.handle('get', () => {
      if (!supported()) {
        return { supported: false, openAtLogin: false, launchHidden: false }
      }
      const state = readLoginState()
      return { supported: true, openAtLogin: state.openAtLogin, launchHidden: state.launchHidden }
    })

    ctx.ipc.handle('set', (payload) => {
      const { enabled, launchHidden = true } = (payload ?? {}) as {
        enabled?: boolean
        launchHidden?: boolean
      }
      if (typeof enabled !== 'boolean') throw new Error('set requires {enabled: boolean}')
      if (!supported()) throw new Error('当前平台或开发模式不支持开机自启动')

      if (process.platform === 'win32') {
        if (!enabled) {
          // 无论之前是以带 --hidden 还是不带参数注册的,一并清干净注册表 Run 项
          app.setLoginItemSettings({
            openAtLogin: false,
            path: process.execPath,
            args: ['--hidden']
          })
          app.setLoginItemSettings({
            openAtLogin: false,
            path: process.execPath,
            args: []
          })
          const s = app.getLoginItemSettings({ path: process.execPath, args: [] })
          const sHidden = app.getLoginItemSettings({ path: process.execPath, args: ['--hidden'] })
          return {
            ok: true,
            openAtLogin: isLoginItemActive(s) || isLoginItemActive(sHidden),
            launchHidden: false
          }
        }
        // 先清理另一组参数形态,再写入目标参数
        app.setLoginItemSettings({
          openAtLogin: false,
          path: process.execPath,
          args: launchHidden ? [] : ['--hidden']
        })
        const targetArgs = launchHidden ? ['--hidden'] : []
        app.setLoginItemSettings({
          openAtLogin: true,
          path: process.execPath,
          args: targetArgs
        })
        const s = app.getLoginItemSettings({ path: process.execPath, args: targetArgs })
        return {
          ok: true,
          openAtLogin: isLoginItemActive(s),
          launchHidden: Boolean(launchHidden)
        }
      }

      app.setLoginItemSettings({
        openAtLogin: enabled
      })
      const s = app.getLoginItemSettings()
      return { ok: true, openAtLogin: Boolean(s.openAtLogin), launchHidden: false }
    })
  }
}

export default plugin
