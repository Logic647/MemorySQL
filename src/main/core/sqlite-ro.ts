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

function openReadonly(file: string): Database.Database {
  const db = new Database(file, { readonly: true, fileMustExist: true })
  db.pragma('busy_timeout = 3000')
  // 读一下 sqlite_master:只建连接不读页的话,损坏/半写状态要到后面才暴露
  db.prepare('SELECT COUNT(*) FROM sqlite_master').get()
  const check = db.pragma('quick_check') as Array<{ quick_check: string }>
  if (!check.every((r) => r.quick_check === 'ok')) {
    db.close()
    throw new Error(`quick_check failed: ${check.map((r) => r.quick_check).join('; ')}`)
  }
  return db
}

/**
 * Open another application's SQLite database read-only without disturbing it:
 * try a direct readonly connection (works under WAL concurrency); on any
 * failure fall back to a temp snapshot of db+wal+shm, which is always
 * removed afterwards.
 *
 * 失败原因必须可判别:调用方过去把「文件不存在」和「文件在但打不开」一起吞成
 * 「没有会话」,于是库被锁/写坏时捕获静默失效、健康度还是绿的。
 */
export function openForeignDb(dbPath: string): { db: Database.Database; cleanup: () => void } {
  if (!fs.existsSync(dbPath)) throw new ForeignDbOpenError('missing', dbPath)
  let directErr: unknown
  /**
   * 只读直连有一个不声张的副作用:源库处于「有 -wal、没 -shm」时(agent 崩溃后的
   * 典型残留,或开了持久 WAL),SQLite 仍会在**源目录**里建出 -shm(实测,见
   * test/sqlite-ro-sidecar.test.ts)。「只读 agent 的数据」不该往人家目录里写文件,
   * 这种状态直接走快照路径。wal+shm 都在(源应用正开着)或已 checkpoint 干净时,
   * 直连不落任何文件,照旧优先。
   */
  const directIsSideEffectFree = !fs.existsSync(`${dbPath}-wal`) || fs.existsSync(`${dbPath}-shm`)
  if (directIsSideEffectFree) {
    try {
      const db = openReadonly(dbPath)
      return { db, cleanup: () => db.close() }
    } catch (err) {
      directErr = err
    }
  }

  // 快照重试:三次 copyFileSync 不是原子快照,源库正被写入时可能拷出半写状态
  // (或 shm 比 wal 新导致只读连接无法恢复)。quick_check 不过就重拷。
  let lastErr: unknown = directErr
  for (let attempt = 0; attempt < 2; attempt++) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memorysql-foreign-'))
    try {
      for (const suffix of ['', '-wal', '-shm']) {
        const src = `${dbPath}${suffix}`
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(tmpDir, `state.db${suffix}`))
      }
      const db = openReadonly(path.join(tmpDir, 'state.db'))
      return {
        db,
        cleanup: () => {
          try {
            db.close()
          } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true })
          }
        }
      }
    } catch (err) {
      lastErr = err
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }
  throw new ForeignDbOpenError('unopenable', dbPath, lastErr)
}
