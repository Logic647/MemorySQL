import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const realpathFn: (p: fs.PathLike) => string = fs.realpathSync.native ?? fs.realpathSync

/**
 * 用户应用数据目录。Windows 下是 %USERPROFILE%\AppData\Local|Roaming,
 * 其他平台按 XDG 约定。统一从这里取,避免各处直接读环境变量。
 */
export function userDataDir(kind: 'local' | 'roaming' = 'local'): string {
  const home = os.homedir()
  if (process.platform === 'win32') {
    return path.join(home, 'AppData', kind === 'local' ? 'Local' : 'Roaming')
  }
  return kind === 'local' ? path.join(home, '.local', 'share') : path.join(home, '.config')
}

/**
 * 路径边界校验。应用会读取不少"外部"目录(各 agent 的数据目录、用户登记的
 * 目录、命令行传入的路径),这些路径都可能被环境变量或参数影响。统一在这里
 * 做「解析 + 存在性 + 边界」三重校验,保证任何文件访问都不会越出预期根目录。
 */

/** 解析一个必须存在的目录,否则抛错 */
export function resolveDir(candidate: string, label = '目录'): string {
  const abs = path.resolve(candidate)
  let st: fs.Stats
  try {
    st = fs.statSync(abs)
  } catch {
    throw new Error(`${label}不存在: ${abs}`)
  }
  if (!st.isDirectory()) throw new Error(`${label}不是目录: ${abs}`)
  return abs
}

/**
 * 解析并校验一个目录;不存在或不是目录时返回 null——调用方按"该来源没有
 * 数据"处理(而不是抛错把整次扫描打断)。用于所有由环境变量/命令行
 * 传入的路径:先在这里收口,后续代码只使用校验后的绝对路径。
 */
export function safeDir(candidate: string): string | null {
  if (!candidate) return null
  const abs = path.resolve(candidate)
  try {
    return fs.statSync(abs).isDirectory() ? abs : null
  } catch {
    return null
  }
}

/** 纯词法包含判定(用 path.relative 正确处理盘符根 D:\ 与 POSIX /;Windows 大小写不敏感) */
function lexicalWithin(root: string, candidate: string): boolean {
  const r = path.resolve(root)
  const c = path.resolve(candidate)
  const rel =
    process.platform === 'win32'
      ? path.win32.relative(r.toLowerCase(), c.toLowerCase())
      : path.relative(r, c)
  if (rel === '') return true
  const isUpward = rel === '..' || rel.startsWith(`..${path.sep}`)
  return !isUpward && !path.isAbsolute(rel)
}

/**
 * 解析真实物理路径:当目标自身尚不存在(或位于 app.asar 虚拟目录内)时,向上回溯到
 * 最近存在的祖先目录做 realpathSync,再拼接剩余路径段;悬空符号链接也会展开指向目标。
 */
function resolveRealPath(targetPath: string, hops = 0): string | null {
  if (hops > 16) return null
  let cur = path.resolve(targetPath)
  const tail: string[] = []
  for (;;) {
    try {
      const realBase = realpathFn(cur)
      return tail.length === 0 ? realBase : path.join(realBase, ...tail.reverse())
    } catch {
      try {
        const lst = fs.lstatSync(cur)
        if (lst.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(cur)
          const resolvedTarget = path.resolve(path.dirname(cur), linkTarget)
          const realTarget = resolveRealPath(resolvedTarget, hops + 1)
          if (realTarget === null) return null
          return tail.length === 0 ? realTarget : path.join(realTarget, ...tail.reverse())
        }
      } catch {
        /* 节点不存在或不可访问,继续向父目录回溯 */
      }
      const parent = path.dirname(cur)
      if (parent === cur) {
        return path.resolve(targetPath)
      }
      tail.push(path.basename(cur))
      cur = parent
    }
  }
}

/** child 是否等于 root 或位于 root 之下(词法边界 + 符号链接/NTFS 联接点真实路径双重校验) */
export function isWithin(root: string, child: string): boolean {
  if (!lexicalWithin(root, child)) return false
  const realRoot = resolveRealPath(root)
  const realChild = resolveRealPath(child)
  if (realRoot === null || realChild === null) return false
  return lexicalWithin(realRoot, realChild)
}

/** 解析 child 并保证它不越出 root,否则抛错 */
export function withinRoot(root: string, child: string, label = '路径'): string {
  const abs = path.resolve(child)
  if (!isWithin(root, abs)) throw new Error(`${label}越界: ${abs}`)
  return abs
}

/**
 * 列出目录下的条目,只保留仍在 root 之内的条目(目录名来自 readdir,
 * 理论上不会是 "..",但符号链接与外部挂载点仍需防御)。
 */
export function listWithin(root: string, dir: string): fs.Dirent[] {
  const absDir = path.resolve(dir)
  if (!isWithin(root, absDir)) return []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries.filter((e) => {
    const full = path.join(absDir, e.name)
    if (e.isSymbolicLink()) {
      try {
        const real = realpathFn(full)
        return isWithin(root, real)
      } catch {
        return false
      }
    }
    return isWithin(root, full)
  })
}

