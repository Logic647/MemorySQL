import Database from 'better-sqlite3'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Worker } from 'node:worker_threads'
import { getLoadablePath } from 'sqlite-vec'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventBus } from '../src/main/core/event-bus'
import type { PluginContext } from '../src/main/core/plugin-host'
import { canonicalProjectPath, projectPathKey } from '../src/shared/project-path'
import coreSchemaPlugin from '../src/plugins/core-schema/index'
import { createIngestService } from '../src/plugins/core-schema/ingest'
import { createMcpTools } from '../src/plugins/core-schema/mcp-tools'
import { CORE_MIGRATIONS } from '../src/plugins/core-schema/migrations'
import { normalizeProjects } from '../src/plugins/core-schema/project-merge'
import { createSearchService } from '../src/plugins/core-schema/search'
import importChatPlugin, { parseConversation } from '../src/plugins/import-chat/index'
import devlogPlugin, { safeDevlogFileStem } from '../src/plugins/project-devlog/index'
import { buildRulesDigest } from '../src/plugins/project-digest/digest'
import digestPlugin, { safeVaultFileStem } from '../src/plugins/project-digest/index'
import { DIGEST_MIGRATIONS } from '../src/plugins/project-digest/migrations'
import { createSemanticCore } from '../src/plugins/semantic-search/core'
import { createEmbedClient } from '../src/plugins/semantic-search/embed-client'
import { markSessionSimilarity } from '../src/plugins/semantic-search/index'
import syncFolderPlugin from '../src/plugins/sync-folder/index'
import { mergeBundle, type SyncBundle } from '../src/plugins/sync-folder/sync-merge'
import summarizerLlmPlugin, {
  LLM_DEFAULTS,
  openaiCompatRequest,
  parseLlmResponse,
  readLlmReply
} from '../src/plugins/summarizer-llm/index'

function makeDb(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  for (const m of CORE_MIGRATIONS) db.exec(m.up)
  return db
}

// ---------------------------------------------------------------------------
// 1. Cross-OS project-path & sync-folder
// ---------------------------------------------------------------------------

describe('1. project-path 跨平台按路径语法分派 (P1-14b)', () => {
  it('即使在 Windows 上也保留单斜杠 POSIX 路径 (/Users/dev/app)', () => {
    expect(canonicalProjectPath('/Users/dev/app/')).toBe('/Users/dev/app')
    expect(canonicalProjectPath('/home//dev/app')).toBe('/home/dev/app')
    expect(canonicalProjectPath('/')).toBe('/')
    // POSIX 路径比较键保持大小写敏感
    expect(projectPathKey('/Users/dev/App')).not.toBe(projectPathKey('/Users/dev/app'))
  })

  it('Windows 盘符与 UNC 路径在任意平台上统一分隔符并忽略大小写', () => {
    expect(canonicalProjectPath('h:/桌面/MemorySQL/')).toBe('H:\\桌面\\MemorySQL')
    expect(canonicalProjectPath('c:/')).toBe('C:\\')
    expect(canonicalProjectPath('\\\\Server\\Share\\Repo/')).toBe('\\\\Server\\Share\\Repo')
    expect(projectPathKey('H:\\桌面\\MemorySQL')).toBe(projectPathKey('h:/桌面/memorysql'))
    expect(projectPathKey('\\\\Server\\Share\\Repo')).toBe(projectPathKey('\\\\server\\share\\repo'))
  })
})

