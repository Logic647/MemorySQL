import { describe, expect, it } from 'vitest'
import { redactWithCount } from '../src/main/core/redact'

describe('redact (出口脱敏)', () => {
  it('redacts provider API keys', () => {
    const r = redactWithCount('key is sk-abc123def456ghi789jk end')
    expect(r.text).toContain('[REDACTED:api-key]')
    expect(r.text).not.toContain('sk-abc123')
    expect(r.hits).toBe(1)
  })

  it('redacts keyword=value credentials', () => {
    // 占位值(不是任何真实凭据):这里只验证脱敏规则命中
    const secret = 'placeholder-not-a-secret'
    const r = redactWithCount(`s.connect('1.2.3.4', password='${secret}')`)
    expect(r.text).toContain("[REDACTED:credential]")
    expect(r.text).not.toContain(secret)
  })

  it('redacts user:pass@host URLs entirely', () => {
    const r = redactWithCount('ssh://root:s3cret@10.0.0.1/x')
    expect(r.text).toContain('[REDACTED-credentials]@')
    expect(r.text).not.toContain('s3cret')
  })

  it('redacts PEM private key blocks', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nabc\n-----END RSA PRIVATE KEY-----'
    const r = redactWithCount(`before ${pem} after`)
    expect(r.text).toContain('[REDACTED:private-key]')
    expect(r.text).not.toContain('MIIEowIBAAKCAQEA')
  })

  it('redacts JWTs and AWS keys', () => {
    const r = redactWithCount(
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c and AKIAIOSFODNN7EXAMPLE'
    )
    expect(r.text).toContain('[REDACTED:jwt]')
    expect(r.text).toContain('[REDACTED:aws-key]')
  })

  it('does not touch normal prose or token counts', () => {
    const text = 'the token count is 4096 and password policy requires 12 chars minimum'
    const r = redactWithCount(text)
    expect(r.text).toBe(text)
    expect(r.hits).toBe(0)
  })
})

describe('redact:引号值 / JSON / 新增规则', () => {
  it('带空格的引号口令整段遮蔽', () => {
    const r = redactWithCount('password: "correct horse battery staple" done')
    expect(r.text).toContain('[REDACTED:credential]')
    expect(r.text).not.toContain('horse')
    expect(r.text).toContain('done')
  })

  it('JSON 形态的凭据(键与冒号之间隔着引号)也能遮蔽且仍是合法 JSON', () => {
    const input = '{"token":"abc-123","user":"x"}'
    const r = redactWithCount(input)
    expect(r.text).not.toContain('abc-123')
    expect(() => JSON.parse(r.text)).not.toThrow()
  })

  it('Authorization: Bearer 头遮蔽真正的口令', () => {
    const r = redactWithCount('Authorization: Bearer opaque-token-value-123456')
    expect(r.text).not.toContain('opaque-token-value-123456')
    expect(r.text).toMatch(/REDACTED/)
  })

  it('GitHub 细粒度 PAT 与 Google API key', () => {
    const gh = 'github_pat_' + 'a'.repeat(40)
    const google = 'AIza' + 'B'.repeat(35)
    const r = redactWithCount(`x ${gh} y ${google} z`)
    expect(r.text).not.toContain(gh)
    expect(r.text).not.toContain(google)
  })

  it('邮箱地址(PRIVACY 承诺)', () => {
    const r = redactWithCount('联系 zhang.san@example.com 处理')
    expect(r.text).toContain('[REDACTED:email]')
    expect(r.text).not.toContain('zhang.san@example.com')
  })

  it('支持下划线环境变量名与 camelCase 凭据名,且不误伤普通单词与快捷键字段', () => {
    const secrets = [
      'OPENAI_API_KEY=sk_custom_val_123',
      'ZHIPU_API_KEY="zhipu-secret-value"',
      'DB_PASSWORD=super_db_pw',
      'JWT_SECRET=my_jwt_signing_key',
      'GITHUB_TOKEN=custom_tok_val',
      'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      '{"clientSecret":"cs-123","dbPassword":"dp-456","accessToken":"at-789","apiKey":"ak-111","privateKey":"pk-222"}'
    ].join('\n')
    const r = redactWithCount(secrets)
    for (const raw of [
      'sk_custom_val_123',
      'zhipu-secret-value',
      'super_db_pw',
      'my_jwt_signing_key',
      'custom_tok_val',
      'wJalrXUtnFEMI',
      'cs-123',
      'dp-456',
      'at-789',
      'ak-111',
      'pk-222'
    ]) {
      expect(r.text).not.toContain(raw)
    }

    // 普通英文词与非密钥字段(bypass / compass / betoken / hotkey / primaryKey)不误伤
    const benign = 'bypass=true compass="north" betoken="omen" hotkey="Alt+Shift+M" primaryKey="id"'
    const clean = redactWithCount(benign)
    expect(clean.text).toBe(benign)
    expect(clean.hits).toBe(0)

    // 短词 pwd / pass 在严格单词边界下仍生效
    const short = redactWithCount('pwd=my_pwd pass=my_pass')
    expect(short.text).not.toContain('my_pwd')
    expect(short.text).not.toContain('my_pass')
    expect(short.hits).toBe(2)
  })

  it('覆盖新增平台 token 前缀(ghs_/ghu_/ghr_/glpat-/hf_/npm_)', () => {
    const tokens = [
      'ghs_' + 'A'.repeat(24),
      'ghu_' + 'B'.repeat(24),
      'ghr_' + 'C'.repeat(24),
      'glpat-' + 'D_e-1'.repeat(5),
      'hf_' + 'F'.repeat(24),
      'npm_' + 'G'.repeat(24)
    ]
    const r = redactWithCount(tokens.join(' '))
    for (const t of tokens) {
      expect(r.text).not.toContain(t)
    }
    expect(r.hits).toBe(tokens.length)
  })

  it('任意 URI scheme 的 user:pass@host 与空用户名 :token@host 均脱敏并保留协议头', () => {
    const urls = [
      'postgres://pguser:pgpass@db.local:5432/app',
      'postgresql://u:p@127.0.0.1/db',
      'mysql://root:my_pw@localhost:3306/test',
      'mongodb+srv://admin:m0ng0pw@cluster0.example.net/db',
      'redis://:redis_secret@127.0.0.1:6379/0',
      'rediss://default:tls_pw@cache.internal:6380',
      'amqp://guest:guest_pw@mq.local:5672/',
      'https://:pat_tok_xyz@github.com/org/repo.git'
    ]
    const r = redactWithCount(urls.join('\n'))
    expect(r.text).toContain('postgres://[REDACTED-credentials]@db.local:5432/app')
    expect(r.text).toContain('mongodb+srv://[REDACTED-credentials]@cluster0.example.net/db')
    expect(r.text).toContain('redis://[REDACTED-credentials]@127.0.0.1:6379/0')
    expect(r.text).toContain('https://[REDACTED-credentials]@github.com/org/repo.git')
    expect(r.text).not.toContain('$1')
    for (const secret of ['pgpass', 'my_pw', 'm0ng0pw', 'redis_secret', 'tls_pw', 'guest_pw', 'pat_tok_xyz']) {
      expect(r.text).not.toContain(secret)
    }
  })

  it('处理转义引号、排除未加引号的 {/[ 开头、保留裸 null/true/false/undefined 使 JSON 保持合法', () => {
    const json = JSON.stringify({
      password: 'has "escaped" quotes',
      token: null,
      secret: false,
      apiKey: true,
      nestedSecretObj: { password: 'inner-secret' },
      tokenList: ['a', 'b']
    })
    const r = redactWithCount(json)
    expect(r.text).not.toContain('escaped')
    expect(r.text).not.toContain('inner-secret')
    const parsed = JSON.parse(r.text) as Record<string, unknown>
    expect(parsed.token).toBeNull()
    expect(parsed.secret).toBe(false)
    expect(parsed.apiKey).toBe(true)
    expect(parsed.tokenList).toEqual(['a', 'b'])

    const jsText = "const cfg = { secret: 'it\\'s_a_secret', token: undefined }"
    const rJs = redactWithCount(jsText)
    expect(rJs.text).not.toContain('s_a_secret')
    expect(rJs.text).toContain('token: undefined')
  })
})

