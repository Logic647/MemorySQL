/**
 * 项目路径归一 —— 项目身份的唯一判定口径。
 *
 * 2026-11-23 测试报告 P2-5:同一物理目录被登记成两个项目 ——
 * `H:\桌面\MemorySQL` 与 `H:/桌面\MemorySQL`,因为不同 agent 序列化 cwd 的
 * 分隔符风格不同(claudecode 用 `/`,Windows 原生 agent 用 `\`)。后果:会话被
 * 拆到两个「项目」、项目总结只覆盖一半、项目记忆归属错位、列表出现两个同名组。
 *
 * 读取侧的三级匹配(shared/project-match.ts)只能兜底,写入侧必须统一:
 *   - Windows:分隔符统一成 `\`、合并重复、去尾部 `\`、盘符大写、UNC 前缀保留
 *   - POSIX:合并重复 `/`、去尾部 `/`
 * 比较用 `projectPathKey`(Windows 下小写),展示用 `canonicalProjectPath`。
 */

const isWin = (): boolean => process.platform === 'win32'

/** 是否为 Windows 盘符路径(`C:\...` / `C:/...` / `C:`)或 UNC 路径(`\\server\share`) */
export function isWindowsProjectPath(raw: string): boolean {
  const p = (raw ?? '').trim()
  return /^[A-Za-z]:(?:[\\/]|$)/.test(p) || /^\\\\/.test(p) || (isWin() && /^\/\/[^/]/.test(p))
}

export function canonicalProjectPath(raw: string): string {
  const p = (raw ?? '').trim()
  if (!p) return p
  // 1. Windows 盘符路径(跨平台统一识别:macOS/Linux 同步过来的 C:/x 也归一成 C:\x)
  if (/^[A-Za-z]:(?:[\\/]|$)/.test(p)) {
    let s = p.replace(/\//g, '\\').replace(/\\{2,}/g, '\\')
    s = s.replace(/\\+$/, '')
    if (/^[A-Za-z]:$/.test(s)) s += '\\' // 盘根保留 "C:\"
    return s.replace(/^([a-z]):/, (_m, d: string) => `${d.toUpperCase()}:`)
  }
  // 2. UNC(\\server\share,以及 Windows 下的 //server/share)开头两个分隔符必须保留
  if (/^\\\\/.test(p) || (isWin() && /^\/\/[^/]/.test(p))) {
    const rest = p.slice(2).replace(/[\\/]+/g, '\\').replace(/\\+$/, '')
    return `\\\\${rest}`
  }
  // 3. 单前导斜杠 POSIX 路径(/Users/dev/app、/home/dev/app、/):即使在 Windows 上也保留 `/`
  //    否则跨系统同步进来的 macOS/Linux 路径会被改成 `\Users\...` 再被 isAbsolutePath 丢弃
  if (/^\/(?!\/)/.test(p) || p.startsWith('/')) {
    return p.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'
  }
  // 4. 其余相对路径按当前平台归一
  if (isWin()) {
    return p.replace(/\//g, '\\').replace(/\\{2,}/g, '\\').replace(/\\+$/, '')
  }
  return p.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'
}

/** 比较键:Windows 盘符/UNC 路径在任何平台上都大小写不敏感;POSIX 路径保持区分大小写 */
export function projectPathKey(raw: string): string {
  const c = canonicalProjectPath(raw)
  if (!c) return c
  if (isWindowsProjectPath(c) || (isWin() && !c.startsWith('/'))) {
    return c.toLowerCase()
  }
  return c
}
