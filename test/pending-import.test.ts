import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { applyPendingImport, mergeSettingsKeepSecrets, REDACTED } from '../src/main/core/pending-import'

/**
 * 导入归档 = 整库替换。这段逻辑会覆盖用户数据，2026-12-06 实测两个坑必须锁住：
 *  ① 归档把 key 打码成 [REDACTED]，整份替换后 LLM key 变成字面量；
 *  ② vault 目录过去是 rm -rf，本机 devlog/dispatch 直接没了。
 */

let dataDir: string
let stagingDir: string

const write = (file: string, body: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
}

function stage(opts: { db?: string | null; vault?: Record<string, string> | null; settings?: unknown }): void {
  if (opts.db !== null) write(path.join(stagingDir, 'memory.db'), opts.db ?? 'NEWDB')
  // 不传 = 用默认归档 vault;显式 null = 归档里没有 vault
  const vault = opts.vault === undefined ? { 'vault/index.md': 'archive vault' } : opts.vault
  for (const [rel, body] of Object.entries(vault ?? {})) {
    write(path.join(stagingDir, rel), body)
  }
  if (opts.settings !== undefined) write(path.join(stagingDir, 'settings.json'), JSON.stringify(opts.settings))
  write(path.join(dataDir, '.import-pending.json'), JSON.stringify({ stagingDir, from: 'x.msqlv' }))
}

const run = (): ReturnType<typeof applyPendingImport> =>
  applyPendingImport({ dataDir, dbPath: path.join(dataDir, 'memory.db'), vaultDir: path.join(dataDir, 'vault'), now: 1_700_000_000_000 })

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msql-import-'))
  stagingDir = path.join(dataDir, '.import-staging')
  fs.mkdirSync(stagingDir, { recursive: true })
})
afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true })
})

describe('没有待导入标记', () => {
  it('什么都不动', () => {
    write(path.join(dataDir, 'memory.db'), 'OLDDB')
    expect(run()).toEqual({ applied: false })
    expect(fs.readFileSync(path.join(dataDir, 'memory.db'), 'utf-8')).toBe('OLDDB')
  })
})