describe('2. sync-folder & sync-merge 修复 (P1-14c & P2-14)', () => {
  const tmpDirs: string[] = []
  afterEach(() => {
    for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
  })

  it('跨系统同步 POSIX 路径与已软删同路径项目不会炸 UNIQUE 约束,且恢复 meta 与孤儿子代理', () => {
    const db = makeDb()
    // 本地已有同路径但 deleted=1 的项目行:过去记忆兜底建项目会炸 UNIQUE constraint failed: projects.path
    const softDeletedProjId = Number(
      db
        .prepare(`INSERT INTO projects (path, name, updated_at, device_id, deleted) VALUES (?, ?, 100, 'local', 1)`)
        .run('H:\\work\\legacy', 'legacy')
        .lastInsertRowid
    )

    // 第 1 包:带来 macOS POSIX 项目 + 子代理会话(父会话尚未同步)+ 带 meta 的消息 + 指向已软删项目的记忆
    const b1: SyncBundle = {
      device: 'mac-peer',
      exportedAt: 2000,
      since: 0,
      projects: [{ path: '/Users/dev/mac-app/', name: 'mac-app', tech_stack: 'TS', updated_at: 2000 }],
      sessions: [
        {
          agent_type: 'claudecode',
          external_id: 'child-1',
          cwd: '/Users/dev/mac-app/',
          started_at: 100,
          ended_at: 120,
          title: '子代理任务',
          summary: '',
          content_hash: 'hc1',
          message_count: 1,
          tool_call_count: 1,
          updated_at: 2000,
          project_path: '/Users/dev/mac-app/',
          is_subagent: 1,
          parent_external_id: 'parent-1'
        }
      ],
      messages: [
        {
          session_key: 'claudecode\u0000child-1',
          seq: 0,
          role: 'tool',
          content: 'read file',
          ts: 110,
          tool_name: 'Read',
          meta: '{"path":"a.ts"}'
        }
      ],
      memories: [
        {
          kind: 'fact',
          content: 'legacy 项目已软删但记忆仍在同步包里',
          source: 'manual',
          updated_at: 2000,
          device_id: 'mac-peer',
          scope: 'project',
          status: 'active',
          locked: 0,
          project_path: 'h:/work/legacy',
          project_name: 'legacy'
        }
      ]
    }
    const r1 = mergeBundle(db, b1)
    expect(r1.projectsAdded).toBe(1) // 只新增 mac-app,legacy 复用已软删行而不炸
    expect(r1.sessionsAdded).toBe(1)
    expect(r1.memoriesAdded).toBe(1)

    const macProj = db.prepare(`SELECT id, path FROM projects WHERE name = 'mac-app'`).get() as {
      id: number
      path: string
    }
    expect(macProj.path).toBe('/Users/dev/mac-app')

    const mem = db
      .prepare(`SELECT project_id, scope FROM memories WHERE content LIKE 'legacy 项目%'`)
      .get() as { project_id: number; scope: string }
    expect(mem).toEqual({ project_id: softDeletedProjId, scope: 'project' })

    const msg = db.prepare(`SELECT meta FROM session_messages WHERE tool_name = 'Read'`).get() as {
      meta: string | null
    }
    expect(msg.meta).toBe('{"path":"a.ts"}')

    // 第 2 包:父会话稍后才到达 —— 全局孤儿子代理对账应把第 1 包里的 child-1 挂上 parent_session_id
    const b2: SyncBundle = {
      device: 'mac-peer',
      exportedAt: 3000,
      since: 2000,
      projects: [],
      sessions: [
        {
          agent_type: 'claudecode',
          external_id: 'parent-1',
          cwd: '/Users/dev/mac-app',
          started_at: 90,
          ended_at: 150,
          title: '父会话',
          summary: '',
          content_hash: 'hp1',
          message_count: 1,
          tool_call_count: 0,
          updated_at: 3000,
          project_path: '/Users/dev/mac-app',
          is_subagent: 0,
          parent_external_id: null
        }
      ],
      messages: [],
      memories: []
    }
    mergeBundle(db, b2)
    const parent = db.prepare(`SELECT id FROM sessions WHERE external_id = 'parent-1'`).get() as { id: number }
    const child = db
      .prepare(`SELECT parent_session_id, project_id, cwd FROM sessions WHERE external_id = 'child-1'`)
      .get() as { parent_session_id: number; project_id: number; cwd: string }
    expect(child.parent_session_id).toBe(parent.id)
    expect(child.project_id).toBe(macProj.id)
    expect(child.cwd).toBe('/Users/dev/mac-app')
    db.close()
  })

  it('超过 2000 个同步包时记录 peerFloor 水位,不再每轮重读旧包 (conveyor belt 修复)', () => {
    const db = makeDb()
    const syncDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msql-sync-floor-'))
    tmpDirs.push(syncDir)

    const peerDir = path.join(syncDir, 'memorysql-sync', 'dev-peer')
    fs.mkdirSync(peerDir, { recursive: true })
    const emptyBundle = JSON.stringify({
      device: 'dev-peer',
      exportedAt: 1000,
      since: 0,
      sessions: [],
      messages: [],
      memories: [],
      projects: []
    })
    for (let i = 1; i <= 2005; i++) {
      fs.writeFileSync(path.join(peerDir, `bundle-${1_700_000_000_000 + i}.json`), emptyBundle, 'utf-8')
    }

    const settings = new Map<string, unknown>([
      ['folder', syncDir],
      ['plaintextAck', true]
    ])
    const handlers = new Map<string, (p?: unknown) => unknown>()
    syncFolderPlugin.init({
      id: 'sync-folder',
      log: { info: () => {}, warn: () => {}, error: () => {} },
      env: {} as PluginContext['env'],
      db: { migrate: () => {}, sqlite: db },
      settings: {
        get: <T,>(k: string, d: T): T => (settings.has(k) ? (settings.get(k) as T) : d),
        set: (k: string, v: unknown) => {
          settings.set(k, v)
        }
      },
      events: new EventBus(),
      ipc: {
        handle: (n, h) => handlers.set(n, h),
        call: async () => undefined
      },
      mcp: { registerTool: () => {}, list: () => [] },
      watcher: { watch: () => () => {} },
      summarizer: { registerProvider: () => {}, pickActive: () => null },
      services: {
        provide: () => {},
        use: (name: string) => {
          if (name === 'device-id') return { get: () => 'dev-self' }
          throw new Error(`unexpected service ${name}`)
        }
      }
    } as PluginContext)

    const first = handlers.get('syncNow')!() as { filesPulled: number }
    expect(first.filesPulled).toBe(2005)
    expect((settings.get('importedFiles') as string[]).length).toBe(2000)
    expect((settings.get('peerFloor') as Record<string, string>)['dev-peer']).toBe(
      `bundle-${1_700_000_000_005}.json`
    )

    // 第二次同步:被裁剪掉的前 5 个包通过 peerFloor 直接跳过,不再重读磁盘
    const readSpy = vi.spyOn(fs, 'readFileSync')
    const second = handlers.get('syncNow')!() as { filesPulled: number }
    expect(second.filesPulled).toBe(0)
    expect(readSpy).not.toHaveBeenCalled()
    readSpy.mockRestore()
    db.close()
  })
})

// ---------------------------------------------------------------------------
// 2 & 3. project-digest & project-devlog
// ---------------------------------------------------------------------------

