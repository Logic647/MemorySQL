import fs from 'node:fs'
import path from 'node:path'

/**
 * 命令行参数解析(独立成模块,避免主进程其它文件都沾上 argv 污点)。
 *
 * 支持的开关:
 *   --scan               无头扫描:扫描各 agent 数据目录并打印统计
 *   --sync <dir>         与指定网盘文件夹做增量同步
 *   --dispatch <file>    把一份对话文本作为会话导入(见 import-chat 插件)
 *   --devlog             生成项目日志
 *   --digest             为所有有新会话的项目生成滚动总结(显式执行,不受总开关限制)
 *   --reindex            重建语义索引
 *   --export-archive <p> 导出 .msqlv 归档到指定文件
 *   --hidden             开机自启:只驻留托盘
 *
 * 注意:模块顶层绝不直接 throw —— Electron 主进程在 whenReady 之前抛未捕获异常会弹出
 * 原生报错弹窗并卡住无头任务。解析错误统一收进 CLI_PARSE_ERROR,在 whenReady 中打印并以退出码 2 退出。
 */

export interface ParsedCliArgs {
  headlessScan: boolean
  dispatch: boolean
  generateDevlog: boolean
  runDigest: boolean
  semanticReindex: boolean
  launchHidden: boolean
  syncFolder: string | null
  exportArchiveDest: string | null
  cliParseError: string | null
}

function readRequiredFlagArg(
  argv: string[],
  flag: string
): { present: boolean; value: string | null; error: string | null } {
  const i = argv.indexOf(flag)
  if (i < 0) return { present: false, value: null, error: null }
  const next = (argv[i + 1] ?? '').trim()
  if (!next || next.startsWith('--')) {
    return { present: true, value: null, error: `${flag} 缺少路径参数` }
  }
  return { present: true, value: next, error: null }
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  let cliParseError: string | null = null
  let syncFolder: string | null = null
  let exportArchiveDest: string | null = null

  const syncArg = readRequiredFlagArg(argv, '--sync')
  if (syncArg.error) {
    cliParseError = syncArg.error
  } else if (syncArg.value) {
    const abs = path.resolve(syncArg.value)
    try {
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
        cliParseError = `--sync 目录不存在: ${abs}`
      } else {
        syncFolder = abs
      }
    } catch {
      cliParseError = `--sync 目录不存在: ${abs}`
    }
  }

  const archiveArg = readRequiredFlagArg(argv, '--export-archive')
  if (!cliParseError && archiveArg.error) {
    cliParseError = archiveArg.error
  } else if (!cliParseError && archiveArg.value) {
    const abs = path.resolve(archiveArg.value)
    const parent = path.dirname(abs)
    try {
      if (!fs.existsSync(parent) || !fs.statSync(parent).isDirectory()) {
        cliParseError = `--export-archive 目标目录不存在: ${parent}`
      } else {
        exportArchiveDest = abs
      }
    } catch {
      cliParseError = `--export-archive 目标目录不存在: ${parent}`
    }
  }

  return {
    headlessScan: argv.includes('--scan'),
    dispatch: argv.includes('--dispatch'),
    generateDevlog: argv.includes('--devlog'),
    runDigest: argv.includes('--digest'),
    semanticReindex: argv.includes('--reindex'),
    launchHidden: argv.includes('--hidden'),
    syncFolder,
    exportArchiveDest,
    cliParseError
  }
}

const parsed = parseCliArgs(process.argv)

export const HEADLESS_SCAN = parsed.headlessScan
export const DISPATCH = parsed.dispatch
export const GENERATE_DEVLOG = parsed.generateDevlog
export const RUN_DIGEST = parsed.runDigest
export const SEMANTIC_REINDEX = parsed.semanticReindex
export const LAUNCH_HIDDEN = parsed.launchHidden
export const SYNC_FOLDER = parsed.syncFolder
export const EXPORT_ARCHIVE_DEST = parsed.exportArchiveDest
export const CLI_PARSE_ERROR = parsed.cliParseError
