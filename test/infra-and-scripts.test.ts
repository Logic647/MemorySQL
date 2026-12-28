import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFileSync, spawn } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { keepOrtEntry } from '../scripts/gen-native-runtime'
import { httpJson } from '../tools/upstream-watch/fetch.mjs'

const REPO = process.cwd()

async function loadMjs<T>(relPath: string): Promise<T> {
  return (await import(/* @vite-ignore */ pathToFileURL(path.join(REPO, relPath)).href)) as T
}

interface AttachMod {
  pickTargetRelease(
    releases: Array<{ id: number; tag_name: string; draft: boolean; assets: unknown[] }>,
    tag: string
  ): { id: number } | null
}
interface PublishMod {
  validateReleaseAssets(names: string[]): string[]
}
interface UpstreamProbeMod {
  scrubPath(text: string, homeDir?: string): string
}
interface NasProbeMod {
  scrubNasText(text: string, homeDir?: string): string
  scrubNasProbePayload(
    data: { checkedAt: string; results: Array<Record<string, unknown>> },
    homeDir?: string
  ): { checkedAt: string; results: Array<Record<string, unknown>> }
}
interface NasPanelMod {
  isValidReportName(name: string): boolean
  loadPanelState(reportsDir?: string): { reports: string[] }
}
interface McpBridgeMod {
  post(body: string, targetEndpoint?: string): Promise<unknown>
  handleBridgeLine(
    line: string,
    postFn: (body: string, ep: string) => Promise<unknown>,
    writeOut: (s: string) => void,
    writeErr: (s: string) => void,
    targetEndpoint: string
  ): Promise<void>
}
interface UsageMod {
  aggregateUsage(
    dir: string,
    opts?: { days?: number; nowMs?: number }
  ): {
    total: number
    skippedOld: number
    ipPlatform: Map<string, string>
  }
}
interface MergeProbesMod {
  computeSourcesAgreement(
    serverHash: string | null,
    probeSources: Record<string, { checkedAt?: string; ledgerHash?: string | null; results?: unknown[] }>,
    fallbackProbeHash?: string | null
  ): { state: 'match' | 'mismatch' | 'unknown'; server: string | null; probe: string | null }
}
interface SummarizeMod {
  buildBrief(
    results: Array<Record<string, unknown>>,
    probe: { checkedAt: string; results: Array<Record<string, unknown>> } | null
  ): {
    blackbox: { stale: number; drift: number; ok: number }
    attention: Array<{ id: string; reasons: string[] }>
  }
}

function sendRawHttp(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
      sock.write(rawRequest)
    })
    const chunks: Buffer[] = []
    sock.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
    sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')))
    sock.on('error', reject)
    sock.setTimeout(5000, () => sock.destroy(new Error('raw http timeout')))
  })
}

describe('PowerShell 脚本语法与探针 ACL 自检 (P1-04)', () => {
  it.skipIf(process.platform !== 'win32')('scripts/*.ps1 全部通过 PowerShell Parser::ParseFile 零语法错误', () => {
    const scriptsDir = path.join(REPO, 'scripts')
    const psFiles = fs.readdirSync(scriptsDir).filter((f) => f.endsWith('.ps1'))
    expect(psFiles.length).toBeGreaterThanOrEqual(2)

    const psCmd = `
      $ErrorActionPreference = 'Stop'
      $files = Get-ChildItem -LiteralPath $env:PS_SCRIPTS_DIR -Filter '*.ps1'
      $bad = @()
      foreach ($file in $files) {
        $tokens = $null
        $errors = $null
        [void][System.Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$tokens, [ref]$errors)
        if ($errors.Count -gt 0) {
          foreach ($e in $errors) { $bad += "$($file.Name):$($e.Extent.StartLineNumber): $($e.Message)" }
        }
      }
      if ($bad.Count -gt 0) {
        [Console]::Error.WriteLine(($bad -join "\`n"))
        exit 1
      }
      Write-Output "OK:$($files.Count)"
    `
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psCmd],
      { encoding: 'utf-8', timeout: 20_000, env: { ...process.env, PS_SCRIPTS_DIR: scriptsDir } }
    )
    expect(out.trim()).toBe(`OK:${psFiles.length}`)
  })

  it('run-upstream-probe.ps1 不含 0x0C 控制字符且正确转义 BUILTIN\\\\Users', () => {
    const raw = fs.readFileSync(path.join(REPO, 'scripts', 'run-upstream-probe.ps1'), 'utf-8')
    expect(raw).not.toContain('\x0c')
    expect(raw).toContain("Authenticated Users|BUILTIN\\\\Users|Everyone")
    expect(raw).toContain('scripts\\fix-probe-env-acl.ps1')
  })
})

