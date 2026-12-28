#!/usr/bin/env node
/* 生成 website/releases.json —— 官网下载区的静态兜底快照。
 *
 * 为什么需要:服务器到 api.github.com 虽然稳定,但如果 GitHub 全站故障/限流,
 * /api/download 会回落到这份随仓库提交的快照 —— 页面照常显示版本与下载地址(标「快照」),
 * 而不是空下载区。发新版后跑一次即可更新:
 *
 *   node scripts/gen-releases-json.mjs
 *
 * 资产筛选口径在 tools/website/releases.mjs(与实时路径共用,勿在此重复实现)。
 * 本脚本纯 .mjs + Node 18+ 内置 fetch,CI/服务器(Node 20)都能跑。
 */
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { pickAssets } from '../tools/website/releases.mjs'

const REPO = process.env.GH_REPO || 'Logic647/MemorySQL'
const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../website/releases.json')

const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
  headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'memorysql-website' },
})
if (!res.ok) {
  console.error(`GitHub API HTTP ${res.status} —— 拉不到 latest release,快照未更新`)
  process.exit(1)
}
const rel = await res.json()
const assets = pickAssets(rel)
if (!assets.length) {
  console.error('latest release 里没有面向用户的安装资产,快照未更新(检查筛选口径)')
  process.exit(1)
}
const data = {
  generatedAt: new Date().toISOString(),
  version: String(rel.tag_name || '').replace(/^v/, ''),
  publishedAt: rel.published_at || null,
  releaseUrl: rel.html_url,
  assets,
}
fs.writeFileSync(OUT, JSON.stringify(data, null, 2) + '\n')
console.log(`written ${OUT}`)
console.log(`version ${data.version}, ${assets.length} assets:`)
assets.forEach((a) => console.log(`  ${String(a.size).padStart(11)}  ${a.name}`))
