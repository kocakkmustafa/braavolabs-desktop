import { afterEach, describe, expect, it, vi } from 'vitest'
import { createKnowledgeControls } from '../knowledge-controls'
import { parseCitedAnswer } from '../knowledge-selection-client'
import { makeT } from '../i18n'

// Minimal DOM double (the suite runs in the node environment).
class El {
  textContent = ''; className = ''; disabled = false; style: Record<string, string> = {}; value = ''
  attrs: Record<string, string> = {}; children: El[] = []; handlers = new Map<string, () => unknown>()
  maxLength = 0; dir = ''; placeholder = ''; type = ''
  constructor(readonly tag: string) {}
  append(...c: El[]) { this.children.push(...c) }
  replaceChildren(...c: El[]) { this.children = []; this.append(...c) }
  setAttribute(k: string, v: string) { this.attrs[k] = v }
  addEventListener(n: string, h: () => unknown) { this.handlers.set(n, h) }
  click() { return this.handlers.get('click')!() }
  all(): El[] { return [this, ...this.children.flatMap(c => c.all())] }
  byClass(c: string) { return this.all().find(e => e.className === c)! }
  button(text: string) { return this.all().find(e => e.tag === 'button' && e.textContent === text)! }
}
const t = makeT('en')
const cfg = () => ({ apiUrl: 'https://api.test/api/v1', token: 'tok' }) as any
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise(r => setTimeout(r, 0)) }
afterEach(() => vi.unstubAllGlobals())

