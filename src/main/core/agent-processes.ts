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
    if (names.length === 0) {
      resolve([])
      return
    }
    if (process.platform === 'win32') {
      // 名字来自常量表;正则只是保证没有任何奇怪字符进命令行
      if (names.some((n) => !/^[a-z0-9][a-z0-9-]*$/i.test(n))) {
        resolve([])
        return
      }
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
    execFile('ps', ['-axo', 'etime=,comm='], { timeout: LIST_TIMEOUT_MS }, (err, stdout) => {
      const text = String(stdout ?? '')
      resolve(err && !text ? [] : parsePosixProcessLines(text, Date.now()))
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
