// SQLite 驱动适配：magpie 宿主是 Bun（bun:sqlite），单测跑在 Node 24
// （node:sqlite）。两边 API 接近，这里抹平差异，并补一个同步事务助手。
//
// 不引第三方原生模块：bun:sqlite / node:sqlite 都是内置的，插件装到哪都能跑。
async function loadDriver() {
  if (typeof Bun !== 'undefined') {
    const mod = await import('bun:sqlite')
    return { Database: mod.Database, bun: true }
  }
  const mod = await import('node:sqlite')
  return { Database: mod.DatabaseSync, bun: false }
}

/**
 * @param {string} file 数据库路径，或 ':memory:'
 * @param {{readonly?: boolean, busyTimeoutMs?: number}} [options]
 *   readonly 用于读别人（MemorySQL 应用）的库：不设 journal/synchronous/foreign_keys，
 *   也不写任何东西；busy_timeout 默认更短，锁住时尽快失败而不是把宿主卡住。
 */
export async function openDatabase(file, options = {}) {
  const readonly = options.readonly === true
  const { Database, bun } = await loadDriver()
  // bun:sqlite 只认 readonly/create 且会对拼错的键抛错，node:sqlite 用 readOnly。
  // Bun 1.4.2（magpie 打包的版本）打开读写库时必须带 SQLITE_OPEN_CREATE，
  // 传 {} 会报 "flags must include SQLITE_OPEN_READONLY or SQLITE_OPEN_READWRITE"。
  const db = new Database(
    file,
    readonly ? (bun ? { readonly: true } : { readOnly: true }) : bun ? { create: true } : {}
  )
  if (!readonly) db.exec('PRAGMA foreign_keys = ON')
  // magpie 的 app / CLI 宿主可能同时开着同一个库；写锁等 5 秒再报错。
  // 只读连接不该为了等锁把共享宿主卡住：默认 500ms。
  const busyTimeout = Number.isFinite(options.busyTimeoutMs)
    ? Math.max(0, Math.floor(options.busyTimeoutMs))
    : readonly
      ? 500
      : 5000
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeout}`)
  } catch {
    /* 极老 SQLite 没有这个 pragma */
  }
  if (!readonly && file !== ':memory:') {
    try {
      // 插件自己的库用 WAL；测试里要造 rollback-journal 的应用库时传 journalMode。
      if (typeof options.journalMode === 'string' && options.journalMode) {
        db.exec(`PRAGMA journal_mode = ${options.journalMode}`)
      } else {
        db.exec('PRAGMA journal_mode = WAL')
        db.exec('PRAGMA synchronous = NORMAL')
      }
    } catch {
      /* 某些文件系统不支持 WAL —— 退回默认 journal */
    }
  }
  return {
    exec: (sql) => db.exec(sql),
    prepare: (sql) => {
      const stmt = db.prepare(sql)
      return {
        run: (...params) => stmt.run(...params),
        get: (...params) => stmt.get(...params),
        all: (...params) => stmt.all(...params)
      }
    },
    /** 同步事务：fn 抛错则回滚 */
    tx: (fn) => {
      db.exec('BEGIN')
      try {
        const out = fn()
        db.exec('COMMIT')
        return out
      } catch (err) {
        try {
          db.exec('ROLLBACK')
        } catch {
          /* already rolled back */
        }
        throw err
      }
    },
    /**
     * 立即拿写锁的事务：多宿主共用一个库时用来串行化「读-判断-写」。
     * 用 BEGIN（deferred）读完再升级写会撞 BUSY_SNAPSHOT，busy_timeout 也等不到。
     */
    txImmediate: (fn) => {
      db.exec('BEGIN IMMEDIATE')
      try {
        const out = fn()
        db.exec('COMMIT')
        return out
      } catch (err) {
        try {
          db.exec('ROLLBACK')
        } catch {
          /* already rolled back */
        }
        throw err
      }
    },
    close: () => db.close()
  }
}
