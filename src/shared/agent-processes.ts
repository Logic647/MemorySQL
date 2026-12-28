/**
 * 「agent 比 MemorySQL 先启动」的检测口径与提示文案(主进程查、渲染层显示,故放 shared)。
 *
 * 为什么要查:至少 ZCode 0.18 的 MCP 连接是**每个会话打开时建一次**,失败不重试
 * (ZCode 日志里是 mcpIsolation:"session";2026-11-30 → 12-05 本机 26 次连接全败,
 * 都是那一刻 8642 没人监听)。于是 MemorySQL 起得比 agent 晚,那之前打开的会话里
 * 就没有 memorysql 工具 —— 而且没人知道:失败的连接根本到不了服务端,agent 也不
 * 会报「没连上」,只会拿客户端自带的会话工具按 MemorySQL 的编号去找,回一句
 * 「没有这个会话」。所以只能在 MCP 开始监听的那一刻回头看进程表。
 *
 * 进程名**只登记实测过的**(可执行文件去扩展名、小写),不猜:猜错的名字要么永远
 * 匹配不上(白登记),要么匹配到别的程序(让用户白白去重连)。CLI 形态的 agent 跑在
 * node/bun/python 下,按名字分不出来,查不到就当没有 —— 宁可漏报,不可误报。
 */

export interface AgentProcess {
  /** 界面上显示的名字 */
  agent: string
  /** 进程名(可执行文件去扩展名、小写) */
  names: string[]
  /** 用户在那个 agent 里恢复连接的办法 */
  reconnect: string
}

export const AGENT_PROCESSES: readonly AgentProcess[] = [
  // G:\zcode\ZCode.exe;客户端自带 /mcp [list|status|connect <server>|disconnect <server>]
  { agent: 'ZCode', names: ['zcode'], reconnect: '到那个会话里输入 /mcp connect memorysql' },
  // claude.exe = Claude Code CLI(winget 装的原生可执行文件,不是桌面版)
  { agent: 'Claude Code', names: ['claude'], reconnect: '重启 Claude Code 或新开会话' },
  // %LOCALAPPDATA%\Programs\@opencode-aidesktop\OpenCode.exe
  { agent: 'OpenCode', names: ['opencode'], reconnect: '重启 OpenCode 或新开会话' },
  // G:\Hermes Agent CN Desktop\hermes-agent-cn-desktop.exe(国际版的名字没见过,不登记)
  { agent: 'Hermes', names: ['hermes-agent-cn-desktop'], reconnect: '重启 Hermes 或新开会话' },
  // %LOCALAPPDATA%\Programs\antigravity\Antigravity.exe(2026-12-20 Windows 真机实测)
  { agent: 'Antigravity', names: ['antigravity'], reconnect: '重启 Antigravity 或在 MCP Servers 面板刷新' }
]

export interface RunningProcess {
  name: string
  /** 进程启动时刻(ms);取不到时为 null */
  startedAt: number | null
}

export interface EarlyAgent {
  agent: string
  /** 这一家最早的启动时刻(ms) */
  startedAt: number
}

/** 可执行文件路径/名字 → 进程名:取 basename、去 .exe、小写(macOS 的 comm 是完整路径) */
export function processNameOf(comm: string): string {
  const base = comm.trim().split(/[\\/]/).pop() ?? ''
  return base.replace(/\.exe$/i, '').toLowerCase()
}

/** PowerShell 的 `名字|StartTime` 行(o 格式,UTC);取不到启动时间时竖线后为空 */
export function parseWindowsProcessLines(stdout: string): RunningProcess[] {
  const out: RunningProcess[] = []
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const bar = line.indexOf('|')
    const iso = bar < 0 ? '' : line.slice(bar + 1).trim()
    out.push({ name: processNameOf(bar < 0 ? line : line.slice(0, bar)), startedAt: iso ? isoUtcMs(iso) : null })
  }
  return out
}

