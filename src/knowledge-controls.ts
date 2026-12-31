// BRA-533 (EK1-02) desktop: the compare-lane control that relays real local
// document readers to the cited private answer path. The picked handles stay
// here (#185 reader); the server only ever sees the text a reader just
// returned, per request, through the authenticated bridge (SOH-11 b). Mounted
// only while the KNOWLEDGE_SELECTION flag is ON (default OFF: nothing is built,
// no picker opens, no request leaves). Answers render as plain text.
import type { Config } from './config'
import type { Translator } from './i18n'
import {
  createKnowledgeSelectionHost, knowledgeSelectionEnabled, parseCitedAnswer,
} from './knowledge-selection-client'
import {
  MAX_PICKED_DOCUMENTS, nativeFolderPicker, nativeShowPicker, type FolderPicker, type PickedFolder, type ShowPicker,
} from './knowledge-picker'

type Opts = {
  cfg: Config
  t: Translator
  company: () => string
  mounted: () => boolean
  enabled?: () => boolean
  showPicker?: ShowPicker | null
  folderPicker?: FolderPicker | null
  fetchImpl?: Parameters<typeof createKnowledgeSelectionHost>[0]['fetchImpl']
}

/** How long a new pick waits for the server to drop the previous selections. */
const CLOSING_LIMIT_MS = 5000

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string) => {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  return e
}

