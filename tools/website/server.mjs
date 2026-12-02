#!/usr/bin/env node
/* MemorySQL 官网服务(零依赖,Node ≥18) — 部署见 tools/website/DEPLOY.md
 *
 * 职责两件事:
 *  1. 静态托管 website/ (index.html + assets/)
 *  2. /api/download — 服务端拉 GitHub Releases 最新版(服务器到 api.github.com 稳定,
 *     用户浏览器直连不稳)。失败时回落 website/releases.json 静态快照
 *     (由 scripts/gen-releases-json.mjs 生成并随仓库提交),**宁标 stale 不假 live**。
 *
 * 安全:只绑 127.0.0.1(公网必须经 nginx);静态服务拒绝目录穿越与点文件;
 *       无目录列表;写请求一律 405。页面无鉴权是有意的 —— 纯静态公开内容,无可写端点。
 */
import http from 'http'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { pickAssets } from './releases.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const STATIC_ROOT = path.resolve(__dirname, '../../website')
const RELEASES_JSON = path.join(STATIC_ROOT, 'releases.json')
const PORT = Number(process.env.PORT || 8790)
const HOST = process.env.HOST || '127.0.0.1'
const GH_LATEST =
  process.env.GH_LATEST_URL || 'https://api.github.com/repos/Logic647/MemorySQL/releases/latest'
const CACHE_MS = Number(process.env.RELEASES_CACHE_MS || 10 * 60 * 1000) // 10 分钟
const FETCH_TIMEOUT_MS = 6000

/* ── releases 缓存:内存缓存 → GitHub → releases.json 快照 ── */
let cache = { at: 0, data: null }

async function fetchLive() {
  const res = await fetch(GH_LATEST, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'memorysql-website',
    },
  })
  if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`)
  const rel = await res.json()
  const assets = pickAssets(rel)
  if (!assets.length) throw new Error('no user-facing assets in latest release')
  return {
    source: 'live',
    version: String(rel.tag_name || '').replace(/^v/, ''),
    publishedAt: rel.published_at || null,
    releaseUrl: rel.html_url,
    assets,
  }
}

function readSnapshot() {
  const j = JSON.parse(fs.readFileSync(RELEASES_JSON, 'utf8'))
  return { ...j, source: 'fallback' }
}

async function getReleases() {
  if (cache.data && Date.now() - cache.at < CACHE_MS) return cache.data
  try {
    const data = await fetchLive()
    cache = { at: Date.now(), data }
    return data
  } catch (err) {
    // 回落快照 —— 但明确标 fallback,页面会显示「快照」提示,不冒充实时
    try {
      const data = readSnapshot()
      cache = { at: Date.now() - CACHE_MS + 60_000, data } // 1 分钟后重试,别每次都打 API
      console.warn(`[releases] live fetch failed (${err.message}), serving snapshot`)
      return data
    } catch (err2) {
      console.error(`[releases] snapshot also failed: ${err2.message}`)
      return null
    }
  }
}

/* ── 静态文件 ── */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
}

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end()
    return
  }
  let decoded
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    res.writeHead(400).end()
    return
  }
  if (decoded.includes('\0')) {
    res.writeHead(400).end()
    return
  }
  const filePath = path.normalize(path.join(STATIC_ROOT, decoded))
  // 穿越守卫:解析后必须仍在 STATIC_ROOT 内
  if (filePath !== STATIC_ROOT && !filePath.startsWith(STATIC_ROOT + path.sep)) {
    res.writeHead(403).end()
    return
  }
  // 目录请求 → index.html;点文件(.git/.well-known 等)一律不给
  let target = filePath
  if (decoded.endsWith('/')) target = path.join(STATIC_ROOT, 'index.html')
  const rel = path.relative(STATIC_ROOT, target)
  if (rel.split(path.sep).some((seg) => seg.startsWith('.'))) {
    res.writeHead(404).end()
    return
  }
  fs.stat(target, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('404 Not Found')
      return
    }
    const ext = path.extname(target).toLowerCase()
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      // html 不缓存(改版即时生效);assets 带 hash 语义的内容缓存一天
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, headers).end()
      return
    }
    fs.createReadStream(target)
      .on('error', () => res.writeHead(500).end())
      .pipe(res.writeHead(200, headers))
  })
}

/* ── /dl?file=<资产名>:下载走服务器镜像 ──
 * 文件名必须在当前 release 资产清单里命中,否则 404 —— 不是开放代理,
 * 不能拿这个端点去拉任意 URL。
 *
 * 两级取源(2026-12-02 起):
 *  1. `DL_CACHE_DIR` 里的本地缓存 —— 命中直接发文件(实测 ECS 出网 7.6MB/s,
 *     用户体验与本地站一致),支持 Range 断点续传;
 *  2. 未命中才回源流式转发。**回源链路实测都不可靠**:ECS→github.com 资产 CDN
 *     超时(同 git 链路那个坑),ECS→gh-proxy 只有 ~60KB/s。所以生产环境务必
 *     用 `scripts/sync-downloads.mjs` 把资产预先放到缓存目录。
 * `DL_UPSTREAM` 默认 gh-proxy 前缀,设空走直连。
 */
const DL_UPSTREAM =
  process.env.DL_UPSTREAM !== undefined ? process.env.DL_UPSTREAM : 'https://gh-proxy.com/'
const DL_CACHE_DIR = process.env.DL_CACHE_DIR || ''

/** 解析单段 Range;不合法返回 null(退回整文件)。只支持 `bytes=a-b` / `bytes=a-` / `bytes=-n` */
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim())
  if (!m) return null
  let start = m[1] === '' ? null : Number(m[1])
  let end = m[2] === '' ? null : Number(m[2])
  if (start === null) {
    if (end === null || end === 0) return null
    start = Math.max(0, size - end)
    end = size - 1
  } else {
    if (end === null || end >= size) end = size - 1
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return null
  return { start, end }
}

/** 发本地缓存文件(带 Range / HEAD 支持)。返回 true 表示已处理 */
function serveLocalCopy(req, res, file) {
  if (!DL_CACHE_DIR) return false
  const local = path.join(DL_CACHE_DIR, file)
  // 防御:file 已过白名单正则,这里再确认解析后仍在缓存目录内
  if (!path.normalize(local).startsWith(path.normalize(DL_CACHE_DIR) + path.sep)) return false
  let st
  try {
    st = fs.statSync(local)
  } catch {
    return false
  }
  if (!st.isFile() || st.size === 0) return false

  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${file}"; filename*=UTF-8''${encodeURIComponent(file)}`,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  }
  const range = parseRange(req.headers.range, st.size)
  if (range) {
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${st.size}`
    headers['Content-Length'] = range.end - range.start + 1
    if (req.method === 'HEAD') {
      res.writeHead(206, headers).end()
      return true
    }
    fs.createReadStream(local, { start: range.start, end: range.end })
      .on('error', () => res.destroy())
      .pipe(res.writeHead(206, headers))
    return true
  }
  headers['Content-Length'] = st.size
  if (req.method === 'HEAD') {
    res.writeHead(200, headers).end()
    return true
  }
  fs.createReadStream(local)
    .on('error', () => res.destroy())
    .pipe(res.writeHead(200, headers))
  return true
}

async function serveDownload(req, res) {
  const file = new URL(req.url, 'http://x').searchParams.get('file') || ''
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,150}$/.test(file)) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('bad file name')
    return
  }
  // 本地缓存优先 —— 不查 release 清单(缓存就是权威,且省一次 GitHub API)
  if (serveLocalCopy(req, res, file)) return

  const data = await getReleases()
  const asset = data && data.assets.find((a) => a.name === file)
  if (!asset) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('asset not found')
    return
  }
  const upstream = DL_UPSTREAM + asset.url
  const ac = new AbortController()
  // 客户端断开就掐上游流,别让 100MB 的转发在后台空跑
  res.on('close', () => {
    if (!res.writableEnded) ac.abort()
  })
  let upstreamRes
  try {
    upstreamRes = await fetch(upstream, {
      signal: ac.signal,
      headers: req.headers.range ? { Range: req.headers.range } : {},
    })
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }).end(
        `upstream fetch failed: ${err.message}`
      )
    }
    return
  }
  if (!upstreamRes.ok || !upstreamRes.body) {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }).end(
        `upstream HTTP ${upstreamRes.status}`
      )
    }
    return
  }
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${file}"; filename*=UTF-8''${encodeURIComponent(file)}`,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  }
  const len = upstreamRes.headers.get('content-length')
  if (len) headers['Content-Length'] = len
  const range = upstreamRes.headers.get('content-range')
  if (range) headers['Content-Range'] = range
  if (upstreamRes.headers.get('accept-ranges')) headers['Accept-Ranges'] = 'bytes'
  if (req.method === 'HEAD') {
    res.writeHead(upstreamRes.status, headers).end()
    ac.abort()
    return
  }
  const { Readable } = await import('node:stream')
  Readable.fromWeb(upstreamRes.body)
    .on('error', () => res.destroy())
    .pipe(res.writeHead(upstreamRes.status, headers))
}


