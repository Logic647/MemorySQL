import http from 'node:http'
import { app } from 'electron'
import type { MemorySQLPlugin } from '../../main/core/plugin-host'
import type { PluginContext } from '../../main/core/plugin-host'
import { handleRpc, parseRpcMessage, type JsonRpcRequest } from '../../main/core/mcp-protocol'
import { MEMORYSQL_INSTRUCTIONS } from '../../shared/mcp-instructions'
import type { EarlyAgent } from '../../shared/agent-processes'
import { findAgentsStartedBefore } from '../../main/core/agent-processes'

/**
 * Serves every tool registered through ctx.mcp over MCP Streamable HTTP
 * (stateless subset: POST /mcp with JSON responses) bound to 127.0.0.1.
 * CLI agents that only speak stdio use scripts/mcp-bridge.mjs as a shim.
 */

let server: http.Server | null = null
let running = false
let runtimeCtx: PluginContext | null = null
let effectivePort = 0
let portNote: string | null = null
/** 本次开始监听的时刻;null = 没在监听 */
let listeningSince: number | null = null
/**
 * 比这次监听起得早的 agent。MCP 客户端(ZCode 0.18 实测)是会话打开时连一次、
 * 失败不重试 —— 起得比我们早的 agent,那之前打开的会话里就没有 memorysql 工具,
 * 而失败的连接到不了这里,服务端毫无感知。所以监听一成立就回头看一眼进程表
 * (口径与文案见 shared/agent-processes.ts),status 通道带给界面去提示。
 */
let earlyAgents: Promise<EarlyAgent[]> | null = null

function currentPort(): number {
  return Number(runtimeCtx?.settings.get('port', 8642) ?? 8642)
}

function startServer(): Promise<void> {
  if (!runtimeCtx) return Promise.resolve()
  const ctx = runtimeCtx
  const enabled = ctx.settings.get('enabled', true)
  if (!enabled) {
    ctx.log.info('disabled in settings, not starting')
    return Promise.resolve()
  }
  const requested = currentPort()
  let attempts = 0
  let port = requested
  portNote = null

  return new Promise<void>((resolve) => {
    let settled = false
    const finish = (): void => {
      if (!settled) {
        settled = true
        resolve()
      }
    }

    const listen = (): void => {
      const srv = http.createServer((req, res) => {
        // DNS-rebinding / cross-origin hardening: browsers always send Origin on
        // cross-site POSTs; MCP clients send neither. Anything unexpected → 403.
        const hostHeader = String(req.headers.host ?? '')
        const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`])
        if (!allowedHosts.has(hostHeader)) {
          res.writeHead(403).end()
          return
        }
        const origin = req.headers.origin
        if (origin && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) {
          res.writeHead(403).end()
          return
        }
        if (req.method === 'GET' && req.url === '/health') {
          // version/tools 让外部探活脚本一眼判定"活着 + 哪个版本 + 工具全不全",
          // 不必再走一遍 MCP 握手(过去只能拿 ok/port,判版本要额外握手)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              server: 'memorysql-mcp',
              port,
              version: app.getVersion(),
              tools: ctx.mcp.list().length
            })
          )
          return
        }
        if (req.url === '/mcp' && req.method !== 'POST') {
          // MCP Streamable HTTP 规范(2025-03-26/2025-06-18):不支持服务端主动 SSE 流时对 GET/DELETE 返回 405
          res.writeHead(405, { Allow: 'POST' }).end()
          return
        }
        if (req.method !== 'POST' || req.url !== '/mcp') {
          res.writeHead(404).end()
          return
        }
        const chunks: Buffer[] = []
        let bytes = 0
        let tooLarge = false
        req.on('data', (c: Buffer) => {
          bytes += c.length
          if (bytes > 10 * 1024 * 1024) {
            tooLarge = true
            res.writeHead(413).end()
            req.destroy()
            return
          }
          if (!tooLarge) chunks.push(c)
        })
        req.on('error', () => {
          /* client aborted mid-request — nothing to answer */
        })
        res.on('error', () => {
          /* socket closed before response finished */
        })
        req.on('end', () => {
          if (tooLarge || res.writableEnded) return
          void (async () => {
            const msg = parseRpcMessage(Buffer.concat(chunks).toString('utf-8'))
            if (!msg) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(
                JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
              )
              return
            }
            const response = await handleRpc(
              msg as JsonRpcRequest,
              ctx.mcp.list(),
              { name: 'memorysql', version: app.getVersion() },
              MEMORYSQL_INSTRUCTIONS
            )
            if (response === null) {
              res.writeHead(202).end()
              return
            }
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(response))
          })().catch((e) => {
            ctx.log.error('mcp request failed:', e)
            if (!res.headersSent) res.writeHead(500)
            res.end()
          })
        })
      })
      server = srv
      srv.on('error', (e: NodeJS.ErrnoException) => {
        if (!settled && e.code === 'EADDRINUSE' && attempts < 10) {
          attempts++
          // 端口一变,agent 配置里写的旧 URL 就连不上了:提示必须给出恢复动作
          portNote = `端口 ${port} 被占用,已自动顺延到 ${port + 1};agent 配置里的旧端口需在「连接向导」重跑「一键连接」才会更新(也可在设置中固定端口后重启)`
          ctx.log.warn(portNote)
          port += 1
          try {
            srv.close()
          } catch {
            /* ignore */
          }
          listen()
          return
        }
        ctx.log.error(`MCP server error on port ${port}:`, e)
        if (!settled) {
          running = false
          effectivePort = 0
          finish()
        }
      })
      // localhost only — the knowledge base is private, never expose it
      srv.listen(port, '127.0.0.1', () => {
        running = true
        effectivePort = port
        listeningSince = Date.now()
        earlyAgents = findAgentsStartedBefore(listeningSince)
        void earlyAgents.then((list) => {
          if (list.length > 0) {
            ctx.log.warn(
              `MCP 已监听,但 ${list.map((a) => a.agent).join('/')} 比它先启动:那之前打开的会话里没有 memorysql 工具,需要重连`
            )
          }
        })
        // conflict bump is runtime-only — the user's configured port stays put
        ctx.log.info(`MCP server on http://127.0.0.1:${port}/mcp (${ctx.mcp.list().length} tools)`)
        finish()
      })
    }

    listen()
  })
}

async function stopServer(): Promise<void> {
  const srv = server
  server = null
  running = false
  effectivePort = 0
  portNote = null
  listeningSince = null
  earlyAgents = null
  if (!srv) return
  srv.closeAllConnections?.()
  await new Promise<void>((r) => srv.close(() => r()))
}

const plugin: MemorySQLPlugin = {
  manifest: {
    id: 'mcp-server',
    name: 'MCP Server',
    version: '0.1.0'
  },

  init(ctx) {
    runtimeCtx = ctx

    ctx.ipc.handle('status', async () => ({
      enabled: ctx.settings.get('enabled', true),
      port: effectivePort || currentPort(),
      requestedPort: currentPort(),
      running,
      toolCount: ctx.mcp.list().length,
      portNote,
      listeningSince,
      earlyAgents: running && earlyAgents ? await earlyAgents : []
    }))

    ctx.ipc.handle('restart', async () => {
      await stopServer()
      await startServer()
      return { ok: true, running }
    })
  },

  start() {
    return startServer()
  },

  stop() {
    const p = stopServer()
    runtimeCtx = null
    return p
  }
}

export default plugin
