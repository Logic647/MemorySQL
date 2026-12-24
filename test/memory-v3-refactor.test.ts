import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { CORE_MIGRATIONS } from '../src/plugins/core-schema/migrations'
import { createIngestService } from '../src/plugins/core-schema/ingest'
import { createSearchService } from '../src/plugins/core-schema/search'
import { createMcpTools } from '../src/plugins/core-schema/mcp-tools'
import { CURATOR_MIGRATIONS } from '../src/plugins/memory-curator/migrations'
import {
  applyCuration,
  parseProjectOps,
  undoCurationBatch
} from '../src/plugins/memory-curator/curate'
import { looksLikeNoChange } from '../src/plugins/memory-curator/index'
import { buildConflictPrompt, parseConflictResponse } from '../src/plugins/memory-core/conflicts'
import memoryDispatch from '../src/plugins/memory-dispatch/index'
import { mergeBundle, type SyncBundle } from '../src/plugins/sync-folder/sync-merge'
import { EventBus } from '../src/main/core/event-bus'
import type { PluginContext } from '../src/main/core/plugin-host'

const tempDirs: string[] = []
afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true })
    } catch {
      /* best effort cleanup */
    }
  }
})

function openV11Db(): Database.Database {
  const db = new Database(':memory:')
  for (const m of CORE_MIGRATIONS) db.exec(m.up)
  return db
}

const emptyServices = {
  use: () => {
    throw new Error('service not provided')
  }
}

