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
    const full = new URL(url).pathname
    if (!full.startsWith('/api/v1/memory/knowledge/selections')) return reply(404)
    const path = full.slice('/api/v1/memory'.length)
    const body = init.body ? JSON.parse(init.body) : undefined
    log.push({ method: init.method, path, body, auth: init.headers.Authorization ?? null })
    if (init.headers.Authorization !== 'Bearer tok') return reply(401)
    if (path === '/knowledge/selections/grants') {
      if (!body || typeof body.content !== 'string' || Object.keys(body).sort().join() !== 'companyId,content') return reply(404)
      if (Buffer.byteLength(body.content) > 65536) return reply(404)
      const g = `g${++n}`.padEnd(43, 'x')
      grants.set(g, '1')
      return reply(201, { grant: g })
    }
    if (path === '/knowledge/selections') {
      const ok = grants.delete(body.grant)
      if (!ok || typeof body.content !== 'string') return reply(404)
      const digest = sha(body.content) // the digest is pinned at select, as on the platform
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
})

it('a query that misses frees the server slot and ends the selection', async () => {
  const a = handle('a.md', 'alpha')
  const { h, server } = host([a])
  const [s] = await h.selectDocuments()
  a.text = 'changed'
  expect(await h.answer(s.documentId, 'q')).toBeNull()
  expect(server.selections.size).toBe(0)
  expect(server.log.at(-1)!.method).toBe('DELETE')
})

it('a rate limit keeps the selection; it is not a revocation', async () => {
  const { h, server } = host([handle('a.md')])
  const [s] = await h.selectDocuments()
  server.fetchImpl.mockImplementationOnce(async () => ({ status: 429, ok: false, statusText: '', json: async () => ({}) }))
  expect(await h.answer(s.documentId, 'q')).toBeNull()
  expect(h.size()).toBe(1)
  expect(await h.answer(s.documentId, 'q')).toEqual({ answer: 'ok:q' })
})

it('an over-long or empty query sends nothing and keeps the selection', async () => {
  const { h, server } = host([handle('a.md')])
  const [s] = await h.selectDocuments()
  const before = server.log.length
  expect(await h.answer(s.documentId, 'x'.repeat(257))).toBeNull()
  expect(await h.answer(s.documentId, '  ')).toBeNull()
  expect(server.log.length).toBe(before)
  expect(h.size()).toBe(1)
})

it('dispose during an in-flight pick leaves no reader and no server selection', async () => {
  const a = handle('a.md'), b = handle('b.md', 'beta')
  const server = fakeServer()
  let h: ReturnType<typeof createKnowledgeSelectionHost>
  let disposing: Promise<void> | undefined
  const wrapped = async (u: string, i: any) => {
    const r = await server.fetchImpl(u, i)
    if (u.endsWith('/grants') && !disposing) disposing = h.dispose()
    return r
  }
  h = createKnowledgeSelectionHost({ cfg: cfg(), companyId: 'c1', showPicker: async () => [a, b], enabled: () => true, fetchImpl: wrapped as any, save: () => {} })
  await h.selectDocuments()
  await disposing
  expect(h.size()).toBe(0)
  expect(server.selections.size).toBe(0)
  expect(await h.selectDocuments()).toEqual([])
})

it('flag off then on again does not revive an old selection', async () => {
  let on = true
  const server = fakeServer()
  const h = createKnowledgeSelectionHost({ cfg: cfg(), companyId: 'c1', showPicker: async () => [handle('a.md')], enabled: () => on, fetchImpl: server.fetchImpl as any, save: () => {} })
  const [s] = await h.selectDocuments()
  on = false
  expect(await h.answer(s.documentId, 'q')).toBeNull()
  on = true
  expect(await h.answer(s.documentId, 'q')).toBeNull()
})