describe('privacy-export 导出统计与默认文件名脱敏', () => {
  it('计入标题/摘要中的脱敏命中数,并对保存对话框默认文件名先脱敏', async () => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const { vi } = await import('vitest')

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msql-privacy-export-'))
    const outPath = path.join(tmpDir, 'exported.md')
    let capturedDefaultPath = ''

    vi.resetModules()
    vi.doMock('electron', () => ({
      app: { getPath: () => tmpDir },
      dialog: {
        showSaveDialog: async (opts: { defaultPath?: string }) => {
          capturedDefaultPath = opts.defaultPath ?? ''
          return { canceled: false, filePath: outPath }
        }
      }
    }))

    try {
      const plugin = (await import('../src/plugins/privacy-export/index')).default
      let exportHandler: ((payload: unknown) => Promise<unknown>) | null = null
      plugin.init({
        services: { provide: () => {} },
        ipc: {
          handle: (name: string, fn: (p: unknown) => Promise<unknown>) => {
            if (name === 'exportSession') exportHandler = fn
          },
          call: async () => ({
            session: {
              title: '排查 sk-titleSecretKey1234567890 报错',
              external_id: 'ext-1',
              agent_type: 'codex',
              project: 'demo',
              started_at: 1_700_000_000,
              summary: '联系 ops@example.com'
            },
            messages: [{ role: 'user', content: 'DB_PASSWORD=timeline_pw_val', ts: 1_700_000_001, toolName: null }]
          })
        },
        log: { info: () => {}, warn: () => {}, error: () => {} }
      } as never)

      const res = (await exportHandler!({ sessionId: 1 })) as {
        saved: boolean
        filePath: string
        redactions: number
      }
      expect(res.saved).toBe(true)
      // title(1) + summary email(1) + timeline DB_PASSWORD(1) = 3
      expect(res.redactions).toBe(3)
      expect(capturedDefaultPath).not.toContain('sk-titleSecretKey1234567890')
      const md = fs.readFileSync(outPath, 'utf-8')
      expect(md).toContain('3 处敏感内容被遮蔽')
      expect(md).not.toContain('sk-titleSecretKey1234567890')
      expect(md).not.toContain('ops@example.com')
      expect(md).not.toContain('timeline_pw_val')
    } finally {
      vi.doUnmock('electron')
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