describe('CI、打包白名单与仓库卫生配置 (P1-01..03, P3-11)', () => {
  it('ci.yml: package 开启 fail-fast: false、仅 tag 触发 publish、attach 步显式 shell: bash', () => {
    const ci = fs.readFileSync(path.join(REPO, '.github', 'workflows', 'ci.yml'), 'utf-8')
    expect(ci).toContain('fail-fast: false')
    const publishFlags =
      ci.match(/--publish \$\{\{ startsWith\(github\.ref, 'refs\/tags\/v'\) && 'always' \|\| 'never' \}\}/g) ?? []
    expect(publishFlags).toHaveLength(3)
    const attachIdx = ci.indexOf('Attach native runtime zips to release')
    expect(attachIdx).toBeGreaterThan(-1)
    expect(ci.slice(attachIdx, attachIdx + 500)).toContain('shell: bash')
  })

  it('electron-builder.yml: 三平台均显式白名单 out/{main,preload,renderer}/**,不含裸 out/**', () => {
    const yml = fs.readFileSync(path.join(REPO, 'electron-builder.yml'), 'utf-8')
    const codeLines = yml
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
    expect(codeLines).not.toContain('- out/**')
    expect(codeLines.filter((l) => l === '- out/main/**')).toHaveLength(3)
    expect(codeLines.filter((l) => l === '- out/preload/**')).toHaveLength(3)
    expect(codeLines.filter((l) => l === '- out/renderer/**')).toHaveLength(3)
  })

  it('keepOrtEntry: darwin 指定目标 arch 时只保留对应架构二进制', () => {
    expect(keepOrtEntry('bin/napi-v3/darwin/arm64/libonnxruntime.dylib', 'darwin', 'arm64')).toBe(true)
    expect(keepOrtEntry('bin/napi-v3/darwin/x64/libonnxruntime.dylib', 'darwin', 'arm64')).toBe(false)
    expect(keepOrtEntry('bin/napi-v3/darwin/x64/libonnxruntime.dylib', 'darwin', 'x64')).toBe(true)
    expect(keepOrtEntry('bin/napi-v3/darwin/arm64/libonnxruntime.dylib', 'darwin', 'x64')).toBe(false)
  })

  it('take-screenshots.mjs 传入独立 --user-data-dir 隔离单实例锁', () => {
    const src = fs.readFileSync(path.join(REPO, 'scripts', 'take-screenshots.mjs'), 'utf-8')
    expect(src).toContain('--user-data-dir=')
  })

  it('.gitignore 覆盖 .rdap-*.json 与 *.db{,-wal,-shm}', () => {
    const gi = fs.readFileSync(path.join(REPO, '.gitignore'), 'utf-8')
    for (const pat of ['.rdap-*.json', '*.db', '*.db-wal', '*.db-shm']) {
      expect(gi).toContain(pat)
    }
  })
})