it('concurrent picks never exceed the cap', async () => {
  const mk = () => Array.from({ length: 4 }, (_, i) => handle(`n${i}.md`, `t${i}`))
  const server = fakeServer()
  const hs = [mk(), mk()]
  let k = 0
  const h = createKnowledgeSelectionHost({ cfg: cfg(), companyId: 'c1', showPicker: async () => hs[k++], enabled: () => true, fetchImpl: server.fetchImpl as any, save: () => {} })
  await Promise.all([h.selectDocuments(), h.selectDocuments()])
  expect(h.size()).toBeLessThanOrEqual(4)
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

it('a document removed while its read is in flight sends no answer request', async () => {
  const a = handle('a.md', 'alpha')
  const { h, server } = host([a])
  const [s] = await h.selectDocuments()
  a.getFile.mockImplementationOnce(async () => { void h.revoke(s.documentId); return new File(['alpha'], 'a.md') })
  const before = server.log.filter(r => r.path.endsWith('/answer')).length
  expect(await h.answer(s.documentId, 'q')).toBeNull()
  expect(server.log.filter(r => r.path.endsWith('/answer')).length).toBe(before)
})

it('dispose gives every picked file back at once, also those still waiting for a slow request', async () => {
  const files = [handle('a.md'), handle('b.md')].map(f => ({ ...f, release: vi.fn() }))
  const server = fakeServer()
  let answerGrant!: () => void
  const slow = new Promise<void>(resolve => { answerGrant = resolve })
  let asked!: () => void
  const waiting = new Promise<void>(resolve => { asked = resolve })
  const fetchImpl = async (u: string, i: any) => {
    if (u.endsWith('/grants')) { asked(); await slow }
    return server.fetchImpl(u, i)
  }
  const h = createKnowledgeSelectionHost({ cfg: cfg(), companyId: 'c1', showPicker: async () => files, enabled: () => true, fetchImpl: fetchImpl as any, save: () => {} })
  const picking = h.selectDocuments()
  await waiting
  await h.dispose()
  for (const f of files) expect(f.release).toHaveBeenCalledTimes(1)
  answerGrant()
  expect(await picking).toEqual([])
  expect(server.selections.size).toBe(0)
})

it('a reader revoked while its select request is in flight is never kept, even if the flag is on again', async () => {
  let on = true
  const [a, b] = [handle('a.md', 'alpha'), handle('b.md', 'beta')]
  const server = fakeServer()
  const picks = [[a], [b]]
  let h: ReturnType<typeof createKnowledgeSelectionHost>
  let first = ''
  let selects = 0
  const fetchImpl = async (u: string, i: any) => {
    const r = await server.fetchImpl(u, i)
    if (u.endsWith('/selections') && ++selects === 2) {
      on = false
      await h.answer(first, 'q') // notices the flag and revokes everything
      on = true
    }
    return r
  }
  h = createKnowledgeSelectionHost({ cfg: cfg(), companyId: 'c1', showPicker: async () => picks.shift()!, enabled: () => on, fetchImpl: fetchImpl as any, save: () => {} })
  first = (await h.selectDocuments())[0].documentId
  expect(await h.selectDocuments()).toEqual([])
  expect(h.size()).toBe(0)
  await h.dispose()
  expect(server.selections.size).toBe(0)
})

it('a dialog opened under one session grants nothing under the next', async () => {
  const c = cfg()
  const server = fakeServer()
  let closeOld!: () => void
  const old = new Promise<void>(resolve => { closeOld = resolve })
  const shows = [async () => { await old; return [handle('old.md', 'old session')] }, async () => [handle('new.md', 'new session')]]
  const h = createKnowledgeSelectionHost({ cfg: c, companyId: 'c1', showPicker: () => shows.shift()!(), enabled: () => true, fetchImpl: server.fetchImpl as any, save: () => {} })
  c.token = 'before'
  const stale = h.selectDocuments()
  c.token = 'tok'
  expect(await h.selectDocuments()).toHaveLength(1)
  closeOld()
  expect(await stale).toEqual([])
  expect(server.log.some(r => r.body?.content === 'old session')).toBe(false)
  expect(h.size()).toBe(1)
})
