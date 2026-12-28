import fs from 'node:fs'
import path from 'node:path'
import type { MemorySQLPlugin } from '../../main/core/plugin-host'
import type { MemoriesService } from '../core-schema'
import { listWithin, withinRoot } from '../../main/core/safe-path'

/**
 * 登记式自定义 agent 监听:用户为"非内置支持"的 agent 登记
 * {agent 名, 项目目录, 文件模式}。命中的文件只读导入为记忆
 * (source = custom:<agent>:<file>),与内置适配器同库同搜索。
 */

interface WatchEntry {
  agent: string
  root: string
  /** comma/space separated suffixes: "AGENTS.md, CLAUDE.md, *.jsonl" */
  patterns: string
}

export function patternToRegExp(patterns: string): RegExp {
  const parts = patterns
    .split(/[,\s]+/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*')
      return `(^|[/\\\\])${escaped}$`
    })
  // 空模式必须永不匹配,绝不能生成 `/(?:)/i`(会匹配目录下所有文件)
  if (parts.length === 0) return /(?!)/
  return new RegExp(parts.join('|'), 'i')
}

/** 开发铁律 4:任何密钥/鉴权/连接配置文件一律拒绝导入,即使用户通配符命中也不读 */
export function isSecretFileName(filePath: string): boolean {
  const lower = path.basename(filePath).toLowerCase()
  if (!lower) return false
  if (
    lower === '.env' ||
    lower.startsWith('.env.') ||
    lower.startsWith('credentials') ||
    lower === 'auth.json' ||
    lower.startsWith('oauth') ||
    lower.includes('secret') ||
    (lower.includes('token') && lower.endsWith('.json')) ||
    lower.startsWith('id_rsa') ||
    lower.startsWith('id_ed25519') ||
    /\.(pem|key|p12|pfx)$/i.test(lower) ||
    lower === 'config.yaml' ||
    lower === 'config.yml' ||
    lower === 'config.toml' ||
    lower === 'mcp_config.json'
  ) {
    return true
  }
  return false
}

const MAX_WATCH_READ_BYTES = 32 * 1024

function readBoundedUtf8(file: string, maxBytes = MAX_WATCH_READ_BYTES): string {
  if (fs.lstatSync(file).isSymbolicLink()) return ''
  const fd = fs.openSync(file, 'r')
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile()) return ''
    const buf = Buffer.allocUnsafe(maxBytes)
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0)
    return bytesRead > 0 ? buf.subarray(0, bytesRead).toString('utf-8') : ''
  } finally {
    fs.closeSync(fd)
  }
}

function sanitizeAgent(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-')
}

const plugin: MemorySQLPlugin = {
  manifest: {
    id: 'capture-watcher',
    name: 'Capture: Custom agents (登记式)',
    version: '0.2.0',
    requires: ['core-schema']
  },

  init(ctx) {
    const getEntries = (): WatchEntry[] => ctx.settings.get('entries', [])

    const importFile = (abs: string, agent: string, root: string): void => {
      try {
        // 登记目录由用户指定,但读取前仍确认文件确实位于该目录内且不是敏感配置
        const file = withinRoot(root, abs, '登记文件')
        if (isSecretFileName(file)) {
          ctx.log.info(`skipped secret/config file: ${path.basename(file)}`)
          return
        }
        if (!fs.existsSync(file)) return
        const content = readBoundedUtf8(file).trim()
        if (!content) return
        const memories = ctx.services.use<MemoriesService>('memories')
        const res = memories.upsertMemory({
          kind: 'fact',
          content: content.slice(0, 8000),
          source: `custom:${agent}:${file.split(path.sep).join('/')}`
        })
        if (res.changed) ctx.log.info(`imported ${agent} memory: ${file}`)
      } catch (err) {
        ctx.log.warn(`failed to import ${abs}:`, err)
      }
    }

    const importRoot = (entry: WatchEntry): void => {
      const re = patternToRegExp(entry.patterns)
      for (const e of listWithin(entry.root, entry.root)) {
        if (e.isFile() && !isSecretFileName(e.name) && re.test(e.name)) {
          importFile(path.join(entry.root, e.name), entry.agent, entry.root)
        }
      }
    }

    ctx.ipc.handle('list', () => ({ entries: getEntries() }))

    ctx.ipc.handle('add', (payload) => {
      const { agent, root, patterns } = (payload ?? {}) as {
        agent?: string
        root?: string
        patterns?: string
      }
      const agentName = sanitizeAgent(agent ?? '')
      const rawRoot = (root ?? '').trim()
      if (!agentName) throw new Error('agent 名只能含字母/数字/-/_')
      if (!rawRoot) throw new Error('目录不能为空')
      const abs = path.resolve(rawRoot)
      // 登记目录必须真实存在且是目录(解析后即为绝对路径)
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error('目录不存在')
      const pats = (patterns ?? 'AGENTS.md, CLAUDE.md, MEMORY.md').trim() || 'AGENTS.md, CLAUDE.md, MEMORY.md'
      const entries = getEntries()
      if (entries.some((e) => e.agent === agentName && e.root === abs)) {
        throw new Error('该 agent + 目录已登记')
      }
      const next = [...entries, { agent: agentName, root: abs, patterns: pats }]
      ctx.settings.set('entries', next)
      importRoot(next[next.length - 1])
      watcherRuntime.attach?.(next[next.length - 1])
      return { entries: next }
    })

    // unwatch fns keyed per entry so remove() can unbind a live watcher
    const liveWatchers = new Map<string, () => void>()
    const keyOf = (agent: string, root: string): string => `${agent}|${root}`

    ctx.ipc.handle('remove', (payload) => {
      const { agent, root } = (payload ?? {}) as { agent?: string; root?: string }
      const next = getEntries().filter((e) => !(e.agent === agent && e.root === root))
      ctx.settings.set('entries', next)
      const un = liveWatchers.get(keyOf(agent ?? '', root ?? ''))
      if (un) {
        un()
        liveWatchers.delete(keyOf(agent ?? '', root ?? ''))
      }
      return { entries: next }
    })

    watcherRuntime.attach = (entry: WatchEntry): void => {
      const re = patternToRegExp(entry.patterns)
      const key = keyOf(entry.agent, entry.root)
      liveWatchers.get(key)?.()
      liveWatchers.set(
        key,
        ctx.watcher.watch([entry.root], (changed) => importFile(changed, entry.agent, entry.root), {
          match: re,
          debounceMs: 800
        })
      )
    }
    watcherRuntime.entries = getEntries
  },

  start() {
    for (const entry of watcherRuntime.entries?.() ?? []) {
      watcherRuntime.attach?.(entry)
    }
  }
}

const watcherRuntime: {
  attach?: (entry: WatchEntry) => void
  entries?: () => WatchEntry[]
} = {}

export default plugin
