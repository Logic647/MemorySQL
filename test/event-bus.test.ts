import { describe, expect, it, vi } from 'vitest'
import { EventBus } from '../src/main/core/event-bus'

/**
 * EventBus 必须逐个 listener 隔离。
 *
 * Node EventEmitter 的语义:某个 listener 抛错 → 后续 listener 根本不会被调用,
 * 异常还会冒泡回 emit() 的调用方。一次入库有 4 个订阅者(蒸馏 / 项目日志 /
 * 项目总结 / 语义索引),第一个抛错就等于后三件事静默没做。
 */
describe('EventBus.emit listener 隔离', () => {
  it('前一个 listener 抛错,后面的仍然执行,异常不冒泡', () => {
    const bus = new EventBus()
    const calls: string[] = []
    bus.on('ingest:result', () => {
      calls.push('first')
      throw new Error('SQLITE_BUSY')
    })
    bus.on('ingest:result', () => calls.push('second'))
    bus.on('ingest:result', () => calls.push('third'))

    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => bus.emit('ingest:result', [1])).not.toThrow()
    expect(calls).toEqual(['first', 'second', 'third'])
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })

  it('async listener 的 rejection 不会变成未处理异常,也不影响后续订阅者', async () => {
    const bus = new EventBus()
    const calls: string[] = []
    bus.on('edge', async () => {
      throw new Error('async boom')
    })
    bus.on('edge', () => calls.push('after'))

    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    bus.emit('edge')
    expect(calls).toEqual(['after'])
    await new Promise((r) => setTimeout(r, 0))
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })

  it('取消订阅后不再被调用', () => {
    const bus = new EventBus()
    let n = 0
    const off = bus.on('x', () => n++)
    bus.emit('x')
    off()
    bus.emit('x')
    expect(n).toBe(1)
  })
})
