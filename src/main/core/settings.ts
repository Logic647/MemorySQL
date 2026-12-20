import fs from 'node:fs'
import path from 'node:path'
import type { AppEnv } from './env'

const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
let tmpSeq = 0

function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      /* fallback spin */
    }
  }
}

/**
 * Flat key-value settings persisted to <dataDir>/settings.json.
 * Plugins read/write via PluginContext.settings with namespaced keys
 * ("plugin-id:key"), so there are no collisions.
 */
export class SettingsStore {
  private data: Record<string, unknown> = {}
  private env: AppEnv
  /**
   * 配置读取失败时的说明(设置页可展示)。正常首次启动(没有文件)为 null。
   *
   * 2026-11-23 测试报告 P2-2:settings.json 带 UTF-8 BOM(记事本保存)时
   * `JSON.parse` 抛错 → 旧实现 catch 成 `{}`,之后任一 `set()` 立刻用空对象
   * 覆盖原文件:插件开关、捕获水位、LLM 配置、同步身份(deviceId)全部静默丢失,
   * 旧设备 bundle 变孤儿。
   */
  loadError: string | null = null
  /** 解析失败时原文件的备份路径(不改不删,便于用户手工修复) */
  corruptBackupPath: string | null = null

  constructor(env: AppEnv) {
    this.env = env
    let raw: string | null = null
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        raw = fs.readFileSync(env.settingsPath, 'utf-8')
        break
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (code === 'ENOENT') return // 首次启动:还没有配置文件
        if (code && TRANSIENT_FS_CODES.has(code) && attempt < 2) {
          sleepSync(10 * (attempt + 1))
          continue
        }
        this.loadError = `settings.json 读取失败: ${err instanceof Error ? err.message : String(err)}`
        console.error('[settings]', this.loadError)
        return
      }
    }
    if (raw === null) return
    // BOM 不是 JSON 的一部分;剥掉再解析,其余内容照常生效
    const text = raw.replace(/^\uFEFF/, '')
    try {
      const parsed: unknown = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('顶层不是对象')
      }
      this.data = parsed as Record<string, unknown>
    } catch (err) {
      // 真损坏:把原文件改名备份,空对象起步并记录错误 —— 不做静默覆盖
      const backup = `${env.settingsPath}.corrupt-${Date.now()}`
      try {
        fs.renameSync(env.settingsPath, backup)
        this.corruptBackupPath = backup
      } catch {
        /* 备份失败也要继续启动 */
      }
      this.loadError = `settings.json 解析失败: ${err instanceof Error ? err.message : String(err)}${
        this.corruptBackupPath ? ` — 原文件已备份为 ${this.corruptBackupPath}` : ''
      }`
      console.error('[settings]', this.loadError)
      this.data = {}
    }
  }

  get<T = unknown>(key: string, defaultValue: T): T {
    if (Object.prototype.hasOwnProperty.call(this.data, key)) {
      return this.data[key] as T
    }
    return defaultValue
  }

  /**
   * 读磁盘最新状态:
   * - ENOENT(文件不存在)→ 返回 `{}`
   * - EPERM / EBUSY / EACCES 或半写瞬态错误 → 短暂重试最多 3 次
   * - 文件存在但仍读取/解析失败 → 回退到 `{ ...this.data }`,绝不返回 `{}` 把已有 API key / deviceId 洗空
   */
  private readDisk(): Record<string, unknown> {
    for (let attempt = 0; attempt < 3; attempt++) {
      let raw: string
      try {
        raw = fs.readFileSync(this.env.settingsPath, 'utf-8')
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (code === 'ENOENT') return {}
        if (code && TRANSIENT_FS_CODES.has(code) && attempt < 2) {
          sleepSync(10 * (attempt + 1))
          continue
        }
        return { ...this.data }
      }
      try {
        const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return { ...(parsed as Record<string, unknown>) }
        }
      } catch {
        if (attempt < 2) {
          sleepSync(10 * (attempt + 1))
          continue
        }
      }
      return fs.existsSync(this.env.settingsPath) ? { ...this.data } : {}
    }
    return { ...this.data }
  }

  set(key: string, value: unknown): void {
    // 每次写入只以最新磁盘状态为基准更新当前 key(per-key LWW),不再永久重放历史 dirty 集合,
    // 避免 GUI 稍后写无关设置时把无头 --scan/--sync 刚推进的水位回退成旧值。
    const base = this.readDisk()
    base[key] = value
    this.data = base

    fs.mkdirSync(path.dirname(this.env.settingsPath), { recursive: true })
    const tmp = `${this.env.settingsPath}.${process.pid}.${Date.now()}.${++tmpSeq}.tmp`
    try {
      fs.writeFileSync(tmp, JSON.stringify(base, null, 2), 'utf-8')
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          fs.renameSync(tmp, this.env.settingsPath)
          break
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code
          if (code && TRANSIENT_FS_CODES.has(code) && attempt < 2) {
            sleepSync(10 * (attempt + 1))
            continue
          }
          throw err
        }
      }
    } finally {
      try {
        if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true })
      } catch {
        /* ignore tmp cleanup error */
      }
    }
  }

  all(): Record<string, unknown> {
    return { ...this.data }
  }
}