describe('3. project-digest 排序、队列去重、降级文案与安全文件名 (P1-12, P2-19, P3-8)', () => {
  const tmpDirs: string[] = []
  afterEach(() => {
    void digestPlugin.stop?.()
    vi.restoreAllMocks()
    for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
  })

  it('同毫秒多轮总结按 created_at DESC, id DESC 取最后一轮;init 重置遗留 running;queue/runNow 防重', async () => {
    const db = makeDb()
    for (const m of DIGEST_MIGRATIONS) db.exec(m.up)
    const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msql-digest-fix-'))
    tmpDirs.push(vaultDir)

    db.prepare(`INSERT INTO projects (id, path, name, updated_at) VALUES (1, 'C:\\p1', 'CON.', 1)`).run()
    db.prepare(`INSERT INTO projects (id, path, name, updated_at) VALUES (2, 'C:\\p2', 'sub-only', 1)`).run()
    // 遗留的 running 行
    db.prepare(
      `INSERT INTO project_digest_state (project_id, status, updated_at) VALUES (1, 'running', 1)`
    ).run()

    const baseTs = Math.floor(Date.now() / 1000) - 7200
    const insSess = db.prepare(
      `INSERT INTO sessions (id, agent_type, external_id, project_id, started_at, last_message_at, title, summary, content_hash, message_count, tool_call_count, updated_at, is_subagent)
       VALUES (?, 'codex', ?, ?, ?, ?, ?, '', ?, 2, 0, 1, ?)`
    )
    // 项目 1:25 条正常会话(2 轮:20 + 5)
    for (let i = 1; i <= 25; i++) {
      insSess.run(i, `e-${i}`, 1, baseTs + i, baseTs + i, `会话-${i}`, `h-${i}`, 0)
    }
    // 项目 2:只有子代理会话 —— 不应进入 runAll / queueAll
    insSess.run(100, 'sub-1', 2, baseTs + 1, baseTs + 1, '子代理', 'h-sub', 1)

    let round = 0
    const handlers = new Map<string, (p?: unknown) => unknown>()
    const settings = new Map<string, unknown>([['enabled', true]])
    digestPlugin.init({
      id: 'project-digest',
      log: { info: () => {}, warn: () => {}, error: () => {} },
      env: { vaultDir } as PluginContext['env'],
      db: { migrate: () => {}, sqlite: db },
      settings: {
        get: <T,>(k: string, d: T): T => (settings.has(k) ? (settings.get(k) as T) : d),
        set: (k: string, v: unknown) => settings.set(k, v)
      },
      events: new EventBus(),
      ipc: {
        handle: (n, h) => handlers.set(n, h),
        call: async () => undefined
      },
      mcp: { registerTool: () => {}, list: () => [] },
      watcher: { watch: () => () => {} },
      summarizer: { registerProvider: () => {}, pickActive: () => null },
      services: {
        provide: () => {},
        use: (name: string) => {
          if (name === 'llm-refine') {
            return {
              available: () => true,
              describe: () => 'mock',
              refine: async () => {
                round++
                return JSON.stringify({
                  summary: `第${round}轮总结`,
                  recent: `第${round}轮进展`,
                  todos: [],
                  decisions: [],
                  candidates: []
                })
              }
            }
          }
          throw new Error(`no service ${name}`)
        }
      }
    } as PluginContext)

    // init 已把遗留 running 重置为 idle
    const resetRow = db
      .prepare(`SELECT status FROM project_digest_state WHERE project_id = 1`)
      .get() as { status: string }
    expect(resetRow.status).toBe('idle')

    // 锁定 Date.now 为同一毫秒(在构造 baseTs 时的当前时刻):验证跨轮单调递增与 ORDER BY created_at DESC, id DESC
    const fixedNow = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(fixedNow)

    // 连续点击两次 runNow:第二次应被 queued 集合去重
    const q1 = handlers.get('runNow')!({ projectId: 1 }) as { queued: boolean }
    const q2 = handlers.get('runNow')!({ projectId: 1 }) as { queued: boolean }
    expect(q1.queued).toBe(true)
    expect(q2.queued).toBe(false)

    // runAll 串行排在 chain 后面,且排除只有子代理的项目 2
    const allRes = (await handlers.get('runAll')!()) as Record<string, { ok: boolean; message: string }>
    expect('2' in allRes).toBe(false)
    expect(round).toBe(2) // 只跑了 2 轮(20+5),没有重复跑

    const latest = handlers.get('latest')!({ projectId: 1 }) as { summary: string }
    expect(latest.summary).toBe('第2轮总结')
    // Windows 保留名 `CON.` → 去尾点后转 `_CON.md`
    expect(fs.existsSync(path.join(vaultDir, 'digest', '_CON.md'))).toBe(true)
    db.close()
  })

  it('buildRulesDigest 区分未配置与失败降级文案;safeVaultFileStem 处理保留名与控制字符', () => {
    const unconf = buildRulesDigest('demo', [], null, [], 'unconfigured')
    const fb = buildRulesDigest('demo', [], null, [], 'fallback')
    expect(unconf.summary).toContain('LLM 引擎未配置')
    expect(fb.summary).toContain('LLM 调用失败或截断,本次降级为规则摘要')

    expect(safeVaultFileStem('aux.  ')).toBe('_aux')
    expect(safeVaultFileStem('com1')).toBe('_com1')
    expect(safeDevlogFileStem('lpt9...')).toBe('_lpt9')
    expect(safeDevlogFileStem('a\x00b\x1fc')).toBe('a_b_c')
    expect(safeVaultFileStem('...   ')).toBe('project')
  })
})

