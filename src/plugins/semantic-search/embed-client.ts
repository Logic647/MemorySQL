/**
 * 推理 worker 的客户端:一行请求-响应 + 空闲释放 + 崩溃自愈。
 * 主进程只碰这个接口,不 import fastembed 的推理路径。
 */
import type { Worker } from 'node:worker_threads'
import createWorker from './embedder-worker?nodeWorker'

export interface EmbedClient {
  docs(texts: string[]): Promise<number[][]>
  query(text: string): Promise<number[]>
  /** 空闲 15 分钟后终止 worker,把 ONNX arena 的内存还给系统 */
  releaseIfIdle(): void
  dispose(): void
}

interface Pending {
  resolve: (vectors: number[][]) => void
  reject: (err: Error) => void
}

export interface EmbedClientInit {
  dataDir: string
  cacheDir: string
  /** 测试替身注入点;生产默认起真实 worker_threads */
  workerFactory?: (opts: { workerData: { dataDir: string; cacheDir: string } }) => Worker
}

interface WorkerHandle {
  worker: Worker
  pending: Map<number, Pending>
  intentionalClose: boolean
  failAll: (err: Error) => void
}

const IDLE_MS = 15 * 60_000

export function createEmbedClient(init: EmbedClientInit): EmbedClient {
  const makeWorker = init.workerFactory ?? createWorker
  const workerData = { dataDir: init.dataDir, cacheDir: init.cacheDir }
  let current: WorkerHandle | null = null
  let seq = 0
  let busy = 0
  let lastUsed = 0

  const spawn = (): WorkerHandle => {
    const pending = new Map<number, Pending>()
    const failAll = (err: Error): void => {
      for (const p of pending.values()) p.reject(err)
      pending.clear()
    }
    const w = makeWorker({ workerData })
    const handle: WorkerHandle = {
      worker: w,
      pending,
      intentionalClose: false,
      failAll
    }
    w.on('message', (msg: { id: number; ok: boolean; vectors?: number[][]; error?: string }) => {
      const p = pending.get(msg.id)
      if (!p) return
      pending.delete(msg.id)
      if (msg.ok && msg.vectors) p.resolve(msg.vectors)
      else p.reject(new Error(msg.error ?? 'embedding failed'))
    })
    w.on('error', (err) => {
      if (current === handle) current = null
      failAll(err instanceof Error ? err : new Error(String(err)))
    })
    w.on('exit', (code) => {
      if (current === handle) current = null
      // Node worker_threads 的 worker.terminate() 会发 exit code=1;
      // 每个 worker 拥有独立的 pending 与 intentionalClose,闲置回收 w1 时
      // 绝不误杀刚拉起的 w2;反之非预期退出(即使 code=0)只要还有挂起请求就必须唤醒调用方。
      if (handle.intentionalClose && pending.size === 0) return
      if (pending.size > 0) {
        failAll(
          new Error(
            handle.intentionalClose
              ? 'embedder worker closed'
              : `embedder worker exited with code ${code}`
          )
        )
      }
    })
    return handle
  }

  const request = (payload: { type: 'docs'; texts: string[] } | { type: 'query'; text: string }): Promise<number[][]> => {
    if (!current) current = spawn()
    const id = ++seq
    busy++
    lastUsed = Date.now()
    const h = current
    return new Promise<number[][]>((resolve, reject) => {
      h.pending.set(id, { resolve, reject })
      h.worker.postMessage({ id, ...payload })
    }).finally(() => {
      busy--
      lastUsed = Date.now()
    })
  }

  return {
    docs: (texts) => request({ type: 'docs', texts }),
    query: async (text) => {
      const vectors = await request({ type: 'query', text })
      return vectors[0]
    },
    releaseIfIdle: () => {
      if (!current || busy > 0 || Date.now() - lastUsed < IDLE_MS) return
      const h = current
      current = null
      h.intentionalClose = true
      void h.worker.terminate().catch(() => {})
    },
    dispose: () => {
      if (!current) return
      const h = current
      current = null
      h.intentionalClose = true
      h.failAll(new Error('embedder disposed'))
      void h.worker.terminate().catch(() => {})
    }
  }
}
