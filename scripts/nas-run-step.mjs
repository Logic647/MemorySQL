/**
 * nas-probe 的子进程封装 —— 从 nas-probe.mjs 拆出来是为了可测(那边是一跑到底的
 * 主模块,import 即执行,测试没法加载)。nas-panel 等需要「跑一条命令、拿一行结论」
 * 的地方也可以复用。
 */
import { execFileSync } from 'node:child_process'

/**
 * `curl … | sh` 这类安装器是一棵进程树:execFileSync 超时只杀直接子进程(外层 sh),
 * 管道里的 curl 变成孤儿继续下载 —— 2026-12-05 NAS 实测:droid 的下载在超时后
 * 又跑了 7 分钟以上,跟在后面 omp 的 300MB 抢同一条慢链路,而探针已经把它记成
 * 「升级失败」了。coreutils `timeout` 默认把命令放进自己的进程组,到点(或自己
 * 收到信号时)连同子孙一起杀。
 *
 * 只包 `sh -c` 形态(安装器);给它的时限比 Node 侧短 15 秒,让 timeout 先动手,
 * Node 的超时留作兜底。最短 30 秒 —— 安装器没有秒级完成的。
 */
export function withGroupKill(cmd, timeoutMs) {
  if (cmd[0] !== 'sh' || cmd[1] !== '-c') return cmd
  const secs = Math.max(30, Math.floor(timeoutMs / 1000) - 15)
  return ['timeout', '-s', 'TERM', '-k', '10', String(secs), ...cmd]
}

/**
 * 把子进程失败压成一行,给报告/面板看。命令行本身没有信息量(报告看得出是哪条
 * 命令),原因在退出码与 stderr/stdout 的最后一行:「please login」「unknown
 * option」「ETIMEDOUT」。2026-12-05 之前只留 `Command failed: <命令>` 的第一行,
 * qoder/copilot 的最小会话为什么失败完全看不出,只能人工 SSH 重跑。
 *
 * 每段输出截 120 字:这段文字会进 versionError → 检查结果 detail → 云端上报,
 * 不带整段输出。
 */
export function failureSummary(cmd, e) {
  const head = `Command failed: ${cmd.join(' ')}`
  const code = e?.error?.code ?? e?.code
  // 124 是 coreutils timeout 的约定退出码,只有被它包过的安装器命令才算超时
  const timedOut = e?.status === 124 && withGroupKill(cmd, 0)[0] === 'timeout'
  const status = e?.signal
    ? `${e.signal}${code ? `/${code}` : ''}`
    : timedOut
      ? 'timeout(124)'
      : e?.status != null
        ? `exit ${e.status}`
        : (code ?? '')
  const lastLine = (s) =>
    String(s ?? '')
      .split('\n')
      .map((x) => x.trim())
      .filter(Boolean)
      .pop()
  // stderr 与 stdout 各取最后一行(两边顺序无从得知,都留;相同则只留一条)
  const tails = [...new Set([lastLine(e?.stderr), lastLine(e?.stdout)])]
    .filter(Boolean)
    .map((s) => s.slice(0, 120))
  return [head, [status, ...tails].filter(Boolean).join(' — ')].filter(Boolean).join(' · ')
}

/**
 * 跑一条命令(数组形态,不经外层 shell),拿 `{ ok, out }`。
 * 超时/非零退出/命令不存在都归 ok:false,out 是一行结论(failureSummary)。
 * stdio:stdin 不接(免得 CLI 等交互),输出全部接住 —— 既是为了拿版本号,
 * 也是为了失败时有东西可看。
 *
 * extraEnv:给单条命令追加环境变量(目前只有 cline 会话需要
 * CLINE_TRUST_WORKSPACE=1;见 nas-targets)。继承 process.env,不替换。
 */
export function runStep(cmd, timeoutMs, extraEnv = null) {
  const c = withGroupKill(cmd, timeoutMs)
  try {
    const out = execFileSync(c[0], c.slice(1), {
      encoding: 'utf-8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {})
    })
    return { ok: true, out }
  } catch (e) {
    return { ok: false, out: failureSummary(cmd, e) }
  }
}
