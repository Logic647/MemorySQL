#!/usr/bin/env node
/* 把 GitHub Release 里面向用户的安装包下载到本地(供 scp 上服务器做镜像缓存)。
 *
 * 为什么需要:ECS 回源两条链路都不可靠 —— 到 github.com 资产 CDN 超时(和 git
 * 链路同一个坑),到 gh-proxy 只有 ~60KB/s(100MB 包要半小时)。而 ECS 出网实测
 * 7.6MB/s、本机→ECS 上行 ~30MB/s,所以「本机下载 + 上传」是最快的路径。
 *
 * 用法:
 *   node scripts/sync-downloads.mjs                    # 下载全部面向用户的资产到 out/downloads
 *   node scripts/sync-downloads.mjs --dir=D:/dl        # 指定目录
 *   node scripts/sync-downloads.mjs --only=exe,dmg-arm64
 *
 * 资产筛选口径复用 tools/website/releases.mjs(与 /api/download 同一份,别各写一套)。
 * 已存在且大小一致的文件直接跳过 —— 中断后重跑即可续上。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { pickAssets } from '../tools/website/releases.mjs'

const REPO = process.env.GH_REPO || 'Logic647/MemorySQL'
const args = process.argv.slice(2)
const dirArg = args.find((a) => a.startsWith('--dir='))
const onlyArg = args.find((a) => a.startsWith('--only='))
const outDir = path.resolve(dirArg ? dirArg.split('=')[1] : 'out/downloads')
const only = onlyArg ? new Set(onlyArg.split('=')[1].split(',').map((s) => s.trim())) : null

/** 资产名 → 简短标签,用于 --only 筛选 */
function labelOf(a) {
  if (a.kind === 'installer') return 'exe'
  if (a.kind === 'dmg') return `dmg-${a.arch}`
  return a.kind
}

const MIRROR = 'https://gh-proxy.com/'
const TIMEOUT_MS = 20 * 60 * 1000

fs.mkdirSync(outDir, { recursive: true })

const rel = await (async () => {
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'memorysql-sync-downloads' },
  })
  if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`)
  return res.json()
})()

const version = String(rel.tag_name || '').replace(/^v/, '')
let assets = pickAssets(rel)
if (only) assets = assets.filter((a) => only.has(labelOf(a)))
if (!assets.length) {
  console.error(only ? `没有匹配 --only 的资产:${[...only].join(',')}` : 'latest release 没有面向用户的资产')
  process.exit(1)
}

console.log(`release v${version} · ${assets.length} 个资产 → ${outDir}`)

async function download(asset, url, label) {
  const dest = path.join(outDir, asset.name)
  const tmp = dest + '.part'
  const res = await fetch(url, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { 'User-Agent': 'memorysql-sync-downloads' },
  })
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp))
  const size = fs.statSync(tmp).size
  if (size !== asset.size) {
    fs.rmSync(tmp, { force: true })
    throw new Error(`大小不符 ${size} != ${asset.size}`)
  }
  // sha256 逐字节校验:这个文件随后会被官网 /dl 直接发给用户,镜像链路回源
  // 还走第三方代理,长度一致不能证明内容没被替换。
  if (asset.digest && /^sha256:[0-9a-f]{64}$/i.test(asset.digest)) {
    const hash = await new Promise((resolve, reject) => {
      const h = crypto.createHash('sha256')
      fs.createReadStream(tmp)
        .on('data', (c) => h.update(c))
        .on('end', () => resolve(h.digest('hex')))
        .on('error', reject)
    })
    const want = asset.digest.slice(7).toLowerCase()
    if (hash !== want) {
      fs.rmSync(tmp, { force: true })
      throw new Error(`sha256 不符 ${hash} != ${want}`)
    }
  }
  fs.renameSync(tmp, dest)
  return size
}

let done = 0
let failed = 0
for (const [i, asset] of assets.entries()) {
  const dest = path.join(outDir, asset.name)
  const tag = `[${i + 1}/${assets.length}] ${asset.name}`
  try {
    if (fs.existsSync(dest) && fs.statSync(dest).size === asset.size) {
      console.log(`${tag} 已存在,跳过 (${(asset.size / 1048576).toFixed(1)} MB)`)
      done++
      continue
    }
    const t0 = Date.now()
    let size
    try {
      size = await download(asset, asset.url, 'direct')
    } catch (err) {
      console.warn(`${tag} 直连失败(${err.message}),改走镜像`)
      size = await download(asset, MIRROR + asset.url, 'mirror')
    }
    const sec = (Date.now() - t0) / 1000
    console.log(
      `${tag} 完成 ${(size / 1048576).toFixed(1)} MB, ${sec.toFixed(0)}s, ${(size / 1024 / sec).toFixed(0)} KB/s`
    )
    done++
  } catch (err) {
    console.error(`${tag} 失败:${err.message}`)
    failed++
  }
}

console.log(`\n完成 ${done}/${assets.length}${failed ? `,失败 ${failed}(重跑可续)` : ''}`)
if (failed) process.exit(1)