describe('替换库 / vault / 设置', () => {
  it('库整体替换,旧库改名留档,wal/shm 跟着旧库走', () => {
    write(path.join(dataDir, 'memory.db'), 'OLDDB')
    write(path.join(dataDir, 'memory.db-wal'), 'OLDWAL')
    write(path.join(dataDir, 'memory.db-shm'), 'OLDSHM')
    stage({ settings: { keep: 1 } })

    const r = run()
    expect(r.applied).toBe(true)
    expect(fs.readFileSync(path.join(dataDir, 'memory.db'), 'utf-8')).toBe('NEWDB')
    expect(r.dbBackup && fs.readFileSync(r.dbBackup, 'utf-8')).toBe('OLDDB')
    expect(fs.existsSync(path.join(dataDir, 'memory.db-wal'))).toBe(false)
    expect(fs.existsSync(path.join(dataDir, 'memory.db-shm'))).toBe(false)
    // 标记与 staging 清理干净
    expect(fs.existsSync(path.join(dataDir, '.import-pending.json'))).toBe(false)
    expect(fs.existsSync(stagingDir)).toBe(false)
  })

  it('vault 整体替换,但旧目录先改名留档(不再 rm -rf)', () => {
    write(path.join(dataDir, 'vault/devlog/project.md'), 'LOCAL DEVLOG')
    stage({})

    const r = run()
    expect(r.applied).toBe(true)
    expect(fs.readFileSync(path.join(dataDir, 'vault/index.md'), 'utf-8')).toBe('archive vault')
    expect(fs.existsSync(path.join(dataDir, 'vault/devlog/project.md'))).toBe(false)
    expect(r.vaultBackup).toBeTruthy()
    expect(fs.readFileSync(path.join(r.vaultBackup!, 'devlog/project.md'), 'utf-8')).toBe('LOCAL DEVLOG')
  })

  it('归档里打码的 key 保留本机值,其余设置以归档为准', () => {
    write(
      path.join(dataDir, 'settings.json'),
      JSON.stringify({
        'summarizer-llm:provider': 'none',
        'summarizer-llm:openaiKey': 'sk-local-real',
        'capture-zcode:sourceRoot': 'D:/local'
      })
    )
    stage({
      settings: {
        'summarizer-llm:provider': 'openai',
        'summarizer-llm:openaiKey': REDACTED,
        'capture-zcode:sourceRoot': 'E:/from-archive'
      }
    })

    const r = run()
    const s = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf-8')) as Record<string, string>
    expect(s['summarizer-llm:provider']).toBe('openai')
    expect(s['summarizer-llm:openaiKey']).toBe('sk-local-real')
    expect(s['capture-zcode:sourceRoot']).toBe('E:/from-archive')
    // 旧设置也留档
    expect(r.settingsBackup).toBeTruthy()
    const old = JSON.parse(fs.readFileSync(r.settingsBackup!, 'utf-8')) as Record<string, string>
    expect(old['summarizer-llm:provider']).toBe('none')
  })

  it('本机没有设置文件时,归档里的打码密钥被丢弃(不写 [REDACTED] 字面量)', () => {
    stage({ settings: { 'summarizer-llm:openaiKey': REDACTED } })
    const r = run()
    expect(r.applied).toBe(true)
    expect(r.settingsBackup).toBeUndefined()
    const s = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf-8')) as Record<string, string>
    // 新机器上没有可保留的 key:写回 [REDACTED] 会让 isLlmReady 误判「已配置」→ 每次调用 401
    expect(s['summarizer-llm:openaiKey']).toBeUndefined()
  })

  it('归档没有 vault 时不碰本机 vault', () => {
    write(path.join(dataDir, 'vault/devlog/a.md'), 'KEEP')
    stage({ vault: null })
    const r = run()
    expect(r.applied).toBe(true)
    expect(fs.readFileSync(path.join(dataDir, 'vault/devlog/a.md'), 'utf-8')).toBe('KEEP')
    expect(r.vaultBackup).toBeUndefined()
  })

  it('staging 里没有 memory.db 时保留标记等待重试,并返回明确错误', () => {
    write(path.join(dataDir, 'memory.db'), 'OLDDB')
    stage({ db: null })
    const r = run()
    expect(r.applied).toBe(false)
    expect(r.error).toMatch(/暂存库缺失/)
    expect(fs.readFileSync(path.join(dataDir, 'memory.db'), 'utf-8')).toBe('OLDDB')
    // 标记保留 = 下次启动重试;过去是「删标记 + 不报错」,这次导入无声消失
    expect(fs.existsSync(path.join(dataDir, '.import-pending.json'))).toBe(true)
  })

  it('再跑一次不会重复替换(标记已删)', () => {
    write(path.join(dataDir, 'memory.db'), 'OLDDB')
    stage({})
    expect(run().applied).toBe(true)
    expect(run()).toEqual({ applied: false })
  })
})

describe('设置合并的边界', () => {
  it('递归保留被打码的嵌套值;空串也算打码', () => {
    const merged = mergeSettingsKeepSecrets(
      { llm: { openaiKey: 'sk-local' }, plain: 'local' },
      { llm: { openaiKey: REDACTED, model: 'glm' }, plain: '', added: true }
    )
    expect(merged).toEqual({ llm: { openaiKey: 'sk-local', model: 'glm' }, plain: 'local', added: true })
  })

  it('打码值在本机没有可保留的值时被丢弃(不落 [REDACTED] 字面量)', () => {
    expect(mergeSettingsKeepSecrets({ k: '' }, { k: REDACTED })).toEqual({})
    expect(mergeSettingsKeepSecrets(null, { k: REDACTED })).toEqual({})
    // 非密钥字段照旧以归档为准
    expect(mergeSettingsKeepSecrets(null, { k: REDACTED, model: 'glm' })).toEqual({ model: 'glm' })
  })

  it('数组与非字符串值原样以归档为准', () => {
    expect(mergeSettingsKeepSecrets({ a: [1] }, { a: [2], n: 3, b: false })).toEqual({ a: [2], n: 3, b: false })
  })
})