describe('Release 脚本资产校验与草稿选择 (P1-02)', () => {
  it('pickTargetRelease: 优先选同 tag 资产最多的 draft,无 draft 才回落正式版', async () => {
    const { pickTargetRelease } = await loadMjs<AttachMod>('scripts/attach-runtime-assets.mjs')
    const releases = [
      { id: 1, tag_name: 'v0.8.0', draft: false, assets: [1, 2, 3, 4] },
      { id: 2, tag_name: 'v0.8.0', draft: true, assets: [1] },
      { id: 3, tag_name: 'v0.8.0', draft: true, assets: [1, 2, 3] }
    ]
    expect(pickTargetRelease(releases, 'v0.8.0')?.id).toBe(3)
    expect(pickTargetRelease([{ id: 9, tag_name: 'v0.8.0', draft: false, assets: [] }], 'v0.8.0')?.id).toBe(9)
    expect(pickTargetRelease(releases, 'v9.9.9')).toBeNull()
  })

  it('validateReleaseAssets: Windows 单平台带 native-runtime-win32-x64.zip 不误触发 mac 检查', async () => {
    const { validateReleaseAssets } = await loadMjs<PublishMod>('scripts/publish-release.mjs')
    expect(
      validateReleaseAssets([
        'MemorySQL-Setup-0.8.0.exe',
        'MemorySQL-Setup-0.8.0.exe.blockmap',
        'latest.yml',
        'native-runtime-win32-x64.zip'
      ])
    ).toEqual([])
  })

  it('validateReleaseAssets: 漏挂任一平台 native-runtime 或拿组件包冒充 mac zip 均拦截', async () => {
    const { validateReleaseAssets } = await loadMjs<PublishMod>('scripts/publish-release.mjs')
    const missWinRuntime = validateReleaseAssets([
      'MemorySQL-Setup-0.8.0.exe',
      'MemorySQL-Setup-0.8.0.exe.blockmap',
      'latest.yml'
    ])
    expect(missWinRuntime).toContain('native-runtime-win32-x64.zip(Windows 语义组件)')

    // native-runtime-darwin-arm64.zip 绝不能顶替 MemorySQL-0.8.0-arm64.zip
    const fakeMacZip = validateReleaseAssets([
      'MemorySQL-Setup-0.8.0.exe',
      'MemorySQL-Setup-0.8.0.exe.blockmap',
      'latest.yml',
      'native-runtime-win32-x64.zip',
      'MemorySQL-0.8.0-arm64.dmg',
      'MemorySQL-0.8.0-x64.dmg',
      'MemorySQL-0.8.0-x64.zip',
      'latest-mac.yml',
      'native-runtime-darwin-arm64.zip',
      'native-runtime-darwin-x64.zip'
    ])
    expect(fakeMacZip).toContain('macOS arm64 zip(updater 载荷)')

    const fullRelease = [
      'MemorySQL-Setup-0.8.0.exe',
      'MemorySQL-Setup-0.8.0.exe.blockmap',
      'latest.yml',
      'native-runtime-win32-x64.zip',
      'MemorySQL-0.8.0.AppImage',
      'MemorySQL-0.8.0.deb',
      'latest-linux.yml',
      'native-runtime-linux-x64.zip',
      'MemorySQL-0.8.0-arm64.dmg',
      'MemorySQL-0.8.0-arm64.zip',
      'MemorySQL-0.8.0-x64.dmg',
      'MemorySQL-0.8.0-x64.zip',
      'latest-mac.yml',
      'native-runtime-darwin-arm64.zip',
      'native-runtime-darwin-x64.zip'
    ]
    expect(validateReleaseAssets(fullRelease)).toEqual([])
  })
})

