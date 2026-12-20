/**
 * 语义检索推理 worker。
 *
 * 之前 fastembed / onnxruntime 跑在主进程:`FlagEmbedding.init` 152ms、每次
 * `queryEmbed` 24–33ms 都是同步 CPU 工作,搜索时会卡住 UI 与 MCP 请求。
 * 现在整个 native 栈(含 ~100MB 模型的加载与推理)都在这个 worker 里,主进程
 * 只收发向量。
 *
 * 协议:父进程 postMessage({ id, type:'docs'|'query', texts|text }),
 *       本 worker 回 { id, ok:true, vectors } 或 { id, ok:false, error }。
 */
import { parentPort, workerData } from 'node:worker_threads'
import { requireFromNativeRuntime } from '../../main/core/native-runtime'
import { sanitizeModelCache } from './model-cache'
import { isModelReady, MODEL_MISSING_MESSAGE } from './model-fetch'

interface WorkerInit {
  /** 打包版从 <dataDir>/native-runtime 加载 fastembed,dev 走 node_modules */
  dataDir: string
  cacheDir: string
}

type FastembedModule = typeof import('fastembed')
type Embedder = Awaited<ReturnType<FastembedModule['FlagEmbedding']['init']>>
type Request =
  | { id: number; type: 'docs'; texts: string[] }
  | { id: number; type: 'query'; text: string }

const init = workerData as WorkerInit
let embedderPromise: Promise<Embedder> | null = null

async function loadFastembed(): Promise<FastembedModule> {
  try {
    return (await import('fastembed')) as FastembedModule
  } catch {
    return requireFromNativeRuntime<FastembedModule>(init.dataDir, 'fastembed')
  }
}

function getEmbedder(): Promise<Embedder> {
  if (!embedderPromise) {
    embedderPromise = (async () => {
      // 模型没下全就别让 fastembed 去访问已失效的 GCS(403 会把坏包写进缓存)
      if (!isModelReady(init.cacheDir)) throw new Error(MODEL_MISSING_MESSAGE)
      // 坏缓存(上次下载失败留下的错误响应体)会让解压永久失败,先清掉
      sanitizeModelCache(init.cacheDir)
      const { FlagEmbedding, EmbeddingModel } = await loadFastembed()
      return await FlagEmbedding.init({
        model: EmbeddingModel.BGESmallZH,
        cacheDir: init.cacheDir
      })
    })().catch((err) => {
      embedderPromise = null
      throw err
    })
  }
  return embedderPromise
}

parentPort?.on('message', (msg: Request) => {
  void (async () => {
    try {
      const fe = await getEmbedder()
      if (msg.type === 'docs') {
        const vectors: number[][] = []
        for await (const batch of fe.passageEmbed(msg.texts, 32)) vectors.push(...batch)
        parentPort?.postMessage({ id: msg.id, ok: true, vectors })
        return
      }
      const vector = await fe.queryEmbed(msg.text)
      parentPort?.postMessage({ id: msg.id, ok: true, vectors: [vector] })
    } catch (err) {
      parentPort?.postMessage({
        id: msg.id,
        ok: false,
        error: String(err instanceof Error ? err.message : err)
      })
    }
  })()
})
