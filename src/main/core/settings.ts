import fs from 'node:fs'
import type { AppEnv } from './env'

/**
 * Flat key-value settings persisted to <dataDir>/settings.json.
 * Plugins read/write via PluginContext.settings with namespaced keys
 * ("plugin-id:key"), so there are no collisions.
 */
export class SettingsStore {
  private data: Record<string, unknown> = {}
  /** 本进程写过的键:落盘时只让这些键覆盖磁盘,其余键以磁盘现状为准 */
  private dirty = new Set<string>()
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
    let raw: string
    try {
      raw = fs.readFileSync(env.settingsPath, 'utf-8')
    } catch {
      return // 首次启动:还没有配置文件
    }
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

  /** 读磁盘现状;文件不存在/解析失败返回 null(交给调用方空对象起步) */
  private readDisk(): Record<string, unknown> | null {
    try {
      const raw = fs.readFileSync(this.env.settingsPath, 'utf-8').replace(/^\uFEFF/, '')
      const parsed: unknown = JSON.parse(raw)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null
    } catch {
      return null
    }
  }

  set(key: string, value: unknown): void {
    // read-modify-write:多个进程(无头 import:scan 与 GUI)会同时写这份文件。
    // 过去每次 set 都用**启动时的旧快照**整份覆盖,另一个进程刚改的键被静默还原
    // (GUI 改的插件开关/LLM key 消失,或水位被回退导致下次全量重扫)。
    const base = this.readDisk() ?? {}
    base[key] = value
    this.dirty.add(key)
    // 本进程之前写过的键也要保住(它们可能还没被别的进程读到)
    for (const k of this.dirty) {
      if (k !== key) base[k] = this.data[k]
    }
    this.data = base
    // atomic-ish write: temp file + rename, so a crash mid-write can't
    // wipe the whole settings file. 临时名带 pid+时间戳:两个进程用同一个
    // `.tmp` 时,一个已经把 tmp rename 走,另一个 rename 会 ENOENT。
    const tmp = `${this.env.settingsPath}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(base, null, 2), 'utf-8')
    fs.renameSync(tmp, this.env.settingsPath)
  }

  all(): Record<string, unknown> {
    return { ...this.data }
  }
}
