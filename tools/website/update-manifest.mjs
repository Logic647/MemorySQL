/**
 * 更新清单(latest*.yml)的纯函数:平台判定 + 把相对下载地址改写成绝对地址。
 *
 * 为什么需要:客户端默认从 memorysql.top/updates 取清单(用于统计活跃安装),
 * 但清单里的 `url:`/`path:` 是**相对文件名** —— 原样转发会让 electron-updater
 * 去 memorysql.top 下载安装包。改写成 GitHub Release 的绝对地址后,下载路径
 * 与改造前完全一致(仍走 GitHub),服务器只承担几 KB 的清单。
 */

export const UPDATE_YMLS = new Set(['latest.yml', 'latest-linux.yml', 'latest-mac.yml'])

export function platformOfYml(name) {
  if (name === 'latest-linux.yml') return 'linux'
  if (name === 'latest-mac.yml') return 'mac'
  return 'win'
}

/**
 * 把 `url:` / `path:` 后面的相对文件名换成 `https://github.com/<repo>/releases/download/<tag>/<name>`。
 * 已经是 http(s) 的地址保持不动(上游将来若改成绝对地址也不会被破坏)。
 */
export function absolutizeManifest(text, tag, repo = 'Logic647/MemorySQL') {
  const base = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}`
  return String(text).replace(
    /^(\s*(?:-\s*)?(?:url|path):[ \t]*)(?!https?:\/\/)([^\s#]+)([ \t]*)$/gm,
    (_m, prefix, name, tail) => `${prefix}${base}/${name}${tail}`
  )
}