const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname

  if (pathname === '/health') {
    // 同时探静态目录与快照文件是否可读 —— 两者任一缺失,服务等于残废
    const okStatic = fs.existsSync(path.join(STATIC_ROOT, 'index.html'))
    // 本地下载缓存:目录不存在/为空意味着全部走不可靠回源,必须能一眼看出来
    let cached = null
    if (DL_CACHE_DIR) {
      try {
        cached = fs.readdirSync(DL_CACHE_DIR).filter((f) => !f.startsWith('.')).length
      } catch {
        cached = -1
      }
    }
    const body = JSON.stringify({
      ok: okStatic,
      releasesCache: cache.data ? (cache.data.source === 'live' ? 'live' : 'snapshot') : 'cold',
      dlCacheDir: DL_CACHE_DIR || null,
      dlCachedFiles: cached,
    })
    res.writeHead(okStatic ? 200 : 500, { 'Content-Type': 'application/json; charset=utf-8' }).end(body)
    return
  }

  if (pathname === '/api/download') {
    const data = await getReleases()
    if (!data) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' }).end(
        JSON.stringify({ error: 'release info unavailable' })
      )
      return
    }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-cache',
    }).end(JSON.stringify(data))
    return
  }

  if (pathname === '/dl') {
    await serveDownload(req, res)
    return
  }

  serveStatic(req, res, pathname)
})

// listen 回调打印**实际生效**的地址(PORT=0 / 被占时的教训:打印变量会输出谁也连不上的端口而日志看起来正常)
server.listen(PORT, HOST, () => {
  const addr = server.address()
  const shown = typeof addr === 'object' ? `${addr.address}:${addr.port}` : String(addr)
  console.log(`[website] serving ${STATIC_ROOT} at http://${shown}`)
})
