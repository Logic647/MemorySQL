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
})
