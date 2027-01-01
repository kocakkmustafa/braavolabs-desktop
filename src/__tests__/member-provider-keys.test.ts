import { applyLocale, MESSAGES } from "../i18n";
import { memberKeyMessage } from "../member-provider-keys";
import { expect, it, vi } from 'vitest'
import { createMemberProviderKeys, MEMBER_PROVIDER_KEYS_ENABLED, MemberKeyError, memberProviderKeysEnabled, validMemberKey } from '../member-provider-keys'

const SECRET = 'synthetic-member-value-0123456789'
const cfg = () => ({ apiUrl: 'https://braavolabs.com/api/v1', token: 'tok', refreshToken: 'r' }) as never
const reply = (status: number, json?: unknown) => ({ status, ok: status < 400, statusText: '', json: async () => json ?? {} })

function server(opts: { member?: boolean; off?: boolean } = {}) {
  const log: { method: string; path: string; body: any }[] = []
  const have = new Set<string>()
  const fetchImpl = vi.fn(async (url: string, init: any) => {
    const path = new URL(url).pathname.replace('/api/v1', '')
    const body = init.body ? JSON.parse(init.body) : undefined
    log.push({ method: init.method, path, body })
    if (opts.off) return reply(404, { error: 'Not found' })
    if (opts.member === false) return reply(404, { error: 'Member credential unavailable' })
    const m = path.match(/^\/member-provider-keys\/([^/]+)(?:\/([A-Z]+))?$/)
    if (!m) return reply(404)
    if (init.method === 'GET') return reply(200, { providers: [...have] })
    if (init.method === 'PUT') { have.add(m[2]); return reply(204) }
    have.delete(m[2]); return reply(204)
  })
  return { fetchImpl, log }
}

it('ships OFF and sends nothing while OFF', async () => {
  expect(MEMBER_PROVIDER_KEYS_ENABLED).toBe(false)
  expect(memberProviderKeysEnabled()).toBe(false)
  const s = server()
  const api = createMemberProviderKeys({ cfg: cfg(), fetchImpl: s.fetchImpl })
  await expect(api.set('team1', 'OPENAI', SECRET)).rejects.toMatchObject({ code: 'disabled' })
  await expect(api.list('team1')).rejects.toMatchObject({ code: 'disabled' })
  expect(s.fetchImpl).not.toHaveBeenCalled()
})

it('registers, replaces, lists names only and deletes; no owner field is ever sent', async () => {
  const s = server()
  const api = createMemberProviderKeys({ cfg: cfg(), fetchImpl: s.fetchImpl, enabled: () => true })
  await api.set('team1', 'OPENAI', SECRET)
  await api.set('team1', 'OPENAI', SECRET + 'x')
  expect(await api.list('team1')).toEqual(['OPENAI'])
  await api.remove('team1', 'OPENAI')
  expect(await api.list('team1')).toEqual([])
  const puts = s.log.filter(l => l.method === 'PUT')
  expect(puts.length).toBe(2)
  expect(puts.every(p => Object.keys(p.body).join() === 'apiKey' && p.path === '/member-provider-keys/team1/OPENAI')).toBe(true)
  expect(s.log.filter(l => l.method !== 'PUT').every(l => l.body === undefined)).toBe(true)
})

it('maps non-member, flag-off server, auth and rate limit to clear codes without server text or the key', async () => {
  const codes = async (s: ReturnType<typeof server>) => {
    const api = createMemberProviderKeys({ cfg: cfg(), fetchImpl: s.fetchImpl, enabled: () => true })
    return api.set('team1', 'GROQ', SECRET).catch((e: MemberKeyError) => e)
  }
  const nm = await codes(server({ member: false }))
  expect(nm).toMatchObject({ code: 'not_member' })
  expect(await codes(server({ off: true }))).toMatchObject({ code: 'disabled' })
  expect((nm as Error).message + JSON.stringify(nm)).not.toContain(SECRET)
  for (const [status, code] of [[401, 'auth'], [429, 'rate_limited'], [400, 'invalid'], [500, 'failed']] as const) {
    const api = createMemberProviderKeys({ cfg: cfg(), enabled: () => true, fetchImpl: (async () => reply(status, { error: 'x ' + SECRET })) as never })
    const err = await api.remove('team1', 'GROQ').catch((x: Error) => x)
    expect(err).toMatchObject({ code })
    expect(String((err as Error).message) + JSON.stringify(err)).not.toContain(SECRET)
  }
})

it('rejects bad input locally before any request', async () => {
  const s = server()
  const api = createMemberProviderKeys({ cfg: cfg(), fetchImpl: s.fetchImpl, enabled: () => true })
  expect(validMemberKey('has space')).toBe(false)
  expect(validMemberKey('')).toBe(false)
  await expect(api.set('team1', 'OPENAI', 'a b')).rejects.toMatchObject({ code: 'invalid' })
  await expect(api.set('team1', 'NOPE' as never, SECRET)).rejects.toMatchObject({ code: 'invalid' })
  await expect(api.set('..', 'OPENAI', SECRET)).rejects.toMatchObject({ code: 'invalid' })
  await expect(api.set('../x', 'OPENAI', SECRET)).rejects.toMatchObject({ code: 'invalid' })
  expect(s.fetchImpl).not.toHaveBeenCalled()
})

it('does not log the key', async () => {
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(k => vi.spyOn(console, k).mockImplementation(() => {}))
  const s = server()
  const api = createMemberProviderKeys({ cfg: cfg(), fetchImpl: s.fetchImpl, enabled: () => true })
  await api.set('team1', 'OPENAI', SECRET)
  expect(JSON.stringify(spies.map(x => x.mock.calls))).not.toContain(SECRET)
  spies.forEach(x => x.mockRestore())
})

it('sends nothing after the session changed', async () => {
  const { invalidateSession } = await import('../client')
  const c = cfg(); const s = server()
  const api = createMemberProviderKeys({ cfg: c, fetchImpl: s.fetchImpl, enabled: () => true })
  invalidateSession(c)
  await expect(api.set('team1', 'OPENAI', SECRET)).rejects.toMatchObject({ code: 'session' })
  expect(s.fetchImpl).not.toHaveBeenCalled()
})

it("says its messages in the chosen language", () => {
  applyLocale("pl");
  try {
    for (const [code, key] of [["saved", "saved"], ["disabled", "unavailable"], ["not_member", "notMember"], ["rate_limited", "rateLimited"]] as const)
      expect(memberKeyMessage(code)).toBe(MESSAGES.pl["memberKeys." + key]);
  } finally { applyLocale("en"); }
});
