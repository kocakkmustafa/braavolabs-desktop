import { afterEach, describe, expect, it, vi } from 'vitest'
import { createKnowledgeControls } from '../knowledge-controls'
import { parseCitedAnswer } from '../knowledge-selection-client'
import { LOCALES, makeT } from '../i18n'

// Minimal DOM double (the suite runs in the node environment).
let focused: unknown = null
class El {
  textContent = ''; className = ''; disabled = false; style: Record<string, string> = {}; value = ''
  attrs: Record<string, string> = {}; children: El[] = []; handlers = new Map<string, () => unknown>()
  maxLength = 0; dir = ''; placeholder = ''; type = ''; checked = false
  constructor(readonly tag: string) {}
  append(...c: El[]) { this.children.push(...c) }
  replaceChildren(...c: El[]) { this.children = []; this.append(...c) }
  setAttribute(k: string, v: string) { this.attrs[k] = v }
  addEventListener(n: string, h: () => unknown) { this.handlers.set(n, h) }
  focus() { focused = this }
  click() { return this.handlers.get('click')!() }
  all(): El[] { return [this, ...this.children.flatMap(c => c.all())] }
  byClass(c: string) { return this.all().find(e => e.className === c)! }
  tick(on = true) { this.checked = on; this.handlers.get('change')!() }
  boxes() { return this.all().filter(e => e.type === 'checkbox') }
  button(text: string) { return this.all().find(e => e.tag === 'button' && e.textContent === text)! }
}
const t = makeT('en')
const cfg = () => ({ apiUrl: 'https://api.test/api/v1', token: 'tok' }) as any
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise(r => setTimeout(r, 0)) }
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

