import { afterEach, expect, it, vi } from 'vitest'
import { createKnowledgeControls } from '../knowledge-controls'
import { makeT } from '../i18n'

// The whole desktop path with its real switch and its real default pickers: only
// the Tauri host commands and the server are played here. Nothing is injected.
class El {
  textContent = ''; className = ''; disabled = false; style: Record<string, string> = {}; value = ''; checked = false; type = ''
  children: El[] = []; handlers = new Map<string, () => unknown>()
  constructor(readonly tag: string) {}
  append(...c: El[]) { this.children.push(...c) }
  replaceChildren(...c: El[]) { this.children = c }
  focus() {}
  setAttribute() {}
  addEventListener(n: string, h: () => unknown) { this.handlers.set(n, h) }
  all(): El[] { return [this, ...this.children.flatMap(c => c.all())] }
  click(text: string) { this.all().find(e => e.tag === 'button' && e.textContent === text)!.handlers.get('click')!() }
}
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise(r => setTimeout(r, 0)) }
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

function setup() {
  const host: string[] = []
  const invoke = async (cmd: string, args: { token?: string; names?: string[] }) => {
    host.push(cmd)
    if (cmd === 'knowledge_pick_files') return { files: [{ token: 't1', name: 'plan.md' }], refused: 0 }
    if (cmd === 'knowledge_open_folder') return { token: 'f1', files: ['team.txt', 'other.txt'], more: false }
    if (cmd === 'knowledge_choose_files') return { files: args.names!.map(name => ({ token: `t-${name}`, name })), refused: 0 }
    if (cmd === 'knowledge_read_file') return args.token === 't1' ? 'plan\nbudget is ten' : 'team\nbudget owner is Ada'
    return undefined
  }
  vi.stubGlobal('__TAURI__', { core: { invoke } })
  vi.stubGlobal('document', { createElement: (tag: string) => new El(tag) })
  const docs = new Map<string, string>()
  const requests: string[] = []
  const fetchImpl = async (url: string, init: { method: string; body?: string }) => {
    const path = new URL(url).pathname.replace('/api/v1/memory/knowledge/selections', '')
    const body = init.body ? JSON.parse(init.body) as { content: string; query?: string } : undefined
    requests.push(`${init.method} ${path.replace(/[0-9a-f-]{36}/, ':id')} ${Object.keys(body ?? {}).join()}`)
    const reply = (status: number, json: unknown = {}) => ({ status, ok: status < 400, statusText: '', json: async () => json })
    if (path === '/grants') return reply(201, { grant: 'g'.repeat(43) })
    if (path === '') {
      const documentId = `00000000-0000-4000-8000-${String(docs.size + 1).padStart(12, '0')}`
      docs.set(documentId, body!.content)
      return reply(201, { documentId })
    }
    const id = path.split('/')[1]
    if (init.method === 'DELETE') { docs.delete(id); return reply(204) }
    const lines = docs.get(id) === body!.content ? body!.content.split('\n') : []
    const at = lines.findIndex(l => l.includes(body!.query!))
    return at < 0 ? reply(404) : reply(200, { text: lines[at], citation: { documentId: id, line: at + 1 } })
  }
  const controls = createKnowledgeControls({
    cfg: { apiUrl: 'https://api.test/api/v1', token: 'tok' } as never, t: makeT('en'), company: () => 'c1', mounted: () => true, fetchImpl: fetchImpl as never,
  })
  return { controls, root: controls.element as unknown as El, host, requests, docs }
}

it('switch on: a picked file and a ticked folder file both answer with their line, then everything is given back', async () => {
  vi.stubEnv('VITE_BRAAVO_KNOWLEDGE_SELECTION', '1')
  const { controls, root, host, requests, docs } = setup()
  controls.show(true)
  root.click('Pick documents'); await flush()
  root.click('Open folder'); await flush()
  const box = root.all().find(e => e.type === 'checkbox')!
  box.checked = true; box.handlers.get('change')!()
  root.click('Use selected files'); await flush()
  root.all().find(e => e.tag === 'input' && e.type !== 'checkbox')!.value = 'budget'
  root.click('Ask'); await flush()
  expect(root.all().filter(e => e.tag === 'blockquote').map(c => c.children.map(x => x.textContent))).toEqual([
    ['budget is ten', 'Document 1 · Line 2'], ['budget owner is Ada', 'Document 2 · Line 2']])
  expect(root.all().filter(e => e.className === 'knowledge-name').map(e => e.textContent)).toEqual(['plan.md', 'team.txt'])
  expect(new Set(requests)).toEqual(new Set([
    'POST /grants companyId,content', 'POST  companyId,grant,content', 'POST /:id/answer companyId,query,content']))
  controls.show(false); await flush()
  expect(docs.size).toBe(0)
  expect(host.filter(c => c === 'knowledge_release_file')).toHaveLength(2)
})

it('switch off, same host: hidden, no dialog, no request', async () => {
  const { controls, root, host, requests } = setup()
  controls.show(true)
  root.click('Pick documents'); root.click('Open folder'); await flush()
  expect(root.style.display).toBe('none')
  expect([...host, ...requests]).toEqual([])
})
