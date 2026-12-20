import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createEmbeddedBackend } from '../lib/backend/embedded.mjs'
import { workPath } from './helpers.mjs'

function mockLlm({ distilled = [], digest = {}, dream = {} } = {}) {
  return {
    async resolveModel() {
      return 'test/model'
    },
    async models() {
      return [{ id: 'test/model', name: 'Test Model', provider: 'test' }]
    },
    async chat(messages) {
      const system = messages[0]?.content ?? ''
      if (system.includes('rolling handoff summary')) {
        return { model: 'test/model', content: JSON.stringify(digest) }
      }
      if (system.includes('tidy a list of memories')) {
        return { model: 'test/model', content: JSON.stringify(dream) }
      }
      return { model: 'test/model', content: JSON.stringify(distilled) }
    }
  }
}

async function waitIdle(backend) {
  for (let i = 0; i < 300; i += 1) {
    const state = await backend.ui.distillState()
    if (!state.running) return state
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('distill did not finish')
}

async function importQuietSession(backend) {
  const twoHoursAgo = Math.floor(Date.now() / 1000) - 7200
  return JSON.parse(
    await backend.call('memory_import_session', {
      agent: 'claudecode',
      externalId: 'quiet-1',
      cwd: workPath('demo'),
      title: '讨论测试习惯',
      endedAt: twoHoursAgo,
      messages: [
        { role: 'user', content: '这个项目先写测试再实现', ts: twoHoursAgo - 60 },
        { role: 'assistant', content: '好的，先补测试。', ts: twoHoursAgo }
      ]
    })
  )
}

test('LLM 蒸馏：安静会话 → 候选记忆（引用校验 + 项目作用域）', async (t) => {
  const backend = await createEmbeddedBackend({
    memory: true,
    llm: mockLlm({
      distilled: [
        {
          text: '用户偏好先写测试再实现',
          kind: 'preference',
          scope: 'project',
          why: '用户明确说了测试优先',
          quote: '先写测试再实现'
        },
        {
          text: '引用对不上的应该被丢掉',
          kind: 'fact',
          scope: 'global',
          why: 'x',
          quote: '模型编的话'
        }
      ]
    })
  })
  t.after(() => backend.close())
  await importQuietSession(backend)

  await backend.ui.setDistill({ on: true, model: 'test/model' })
  const started = backend.ui.runDistill()
  assert.equal(started.started, true)
  const state = await waitIdle(backend)
  assert.equal(state.error, '')
  assert.ok(state.added >= 1)
  assert.equal(state.lastModel, 'test/model')

  const list = await backend.ui.listMemories({ status: 'candidate' })
  assert.equal(list.memories.length, 1)
  assert.equal(list.memories[0].text, '用户偏好先写测试再实现')
  assert.equal(list.memories[0].kind, 'preference')
  assert.equal(list.memories[0].scope, 'project')
  assert.equal(list.memories[0].project, 'demo')
  assert.equal(list.memories[0].why, '用户明确说了测试优先')
  assert.equal(list.memories[0].source, 'llm-distill:1')

  // 第二次没有新会话 → 不再重复调模型
  const before = state.added
  backend.ui.runDistill()
  const again = await waitIdle(backend)
  assert.equal(again.added, 0)
  assert.equal(again.lastModel, 'test/model')
  assert.ok(before >= 1)
})

test('LLM 项目总结：生成后 memory_get_project_digest 返回模型总结', async (t) => {
  const backend = await createEmbeddedBackend({
    memory: true,
    llm: mockLlm({
      digest: { summary: '这是一个 demo 项目，当前在补测试。', recent: '修了登录并补了测试。', todos: ['补端到端测试'] }
    })
  })
  t.after(() => backend.close())
  await importQuietSession(backend)

  const made = await backend.ui.generateDigest({ project: 'demo' })
  assert.equal(made.ok, true)
  assert.equal(made.model, 'test/model')

  const text = await backend.call('memory_get_project_digest', { project: 'demo' })
  assert.match(text, /这是一个 demo 项目/)
  assert.match(text, /修了登录并补了测试/)
  assert.match(text, /补端到端测试/)
  assert.match(text, /test\/model/)
})

test('LLM 整理：合并重复记忆，用户锁定/手写的不动', async (t) => {
  const backend = await createEmbeddedBackend({
    memory: true,
    llm: mockLlm({
      dream: { merge: [{ ids: [1, 2], text: '登录问题优先查 session 过期', kind: 'fact' }], archive: [] }
    })
  })
  t.after(() => backend.close())
  await importQuietSession(backend)
  // 两条未锁定记忆（candidate / active 都进整理）
  const a = await backend.call('memory_write', {
    kind: 'fact',
    content: '登录先查 session 过期',
    cwd: workPath('demo')
  })
  const b = await backend.call('memory_write', {
    kind: 'fact',
    content: '登录问题优先查 session 过期时间',
    cwd: workPath('demo')
  })
  assert.match(String(a), /已写入/)
  assert.match(String(b), /已写入/)

  backend.ui.runDream()
  const state = await waitIdle(backend)
  assert.equal(state.dreamError, '')
  assert.ok(state.changes.some((c) => c.action === 'merge'))

  const active = await backend.ui.listMemories({ status: 'active', scope: 'project:1' })
  assert.ok(active.memories.some((m) => m.text === '登录问题优先查 session 过期'))
  const archived = await backend.ui.listMemories({ status: 'archived', scope: 'project:1' })
  assert.ok(archived.memories.some((m) => m.text === '登录先查 session 过期' || m.text === '登录问题优先查 session 过期时间'))
})

test('记忆页 API：新增/编辑/置顶/归档/删除', async (t) => {
  const backend = await createEmbeddedBackend({ memory: true })
  t.after(() => backend.close())

  const added = await backend.ui.saveMemory({
    text: '用户偏好中文回复',
    kind: 'preference',
    scope: 'global',
    tags: ['偏好'],
    why: '用户说的'
  })
  assert.equal(added.ok, true)
  assert.ok(added.id > 0)

  const active = await backend.ui.listMemories({ status: 'active' })
  assert.equal(active.memories.length, 1)
  assert.equal(active.memories[0].locked, true)
  assert.deepEqual(active.memories[0].tags, ['偏好'])

  const edited = await backend.ui.saveMemory({
    id: added.id,
    text: '用户偏好中文回复，代码注释也用中文',
    kind: 'preference',
    scope: 'global',
    tags: ['偏好', '中文']
  })
  assert.equal(edited.ok, true)
  const afterEdit = await backend.ui.listMemories({ status: 'active' })
  assert.match(afterEdit.memories[0].text, /代码注释也用中文/)

  assert.equal((await backend.ui.pinMemory({ id: added.id, pinned: true })).ok, true)
  assert.equal((await backend.ui.setMemoryStatus({ ids: [added.id], status: 'archived' })).ok, true)
  const archived = await backend.ui.listMemories({ status: 'archived' })
  assert.equal(archived.memories.length, 1)
  assert.equal((await backend.ui.removeMemories({ ids: [added.id] })).ok, true)
  const gone = await backend.ui.listMemories({ status: 'archived' })
  assert.equal(gone.memories.length, 0)
})

test('蒸馏设置：模型/范围/开关持久在 state 上', async (t) => {
  const backend = await createEmbeddedBackend({ memory: true, llm: mockLlm() })
  t.after(() => backend.close())
  const state = await backend.ui.setDistill({ on: true, model: 'test/model', days: 30, autoDigest: true })
  assert.equal(state.on, true)
  assert.equal(state.model, 'test/model')
  assert.equal(state.days, 30)
  assert.equal(state.autoDigest, true)
  assert.equal(state.models[0].id, 'test/model')
})

async function fakeGateway({ models = [], reply = () => ({}) } = {}) {
  const requests = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: models }))
        return
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        let body = {}
        try {
          body = JSON.parse(raw)
        } catch {
          /* ignore malformed test request */
        }
        requests.push(body)
        const out = reply(body, requests.length)
        const status = out && typeof out === 'object' && Number.isInteger(out.status) ? out.status : 200
        const payload = out && typeof out === 'object' && 'body' in out ? out.body : out
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(typeof payload === 'string' ? payload : JSON.stringify(payload))
        return
      }
      res.writeHead(404).end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve()))
  }
}

