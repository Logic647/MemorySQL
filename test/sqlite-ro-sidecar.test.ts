import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ForeignDbOpenError, openForeignDb } from '../src/main/core/sqlite-ro'

/**
 * 「只读 agent 的数据」不等于可以在人家目录里落文件。
 *
 * magpie 插件评审(#2378)要求插件读应用库时不在应用目录里创建 -wal/-shm;桌面端读
 * 各 agent 的库是同一条规矩。源库处于「有 -wal、没 -shm」时(agent 崩溃后的典型
 * 残留,或开了持久 WAL),SQLite 的只读直连仍会在**源目录**建出 -shm —— 实测复现
 * 后,这种状态改为直接走快照(拷到临时目录再读)。
 */
let root: string

const files = (dir: string): string[] => fs.readdirSync(dir).sort()

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'msql-sqlite-ro-'))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

/** 造一个 WAL 库并写入一行,把 db(+wal,shm 可选)拷进 target —— 模拟另一应用的库目录 */
function makeSource(target: string, opts: { withWal: boolean; withShm: boolean }): void {
  const live = path.join(root, 'live')
  fs.mkdirSync(live)
  const writer = new Database(path.join(live, 'state.db'))
  writer.pragma('journal_mode = WAL')
  writer.exec('CREATE TABLE t(x)')
  writer.exec('INSERT INTO t VALUES (42)')
  fs.mkdirSync(target)
  if (opts.withWal) fs.copyFileSync(path.join(live, 'state.db-wal'), path.join(target, 'state.db-wal'))
  if (opts.withShm) fs.copyFileSync(path.join(live, 'state.db-shm'), path.join(target, 'state.db-shm'))
  fs.copyFileSync(path.join(live, 'state.db'), path.join(target, 'state.db'))
  writer.close()
}

const readOne = (dbPath: string): number => {
  const { db, cleanup } = openForeignDb(dbPath)
  try {
    return (db.prepare('SELECT x FROM t').get() as { x: number }).x
  } finally {
    cleanup()
  }
}

describe('openForeignDb 不在源目录落文件', () => {
  it('(对照)裸 better-sqlite3 只读连接在「有 -wal 没 -shm」时确实会建出 -shm —— 保护不是多余的', () => {
    const target = path.join(root, 'target')
    makeSource(target, { withWal: true, withShm: false })
    expect(files(target)).toEqual(['state.db', 'state.db-wal'])

    const raw = new Database(path.join(target, 'state.db'), { readonly: true, fileMustExist: true })
    raw.prepare('SELECT x FROM t').get()
    raw.close()

    expect(files(target)).toContain('state.db-shm')
  })

  it('有 -wal 没 -shm:走快照读取,源目录文件集不变,数据照常读得到', () => {
    const target = path.join(root, 'target')
    makeSource(target, { withWal: true, withShm: false })

    expect(readOne(path.join(target, 'state.db'))).toBe(42)
    expect(files(target)).toEqual(['state.db', 'state.db-wal'])
  })

  it('wal 与 shm 都在(源应用正开着):直连读,不产生新文件', () => {
    const target = path.join(root, 'target')
    makeSource(target, { withWal: true, withShm: true })

    expect(readOne(path.join(target, 'state.db'))).toBe(42)
    // files() 按字典序:-shm 排在 -wal 前面
    expect(files(target)).toEqual(['state.db', 'state.db-shm', 'state.db-wal'])
  })

  it('干净关闭但文件头仍处于 WAL 模式(无 -wal 也无 -shm):走快照读取,不在源目录生成 -shm/-wal', () => {
    const target = path.join(root, 'wal-header-clean')
    fs.mkdirSync(target)
    const dbFile = path.join(target, 'state.db')
    const writer = new Database(dbFile)
    writer.pragma('journal_mode = WAL')
    writer.exec('CREATE TABLE t(x); INSERT INTO t VALUES (99);')
    writer.pragma('wal_checkpoint(TRUNCATE)')
    writer.close()
    // 干净关闭后 -wal/-shm 已被 SQLite 清理,但文件头 bytes 18/19 仍为 2(WAL)
    fs.rmSync(`${dbFile}-wal`, { force: true })
    fs.rmSync(`${dbFile}-shm`, { force: true })
    const header = fs.readFileSync(dbFile).subarray(0, 20)
    expect(header[18] === 2 || header[19] === 2).toBe(true)
    expect(files(target)).toEqual(['state.db'])

    expect(readOne(dbFile)).toBe(99)
    expect(files(target)).toEqual(['state.db'])
  })

  it('回滚日志模式(非 WAL 头、无 sidecar):直连读取且不落新文件', () => {
    const target = path.join(root, 'delete-mode')
    fs.mkdirSync(target)
    const dbFile = path.join(target, 'state.db')
    const writer = new Database(dbFile)
    writer.pragma('journal_mode = DELETE')
    writer.exec('CREATE TABLE t(x); INSERT INTO t VALUES (7);')
    writer.close()
    expect(files(target)).toEqual(['state.db'])

    expect(readOne(dbFile)).toBe(7)
    expect(files(target)).toEqual(['state.db'])
  })

  it('损坏的非 SQLite 文件抛 unopenable 且不泄漏文件句柄(Windows 下可立即删除)', () => {
    const badFile = path.join(root, 'corrupt.db')
    fs.writeFileSync(badFile, 'not a valid sqlite3 header at all')
    expect(() => openForeignDb(badFile)).toThrowError(ForeignDbOpenError)
    try {
      openForeignDb(badFile)
    } catch (e) {
      expect((e as ForeignDbOpenError).reason).toBe('unopenable')
    }
    // 句柄若未关闭,Windows 上 unlinkSync 会抛 EPERM/EBUSY
    expect(() => fs.unlinkSync(badFile)).not.toThrow()
  })

  it('不存在的路径抛 missing', () => {
    const missing = path.join(root, 'nope.db')
    try {
      openForeignDb(missing)
      expect.unreachable('should throw')
    } catch (e) {
      expect(e).toBeInstanceOf(ForeignDbOpenError)
      expect((e as ForeignDbOpenError).reason).toBe('missing')
    }
  })
})
