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
import { MAX_PICKED_DOCUMENTS, nativeShowPicker, type ShowPicker } from './knowledge-picker'

type Opts = {
  cfg: Config
  t: Translator
  company: () => string
  mounted: () => boolean
  enabled?: () => boolean
  showPicker?: ShowPicker | null
  fetchImpl?: Parameters<typeof createKnowledgeSelectionHost>[0]['fetchImpl']
}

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
  const element = el('div', 'knowledge-controls')
  element.style.display = 'none'
  const pick = el('button'); pick.type = 'button'; pick.textContent = t('knowledge.pick')
  const query = el('input', 'company-input'); query.maxLength = 256; query.dir = 'auto'
  query.placeholder = t('knowledge.query'); query.setAttribute('aria-label', t('knowledge.query'))
  const ask = el('button'); ask.type = 'button'; ask.textContent = t('knowledge.ask')
  const status = el('div', 'composer-hint'); status.setAttribute('role', 'status')
  const list = el('div', 'knowledge-docs')
  const answers = el('div', 'knowledge-answers'); answers.setAttribute('aria-live', 'polite')
  element.append(pick, query, ask, status, list, answers)

  let host: ReturnType<typeof createKnowledgeSelectionHost> | null = null
  let hostCompany = ''
  let version = 0
  let busy = false
  const labels = new Map<string, number>()
  let counter = 0

  const say = (key: string) => { status.textContent = t(key) }
  const render = () => {
    list.replaceChildren()
    const ids = host?.ids() ?? []
    for (const id of [...labels.keys()]) if (!ids.includes(id)) labels.delete(id)
    for (const id of ids) {
      if (!labels.has(id)) labels.set(id, ++counter)
      const row = el('div', 'knowledge-doc')
      const name = el('span'); name.textContent = t('knowledge.doc', { n: labels.get(id)! })
      const stop = el('button'); stop.type = 'button'; stop.textContent = t('knowledge.remove')
      stop.disabled = busy
      stop.addEventListener('click', () => { void host?.revoke(id).then(render) })
      row.append(name, stop)
      list.append(row)
    }
    ask.disabled = busy || ids.length === 0
    pick.disabled = busy || !picker() || ids.length >= MAX_PICKED_DOCUMENTS
  }
  /** Company switch, logout, flag off: every reader and selection ends (visibility is show()'s). */
  const reset = () => {
    version++
    const old = host
    host = null; hostCompany = ''; busy = false
    labels.clear(); counter = 0; answers.replaceChildren()
    void old?.dispose()
    status.textContent = ''
    render()
  }
  /** Shows the control for the compare lane while the flag is on; off tears everything down. */
  const show = (visible: boolean) => {
    if (!visible || !enabled() || !o.mounted()) { reset(); element.style.display = 'none'; return }
    element.style.display = ''
    if (!picker()) say('knowledge.unavailable')
    render()
  }

  pick.addEventListener('click', () => {
    const companyId = o.company().trim()
    const showPicker = picker()
    if (!enabled() || !o.mounted() || busy || !showPicker) return
    if (!companyId) { say('knowledge.companyNeeded'); return }
    if (host && hostCompany !== companyId) reset()
    host ??= createKnowledgeSelectionHost({ cfg: o.cfg, companyId, showPicker, enabled, fetchImpl: o.fetchImpl })
    hostCompany = companyId
    const mine = host, v = version
    busy = true; render()
    // The picker opens synchronously inside this click (a user gesture).
    void mine.selectDocuments().then(out => {
      if (v !== version) return
      busy = false
      if (!out.length) say('knowledge.nonePicked'); else status.textContent = t('knowledge.privacy')
      render()
    }, () => { if (v === version) { busy = false; say('knowledge.nonePicked'); render() } })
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
      for (const id of h.ids()) {
        const parsed = parseCitedAnswer(await h.answer(id, q), id)
        if (v !== version) return
        if (!parsed) continue
        found++
        const card = el('blockquote', 'knowledge-answer')
        const text = el('p'); text.dir = 'auto'; text.textContent = parsed.text
        const cite = el('footer'); cite.textContent = `${t('knowledge.doc', { n: labels.get(id) ?? 0 })} · ${t('knowledge.line', { n: parsed.line })}`
        card.append(text, cite)
        answers.append(card)
      }
      if (v !== version) return
      busy = false
      if (found) status.textContent = ''; else say('knowledge.noAnswer')
      render()
    })().catch(() => { if (v === version) { busy = false; say('knowledge.noAnswer'); render() } })
  })

  return { element, show, invalidate: reset, size: () => host?.size() ?? 0 }
}
