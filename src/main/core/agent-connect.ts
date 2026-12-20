import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AGENT_BY_ID } from '../../shared/upstream-agents'
import { resolveHermesHome } from '../../plugins/capture-hermes/resolve-home'
import { app } from 'electron'
import { upsertDshPatch } from './dsh-patch'
import { upsertGooseConfig } from './goose-patch'
import { backupOnce } from './backup'

/**
 * 连接向导:为检测到的 agent 一键写入 MemorySQL 的 MCP 配置。
 * 幂等(重复执行覆盖同一条目),写入前备份原文件为 *.bak-memorysql。
 * 已验证格式:Codex(TOML append)、ZCode(http)、Claude Code(http)、
 * OpenCode(http);Gemini/Cursor 走社区文档格式(stdio/http)。
 */

export interface AgentConnector {
  id: string
  label: string
  /** agent 本机安装痕迹(配置或数据目录存在) */
  detect: (home: string, appData?: string, localAppData?: string) => boolean
  configPath: (home: string, appData?: string, localAppData?: string) => string
  apply: (configPath: string, mcpUrl: string, bridgePath: string) => string
  snippet: (mcpUrl: string, bridgePath: string) => string
  /**
   * 写后回读校验:返回 null 表示通过,否则返回给用户看的原因。
   *
   * 为什么必需 —— agent 侧的失败常常是**静默**的:OpenCode ≥2.0 会把缺 `type`
   * 的 mcp 条目判为 legacy 直接丢弃,只在自己日志里留一行 WARN,而连接向导却报告
   * 「已配置成功」。写完不回读,我们永远不知道自己写的东西有没有被接受。
   */
  verify?: (configPath: string, mcpUrl: string) => string | null
}

/**
 * 剥离 UTF-8 BOM、字符串外的 `//` 行注释与 `/* ... *\/` 块注释、以及尾逗号,
 * 使 `deveco.jsonc` / `mimocode.jsonc` 等 JSONC 配置文件可直接解析与回读。
 */
export function stripJsonc(raw: string): string {
  const src = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  let noComments = ''
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    if (ch === '"') {
      let j = i + 1
      while (j < src.length) {
        if (src[j] === '\\') {
          j += 2
          continue
        }
        if (src[j] === '"') {
          j += 1
          break
        }
        j += 1
      }
      noComments += src.slice(i, j)
      i = j
      continue
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i += 1
      continue
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      if (end < 0) throw new SyntaxError('JSONC 块注释未闭合')
      i = end + 2
      continue
    }
    noComments += ch
    i += 1
  }

  let clean = ''
  i = 0
  while (i < noComments.length) {
    const ch = noComments[i]
    if (ch === '"') {
      let j = i + 1
      while (j < noComments.length) {
        if (noComments[j] === '\\') {
          j += 2
          continue
        }
        if (noComments[j] === '"') {
          j += 1
          break
        }
        j += 1
      }
      clean += noComments.slice(i, j)
      i = j
      continue
    }
    if (ch === ',') {
      let k = i + 1
      while (k < noComments.length && /\s/.test(noComments[k])) k += 1
      if (noComments[k] === '}' || noComments[k] === ']') {
        i += 1
        continue
      }
    }
    clean += ch
    i += 1
  }
  return clean
}

function parseJsoncPlainObject(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(stripJsonc(raw))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyntaxError('根节点必须是 JSON 对象')
  }
  return parsed as Record<string, unknown>
}

/** 极简 JSONPath 取值,支持 `$.a.b` 与 `a.b` 两种写法 */
function pickPath(root: unknown, jsonpath: string): unknown {
  const p = jsonpath.replace(/^\$\.?/, '')
  let node: unknown = root
  for (const key of p ? p.split('.') : []) {
    if (typeof node !== 'object' || node === null) return undefined
    node = (node as Record<string, unknown>)[key]
  }
  return node
}

/** 通用 JSON/JSONC 回读校验,期望值全部来自契约台账(upstream/agents.ts) */
function verifyJsonEntry(
  configPath: string,
  jsonpath: string,
  requiredKeys: string[],
  valueHints: Record<string, string> = {}
): string | null {
  if (!fs.existsSync(configPath)) return `配置文件不存在:${configPath}`
  let root: Record<string, unknown>
  try {
    root = parseJsoncPlainObject(fs.readFileSync(configPath, 'utf-8'))
  } catch (e) {
    return `配置文件不是有效 JSON:${String(e)}`
  }
  const entry = pickPath(root, jsonpath)
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    return `回读失败:配置里找不到 ${jsonpath}(该 agent 可能已改配置结构)`
  }
  const obj = entry as Record<string, unknown>
  const missing = requiredKeys.filter((k) => obj[k] === undefined || obj[k] === null)
  if (missing.length) {
    return `回读失败:${jsonpath} 缺少必需键 ${missing.join(', ')}(该 agent 可能因此忽略这条配置)`
  }
  const bad = Object.entries(valueHints).filter(([k, v]) => obj[k] !== v)
  if (bad.length) {
    return `回读失败:${bad.map(([k, v]) => `${k} 应为 ${v},实为 ${JSON.stringify(obj[k])}`).join('; ')}`
  }
  return null
}

