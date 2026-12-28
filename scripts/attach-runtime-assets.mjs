#!/usr/bin/env node
/**
 * 把本平台打出的 native-runtime zip 挂到当前 tag 的 Release 草稿上。
 *
 * 为什么不用 `gh release upload <tag>`:新版 gh 通过 `/releases/tags/<tag>`
 * 解析目标,而**草稿**在该端点返回 404,CI 里会稳定报 "release not found"
 * (2026-12-13 v0.7.12 首跑实测)。这里改为列出 releases 找草稿 id,
 * 删同名资产后用 uploads.github.com 直传,行为与 --clobber 一致。
 *
 * 用法: GH_TOKEN=… node scripts/attach-runtime-assets.mjs <tag> [distDir]
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = 'Logic647/MemorySQL'

/**
 * 选出目标 release:优先匹配 tag 的草稿并按资产数降序(与 publish-release.mjs 对齐 ——
 * 四平台并发建草稿时资产最多的那份才是最终会被转正的草稿);若已转正则回落正式版。
 * @param {Array<{id?: number, tag_name?: string, draft?: boolean, assets?: unknown[]}>} releases
 * @param {string} tag
 */
export function pickTargetRelease(releases, tag) {
  const list = Array.isArray(releases) ? releases : []
  const drafts = list
    .filter((r) => r.tag_name === tag && r.draft)
    .sort((a, b) => (b.assets?.length ?? 0) - (a.assets?.length ?? 0))
  if (drafts.length > 0) return drafts[0]
  return list.find((r) => r.tag_name === tag) ?? null
}

async function main() {
  const [tagArg, distDirArg] = process.argv.slice(2)
  const tag = tagArg || process.env.REF_NAME || ''
  if (!tag) {
    console.error('usage: node scripts/attach-runtime-assets.mjs <tag> [distDir] (or set REF_NAME)')
    process.exit(2)
  }
  const token = process.env.GH_TOKEN
  if (!token) {
    console.error('GH_TOKEN is required')
    process.exit(2)
  }
  const distDir = path.resolve(distDirArg || 'dist')

  const apiHeaders = { Authorization: `Bearer ${token}`, 'User-Agent': 'memorysql-release' }
  async function api(pathStr, init = {}) {
    const res = await fetch(`https://api.github.com${pathStr}`, { ...init, headers: { ...apiHeaders, ...(init.headers ?? {}) } })
    const text = await res.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      /* non-json error body */
    }
    if (!res.ok) throw new Error(`${pathStr} HTTP ${res.status}: ${text.slice(0, 200)}`)
    return json
  }

  const files = fs
    .readdirSync(distDir)
    .filter((f) => /^native-runtime-.*\.zip$/.test(f))
    .map((f) => path.join(distDir, f))
  if (files.length === 0) {
    console.error(`no native-runtime-*.zip in ${distDir}`)
    process.exit(2)
  }

  const releases = await api(`/repos/${REPO}/releases?per_page=20`)
  const rel = pickTargetRelease(releases, tag)
  if (!rel) {
    console.error(`release for ${tag} not found (draft included)`)
    process.exit(1)
  }

  for (const file of files) {
    const name = path.basename(file)
    // --clobber 语义:同名资产先删后传
    const assets = await api(`/repos/${REPO}/releases/${rel.id}/assets?per_page=100`)
    for (const a of assets || []) {
      if (a.name !== name) continue
      await api(`/repos/${REPO}/releases/assets/${a.id}`, { method: 'DELETE' })
      console.log(`deleted old ${name}`)
    }
    const body = fs.readFileSync(file)
    const res = await fetch(`https://uploads.github.com/repos/${REPO}/releases/${rel.id}/assets?name=${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: { ...apiHeaders, 'Content-Type': 'application/zip' },
      body
    })
    if (!res.ok) {
      console.error(`upload ${name} failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`)
      process.exit(1)
    }
    console.log(`uploaded ${name} (${(body.length / 1048576).toFixed(1)} MB)`)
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