describe('4. project-devlog 防抖合并与 headless 守卫 (P2-18)', () => {
  const tmpDirs: string[] = []
  afterEach(() => {
    void devlogPlugin.stop?.()
    vi.useRealTimers()
    for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
  })

  it('20s 窗口内多次 ingest:result 累加所有项目 ID,不丢前一批适配器项目;headless 跳过自动生成', async () => {
    vi.useFakeTimers()
    const db = makeDb()
    const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msql-devlog-fix-'))
    tmpDirs.push(vaultDir)

    db.prepare(`INSERT INTO projects (id, path, name, updated_at) VALUES (1, 'C:\\alpha', 'Alpha', 1)`).run()
    db.prepare(`INSERT INTO projects (id, path, name, updated_at) VALUES (2, 'C:\\beta', 'Beta', 1)`).run()
    db.prepare(
      `INSERT INTO sessions (id, agent_type, external_id, project_id, started_at, title, content_hash, updated_at)
       VALUES (10, 'codex', 'a', 1, 100, 'Alpha 会话', 'ha', 1),
              (20, 'zcode', 'b', 2, 200, 'Beta 会话', 'hb', 1)`
    ).run()

    // headless 实例不应响应 ingest:result
    const headlessEvents = new EventBus()
    devlogPlugin.init({
      id: 'project-devlog',
      headless: true,
      log: { info: () => {}, warn: () => {}, error: () => {} },
      env: { vaultDir } as PluginContext['env'],
      db: { migrate: () => {}, sqlite: db },
      settings: { get: (_k, d) => d, set: () => {} },
      events: headlessEvents,
      ipc: { handle: () => {}, call: async () => undefined },
      mcp: { registerTool: () => {}, list: () => [] },
      watcher: { watch: () => () => {} },
      summarizer: { registerProvider: () => {}, pickActive: () => null },
      services: { provide: () => {}, use: () => { throw new Error('no') } }
    } as PluginContext)
    headlessEvents.emit('ingest:result', [10])
    await vi.advanceTimersByTimeAsync(25_000)
    expect(fs.existsSync(path.join(vaultDir, 'devlog', 'Alpha.md'))).toBe(false)

    // 正常 GUI 实例:先发项目 1,5 秒后再发项目 2 —— 到点后两个文件都必须生成
    const guiEvents = new EventBus()
    devlogPlugin.init({
      id: 'project-devlog',
      log: { info: () => {}, warn: () => {}, error: () => {} },
      env: { vaultDir } as PluginContext['env'],
      db: { migrate: () => {}, sqlite: db },
      settings: { get: (_k, d) => d, set: () => {} },
      events: guiEvents,
      ipc: { handle: () => {}, call: async () => undefined },
      mcp: { registerTool: () => {}, list: () => [] },
      watcher: { watch: () => () => {} },
      summarizer: { registerProvider: () => {}, pickActive: () => null },
      services: { provide: () => {}, use: () => { throw new Error('no') } }
    } as PluginContext)
    guiEvents.emit('ingest:result', [10])
    await vi.advanceTimersByTimeAsync(5_000)
    guiEvents.emit('ingest:result', [20])
    await vi.advanceTimersByTimeAsync(20_500)

    expect(fs.existsSync(path.join(vaultDir, 'devlog', 'Alpha.md'))).toBe(true)
    expect(fs.existsSync(path.join(vaultDir, 'devlog', 'Beta.md'))).toBe(true)
    db.close()
  })
})

// ---------------------------------------------------------------------------
// 4. semantic-search: markSessionSimilarity, embed-client, core watermark
// ---------------------------------------------------------------------------

