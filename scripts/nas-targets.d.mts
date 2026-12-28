/**
 * nas-targets.mjs 的类型声明 —— 让 TS 测试能拿到类型。
 */
export interface NasAgent {
  id: string
  label: string
  updateCmd: string[]
  versionCmd: string[]
  sessionCmd: string[]
  /** null = 该 CLI 没有非交互登录子命令(只能在 TUI 里认证,如 droid) */
  loginCmd: string[] | null
  sshFallback: string
  /** 问上游最新版的命令(npm 类 `npm view <pkg> version`);没有的走按周期强制升级 */
  latestCmd?: string[]
  /** updateCmd 的超时;默认 300s,omp 的 300MB 安装器要 1 小时 */
  updateTimeoutMs?: number
  /** 没有 latestCmd 的(二进制安装器类/闭源):距上次成功升级满几天就强制重装,默认 7 */
  forceUpgradeDays?: number
  /** 仅给最小会话命令追加的环境变量(cline 需 `CLINE_TRUST_WORKSPACE=1` 否则 cwd=/ 报不受信任) */
  sessionEnv?: Record<string, string>
}

/** 版本字符串归一:取首个 x.y.z,取不到返回 null */
export declare function normalizeVersion(s: unknown): string | null

/**
 * 该不该跑 updateCmd:有远端版本就比远端,否则按周期强制。
 * 返回 `{ upgrade, reason: 'upstream' | 'latest' | 'forced' | 'fresh' }`。
 */
export declare function decideUpgrade(args: {
  current: string | null
  remote: string | null
  prevUpdatedAt?: string | null
  now?: number
  forceUpgradeDays?: number
}): { upgrade: boolean; reason: 'upstream' | 'latest' | 'forced' | 'fresh' }

/** 升级之后还要不要跑最小会话:本轮装过/版本变了 → 跑;否则数据早于版本更新时间才跑 */
export declare function shouldRunSession(args: {
  installed?: boolean
  versionChanged?: boolean
  dataAt?: string | null
  updatedAt?: string | null
}): boolean

export declare const NAS_AGENTS: NasAgent[]

export declare const LOGIN_TARGETS: Array<{
  id: string
  label: string
  loginCmd: string[] | null
  sshFallback: string
}>

export declare const NAS_BIN_PATH: string