function gatewayReply(content, finishReason = 'stop') {
  return { choices: [{ message: { content }, finish_reason: finishReason }] }
}

test('整理记忆：推理模型自动低推理 + 输出预算充足；截断/坏 JSON/不合约定报错不推进成功时间（#2616）', async (t) => {
  let reply = gatewayReply('{"merge":[{"ids":[1,2', 'length')
  const gateway = await fakeGateway({
    models: [{ id: 'reasoning-model', reasoning: true, reasoning_levels: ['low', 'high'] }],
    reply: () => reply
  })
  const backend = await createEmbeddedBackend({ memory: true, gateway: gateway.base })
  t.after(async () => {
    backend.close()
    await gateway.close()
  })
  await backend.call('memory_write', { kind: 'fact', content: '登录先查 session 过期' })
  await backend.call('memory_write', { kind: 'fact', content: '登录问题优先查 session 过期' })
  await backend.ui.setDistill({ model: 'reasoning-model' })

  // 1) finish_reason=length：明确报错，不推进 dreamt
  backend.ui.runDream()
  let state = await waitIdle(backend)
  assert.match(state.dreamError, /finish_reason=length/)
  assert.equal(state.dreamt, 0)
  assert.equal(state.changes.length, 0)
  assert.equal(gateway.requests.length, 1)
  assert.equal(gateway.requests[0].model, 'reasoning-model')
  assert.equal(gateway.requests[0].reasoning_effort, 'low')
  assert.equal(gateway.requests[0].max_tokens, 4096)

  // 2) 无 JSON：明确报错，不推进
  reply = gatewayReply('看起来不像 JSON')
  backend.ui.runDream()
  state = await waitIdle(backend)
  assert.match(state.dreamError, /无法解析为整理结果 JSON/)
  assert.equal(state.dreamt, 0)
  assert.equal(state.changes.length, 0)

  // 3) 不符合约定：明确报错，不推进
  reply = gatewayReply('{"merge":"oops"}')
  backend.ui.runDream()
  state = await waitIdle(backend)
  assert.match(state.dreamError, /不符合约定/)
  assert.equal(state.dreamt, 0)

  // 4) 合法的 {} 才是无需修改：推进成功时间，不产生撤销记录
  reply = gatewayReply('{}')
  const before = Date.now()
  backend.ui.runDream()
  state = await waitIdle(backend)
  assert.equal(state.dreamError, '')
  assert.ok(state.dreamt >= before)
  assert.equal(state.changes.length, 0)
  assert.equal(gateway.requests.length, 4)
  for (const request of gateway.requests) {
    assert.equal(request.reasoning_effort, 'low')
    assert.equal(request.max_tokens, 4096)
  }
})