describe('5. semantic-search 续接防环、worker 退出隔离与水位竞态 (P1-13, P2-19)', () => {
  it('markSessionSimilarity: 过滤子代理/占位标题、严格同项目匹配、防 setRelay 形成环', async () => {
    const db = makeDb()
    db.prepare(`INSERT INTO projects (id, path, name, updated_at) VALUES (1, 'C:\\p1', 'p1', 1)`).run()
    const ins = db.prepare(
      `INSERT INTO sessions (id, agent_type, external_id, project_id, started_at, title, content_hash, updated_at, is_subagent, similar_to)
       VALUES (?, 'codex', ?, ?, ?, ?, ?, 1, ?, ?)`
    )
    // 1 -> 2 已由用户手工设了续接(1 指向更晚的 2);现在自动标记 2 不得反向指回 1 成环
    ins.run(1, 'e1', 1, 100, '重构认证模块', 'h1', 0, null)
    ins.run(2, 'e2', 1, 200, '重构认证模块', 'h2', 0, null)
    db.prepare(`UPDATE sessions SET similar_to = 2 WHERE id = 1`).run()
    // 占位标题 '(no user message)' 与 'Untitled' 不得互相续接
    ins.run(3, 'e3', 1, 100, '(no user message)', 'h3', 0, null)
    ins.run(4, 'e4', 1, 200, '(no user message)', 'h4', 0, null)
    ins.run(5, 'e5', null, 100, 'Untitled', 'h5', 0, null)
    ins.run(6, 'e6', null, 200, 'Untitled', 'h6', 0, null)
    // 未分配项目(NULL) 与 项目 1 同标题也不得跨界串连
    ins.run(7, 'e7', null, 100, '独立脚本排查', 'h7', 0, null)
    ins.run(8, 'e8', 1, 200, '独立脚本排查', 'h8', 0, null)
    // 子代理不得参与续接
    ins.run(9, 'e9', 1, 100, '子代理分析', 'h9', 1, null)
    ins.run(10, 'e10', 1, 200, '子代理分析', 'h10', 0, null)
    // 合法同项目续接(11 <- 12)
    ins.run(11, 'e11', 1, 100, '支付回调验签修复', 'h11', 0, null)
    ins.run(12, 'e12', 1, 200, '支付回调验签修复', 'h12', 0, null)

    const nearBySid: Record<number, Array<{ refId: number; distance: number }>> = {
      2: [{ refId: 1, distance: 0 }], // 余弦路径也试着连 2 -> 1(应被防环拦下)
      4: [{ refId: 3, distance: 0 }], // 余弦路径也跳过占位标题
      6: [{ refId: 5, distance: 0 }], // 余弦路径也跳过 Untitled
      8: [{ refId: 7, distance: 0 }], // 余弦路径也跨不过 NULL vs project_id=1
      10: [{ refId: 9, distance: 0 }] // 余弦路径也不连子代理 #9
    }
    await markSessionSimilarity(
      db,
      { similarSessions: async (sid) => nearBySid[sid] ?? [] },
      [2, 4, 6, 8, 10, 12]
    )

    const simOf = (id: number): number | null =>
      (db.prepare(`SELECT similar_to FROM sessions WHERE id = ?`).get(id) as { similar_to: number | null })
        .similar_to

    expect(simOf(2)).toBeNull() // 防 1 <-> 2 成环
    expect(simOf(4)).toBeNull() // 跳过 '(no user message)'
    expect(simOf(6)).toBeNull() // 跳过 'Untitled'
    expect(simOf(8)).toBeNull() // NULL 与 project_id=1 严格隔离
    expect(simOf(10)).toBeNull() // 候选 #9 是子代理
    expect(simOf(12)).toBe(11) // 正常续接照常建立
    db.close()
  })

  it('embed-client: 旧 worker 闲置回收发 exit(1) 不误伤新 worker;非预期 exit(0) 拒绝挂起请求', async () => {
    class FakeWorker extends EventEmitter {
      messages: Array<{ id: number }> = []
      postMessage(msg: { id: number }): void {
        this.messages.push(msg)
      }
      async terminate(): Promise<number> {
        return 1
      }
    }
    const workers: FakeWorker[] = []
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)

    const client = createEmbedClient({
      dataDir: '/tmp',
      cacheDir: '/tmp',
      workerFactory: () => {
        const w = new FakeWorker()
        workers.push(w)
        return w as unknown as Worker
      }
    })

    // w1 完成一次请求后进入闲置
    const p1 = client.query('first')
    workers[0].emit('message', { id: workers[0].messages[0].id, ok: true, vectors: [[1, 0]] })
    await expect(p1).resolves.toEqual([1, 0])

    now += 16 * 60_000
    client.releaseIfIdle() // 触发 w1.terminate(),但 exit 事件尚未异步到达

    // 紧接着发起新请求 → 拉起 w2
    const p2 = client.query('second')
    expect(workers).toHaveLength(2)

    // 此时 w1 才异步发出 exit code=1(Node worker.terminate 的真实行为)
    workers[0].emit('exit', 1)

    // w2 的挂起请求绝不能被 w1 连坐拒绝
    workers[1].emit('message', { id: workers[1].messages[0].id, ok: true, vectors: [[0, 1]] })
    await expect(p2).resolves.toEqual([0, 1])

    // w2 在有挂起请求时非预期 exit(0) → 必须立即 reject,不永久挂死
    const p3 = client.query('third')
    workers[1].emit('exit', 0)
    await expect(p3).rejects.toThrow(/exited/)
    vi.restoreAllMocks()
  })

  it('core.sync: embedDocs 推理期间新写入的行不会被推理后的 MAX(updated_at) 跨过漏嵌', async () => {
    const db = makeDb()
    db.loadExtension(getLoadablePath())

    db.prepare(
      `INSERT INTO memories (kind, content, source, status, updated_at) VALUES ('fact', '初始记忆条目', 't', 'active', 10)`
    ).run()

    let injectedMidEmbed = false
    const core = createSemanticCore({
      sqlite: db,
      dims: 4,
      model: 'fake-4',
      embedDocs: async (texts) => {
        if (!injectedMidEmbed) {
          injectedMidEmbed = true
          // 模拟 ONNX 异步推理期间主线程新写入一条 updated_at=999 的记忆
          db.prepare(
            `INSERT INTO memories (kind, content, source, status, updated_at) VALUES ('fact', '推理中途写入的新记忆', 't', 'active', 999)`
          ).run()
        }
        return texts.map(() => [1, 0, 0, 0])
      },
      embedQuery: async () => [1, 0, 0, 0]
    })

    const r1 = await core.sync()
    expect(r1.embedded).toBe(1)
    // 下一轮增量 sync 必须捡起推理中途写入的那一条(以前 wm_memory 被设成 999 直接漏掉)
    const r2 = await core.sync()
    expect(r2.embedded).toBe(1)
    expect(core.stats().rows).toBe(2)
    db.close()
  })
})

// ---------------------------------------------------------------------------
// 5. summarizer-llm: <think>, reasoning_effort, 400 retry, listModels draft
// ---------------------------------------------------------------------------

