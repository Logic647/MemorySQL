import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { MemorySQLPlugin } from '../../main/core/plugin-host'
import type { CaptureStatus, RawSession } from '../../shared/types'
import type { IngestService } from '../core-schema/ingest'
import { parseAgentSqliteSessions } from '../_lib/agent-db-parser'
import { failureDetail, healthFrom } from '../_lib/capture-health'
import { findZcodeRollouts, parseZcodeRollout } from './zcode-parser'

const JSONL_RE = /\.jsonl$/i
// ZCode (opencode lineage) keeps its authoritative session store here;
// the model-io rollout logs are derived API-call traces without reliable cwd
const dbPath = path.join(os.homedir(), '.zcode', 'cli', 'db', 'db.sqlite')

/**
 * 解析器版本:共用 agent-db-parser,读法有实质变更(修的正是「读得少/读错」)时 +1。
 * 升版后第一次扫描忽略水位做全量,把已入库的残缺会话补齐 —— 只加不降。
 * 1 = 2026-12-05 起按表存在性读每一种布局(≥2.4 的 session_part 拆分表)。
 */
const PARSER_VERSION = 1

let lastStatus: CaptureStatus = {
  pluginId: 'capture-zcode',
  agentType: 'zcode',
  sourceRoot: '',
  available: false,
  sessionsFound: 0,
  sessionsImported: 0,
  lastScanAt: null,
  lastError: null,
  health: 'unknown',
  consecutiveFailures: 0,
  lastFailureAt: null,
  lastFailureDetail: null,
  lastSuccessAt: null
}

const zcodeRuntime: { start?: () => void } = {}

