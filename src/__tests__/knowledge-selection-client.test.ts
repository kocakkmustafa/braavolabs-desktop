import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { createKnowledgeSelectionHost, KNOWLEDGE_SELECTION_ENABLED } from '../knowledge-selection-client'
import { pickKnowledgeDocuments } from '../knowledge-picker'

const sha = (t: string) => createHash('sha256').update(t).digest('hex')

// Fake of the platform relayed host: single-use grants, pinned first-read
// digest, content only inside the request, uniform 404.
function fakeServer() {
  const grants = new Map<string, string>()
  const selections = new Map<string, string>()
  const log: { method: string; path: string; body: any; auth: string | null }[] = []
  let n = 0
  const reply = (status: number, json?: unknown) => ({ status, ok: status < 400, statusText: '', json: async () => json ?? {} })
  const fetchImpl = vi.fn(async (url: string, init: any) => {
    const path = new URL(url).pathname.replace('/api/v1', '')
    const body = init.body ? JSON.parse(init.body) : undefined
    log.push({ method: init.method, path, body, auth: init.headers.Authorization ?? null })
    if (init.headers.Authorization !== 'Bearer tok') return reply(401)
    if (path === '/knowledge/selections/grants') {
      if (!body || typeof body.content !== 'string' || Object.keys(body).sort().join() !== 'companyId,content') return reply(404)
      const g = `g${++n}`.padEnd(43, 'x')
      grants.set(g, sha(body.content))
      return reply(201, { grant: g })
    }
    if (path === '/knowledge/selections') {
      const digest = grants.get(body.grant)
      grants.delete(body.grant)
      if (!digest || digest !== sha(body.content)) return reply(404)
      const id = `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`
      selections.set(id, digest)
      return reply(201, { documentId: id })
    }
    const m = path.match(/^\/knowledge\/selections\/([^/]+)(\/answer)?$/)
    if (!m) return reply(404)
    if (init.method === 'DELETE') return selections.delete(m[1]) ? reply(204) : reply(404)
    if (selections.get(m[1]) !== sha(body.content)) { selections.delete(m[1]); return reply(404) }
    return reply(200, { answer: `ok:${body.query}` })
  })
  return { fetchImpl, log, grants, selections }
}

const handle = (name: string, text = 'synthetic') => {
  const h = {
    kind: 'file' as const, name, text,
    queryPermission: vi.fn(async (): Promise<PermissionState> => 'granted'),
    getFile: vi.fn(async () => new File([h.text], name)),
  }
  return h
}
const cfg = () => ({ apiUrl: 'https://api.test/api/v1', token: 'tok' }) as any
function host(handles: ReturnType<typeof handle>[], over: Record<string, unknown> = {}) {
  const server = fakeServer()
  const showPicker = vi.fn(async () => handles)
  const h = createKnowledgeSelectionHost({
    cfg: cfg(), companyId: 'c1', showPicker, enabled: () => true, fetchImpl: server.fetchImpl as any, save: () => {}, ...over,
  } as any)
  return { h, server, showPicker }
}

it('is OFF by default: no picker, no request', async () => {
  expect(KNOWLEDGE_SELECTION_ENABLED).toBe(false)
  const server = fakeServer()
  const showPicker = vi.fn(async () => [handle('a.md')])
  const h = createKnowledgeSelectionHost({ cfg: cfg(), companyId: 'c1', showPicker, fetchImpl: server.fetchImpl as any })
  expect(await h.selectDocuments()).toEqual([])
  expect(await h.answer('00000000-0000-4000-8000-000000000001', 'q')).toBeNull()
  expect(showPicker).not.toHaveBeenCalled()
  expect(server.fetchImpl).not.toHaveBeenCalled()
})

it('grants only the picked documents and sends no path, handle or identity', async () => {
  const a = handle('a.md', 'alpha'), b = handle('b.txt', 'beta')
  const { h, server } = host([a, b])
  const sel = await h.selectDocuments()
  expect(sel).toHaveLength(2)
  const grantBodies = server.log.filter(r => r.path.endsWith('/grants')).map(r => r.body.content).sort()
  expect(grantBodies).toEqual(['alpha', 'beta'])
  for (const r of server.log) {
    expect(Object.keys(r.body ?? {}).every(k => ['companyId', 'content', 'grant', 'query'].includes(k))).toBe(true)
    expect(JSON.stringify(r.body ?? {})).not.toMatch(/a\.md|b\.txt/)
  }
  expect(await h.answer(sel[0].documentId, 'hello')).toEqual({ answer: 'ok:hello' })
})

