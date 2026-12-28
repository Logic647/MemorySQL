import { EventEmitter } from 'node:events'

/** Minimal typed event bus shared across the host and all plugins. */
export class EventBus {
  private emitter = new EventEmitter()

  constructor() {
    this.emitter.setMaxListeners(100)
  }

  on(event: string, listener: (...args: unknown[]) => void): () => void {
    this.emitter.on(event, listener)
    return () => this.emitter.off(event, listener)
  }

  /**
   * 逐个 listener 隔离:Node EventEmitter 的语义是「某个 listener 抛错,后续
   * listener 根本不会被调用」,异常还会冒泡回 emit() 的调用方 —— 一次入库有
   * 4 个订阅者(蒸馏 / 项目日志 / 项目总结 / 语义索引),第一个抛错就等于后三件
   * 事静默没做。这里改成逐个 try/catch,并接住 async listener 的 rejection。
   */
  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.emitter.listeners(event)) {
      try {
        const ret = (listener as (...a: unknown[]) => unknown)(...args)
        if (ret && typeof (ret as Promise<unknown>).then === 'function') {
          void (ret as Promise<unknown>).catch((err) => {
            console.error(`[event-bus] listener rejected on "${event}":`, err)
          })
        }
      } catch (err) {
        console.error(`[event-bus] listener failed on "${event}":`, err)
      }
    }
  }
}