function fakeServer(over: { answer?: (id: string, body: any) => unknown; status?: (id: string) => number; onDelete?: () => Promise<void>; onGrant?: (body: any) => unknown; onSelect?: () => Promise<number | void> } = {}) {
  const log: { method: string; path: string; body: any }[] = []
  let n = 0
  const reply = (status: number, json?: unknown) => ({ status, ok: status < 400, statusText: '', json: async () => json ?? {} })
  const fetchImpl = vi.fn(async (url: string, init: any) => {
    const path = new URL(url).pathname.slice('/api/v1/memory'.length)
    const body = init.body ? JSON.parse(init.body) : undefined
    log.push({ method: init.method, path, body })
    if (path === '/knowledge/selections/grants' && over.onGrant?.(body)) return reply(over.onGrant(body) as number)
    if (path === '/knowledge/selections') { const code = await over.onSelect?.(); if (code) return reply(code) }
    if (path === '/knowledge/selections/grants') return reply(201, { grant: `g${++n}`.padEnd(43, 'x') })
    if (path === '/knowledge/selections') return reply(201, { documentId: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}` })
    const m = path.match(/^\/knowledge\/selections\/([^/]+)(\/answer)?$/)
    if (m && init.method === 'DELETE') { await over.onDelete?.(); return reply(204) }
    if (m?.[2] && over.status && over.status(m[1]) !== 200) return reply(over.status(m[1]))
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
  const server = fakeServer({ answer: over.answer as any, status: over.status as any, onDelete: over.onDelete as any, onGrant: over.onGrant as any, onSelect: over.onSelect as any })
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

describe('project folder (EK1-02)', () => {
  const folderOf = (files: string[], more = false) => {
    const choose = vi.fn(async (names: readonly string[]) => names.map(n => handle(n, `text of ${n}`)))
    const close = vi.fn()
    return { folder: { files, more, choose, close }, choose, close }
  }
  const open = async (files: string[], over: Record<string, unknown> = {}, more = false) => {
    const f = folderOf(files, more)
    const folderPicker = vi.fn(async () => f.folder)
    const m = mount({ folderPicker, ...over })
    m.c.show(true)
    m.root.button('Open folder').click()
    expect(folderPicker).toHaveBeenCalledOnce() // synchronously inside the click
    await flush()
    return { ...m, ...f, folderPicker }
  }

  it('sends nothing until the user ticks files, then exactly those', async () => {
    const { root, server, choose, c } = await open(['a.md', 'b.md', 'c.md'])
    expect(server.fetchImpl).not.toHaveBeenCalled()
    const use = root.button('Use selected files')
    expect(use.disabled).toBe(true)
    root.boxes()[1].tick()
    expect(use.disabled).toBe(false)
    use.click(); await flush()
    expect(choose).toHaveBeenCalledWith(['b.md'])
    expect(server.log.map(r => r.body.content)).toEqual(['text of b.md', 'text of b.md'])
    for (const r of server.log) expect(Object.keys(r.body)).not.toContain('name')
    expect(c.size()).toBe(1)
    expect(root.byClass('knowledge-name').textContent).toBe('b.md') // on screen only
    expect(root.byClass('knowledge-folder').style.display).toBe('none')
  })

  it('never lets more files be ticked than there are free places', async () => {
    const { root, c } = await open(['a.md', 'b.md', 'c.md', 'd.md', 'e.md'])
    root.button('Pick documents').click(); await flush() // one place taken, the list ends
    expect(root.boxes()).toHaveLength(0)
    root.button('Open folder').click(); await flush()
    expect(root.byClass('knowledge-folder-title').textContent).toBe('Choose files (up to 3)')
    for (const b of root.boxes().slice(0, 3)) b.tick()
    expect(root.boxes().map(b => b.disabled)).toEqual([false, false, false, true, true])
    root.boxes()[0].tick(false)
    expect(root.boxes().map(b => b.disabled)).toEqual([false, false, false, false, false])
    root.boxes()[0].tick()
    root.button('Use selected files').click(); await flush()
    expect(c.size()).toBe(4)
    expect(root.button('Open folder').disabled).toBe(true)
  })

  it('closes the list on close, lane exit and company change; another typed company sends nothing', async () => {
    const a = await open(['a.md'])
    a.root.button('Close folder').click()
    expect(a.close).toHaveBeenCalledOnce()
    const b = await open(['a.md'])
    b.c.show(false)
    expect(b.close).toHaveBeenCalledOnce()
    const d = await open(['a.md'])
    d.root.boxes()[0].tick()
    const use = d.root.button('Use selected files')
    d.setCompany('c2')
    use.click(); await flush()
    expect(d.choose).not.toHaveBeenCalled()
    expect(d.close).toHaveBeenCalledOnce()
    expect(d.server.fetchImpl).not.toHaveBeenCalled()
  })

  it('the list follows the free places and a running question, and keeps the keyboard focus', async () => {
    const { c, root } = await open(['a.md', 'b.md'])
    const box = root.byClass('knowledge-folder')
    expect(focused).toBe(box)
    expect([box.attrs.role, box.attrs['aria-label']]).toEqual(['group', 'Choose files (up to 4)'])
    root.boxes()[0].tick()
    root.button('Use selected files').click()
    expect(focused).toBe(root.all().find(e => e.tag === 'input'))
    await flush()
    root.button('Open folder').click(); await flush()
    expect(box.attrs['aria-label']).toBe('Choose files (up to 3)')
    root.boxes()[1].tick()
    ;(root.all().find(e => e.tag === 'input') as El).value = 'q'
    root.button('Ask').click()
    expect(root.button('Use selected files').disabled).toBe(true)
    await flush()
    expect(root.button('Use selected files').disabled).toBe(false)
    root.button('Stop using').click(); await flush()
    expect(c.size()).toBe(0)
    expect(root.byClass('knowledge-folder-title').textContent).toBe('Choose files (up to 4)')
    root.button('Close folder').click()
    expect(focused).toBe(root.button('Open folder'))
  })

  it('a folder that opens after the lane was left is closed at once', async () => {
    const f = folderOf(['a.md'])
    let give!: (v: unknown) => void
    const { c, root } = mount({ folderPicker: () => new Promise(r => { give = r }) })
    c.show(true); root.button('Open folder').click(); c.show(false)
    give(f.folder); await flush()
    expect(f.close).toHaveBeenCalledOnce()
    expect(root.boxes()).toHaveLength(0)
  })

  it('says when the folder is empty, cut or unreadable, and hides the button without a host dialog', async () => {
    const empty = await open([])
    expect(empty.root.byClass('composer-hint').textContent).toMatch(/no \.txt or \.md file/)
    expect(empty.close).toHaveBeenCalledOnce()
    const cut = await open(['a.md'], {}, true)
    expect(cut.root.byClass('composer-hint').textContent).toMatch(/Not all files are listed/)
    const bad = mount({ folderPicker: async () => { throw new Error('x') } })
    bad.c.show(true); bad.root.button('Open folder').click(); await flush()
    expect(bad.root.byClass('composer-hint').textContent).toBe('The folder could not be read.')
    expect(bad.root.button('Pick documents').disabled).toBe(false)
    const none = mount(); none.c.show(true)
    expect(none.root.button('Open folder').style.display).toBe('none')
  })
})

describe('what the user is told', () => {
  const ask = async (root: El) => { (root.all().find(e => e.tag === 'input') as El).value = 'q'; root.button('Ask').click(); await flush() }

  it('that the full text leaves the computer, before the first pick and while the company is typed', async () => {
    const { c, root, server, setCompany } = mount()
    setCompany(''); c.show(true)
    const notice = () => { const n = root.byClass('composer-hint knowledge-privacy'); return n.style.display === 'none' ? '' : n.textContent }
    expect(notice()).toMatch(/full text is sent to Braavolabs/)
    root.button('Pick documents').click()
    expect(root.byClass('composer-hint').textContent).toBe('Enter a company ID first.')
    expect(notice()).toMatch(/full text is sent to Braavolabs/)
    setCompany('c2'); c.invalidate()
    expect(notice()).toMatch(/full text is sent to Braavolabs/)
    expect(server.fetchImpl).not.toHaveBeenCalled()
    root.button('Pick documents').click(); await flush()
    expect(notice()).toMatch(/full text is sent to Braavolabs/)
    const none = mount({ showPicker: null }); none.c.show(true); none.c.invalidate()
    expect(none.root.byClass('composer-hint knowledge-privacy').style.display).toBe('none')
    expect(none.root.byClass('composer-hint').textContent).toMatch(/cannot open a file picker/)
  })

  it('why a picked file is not used: refused, rate limit or a failed request, never "nothing selected"', async () => {
    const said = async (over: Record<string, unknown>) => {
      const { c, root } = mount(over)
      c.show(true); root.button('Pick documents').click(); await flush()
      return [c.size(), root.byClass('composer-hint').textContent] as const
    }
    const host = (files: unknown[], refused: number) => async () => Object.assign([...files], { refused })
    expect(await said({ showPicker: host([handle('a.md')], 1) })).toEqual([1, expect.stringMatching(/^At least one file could not be used/)])
    expect(await said({ showPicker: host([], 1) })).toEqual([0, expect.stringMatching(/^At least one file could not be used/)])
    expect(await said({ showPicker: host([handle('özet.md')], 0) })).toEqual([0, expect.stringMatching(/^At least one file could not be used/)])
    expect(await said({ onGrant: () => 429 })).toEqual([0, 'Too many requests in a short time. Wait a minute and try again.'])
    expect(await said({ showPicker: async () => { throw new Error('file not available') } })).toEqual([0, expect.stringMatching(/^At least one file could not be used/)])
    expect(await said({ showPicker: async () => { throw new DOMException('x', 'AbortError') } })).toEqual([0, 'No document was selected.'])
    expect(await said({ showPicker: host(['a', 'b', 'c', 'd', 'e'].map(n => handle(`${n}.md`)), 0) })).toEqual([4, expect.stringMatching(/at most 4 files/i)])
    expect(await said({ onGrant: () => 404 })).toEqual([0, 'The documents were not accepted for this company. Check the company ID and your access to it.'])
    expect(await said({ onSelect: async () => 404 })).toEqual([0, expect.stringMatching(/^All 4 places may still be taken/)])
    expect(await said({ onGrant: () => 503 })).toEqual([0, expect.stringMatching(/^At least one request did not go through/)])
    expect(await said({ showPicker: host([], 0) })).toEqual([0, 'No document was selected.'])
    expect(await said({})).toEqual([1, ''])
  })

  it('that a question failed or a file could not be read, not that there is no answer', async () => {
    const failed = mount({ status: () => 503 })
    failed.c.show(true); failed.root.button('Pick documents').click(); await flush(); await ask(failed.root)
    expect(failed.root.byClass('composer-hint').textContent).toMatch(/^At least one request did not go through.* Documents without an answer were released/)
    const doc = handle('a.md')
    const gone = mount({ showPicker: async () => [doc] })
    gone.c.show(true); gone.root.button('Pick documents').click(); await flush()
    doc.getFile.mockRejectedValue(new Error('gone'))
    await ask(gone.root)
    expect(gone.root.byClass('composer-hint').textContent).toMatch(/^At least one file could not be used/)
  })

  it('that a rate limit is no miss: the documents stay and the rest is not asked', async () => {
    const { c, root, server } = mount({ status: () => 429, showPicker: async () => [handle('a.md'), handle('b.md')] })
    c.show(true); root.button('Pick documents').click(); await flush()
    await ask(root)
    expect(root.byClass('composer-hint').textContent).toBe('Too many requests in a short time. Wait a minute and try again.')
    expect(c.size()).toBe(2)
    expect(server.log.filter(r => r.path.endsWith('/answer'))).toHaveLength(1)
  })

  it('that documents without an answer were released', async () => {
    let first = ''
    const { c, root } = mount({ status: (id: string) => { first ||= id; return id === first ? 404 : 200 }, showPicker: async () => [handle('a.md'), handle('b.md')] })
    c.show(true); root.button('Pick documents').click(); await flush()
    await ask(root)
    expect(root.byClass('knowledge-answers').children).toHaveLength(1)
    expect(root.byClass('composer-hint').textContent).toBe('Documents without an answer were released. Pick them again to use them.')
    expect(c.size()).toBe(1)
  })

  it('and a new pick waits for a selection of the old company that is still on its way', async () => {
    let answered!: () => void
    const gate = new Promise<void>(r => { answered = r })
    const { c, root, server, setCompany } = mount({ onSelect: () => gate })
    c.show(true); root.button('Pick documents').click(); await flush()
    setCompany('c2'); c.invalidate()
    root.button('Pick documents').click(); await flush()
    expect(server.log.filter(r => r.body?.companyId === 'c2')).toHaveLength(0)
    answered(); await flush(); await flush()
    const order = server.log.map(r => `${r.method} ${r.body?.companyId ?? ''}`)
    expect(order.indexOf('DELETE ')).toBeGreaterThan(0)
    expect(order.indexOf('DELETE ')).toBeLessThan(order.indexOf('POST c2'))
    expect(c.size()).toBe(1)
  })

  it('and a new pick waits until a removed document is dropped', async () => {
    let dropped!: () => void
    const gate = new Promise<void>(r => { dropped = r })
    const { c, root, server } = mount({ onDelete: () => gate })
    c.show(true); root.button('Pick documents').click(); await flush()
    root.button('Stop using').click()
    expect(root.byClass('knowledge-docs').children).toHaveLength(0) // gone from the screen at once
    root.button('Pick documents').click(); await flush()
    expect(server.log.filter(r => r.path.endsWith('/grants'))).toHaveLength(1)
    dropped(); await flush()
    expect(server.log.filter(r => r.path.endsWith('/grants'))).toHaveLength(2)
    expect(c.size()).toBe(1)
  })

  it('and a new pick waits at most five seconds, also over two company changes', async () => {
    const { c, root, server, setCompany } = mount({ onDelete: () => new Promise<void>(() => {}) })
    c.show(true); root.button('Pick documents').click(); await flush()
    setCompany('c2'); c.invalidate(); setCompany('c3'); c.invalidate()
    vi.useFakeTimers()
    root.button('Pick documents').click()
    await vi.advanceTimersByTimeAsync(4900)
    root.button('Pick documents').click() // busy: opens nothing
    setCompany('c4'); c.invalidate()
    root.button('Pick documents').click()
    await vi.advanceTimersByTimeAsync(4900)
    expect(server.log.filter(r => ['c3', 'c4'].includes(r.body?.companyId))).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(200)
    expect(server.log.filter(r => r.body?.companyId === 'c4')).toHaveLength(2)
    expect(server.log.filter(r => r.body?.companyId === 'c3')).toHaveLength(0)
    expect(c.size()).toBe(1)
  })

  it('and a new pick waits until the old company\'s selections are dropped', async () => {
    let dropped!: () => void
    const gate = new Promise<void>(r => { dropped = r })
    const { c, root, server, setCompany } = mount({ onDelete: () => gate })
    c.show(true); root.button('Pick documents').click(); await flush()
    setCompany('c2'); c.invalidate()
    root.button('Pick documents').click(); await flush()
    expect(server.log.filter(r => r.body?.companyId === 'c2')).toHaveLength(0)
    dropped(); await flush()
    expect(server.log.filter(r => r.body?.companyId === 'c2')).toHaveLength(2)
    expect(c.size()).toBe(1)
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

describe('uncertain answer (order 206 field)', () => {
  const answerCard = async (extra: Record<string, unknown>, lang: Parameters<typeof makeT>[0] = 'en') => {
    const { c, root } = mount({ t: makeT(lang), answer: (id: string) => ({ text: 'the line', citation: { documentId: id, line: 2 }, ...extra }) })
    c.show(true); root.button(makeT(lang)('knowledge.pick')).click(); await flush()
    ;(root.all().find(e => e.tag === 'input') as El).value = 'q'
    root.button(makeT(lang)('knowledge.ask')).click(); await flush()
    return root.byClass('knowledge-answers').children[0]
  }

  it.each(LOCALES)('%s: the mark stands between the line and its citation', async (lang) => {
    const card = await answerCard({ uncertain: true }, lang)
    expect(card.children.map(e => e.className || e.tag)).toEqual(['p', 'knowledge-uncertain', 'footer'])
    const mark = card.children[1].textContent
    expect(mark).toBe(makeT(lang)('knowledge.uncertain'))
    expect(mark).not.toBe('knowledge.uncertain')
    if (lang !== 'en') expect(mark).not.toBe(t('knowledge.uncertain'))
  })

  it.each([['no field (also an older server)', {}], ['false', { uncertain: false }], ['not a boolean', { uncertain: 'true' }]])(
    '%s: the card is as before', async (_, extra) => {
      const card = await answerCard(extra)
      expect(card.children.map(e => e.tag)).toEqual(['p', 'footer'])
      expect(card.all().map(e => e.textContent)).not.toContain(t('knowledge.uncertain'))
    })

  it('says it in the words of the order', () => {
    expect(t('knowledge.uncertain')).toBe('This line may not answer your question.')
  })
})
