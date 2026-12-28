import { app } from 'electron'
import path from 'node:path'
import fs from 'node:fs'

/**
 * Data layout (self-contained, portable — copy the folder, move it as a whole):
 *   <dataDir>/memory.db       SQLite (sessions/messages/memories/FTS)
 *   <dataDir>/vault/          生成文件目录(项目日志 devlog/、记忆分发 dispatch/)
 *   <dataDir>/settings.json   app + plugin settings
 *
 * The vault used to be an Obsidian-compatible note library indexed by the
 * core-vault plugin; notes and the knowledge graph are gone, so the folder is
 * now purely an output directory for generated files.
 *
 * The user may relocate the whole dir in settings: a one-shot marker file
 * `.datadir-pending` in the DEFAULT location is consumed on boot and persisted
 * to `.datadir.json` so subsequent launches stay at the relocated location
 * until reset (`{ target: null }`).
 */
export interface AppEnv {
  dataDir: string
  dataDirIsCustom: boolean
  dbPath: string
  vaultDir: string
  settingsPath: string
}

export function defaultDataDir(): string {
  return app.isPackaged
    ? path.join(app.getPath('userData'), 'data')
    : path.join(app.getAppPath(), 'data')
}

/**
 * 纯函数式存储目录解析(无 Electron 依赖,供单测直接验证重启持久化与恢复默认):
 *  1. 若 `<defaultDir>/.datadir-pending` 存在:读取后立即删除它;
 *     `target === null` 时删 `.datadir.json`(恢复默认),绝对路径时写入 `.datadir.json`
 *  2. 读取 `<defaultDir>/.datadir.json`:存在合法绝对路径时生效
 *  3. 环境变量 `MEMORYSQL_DATA_DIR`(envOverride)优先级最高
 */
export function resolveCustomDataDir(
  defaultDir: string,
  envOverride?: string
): { dataDir: string; custom: boolean } {
  let dataDir = defaultDir
  let custom = false
  const pendingMarker = path.join(defaultDir, '.datadir-pending')
  const persistedFile = path.join(defaultDir, '.datadir.json')

  if (fs.existsSync(pendingMarker)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(pendingMarker, 'utf-8')) as {
        target?: string | null
      }
      if (parsed.target === null) {
        fs.rmSync(persistedFile, { force: true })
      } else if (typeof parsed.target === 'string' && parsed.target && path.isAbsolute(parsed.target)) {
        fs.mkdirSync(defaultDir, { recursive: true })
        fs.writeFileSync(
          persistedFile,
          JSON.stringify({ target: parsed.target }, null, 2),
          'utf-8'
        )
      }
    } catch {
      /* 损坏的 pending 标记同样清掉,避免卡住后续启动 */
    } finally {
      fs.rmSync(pendingMarker, { force: true })
    }
  }

  try {
    const saved = JSON.parse(fs.readFileSync(persistedFile, 'utf-8')) as {
      target?: string | null
    }
    if (typeof saved.target === 'string' && saved.target && path.isAbsolute(saved.target)) {
      dataDir = saved.target
      custom = true
    }
  } catch {
    /* 未自定义目录 — 使用默认位置 */
  }

  if (envOverride) {
    dataDir = envOverride
    custom = true
  }

  return { dataDir, custom }
}

export function resolveAppEnv(): AppEnv {
  const { dataDir, custom } = resolveCustomDataDir(
    defaultDataDir(),
    process.env.MEMORYSQL_DATA_DIR
  )
  for (const d of [dataDir, path.join(dataDir, 'vault')]) {
    fs.mkdirSync(d, { recursive: true })
  }
  return {
    dataDir,
    dataDirIsCustom: custom,
    dbPath: path.join(dataDir, 'memory.db'),
    vaultDir: path.join(dataDir, 'vault'),
    settingsPath: path.join(dataDir, 'settings.json')
  }
}
