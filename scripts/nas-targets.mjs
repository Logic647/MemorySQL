/**
 * NAS 侧看守的 agent 清单 —— **单一真相源**。
 * ============================================================================
 * nas-probe(升级/版本/会话)与 nas-panel(一键登录)共用这一份,
 * 免得两边各写一张表再慢慢漂移:2026-11-10 新增 copilot/droid 时只改了探针表,
 * 面板的 LOGIN_TARGETS 还停在 5 家 —— 面板上根本点不到新装的两家。
 *
 * 分工(用户 2026-11-10 定):**闭源一律装 NAS 跑探针,开源按原方法**
 * (上游源码/样本 + 本机 check)。开源几家是早期就在看守表里的,保留不动
 * (多一层覆盖不亏,它们的数据目录本来就在 NAS 上)。
 *
 * 2026-11-22 扩编:pi/omp/omo/cline 四家进看守表 —— pi v1.6.0 的
 * `extension render()` 破坏性变更(看板白盒高风险)在本机/NAS 都没有样本
 * 可以黑盒验证,而 pi 系一家改格式另外三家跟着改(family 证据),只能在
 * NAS 装 CLI + 跑最小会话补样本。注意:这四家都要 **LLM 账号/密钥** 才能
 * 出会话(面板一键登录 / SSH TUI),没登录前探针只能盯版本号,数据侧是 🟡。
 *
 * ⚠ 命令一律用**数组**形态(spawn 不经 shell),除 droid/omp 的安装脚本必须
 * 走 `sh -c`(官方只提供 curl | sh 安装器)。
 * ⚠ 这几家的 CLI 参数随版本变:改动前先在 NAS 上 `--help` 核对,别照抄。
 *   2026-11-22 已核对来源:pi packages/coding-agent/docs/cli.md(--print)、
 *   omp README(「omp -p answers a single prompt and exits」)、
 *   omo docs/reference/cli.md(run <message> / login --no-browser)、
 *   cline npm README(位置参数 one-shot / auth 子命令)。装好后仍以 NAS 实测为准。
 */

/** @typedef {{ id: string, label: string, updateCmd: string[], versionCmd: string[],
 *              sessionCmd: string[], loginCmd: string[] | null, sshFallback: string,
 *              latestCmd?: string[], updateTimeoutMs?: number, forceUpgradeDays?: number,
 *              sessionEnv?: Record<string, string> }} NasAgent */

/**
 * 版本字符串归一:取首个 x.y.z。各家 `--version` 的输出前缀五花八门
 * (`omp/19.1.0`、`omo 5.1.81 (engine: …)`、`GitHub Copilot CLI 1.0.108.`、
 * `v4.1.28`),只认数字三元组才比得动。
 */
export function normalizeVersion(s) {
  const m = String(s ?? '').match(/(\d+)\.(\d+)\.(\d+)/)
  return m ? m[0] : null
}

/**
 * 该不该跑 updateCmd。
 *
 * 旧逻辑只比较「当前版本 vs 上次记录」—— 可探针自己从不升级,当前版本当然
 * 永远不变:2026-11-22 到 12-05,NAS 上 11 家**一次都没升过**,「黑盒 0 漂移」
 * 验的全是旧版本(看板 versionGap 因此挂着 9 家)。正确顺序是先问上游:
 *  - `latestCmd` 探测成功:远端 ≠ 本地 → 升(npm 类,`npm view` 几秒钟)
 *  - 探测不到(二进制安装器类/闭源):距上次成功升级满 `forceUpgradeDays` 天就
 *    强制升一次 —— 安装器幂等,重跑即更新
 */
export function decideUpgrade({ current, remote, prevUpdatedAt, now = Date.now(), forceUpgradeDays = 7 }) {
  const cur = normalizeVersion(current)
  const rem = normalizeVersion(remote)
  if (cur && rem) return { upgrade: rem !== cur, reason: rem !== cur ? 'upstream' : 'latest' }
  const ageDays = prevUpdatedAt ? (now - Date.parse(prevUpdatedAt)) / 86_400_000 : Infinity
  const upgrade = !(ageDays < forceUpgradeDays)
  return { upgrade, reason: upgrade ? 'forced' : 'fresh' }
}

/**
 * 升级之后还要不要跑最小会话。
 *  - 本轮装过(升级 / 强制重装 / 重装恢复)或版本变了:**一律跑**。装过就记
 *    `updatedAt = now`,而数据必须比它新才算 🟢 —— 不跑的话旧数据立刻「早于
 *    当前版本」,同版本重装也会把 🟢 误降成 🟠(每 7 天一次,安装器类三家全中)。
 *  - 没装、版本没变:数据早于当前版本的更新时间才跑 —— 那是上次会话失败/被
 *    跳过(登录过期、临时网络问题)。不重试的话一次偶发失败会挂到下一个版本
 *    才被重跑,🟠 永远不自愈。
 *  - 没数据/没水位不重试:没数据本来就不是 🟢,不存在假绿。
 */