describe('官网服务加固 + 90 天统计留存 (P1-18, P2-24..25)', () => {
  it('usage.mjs 跳过 >90 天月度文件与跨界月度内的超期记录', async () => {
    const { aggregateUsage } = await loadMjs<UsageMod>('tools/website/usage.mjs')
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'msql-usage-90d-'))
    try {
      const nowMs = Date.parse('2026-12-20T12:00:00Z')
      // 2026-08 整月结束于 2026-09-01(>110 天前) → 整文件跳过
      fs.writeFileSync(
        path.join(tmp, 'updates-2026-08.jsonl'),
        JSON.stringify({ t: '2026-08-25T00:00:00Z', ip: 'old_aug', p: 'win' }) + '\n'
      )
      // 2026-09 跨 90 天边界(cutoff = 2026-09-21T12:00:00Z)
      fs.writeFileSync(
        path.join(tmp, 'updates-2026-09.jsonl'),
        [
          JSON.stringify({ t: '2026-09-15T00:00:00Z', ip: 'old_sep', p: 'mac' }),
          JSON.stringify({ t: '2026-09-25T00:00:00Z', ip: 'kept_sep', p: 'linux' })
        ].join('\n') + '\n'
      )
      fs.writeFileSync(
        path.join(tmp, 'updates-2026-12.jsonl'),
        JSON.stringify({ t: '2026-12-19T00:00:00Z', ip: 'kept_dec', p: 'win' }) + '\n'
      )

      const res = aggregateUsage(tmp, { days: 30, nowMs })
      expect(res.total).toBe(2)
      expect(res.skippedOld).toBe(1)
      expect([...res.ipPlatform.keys()].sort()).toEqual(['kept_dec', 'kept_sep'])
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('website/server.mjs: 畸形 URL 400、405、尾部斜杠缓存、共享 GH 缓存+Token、502 回退缓存、启动清理 >90d 日志', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'msql-web-srv-'))
    const dlDir = path.join(tmp, 'dl-cache')
    const statsDir = path.join(tmp, 'stats')
    fs.mkdirSync(dlDir, { recursive: true })
    fs.mkdirSync(statsDir, { recursive: true })
    fs.writeFileSync(path.join(dlDir, 'MemorySQL-Setup-0.8.0.exe'), 'MZ-FAKE-INSTALLER-PAYLOAD')

    // 预置超期日志(>95 天整月文件 + 跨边界文件含 >90 天行与近期行)
    const now = Date.now()
    const veryOldDate = new Date(now - 130 * 86_400_000)
    const veryOldMonth = veryOldDate.toISOString().slice(0, 7)
    fs.writeFileSync(
      path.join(statsDir, `updates-${veryOldMonth}.jsonl`),
      JSON.stringify({ t: veryOldDate.toISOString(), ip: 'expired1', p: 'win' }) + '\n'
    )
    const boundaryOld = new Date(now - 91 * 86_400_000)
    const boundaryMonth = boundaryOld.toISOString().slice(0, 7)
    const recentInSameOrCur = new Date(now - 5 * 86_400_000)
    fs.writeFileSync(
      path.join(statsDir, `updates-${boundaryMonth}.jsonl`),
      JSON.stringify({ t: boundaryOld.toISOString(), ip: 'expired2', p: 'win' }) + '\n'
    )
    const recentMonth = recentInSameOrCur.toISOString().slice(0, 7)
    fs.appendFileSync(
      path.join(statsDir, `updates-${recentMonth}.jsonl`),
      JSON.stringify({ t: recentInSameOrCur.toISOString(), ip: 'active1', p: 'win' }) + '\n'
    )

    let latestHits = 0
    let failUpstream = false
    const seenAuth: string[] = []
    let mockPort = 0

    const mockGh = http.createServer((req, res) => {
      seenAuth.push(String(req.headers.authorization ?? ''))
      if (failUpstream) {
        res.writeHead(500).end('upstream down')
        return
      }
      if (req.url === '/latest') {
        latestHits++
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            tag_name: 'v0.8.0',
            published_at: '2026-12-20T00:00:00Z',
            html_url: 'https://github.com/Logic647/MemorySQL/releases/tag/v0.8.0',
            assets: [
              {
                name: 'MemorySQL-Setup-0.8.0.exe',
                size: 25,
                browser_download_url: 'https://github.com/Logic647/MemorySQL/releases/download/v0.8.0/MemorySQL-Setup-0.8.0.exe',
                url: `http://127.0.0.1:${mockPort}/asset/exe`
              },
              {
                name: 'latest.yml',
                size: 64,
                browser_download_url: 'https://github.com/Logic647/MemorySQL/releases/download/v0.8.0/latest.yml',
                url: `http://127.0.0.1:${mockPort}/asset/yml`
              }
            ]
          })
        )
        return
      }
      if (req.url === '/asset/yml') {
        res.writeHead(200, { 'Content-Type': 'text/yaml' })
        res.end('version: 0.8.0\npath: MemorySQL-Setup-0.8.0.exe\n')
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>((r) => mockGh.listen(0, '127.0.0.1', r))
    mockPort = (mockGh.address() as { port: number }).port

    const SERVER = path.join(REPO, 'tools', 'website', 'server.mjs')
    const child = spawn(process.execPath, [SERVER], {
      env: {
        ...process.env,
        PORT: '0',
        HOST: '127.0.0.1',
        // 故意带尾部斜杠,验证 path.resolve 归一后 serveLocalCopy 依然命中
        DL_CACHE_DIR: `${dlDir}${path.sep}`,
        STATS_DIR: statsDir,
        GH_LATEST_URL: `http://127.0.0.1:${mockPort}/latest`,
        GITHUB_TOKEN: 'ghp_test_token_123',
        UPDATES_CACHE_MS: '80'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const out: string[] = []
    child.stdout.on('data', (d) => out.push(String(d)))
    child.stderr.on('data', (d) => out.push(String(d)))

    try {
      let port = 0
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline) {
        const m = out.join('').match(/127\.0\.0\.1:(\d+)/)
        if (m) {
          port = Number(m[1])
          break
        }
        await new Promise((r) => setTimeout(r, 100))
      }
      expect(port, `官网服务未启动: ${out.join('')}`).toBeGreaterThan(0)
      const base = `http://127.0.0.1:${port}`

      // 1) 启动即完成 90 天日志裁剪
      expect(fs.existsSync(path.join(statsDir, `updates-${veryOldMonth}.jsonl`))).toBe(false)
      const recentContent = fs.readFileSync(path.join(statsDir, `updates-${recentMonth}.jsonl`), 'utf-8')
      expect(recentContent).toContain('active1')
      expect(recentContent).not.toContain('expired2')

      // 2) 畸形 Host 头触发 new URL 异常 → 400 Bad Request,进程存活
      const badRaw = await sendRawHttp(port, 'GET / HTTP/1.1\r\nHost: [::bad-host\r\nConnection: close\r\n\r\n')
      expect(badRaw.split('\r\n')[0]).toContain('400')

      // 3) /api/download 与 /dl 拒绝 POST → 405
      const postDlApi = await fetch(`${base}/api/download`, { method: 'POST' })
      expect(postDlApi.status).toBe(405)
      expect(postDlApi.headers.get('allow')).toContain('GET')
      const postDl = await fetch(`${base}/dl?file=MemorySQL-Setup-0.8.0.exe`, { method: 'POST' })
      expect(postDl.status).toBe(405)

      // 4) 尾部斜杠 DL_CACHE_DIR 命中本地缓存 + Range 206
      const localRes = await fetch(`${base}/dl?file=MemorySQL-Setup-0.8.0.exe`, {
        headers: { Range: 'bytes=0-6' }
      })
      expect(localRes.status).toBe(206)
      expect(await localRes.text()).toBe('MZ-FAKE')

      // 5) /api/download 与 /updates/latest.yml 共享单次 GH_LATEST 请求,且附带 GITHUB_TOKEN
      const rDownload = await fetch(`${base}/api/download`)
      expect(rDownload.status).toBe(200)
      const rYml = await fetch(`${base}/updates/latest.yml`)
      expect(rYml.status).toBe(200)
      const ymlText = await rYml.text()
      expect(ymlText).toContain('https://github.com/Logic647/MemorySQL/releases/download/v0.8.0/MemorySQL-Setup-0.8.0.exe')
      expect(latestHits).toBe(1)
      expect(seenAuth.every((h) => h === 'Bearer ghp_test_token_123')).toBe(true)

      // 6) 缓存过期后上游挂掉 → 回退返回已缓存的清单文本,不返 502
      await new Promise((r) => setTimeout(r, 120))
      failUpstream = true
      const rFallback = await fetch(`${base}/updates/latest.yml`)
      expect(rFallback.status).toBe(200)
      expect(await rFallback.text()).toBe(ymlText)
    } finally {
      child.kill()
      await new Promise<void>((r) => mockGh.close(() => r()))
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('上游监控看板加固:多源指纹、Token 隔离、stale 进 attention、400/413 (P1-18, P2-26..27)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    delete process.env.GITHUB_TOKEN
  })

  it('computeSourcesAgreement: 任一非空源指纹不匹配即报 mismatch(不被更新的另一源掩盖)', async () => {
    const { computeSourcesAgreement } = await loadMjs<MergeProbesMod>('tools/upstream-watch/merge-probes.mjs')
    const mismatch = computeSourcesAgreement('aaaa1111', {
      nas: { checkedAt: '2026-12-20T01:00:00Z', ledgerHash: 'bbbb2222', results: [{ id: 'qoder', verdict: 'ok' }] },
      dev: { checkedAt: '2026-12-20T02:00:00Z', ledgerHash: 'aaaa1111', results: [{ id: 'zcode', verdict: 'ok' }] }
    })
    expect(mismatch).toEqual({ state: 'mismatch', server: 'aaaa1111', probe: 'bbbb2222' })

    // 空 results 的源不参与判定
    const ignoreEmpty = computeSourcesAgreement('aaaa1111', {
      nas: { checkedAt: '2026-12-20T03:00:00Z', ledgerHash: 'dead0000', results: [] },
      dev: { checkedAt: '2026-12-20T02:00:00Z', ledgerHash: 'aaaa1111', results: [{ id: 'zcode', verdict: 'ok' }] }
    })
    expect(ignoreEmpty).toEqual({ state: 'match', server: 'aaaa1111', probe: 'aaaa1111' })
  })

  it('fetch.mjs: GITHUB_TOKEN 只发给 api.github.com,绝不泄露给 registry.npmjs.org', async () => {
    process.env.GITHUB_TOKEN = 'github_pat_secret_do_not_leak'
    const calls: Array<{ url: string; auth?: string }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
        calls.push({ url, auth: init?.headers?.Authorization })
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({ version: '1.0.0' }),
          text: async () => '{"version":"1.0.0"}'
        }
      })
    )

    await httpJson('https://api.github.com/repos/foo/bar/releases?per_page=5')
    await httpJson('https://registry.npmjs.org/cline/latest', { headers: { Accept: 'application/json' } })

    expect(calls[0].auth).toBe('Bearer github_pat_secret_do_not_leak')
    expect(calls[1].auth).toBeUndefined()
  })

  it('summarize.mjs & web/index.html: stale 计入 blackbox.stale 且进入 attention,前端脚本可编译', async () => {
    const { buildBrief } = await loadMjs<SummarizeMod>('tools/upstream-watch/summarize.mjs')
    const b = buildBrief(
      [{ agentId: 'qoder', risk: 'unknown', blackboxOnly: true }],
      {
        checkedAt: '2026-12-20T00:00:00Z',
        results: [{ id: 'qoder', verdict: 'stale', detail: '数据早于当前版本,可能登录过期' }]
      }
    )
    expect(b.blackbox.stale).toBe(1)
    expect(b.attention).toHaveLength(1)
    expect(b.attention[0]).toMatchObject({ id: 'qoder', reasons: ['黑盒数据过期'] })

    const html = fs.readFileSync(path.join(REPO, 'tools', 'upstream-watch', 'web', 'index.html'), 'utf-8')
    const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1] ?? ''
    const tmp = path.join(os.tmpdir(), `msql-watch-web-${process.pid}.js`)
    fs.writeFileSync(tmp, script, 'utf-8')
    try {
      expect(() => execFileSync(process.execPath, ['--check', tmp])).not.toThrow()
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  })

  it('upstream-watch/server.mjs: 畸形 URL 返 400,超 512KB 请求体返 413', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'msql-watch-guard-'))
    const SERVER = path.join(REPO, 'tools', 'upstream-watch', 'server.mjs')
    const token = 'tok-guard-test'
    const child = spawn(process.execPath, [SERVER], {
      env: {
        ...process.env,
        PORT: '0',
        AUTH_TOKEN: token,
        STATE_PATH: path.join(tmp, 'state.json'),
        LEDGER_PATH: path.join(REPO, 'upstream', 'ledger.json'),
        LLM_API_KEY: '',
        REFRESH_HOURS: '9999'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const out: string[] = []
    child.stdout.on('data', (d) => out.push(String(d)))

    try {
      let port = 0
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline) {
        const m = out.join('').match(/127\.0\.0\.1:(\d+)/)
        if (m) {
          port = Number(m[1])
          break
        }
        await new Promise((r) => setTimeout(r, 100))
      }
      expect(port).toBeGreaterThan(0)

      // 畸形请求目标 http://[::1 在 auth 之前返 400,进程不崩
      const raw400 = await sendRawHttp(port, 'GET http://[::1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n')
      expect(raw400.split('\r\n')[0]).toContain('400')

      // >512KB body → 413
      const huge = JSON.stringify({ results: [], pad: 'x'.repeat(540 * 1024) })
      const r413 = await fetch(`http://127.0.0.1:${port}/api/probe`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: huge
      })
      expect(r413.status).toBe(413)
    } finally {
      child.kill()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('探针路径脱敏、NAS 面板安全与 MCP stdio 桥 (P2-27..28)', () => {
  it('upstream-probe scrubPath: 兼容正反斜杠/大小写 homedir 与含空格盘符路径;历史报告零残留盘符路径', async () => {
    const { scrubPath } = await loadMjs<UpstreamProbeMod>('scripts/upstream-probe.mjs')
    expect(scrubPath('c:/users/alice/.claude/projects', 'C:\\Users\\Alice')).toBe('~/.claude/projects')
    expect(scrubPath('C:\\Users\\Alice\\.zcode\\db.sqlite', 'C:\\Users\\Alice')).toBe('~\\.zcode\\db.sqlite')
    expect(scrubPath('G:\\Hermes Agent CN Desktop\\data\\hermes-home\\state.db', 'C:\\Users\\Alice')).toBe('<path>')
    expect(
      scrubPath('打开 G:\\Hermes Agent CN Desktop\\data\\hermes-home\\state.db 失败', 'C:\\Users\\Alice')
    ).toBe('打开 <path> 失败')

    const reportDir = path.join(REPO, 'docs', 'upstream-reports')
    for (const f of fs.readdirSync(reportDir).filter((x) => x.endsWith('.md'))) {
      const content = fs.readFileSync(path.join(reportDir, f), 'utf-8')
      expect(content, `${f} 不应残留本机盘符路径`).not.toMatch(/[A-Za-z]:[\\/]/)
    }
  })

  it('nas-probe scrubNasProbePayload: 剥离 source 并清洗 home 路径与会话 UUID 文件名', async () => {
    const { scrubNasText, scrubNasProbePayload } = await loadMjs<NasProbeMod>('scripts/nas-probe.mjs')
    expect(
      scrubNasText(
        '/home/alice/.qoder/projects 解析 rollout-2026-09-18T11-02-03-01a0b276-c70b-7ba0-b4d5-a41a1ddf7378.jsonl 与 600cb709-8a16-453e-bc75-7f5aa1863cb3.jsonl',
        '/home/alice'
      )
    ).toBe('~/.qoder/projects 解析 <session>.jsonl 与 <uuid>.jsonl')

    const payload = scrubNasProbePayload(
      {
        checkedAt: '2026-12-20T00:00:00Z',
        results: [
          {
            id: 'qoder',
            verdict: 'ok',
            source: '/home/alice/.qoder/projects',
            detail: '解析 600cb709-8a16-453e-bc75-7f5aa1863cb3.jsonl → 1 条 (/home/alice/.qoder)',
            version: '1.2.0',
            dataAt: '2026-12-20T00:00:00Z'
          }
        ]
      },
      '/home/alice'
    )
    expect(payload.results[0]).not.toHaveProperty('source')
    expect(payload.results[0].detail).toBe('解析 <uuid>.jsonl → 1 条 (~/.qoder)')
  })

  it('nas-panel: loadPanelState 只保留合法报告基名,拒绝注入型 .md 文件名', async () => {
    const { isValidReportName, loadPanelState } = await loadMjs<NasPanelMod>('scripts/nas-panel.mjs')
    expect(isValidReportName('2026-12-20.md')).toBe(true)
    expect(isValidReportName('discover-2026-12-20-10-00.md')).toBe(true)
    expect(isValidReportName("evil');alert(1)//.md")).toBe(false)
    expect(isValidReportName('discover-..md')).toBe(false)

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'msql-panel-rep-'))
    try {
      fs.writeFileSync(path.join(tmp, '2026-12-20.md'), '# ok')
      fs.writeFileSync(path.join(tmp, "xss');alert(1);.md"), '# bad')
      const st = loadPanelState(tmp)
      expect(st.reports).toEqual(['2026-12-20.md'])
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('mcp-bridge: 通知消息(无 id)失败绝不写 stdout;post 拒绝非 2xx 与非 JSON-RPC 响应', async () => {
    const { handleBridgeLine, post: bridgePost } = await loadMjs<McpBridgeMod>('scripts/mcp-bridge.mjs')
    const out: string[] = []
    const err: string[] = []
    const failPost = async () => {
      throw new Error('ECONNREFUSED')
    }

    // 1) JSON-RPC notification(无 id)→ stdout 必须为空,只写 stderr
    await handleBridgeLine(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      failPost,
      (s: string) => out.push(s),
      (s: string) => err.push(s),
      'http://127.0.0.1:8642/mcp'
    )
    expect(out).toEqual([])
    expect(err.join('')).toContain('notification failed')

    // 2) JSON-RPC request(带 id)→ stdout 正常回传带同 id 的错误帧
    await handleBridgeLine(
      JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }),
      failPost,
      (s: string) => out.push(s),
      (s: string) => err.push(s),
      'http://127.0.0.1:8642/mcp'
    )
    expect(out).toHaveLength(1)
    expect(JSON.parse(out[0])).toMatchObject({ jsonrpc: '2.0', id: 7, error: { code: -32000 } })

    // 3) post() 对 500、200 非 JSON-RPC 均 reject;对 202 空体返 null;对合法 JSON-RPC 2.0 返对象
    let mode: '500' | 'nonrpc' | '202' | 'ok' = '500'
    const srv = http.createServer((_req, res) => {
      if (mode === '500') return res.writeHead(500).end('{"error":"boom"}')
      if (mode === 'nonrpc') return res.writeHead(200).end('{"ok":true}')
      if (mode === '202') return res.writeHead(202).end()
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}')
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    const p = (srv.address() as { port: number }).port
    const ep = `http://127.0.0.1:${p}/mcp`
    try {
      await expect(bridgePost('{}', ep)).rejects.toThrow(/HTTP 500/)
      mode = 'nonrpc'
      await expect(bridgePost('{}', ep)).rejects.toThrow(/non-JSON-RPC/)
      mode = '202'
      expect(await bridgePost('{}', ep)).toBeNull()
      mode = 'ok'
      expect(await bridgePost('{}', ep)).toEqual({ jsonrpc: '2.0', id: 1, result: { tools: [] } })
    } finally {
      await new Promise<void>((r) => srv.close(() => r()))
    }
  })
})
