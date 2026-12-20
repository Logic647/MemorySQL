import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'

/** 外部库打不开的两种原因:文件不存在,或文件在但打不开(被锁/写坏/快照撕裂)。 */
export type ForeignDbFailure = 'missing' | 'unopenable'

export class ForeignDbOpenError extends Error {
  constructor(
    readonly reason: ForeignDbFailure,
    readonly dbPath: string,
    readonly cause?: unknown
  ) {
    super(
      reason === 'missing'
        ? `外部库不存在: ${dbPath}`
        : `外部库存在但打不开(${dbPath}): ${String(cause instanceof Error ? cause.message : cause ?? '未知错误')}`
    )
    this.name = 'ForeignDbOpenError'
  }
}

/**
 * 检查 SQLite 文件头偏移 18–19(writeFormat / readFormat):值为 2 表示 WAL 模式。
 * 当库头处于 WAL 模式而目录里缺 `-shm`(即使已经干净关闭也没有 `-wal`)时,
 * SQLite 打开只读连接仍会在源目录创建 `-shm`/`-wal` —— 这种情况必须走快照。
 */
function hasWalHeaderFlag(dbPath: string): boolean {
  let fd: number | null = null
  try {
    fd = fs.openSync(dbPath, 'r')
    const buf = Buffer.alloc(20)
    const n = fs.readSync(fd, buf, 0, 20, 0)
    if (n < 20) return false
    return buf[18] === 2 || buf[19] === 2
  } catch {
    // 无法读文件头时按不安全处理,交给快照分支统一处理/报错
    return true
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}

function openReadonly(file: string, checkIntegrity: boolean): Database.Database {
  const db = new Database(file, { readonly: true, fileMustExist: true })
  try {
    db.pragma('busy_timeout = 3000')
    // 读一下 sqlite_master:只建连接不读页的话,损坏/半写状态要到后面才暴露
    db.prepare('SELECT COUNT(*) FROM sqlite_master').get()
    if (checkIntegrity) {
      // 仅对非原子的临时快照做 quick_check(1),避免对 130MB 级外部直连库做全表页扫描阻塞主线程
      const check = db.pragma('quick_check(1)') as Array<Record<string, unknown>>
      const messages = check.map((r) => String(r.quick_check ?? Object.values(r)[0] ?? ''))
      if (!messages.every((m) => m === 'ok')) {
        throw new Error(`quick_check failed: ${messages.join('; ')}`)
      }
    }
    return db
  } catch (err) {
    try {
      db.close()
    } catch {
      /* ignore close error */
    }
    throw err
  }
}

function safeRmTmpDir(tmpDir: string): void {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  } catch {
    /* Windows 下偶发 EBUSY 不得中断重试或崩溃 */
  }
}

/**
 * Open another application's SQLite database read-only without disturbing it:
 * try a direct readonly connection ONLY when guaranteed side-effect-free;
 * otherwise or on failure fall back to a temp snapshot of db+wal+shm, which
 * is always removed afterwards.
 *
 * 失败原因必须可判别:调用方过去把「文件不存在」和「文件在但打不开」一起吞成
 * 「没有会话」,于是库被锁/写坏时捕获静默失效、健康度还是绿的。
 */
export function openForeignDb(dbPath: string): { db: Database.Database; cleanup: () => void } {
  if (!fs.existsSync(dbPath)) throw new ForeignDbOpenError('missing', dbPath)
  let directErr: unknown
  /**
   * 只读直连无副作用的充要条件:
   *  - 库头非 WAL 且无 -wal(传统回滚日志模式),或
   *  - -wal 与 -shm 同时存在(源应用正以 WAL 模式运行)。
   * 只要库头带 WAL 标记(bytes 18/19 === 2)或存在孤立 -wal 而缺 -shm,SQLite 打开连接就会在
   * 外部 agent 目录落盘 -shm/-wal,一律改走临时快照。
   */
  const hasWal = fs.existsSync(`${dbPath}-wal`)
  const hasShm = fs.existsSync(`${dbPath}-shm`)
  const walModeInHeader = hasWalHeaderFlag(dbPath)
  const directIsSideEffectFree = (!walModeInHeader && !hasWal) || (hasWal && hasShm)
  if (directIsSideEffectFree) {
    try {
      const db = openReadonly(dbPath, false)
      return { db, cleanup: () => db.close() }
    } catch (err) {
      directErr = err
    }
  }

  // 快照重试:三次 copyFileSync 不是原子快照,源库正被写入时可能拷出半写状态
  // (或 shm 比 wal 新导致只读连接无法恢复)。quick_check(1) 不过就重拷。
  let lastErr: unknown = directErr
  for (let attempt = 0; attempt < 2; attempt++) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memorysql-foreign-'))
    try {
      for (const suffix of ['', '-wal', '-shm']) {
        const src = `${dbPath}${suffix}`
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(tmpDir, `state.db${suffix}`))
      }
      const db = openReadonly(path.join(tmpDir, 'state.db'), true)
      return {
        db,
        cleanup: () => {
          try {
            db.close()
          } finally {
            safeRmTmpDir(tmpDir)
          }
        }
      }
    } catch (err) {
      lastErr = err
      safeRmTmpDir(tmpDir)
    }
  }
  throw new ForeignDbOpenError('unopenable', dbPath, lastErr)
}