it('a changed file drops the selection for good (no revival)', async () => {
  const a = handle('a.md', 'alpha')
  const { h, server } = host([a])
  const [s] = await h.selectDocuments()
  a.text = 'changed'
  expect(await h.answer(s.documentId, 'q')).toBeNull()
  a.text = 'alpha'
  const calls = server.fetchImpl.mock.calls.length
  expect(await h.answer(s.documentId, 'q')).toBeNull()
  expect(server.fetchImpl.mock.calls.length).toBe(calls)
  expect(h.size()).toBe(0)
})

it('lost OS permission sends nothing and revokes server side', async () => {
  const a = handle('a.md')
  const { h, server } = host([a])
  const [s] = await h.selectDocuments()
  a.queryPermission.mockResolvedValue('denied')
  const before = server.log.length
  expect(await h.answer(s.documentId, 'q')).toBeNull()
  expect(server.log.slice(before).map(r => r.method)).toEqual(['DELETE'])
  expect(server.selections.size).toBe(0)
})

it('a refused grant or select revokes the reader and leaves no selection', async () => {
  const a = handle('a.md')
  const server = fakeServer()
  server.fetchImpl.mockImplementationOnce(async () => ({ status: 404, ok: false, statusText: '', json: async () => ({}) }))
  const h = createKnowledgeSelectionHost({ cfg: cfg(), companyId: 'c1', showPicker: async () => [a], enabled: () => true, fetchImpl: server.fetchImpl as any, save: () => {} })
  expect(await h.selectDocuments()).toEqual([])
  expect(h.size()).toBe(0)
  expect(a.getFile).toHaveBeenCalledTimes(1) // first read only; reader revoked after
  expect(await pickKnowledgeDocuments(async () => [a])).toHaveLength(1)
})

it('file edited between grant and select is refused by the pinned digest', async () => {
  const a = handle('a.md', 'alpha')
  const server = fakeServer()
  const wrapped = async (u: string, i: any) => {
    const r = await server.fetchImpl(u, i)
    if (u.endsWith('/grants')) a.text = 'edited'
    return r
  }
  const h = createKnowledgeSelectionHost({ cfg: cfg(), companyId: 'c1', showPicker: async () => [a], enabled: () => true, fetchImpl: wrapped as any, save: () => {} })
  expect(await h.selectDocuments()).toEqual([])
  expect(server.selections.size).toBe(0)
  expect(h.size()).toBe(0)
})

it('a session change revokes everything and stops requests', async () => {
  const a = handle('a.md')
  const c = cfg()
  const server = fakeServer()
  const h = createKnowledgeSelectionHost({ cfg: c, companyId: 'c1', showPicker: async () => [a], enabled: () => true, fetchImpl: server.fetchImpl as any, save: () => {} })
  const [s] = await h.selectDocuments()
  c.token = 'someone-else'
  const before = server.log.length
  expect(await h.answer(s.documentId, 'q')).toBeNull()
  expect(server.log.length).toBe(before)
  expect(h.size()).toBe(0)
})

it('flag turned off mid-session refuses answers; dispose revokes all', async () => {
  let on = true
  const a = handle('a.md'), b = handle('b.md', 'beta')
  const server = fakeServer()
  const h = createKnowledgeSelectionHost({ cfg: cfg(), companyId: 'c1', showPicker: async () => [a, b], enabled: () => on, fetchImpl: server.fetchImpl as any, save: () => {} })
  const sel = await h.selectDocuments()
  on = false
  expect(await h.answer(sel[0].documentId, 'q')).toBeNull()
  await h.dispose()
  expect(server.selections.size).toBe(0)
  expect(h.size()).toBe(0)
})

it('picker integration: directory and cancelled picks grant nothing', async () => {
  expect(await pickKnowledgeDocuments(async () => [{ kind: 'directory', name: 'd' } as never])).toEqual([])
  const { h, server } = host([], { showPicker: async () => { throw new Error('cancel') } })
  expect(await h.selectDocuments()).toEqual([])
  expect(server.fetchImpl).not.toHaveBeenCalled()
})
