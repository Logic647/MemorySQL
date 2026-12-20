import fs from 'node:fs'
import path from 'node:path'

/**
 * 重启后把「导入归档」暂存的库/设置/vault 换进数据目录。
 *
 * 从 main/index.ts 里抽出来(原来是个内联函数):这段逻辑涉及**覆盖用户数据**,
 * 必须能被单测覆盖 —— 2026-12-06 实际踩到两个坑:
 *  ① 归档里的 settings.json 把 `*Key` 打码成 `[REDACTED]`,整份替换后本机 key
 *     变成字面量 `[REDACTED]`(LLM 调用直接失效),注释却写着「导入会保留原有 key」;
 *  ② vault 目录是 `rm -rf` 后再换入,**本机生成的 devlog/dispatch 文件没有任何备份**。
 *
 * 现在的语义:
 *  - 库:整体替换(旧库改名 `memory.db.pre-import-<ts>` 留档);
 *  - vault:整体替换,但旧目录改名 `vault.pre-import-<ts>` 留档;
 *  - settings:以归档为准,但**归档里打码的值(`[REDACTED]` / 空串)保留本机现有值**,
 *    旧设置同样改名留档。
 */

/** 导出端给密钥打的码(sync-archive/index.ts 的 scrub) */
export const REDACTED = '[REDACTED]'

const DB_SWAPPED_MARKER = '.db-swapped'

/**
 * 设置合并:递归遍历归档设置;值是打码标记(或空串)而本机同一路径有非空值时,保留本机值。
 * 其余键一律以归档为准(它就是"迁移到新机器"要带过去的东西)。
 */
export function mergeSettingsKeepSecrets(
  local: Record<string, unknown> | null,
  incoming: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(incoming)) {
    const mine = local?.[k]
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = mergeSettingsKeepSecrets(
        mine && typeof mine === 'object' && !Array.isArray(mine) ? (mine as Record<string, unknown>) : null,
        v as Record<string, unknown>
      )
      continue
    }
    const masked = typeof v === 'string' && (v === REDACTED || v.trim() === '')
    if (masked) {
      if (typeof mine === 'string' && mine.trim() !== '') {
        out[k] = mine
        continue
      }
      // 本机没有这个键(归档迁移到新机器的典型场景):**丢掉**,不要写回
      // `[REDACTED]` 字面量。写进去会让 isLlmReady 只看「非空字符串」的判定
      // 认为 LLM 已配置,之后每次调用都拿字面量当 Bearer token → 401,
      // 整个 AI 层静默失效(界面不报错,直到用户手动重填 key)。
      continue
    }
    out[k] = v
  }
  return out
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    const raw = fs.readFileSync(file, 'utf-8')
    return JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw) as Record<string, unknown>
  } catch {
    return null
  }
}

function findExistingDbBackup(dbPath: string): string | undefined {
  const dir = path.dirname(dbPath)
  const prefix = `${path.basename(dbPath)}.pre-import-`
  try {
    const matches = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith(prefix))
      .sort()
    return matches.length > 0 ? path.join(dir, matches[matches.length - 1]) : undefined
  } catch {
    return undefined
  }
}

export interface PendingImportResult {
  /** 这次启动是否真的执行了替换 */
  applied: boolean
  /** 旧库/旧 vault/旧设置的留档路径 */
  dbBackup?: string
  vaultBackup?: string
  settingsBackup?: string
  error?: string
}

/**
 * 幂等:没有 `.import-pending.json` 时什么都不做;执行完删标记与 staging。
 * 全过程不抛异常(导入失败不该让应用起不来),错误通过返回值带出并写日志。
 *
 * 容错与防卡死:
 *  - 若库换入后在换 vault/settings 时抛错(如资源管理器占用 vault/),立即把新库退回
 *    `stagedDb` 并恢复 `dbBackup -> dbPath`,保证下次启动仍能干净重试;
 *  - 若进程在库换入后硬崩溃(来不及回滚),下次启动发现 `.db-swapped` 或已有 `pre-import-*`
 *    留档且 `dbPath` 已就位时,直接续接完成剩余 vault/settings 换入,绝不因 `stagedDb` 已移走而永久卡死。
 */
