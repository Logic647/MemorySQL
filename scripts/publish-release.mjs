// 发版收尾:merge electron-builder 草稿并转正(本机无 gh CLI 时的替代路径)
// 用法: node scripts/publish-release.mjs <tag> <title> <notes-file>
// 行为: 找到该 tag 的所有 draft → 保留资产最多的一份,删除其余 → PATCH
//       draft=false + name + body。token 取自 git credential store。
import { execSync, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 转正前断言各平台必备资产齐备 —— 发版最常出的事故就是「转正了一个缺 mac
 * 三件套 / 只有 blockmap / 漏挂 native-runtime 的 release」,缺件时自动更新或
 * 语义检索按需下载会在对应平台静默失效。
 * 平台缺席不算缺(只发 win 的版本合法);该平台有任何产物就必须带齐清单与语义组件。
 *
 * @param {string[]} names
 * @returns {string[]} 缺失项描述列表(空数组 = 校验通过)
 */
export function validateReleaseAssets(names) {
  const missing = []
  const has = (n) => names.includes(n)
  const exe = names.find((n) => /^MemorySQL-Setup-.+\.exe$/i.test(n))
  if (!exe) {
    missing.push('Windows 安装包 MemorySQL-Setup-<version>.exe')
  } else {
    if (!has(`${exe}.blockmap`)) missing.push(`${exe}.blockmap(Windows 差分更新)`)
    if (!has('native-runtime-win32-x64.zip')) missing.push('native-runtime-win32-x64.zip(Windows 语义组件)')
  }
  if (!has('latest.yml')) missing.push('latest.yml(Windows 更新清单)')

  const linuxAssets = names.filter((n) => /\.(AppImage|deb|tar\.gz)$/i.test(n))
  if (linuxAssets.length > 0) {
    if (!has('latest-linux.yml')) missing.push('latest-linux.yml(Linux 更新清单)')
    if (!has('native-runtime-linux-x64.zip')) missing.push('native-runtime-linux-x64.zip(Linux 语义组件)')
  }

  // 排除 native-runtime-*.zip,避免 Windows/Linux 的组件包被误判成 mac 载荷
  const macAssets = names.filter((n) => !/^native-runtime-/i.test(n) && /\.(dmg|zip)$/i.test(n))
  if (macAssets.length > 0) {
    for (const arch of ['arm64', 'x64']) {
      if (!macAssets.some((n) => new RegExp(`-${arch}\\.dmg$`, 'i').test(n))) missing.push(`macOS ${arch} dmg`)
      if (!macAssets.some((n) => new RegExp(`^MemorySQL-.+-${arch}(-mac)?\\.zip$`, 'i').test(n))) {
        missing.push(`macOS ${arch} zip(updater 载荷)`)
      }
    }
    if (!has('latest-mac.yml')) missing.push('latest-mac.yml(两个架构合并后的更新清单)')
    if (!has('native-runtime-darwin-arm64.zip')) missing.push('native-runtime-darwin-arm64.zip(macOS arm64 语义组件)')
    if (!has('native-runtime-darwin-x64.zip')) missing.push('native-runtime-darwin-x64.zip(macOS x64 语义组件)')
  }
  return missing
}

async function main() {
  const [tag, title, notesFile] = process.argv.slice(2)
  if (!tag || !title || !notesFile) {
    console.error('usage: node scripts/publish-release.mjs <tag> <title> <notes-file>')
    process.exit(1)
  }

  const token = execFileSync('git', ['credential', 'fill'], {
    input: 'protocol=https\nhost=github.com\n',
    encoding: 'utf-8'
  })
    .split('\n')
    .find((l) => l.startsWith('password='))
    ?.slice(9)
  if (!token) {
    console.error('no github token in credential store')
    process.exit(1)
  }

  const repo = (() => {
    const url = execSync('git remote get-url origin', { encoding: 'utf-8' })
    const m = /github\.com[/:](.+?)(?:\.git)?\/?$/.exec(url.trim())
    if (!m) throw new Error('cannot parse origin remote')
    return m[1]
  })()

  async function gh(pathOrUrl, init = {}) {
    const url = pathOrUrl.startsWith('http') ? pathOrUrl : `https://api.github.com${pathOrUrl}`
    const res = await fetch(url, {
      ...init,
      headers: {
        Authorization: `token ${token}`,
        'User-Agent': 'memorysql-release',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {})
      }
    })
    const text = await res.text()
    let json
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return { res, json, text }
  }

  const listRes = await gh(`/repos/${repo}/releases?per_page=20`)
  if (!listRes.res.ok || !Array.isArray(listRes.json)) {
    console.error(`list releases failed: HTTP ${listRes.res.status} ${listRes.text.slice(0, 300)}`)
    process.exit(1)
  }
  const list = listRes.json

  const drafts = list.filter((r) => r.tag_name === tag && r.draft)
  if (drafts.length === 0) {
    console.error(`no draft found for ${tag}`)
    process.exit(1)
  }

  // keep the draft with the most assets, drop the rest AFTER the promotion succeeds
  drafts.sort((a, b) => b.assets.length - a.assets.length)
  const keep = drafts[0]

  const names = keep.assets.map((a) => a.name)
  console.log(`keeping draft ${keep.id} with assets: ${names.join(', ') || 'NONE'}`)

  const missing = validateReleaseAssets(names)
  if (missing.length > 0) {
    console.error(`refusing to publish: ${tag} 缺少必备资产:\n  - ${missing.join('\n  - ')}`)
    console.error('补齐资产后重跑(草稿未转正、也未删除,资产仍在)')
    process.exit(1)
  }

  const body = fs.readFileSync(notesFile, 'utf-8')
  // 先转正再删重复草稿:反过来一旦 PATCH 失败,资产已经随草稿一起删掉,
  // GitHub 侧无法恢复,只能重跑一遍 CI 打包。
  const promote = await gh(`/repos/${repo}/releases/${keep.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ tag_name: tag, name: title, body, draft: false, prerelease: false })
  })
  if (!promote.res.ok) {
    console.error(`publish failed: HTTP ${promote.res.status} ${promote.text.slice(0, 300)}`)
    console.error('草稿保持原样(未删除任何草稿),修好后重跑即可')
    process.exit(1)
  }
  const out = promote.json
  if (!out || out.draft !== false) {
    console.error(`publish failed: unexpected response ${promote.text.slice(0, 300)}`)
    process.exit(1)
  }
  console.log(`published: ${promote.res.status} ${out.html_url} (draft=${out.draft}, assets=${out.assets?.length})`)

  for (const d of drafts.slice(1)) {
    const del = await gh(`/repos/${repo}/releases/${d.id}`, { method: 'DELETE' })
    if (!del.res.ok) {
      console.error(`delete duplicate draft ${d.id} failed: HTTP ${del.res.status} ${del.text.slice(0, 200)}`)
      continue // 转正已完成,重复草稿删不掉只留下噪音,不影响发布结果
    }
    console.log(`deleted duplicate draft ${d.id} (assets=${d.assets.length}): ${del.res.status}`)
  }
}

const invokedDirectly =
  process.argv[1] != null && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