/**
 * 给 JSON 类 connector 生成 verify —— 期望值取自契约台账,不多写一份。
 * URL 会被替换成 <url> 再返回,避免把本机端口/配置路径泄进面向用户的报错。
 * TOML(codex)/ YAML(hermes)不做 JSONPath 校验,故不给它们挂 verify。
 */
function ledgerVerify(agentId: string): AgentConnector['verify'] {
  const c = AGENT_BY_ID.get(agentId)
  if (!c?.mcp) return undefined
  const { jsonpath, requiredKeys, valueHints } = c.mcp
  return (configPath: string, mcpUrl: string): string | null => {
    const err = verifyJsonEntry(configPath, jsonpath, requiredKeys, valueHints)
    return err ? err.split(mcpUrl).join('<url>') : null
  }
}

function mergeJson(
  configPath: string,
  mutate: (root: Record<string, unknown>) => void
): string {
  let root: Record<string, unknown> = {}
  if (fs.existsSync(configPath)) {
    backupOnce(configPath)
    try {
      root = parseJsoncPlainObject(fs.readFileSync(configPath, 'utf-8'))
    } catch {
      throw new Error(`${configPath} 不是有效 JSON,请先手工修复`)
    }
  }
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  mutate(root)
  fs.writeFileSync(configPath, JSON.stringify(root, null, 2), 'utf-8')
  return configPath
}

function setNested(root: Record<string, unknown>, keys: string[], value: unknown): void {
  let node = root
  for (const key of keys.slice(0, -1)) {
    if (typeof node[key] !== 'object' || node[key] === null || Array.isArray(node[key])) node[key] = {}
    node = node[key] as Record<string, unknown>
  }
  node[keys[keys.length - 1]] = value
}