export function applyPendingImport(opts: {
  dataDir: string
  dbPath: string
  vaultDir: string
  now?: number
}): PendingImportResult {
  const { dataDir, dbPath, vaultDir } = opts
  const stamp = `pre-import-${opts.now ?? Date.now()}`
  const markerPath = path.join(dataDir, '.import-pending.json')
  if (!fs.existsSync(markerPath)) return { applied: false }
  try {
    const { stagingDir } = JSON.parse(fs.readFileSync(markerPath, 'utf-8')) as { stagingDir: string }
    const stagedDb = path.join(stagingDir, 'memory.db')
    const swappedMarker = path.join(stagingDir, DB_SWAPPED_MARKER)
    const result: PendingImportResult = { applied: false }

    const priorBackup = !fs.existsSync(stagedDb) ? findExistingDbBackup(dbPath) : undefined
    const resumingPartialSwap =
      !fs.existsSync(stagedDb) &&
      fs.existsSync(stagingDir) &&
      fs.existsSync(dbPath) &&
      (fs.existsSync(swappedMarker) || priorBackup !== undefined)

    if (!fs.existsSync(stagedDb) && !resumingPartialSwap) {
      // 暂存库不在且没有半程换装痕迹 = 这次导入什么都不能换(库/vault/settings 一起不导入)。
      const retryable = fs.existsSync(stagingDir)
      if (!retryable) fs.rmSync(markerPath, { force: true })
      return {
        applied: false,
        error: retryable
          ? `归档导入未完成:暂存库缺失(${stagedDb}),已保留标记,下次启动重试`
          : `归档导入未完成:暂存目录已不存在(${stagingDir}),本次导入已放弃`
      }
    }

    let dbSwappedThisRun = false
    let vaultSwappedThisRun = false
    const stagedVault = path.join(stagingDir, 'vault')

    try {
      if (resumingPartialSwap) {
        if (fs.existsSync(swappedMarker)) {
          const recorded = fs.readFileSync(swappedMarker, 'utf-8').trim()
          if (recorded) result.dbBackup = recorded
        } else if (priorBackup) {
          result.dbBackup = priorBackup
        }
      } else {
        // WAL/SHM 必须跟着旧库一起走,否则新库会读到旧库的尾部日志
        for (const suffix of ['-wal', '-shm']) {
          if (fs.existsSync(dbPath + suffix)) fs.rmSync(dbPath + suffix, { force: true })
        }
        if (fs.existsSync(dbPath)) {
          result.dbBackup = `${dbPath}.${stamp}`
          fs.renameSync(dbPath, result.dbBackup)
        }
        fs.renameSync(stagedDb, dbPath)
        dbSwappedThisRun = true
        try {
          fs.writeFileSync(swappedMarker, result.dbBackup ?? '', 'utf-8')
        } catch {
          /* 面包屑写失败不影响主流程 */
        }
      }

      if (fs.existsSync(stagedVault)) {
        if (fs.existsSync(vaultDir)) {
          // 过去是 rm -rf:本机生成的 devlog/dispatch 直接没了。改成留档
          result.vaultBackup = `${vaultDir}.${stamp}`
          fs.renameSync(vaultDir, result.vaultBackup)
        }
        fs.renameSync(stagedVault, vaultDir)
        vaultSwappedThisRun = true
      }

      const stagedSettings = path.join(stagingDir, 'settings.json')
      if (fs.existsSync(stagedSettings)) {
        const settingsPath = path.join(dataDir, 'settings.json')
        const local = readJson(settingsPath)
        const incoming = readJson(stagedSettings) ?? {}
        if (local) {
          result.settingsBackup = `${settingsPath}.${stamp}`
          fs.renameSync(settingsPath, result.settingsBackup)
        }
        // 打码的密钥保留本机值:导出端为了不上传凭据会写 [REDACTED],整份替换会把它当真的 key
        const merged = mergeSettingsKeepSecrets(local, incoming)
        fs.writeFileSync(settingsPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf-8')
      }
      result.applied = true
    } catch (swapErr) {
      // 半程换装异常回滚:把已换入的 vault/db 退回 staging 并还原备份,避免下次启动卡在缺 stagedDb
      if (vaultSwappedThisRun) {
        try {
          if (fs.existsSync(vaultDir) && !fs.existsSync(stagedVault)) {
            fs.renameSync(vaultDir, stagedVault)
          }
          if (result.vaultBackup && fs.existsSync(result.vaultBackup) && !fs.existsSync(vaultDir)) {
            fs.renameSync(result.vaultBackup, vaultDir)
          }
        } catch {
          /* best-effort vault rollback */
        }
      } else if (result.vaultBackup && fs.existsSync(result.vaultBackup) && !fs.existsSync(vaultDir)) {
        try {
          fs.renameSync(result.vaultBackup, vaultDir)
        } catch {
          /* best-effort vault backup restore */
        }
      }
      if (dbSwappedThisRun) {
        try {
          if (fs.existsSync(dbPath) && !fs.existsSync(stagedDb)) {
            fs.renameSync(dbPath, stagedDb)
          }
          if (result.dbBackup && fs.existsSync(result.dbBackup) && !fs.existsSync(dbPath)) {
            fs.renameSync(result.dbBackup, dbPath)
          }
          if (fs.existsSync(stagedDb)) {
            fs.rmSync(swappedMarker, { force: true })
          }
        } catch {
          /* 若回滚也失败,保留 swappedMarker 供下次启动走 resumingPartialSwap */
        }
      }
      throw swapErr
    }

    fs.rmSync(markerPath, { force: true })
    fs.rmSync(stagingDir, { recursive: true, force: true })
    return result
  } catch (err) {
    return { applied: false, error: String(err) }
  }
}
