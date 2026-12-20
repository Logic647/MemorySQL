import { app } from 'electron'
import type Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import type { MemorySQLPlugin } from '../../main/core/plugin-host'
import { createSemanticCore, type SemanticCore } from './core'
import { createEmbedClient, type EmbedClient } from './embed-client'
import {
  downloadNativeRuntime,
  readNativeRuntimeManifest,
  isRuntimeCompatible,
  requireFromNativeRuntime
} from '../../main/core/native-runtime'
import { explainModelError, sanitizeModelCache } from './model-cache'
import { downloadModel, isModelReady, modelDir } from './model-fetch'

export interface SemanticStatus {
  enabled: boolean
  available: boolean
  reason?: string
  model?: string
  dims?: number
  rows?: number
  /** true = 原生栈未下载(安装包瘦身),设置页给「下载语义组件」按钮 */
  runtimeMissing?: boolean
  /** true = 嵌入模型未就绪(上游 GCS 已失效),设置页给「下载模型」按钮 */
  modelMissing?: boolean
}

/**
 * Semantic search (M7): sqlite-vec KNN over active memories + sessions,
 * embedded with fastembed's bge-small-zh-v1.5 — fully local, no cloud.
 *
 * OFF by default: the embedding model (~100MB) downloads on first use, and
 * that download is an explicit user decision (settings.json
 * `semantic:enabled: true`, or the settings page toggle). When disabled or
 * when the native stack is missing, the plugin degrades to a no-op and
 * `memory_search` runs pure FTS (iron rule 3).
 *
 * Since 0.7.0 the native stack (fastembed → onnxruntime-node / tokenizers /
 * @huggingface) is *also* excluded from the installer — it downloads on first
 * enable from the matching GitHub Release (native-runtime zip), lands in
 * <dataDir>/native-runtime and loads from there. Initialization is therefore
 * lazy and retryable: installRuntime downloads the zip and brings the core up
 * without an app restart.
 */
const GENERIC_SESSION_TITLES = new Set(['', '(no user message)', 'untitled', '(无标题)'])

function isGenericSessionTitle(title: string | null | undefined): boolean {
  return GENERIC_SESSION_TITLES.has((title ?? '').trim().toLowerCase())
}

/**
 * handoff-dedup: 把高度相似的后续会话标为前序会话的续接(`similar_to`,仅展示折叠)。
 * 约束:
 *   1. 目标与候选都必须是非子代理(`is_subagent = 0`)
 *   2. 跳过通用占位标题(`(no user message)` / `Untitled` / 空串)
 *   3. 项目严格相等(`project_id IS ?`:未分配只匹配未分配,项目 X 只匹配项目 X)
 *   4. 写入前用递归链检查确认 `sid` 不在 `candId` 的续接链上(防用户手设 setRelay 后成环)
 */
