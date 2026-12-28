/**
 * nas-run-step.mjs 的类型声明 —— 让 TS 测试能拿到类型。
 */

/** 跑一条命令的结果;失败时 out 是一行结论(退出码 + 输出末行) */
export interface StepResult {
  ok: boolean
  out: string
}

/** 给 `sh -c` 形态的安装器套一层 coreutils timeout(整组进程一起杀);其它形态原样返回 */
export declare function withGroupKill(cmd: string[], timeoutMs: number): string[]

/** 把子进程失败压成一行:`Command failed: <命令> · <退出码> — <输出末行>` */
export declare function failureSummary(
  cmd: string[],
  e: {
    status?: number | null
    signal?: string | null
    code?: string
    error?: { code?: string }
    stdout?: string
    stderr?: string
  } | undefined
): string

export declare function runStep(
  cmd: string[],
  timeoutMs: number,
  extraEnv?: Record<string, string> | null
): StepResult
