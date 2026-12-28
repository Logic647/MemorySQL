import { describe, expect, it } from 'vitest'
import {
  classifyToolAction,
  extractArtifactsFromMessages,
  normalizeArtifactPath,
  normalizeTopicKey,
  rrfFuse
} from '../src/plugins/core-schema/artifacts'
import type { RawMessage } from '../src/shared/types'

describe('core-schema artifacts / topic_key / RRF (确定性工程信号)', () => {
  it('classifyToolAction distinguishes write/edit/read/touch', () => {
    expect(classifyToolAction('write_to_file')).toBe('write')
    expect(classifyToolAction('edit_file')).toBe('edit')
    expect(classifyToolAction('replace_file_content')).toBe('edit')
    expect(classifyToolAction('read_file')).toBe('read')
    expect(classifyToolAction('run_command')).toBe('touch')
  })

  it('normalizeArtifactPath normalizes separators, decodes file:// URIs, and rejects noise', () => {
    expect(normalizeArtifactPath('h:/桌面/MemorySQL/src/main/index.ts')).toEqual({
      path: 'h:\\桌面\\MemorySQL\\src\\main\\index.ts',
      basename: 'index.ts'
    })
    expect(normalizeArtifactPath('file:///C:/demo/src/app.ts')).toEqual({
      path: 'C:\\demo\\src\\app.ts',
      basename: 'app.ts'
    })
    expect(normalizeArtifactPath('src/plugins/core-schema/mcp-tools.ts')).toEqual({
      path: 'src/plugins/core-schema/mcp-tools.ts',
      basename: 'mcp-tools.ts'
    })
    expect(normalizeArtifactPath('https://example.com/a/b.ts')).toBeNull()
    expect(normalizeArtifactPath('node_modules/vitest/index.js')).toBeNull()
    expect(normalizeArtifactPath('.git/HEAD')).toBeNull()
    expect(normalizeArtifactPath('src')).toBeNull()
  })

  it('extractArtifactsFromMessages extracts paths from tool calls and keeps highest-priority action', () => {
    const msgs: RawMessage[] = [
      {
        role: 'tool',
        toolName: 'read_file',
        content: '{"Path":"h:/桌面/MemorySQL/src/plugins/core-schema/migrations.ts"}'
      },
      {
        role: 'tool',
        toolName: 'edit_file',
        content: '{"Path":"h:/桌面/MemorySQL/src/plugins/core-schema/migrations.ts","Target":"v10"}'
      },
      {
        role: 'tool',
        toolName: 'write_file',
        content: '{"Path":"h:/桌面/MemorySQL/src/plugins/core-schema/artifacts.ts"}'
      },
      {
        role: 'tool',
        toolName: 'custom_tool',
        content: 'file_path="src/renderer/src/MemoriesView.tsx"'
      }
    ]
    const out = extractArtifactsFromMessages(msgs)
    const byBase = new Map(out.map((a) => [a.basename, a]))
    expect(byBase.get('migrations.ts')?.action).toBe('edit')
    expect(byBase.get('artifacts.ts')?.action).toBe('write')
    expect(byBase.get('MemoriesView.tsx')?.action).toBe('touch')
  })

  it('ignores non-tool user/assistant chatter without extracting phantom artifacts', () => {
    const out = extractArtifactsFromMessages([
      { role: 'user', content: '我们决定用 SQLite 存数据，参考 docs/architecture.md' },
      { role: 'assistant', content: '好的，我稍后检查 README.md。' }
    ])
    expect(out).toHaveLength(0)
  })

  it('normalizeTopicKey sanitizes and lowercases keys', () => {
    expect(normalizeTopicKey('  Build / Mac-Sign  ')).toBe('build/mac-sign')
    expect(normalizeTopicKey('db.migration_v11')).toBe('db.migration_v11')
    expect(normalizeTopicKey('   ')).toBeNull()
    expect(normalizeTopicKey(null)).toBeNull()
  })

  it('rrfFuse rewards items appearing in both lexical and semantic rankings and filters noise', () => {
    const fused = rrfFuse(
      [
        { items: ['a', 'b', 'c'], weight: 1 },
        { items: ['b', 'd', 'a'], weight: 1 }
      ],
      (x) => x
    )
    expect(fused.slice(0, 2).map((x) => x.item).sort()).toEqual(['a', 'b'])
    expect(fused[0].score).toBeGreaterThan(fused[2].score)
  })
})
