import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { app, dialog } from 'electron'
import Database from 'better-sqlite3'
import AdmZip from 'adm-zip'
import type { MemorySQLPlugin } from '../../main/core/plugin-host'
import { withinRoot } from '../../main/core/safe-path'

/**
 * Knowledge-base portability. The data dir (db + vault) is self-contained:
 * export = clean VACUUM INTO snapshot + vault zipped into one .msqlv file;
 * import = validate, stage, then swap files on next app start (no live-db
 * surgery), then relaunch.
 */
const MARKER = '.import-pending.json'

function isSecretSettingKey(k: string): boolean {
  return (
    /(?:api[_-]?key|(?:openai|anthropic)key|token|secret|password)$/i.test(k) &&
    !/hotkey$/i.test(k)
  )
}

export function scrubArchiveSettings(obj: Record<string, unknown>): void {
  for (const k of Object.keys(obj)) {
    const val = obj[k]
    if (isSecretSettingKey(k) && typeof val === 'string' && val) {
      obj[k] = '[REDACTED]'
    } else if (val && typeof val === 'object' && !Array.isArray(val)) {
      scrubArchiveSettings(val as Record<string, unknown>)
    }
  }
}

const plugin: MemorySQLPlugin = {
  manifest: {
    id: 'sync-archive',
    name: 'Sync: Archive (.msqlv)',
    version: '0.1.0'
  },

  init(ctx) {
    ctx.ipc.handle('export', (payload) => {
      const { dest } = (payload ?? {}) as { dest?: string }
      const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)
      // user-configurable via settings key `backupDir` (设置页可自定义)
      const backupDir = String(ctx.settings.get('backupDir', '') || '').trim()
      const baseDir = backupDir || path.join(ctx.env.dataDir, 'backups')
      const target = dest ?? path.join(baseDir, `MemorySQL-${stamp}.msqlv`)
      fs.mkdirSync(path.dirname(target), { recursive: true })

      // clean snapshot of the live db (WAL-consistent, no file juggling)
      const snapshot = path.join(os.tmpdir(), `memorysql-export-${Date.now()}.db`)
      ctx.db.sqlite.exec(`VACUUM INTO '${snapshot.replace(/'/g, "''")}'`)

      try {
        const zip = new AdmZip()
        zip.addFile(
          'manifest.json',
          JSON.stringify(
            {
              format: 'msqlv',
              version: 1,
              app: 'memorysql',
              exportedAt: new Date().toISOString(),
              includesSettings: true,
              // 整库备份的语义就是「原样带走」:会话与记忆是明文,redact 会把库
              // 改坏(导入后数据就不是备份时的样子了)。API key 已单独打码。
              plaintext: true,
              note: '归档包含完整会话与记忆明文(整库备份/迁移用);settings 里的 API key 已打码。分享给他人前请自行评估。'
            },
            null,
            2
          )
        )
        zip.addLocalFile(snapshot, '', 'memory.db')
        if (fs.existsSync(ctx.env.settingsPath)) {
          // the archive is meant for migration/sharing — API keys never leave
          // the machine (iron rule 2). Import keeps existing keys (summarizer-llm
          // already ignores empty/masked values), so redacting here is safe.
          const raw = fs.readFileSync(ctx.env.settingsPath, 'utf-8').replace(/^\uFEFF/, '')
          const settings = JSON.parse(raw) as Record<string, unknown>
          scrubArchiveSettings(settings)
          zip.addFile('settings.json', Buffer.from(JSON.stringify(settings, null, 2), 'utf-8'))
        }
        if (fs.existsSync(ctx.env.vaultDir)) zip.addLocalFolder(ctx.env.vaultDir, 'vault')
        zip.writeZip(target)
      } finally {
        fs.rmSync(snapshot, { force: true })
      }
      const bytes = fs.statSync(target).size
      ctx.log.info(`archive exported -> ${target} (${(bytes / 1024 / 1024).toFixed(1)} MB)`)
      return { path: target, bytes }
    })

    ctx.ipc.handle('import', async (payload) => {
      const { src } = (payload ?? {}) as { src?: string }
      let archivePath = src
      if (!archivePath) {
        const { canceled, filePaths } = await dialog.showOpenDialog({
          title: '导入知识库归档(.msqlv)',
          filters: [{ name: 'MemorySQL 归档', extensions: ['msqlv', 'zip'] }],
          properties: ['openFile']
        })
        if (canceled || filePaths.length === 0) return { relaunched: false, reason: 'canceled' }
        archivePath = filePaths[0]
      }

      const zip = new AdmZip(archivePath)
      const manifestEntry = zip.getEntry('manifest.json')
      const dbEntry = zip.getEntry('memory.db')
      if (!dbEntry) throw new Error('归档缺少 memory.db')
      if (!manifestEntry) throw new Error('归档缺少 manifest.json(不是 MemorySQL 导出的包)')
      {
        const manifest = JSON.parse(manifestEntry.getData().toString('utf-8')) as { format?: string }
        if (manifest.format !== 'msqlv') throw new Error('manifest.format 不是 msqlv')
      }

      // stage next to the data dir; the boot path swaps files after relaunch.
      // staging 必须先建:校验库要落在 dataDir 同一侧 —— 校验库若写进 os.tmpdir()
      // (Linux 上是独立 tmpfs),之后的 renameSync 会 EXDEV(跨设备不允许 rename)。
      const staging = path.join(ctx.env.dataDir, '.import-staging')
      fs.rmSync(staging, { recursive: true, force: true })
      fs.mkdirSync(staging, { recursive: true })

      // validate before touching anything live
      const checkDb = path.join(staging, `.import-check-${Date.now()}.db`)
      fs.writeFileSync(checkDb, dbEntry.getData())
      let check: Database.Database | null = null
      try {
        check = new Database(checkDb, { readonly: true, fileMustExist: true })
        const n = (
          check
            .prepare(
              "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('sessions','memories','schema_migrations')"
            )
            .get() as { n: number }
        ).n
        if (n < 3) throw new Error('不是 MemorySQL 数据库(缺核心表)')
      } catch (err) {
        // 校验失败:关库、别把半个 staging 留在数据目录里
        try {
          check?.close()
        } catch {
          /* 已关 */
        }
        fs.rmSync(staging, { recursive: true, force: true })
        throw err
      }
      check.close()

      try {
        // 同目录 rename:同设备,保持原子性
        fs.renameSync(checkDb, path.join(staging, 'memory.db'))
        const settingsEntry = zip.getEntry('settings.json')
        if (settingsEntry) {
          fs.writeFileSync(path.join(staging, 'settings.json'), settingsEntry.getData())
        }
        const stagedVaultRoot = path.join(staging, 'vault')
        for (const entry of zip.getEntries()) {
          if (entry.isDirectory) continue
          const rawName = entry.entryName.replace(/\\/g, '/')
          if (!rawName.startsWith('vault/')) continue
          if (rawName.includes('\0')) {
            throw new Error(`归档路径包含非法字符: ${entry.entryName}`)
          }
          const rel = path.posix.normalize(rawName)
          if (!rel.startsWith('vault/') || rel.startsWith('vault/..') || rel === 'vault') {
            throw new Error(`归档文件路径越界: ${entry.entryName}`)
          }
          const dest = withinRoot(stagedVaultRoot, path.join(staging, rel), '归档文件')
          fs.mkdirSync(path.dirname(dest), { recursive: true })
          fs.writeFileSync(dest, entry.getData())
        }
        fs.writeFileSync(
          path.join(ctx.env.dataDir, MARKER),
          JSON.stringify({ stagingDir: staging, from: archivePath }),
          'utf-8'
        )
      } catch (err) {
        fs.rmSync(staging, { recursive: true, force: true })
        throw err
      }

      ctx.log.info(`import staged from ${archivePath} — relaunching`)
      try {
        if (ctx.db.close) ctx.db.close()
        else ctx.db.sqlite?.close()
      } catch {
        /* ignore */
      }
      app.relaunch()
      app.exit(0)
      return { relaunched: true }
    })
  }
}

export default plugin