const plugin: MemorySQLPlugin = {
  manifest: {
    id: 'capture-zcode',
    name: 'Capture: ZCode',
    version: '0.2.0',
    requires: ['core-schema']
  },

  init(ctx) {
    // legacy fallback source: model-io rollout logs (pre-sqlite ZCode versions)
    const configuredRoot = ctx.settings.get<string | undefined>('sourceRoot', undefined)
    const defaultRoot = path.join(os.homedir(), '.zcode', 'cli', 'rollout')
    const rolloutRoot = configuredRoot && fs.existsSync(configuredRoot) ? configuredRoot : defaultRoot

    const ingest = (): IngestService => ctx.services.use<IngestService>('ingest')

    const scan = async (): Promise<CaptureStatus> => {
      try {
        let sessions: RawSession[] = []
        let source: string
        let nextWatermark: number | null = null
        const parseFailures: string[] = []
        if (fs.existsSync(dbPath)) {
          source = dbPath
          // 增量:只读 time_updated 超过水位的会话。全量解析 73 个会话/3 万条消息
          // 实测 788ms,而绝大多数启动期间一个会话都没变。
          const watermark = Number(ctx.settings.get('scanWatermark', 0)) || 0
          // 解析器升版(与 capture-opencode 同一个 agent-db-parser):已入库的残缺会话
          // time_updated 不会再前进,增量等不到它 —— 忽略水位全量读一次
          const parserStale = (Number(ctx.settings.get('parserVersion', 0)) || 0) < PARSER_VERSION
          sessions = parseAgentSqliteSessions(
            dbPath,
            'zcode',
            undefined,
            watermark > 0 && !parserStale ? { since: watermark } : undefined
          )
          let maxEnded = 0
          for (const s of sessions) if ((s.endedAt ?? 0) > maxEnded) maxEnded = s.endedAt ?? 0
          if (maxEnded * 1000 > watermark) nextWatermark = maxEnded * 1000
        } else {
          source = rolloutRoot
          for (const f of findZcodeRollouts(rolloutRoot)) {
            try {
              sessions.push(...parseZcodeRollout(f, fs.readFileSync(f, 'utf-8')))
            } catch (err) {
              // 单个 rollout 解析失败(上游格式漂移的信号),过去只写日志
              parseFailures.push(failureDetail(err, f))
              ctx.log.warn(`failed to parse ${f}:`, err)
            }
          }
        }
        const res = await ingest().ingestSessions(sessions)
        // 入库成功才推进水位(失败则下次重读这批)
        if (nextWatermark !== null) ctx.settings.set('scanWatermark', nextWatermark)
        // 与 capture-factory 同一条口径:读到 0 条(库被锁/布局不认识)不算
        // 「回填完成」,否则一次性升版重扫窗口会被空扫描消耗掉。
        if (sessions.length > 0) ctx.settings.set('parserVersion', PARSER_VERSION)
        // 有 rollout 解析失败时不算完全健康,但只有「全军覆没」才升级为连续失败
        const allFailed = parseFailures.length > 0 && sessions.length === 0
        const n = lastStatus.consecutiveFailures + (allFailed ? 1 : 0)
        lastStatus = {
          ...lastStatus,
          sourceRoot: source,
          available: true,
          sessionsFound: res.scanned,
          sessionsImported: res.imported + res.updated,
          sessionsNew: res.imported,
          lastScanAt: Date.now(),
          lastError: null,
          health: allFailed ? healthFrom(n, lastStatus.lastSuccessAt !== null) : 'healthy',
          consecutiveFailures: allFailed ? n : 0,
          lastFailureAt: allFailed ? Date.now() : lastStatus.lastFailureAt,
          lastFailureDetail: allFailed
            ? (parseFailures[0] ?? '未知错误')
            : parseFailures.length > 0
              ? `部分文件解析失败: ${parseFailures.join('; ')}`
              : lastStatus.lastFailureDetail,
          lastSuccessAt: allFailed ? lastStatus.lastSuccessAt : Date.now()
        }
        if (allFailed) {
          ctx.log.error('all zcode rollouts failed to parse — 疑似上游改了格式')
        }
        ctx.log.info(
          `scan ok: ${res.scanned} found, ${res.imported} imported, ${res.updated} updated, ${res.skipped} unchanged`
        )
        return lastStatus
      } catch (err) {
        // 库在但打不开(被锁/写坏)必须转健康度,不能只记 lastError ——
        // 否则「读不到」与「没有会话」在界面上长得一样
        const n = lastStatus.consecutiveFailures + 1
        lastStatus = {
          ...lastStatus,
          lastError: String(err),
          health: healthFrom(n, lastStatus.lastSuccessAt !== null),
          consecutiveFailures: n,
          lastFailureAt: Date.now(),
          lastFailureDetail: failureDetail(err, lastStatus.sourceRoot || rolloutRoot)
        }
        ctx.log.error('scan failed:', err)
        return lastStatus
      }
    }

    ctx.ipc.handle('status', () => lastStatus)
    ctx.ipc.handle('scanNow', () => scan())

    zcodeRuntime.start = () => {
      if (!fs.existsSync(rolloutRoot)) {
        ctx.log.warn(`source root missing, watcher disabled: ${rolloutRoot}`)
        return
      }
      ctx.watcher.watch(
        [rolloutRoot],
        (changed) => {
          void (async () => {
            try {
              if (!fs.existsSync(dbPath)) {
                // legacy install: import straight from the rollout file
                const sessions = parseZcodeRollout(changed, fs.readFileSync(changed, 'utf-8'))
                await ingest().ingestSessions(sessions)
              } else {
                // db-backed install: the rollout file name carries the session id —
                // re-import just that session from the authoritative store
                const sessionId = path.basename(changed, '.jsonl').replace(/^model-io-/, '')
                const sessions = parseAgentSqliteSessions(dbPath, 'zcode', sessionId)
                const res = await ingest().ingestSessions(sessions)
                if (res.imported + res.updated > 0) {
                  ctx.log.info(`incremental import from ${path.basename(changed)}`)
                }
              }
              lastStatus = {
                ...lastStatus,
                health: healthFrom(0, true),
                consecutiveFailures: 0,
                lastSuccessAt: Date.now()
              }
            } catch (err) {
              // 同 capture-factory:增量失败必须落到状态,不能只写日志
              const n = lastStatus.consecutiveFailures + 1
              lastStatus = {
                ...lastStatus,
                health: healthFrom(n, lastStatus.lastSuccessAt !== null),
                consecutiveFailures: n,
                lastFailureAt: Date.now(),
                lastFailureDetail: failureDetail(err, changed)
              }
              ctx.log.warn(`incremental parse failed (${n}x) for ${changed}:`, err)
            }
          })()
        },
        { match: JSONL_RE, debounceMs: 1000 }
      )
      ctx.log.info(`watching ${rolloutRoot}`)
    }
  },

  start() {
    zcodeRuntime.start?.()
  }
}

export default plugin