/**
 * 递归遍历 root 之下的文件,由调用方决定文件名是否匹配。
 * 每一层都重新校验边界并限制递归深度(maxDepth 默认 12),任何越界符号链接或超深层直接跳过。
 */
export function walkWithin(
  root: string,
  dir: string,
  onFile: (file: string) => void,
  maxDepth = 12
): void {
  if (maxDepth < 0) return
  const absDir = path.resolve(dir)
  if (!isWithin(root, absDir)) return
  for (const e of listWithin(root, absDir)) {
    const full = path.join(absDir, e.name)
    if (!isWithin(root, full)) continue
    if (e.isSymbolicLink()) {
      let st: fs.Stats
      try {
        const real = realpathFn(full)
        if (!isWithin(root, real)) continue
        st = fs.statSync(real)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        if (maxDepth > 0) walkWithin(root, full, onFile, maxDepth - 1)
      } else if (st.isFile()) {
        onFile(full)
      }
      continue
    }
    if (e.isDirectory()) {
      if (maxDepth > 0) walkWithin(root, full, onFile, maxDepth - 1)
    } else if (e.isFile()) {
      onFile(full)
    }
  }
}

/** 校验开发模式的 ELECTRON_RENDERER_URL(仅允许 http/https) */
export function parseDevRendererUrl(raw = process.env.ELECTRON_RENDERER_URL): URL | null {
  if (!raw) return null
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`ELECTRON_RENDERER_URL 不是合法 URL: ${raw}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`ELECTRON_RENDERER_URL 只允许 http/https: ${parsed.protocol}`)
  }
  return parsed
}

/**
 * 校验渲染层 URL 是否受信任:
 * - 生产构建:位于 rendererDir 之内的 file: URL(忽略 query/hash,如 ?spotlight=1)
 * - 开发模式:与合法 ELECTRON_RENDERER_URL 同源的 http/https URL
 */
export function isTrustedRendererUrl(
  candidateUrl: string,
  rendererDir: string,
  devRendererUrl = process.env.ELECTRON_RENDERER_URL
): boolean {
  if (!candidateUrl || typeof candidateUrl !== 'string') return false
  let parsed: URL
  try {
    parsed = new URL(candidateUrl)
  } catch {
    return false
  }
  if (devRendererUrl) {
    try {
      const dev = parseDevRendererUrl(devRendererUrl)
      if (
        dev &&
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        parsed.origin === dev.origin
      ) {
        return true
      }
    } catch {
      /* 非法 ELECTRON_RENDERER_URL 不信任任何 http(s) 来源 */
    }
  }
  if (parsed.protocol === 'file:') {
    try {
      const clean = new URL(parsed.href)
      clean.search = ''
      clean.hash = ''
      const filePath = fileURLToPath(clean)
      return isWithin(rendererDir, filePath)
    } catch {
      return false
    }
  }
  return false
}

function sameResolvedPath(a: string, b: string): boolean {
  const ra = path.resolve(a)
  const rb = path.resolve(b)
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb
}

/**
 * 校验并准备「在系统文件管理器中打开」的目录路径:
 *  - 允许位于 dataDir、自定义备份目录(backupDir)或自定义分发目录(dispatchDir)之内
 *  - 默认子目录(backups / vault/dispatch / vault/devlog)尚未生成时自动建空目录
 *  - 必须是目录(严禁把普通文件交给 shell.openPath 执行)
 */
export function resolveAllowedOpenDir(
  rawTarget: string,
  opts: {
    dataDir: string
    vaultDir: string
    customBackupDir?: string
    customDispatchDir?: string
  }
): string {
  const trimmed = rawTarget.trim()
  if (!trimmed) throw new Error('打开路径不能为空')
  const target = path.resolve(opts.dataDir, trimmed)
  const backupRoot = opts.customBackupDir?.trim()
    ? path.resolve(opts.dataDir, opts.customBackupDir.trim())
    : null
  const dispatchRoot = opts.customDispatchDir?.trim()
    ? path.resolve(opts.dataDir, opts.customDispatchDir.trim())
    : null

  const allowed =
    isWithin(opts.dataDir, target) ||
    (backupRoot !== null && isWithin(backupRoot, target)) ||
    (dispatchRoot !== null && isWithin(dispatchRoot, target))
  if (!allowed) throw new Error(`打开路径越界: ${target}`)

  const defaultSubdirs = [
    path.join(opts.dataDir, 'backups'),
    path.join(opts.vaultDir, 'dispatch'),
    path.join(opts.vaultDir, 'devlog')
  ]
  if (!fs.existsSync(target) && defaultSubdirs.some((d) => sameResolvedPath(d, target))) {
    fs.mkdirSync(target, { recursive: true })
  }
  if (!fs.existsSync(target)) throw new Error(`目录不存在: ${target}`)
  if (!fs.statSync(target).isDirectory()) throw new Error(`仅允许打开目录: ${target}`)
  return target
}