export async function markSessionSimilarity(
  sqlite: Database.Database,
  core: Pick<SemanticCore, 'similarSessions'>,
  sessionIds: number[],
  onWarn?: (sid: number, err: unknown) => void
): Promise<void> {
  const stmtSelf = sqlite.prepare(
    `SELECT title, similar_to, project_id, is_subagent FROM sessions WHERE id = ? AND deleted = 0`
  )
  const stmtSameTitle = sqlite.prepare(
    `SELECT id FROM sessions
     WHERE title = ? AND id != ? AND deleted = 0 AND is_subagent = 0
       AND started_at < (SELECT started_at FROM sessions WHERE id = ?)
       AND project_id IS ?
     ORDER BY started_at DESC, id DESC`
  )
  const stmtCand = sqlite.prepare(
    `SELECT title, project_id, started_at FROM sessions
     WHERE id = ? AND deleted = 0 AND is_subagent = 0
       AND project_id IS ?
       AND started_at < (SELECT started_at FROM sessions WHERE id = ?)`
  )
  const stmtWouldCycle = sqlite.prepare(
    `WITH RECURSIVE chain(id) AS (
       SELECT ?
       UNION
       SELECT s.similar_to FROM sessions s JOIN chain c ON s.id = c.id
       WHERE s.similar_to IS NOT NULL
     )
     SELECT 1 AS hit FROM chain WHERE id = ? LIMIT 1`
  )
  const stmtLink = sqlite.prepare(`UPDATE sessions SET similar_to = ? WHERE id = ?`)

  for (const sid of sessionIds) {
    try {
      const self = stmtSelf.get(sid) as
        | { title: string | null; similar_to: number | null; project_id: number | null; is_subagent: number }
        | undefined
      if (!self || self.similar_to != null || self.is_subagent !== 0 || isGenericSessionTitle(self.title)) {
        continue
      }

      const sameTitleRows = stmtSameTitle.all(self.title, sid, sid, self.project_id) as Array<{ id: number }>
      const titleHit = sameTitleRows.find((r) => !stmtWouldCycle.get(r.id, sid))
      if (titleHit) {
        stmtLink.run(titleHit.id, sid)
        continue
      }

      const sims = await core.similarSessions(sid, 4)
      for (const s of sims) {
        // normalized embeddings: L2 d ∈ [0,2] → cosine = 1 - d²/2
        const cosine = 1 - (s.distance * s.distance) / 2
        if (cosine < 0.85) break
        const cand = stmtCand.get(s.refId, self.project_id, sid) as
          | { title: string | null; project_id: number | null; started_at: number | null }
          | undefined
        if (!cand || isGenericSessionTitle(cand.title)) continue
        if (stmtWouldCycle.get(s.refId, sid)) continue
        stmtLink.run(s.refId, sid)
        break
      }
    } catch (err) {
      onWarn?.(sid, err)
    }
  }
}

/** 推理 worker 与防抖清理句柄(init 是闭包,stop 统一清) */
let activeClient: EmbedClient | null = null
let activeIdleTimer: NodeJS.Timeout | null = null
const activeCleanups = new Set<() => void>()