/** `2026-12-05T05:23:58.1234567Z` → ms(.NET 的 o 格式小数位不固定) */
function isoUtcMs(iso: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z$/.exec(iso)
  if (!m) return null
  const ms = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${(m[7] ?? '').padEnd(3, '0').slice(0, 3)}Z`)
  return Number.isNaN(ms) ? null : ms
}

/** ps 的 etime:[[dd-]hh:]mm:ss 或 etimes 的纯秒数 → 秒;认不出来返回 null */
export function parseElapsedSeconds(etime: string): number | null {
  const t = etime.trim()
  // `ps -o etimes=` 直接给整数秒(不需要推断格式,优先用它)
  if (/^\d+$/.test(t)) return Number(t)
  const m = /^(?:(\d+)-)?(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(t)
  if (!m) return null
  // 只有两段时是 mm:ss(macOS 不足一小时),三段是 hh:mm:ss
  const [h, mi] = m[4] === undefined ? [0, Number(m[2])] : [Number(m[2]), Number(m[3])]
  return ((Number(m[1] ?? 0) * 24 + h) * 60 + mi) * 60 + Number(m[4] ?? m[3])
}

/**
 * `ps -e -o etimes=,comm=` 的输出;启动时刻 = now - 秒数。
 * 用 `-e` 而不是 `-axo`:`-a` 会漏掉**会话首进程**(实测 CI 上 node 正是会话首进程,
 * 于是 listProcesses(['node']) 永远找不到自己)。etimes 是整数秒,比 etime 的
 * 多格式稳,也不需要在客户端推断 dd-/hh: 前缀。
 */
export function parsePosixProcessLines(stdout: string, nowMs: number): RunningProcess[] {
  const out: RunningProcess[] = []
  for (const raw of stdout.split('\n')) {
    const m = /^(\d+)\s+(.+)$/.exec(raw.trim())
    if (!m) continue
    const secs = parseElapsedSeconds(m[1])
    out.push({ name: processNameOf(m[2]), startedAt: secs === null ? null : nowMs - secs * 1000 })
  }
  return out
}

/**
 * 启动得比 MCP 监听早的 agent(同一家取最早的启动时刻,按登记顺序输出)。
 * 启动时间取不到的不算 —— 分不清早晚时报了就是赌。
 */
export function pickEarlyAgents(procs: readonly RunningProcess[], listeningSince: number): EarlyAgent[] {
  const out: EarlyAgent[] = []
  for (const known of AGENT_PROCESSES) {
    let earliest: number | null = null
    for (const p of procs) {
      if (!known.names.includes(p.name) || p.startedAt === null || p.startedAt >= listeningSince) continue
      if (earliest === null || p.startedAt < earliest) earliest = p.startedAt
    }
    if (earliest !== null) out.push({ agent: known.agent, startedAt: earliest })
  }
  return out
}

export interface McpListenStatus {
  running?: boolean
  listeningSince?: number | null
  earlyAgents?: readonly EarlyAgent[] | null
}

/** 给人看的一句话;没有先启动的 agent(或 MCP 没在监听)时返回 null */
export function describeEarlyAgents(status: McpListenStatus): string | null {
  const early = status.earlyAgents ?? []
  if (!status.running || early.length === 0) return null
  const d = status.listeningSince ? new Date(status.listeningSince) : null
  const clock = d ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : ''
  const names = early.map((e) => e.agent)
  const many = early.length > 1
  const list = names.join('、')
  const how = early
    .map((e) => `${many ? `${e.agent} → ` : ''}${AGENT_PROCESSES.find((a) => a.agent === e.agent)?.reconnect ?? '重启它或新开会话'}`)
    .join(';')
  return (
    `MemorySQL 的 MCP 服务${clock ? `于 ${clock} ` : ''}开始监听,${list} 比它先启动 —— ` +
    `${clock ? `${clock} 之前` : '此前'}打开的${many ? '这些 agent 的' : ` ${list} 的`}会话里没有 memorysql 工具(会话只在打开时连接一次)。` +
    `处理:${how}。`
  )
}