export function upsertTomlBlock(configPath: string, block: string, header: string): string {
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  const existed = fs.existsSync(configPath)
  const raw = existed ? fs.readFileSync(configPath, 'utf-8') : ''
  // 对用户 TOML 的手术必须写前备份,改坏才有可回滚副本
  if (existed) backupOnce(configPath)
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  const escaped = header.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // 锚定行首 `^`,避免命中 `# [mcp_servers.memorysql]` 注释行;连同 `.env` 等子表一并替换
  const ownHeaderRe = new RegExp(`^\\[mcp_servers\\.${escaped}(?:\\.[^\\]]+)?\\]\\s*(?:#.*)?$`)
  const anyTableHeaderRe = /^\[\[?[A-Za-z0-9_.'"-]+(?:\s*\.\s*[A-Za-z0-9_.'"-]+)*\]\]?\s*(?:#.*)?$/
  const lines = raw.length > 0 ? raw.split(/\r?\n/) : []
  const blockLines = block.trimEnd().split(/\r?\n/)

  const out: string[] = []
  let replaced = false
  let i = 0
  while (i < lines.length) {
    const trimmedStart = lines[i].trimStart()
    if (ownHeaderRe.test(trimmedStart)) {
      if (!replaced) {
        out.push(...blockLines)
        replaced = true
      }
      i += 1
      while (i < lines.length) {
        const nextTrimmed = lines[i].trimStart()
        if (anyTableHeaderRe.test(nextTrimmed) && !ownHeaderRe.test(nextTrimmed)) {
          if (out.length > 0 && out[out.length - 1].trim() !== '') out.push('')
          break
        }
        i += 1
      }
      continue
    }
    out.push(lines[i])
    i += 1
  }

  while (out.length > 0 && out[out.length - 1].trim() === '') out.pop()
  if (!replaced) {
    if (out.length > 0) out.push('')
    out.push(...blockLines)
  }
  fs.writeFileSync(configPath, out.join(eol) + eol, 'utf-8')
  return configPath
}

export function bridgeScriptPath(): string {
  if (app?.isPackaged) {
    return path.join(process.resourcesPath, 'mcp-bridge.mjs')
  }
  const appPath = typeof app?.getAppPath === 'function' ? app.getAppPath() : process.cwd()
  return path.join(appPath, 'scripts', 'mcp-bridge.mjs')
}

export function mcpUrl(port: number): string {
  return `http://127.0.0.1:${port}/mcp`
}

/** 从 MCP URL 提取非默认端口(8642 缺省无需写 env,顺延到 8643 等端口时必须注入给 stdio 桥) */
function nonDefaultMcpPort(url: string): string | null {
  try {
    const port = new URL(url).port
    return port && port !== '8642' ? port : null
  } catch {
    return null
  }
}

const GEMINI_CLI_MARKERS = [
  'settings.json',
  'oauth_creds.json',
  'google_accounts.json',
  'tmp',
  'history'
]

/** 仅安装 Antigravity 时也会建 `~/.gemini/{antigravity,config}`,不能把空壳 `~/.gemini` 误判为 Gemini CLI */
export function hasGeminiCliInstall(home: string): boolean {
  const dir = path.join(home, '.gemini')
  if (!fs.existsSync(dir)) return false
  return GEMINI_CLI_MARKERS.some((m) => fs.existsSync(path.join(dir, m)))
}

/** hermes-home 根目录下「找 ACTIVE profile 的 config.yaml」需要的最小 IO(注入以便单测) */
interface HermesIo {
  exists: (p: string) => boolean
  profiles: (dir: string) => Array<{ name: string; isDirectory(): boolean }>
  mtime: (p: string) => number
}

const hermesFsIo: HermesIo = {
  exists: fs.existsSync,
  profiles: (dir) => fs.readdirSync(dir, { withFileTypes: true }),
  mtime: (p) => fs.statSync(p).mtimeMs
}

/**
 * 在若干 hermes-home 根下找 ACTIVE profile 的 config.yaml:
 * 默认 daily profile → 根级 config.yaml → 改动时间最近的 profile。
 */
export function hermesConfigInRoots(roots: string[], io: HermesIo = hermesFsIo): string | null {
  for (const root of roots) {
    const direct = [path.join(root, 'profiles', 'daily', 'config.yaml'), path.join(root, 'config.yaml')]
    const hit = direct.find((c) => io.exists(c))
    if (hit) return hit
  }
  let best: { p: string; m: number } | null = null
  for (const root of roots) {
    try {
      for (const e of io.profiles(path.join(root, 'profiles'))) {
        if (!e.isDirectory()) continue
        const p = path.join(root, 'profiles', e.name, 'config.yaml')
        if (!io.exists(p)) continue
        const m = io.mtime(p)
        if (!best || m > best.m) best = { p, m }
      }
    } catch {
      /* no profiles dir */
    }
  }
  return best?.p ?? null
}

/**
 * hermes-home 候选根。**探测链必须复用 resolveHermesHome()**(注册表 → 各盘符 → home):
 * 2026-12-05 之前这里写死 `D:\Hermes Agent CN Desktop\data\hermes-home` + `~/hermes-home`,
 * 而用户机器实际装在 G 盘 —— 捕获插件找得到库,连接向导却报「未检测到 Hermes」,
 * 同一台机器上两个功能对「装没装」给出相反答案。非 CN Desktop 的安装再兜底两个常见位置。
 */
function hermesHomeRoots(): string[] {
  const roots: string[] = []
  const resolved = resolveHermesHome(undefined)
  if (resolved) roots.push(resolved)
  roots.push(path.join(os.homedir(), 'hermes-home'), path.join(os.homedir(), '.hermes'))
  return [...new Set(roots)]
}

/** Locate the ACTIVE Hermes profile config.yaml */
function hermesProfileConfig(): string | null {
  return hermesConfigInRoots(hermesHomeRoots())
}

const HTTP_ENTRY = (url: string) => ({ type: 'http', url })




const HERMES_SERVERS_HEADER_RE = /^mcp_servers:\s*(?:\{\s*\}|null|~)?\s*(#.*)?$/
const HERMES_MEMORYSQL_KEY_RE = /^memorysql:\s*(?:\{\s*\}|null|~)?\s*(?:#.*)?$/

function yamlIndentOf(line: string): number {
  return line.length - line.trimStart().length
}

/**
 * Hermes Agent(NousResearch/hermes-agent,含 CN Desktop 打包版):
 * config.yaml 顶层 `mcp_servers:`,支持 Streamable HTTP `url:`。
 * YAML 无解析依赖的按缩进行手术:兼容 CRLF、`mcp_servers: {}` 空映射与 `#` 注释,
 * 文件里已有 mcp_servers 时把条目更新/插到其下,否则整块追加到文件末尾;写前备份,幂等。
 */
export function upsertHermesYaml(configPath: string, mcpUrl: string): string {
  if (/[\r\n]/.test(mcpUrl)) throw new Error(`非法的 MCP 端点: ${mcpUrl}`)
  fs.mkdirSync(path.dirname(configPath), { recursive: true })
  const existed = fs.existsSync(configPath)
  const raw = existed ? fs.readFileSync(configPath, 'utf-8') : ''
  if (existed) backupOnce(configPath)
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  const out = raw === '' ? [] : raw.split(/\r?\n/)
  while (out.length > 0 && out[out.length - 1].trim() === '') out.pop()

  // ⚠ 不要写 `trust: "untrusted"`(2026-12-05 修正,旧版连接器写了):Hermes ≥0.21.0
  // (mcp_tool.py 的 _trust_gate_check)对 untrusted 服务器上「没有 readOnlyHint=true
  // 注解的工具」**每次调用都走审批门**;MemorySQL 的工具不带注解 → agent 每调一次
  // memory_get_context 都得用户点批准,「主动调用」直接作废。不写 trust 键 = 默认 full。
  const buildEntry = (indent: number): string[] => {
    const pad = ' '.repeat(indent)
    const inner = ' '.repeat(indent + 2)
    return [
      `${pad}memorysql:`,
      `${inner}url: ${JSON.stringify(mcpUrl)}`,
      // 先探 server/discover、被拒再回落 initialize:新旧版本 Hermes 都认这个值
      `${inner}protocol: "stateless"`
    ]
  }

  const hdrIdx = out.findIndex(
    (l) => yamlIndentOf(l) === 0 && HERMES_SERVERS_HEADER_RE.test(l.trimEnd())
  )
  if (hdrIdx < 0) {
    if (out.length > 0) out.push('')
    out.push('mcp_servers:', ...buildEntry(2))
  } else {
    const headerComment = HERMES_SERVERS_HEADER_RE.exec(out[hdrIdx].trimEnd())?.[1]
    out[hdrIdx] = headerComment ? `mcp_servers: ${headerComment}` : 'mcp_servers:'

    let childIndent = 2
    let childIndentKnown = false
    let extentEnd = out.length
    for (let i = hdrIdx + 1; i < out.length; i++) {
      const l = out[i]
      const trimmed = l.trim()
      if (trimmed === '' || trimmed.startsWith('#')) continue
      const ind = yamlIndentOf(l)
      if (ind === 0) {
        extentEnd = i
        break
      }
      if (!childIndentKnown) {
        childIndent = ind
        childIndentKnown = true
      }
    }

    let blockIdx = -1
    for (let i = hdrIdx + 1; i < extentEnd; i++) {
      const l = out[i]
      if (yamlIndentOf(l) === childIndent && HERMES_MEMORYSQL_KEY_RE.test(l.trimStart())) {
        blockIdx = i
        break
      }
    }

    if (blockIdx >= 0) {
      let end = blockIdx + 1
      while (end < extentEnd) {
        const l = out[end]
        const trimmed = l.trim()
        if (trimmed === '' || trimmed.startsWith('#')) {
          const nextMeaningful = out
            .slice(end + 1, extentEnd)
            .findIndex((x) => x.trim() !== '' && !x.trim().startsWith('#'))
          if (nextMeaningful < 0) break
          const nextLine = out[end + 1 + nextMeaningful]
          if (yamlIndentOf(nextLine) <= childIndent) break
          end++
          continue
        }
        if (yamlIndentOf(l) <= childIndent) break
        end++
      }
      out.splice(blockIdx, end - blockIdx, ...buildEntry(childIndent))
    } else {
      let insertAt = extentEnd
      while (
        insertAt > hdrIdx + 1 &&
        (out[insertAt - 1].trim() === '' ||
          (yamlIndentOf(out[insertAt - 1]) === 0 && out[insertAt - 1].trimStart().startsWith('#')))
      ) {
        insertAt--
      }
      out.splice(insertAt, 0, ...buildEntry(childIndent))
    }
  }

  fs.writeFileSync(configPath, out.join(eol) + eol, 'utf-8')
  return configPath
}

export const AGENT_CONNECTORS: AgentConnector[] = [
  {
    id: 'codex',
    label: 'Codex CLI',
    detect: (home) => fs.existsSync(path.join(home, '.codex')),
    configPath: (home) => path.join(home, '.codex', 'config.toml'),
    apply: (configPath, url, bridge) => {
      const port = nonDefaultMcpPort(url)
      const lines = [
        '[mcp_servers.memorysql]',
        'command = "node"',
        `args = ["${bridge.replace(/\\/g, '\\\\')}"]`,
        ...(port ? [`env = { MEMORYSQL_MCP_PORT = "${port}" }`] : []),
        'startup_timeout_sec = 30'
      ]
      return upsertTomlBlock(configPath, lines.join('\n'), 'memorysql')
    },
    snippet: (url, bridge) => {
      const port = nonDefaultMcpPort(url)
      const envLine = port ? `\nenv = { MEMORYSQL_MCP_PORT = "${port}" }` : ''
      return `# ~/.codex/config.toml 追加:\n[mcp_servers.memorysql]\ncommand = "node"\nargs = ["${bridge.replace(/\\/g, '\\\\')}"]${envLine}`
    }
  },
  {
    id: 'zcode',
    label: 'ZCode',
    detect: (home) => fs.existsSync(path.join(home, '.zcode')),
    configPath: (home) => path.join(home, '.zcode', 'cli', 'config.json'),
    apply: (configPath, url) =>
      mergeJson(configPath, (root) => {
        setNested(root, ['mcp', 'servers', 'memorysql'], HTTP_ENTRY(url))
      }),
    snippet: (url) =>
      `// ~/.zcode/cli/config.json 的 mcp.servers 中加:\n"memorysql": { "type": "http", "url": "${url}" }`,
    verify: ledgerVerify('zcode')
  },
  {
    id: 'claudecode',
    label: 'Claude Code',
    detect: (home) => fs.existsSync(path.join(home, '.claude')),
    configPath: (home) => path.join(home, '.claude.json'),
    apply: (configPath, url) =>
      mergeJson(configPath, (root) => {
        setNested(root, ['mcpServers', 'memorysql'], HTTP_ENTRY(url))
      }),
    snippet: (url) =>
      `claude mcp add --transport http memorysql ${url}\n# 或 ~/.claude.json 的 mcpServers 中加:\n"memorysql": { "type": "http", "url": "${url}" }`,
    verify: ledgerVerify('claudecode')
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    detect: (home) => hasGeminiCliInstall(home),
    configPath: (home) => path.join(home, '.gemini', 'settings.json'),
    apply: (configPath, url, bridge) => {
      const port = nonDefaultMcpPort(url)
      return mergeJson(configPath, (root) => {
        setNested(root, ['mcpServers', 'memorysql'], {
          command: 'node',
          args: [bridge],
          ...(port ? { env: { MEMORYSQL_MCP_PORT: port } } : {})
        })
      })
    },
    snippet: (url, bridge) => {
      const port = nonDefaultMcpPort(url)
      const envPart = port ? `, "env": { "MEMORYSQL_MCP_PORT": "${port}" }` : ''
      return `// ~/.gemini/settings.json 的 mcpServers 中加:\n"memorysql": { "command": "node", "args": ["${bridge.replace(/\\/g, '\\\\')}"]${envPart} }`
    },
    verify: ledgerVerify('gemini')
  },
  {
    id: 'qwencode',
    label: 'Qwen Code',
    detect: (home) => fs.existsSync(path.join(home, '.qwen')),
    configPath: (home) => path.join(home, '.qwen', 'settings.json'),
    apply: (configPath, url, bridge) => {
      const port = nonDefaultMcpPort(url)
      return mergeJson(configPath, (root) => {
        setNested(root, ['mcpServers', 'memorysql'], {
          command: 'node',
          args: [bridge],
          ...(port ? { env: { MEMORYSQL_MCP_PORT: port } } : {})
        })
      })
    },
    snippet: (url, bridge) => {
      const port = nonDefaultMcpPort(url)
      const envPart = port ? `, "env": { "MEMORYSQL_MCP_PORT": "${port}" }` : ''
      return `// ~/.qwen/settings.json 的 mcpServers 中加:\n"memorysql": { "command": "node", "args": ["${bridge.replace(/\\/g, '\\\\')}"]${envPart} }`
    },
    verify: ledgerVerify('qwencode')
  },
  {
    id: 'kimicli',
    label: 'Kimi CLI',
    detect: (home) => fs.existsSync(path.join(home, '.kimi')),
    configPath: (home) => path.join(home, '.kimi', 'mcp.json'),
    apply: (configPath, url) =>
      mergeJson(configPath, (root) => {
        setNested(root, ['mcpServers', 'memorysql'], { url })
      }),
    snippet: (url) =>
      `kimi mcp add --transport http memorysql ${url}\n// 或 ~/.kimi/mcp.json:\n{\n  "mcpServers": {\n    "memorysql": { "url": "${url}" }\n  }\n}`,
    verify: ledgerVerify('kimicli')
  },
  {
    id: 'codebuddy',
    label: 'CodeBuddy Code',
    detect: (home) => fs.existsSync(path.join(home, '.codebuddy')),
    configPath: (home) => path.join(home, '.codebuddy', 'mcp.json'),
    apply: (configPath, url) =>
      mergeJson(configPath, (root) => {
        setNested(root, ['mcpServers', 'memorysql'], HTTP_ENTRY(url))
      }),
    snippet: (url) =>
      `// ~/.codebuddy/mcp.json:\n{\n  "mcpServers": {\n    "memorysql": { "type": "http", "url": "${url}" }\n  }\n}`,
    verify: ledgerVerify('codebuddy')
  },
  {
    id: 'workbuddy',
    label: 'WorkBuddy',
    detect: (home) => fs.existsSync(path.join(home, '.workbuddy')),
    configPath: (home) => path.join(home, '.workbuddy', 'mcp.json'),
    apply: (configPath, url) =>
      mergeJson(configPath, (root) => {
        setNested(root, ['mcpServers', 'memorysql'], { url, disabled: false })
      }),
    snippet: (url) =>
      `// ~/.workbuddy/mcp.json:\n{\n  "mcpServers": {\n    "memorysql": { "url": "${url}", "disabled": false }\n  }\n}`,
    verify: ledgerVerify('workbuddy')
  },
  {
    id: 'qoder',
    label: 'Qoder CLI / CN',
    detect: (home) =>
      fs.existsSync(path.join(home, '.qoder')) || fs.existsSync(path.join(home, '.qoder-cn')),
    configPath: (home) => {
      const g = path.join(home, '.qoder')
      const base = fs.existsSync(g) ? g : path.join(home, '.qoder-cn')
      return path.join(base, 'settings.json')
    },
    apply: (configPath, url) =>
      mergeJson(configPath, (root) => {
        setNested(root, ['mcpServers', 'memorysql'], HTTP_ENTRY(url))
      }),
    snippet: (url) =>
      `qoder mcp add --transport http memorysql ${url}\n// 或 settings.json 的 mcpServers 中加:\n{\n  "mcpServers": {\n    "memorysql": { "type": "http", "url": "${url}" }\n  }\n}`,
    verify: ledgerVerify('qoder')
  },
  {
    id: 'cursor',
    label: 'Cursor',
    detect: (home, appData) =>
      fs.existsSync(path.join(home, '.cursor')) ||
      fs.existsSync(path.join(home, '.config', 'Cursor')) ||
      fs.existsSync(path.join(appData || path.join(home, 'AppData', 'Roaming'), 'Cursor')),
    configPath: (home) => path.join(home, '.cursor', 'mcp.json'),
    apply: (configPath, url) =>
      mergeJson(configPath, (root) => {
        setNested(root, ['mcpServers', 'memorysql'], HTTP_ENTRY(url))
      }),
    snippet: (url) =>
      `// ~/.cursor/mcp.json:\n{\n  "mcpServers": {\n    "memorysql": { "type": "http", "url": "${url}" }\n  }\n}`,
    verify: ledgerVerify('cursor')
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    detect: (home, _appData, localAppData) =>
      fs.existsSync(path.join(home, '.local', 'share', 'opencode')) ||
      fs.existsSync(path.join(localAppData || path.join(home, 'AppData', 'Local'), 'opencode')),
    configPath: (home) => path.join(home, '.config', 'opencode', 'opencode.json'),
    // `type` is required since OpenCode v2: without it the entry is silently
    // dropped by config normalization ("omitted enabled-only legacy MCP entry"),
    // so the server never connects and the failure is invisible to the user.
    apply: (configPath, url) =>
      mergeJson(configPath, (root) => {
        setNested(root, ['mcp', 'memorysql'], { type: 'remote', url, enabled: true })
      }),
    snippet: (url) =>
      `// ~/.config/opencode/opencode.json:\n{\n  "mcp": {\n    "memorysql": { "type": "remote", "url": "${url}", "enabled": true }\n  }\n}\n\n// v2 起 type 必填;缺失会被 opencode 静默丢弃(日志: omitted enabled-only legacy MCP entry)`,
    verify: ledgerVerify('opencode')
  },
  {
    id: 'hermes',
    label: 'Hermes Agent (CN Desktop)',
    detect: () => hermesProfileConfig() !== null,
    configPath: () => hermesProfileConfig() ?? '',
    apply: (_configPath, url) => {
      const cfg = hermesProfileConfig()
      if (!cfg) throw new Error('未找到 Hermes 配置(config.yaml)')
      return upsertHermesYaml(cfg, url)
    },
    snippet: (url) =>
      `# Hermes profile 的 config.yaml 追加:\nmcp_servers:\n  memorysql:\n    url: "${url}"\n    protocol: "stateless"\n\n# 修改后在 Hermes 里执行 /reload-mcp 热加载(不要加 trust: untrusted —— 会让每次工具调用都弹审批)`
  },
  {
    id: 'dsh',
    label: 'DeepSeek Harness',
    detect: (home) =>
      fs.existsSync(path.join(home, '.dsh')) ||
      (process.env.DSH_HOME ? fs.existsSync(path.join(process.env.DSH_HOME, 'sessions')) : false),
    configPath: (home) =>
      process.env.DSH_HOME?.trim()
        ? path.join(process.env.DSH_HOME, 'cordis.patch.yml')
        : path.join(home, '.dsh', 'cordis.patch.yml'),
    apply: (configPath, url) => upsertDshPatch(configPath, url),
    snippet: (url) =>
      `# ~/.dsh/cordis.patch.yml 追加(DeepSeek Harness 的 MCP 是 cordis 补丁条目):\n- insert:\n    - id: memorysql\n      name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        serverName: memorysql\n        transport: streamable-http\n        url: "${url}"\n\n# 改完重启 dsh 生效;工具以 mcp__memorysql__<tool> 形式暴露`
  },

  // ───────── 2026-11-10 批(Magpie 名单补全,证据级见台账)─────────
  {
    id: 'goose',
    label: 'Goose',
    detect: (home, appData) =>
      fs.existsSync(path.join(home, '.local', 'share', 'goose')) ||
      fs.existsSync(path.join(home, 'Library', 'Application Support', 'Block', 'goose')) ||
      fs.existsSync(path.join(appData || path.join(home, 'AppData', 'Roaming'), 'Block', 'goose')),
    configPath: (home, appData) =>
      process.platform === 'win32'
        ? path.join(
            appData || path.join(home, 'AppData', 'Roaming'),
            'Block',
            'goose',
            'config',
            'config.yaml'
          )
        : path.join(home, '.config', 'goose', 'config.yaml'),
    apply: (configPath, url) => upsertGooseConfig(configPath, url),
    snippet: (url) =>
      `# ~/.config/goose/config.yaml(Windows %APPDATA%\\Block\\goose\\config\\config.yaml)的 extensions 段:\nextensions:\n  memorysql:\n    enabled: true\n    type: streamable_http\n    name: memorysql\n    uri: "${url}"\n\n# 注意键是 uri 不是 url;改完重启 goose 生效`
  },

  {
    id: 'copilot',
    label: 'GitHub Copilot CLI',
    detect: (home) => fs.existsSync(path.join(home, '.copilot')),
    configPath: (home) => path.join(home, '.copilot', 'mcp-config.json'),
    apply: (configPath, url) =>
      mergeJson(configPath, (root) => {
        setNested(root, ['mcpServers', 'memorysql'], { type: 'http', url, tools: ['*'] })
      }),
    snippet: (url) =>
      `copilot mcp add --transport http memorysql ${url}
// 或 ~/.copilot/mcp-config.json:
{
  "mcpServers": {
    "memorysql": { "type": "http", "url": "${url}", "tools": ["*"] }
  }
}`,
    verify: ledgerVerify('copilot')
  },
  {
    id: 'cline',
    label: 'Cline CLI',
    detect: (home) => {
      const clineDir = process.env.CLINE_DIR?.trim()
      return clineDir ? fs.existsSync(clineDir) : fs.existsSync(path.join(home, '.cline'))
    },
    configPath: (home) => {
      const clineDir = process.env.CLINE_DIR?.trim()
      return clineDir
        ? path.join(clineDir, 'data', 'cline_mcp_settings.json')
        : path.join(home, '.cline', 'data', 'cline_mcp_settings.json')
    },
    apply: (configPath, url) =>
      mergeJson(configPath, (root) => {
        setNested(root, ['mcpServers', 'memorysql'], { type: 'streamableHttp', url })
      }),
    snippet: (url) =>
      `// ~/.cline/data/cline_mcp_settings.json:\n{\n  "mcpServers": {\n    "memorysql": { "type": "streamableHttp", "url": "${url}" }\n  }\n}`,
    verify: ledgerVerify('cline')
  },
  {
    id: 'pi',
    label: 'Pi',
    detect: (home) => fs.existsSync(path.join(home, '.pi', 'agent')),
    configPath: (home) => path.join(home, '.pi', 'agent', 'mcp.json'),
    apply: (configPath, url) =>
      mergeJson(configPath, (root) => {
        setNested(root, ['mcpServers', 'memorysql'], { url })
      }),
    snippet: (url) =>
      `// ~/.pi/agent/mcp.json:\n{\n  "mcpServers": {\n    "memorysql": { "url": "${url}" }\n  }\n}`,
    verify: ledgerVerify('pi')
  },
  {
    id: 'omp',
    label: 'omp (oh-my-pi)',
    detect: (home) => fs.existsSync(path.join(home, '.omp')),
    configPath: (home) => path.join(home, '.omp', 'agent', 'mcp.json'),
    apply: (configPath, url) =>
      mergeJson(configPath, (root) => {
        setNested(root, ['mcpServers', 'memorysql'], { url })
      }),
    snippet: (url) =>
      `// ~/.omp/agent/mcp.json(Pi 系形状,family 证据,装好后复核):\n{\n  "mcpServers": {\n    "memorysql": { "url": "${url}" }\n  }\n}`,
    verify: ledgerVerify('omp')
  },
  {
    id: 'omo',
    label: 'OmO',
    detect: (home) =>
      fs.existsSync(path.join(home, '.omo')) || fs.existsSync(path.join(home, '.senpi')),
    configPath: (home) => {
      const omoDir = path.join(home, '.omo')
      const senpiDir = path.join(home, '.senpi')
      const base = fs.existsSync(omoDir) || !fs.existsSync(senpiDir) ? omoDir : senpiDir
      return path.join(base, 'agent', 'mcp.json')
    },
    apply: (configPath, url) =>
      mergeJson(configPath, (root) => {
        setNested(root, ['mcpServers', 'memorysql'], { url })
      }),
    snippet: (url) =>
      `// ~/.omo/agent/mcp.json(上游 setup 文档;形状按 Pi 系推断,装好后复核):\n{\n  "mcpServers": {\n    "memorysql": { "url": "${url}" }\n  }\n}`,
    verify: ledgerVerify('omo')
  },
  {
    id: 'deveco',
    label: 'DevEco Code',
    detect: (home, _appData, localAppData) =>
      fs.existsSync(path.join(home, '.local', 'share', 'deveco')) ||
      fs.existsSync(path.join(localAppData || path.join(home, 'AppData', 'Local'), 'deveco')),
    configPath: (home) => path.join(home, '.config', 'deveco', 'deveco.jsonc'),
    apply: (configPath, url) =>
      mergeJson(configPath, (root) => {
        setNested(root, ['mcp', 'memorysql'], { type: 'remote', url, enabled: true })
      }),
    snippet: (url) =>
      `// ~/.config/deveco/deveco.jsonc(opencode 形状,v2 起 type 必填):\n{\n  "mcp": {\n    "memorysql": { "type": "remote", "url": "${url}", "enabled": true }\n  }\n}`,
    verify: ledgerVerify('deveco')
  },
  {
    id: 'mimocode',
    label: 'MiMo Code',
    detect: (home, _appData, localAppData) =>
      fs.existsSync(path.join(home, '.local', 'share', 'mimocode')) ||
      fs.existsSync(path.join(localAppData || path.join(home, 'AppData', 'Local'), 'mimocode')),
    configPath: (home) => path.join(home, '.config', 'mimocode', 'mimocode.jsonc'),
    apply: (configPath, url) =>
      mergeJson(configPath, (root) => {
        setNested(root, ['mcp', 'memorysql'], { type: 'remote', url, enabled: true })
      }),
    snippet: (url) =>
      `// ~/.config/mimocode/mimocode.jsonc(opencode 形状,type 必填):\n{\n  "mcp": {\n    "memorysql": { "type": "remote", "url": "${url}", "enabled": true }\n  }\n}`,
    verify: ledgerVerify('mimocode')
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    detect: (home) =>
      fs.existsSync(path.join(home, '.gemini', 'antigravity')) ||
      fs.existsSync(path.join(home, '.gemini', 'antigravity-cli')) ||
      fs.existsSync(path.join(home, '.gemini', 'config', 'mcp_config.json')),
    configPath: (home) => path.join(home, '.gemini', 'config', 'mcp_config.json'),
    apply: (configPath, url) =>
      mergeJson(configPath, (root) => {
        setNested(root, ['mcpServers', 'memorysql'], { url })
      }),
    snippet: (url) =>
      `agy mcp add --type http memorysql ${url}\n// 或 ~/.gemini/config/mcp_config.json(Streamable HTTP;老版本 IDE 可把 url 改为 serverUrl):\n{\n  "mcpServers": {\n    "memorysql": { "url": "${url}" }\n  }\n}`,
    verify: ledgerVerify('antigravity')
  }
]

export interface AgentConnectResult {
  id: string
  label: string
  detected: boolean
  /** 配置已写入**且回读校验通过。校验不过时为 false,原因见 verifyError */
  configured: boolean
  configPath: string | null
  snippet: string
  /** 写后回读失败的原因(成功时为 null)——不填这个,用户就只能对着「已配置」干瞪眼 */
  verifyError: string | null
}

function resolveWinAppData(
  home: string,
  appData?: string,
  localAppData?: string
): { appData?: string; localAppData?: string } {
  const effectiveAppData =
    appData ??
    (process.platform === 'win32'
      ? process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming')
      : undefined)
  const effectiveLocalAppData =
    localAppData ??
    (process.platform === 'win32'
      ? process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local')
      : undefined)
  return { appData: effectiveAppData, localAppData: effectiveLocalAppData }
}

export function connectAgent(
  agentId: string,
  port: number,
  appData?: string,
  localAppData?: string
): AgentConnectResult {
  const connector = AGENT_CONNECTORS.find((a) => a.id === agentId)
  const home = os.homedir()
  if (!connector) throw new Error(`不支持的 agent: ${agentId}`)
  const dirs = resolveWinAppData(home, appData, localAppData)
  const url = mcpUrl(port)
  const bridge = bridgeScriptPath()
  const detected = connector.detect(home, dirs.appData, dirs.localAppData)
  const snippet = connector.snippet(url, bridge)
  let configPath: string | null = null
  let configured = false
  let verifyError: string | null = null
  if (detected) {
    configPath = connector.configPath(home, dirs.appData, dirs.localAppData)
    connector.apply(configPath, url, bridge)
    // 写完必须回读:agent 侧可能静默丢弃我们写的配置(见 AgentConnector.verify)
    verifyError = connector.verify ? connector.verify(configPath, url) : null
    configured = verifyError === null
  }
  return {
    id: connector.id,
    label: connector.label,
    detected,
    configured,
    configPath,
    snippet,
    verifyError
  }
}

/**
 * 纯只读获取某家 agent 的检测状态、配置路径与手工配置片段。
 * 绝不执行 apply / 绝不创建或修改任何外部配置文件(设置页挂载时会对全部连接器调用它)。
 */
export function agentSnippet(
  agentId: string,
  port: number,
  appData?: string,
  localAppData?: string
): AgentConnectResult {
  const connector = AGENT_CONNECTORS.find((a) => a.id === agentId)
  const home = os.homedir()
  if (!connector) throw new Error(`不支持的 agent: ${agentId}`)
  const dirs = resolveWinAppData(home, appData, localAppData)
  const url = mcpUrl(port)
  const bridge = bridgeScriptPath()
  const detected = connector.detect(home, dirs.appData, dirs.localAppData)
  const configPath = detected
    ? connector.configPath(home, dirs.appData, dirs.localAppData)
    : null
  const snippet = connector.snippet(url, bridge)
  return {
    id: connector.id,
    label: connector.label,
    detected,
    configured: false,
    configPath,
    snippet,
    verifyError: null
  }
}