const plugin: MemorySQLPlugin = {
  manifest: {
    id: 'semantic-search',
    name: 'Semantic Search (sqlite-vec + fastembed)',
    version: '0.2.0',
    requires: ['core-schema']
  },

  async init(ctx) {
    // plugin settings are namespaced automatically: this reads the flat key
    // `semantic-search:enabled` in settings.json
    const enabled = ctx.settings.get<boolean>('enabled', false)
    if (!enabled) {
      ctx.ipc.handle('status', (): SemanticStatus => ({ enabled: false, available: false, reason: '未启用(设置 semantic:enabled)' }))
      ctx.log.info('semantic search disabled (semantic-search:enabled=false) — MCP memory_search runs pure FTS')
      return
    }

    // sqlite-vec(约 1MB)留在安装包:vec0 扩展直接可用
    const { getLoadablePath } = await import('sqlite-vec')
    // SQLite opens the extension dll with its own C-level file IO, which
    // does not go through Electron's asar fs shim — rewrite to the unpacked
    // copy when running from an asar
    let loadable = getLoadablePath()
    if (loadable.includes('app.asar') && !loadable.includes('app.asar.unpacked')) {
      const unpacked = loadable.replace('app.asar', 'app.asar.unpacked')
      if (fs.existsSync(unpacked)) loadable = unpacked
    }
    ctx.db.sqlite.loadExtension(loadable)

    // The heavy native stack is bundled in dev (node_modules on disk) but
    // excluded from the installer — fall back to <dataDir>/native-runtime.
    type FastembedModule = typeof import('fastembed')
    const importFastembed = async (): Promise<FastembedModule> => {
      try {
        return (await import('fastembed')) as FastembedModule
      } catch {
        return requireFromNativeRuntime<FastembedModule>(ctx.env.dataDir, 'fastembed')
      }
    }

    let core: SemanticCore | null = null
    let initPromise: Promise<boolean> | null = null
    let unavailable: { reason: string; runtimeMissing?: boolean } | null = null
    let idleTimer: NodeJS.Timeout | null = null
    let embedClient: EmbedClient | null = null
    const cacheDir = path.join(ctx.env.dataDir, 'fastembed-cache')

    const tryInit = (): Promise<boolean> => {
      if (core) return Promise.resolve(true)
      // 环境性失败(非缺组件)不自动重试,免得每次 status 都白跑一遍
      if (unavailable && !unavailable.runtimeMissing) return Promise.resolve(false)
      if (initPromise) return initPromise
      initPromise = (async (): Promise<boolean> => {
        try {
          // 这里只校验依赖装没装(缺组件要在 status 里报 runtimeMissing);
          // 模型加载与推理都在 worker 里,主进程不碰 ONNX。
          await importFastembed()
          const dims = 512
          // 上次下载失败会在缓存里留一个 399 字节的错误响应体(伪装成 .tar.gz),
          // 不清掉的话每次重试都直接解压失败 —— 永不自愈(2026-11-23 报告 P2-3)
          const removed = sanitizeModelCache(cacheDir)
          if (removed.length > 0) ctx.log.warn(`removed corrupt model cache: ${removed.join(', ')}`)
          embedClient = createEmbedClient({
            dataDir: ctx.env.dataDir,
            cacheDir
          })
          // 空闲 15 分钟释放推理内存(worker 直接 terminate,arena 全还给系统)
          if (idleTimer) clearInterval(idleTimer)
          idleTimer = setInterval(() => embedClient?.releaseIfIdle(), 5 * 60_000)
          idleTimer.unref?.()
          const client = embedClient
          activeClient = client
          activeIdleTimer = idleTimer
          const created = createSemanticCore({
            sqlite: ctx.db.sqlite,
            dims,
            model: 'bge-small-zh-v1.5',
            embedDocs: (texts) => client.docs(texts),
            embedQuery: (q) => client.query(q)
          })
          core = created
          ctx.services.provide<SemanticCore>('semantic-search', created)
          unavailable = null
          ctx.log.info('semantic search ready — model downloads on first embed')
          return true
        } catch (err) {
          const msg = String(err instanceof Error ? err.message : err)
          unavailable = msg.includes('语义组件未安装')
            ? {
                reason: '语义组件未下载 —— 安装包已瘦身,点下方按钮下载(约 15MB;模型 ~100MB 仍在首次使用时另下)',
                runtimeMissing: true
              }
            : { reason: `初始化失败: ${msg}` }
          ctx.log.warn('semantic search unavailable — staying degraded:', msg)
          return false
        }
      })().finally(() => {
        initPromise = null
      })
      return initPromise
    }

    const markSimilarity = async (sessionIds: number[]): Promise<void> => {
      if (!core) return
      await markSessionSimilarity(ctx.db.sqlite, core, sessionIds, (sid, err) =>
        ctx.log.warn(`similarity mark failed for session ${sid}:`, err)
      )
    }

    const allSessionIds = (): number[] =>
      (
        ctx.db.sqlite
          .prepare(`SELECT id FROM sessions WHERE deleted = 0 AND is_subagent = 0 AND (title != '' OR summary != '')`)
          .all() as Array<{ id: number }>
      ).map((r) => r.id)

    const refresh = async (): Promise<void> => {
      if (!core) return
      try {
        const res = await core.sync()
        if (res.embeddedSessions.length > 0) await markSimilarity(res.embeddedSessions)
        if (res.embedded + res.removed > 0) {
          ctx.log.info(`semantic index synced: +${res.embedded}/-${res.removed}, ${res.rows} rows`)
        }
      } catch (err) {
        ctx.log.warn('semantic index sync failed:', err)
      }
    }
    let debounce: ReturnType<typeof setTimeout> | null = null
    activeCleanups.add(() => {
      if (debounce) {
        clearTimeout(debounce)
        debounce = null
      }
      if (idleTimer) {
        clearInterval(idleTimer)
        idleTimer = null
      }
      embedClient?.dispose()
      embedClient = null
    })
    const schedule = (): void => {
      if (ctx.headless || !core) return
      if (debounce) clearTimeout(debounce)
      debounce = setTimeout(() => {
        debounce = null
        void refresh()
      }, 30_000)
      debounce.unref?.()
    }
    ctx.events.on('ingest:result', schedule)
    ctx.events.on('sessions:changed', schedule)
    ctx.events.on('memories:changed', schedule)

    ctx.ipc.handle('status', async (): Promise<SemanticStatus> => {
      if (!core) {
        // 组件装好后(或 dev 环境依赖齐全)在第一次 status 时拉起
        const m = readNativeRuntimeManifest(ctx.env.dataDir)
        if (unavailable?.runtimeMissing && !isRuntimeCompatible(m, app.getVersion(), process.platform, process.arch)) {
          return {
            enabled: true,
            available: false,
            reason: unavailable.reason,
            runtimeMissing: true,
            modelMissing: !isModelReady(cacheDir)
          }
        }
        await tryInit()
      }
      const c = core
      const modelMissing = !isModelReady(cacheDir)
      if (c) {
        const s = c.stats()
        return {
          enabled: true,
          available: true,
          model: s.model,
          dims: s.dims,
          rows: s.rows,
          modelMissing
        }
      }
      return {
        enabled: true,
        available: false,
        reason: unavailable?.reason,
        runtimeMissing: unavailable?.runtimeMissing,
        modelMissing
      }
    })

    /**
     * 下载嵌入模型(HF 镜像 → model 目录)。上游 GCS 桶已 403,fastembed 的
     * 自带下载不可用;这里直接取模型文件,之后 fastembed 只做本地加载。
     * 并发调用共享同一个进行中的 Promise,避免多窗口/重复点击争抢 `.part` 文件。
     */
    let downloadModelPromise: Promise<
      | { ok: true; source: string; downloaded: string[]; modelDir: string }
      | { ok: false; message: string }
    > | null = null
    ctx.ipc.handle('downloadModel', () => {
      if (downloadModelPromise) return downloadModelPromise
      downloadModelPromise = (async () => {
        try {
          // 允许用户配一个镜像(如自建反代);不配就走内置 hf-mirror → 官方 HF
          const mirror = (ctx.settings.get<string>('modelMirror', '') ?? '').trim()
          const res = await downloadModel({
            cacheDir,
            mirrors: mirror ? [mirror] : undefined,
            onProgress: (line) => ctx.log.info(line)
          })
          // 之前若因缺模型失败过,清掉失败态让下次 status 重新拉起
          unavailable = null
          await tryInit()
          ctx.log.info(`embedding model ready: ${modelDir(cacheDir)} (${res.source})`)
          return { ok: true as const, source: res.source, downloaded: res.downloaded, modelDir: res.modelDir }
        } catch (err) {
          return { ok: false as const, message: String(err instanceof Error ? err.message : err) }
        } finally {
          downloadModelPromise = null
        }
      })()
      return downloadModelPromise
    })

    ctx.ipc.handle('installRuntime', async () => {
      try {
        const m = await downloadNativeRuntime({
          dataDir: ctx.env.dataDir,
          appVersion: app.getVersion(),
          platform: process.platform,
          arch: process.arch
        })
        unavailable = null
        const ok = await tryInit()
        return { ok: true as const, version: m.appVersion, available: ok }
      } catch (err) {
        return { ok: false as const, message: `下载语义组件失败: ${String(err instanceof Error ? err.message : err)}` }
      }
    })

    ctx.ipc.handle('reindex', async () => {
      if (!core) await tryInit()
      const c = core
      if (!c) throw new Error(unavailable?.reason ?? '语义检索不可用')
      // manual reindex is explicit: rebuild from every source row — and it
      // backfills relay marks across ALL sessions (only NULL slots:
      // user-curated relays via sessions:setRelay are never wiped; stale
      // auto-marks pointing at deleted sessions are inert in the UI)
      let res: Awaited<ReturnType<SemanticCore['sync']>>
      try {
        res = await c.sync({ full: true })
      } catch (err) {
        // 模型下载/解压失败:清掉坏缓存,并把错误翻译成人话(见 model-cache.ts)
        sanitizeModelCache(path.join(ctx.env.dataDir, 'fastembed-cache'))
        throw new Error(explainModelError(err))
      }
      await markSimilarity(allSessionIds())
      return { ...res, ok: true }
    })

    ctx.log.info('semantic search enabled — native stack loads lazily (bundled in dev, native-runtime zip in package)')
  },

  stop() {
    for (const fn of activeCleanups) fn()
    activeCleanups.clear()
    if (activeIdleTimer) {
      clearInterval(activeIdleTimer)
      activeIdleTimer = null
    }
    activeClient?.dispose()
    activeClient = null
  }
}

export default plugin
