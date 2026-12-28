import fs from 'node:fs'

/**
 * 写入外部 agent 配置前留一份原文件。
 *
 * **已存在备份时不再覆盖**:用户最初的配置只在第一次写入时留在备份里;
 * 连接向导重跑一次(设置页点一次「一键连接」就会重跑)如果覆盖备份,
 * 备份就变成「已经含有 memorysql 条目」的版本,「一键回滚到原始配置」失效。
 */
export function backupOnce(file: string, suffix = '.bak-memorysql'): string | null {
  const target = `${file}${suffix}`
  if (fs.existsSync(target)) return target
  try {
    fs.copyFileSync(file, target)
    return target
  } catch {
    // 备份失败不阻塞写入(与原行为一致:文件内容已在内存里)
    return null
  }
}