describe('6. summarizer-llm 思考块剥离、推理参数兼容与草稿拉模型 (P2-16, P2-17)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('readLlmReply 与 parseLlmResponse: 剥离 <think>、兼容数组 content、抠取配平 JSON 并跳过结构行', () => {
    expect(
      readLlmReply('openai', {
        choices: [
          {
            message: {
              content: [
                { type: 'thinking', text: 'internal' },
                { type: 'text', text: '<think>先想一想</think>\n{"project":[]}' }
              ]
            },
            finish_reason: 'stop'
          }
        ]
      })
    ).toEqual({ text: '{"project":[]}', truncated: false })

    expect(
      readLlmReply('openai', {
        choices: [{ message: { content: '<think>未闭合思考被上限截断' }, finish_reason: 'length' }]
      })
    ).toEqual({ text: '', truncated: true })

    expect(
      parseLlmResponse('<think>分析对话...</think>\n好的,结果如下:\n{"title":"修复同步冲突","summary":"目标: 修同步"}\n完毕')
    ).toEqual({ title: '修复同步冲突', summary: '目标: 修同步' })

    // 多行截断的半截 JSON 不能把 `"title": "半截"` 当成行启发式标题
    expect(parseLlmResponse('{\n  "title": "半截标题",\n  "summary": "未闭合')).toBeNull()
  })

  it('openaiCompatRequest 在开启推理时省略 temperature;callLlm 遇 400 自动适配参数重试;listModels 支持草稿与免 Key', async () => {
    const draftCfg = {
      ...LLM_DEFAULTS,
      provider: 'openai' as const,
      openaiBaseUrl: 'https://api.openai.com/v1',
      openaiKey: 'sk-1',
      openaiModel: 'o3-mini',
      reasoningEffort: 'medium'
    }
    const reqWithEffort = openaiCompatRequest(draftCfg, 'hi', 500)
    expect(reqWithEffort.body.reasoning_effort).toBe('medium')
    expect('temperature' in reqWithEffort.body).toBe(false)

    let refineSvc: { refine(p: string): Promise<string> } | null = null
    const handlers = new Map<string, (p?: unknown) => unknown>()
    const settings = new Map<string, unknown>([
      ['provider', 'openai'],
      ['openaiBaseUrl', 'https://api.example.com/v1'],
      ['openaiKey', 'sk-saved'],
      ['openaiModel', 'strict-reasoner'],
      ['reasoningEffort', 'low']
    ])

    summarizerLlmPlugin.init({
      id: 'summarizer-llm',
      log: { info: () => {}, warn: () => {}, error: () => {} },
      env: {} as PluginContext['env'],
      db: {} as PluginContext['db'],
      settings: {
        get: <T,>(k: string, d: T): T => (settings.has(k) ? (settings.get(k) as T) : d),
        set: (k: string, v: unknown) => settings.set(k, v)
      },
      events: new EventBus(),
      ipc: { handle: (n, h) => handlers.set(n, h), call: async () => undefined },
      mcp: { registerTool: () => {}, list: () => [] },
      watcher: { watch: () => () => {} },
      summarizer: { registerProvider: () => {}, pickActive: () => null },
      services: {
        provide: (_n, s) => {
          refineSvc = s as { refine(p: string): Promise<string> }
        },
        use: () => {
          throw new Error('no')
        }
      }
    } as PluginContext)

    // 第 1 次 POST 回 400 抱怨不支持 reasoning_effort 与 max_tokens → 自动删 reasoning_effort 并换 max_completion_tokens 重试成功
    const postCalls: Array<Record<string, unknown>> = []
    const getHeaders: Array<Record<string, string>> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/models')) {
          getHeaders.push((init?.headers ?? {}) as Record<string, string>)
          return new Response(JSON.stringify({ data: [{ id: 'm1' }] }), { status: 200 })
        }
        const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        postCalls.push(parsed)
        if (postCalls.length === 1) {
          return new Response(
            "Unsupported parameter: 'max_tokens' is not supported with this model. Unknown field reasoning_effort.",
            { status: 400 }
          )
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }] }),
          { status: 200 }
        )
      })
    )

    await expect(refineSvc!.refine('test')).resolves.toBe('{"ok":true}')
    expect(postCalls).toHaveLength(2)
    expect('reasoning_effort' in postCalls[1]).toBe(false)
    expect('max_tokens' in postCalls[1]).toBe(false)
    expect(postCalls[1].max_completion_tokens).toBe(2000)

    // listModels: 草稿切换为免 Key localproxy 且空 Key → 不发空 Authorization 头
    const keylessModels = (await handlers.get('listModels')!({
      provider: 'openai',
      preset: 'localproxy',
      openaiBaseUrl: 'http://127.0.0.1:8787/v1',
      openaiKey: ''
    })) as { ok: boolean; models?: string[] }
    expect(keylessModels).toEqual({ ok: true, models: ['m1'] })
    expect(getHeaders[0]).toEqual({})

    // listModels: 有 Key 时双发 Bearer + api-key(兼容 MiMo)
    await handlers.get('listModels')!({
      provider: 'openai',
      preset: 'mimo',
      openaiBaseUrl: 'https://api.xiaomimimo.com/v1',
      openaiKey: 'sk-mimo'
    })
    expect(getHeaders[1]).toEqual({ Authorization: 'Bearer sk-mimo', 'api-key': 'sk-mimo' })
  })
})

// ---------------------------------------------------------------------------
// 6. Core Schema & import-chat
// ---------------------------------------------------------------------------