export function shouldRunSession({ installed, versionChanged, dataAt, updatedAt }) {
  if (installed || versionChanged) return true
  return Boolean(updatedAt && dataAt && Date.parse(dataAt) < Date.parse(updatedAt))
}

/** @type {NasAgent[]} */
export const NAS_AGENTS = [
  {
    id: 'qoder',
    label: 'Qoder',
    updateCmd: ['npm', 'install', '-g', '@qoder-ai/qodercli@latest'],
    // 先问 registry 再决定装不装(见 decideUpgrade);npm 类一律如此
    latestCmd: ['npm', 'view', '@qoder-ai/qodercli', 'version'],
    versionCmd: ['qoder', '--version'],
    // -p = print 模式(Claude 系 CLI 惯例):跑一轮真会话写 JSONL,成功即退出
    sessionCmd: ['qoder', '-p', 'Reply with exactly: ok'],
    loginCmd: ['qoder', 'login'],
    sshFallback: 'qoder login'
  },
  {
    id: 'codebuddy',
    label: 'CodeBuddy',
    updateCmd: ['npm', 'install', '-g', '@tencent-ai/codebuddy-code@latest'],
    latestCmd: ['npm', 'view', '@tencent-ai/codebuddy-code', 'version'],
    // 包解压后 233MB,NAS 走官方 npm 源很慢(2026-12-05 实测:默认 300s 必超时)
    updateTimeoutMs: 1_200_000,
    versionCmd: ['codebuddy', '--version'],
    sessionCmd: ['codebuddy', '-p', 'Reply with exactly: ok'],
    loginCmd: ['codebuddy', 'login'],
    sshFallback: 'ssh nas 后运行 codebuddy 并在 TUI 里 /login(面板一键登录对它时灵时不灵)'
  },
  {
    id: 'copilot',
    label: 'GitHub Copilot CLI',
    updateCmd: ['npm', 'install', '-g', '@github/copilot@latest'],
    latestCmd: ['npm', 'view', '@github/copilot', 'version'],
    versionCmd: ['copilot', '--version'],
    sessionCmd: ['copilot', '-p', 'Reply with exactly: ok'],
    // `copilot login` 是真实子命令(2026-11-10 在 NAS 上 --help 核对;1.0.108)
    loginCmd: ['copilot', 'login'],
    sshFallback: 'copilot login'
  },
  {
    id: 'droid',
    label: 'Droid (Factory)',
    updateCmd: ['sh', '-c', 'curl -fsSL https://app.factory.ai/cli | sh'],
    // 闭源 + 无版本源:只能按周期强制重装(默认 7 天,见 decideUpgrade)。
    // 官方下载站从 NAS 拉得慢:2026-12-05 实测 300s 超时后下载还在跑(孤儿,见
    // nas-run-step 的 withGroupKill),放宽到 30 分钟
    forceUpgradeDays: 7,
    updateTimeoutMs: 1_800_000,
    versionCmd: ['droid', '--version'],
    sessionCmd: ['droid', 'exec', 'Reply with exactly: ok'],
    // droid **没有 login 子命令**(--help 只有 resume/exec/daemon/search/update/
    // mcp/plugin/computer/doctor):认证只能在交互式 TUI 里完成,面板管不到。
    loginCmd: null,
    sshFallback: 'ssh nas 后运行 droid 进入 TUI 登录;droid doctor 可检查认证状态'
  },
  {
    id: 'qwencode',
    label: 'Qwen Code',
    updateCmd: ['npm', 'install', '-g', '@qwen-code/qwen-code@latest'],
    latestCmd: ['npm', 'view', '@qwen-code/qwen-code', 'version'],
    versionCmd: ['qwen', '--version'],
    sessionCmd: ['qwen', '-p', 'Reply with exactly: ok'],
    loginCmd: ['qwen', 'login'],
    sshFallback: 'ssh nas 后运行 qwen 按引导认证'
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    updateCmd: ['npm', 'install', '-g', '@google/gemini-cli@latest'],
    latestCmd: ['npm', 'view', '@google/gemini-cli', 'version'],
    versionCmd: ['gemini', '--version'],
    sessionCmd: ['gemini', '-p', 'Reply with exactly: ok'],
    loginCmd: ['gemini', 'login'],
    sshFallback: 'ssh nas 后运行 gemini 按引导认证'
  },
  {
    id: 'kimicli',
    label: 'Kimi Code',
    updateCmd: ['npm', 'install', '-g', '@moonshot-ai/kimi-code@latest'],
    latestCmd: ['npm', 'view', '@moonshot-ai/kimi-code', 'version'],
    versionCmd: ['kimi', '--version'],
    sessionCmd: ['kimi', '-p', 'Reply with exactly: ok'],
    loginCmd: ['kimi', 'login'],
    sshFallback: 'ssh nas 后运行 kimi 并在 TUI 里 /login'
  },
  // ---- pi 系(2026-11-22 扩编,黑盒样本补采样) ---------------------------
  {
    id: 'pi',
    label: 'Pi',
    // 官方 npm 安装文档带 --ignore-scripts(pi 不需要依赖生命周期脚本,照抄)
    updateCmd: ['npm', 'install', '-g', '--ignore-scripts', '@earendil-works/pi-coding-agent@latest'],
    latestCmd: ['npm', 'view', '@earendil-works/pi-coding-agent', 'version'],
    versionCmd: ['pi', '--version'],
    // docs/cli.md:--print 跑完写会话即退出(-p 同义)
    sessionCmd: ['pi', '--print', 'Reply with exactly: ok'],
    // 登录在 TUI 里 /login,或 pi auth login <provider> --no-browser ——
    // provider 是参数,面板塞不出通用的一键登录
    loginCmd: null,
    sshFallback: 'ssh nas 后 TUI 里 /login,或 pi auth login <provider> --no-browser'
  },
  {
    id: 'omp',
    label: 'omp (oh-my-pi)',
    // 预编译二进制 + SHA-256 校验的官方安装器(重跑即更新);仓库 can1357/oh-my-pi
    updateCmd: ['sh', '-c', 'curl -fsSL https://omp.sh/install | sh'],
    // 没有廉价的「远端最新版」可问(curl|sh 安装器)→ 每 7 天强制重装一次;
    // R2 二进制 300MB,NAS 实测 40 分钟,默认 300s 超时必然失败(2026-11-22 踩过)
    forceUpgradeDays: 7,
    updateTimeoutMs: 3_600_000,
    versionCmd: ['omp', '--version'],
    // README:「omp -p answers a single prompt and exits」
    sessionCmd: ['omp', '-p', 'Reply with exactly: ok'],
    loginCmd: null,
    sshFallback: 'ssh nas 后 TUI 里 /login(60+ provider:oauth/plan/local 任选)'
  },
  {
    id: 'omo',
    label: 'OmO',
    // 官方二进制安装器(落 ~/.local/bin,重跑即更新)。npm 包是 omo-ai,但
    // 2026-11-22 在 NAS 上实测 npm -g 装了 25+ 分钟没装完(依赖树太大),
    // 二进制安装器十几秒完成 —— 探针的 300s 升级超时等不起 npm 路线
    updateCmd: ['sh', '-c', 'curl -fsSL https://get.omo.dev/install.sh | bash'],
    forceUpgradeDays: 7,
    versionCmd: ['omo', '--version'],
    // NAS 实测(2026-11-22,omo 5.1.81):没有 run 子命令,print 模式同 pi 系是
    // 主命令上的 -p/--print(docs 里的 `run <message>` 是 OpenCode 版的用法)
    sessionCmd: ['omo', '-p', 'Reply with exactly: ok'],
    // omo login --no-browser 是设备码流程,面板能像 OAuth 按钮一样流式展示;
    // 但 OmO 账号「not open to everyone」,登录不上就只有版本监控
    loginCmd: ['omo', 'login', '--no-browser'],
    sshFallback: 'omo login --no-browser(终端出设备码,任意设备网页批准;需 OmO 账号)'
  },
  {
    id: 'cline',
    label: 'Cline CLI',
    updateCmd: ['npm', 'install', '-g', 'cline@latest'],
    latestCmd: ['npm', 'view', 'cline', 'version'],
    versionCmd: ['cline', '--version'],
    // npm README:位置参数 one-shot(yolo 默认,跑完即退)
    sessionCmd: ['cline', 'Reply with exactly: ok'],
    // / 不是受信任工作目录,不设会直接 exit 1(2026-12-26 NAS 实测;官方错误
    // 文案就提示设它)。systemd 服务没有 WorkingDirectory,cwd=/。
    sessionEnv: { CLINE_TRUST_WORKSPACE: '1' },
    loginCmd: ['cline', 'auth', 'cline'],
    sshFallback: 'ssh nas 后运行 cline auth(cline OAuth / API key 二选一)'
  }
]

/** 面板用:从同一份表派生登录目标(loginCmd 为 null 的只能走 SSH/TUI) */
export const LOGIN_TARGETS = NAS_AGENTS.map((a) => ({
  id: a.id,
  label: a.label,
  loginCmd: a.loginCmd,
  sshFallback: a.sshFallback
}))

/**
 * NAS 上的 CLI 装在两个非标准目录:
 *   ~/local/node-v22.22.1-linux-x64/bin  (npm -g 全部装到这)
 *   ~/.local/bin                         (droid/muse/devin 的官方安装器)
 * 两者都**不在默认 PATH 里** —— 实测 `copilot --version` 报 command not found,
 * 于是探针的版本探测直接失败、面板的一键登录也起不来。systemd unit 必须显式带上。
 */
export const NAS_BIN_PATH = '/home/logic/local/node-v22.22.1-linux-x64/bin:/home/logic/.local/bin'
