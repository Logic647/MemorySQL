#!/usr/bin/env node
/**
 * MemorySQL MCP stdio bridge.
 *
 * Some agent CLIs (Codex 等) only support stdio MCP servers. This shim is
 * spawned by the agent, forwards JSON-RPC over stdin to the MemorySQL app's
 * local MCP HTTP endpoint, and writes responses back to stdout.
 *
 * Config (Codex ~/.codex/config.toml 示例):
 *   [mcp_servers.memorysql]
 *   command = "node"
 *   args = ["F:/桌面/MemorySQL/scripts/mcp-bridge.mjs"]
 *   env = { MEMORYSQL_MCP_PORT = "8642" }
 *
 * The MemorySQL desktop app must be running.
 */
import http from 'node:http'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const port = Number(process.env.MEMORYSQL_MCP_PORT || 8642)
const endpoint = `http://127.0.0.1:${port}/mcp`

export function post(body, targetEndpoint = endpoint) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      targetEndpoint,
      { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' } },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const status = res.statusCode ?? 0
          const text = Buffer.concat(chunks).toString('utf-8')
          if (status === 202 && !text.trim()) return resolve(null)
          if (status < 200 || status >= 300) {
            return reject(new Error(`HTTP ${status}: ${text.slice(0, 200)}`))
          }
          let json
          try {
            json = JSON.parse(text)
          } catch {
            return reject(new Error(`invalid response: ${text.slice(0, 200)}`))
          }
          const validRpc = Array.isArray(json)
            ? json.length > 0 && json.every((item) => item && typeof item === 'object' && item.jsonrpc === '2.0')
            : Boolean(json && typeof json === 'object' && json.jsonrpc === '2.0')
          if (!validRpc) {
            return reject(new Error(`non-JSON-RPC response: ${text.slice(0, 200)}`))
          }
          resolve(json)
        })
      }
    )
    req.on('error', reject)
    req.setTimeout(30000, () => req.destroy(new Error('timeout')))
    req.end(body)
  })
}

export async function handleBridgeLine(
  line,
  postFn = post,
  writeOut = (s) => process.stdout.write(s),
  writeErr = (s) => process.stderr.write(s),
  targetEndpoint = endpoint
) {
  const trimmed = line.trim()
  if (!trimmed) return
  let parsed
  try {
    parsed = JSON.parse(trimmed)
  } catch (err) {
    writeErr(`[memorysql-bridge] malformed JSON on stdin: ${err.message}\n`)
    writeOut(
      JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: `bridge: parse error (${err.message})` }
      }) + '\n'
    )
    return
  }

  // JSON-RPC 通知(无 id 字段,如 notifications/initialized)按协议绝不能回写任何响应帧(含 id:null 错误),
  // 否则严格校验的 stdio MCP 客户端会当场报错断开。
  const isNotification =
    typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && parsed.id === undefined

  try {
    const resp = await postFn(trimmed, targetEndpoint)
    if (!isNotification && resp !== null) writeOut(JSON.stringify(resp) + '\n')
  } catch (err) {
    if (isNotification) {
      writeErr(`[memorysql-bridge] notification failed (${parsed?.method ?? 'unknown'}): ${err.message}\n`)
      return
    }
    writeOut(
      JSON.stringify({
        jsonrpc: '2.0',
        id: parsed?.id ?? null,
        error: {
          code: -32000,
          message: `bridge: cannot reach MemorySQL at ${targetEndpoint} — is the app running? (${err.message})`
        }
      }) + '\n'
    )
  }
}

const invokedDirectly =
  process.argv[1] != null && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  // Let the event loop drain naturally after stdin closes — calling
  // process.exit() here would truncate the async stdout pipe writes.
  process.exitCode = 0

  const rl = readline.createInterface({ input: process.stdin })
  // stdout carries ONLY JSON-RPC frames; diagnostics go to stderr
  process.stderr.write(`[memorysql-bridge] -> ${endpoint}\n`)
  rl.on('line', (line) => {
    void handleBridgeLine(line)
  })
}