describe('7. core-schema 排序拖拽、MCP 翻页/过滤、检索配额、项目合并与对话导入 (P1-17a, P2-15, P3-3, P3-5)', () => {
  it('sessions:move 降序边界与未分配项目(-1/null)不触发外键错误,sessions:list 按 sort_key 排', () => {
    const db = makeDb()
    const handlers = new Map<string, (p?: unknown) => unknown>()
    coreSchemaPlugin.init({
      id: 'core-schema',
      log: { info: () => {}, warn: () => {}, error: () => {} },
      env: {} as PluginContext['env'],
      db: { migrate: () => {}, sqlite: db },
      settings: { get: (_k, d) => d, set: () => {} },
      events: new EventBus(),
      ipc: { handle: (n, h) => handlers.set(n, h), call: async () => undefined },
      mcp: { registerTool: () => {}, list: () => [] },
      watcher: { watch: () => () => {} },
      summarizer: { registerProvider: () => {}, pickActive: () => null },
      services: { provide: () => {}, use: () => { throw new Error('no') } }
    } as PluginContext)

    db.prepare(`INSERT INTO projects (id, path, name, updated_at) VALUES (1, 'C:\\p', 'proj', 1)`).run()
    db.prepare(
      `INSERT INTO sessions (id, agent_type, external_id, project_id, started_at, last_message_at, title, content_hash, updated_at)
       VALUES (1, 'codex', 's1', 1, 100, 300, '顶部', 'h1', 1),
              (2, 'codex', 's2', 1, 100, 200, '中部', 'h2', 1),
              (3, 'codex', 's3', 1, 100, 100, '底部', 'h3', 1)`
    ).run()

    // 把底部 #3 拖到顶部 #1 之上(prevId=null, nextId=1)且移入「未分配项目」(projectId=-1)
    const movedTop = handlers.get('sessions:move')!({ id: 3, projectId: -1, prevId: null, nextId: 1 }) as {
      ok: boolean
      sortKey: number
    }
    expect(movedTop.ok).toBe(true)
    expect(movedTop.sortKey).toBe(301)

    // 把顶部 #1 拖到底部 #2 之下(prevId=2, nextId=null),不传 projectId 保留原项目归属
    const movedBot = handlers.get('sessions:move')!({ id: 1, prevId: 2, nextId: null }) as {
      ok: boolean
      sortKey: number
    }
    expect(movedBot.sortKey).toBe(199)

    const list = handlers.get('sessions:list')!({}) as Array<{ id: number; projectId: number | null }>
    expect(list.map((r) => r.id)).toEqual([3, 2, 1])
    expect(list.find((r) => r.id === 3)?.projectId).toBeNull()
    expect(list.find((r) => r.id === 1)?.projectId).toBe(1)
    db.close()
  })

  it('ingest: 子代理转普通会话时清空 parent_session_id,且消息 seq 缺口正常修复', async () => {
    const db = makeDb()
    const ingest = createIngestService({ sqlite: db, getSummarizer: () => null, onIngest: () => {} })
    await ingest.ingestSessions([
      { agentType: 'zcode', externalId: 'p', title: '父', messages: [{ role: 'user', content: 'p' }] },
      {
        agentType: 'zcode',
        externalId: 'c',
        title: '子',
        isSubagent: true,
        parentExternalId: 'p',
        messages: [
          { role: 'user', content: 'm0' },
          { role: 'assistant', content: 'm1' }
        ]
      }
    ])
    const before = db
      .prepare(`SELECT is_subagent, parent_session_id, id FROM sessions WHERE external_id = 'c'`)
      .get() as { is_subagent: number; parent_session_id: number | null; id: number }
    expect(before.is_subagent).toBe(1)
    expect(before.parent_session_id).not.toBeNull()

    // 制造 seq 缺口(把 seq=1 改成 seq=5),并把会话改为非子代理 + 追加消息
    db.prepare(`UPDATE session_messages SET seq = 5 WHERE session_id = ? AND seq = 1`).run(before.id)
    await ingest.ingestSessions([
      {
        agentType: 'zcode',
        externalId: 'c',
        title: '子转顶层',
        isSubagent: false,
        messages: [
          { role: 'user', content: 'm0' },
          { role: 'assistant', content: 'm1' },
          { role: 'user', content: 'm2' }
        ]
      }
    ])
    const after = db
      .prepare(`SELECT is_subagent, parent_external_id, parent_session_id FROM sessions WHERE id = ?`)
      .get(before.id) as {
      is_subagent: number
      parent_external_id: string | null
      parent_session_id: number | null
    }
    expect(after).toEqual({ is_subagent: 0, parent_external_id: null, parent_session_id: null })
    const seqs = (
      db.prepare(`SELECT seq FROM session_messages WHERE session_id = ? ORDER BY seq`).all(before.id) as Array<{
        seq: number
      }>
    ).map((r) => r.seq)
    expect(seqs).toEqual([0, 1, 2])
    db.close()
  })

  it('mcp-tools: before_seq 向前翻页、小数参数截断、语义补召回同项目过滤与 1. 起始编号', async () => {
    const db = makeDb()
    db.prepare(`INSERT INTO projects (id, path, name, updated_at) VALUES (1, 'F:\\a\\Demo', 'Demo', 1)`).run()
    db.prepare(`INSERT INTO projects (id, path, name, updated_at) VALUES (2, 'H:\\b\\Demo', 'Demo', 2)`).run()
    db.prepare(`INSERT INTO projects (id, path, name, updated_at) VALUES (3, 'H:\\c\\Other', 'Other', 3)`).run()
    db.prepare(
      `INSERT INTO sessions (id, agent_type, external_id, project_id, started_at, title, content_hash, updated_at)
       VALUES (10, 'codex', 's10', 2, 100, 'Demo 第二登记会话', 'h10', 1),
              (20, 'codex', 's20', 3, 100, 'Other 串台会话', 'h20', 1)`
    ).run()
    const insMsg = db.prepare(
      `INSERT INTO session_messages (session_id, seq, role, content) VALUES (10, ?, 'assistant', ?)`
    )
    for (let i = 0; i < 30; i++) {
      insMsg.run(i, `TURN-${String(i).padStart(2, '0')}-${'Z'.repeat(1800)}`)
    }

    const tools = createMcpTools({
      sqlite: db,
      search: createSearchService(db),
      memories: createIngestService({ sqlite: db, getSummarizer: () => null, onIngest: () => {} }),
      services: {
        use: <T = unknown>(name: string): T => {
          if (name === 'semantic-search') {
            return {
              search: async () => [
                { kind: 'session', refId: 10, score: 0.92 },
                { kind: 'session', refId: 20, score: 0.91 }
              ]
            } as T
          }
          throw new Error(`missing ${name}`)
        }
      }
    })
    const call = async (n: string, a: Record<string, unknown>) =>
      String(await tools.find((t) => t.name === n)!.handler(a))

    // 小数 limit/offset 不触发 SQLite datatype mismatch
    await expect(call('memory_list_sessions', { limit: 5.7, offset: 0.9 })).resolves.toContain('#10')

    // 超 40k 预算时提示 before_seq=<earliestSeq>,传回即可翻到早期轮次
    const page1 = await call('memory_get_session', { id: 10 })
    expect(page1).toContain('TURN-29-')
    expect(page1).not.toContain('TURN-00-')
    const m = /before_seq=(\d+)/.exec(page1)
    expect(m).not.toBeNull()
    const page2 = await call('memory_get_session', { id: 10, before_seq: Number(m![1]) })
    expect(page2).toContain('TURN-00-')
    expect(page2).not.toContain('TURN-29-')

    // 同名项目合并(projectIds=[1,2], projectId=undefined)时,语义补召回不得漏进 Other(#20),且编号从 1. 开始
    const semOut = await call('memory_search', { query: '完全字面未命中的概念词', project: 'Demo', limit: 10.4 })
    expect(semOut).toContain('1. [session·语义/会话#10/codex]')
    expect(semOut).not.toContain('会话#20')
    db.close()
  })

  it('search.ts: 排除已删消息、转义 LIKE 通配符、处理代理对短词与 NUL、保留记忆槽位防饥饿', () => {
    const db = makeDb()
    db.prepare(
      `INSERT INTO sessions (id, agent_type, external_id, title, summary, content_hash, updated_at)
       VALUES (1, 'codex', 's1', '架构检索压测关键词', '架构检索压测关键词摘要', 'h1', 1)`
    ).run()
    const insMsg = db.prepare(
      `INSERT INTO session_messages (session_id, seq, role, content, deleted) VALUES (1, ?, 'user', ?, ?)`
    )
    for (let i = 0; i < 15; i++) {
      const r = insMsg.run(i, `架构检索压测关键词 消息正文 ${i}`, 0)
      db.prepare(`INSERT INTO messages_fts (rowid, content) VALUES (?, ?)`).run(
        Number(r.lastInsertRowid),
        `架构检索压测关键词 消息正文 ${i}`
      )
    }
    const delMsg = insMsg.run(99, '已软删的绝密消息片段', 1)
    db.prepare(`INSERT INTO messages_fts (rowid, content) VALUES (?, ?)`).run(
      Number(delMsg.lastInsertRowid),
      '已软删的绝密消息片段'
    )
    db.prepare(`INSERT INTO sessions_fts (rowid, title, summary) VALUES (1, '架构检索压测关键词', '摘要')`).run()

    db.prepare(
      `INSERT INTO memories (kind, content, source, status, updated_at)
       VALUES ('decision', '架构检索压测关键词 的核心长期记忆', 't', 'active', 10),
              ('fact', '进度完成度 100% 达成', 't', 'active', 11),
              ('fact', '普通短词无百分号', 't', 'active', 12),
              ('fact', '火箭🚀x标记', 't', 'active', 13)`
    ).run()

    const search = createSearchService(db)
    // limit=10 下即便会话+消息有 16 条,长期记忆仍能保底出现
    const hits = search.searchAll('架构检索压测关键词\0', 10)
    expect(hits).toHaveLength(10)
    expect(hits.some((h) => h.kind === 'memory')).toBe(true)

    // 已软删消息不出现在 FTS 结果中
    expect(search.searchAll('已软删的绝密消息片段')).toHaveLength(0)

    // 短查询 LIKE 转义 `%`:搜 `0%` 只命中真含 `0%` 的那条
    const pctHits = search.searchAll('0%')
    expect(pctHits).toHaveLength(1)
    expect(pctHits[0].snippet).toContain('100%')

    // `🚀x` UTF-16 length=3 但码点数=2:自动走 LIKE 兜底而非空 trigram
    expect(search.searchAll('🚀x')).toHaveLength(1)
    db.close()
  })

  it('project-merge: 平局时优先保留未删除项目而非已软删项目', () => {
    const db = makeDb()
    const deadId = Number(
      db
        .prepare(`INSERT INTO projects (path, name, updated_at, deleted) VALUES ('H:\\桌面\\tie', 'tie', 1, 1)`)
        .run().lastInsertRowid
    )
    const liveId = Number(
      db
        .prepare(`INSERT INTO projects (path, name, updated_at, deleted) VALUES ('H:/桌面/tie', 'tie', 2, 0)`)
        .run().lastInsertRowid
    )
    expect(deadId).toBeLessThan(liveId)
    normalizeProjects(db)
    const rows = db.prepare(`SELECT id, deleted FROM projects`).all() as Array<{ id: number; deleted: number }>
    expect(rows).toEqual([{ id: liveId, deleted: 0 }])
    db.close()
  })

  it('import-chat: 代码围栏内 user:/assistant: 不拆消息;重复导入跨时间仍幂等返回原 sessionId', async () => {
    const pasted = [
      'User: 请检查这份配置',
      '```yaml',
      'services:',
      '  db:',
      '    user: postgres',
      '    assistant: false',
      '```',
      'Assistant: 配置没问题'
    ].join('\n')

    const parsed = parseConversation(pasted)
    expect(parsed).toHaveLength(2)
    expect(parsed[0].role).toBe('user')
    expect(parsed[0].content).toContain('user: postgres')
    expect(parsed[1]).toEqual({ role: 'assistant', content: '配置没问题' })

    const db = makeDb()
    const ingest = createIngestService({ sqlite: db, getSummarizer: () => null, onIngest: () => {} })
    const handlers = new Map<string, (p?: unknown) => unknown>()
    importChatPlugin.init({
      id: 'import-chat',
      log: { info: () => {}, warn: () => {}, error: () => {} },
      env: {} as PluginContext['env'],
      db: { migrate: () => {}, sqlite: db },
      settings: { get: (_k, d) => d, set: () => {} },
      events: new EventBus(),
      ipc: { handle: (n, h) => handlers.set(n, h), call: async () => undefined },
      mcp: { registerTool: () => {}, list: () => [] },
      watcher: { watch: () => () => {} },
      summarizer: { registerProvider: () => {}, pickActive: () => null },
      services: {
        provide: () => {},
        use: (name: string) => {
          if (name === 'ingest') return ingest
          throw new Error(`missing ${name}`)
        }
      }
    } as PluginContext)

    let fakeNow = 1_760_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)

    const first = (await handlers.get('import')!({ text: pasted })) as {
      sessionId: number | null
      imported: number
      skipped: number
    }
    expect(first.imported).toBe(1)
    expect(first.skipped).toBe(0)
    expect(first.sessionId).toBeGreaterThan(0)

    // 10 秒后重复粘贴同一段文本:不应因 Date.now 推进而变成 updated=1,且仍返回原 sessionId
    fakeNow += 10_000
    const second = (await handlers.get('import')!({ text: pasted })) as {
      sessionId: number | null
      imported: number
      skipped: number
    }
    expect(second).toMatchObject({
      sessionId: first.sessionId,
      imported: 0,
      skipped: 1
    })
    vi.restoreAllMocks()
    db.close()
  })
})