test('整理记忆：reasoningEffort / jsonMaxTokens 选项覆盖默认；非推理模型不传推理档位', async (t) => {
  const gateway = await fakeGateway({
    models: [
      { id: 'reasoning-model', reasoning: true, reasoning_levels: ['low', 'high'] },
      { id: 'plain-model', reasoning: false }
    ],
    reply: () => gatewayReply('{}')
  })
  const reasoning = await createEmbeddedBackend({
    memory: true,
    gateway: gateway.base,
    reasoningEffort: 'high',
    jsonMaxTokens: 2048
  })
  const plain = await createEmbeddedBackend({ memory: true, gateway: gateway.base })
  t.after(async () => {
    reasoning.close()
    plain.close()
    await gateway.close()
  })
  for (const backend of [reasoning, plain]) {
    await backend.call('memory_write', { kind: 'fact', content: '记忆 A' })
    await backend.call('memory_write', { kind: 'fact', content: '记忆 B' })
  }

  await reasoning.ui.setDistill({ model: 'reasoning-model' })
  reasoning.ui.runDream()
  let state = await waitIdle(reasoning)
  assert.equal(state.dreamError, '')
  assert.equal(gateway.requests[0].reasoning_effort, 'high')
  assert.equal(gateway.requests[0].max_tokens, 2048)

  await plain.ui.setDistill({ model: 'plain-model' })
  plain.ui.runDream()
  state = await waitIdle(plain)
  assert.equal(state.dreamError, '')
  assert.equal('reasoning_effort' in gateway.requests[1], false)
  assert.equal(gateway.requests[1].max_tokens, 4096)
})

test('LLM：剥除 <think> 思考块 + reasoning_effort 被服务商拒绝时自动降级重试一次', async (t) => {
  const gateway = await fakeGateway({
    models: [{ id: 'thinking-model', reasoning: true, reasoning_levels: ['low', 'high'] }],
    reply: (body) => {
      if ('reasoning_effort' in body) {
        return {
          status: 400,
          body: { error: { message: 'Unrecognized request argument supplied: reasoning_effort' } }
        }
      }
      return gatewayReply(
        '<think>先想一下，这两条可以合并成 pitfall</think>\n{"merge":[{"ids":[1,2],"text":"Windows 路径必须用正斜杠拼接链接","kind":"pitfall"}],"archive":[]}'
      )
    }
  })
  const backend = await createEmbeddedBackend({ memory: true, gateway: gateway.base })
  t.after(async () => {
    backend.close()
    await gateway.close()
  })
  await backend.call('memory_write', { kind: 'pitfall', content: 'Windows 路径链接别用反斜杠' })
  await backend.call('memory_write', { kind: 'fact', content: '文件链接用正斜杠' })
  await backend.ui.setDistill({ model: 'thinking-model' })

  backend.ui.runDream()
  const state = await waitIdle(backend)
  assert.equal(state.dreamError, '')
  assert.equal(gateway.requests.length, 2, '第一次带 reasoning_effort 报 400，第二次自动去掉重发')
  assert.equal(gateway.requests[0].reasoning_effort, 'low')
  assert.equal('reasoning_effort' in gateway.requests[1], false)

  const active = backend.ui.listMemories({ status: 'active' }).memories
  assert.equal(active.length, 1)
  assert.equal(active[0].kind, 'pitfall')
  assert.equal(active[0].text, 'Windows 路径必须用正斜杠拼接链接')

  // 被合并的旧行记录了 superseded_by；撤销后应清空 superseded_by 并恢复
  const archived = backend.ui.listMemories({ status: 'archived' }).memories
  assert.equal(archived.length, 2)
  assert.ok(archived.every((m) => m.supersededBy === active[0].id))

  const undone = backend.ui.undoDream()
  assert.equal(undone.ok, true)
  assert.equal(undone.restored, 2)
  assert.equal(undone.removed, 1)
  const restored = backend.ui.listMemories({ status: 'active' }).memories
  assert.equal(restored.length, 2)
  assert.ok(restored.every((m) => m.supersededBy == null))
})
