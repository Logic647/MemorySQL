import { execFile } from 'node:child_process'
import {
  AGENT_PROCESSES,
  parsePosixProcessLines,
  parseWindowsProcessLines,
  pickEarlyAgents,
  type EarlyAgent,
  type RunningProcess
} from '../../shared/agent-processes'

/**
 * 查进程表:哪些 agent 比 MCP 监听起得早(为什么查见 shared/agent-processes.ts)。
 *
 * 只在 MCP 开始监听时跑一次,异步、失败即空 —— 这是个提示,不该拖慢启动,
 * 更不该因为 PowerShell 起不来而让 MCP 服务受影响。
 */

/** 进程表查多久就放弃:杀软多的机器上 PowerShell 冷启动能到几秒 */
const LIST_TIMEOUT_MS = 8000

/** `names` 只是给测试换成一定存在的进程名(如 node);生产用登记表 */
export function listProcesses(names: readonly string[] = AGENT_PROCESSES.flatMap((a) => a.names)): Promise<RunningProcess[]> {
  return new Promise((resolve) => {
    // 名字来自常量表;正则只是保证没有任何奇怪字符进命令行
    if (names.length === 0 || names.some((n) => !/^[a-z0-9][a-z0-9-]*$/i.test(n))) {
      resolve([])
      return
    }
    const wanted = new Set(names.map((n) => n.toLowerCase()))
    if (process.platform === 'win32') {
      const script =
        `$p = Get-Process -Name ${names.join(',')} -ErrorAction SilentlyContinue\n` +
        "foreach ($x in $p) { $t = ''; try { $t = $x.StartTime.ToUniversalTime().ToString('o') } catch {}; '{0}|{1}' -f $x.ProcessName, $t }"
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { timeout: LIST_TIMEOUT_MS, windowsHide: true, maxBuffer: 1 << 20 },
        (err, stdout) => resolve(err && !stdout ? [] : parseWindowsProcessLines(String(stdout ?? '')))
      )
      return
    }
    // -e 取全部进程:-a 会漏掉会话首进程(CI 上 node 正是会话首进程)
    execFile('ps', ['-e', '-o', 'etimes=,comm='], { timeout: LIST_TIMEOUT_MS }, (err, stdout) => {
      const text = String(stdout ?? '')
      // ps 没有按名字过滤的通用写法(-C 不含会话首进程且 macOS 行为不同),
      // 取完在 JS 里筛,与 Windows 分支的语义一致
      resolve(err && !text ? [] : parsePosixProcessLines(text, Date.now()).filter((p) => wanted.has(p.name)))
    })
  })
}

/** 启动得比 `listeningSince`(ms)早的 agent;查不到就当没有 */
export async function findAgentsStartedBefore(listeningSince: number): Promise<EarlyAgent[]> {
  try {
    return pickEarlyAgents(await listProcesses(), listeningSince)
  } catch {
    return []
  }
}