describe('Memory Layer v3 Refactor (Scheme A)', () => {
  it('Migration v11: 无损迁移 log_progress → project_handoffs、candidate → recall、核心槽升级与 FTS/UID 触发器', () => {
    const db = new Database(':memory:')
    // 先跑到 v10
    for (const m of CORE_MIGRATIONS.filter((x) => x.version <= 10)) db.exec(m.up)
    db.prepare(`INSERT INTO projects (id, path, name, updated_at) VALUES (1, 'C:\\app', 'DemoApp', 1)`).run()
    const now = Date.now()

    // 1) 旧收工进度 candidate
    db.prepare(
      `INSERT INTO memories (kind, content, source, status, scope, project_id, agent_type, updated_at, device_id)
       VALUES ('fact', '【收工进度】已完成: 修完迁移脚本\n下一步: 补单测\n阻塞/问题: 无', 'agent:mcp:log_progress', 'candidate', 'project', 1, 'codex', ?, 'dev-a')`
    ).run(now)
    // 2) 旧规则候选 candidate
    db.prepare(
      `INSERT INTO memories (kind, content, source, status, scope, project_id, updated_at, device_id)
       VALUES ('fact', '普通候选事实', 'project-digest:1', 'candidate', 'project', 1, ?, 'dev-a')`
    ).run(now)
    // 3) 手写锁定决策 → 必须进入 core
    db.prepare(
      `INSERT INTO memories (kind, content, source, status, scope, project_id, locked, updated_at, device_id)
       VALUES ('decision', '核心架构决策', 'manual', 'active', 'project', 1, 1, ?, 'dev-a')`
    ).run(now)
    // 4) 画像与偏好 → 必须进入 core
    db.prepare(
      `INSERT INTO memories (kind, content, source, status, scope, locked, updated_at, device_id)
       VALUES ('persona', '全栈开发者', 'llm-curator:global', 'active', 'global', 0, ?, 'dev-a')`
    ).run(now)
    // 5) 未访问的普通事实 → 留在 recall
    db.prepare(
      `INSERT INTO memories (kind, content, source, status, scope, project_id, locked, access_count, updated_at, device_id)
       VALUES ('fact', '某模块普通细节', 'llm-curator:project:1', 'active', 'project', 1, 0, 0, ?, 'dev-a')`
    ).run(now)

    // 执行 v11 迁移
    const v11 = CORE_MIGRATIONS.find((x) => x.version === 11)!
    db.exec(v11.up)

    // 验证 log_progress 已迁入 project_handoffs 并在 memories 中退休
    const handoffs = db.prepare(`SELECT project_id, done, next_steps, agent_type FROM project_handoffs WHERE deleted = 0`).all() as Array<{
      project_id: number | null
      done: string
      next_steps: string | null
      agent_type: string | null
    }>
    expect(handoffs).toHaveLength(1)
    expect(handoffs[0].project_id).toBe(1)
    expect(handoffs[0].done).toContain('修完迁移脚本')
    expect(handoffs[0].done).toContain('补单测')
    expect(handoffs[0].agent_type).toBe('codex')

    const oldProg = db.prepare(`SELECT status FROM memories WHERE source = 'agent:mcp:log_progress'`).get() as { status: string }
    expect(oldProg.status).toBe('retired')

    // 验证所有剩余 candidate 已转正为 active + recall
    const candCount = (db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE status = 'candidate'`).get() as { n: number }).n
    expect(candCount).toBe(0)
    const promotedCand = db.prepare(`SELECT status, tier FROM memories WHERE content = '普通候选事实'`).get() as {
      status: string
      tier: string
    }
    expect(promotedCand).toEqual({ status: 'active', tier: 'recall' })

    // 验证核心槽分级
    expect((db.prepare(`SELECT tier FROM memories WHERE content = '核心架构决策'`).get() as { tier: string }).tier).toBe('core')
    expect((db.prepare(`SELECT tier FROM memories WHERE content = '全栈开发者'`).get() as { tier: string }).tier).toBe('core')
    expect((db.prepare(`SELECT tier FROM memories WHERE content = '某模块普通细节'`).get() as { tier: string }).tier).toBe('recall')

    // 验证全部存量与裸 INSERT 行都带 memory_uid 且 topic_key 进 FTS5
    const missingUid = (db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE memory_uid IS NULL OR memory_uid = ''`).get() as { n: number }).n
    expect(missingUid).toBe(0)

    db.prepare(
      `INSERT INTO memories (kind, content, source, status, topic_key, updated_at, device_id)
       VALUES ('pitfall', '打包前必须先构建主进程', 'manual', 'active', 'release/win-dist', ?, 'dev-a')`
    ).run(now)
    const inserted = db.prepare(`SELECT id, memory_uid FROM memories WHERE topic_key = 'release/win-dist'`).get() as {
      id: number
      memory_uid: string
    }
    expect(inserted.memory_uid).toBeTruthy()
    const ftsHit = db.prepare(`SELECT rowid FROM memories_fts WHERE memories_fts MATCH '"win-dist"'`).all() as Array<{ rowid: number }>
    expect(ftsHit.some((h) => h.rowid === inserted.id)).toBe(true)

    db.close()
  })

  /**
   * 回归(2026-12-24,别机 0.8.0 报障):老库可能有孤儿引用(project_id 指向已不存在的
   * 项目 / source_session_id 指向不存在的会话)。v11 把这些 log_progress 候选插进
   * project_handoffs(带 REFERENCES),旧 SQL 直接带着孤儿引用 INSERT 会
   * FOREIGN KEY constraint failed → v11 回滚 → core-schema init 失败 → 所有捕获插件
   * 报 Service not available: ingest。现在孤儿引用置 NULL,交接内容保留。
   */
  it('Migration v11: log_progress 候选带孤儿 project_id/source_session_id 时置 NULL 而不是迁移失败', () => {
    const db = new Database(':memory:')
    for (const m of CORE_MIGRATIONS.filter((x) => x.version <= 10)) db.exec(m.up)
    db.pragma('foreign_keys = OFF')
    db.prepare(
      `INSERT INTO memories (kind, content, source, status, scope, project_id, source_session_id, updated_at, device_id)
       VALUES ('fact', '[进度] 孤儿交接', 'agent:mcp:log_progress', 'candidate', 'project', 9999, 8888, ?, 'local')`
    ).run(Date.now())
    db.pragma('foreign_keys = ON')
    const v11 = CORE_MIGRATIONS.find((x) => x.version === 11)!
    expect(() => db.exec(v11.up)).not.toThrow()
    const h = db.prepare(`SELECT project_id, source_session_id, done FROM project_handoffs`).get() as {
      project_id: number | null
      source_session_id: number | null
      done: string
    }
    expect(h.project_id).toBeNull()
    expect(h.source_session_id).toBeNull()
    expect(h.done).toContain('孤儿交接')
    // 老库的 memories 行本身仍带孤儿引用(那是历史数据,不在本次迁移清理范围);
    // 这里只要求新写入的 project_handoffs 没有外键违规
    expect(db.pragma('foreign_key_check(project_handoffs)')).toEqual([])
    db.close()
  })

  it('L0 交接卡 7 天 TTL 与确定性最近会话工作台回退 + L1 常驻/L2 task 混合召回 + session_artifacts 搜索', async () => {
    const db = openV11Db()
    const ingest = createIngestService({ sqlite: db, getSummarizer: () => null, onIngest: () => {} })
    const search = createSearchService(db)

    // 构造一个包含工具改动文件的真实会话
    await ingest.ingestSessions([
      {
        agentType: 'antigravity',
        externalId: 's-bench-1',
        cwd: 'C:\\proj\\Alpha',
        title: '排查 WAL 锁库问题',
        messages: [
          { role: 'user', content: '排查一下 sqlite-ro 打开 wal 数据库时报错的问题' },
          { role: 'tool', toolName: 'edit_file', content: '{"Path":"C:\\\\proj\\\\Alpha\\\\src\\\\main\\\\sqlite-ro.ts"}' },
          { role: 'assistant', content: '已改为先检测 WAL 文件头再走快照只读，测试全部通过。' }
        ]
      }
    ])
    const proj = db.prepare(`SELECT id FROM projects WHERE name = 'Alpha'`).get() as { id: number }

    // 写入 7 条 L1 core 决策(超过稀疏回填阈值 6,验证 L2 经验只按 task 动态召回、绝不把无关 recall 灌进首屏)
    ingest.addMemory({
      kind: 'decision',
      content: '所有外部数据库必须只读快照打开',
      source: 'manual',
      scope: 'project',
      projectId: proj.id,
      tier: 'core',
      locked: true
    })
    for (let i = 1; i <= 6; i++) {
      ingest.addMemory({
        kind: 'decision',
        content: `核心架构约束 #${i}`,
        source: 'manual',
        scope: 'project',
        projectId: proj.id,
        tier: 'core',
        locked: true
      })
    }
    ingest.addMemory({
      kind: 'pitfall',
      content: 'SQLite WAL 模式下直接只读打开会在对方目录生成 -shm 副作用文件，必须用快照副本',
      source: 'agent:mcp',
      scope: 'project',
      projectId: proj.id,
      tier: 'recall',
      topicKey: 'sqlite/wal-shm'
    })
    ingest.addMemory({
      kind: 'fact',
      content: '前端主题切换使用 CSS 变量 token 实现深浅色自适应',
      source: 'agent:mcp',
      scope: 'project',
      projectId: proj.id,
      tier: 'recall'
    })

    const tools = new Map(
      createMcpTools({ sqlite: db, search, memories: ingest, services: emptyServices }).map((t) => [t.name, t])
    )
    expect(tools.size).toBe(8) // core-schema 注册 8 个(第 9 个是 project-digest 的 memory_get_project_digest)

    // 1) 无 handoff 时:自动渲染「确定性最近会话工作台」回退(包含修改过的文件与最后结论);不带 task 时 L2 无关经验不污染首屏
    const fallbackCtx = String(await tools.get('memory_get_context')!.handler({ project: 'Alpha' }))
    expect(fallbackCtx).toContain('最近工作台快照')
    expect(fallbackCtx).toContain('sqlite-ro.ts')
    expect(fallbackCtx).toContain('所有外部数据库必须只读快照打开')
    expect(fallbackCtx).not.toContain('前端主题切换使用 CSS 变量')

    // 2) 写入新鲜 L0 交接卡 + 带 task 续接:置顶 L0 交接卡 + 按 task 精准召回 L2 pitfall(不混入无关 CSS 事实)
    await tools.get('memory_log_progress')!.handler({
      project: 'Alpha',
      done: '完成 sqlite-ro 快照改造',
      next: '接下来处理 Windows 打包脚本',
      files: ['src/main/sqlite-ro.ts']
    })
    const freshCtx = String(await tools.get('memory_get_context')!.handler({ project: 'Alpha', task: 'SQLite WAL 快照' }))
    expect(freshCtx).toContain('## 当前工作台交接')
    expect(freshCtx).toContain('完成 sqlite-ro 快照改造')
    expect(freshCtx).toContain('## 当前任务相关经验与产出物')
    expect(freshCtx).toContain('SQLite WAL 模式下直接只读打开')
    expect(freshCtx).not.toContain('前端主题切换使用 CSS 变量')
    expect(freshCtx).toContain('sqlite-ro.ts')

    // 3) 交接卡超过 7 天过期后:不再当成生效中的当前工作台交接,重新回退到最近会话工作台
    const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60 * 1000
    db.prepare(`UPDATE project_handoffs SET created_at = ?, updated_at = ?`).run(eightDaysAgo, eightDaysAgo)
    const staleCtx = String(await tools.get('memory_get_context')!.handler({ project: 'Alpha' }))
    expect(staleCtx).not.toContain('## 当前工作台交接')
    expect(staleCtx).toContain('最近工作台快照')

    // 4) memory_search 命中 session_artifacts
    const searchOut = String(await tools.get('memory_search')!.handler({ query: 'sqlite-ro.ts', project: 'Alpha' }))
    expect(searchOut).toContain('session_artifacts')
    expect(searchOut).toContain('sqlite-ro.ts')

    db.close()
  })

  it('topic_key / supersedes_id 取代链 + memory_manage 五动作 + 用户手写锁定保护', async () => {
    const db = openV11Db()
    db.prepare(`INSERT INTO projects (id, path, name, updated_at) VALUES (1, 'C:\\app', 'Alpha', 1)`).run()
    const ingest = createIngestService({ sqlite: db, getSummarizer: () => null, onIngest: () => {} })
    const search = createSearchService(db)
    const tools = new Map(
      createMcpTools({ sqlite: db, search, memories: ingest, services: emptyServices }).map((t) => [t.name, t])
    )

    // 写入 topic_key='build/sign' 第一版
    const w1 = String(
      await tools.get('memory_write')!.handler({
        kind: 'decision',
        content: 'macOS 使用开发者证书签名',
        project: 'Alpha',
        topic_key: 'build/sign'
      })
    )
    expect(w1).toContain('已写入记忆 #1')

    // 同 topic_key 写第二版 → 自动归档 #1 并记录 superseded_by = 2
    const w2 = String(
      await tools.get('memory_write')!.handler({
        kind: 'decision',
        content: 'macOS 改用 ad-hoc 签名并剥离扩展属性',
        project: 'Alpha',
        topic_key: 'build/sign'
      })
    )
    expect(w2).toContain('superseded=#1')
    const r1 = db.prepare(`SELECT status, superseded_by FROM memories WHERE id = 1`).get() as {
      status: string
      superseded_by: number | null
    }
    expect(r1).toEqual({ status: 'retired', superseded_by: 2 })

    // memory_manage: unpin / pin / update / archive / restore
    const unpinOut = String(await tools.get('memory_manage')!.handler({ action: 'unpin', id: 2 }))
    expect(unpinOut).toContain('recall')
    expect((db.prepare(`SELECT tier FROM memories WHERE id = 2`).get() as { tier: string }).tier).toBe('recall')

    const pinOut = String(await tools.get('memory_manage')!.handler({ action: 'pin', id: 2 }))
    expect(pinOut).toContain('core')
    expect((db.prepare(`SELECT tier FROM memories WHERE id = 2`).get() as { tier: string }).tier).toBe('core')

    const updOut = String(
      await tools.get('memory_manage')!.handler({
        action: 'update',
        id: 2,
        content: 'macOS 使用 ad-hoc 签名 + 合并 arm64/x64 latest-mac.yml'
      })
    )
    expect(updOut).toContain('#2')
    const r2 = db.prepare(`SELECT status, superseded_by FROM memories WHERE id = 2`).get() as {
      status: string
      superseded_by: number | null
    }
    expect(r2).toEqual({ status: 'retired', superseded_by: 3 })

    const archOut = String(await tools.get('memory_manage')!.handler({ action: 'archive', id: 3 }))
    expect(archOut).toContain('#3')
    expect((db.prepare(`SELECT status FROM memories WHERE id = 3`).get() as { status: string }).status).toBe('retired')

    const restOut = String(await tools.get('memory_manage')!.handler({ action: 'restore', id: 3 }))
    expect(restOut).toContain('#3')
    expect((db.prepare(`SELECT status FROM memories WHERE id = 3`).get() as { status: string }).status).toBe('active')

    // 用户界面手写锁定(source='manual', locked=1)的记忆禁止 agent 通过 memory_manage 归档或改写
    const manual = ingest.addMemory({
      kind: 'decision',
      content: '用户手写不可动红线',
      source: 'manual',
      scope: 'project',
      projectId: 1,
      locked: true
    })
    const blocked = String(await tools.get('memory_manage')!.handler({ action: 'archive', id: manual.id }))
    expect(blocked).toContain('锁定')
    expect((db.prepare(`SELECT status FROM memories WHERE id = ?`).get(manual.id) as { status: string }).status).toBe('active')

    db.close()
  })

  it('Curator 修复回归: 6参 update 不抛 RangeError + <think> 剥离 + supersede + 一键撤销批次(undoCurationBatch)', () => {
    const db = openV11Db()
    for (const m of CURATOR_MIGRATIONS) db.exec(m.up)
    db.prepare(`INSERT INTO projects (id, path, name, updated_at) VALUES (1, 'C:\\app', 'Alpha', 1)`).run()

    const idUpdate = Number(
      db
        .prepare(
          `INSERT INTO memories (kind, content, source, status, scope, project_id, tier, topic_key, locked, updated_at, device_id)
           VALUES ('fact', '旧版本构建耗时 30s', 'llm-curator:project:1', 'active', 'project', 1, 'recall', 'build/speed', 0, 100, 'local')`
        )
        .run().lastInsertRowid
    )
    const idSupersede = Number(
      db
        .prepare(
          `INSERT INTO memories (kind, content, source, status, scope, project_id, tier, topic_key, locked, updated_at, device_id)
           VALUES ('decision', '旧方案用 Webpack', 'llm-curator:project:1', 'active', 'project', 1, 'core', 'build/bundler', 0, 100, 'local')`
        )
        .run().lastInsertRowid
    )
    const idRetire = Number(
      db
        .prepare(
          `INSERT INTO memories (kind, content, source, status, scope, project_id, tier, locked, updated_at, device_id)
           VALUES ('fact', '临时过渡开关', 'llm-curator:project:1', 'active', 'project', 1, 'recall', 0, 100, 'local')`
        )
        .run().lastInsertRowid
    )

    // <think> 剥离回归测试:思考块里提到「无需变更」但正文有 JSON 时不得误判为无变更
    const rawWithThink = `<think>先检查是否无需变更……其实需要更新 build/speed 和取代旧方案</think>
{"project":[
  {"op":"add","kind":"pitfall","tier":"recall","topic_key":"win/scp","content":"Windows 上 scp -O 传相对路径会把目录当远端文件名"},
  {"op":"update","id":${idUpdate},"kind":"fact","tier":"core","topic_key":"build/speed","content":"electron-vite 构建耗时降至 6s","confidence":0.95},
  {"op":"supersede","id":${idSupersede},"kind":"decision","tier":"core","topic_key":"build/bundler","content":"统一迁移到 electron-vite"},
  {"op":"retire","id":${idRetire},"reason":"开关已移除"}
]}`
    expect(looksLikeNoChange(rawWithThink)).toBe(false)
    expect(looksLikeNoChange('<think>思考一番</think>没有需要变更的记忆')).toBe(true)

    const ops = parseProjectOps(rawWithThink, new Set([idUpdate, idSupersede, idRetire]))
    expect(ops).toHaveLength(4)

    // 关键回归:此前 curate.ts:400 对 stmtUpdate 传参数量错误会抛 RangeError,此处验证完整落库
    const res = applyCuration(db, {
      scope: 'project',
      projectId: 1,
      ops,
      cap: 80,
      model: 'mock-reasoner'
    })
    expect(res.added).toBe(2) // 1 add + 1 supersede 新行
    expect(res.updated).toBe(1)
    expect(res.retired).toBe(2) // 1 supersede 旧行 + 1 retire
    expect(res.batchId).toBeTruthy()

    const updatedRow = db.prepare(`SELECT content, tier FROM memories WHERE id = ?`).get(idUpdate) as {
      content: string
      tier: string
    }
    expect(updatedRow).toEqual({ content: 'electron-vite 构建耗时降至 6s', tier: 'core' })

    const oldSup = db.prepare(`SELECT status, superseded_by FROM memories WHERE id = ?`).get(idSupersede) as {
      status: string
      superseded_by: number | null
    }
    expect(oldSup.status).toBe('retired')
    expect(oldSup.superseded_by).toBeGreaterThan(idRetire)

    // 一键撤销整批整理:新增行软删、更新行复原旧内容与 tier、取代/归档行全部恢复 active
    const undo = undoCurationBatch(db, res.batchId!)
    expect(undo.ok).toBe(true)
    expect(undo.restored).toBeGreaterThanOrEqual(4)

    expect(db.prepare(`SELECT content, tier FROM memories WHERE id = ?`).get(idUpdate)).toEqual({
      content: '旧版本构建耗时 30s',
      tier: 'recall'
    })
    expect(db.prepare(`SELECT status, superseded_by FROM memories WHERE id = ?`).get(idSupersede)).toEqual({
      status: 'active',
      superseded_by: null
    })
    expect(db.prepare(`SELECT status FROM memories WHERE id = ?`).get(idRetire)).toEqual({ status: 'active' })
    const addedAlive = (
      db
        .prepare(`SELECT COUNT(*) AS n FROM memories WHERE content LIKE 'Windows 上 scp%' AND deleted = 0`)
        .get() as { n: number }
    ).n
    expect(addedAlive).toBe(0)

    // 重复撤销同一批次返回安全提示
    const undoAgain = undoCurationBatch(db, res.batchId!)
    expect(undoAgain.ok).toBe(false)

    db.close()
  })

  it('冲突检测作用域感知 + <think> 安全解析', () => {
    const prompt = buildConflictPrompt([
      { id: 1, kind: 'decision', scope: 'project', projectName: 'Alpha', tier: 'core', content: '数据库用 SQLite' },
      { id: 2, kind: 'decision', scope: 'project', projectName: 'Beta', tier: 'core', content: '数据库用 Postgres' }
    ])
    expect(prompt).toContain('project:Alpha')
    expect(prompt).toContain('project:Beta')
    expect(prompt).toContain('不同项目')

    const parsed = parseConflictResponse(
      `<think>分析 [1, 2] 是否冲突</think>\n[{"a":1,"b":2,"reason":"同一项目互斥"}]`,
      new Set([1, 2])
    )
    expect(parsed).toEqual([{ aId: 1, bId: 2, reason: '同一项目互斥' }])
  })

  it('memory-dispatch 生成全局 MEMORY.md 与按项目拆分 projects/<slug>.md 且出口全量脱敏', async () => {
    const db = openV11Db()
    db.prepare(`INSERT INTO projects (id, path, name, updated_at) VALUES (1, 'C:\\work\\MyApp', 'MyApp', 1)`).run()
    const ingest = createIngestService({ sqlite: db, getSummarizer: () => null, onIngest: () => {} })
    ingest.addMemory({
      kind: 'persona',
      content: '习惯中文交流，绝不泄露 sk-1234567890abcdefghijklmnop',
      source: 'manual',
      scope: 'global',
      tier: 'core'
    })
    ingest.addMemory({
      kind: 'pitfall',
      content: '部署前确保 DATABASE_URL=postgres://user:secretpass@10.0.0.1/db 走环境变量',
      source: 'manual',
      scope: 'project',
      projectId: 1,
      tier: 'recall',
      topicKey: 'deploy/env'
    })
    ingest.saveHandoff({
      projectId: 1,
      done: '完成首版迁移',
      nextSteps: '继续验证脱敏输出'
    })

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msql-dispatch-'))
    tempDirs.push(tmpDir)
    const handlers = new Map<string, (p?: unknown) => unknown>()
    const ctx = {
      id: 'memory-dispatch',
      env: { dataDir: tmpDir, vaultDir: path.join(tmpDir, 'vault') },
      log: { info: () => {}, warn: () => {}, error: () => {} },
      db: { migrate: () => {}, sqlite: db },
      settings: { get: (_k: string, d: unknown) => d, set: () => {} },
      events: new EventBus(),
      ipc: { handle: (name: string, h: (p?: unknown) => unknown) => handlers.set(name, h), call: async () => {} },
      mcp: { registerTool: () => {}, list: () => [] },
      watcher: { watch: () => () => {} },
      summarizer: { registerProvider: () => {}, pickActive: () => null },
      services: { provide: () => {}, use: () => null }
    } as unknown as PluginContext
    memoryDispatch.init(ctx)

    const out = (await handlers.get('generate')!({})) as { files: string[] }
    expect(out.files.some((f) => f.endsWith('MEMORY.md'))).toBe(true)
    expect(out.files.some((f) => f.endsWith('AGENTS-snippet.md'))).toBe(true)
    const projFile = out.files.find((f) => f.includes(`${path.sep}projects${path.sep}`))
    expect(projFile).toBeTruthy()

    const globalMd = fs.readFileSync(out.files.find((f) => f.endsWith('MEMORY.md'))!, 'utf8')
    expect(globalMd).toContain('习惯中文交流')
    expect(globalMd).not.toContain('sk-1234567890abcdefghijklmnop')

    const projMd = fs.readFileSync(projFile!, 'utf8')
    expect(projMd).toContain('MyApp')
    expect(projMd).toContain('完成首版迁移')
    expect(projMd).toContain('deploy/env')
    expect(projMd).not.toContain('secretpass')

    db.close()
  })

  it('sync-folder v4 合并: memory_uid LWW 不重复、本地墓碑不被旧包复活、新编辑可恢复、handoffs 同步', () => {
    const db = openV11Db()
    db.prepare(`INSERT INTO projects (id, path, name, updated_at) VALUES (1, 'C:\\sync\\Demo', 'Demo', 100)`).run()

    // 本地已有记忆(t=500) + 一条本地已删除的墓碑记忆(t=600)
    db.prepare(
      `INSERT INTO memories (kind, content, source, status, scope, project_id, tier, topic_key, memory_uid, deleted, updated_at, device_id)
       VALUES
         ('decision', '旧内容', 'manual', 'active', 'project', 1, 'recall', 'arch/db', 'uid-live-1', 0, 500, 'dev-a'),
         ('fact', '已被删除的记忆', 'manual', 'active', 'global', NULL, 'recall', NULL, 'uid-dead-1', 1, 600, 'dev-a')`
    ).run()

    const bundle: SyncBundle = {
      device: 'dev-b',
      exportedAt: 1000,
      since: 0,
      projects: [{ path: 'C:\\sync\\Demo', name: 'Demo', tech_stack: null, updated_at: 100 }],
      sessions: [],
      messages: [],
      memories: [
        // 同 memory_uid 携带更新的时间戳 → 原地 LWW 更新,不产生重复行
        {
          kind: 'decision',
          content: '同步后的新内容',
          source: 'manual',
          scope: 'project',
          project_path: 'C:\\sync\\Demo',
          project_name: 'Demo',
          status: 'active',
          tier: 'core',
          topic_key: 'arch/db',
          memory_uid: 'uid-live-1',
          deleted: 0,
          updated_at: 900,
          device_id: 'dev-b'
        },
        // 携带比本地墓碑更旧(t=400 < 600)的活跃包 → 绝不能复活本地已删记忆
        {
          kind: 'fact',
          content: '已被删除的记忆',
          source: 'manual',
          scope: 'global',
          status: 'active',
          tier: 'recall',
          memory_uid: 'uid-dead-1',
          deleted: 0,
          updated_at: 400,
          device_id: 'dev-b'
        }
      ],
      handoffs: [
        {
          handoff_uid: 'ho-remote-1',
          project_path: 'C:\\sync\\Demo',
          project_name: 'Demo',
          done: '另一台机器完成的收尾',
          next_steps: '回到主力机继续发版',
          blockers: null,
          touched_files: JSON.stringify(['src/main/index.ts']),
          agent_type: 'codex',
          source: 'agent:mcp:log_progress',
          created_at: 850,
          updated_at: 850,
          device_id: 'dev-b',
          deleted: 0
        }
      ]
    }

    mergeBundle(db, bundle)

    const liveRows = db.prepare(`SELECT content, tier, updated_at FROM memories WHERE memory_uid = 'uid-live-1'`).all()
    expect(liveRows).toHaveLength(1)
    expect(liveRows[0]).toEqual({ content: '同步后的新内容', tier: 'core', updated_at: 900 })

    const deadRow = db.prepare(`SELECT deleted, updated_at FROM memories WHERE memory_uid = 'uid-dead-1'`).get() as {
      deleted: number
      updated_at: number
    }
    expect(deadRow).toEqual({ deleted: 1, updated_at: 600 })

    const ho = db.prepare(`SELECT project_id, done, next_steps FROM project_handoffs WHERE handoff_uid = 'ho-remote-1'`).get() as {
      project_id: number | null
      done: string
      next_steps: string | null
    }
    expect(ho).toEqual({
      project_id: 1,
      done: '另一台机器完成的收尾',
      next_steps: '回到主力机继续发版'
    })

    db.close()
  })
})
