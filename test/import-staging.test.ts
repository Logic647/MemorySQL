import AdmZip from 'adm-zip'
import Database from 'better-sqlite3'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 导入归档的 staging 语义。回归背景(Linux 真机):校验库曾写进 os.tmpdir()
 * (tmpfs,独立设备),再 renameSync 到 dataDir/.import-staging → EXDEV
 * cross-device link not permitted。Windows 上 tmp 与数据目录同盘,永远踩不到。
 * 结构性回归:校验库必须落在 staging(数据目录一侧),os.tmpdir() 不再出现
 * memorysql-import-check-*;校验失败时 staging 整个清掉,不留半个。
 */

vi.mock('electron', () => ({
  app: {
    relaunch: () => {},
    // handler 走到最后会 relaunch + exit;抛错截停测试进程,充当成功信号
    exit: () => {
      throw new Error('exit called')
    },
    getVersion: () => '0.0.0-test'
  },
  dialog: {
    async showOpenDialog() {
      return { canceled: true, filePaths: [] }
    }
  }
}))

const tmps: string[] = []
let dataDir: string
let vaultDir: string
let archiveBuf: AdmZip
let handlers: Record<string, (payload: unknown) => unknown>

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msql-data-'))
  vaultDir = path.join(dataDir, 'vault')
  fs.mkdirSync(vaultDir, { recursive: true })
  tmps.push(dataDir)

  // 造一个最小合法归档:manifest + 含核心表的 memory.db
  const db = new Database(path.join(dataDir, 'seed.db'))
  db.exec(
    'CREATE TABLE sessions (id INTEGER PRIMARY KEY); CREATE TABLE memories (id INTEGER PRIMARY KEY); CREATE TABLE schema_migrations (version INTEGER)'
  )
  db.close()
  archiveBuf = new AdmZip()
  archiveBuf.addFile('manifest.json', Buffer.from(JSON.stringify({ format: 'msqlv', version: 1 })))
  archiveBuf.addLocalFile(path.join(dataDir, 'seed.db'), '', 'memory.db')

  handlers = {}
  const mod = (await import('../src/plugins/sync-archive/index.ts')).default
  mod.init({
    env: {
      dataDir,
      vaultDir,
      dbPath: path.join(dataDir, 'memory.db'),
      settingsPath: path.join(dataDir, 'settings.json')
    },
    db: { sqlite: null as never },
    ipc: { handle: (name: string, h: (p: unknown) => unknown) => (handlers[name] = h) },
    log: { info: () => {}, error: () => {} }
  } as never)
})

afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { force: true, recursive: true })
})