export function createKnowledgeControls(o: Opts) {
  const { t } = o
  const enabled = o.enabled ?? knowledgeSelectionEnabled
  // Looked up when used: the webview may expose the picker only after startup.
  const picker = () => (o.showPicker === undefined ? nativeShowPicker() : o.showPicker)
  const folderPicker = () => (o.folderPicker === undefined ? nativeFolderPicker() : o.folderPicker)
  const element = el('div', 'knowledge-controls')
  element.style.display = 'none'
  const pick = el('button'); pick.type = 'button'; pick.textContent = t('knowledge.pick')
  const openFolder = el('button'); openFolder.type = 'button'; openFolder.textContent = t('knowledge.folder')
  const folderBox = el('div', 'knowledge-folder'); folderBox.setAttribute('role', 'group')
  const query = el('input', 'company-input'); query.maxLength = 256; query.dir = 'auto'
  query.placeholder = t('knowledge.query'); query.setAttribute('aria-label', t('knowledge.query'))
  const ask = el('button'); ask.type = 'button'; ask.textContent = t('knowledge.ask')
  const status = el('div', 'composer-hint'); status.setAttribute('role', 'status')
  // Always there while the control can send something: the text leaves this computer.
  const privacy = el('div', 'composer-hint knowledge-privacy'); privacy.textContent = t('knowledge.privacy')
  const list = el('div', 'knowledge-docs')
  const answers = el('div', 'knowledge-answers'); answers.setAttribute('aria-live', 'polite')
  element.append(privacy, pick, openFolder, query, ask, status, folderBox, list, answers)

  let host: ReturnType<typeof createKnowledgeSelectionHost> | null = null
  let hostCompany = ''
  let version = 0
  let busy = false
  let folder: PickedFolder | null = null
  let closing: Promise<unknown> = Promise.resolve()
  const labels = new Map<string, number>()
  let counter = 0

  const say = (...keys: string[]) => { status.textContent = keys.map(k => t(k)).join(' ') }
  const room = () => MAX_PICKED_DOCUMENTS - (host?.size() ?? 0)
  let refreshFolder = () => {}
  const closeFolder = () => { folder?.close(); folder = null; refreshFolder = () => {}; folderBox.replaceChildren(); folderBox.style.display = 'none' }
  closeFolder()
  const render = () => {
    list.replaceChildren()
    const ids = host?.ids() ?? []
    for (const id of [...labels.keys()]) if (!ids.includes(id)) labels.delete(id)
    for (const id of ids) {
      if (!labels.has(id)) labels.set(id, ++counter)
      const row = el('div', 'knowledge-doc')
      const label = el('span'); label.textContent = t('knowledge.doc', { n: labels.get(id)! })
      const name = el('bdi', 'knowledge-name'); name.textContent = host?.name(id) ?? ''
      const stop = el('button'); stop.type = 'button'; stop.textContent = t('knowledge.remove')
      stop.disabled = busy
      stop.addEventListener('click', () => { 
        const gone = host?.revoke(id).then(render)
        closing = Promise.all([closing, gone]) // the server frees the place only then
        render()
      })
      row.append(label, name, stop)
      list.append(row)
    }
    ask.disabled = busy || ids.length === 0
    pick.disabled = busy || !picker() || ids.length >= MAX_PICKED_DOCUMENTS
    openFolder.style.display = folderPicker() ? '' : 'none'
    openFolder.disabled = busy || !folderPicker() || ids.length >= MAX_PICKED_DOCUMENTS
    privacy.style.display = picker() || folderPicker() ? '' : 'none'
    refreshFolder()
  }
  /** Company switch, logout, flag off: every reader and selection ends (visibility is show()'s). */
  const reset = () => {
    version++
    const old = host
    host = null; hostCompany = ''; busy = false
    labels.clear(); counter = 0; answers.replaceChildren()
    if (old) closing = Promise.all([closing, old.dispose().then(old.settled).catch(() => undefined)])
    closeFolder()
    status.textContent = ''
    if (enabled() && !picker()) say('knowledge.unavailable')
    render()
  }
  /** Shows the control for the compare lane while the flag is on; off tears everything down. */
  const show = (visible: boolean) => {
    if (!visible || !enabled() || !o.mounted()) { reset(); element.style.display = 'none'; return }
    element.style.display = ''
    if (!host && !picker()) say('knowledge.unavailable')
    render()
  }

  /** The host for the company typed now, or null with the reason on screen. */
  const ready = () => {
    const companyId = o.company().trim()
    if (!enabled() || !o.mounted() || busy) return null
    if (!companyId) { say('knowledge.companyNeeded'); return null }
    if (host && hostCompany !== companyId) reset()
    host ??= createKnowledgeSelectionHost({ cfg: o.cfg, companyId, showPicker: null, enabled, fetchImpl: o.fetchImpl })
    hostCompany = companyId
    return host
  }
  /** Grants what `show` returns. Runs synchronously up to `show()`: a dialog needs the click. */
  const grant = (h: NonNullable<typeof host>, show: ShowPicker) => {
    const v = version
    busy = true; render()
    void h.selectDocuments(async () => {
      const handles = await show()
      // Selections of the previous company still count against the user's four until the server drops them.
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([closing, new Promise(done => { timer = setTimeout(done, CLOSING_LIMIT_MS) })])
      clearTimeout(timer)
      return handles
    }).then(out => {
      if (v !== version) return
      busy = false
      const problems = h.problems()
      say(...(problems.length ? problems.map(p => `knowledge.${p}`) : out.length ? [] : ['knowledge.nonePicked']))
      render()
    }, () => { if (v === version) { busy = false; say('knowledge.nonePicked'); render() } })
  }

  pick.addEventListener('click', () => {
    const showPicker = picker()
    if (!showPicker) return
    const h = ready()
    if (!h) return
    closeFolder()
    grant(h, showPicker)
  })

  const showFolder = (f: PickedFolder) => {
    folder = f
    const head = el('div', 'knowledge-folder-title')
    const files = el('div', 'knowledge-folder-files')
    const use = el('button'); use.type = 'button'; use.textContent = t('knowledge.folderUse')
    const close = el('button'); close.type = 'button'; close.textContent = t('knowledge.folderClose')
    const boxes = f.files.map(file => {
      const row = el('label', 'knowledge-folder-file')
      const box = el('input'); box.type = 'checkbox'
      const name = el('bdi'); name.textContent = file
      row.append(box, name)
      files.append(row)
      return { box, file }
    })
    const ticked = () => boxes.filter(b => b.box.checked)
    const limit = () => {
      const n = ticked().length
      head.textContent = t('knowledge.folderTitle', { n: room() })
      folderBox.setAttribute('aria-label', head.textContent)
      for (const b of boxes) b.box.disabled = !b.box.checked && n >= room()
      use.disabled = busy || n === 0 || n > room()
    }
    for (const b of boxes) b.box.addEventListener('change', limit)
    refreshFolder = limit
    limit()
    use.addEventListener('click', () => {
      const names = ticked().map(b => b.file)
      if (!names.length || names.length > room() || folder !== f) return
      const h = ready()
      // Another company was typed meanwhile: `ready` closed this list with the old host.
      if (!h || folder !== f) return
      folder = null // `choose` ends the list
      closeFolder()
      grant(h, () => f.choose(names))
      query.focus() // the button that had the focus is gone
    })
    close.addEventListener('click', () => { closeFolder(); say(); render(); (openFolder.disabled ? query : openFolder).focus() })
    folderBox.append(head, files, use, close)
    folderBox.style.display = ''
    folderBox.tabIndex = -1
    // Read out with its title; the next Tab is the first file. Not while the user is somewhere else by now.
    const at = document.activeElement
    if (!at || at === document.body || at === openFolder) folderBox.focus()
    say(...(f.more ? ['knowledge.folderMore'] : []))
  }

  openFolder.addEventListener('click', () => {
    const open = folderPicker()
    if (!open || !ready()) return
    closeFolder()
    const v = version
    busy = true; render()
    void open().then(f => {
      if (v !== version) { f?.close(); return }
      busy = false
      if (f?.files.length) showFolder(f)
      else if (f) { f.close(); say('knowledge.folderEmpty') }
      render()
    }, () => { if (v === version) { busy = false; say('knowledge.folderFailed'); render() } })
  })

  ask.addEventListener('click', () => {
    const q = query.value.trim()
    const h = host
    if (!enabled() || !o.mounted() || !h || busy) return
    if (!q || q.length > 256) { say('knowledge.queryNeeded'); return }
    const v = version
    busy = true; answers.replaceChildren(); render()
    void (async () => {
      let found = 0
      const problems = new Set<string>()
      const asked = h.size()
      for (const id of h.ids()) {
        const parsed = parseCitedAnswer(await h.answer(id, q), id)
        if (v !== version) return
        const now = h.problems()
        for (const p of now) problems.add(p)
        if (now.includes('limited')) break // the next document would be refused as well
        if (!parsed) continue
        found++
        const card = el('blockquote', 'knowledge-answer')
        const text = el('p'); text.dir = 'auto'; text.textContent = parsed.text
        const cite = el('footer'); cite.textContent = `${t('knowledge.doc', { n: labels.get(id) ?? 0 })} · ${t('knowledge.line', { n: parsed.line })}`
        card.append(text)
        if (parsed.uncertain) {
          const mark = el('div', 'knowledge-uncertain'); mark.textContent = t('knowledge.uncertain')
          card.append(mark)
        }
        card.append(cite)
        answers.append(card)
      }
      if (v !== version) return
      busy = false
      const notes = [...problems].map(p => `knowledge.${p}`)
      if (!found && !notes.length) notes.push('knowledge.noAnswer')
      // The server cannot tell a miss from an ended selection, so a miss ends it.
      if (h.size() < asked) notes.push('knowledge.released')
      say(...notes)
      render()
    })().catch(() => { if (v === version) { busy = false; say('knowledge.noAnswer'); render() } })
  })

  return { element, show, invalidate: reset, size: () => host?.size() ?? 0 }
}
