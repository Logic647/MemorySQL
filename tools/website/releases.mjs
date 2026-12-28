/* GitHub release → 官网下载清单的口径。server.mjs(实时)与
 * scripts/gen-releases-json.mjs(快照兜底)共用,两边筛选规则必须一致,不许各写一份。
 */
export function pickAssets(rel) {
  // 只暴露面向用户的安装资产;blockmap / latest*.yml / native-runtime(应用自动下载)不上页面
  const skip = /\.(blockmap)$|^latest.*\.yml$|^native-runtime-/i
  const out = []
  for (const a of rel.assets || []) {
    if (skip.test(a.name)) continue
    let kind = null
    let arch = null
    if (/-Setup-[\d.]+\.exe$/i.test(a.name)) kind = 'installer'
    else if (/\.dmg$/i.test(a.name)) {
      kind = 'dmg'
      arch = /-arm64\.dmg$/i.test(a.name) ? 'arm64' : 'x64'
    } else if (/\.AppImage$/i.test(a.name)) kind = 'appimage'
    else if (/\.deb$/i.test(a.name)) kind = 'deb'
    else if (/\.tar\.gz$/i.test(a.name)) kind = 'targz'
    if (!kind) continue
    // GitHub API 对每个资产返回 digest(sha256:…):镜像缓存必须逐字节校验,
    // 只比长度挡不住「体积恰好相同的替换包」(回源还会走第三方代理)
    out.push({ name: a.name, size: a.size, url: a.browser_download_url, kind, arch, digest: a.digest ?? null })
  }
  return out
}