describe('sync-archive 导入 staging(EXDEV 回归)', () => {
  it('校验库落在 staging 内,os.tmpdir() 不出现 memorysql-import-check-*', async () => {
    const zipPath = path.join(dataDir, 'fixture.msqlv')
    archiveBuf.writeZip(zipPath)
    // handler 走到最后会 app.relaunch() + app.exit(0);mock 的 exit 抛错截停流程,
    // 这个 reject 恰是「staging 成功走完」的信号
    await expect(handlers['import']({ src: zipPath })).rejects.toThrow('exit called')
    const staging = path.join(dataDir, '.import-staging')
    expect(fs.existsSync(path.join(staging, 'memory.db'))).toBe(true)
    // 同设备内 rename:staging 的中间产物已被改名成 memory.db
    const leftovers = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('memorysql-import-check-'))
    expect(leftovers, 'tmp 里不应再有校验库(旧实现跨设备 rename 的源头)').toEqual([])
    // marker 已写,boot 侧换装流程能看到它
    expect(fs.existsSync(path.join(dataDir, '.import-pending.json'))).toBe(true)
  })

  it('坏库(缺核心表)→ 整个 staging 清掉,数据目录不留半个目录', async () => {
    const bad = new AdmZip()
    bad.addFile('manifest.json', Buffer.from(JSON.stringify({ format: 'msqlv', version: 1 })))
    bad.addFile('memory.db', Buffer.from('not a sqlite db'))
    const zipPath = path.join(dataDir, 'bad.msqlv')
    bad.writeZip(zipPath)
    await expect(handlers['import']({ src: zipPath })).rejects.toThrow()
    expect(fs.existsSync(path.join(dataDir, '.import-staging'))).toBe(false)
  })

  it('拦截归档内路径穿越(vault/../memory.db 等 Zip Slip),不覆盖校验库且清理 staging', async () => {
    // 用手工构造或改写 entryName 模拟恶意归档条目 `vault/../memory.db`
    archiveBuf.addFile('vault/placeholder.md', Buffer.from('evil payload'))
    const evilEntry = archiveBuf.getEntry('vault/placeholder.md')!
    evilEntry.entryName = 'vault/../memory.db'
    const zipPath = path.join(dataDir, 'zipslip.msqlv')
    archiveBuf.writeZip(zipPath)

    await expect(handlers['import']({ src: zipPath })).rejects.toThrow(/越界/)
    expect(fs.existsSync(path.join(dataDir, '.import-staging'))).toBe(false)
    expect(fs.existsSync(path.join(dataDir, '.import-pending.json'))).toBe(false)
  })

  it('导出归档 scrub 只脱敏真实凭据键,不误伤 spotlight:hotkey', async () => {
    const { scrubArchiveSettings } = await import('../src/plugins/sync-archive/index.ts')
    const sample: Record<string, unknown> = {
      'spotlight:hotkey': 'Alt+Shift+M',
      'summarizer-llm:openaiKey': 'sk-real-123',
      'summarizer-llm:anthropicKey': 'ant-real-456',
      'custom:api_key': 'k1',
      'custom:accessToken': 't1',
      'custom:clientSecret': 's1',
      'custom:dbPassword': 'p1',
      'ui:sortKey': 'updated_at'
    }
    scrubArchiveSettings(sample)
    expect(sample['spotlight:hotkey']).toBe('Alt+Shift+M')
    expect(sample['ui:sortKey']).toBe('updated_at')
    expect(sample['summarizer-llm:openaiKey']).toBe('[REDACTED]')
    expect(sample['summarizer-llm:anthropicKey']).toBe('[REDACTED]')
    expect(sample['custom:api_key']).toBe('[REDACTED]')
    expect(sample['custom:accessToken']).toBe('[REDACTED]')
    expect(sample['custom:clientSecret']).toBe('[REDACTED]')
    expect(sample['custom:dbPassword']).toBe('[REDACTED]')
  })

  it('applyPendingImport:半程崩溃后(stagedDb 已换入且留有 .db-swapped / pre-import 备份)下次启动能续接完成而不卡死', async () => {
    const { applyPendingImport } = await import('../src/main/core/pending-import.ts')
    const simDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msql-partial-swap-'))
    tmps.push(simDir)
    const staging = path.join(simDir, '.import-staging')
    fs.mkdirSync(path.join(staging, 'vault'), { recursive: true })
    // 模拟上次启动已把 stagedDb 换到 memory.db,留下 pre-import 备份与 .db-swapped,但 vault 尚未换完
    fs.writeFileSync(path.join(simDir, 'memory.db.pre-import-100'), 'OLDDB')
    fs.writeFileSync(path.join(simDir, 'memory.db'), 'NEWDB')
    fs.writeFileSync(path.join(staging, '.db-swapped'), path.join(simDir, 'memory.db.pre-import-100'))
    fs.writeFileSync(path.join(staging, 'vault', 'note.md'), 'NEWVAULT')
    fs.writeFileSync(
      path.join(simDir, '.import-pending.json'),
      JSON.stringify({ stagingDir: staging, from: 'x.msqlv' })
    )

    const res = applyPendingImport({
      dataDir: simDir,
      dbPath: path.join(simDir, 'memory.db'),
      vaultDir: path.join(simDir, 'vault'),
      now: 200
    })
    expect(res.applied).toBe(true)
    expect(fs.readFileSync(path.join(simDir, 'memory.db'), 'utf-8')).toBe('NEWDB')
    expect(fs.readFileSync(path.join(simDir, 'vault', 'note.md'), 'utf-8')).toBe('NEWVAULT')
    expect(fs.existsSync(path.join(simDir, '.import-pending.json'))).toBe(false)
    expect(fs.existsSync(staging)).toBe(false)
  })

  it('applyPendingImport:vault 换装抛错时回滚 dbBackup -> dbPath 与 stagedDb,不让标记卡死', async () => {
    const { applyPendingImport } = await import('../src/main/core/pending-import.ts')
    const simDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msql-rollback-swap-'))
    tmps.push(simDir)
    const staging = path.join(simDir, '.import-staging')
    fs.mkdirSync(path.join(staging, 'vault'), { recursive: true })
    fs.mkdirSync(path.join(simDir, 'vault'), { recursive: true })
    fs.writeFileSync(path.join(simDir, 'memory.db'), 'OLDDB')
    fs.writeFileSync(path.join(staging, 'memory.db'), 'NEWDB')
    fs.writeFileSync(path.join(staging, 'vault', 'doc.md'), 'NEWVAULT')
    fs.writeFileSync(
      path.join(simDir, '.import-pending.json'),
      JSON.stringify({ stagingDir: staging, from: 'x.msqlv' })
    )

    const origRename = fs.renameSync
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation(((oldP: fs.PathLike, newP: fs.PathLike) => {
      if (String(oldP) === path.join(staging, 'vault')) {
        throw Object.assign(new Error('EBUSY vault locked'), { code: 'EBUSY' })
      }
      return origRename(oldP, newP)
    }) as typeof fs.renameSync)

    const failed = applyPendingImport({
      dataDir: simDir,
      dbPath: path.join(simDir, 'memory.db'),
      vaultDir: path.join(simDir, 'vault'),
      now: 300
    })
    spy.mockRestore()

    expect(failed.applied).toBe(false)
    expect(failed.error).toMatch(/EBUSY/)
    // 回滚后:原库 OLDDB 恢复,stagedDb 也退回 staging,下次启动可正常完成导入
    expect(fs.readFileSync(path.join(simDir, 'memory.db'), 'utf-8')).toBe('OLDDB')
    expect(fs.existsSync(path.join(staging, 'memory.db'))).toBe(true)

    const retried = applyPendingImport({
      dataDir: simDir,
      dbPath: path.join(simDir, 'memory.db'),
      vaultDir: path.join(simDir, 'vault'),
      now: 301
    })
    expect(retried.applied).toBe(true)
    expect(fs.readFileSync(path.join(simDir, 'memory.db'), 'utf-8')).toBe('NEWDB')
  })
})