function fakeServer(over: { answer?: (id: string, body: any) => unknown } = {}) {
  const log: { method: string; path: string; body: any }[] = []
  let n = 0
  const reply = (status: number, json?: unknown) => ({ status, ok: status < 400, statusText: '', json: async () => json ?? {} })
  const fetchImpl = vi.fn(async (url: string, init: any) => {
    const path = new URL(url).pathname.slice('/api/v1/memory'.length)
    const body = init.body ? JSON.parse(init.body) : undefined
    log.push({ method: init.method, path, body })
    if (path === '/knowledge/selections/grants') return reply(201, { grant: `g${++n}`.padEnd(43, 'x') })
    if (path === '/knowledge/selections') return reply(201, { documentId: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}` })
    const m = path.match(/^\/knowledge\/selections\/([^/]+)(\/answer)?$/)
    if (m && init.method === 'DELETE') return reply(204)
    if (m?.[2]) return reply(200, over.answer ? over.answer(m[1], body) : { text: `line for ${body.query}`, citation: { documentId: m[1], line: 3 } })
    return reply(404)
  })
  return { fetchImpl, log }
}
const handle = (name: string, text = 'synthetic text') => ({
  kind: 'file' as const, name,
  queryPermission: vi.fn(async (): Promise<PermissionState> => 'granted'),
  getFile: vi.fn(async () => new File([text], name)),
})
function mount(over: Record<string, unknown> = {}) {
  vi.stubGlobal('document', { createElement: (tag: string) => new El(tag) })
  const server = fakeServer(over.answer ? { answer: over.answer as any } : {})
  const showPicker = vi.fn(async () => [handle('a.md')])
  let company = 'c1'
  const c = createKnowledgeControls({
    cfg: cfg(), t, company: () => company, mounted: () => true, enabled: () => true,
    showPicker: showPicker as any, fetchImpl: server.fetchImpl as any, ...over,
  } as any)
  return { c, root: c.element as unknown as El, server, showPicker, setCompany: (v: string) => { company = v } }
}

describe('knowledge controls (EK1-02 desktop)', () => {
  it('is OFF by default: hidden, no picker, no request', async () => {
    vi.stubGlobal('document', { createElement: (tag: string) => new El(tag) })
    const server = fakeServer()
    const showPicker = vi.fn(async () => [handle('a.md')])
    const c = createKnowledgeControls({ cfg: cfg(), t, company: () => 'c1', mounted: () => true, showPicker: showPicker as any, fetchImpl: server.fetchImpl as any })
    const root = c.element as unknown as El
    c.show(true)
    expect(root.style.display).toBe('none')
    root.button('Pick documents').click(); await flush()
    expect(showPicker).not.toHaveBeenCalled()
    expect(server.fetchImpl).not.toHaveBeenCalled()
  })

  it('relays the picked reader through the bridge and renders the cited answer as plain text', async () => {
    const { c, root, server, showPicker } = mount({ answer: (id: string) => ({ text: '<b>x</b> found', citation: { documentId: id, line: 7 } }) })
    c.show(true)
    expect(root.style.display).toBe('')
    root.button('Pick documents').click()
    expect(showPicker).toHaveBeenCalledOnce() // synchronously inside the click (user gesture)
    await flush()
    expect(server.log.map(r => r.method + ' ' + r.path.replace(/[0-9a-f-]{36}/, ':id'))).toEqual([
      'POST /knowledge/selections/grants', 'POST /knowledge/selections'])
    expect(root.byClass('knowledge-docs').children).toHaveLength(1)
    ;(root.all().find(e => e.tag === 'input') as El).value = 'what'
    root.button('Ask').click(); await flush()
    const answer = server.log.at(-1)!
    expect(answer.path).toMatch(/\/answer$/)
    expect(answer.body).toEqual({ companyId: 'c1', query: 'what', content: 'synthetic text' })
    const card = root.byClass('knowledge-answers').children[0]
    expect(card.all().find(e => e.tag === 'p')!.textContent).toBe('<b>x</b> found')
    expect(card.all().find(e => e.tag === 'footer')!.textContent).toBe('Document 1 · Line 7')
    for (const r of server.log) expect(JSON.stringify(r.body ?? {})).not.toMatch(/a\.md/)
  })

  it('a mismatched citation is shown as no answer', async () => {
    const { c, root } = mount({ answer: () => ({ text: 'x', citation: { documentId: '00000000-0000-4000-8000-0000000000ff', line: 1 } }) })
    c.show(true); root.button('Pick documents').click(); await flush()
    ;(root.all().find(e => e.tag === 'input') as El).value = 'q'
    root.button('Ask').click(); await flush()
    expect(root.byClass('knowledge-answers').children).toHaveLength(0)
    expect(root.byClass('composer-hint').textContent).toBe('No answer found in the picked documents.')
  })

  it('a company change ends every selection and asks the server to drop them', async () => {
    const { c, root, server, setCompany } = mount()
    c.show(true); root.button('Pick documents').click(); await flush()
    expect(c.size()).toBe(1)
    setCompany('c2'); c.invalidate(); await flush()
    expect(c.size()).toBe(0)
    expect(server.log.at(-1)!.method).toBe('DELETE')
    expect(root.style.display).toBe('') // still shown in the compare lane, just emptied
    expect(root.byClass('knowledge-docs').children).toHaveLength(0)
  })

  it('leaving the compare lane revokes, and a missing company or picker sends nothing', async () => {
    const { c, root, server } = mount()
    c.show(true); root.button('Pick documents').click(); await flush()
    c.show(false); await flush()
    expect(root.style.display).toBe('none')
    expect(c.size()).toBe(0)
    expect(server.log.at(-1)!.method).toBe('DELETE')
    const m = mount({ showPicker: null })
    m.c.show(true)
    expect(m.root.byClass('composer-hint').textContent).toMatch(/cannot open a file picker/)
    expect(m.root.button('Pick documents').disabled).toBe(true)
    const none = mount(); none.setCompany(''); none.c.show(true); none.root.button('Pick documents').click(); await flush()
    expect(none.showPicker).not.toHaveBeenCalled()
    expect(none.server.fetchImpl).not.toHaveBeenCalled()
  })
})

describe('parseCitedAnswer', () => {
  const id = '00000000-0000-4000-8000-000000000001'
  it('accepts exactly the platform shape for the asked document', () => {
    expect(parseCitedAnswer({ text: 'a', citation: { documentId: id, line: 2 } }, id)).toEqual({ text: 'a', documentId: id, line: 2 })
  })
  it.each([null, {}, { text: '', citation: { documentId: id, line: 1 } }, { text: 'a' }, { text: 'a', citation: { documentId: 'x', line: 1 } },
    { text: 'a', citation: { documentId: id, line: 0 } }, { text: 'a', citation: { documentId: id, line: 1.5 } }, { text: 1, citation: { documentId: id, line: 1 } }])('rejects %j', v => {
    expect(parseCitedAnswer(v, id)).toBeNull()
  })
})
