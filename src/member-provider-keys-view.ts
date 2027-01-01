// EKP-03 b: the "your own key for a team" block of the Keys settings page.
// Mounted only while the client flag is ON. The key lives in a password input
// until the request is sent; it is cleared at once (success or failure), on
// team/provider change, and when settings close. Nothing is written anywhere.
import { listCompanies, isCurrentSession, captureSession, type RequestOpts } from './client'
import type { Config } from './config'
import { getLocale, makeT } from './i18n'
import {
  createMemberProviderKeys, MEMBER_PROVIDERS, MemberKeyError, memberKeyMessage, validMemberKey,
  type MemberProvider,
} from './member-provider-keys'

type Deps = { cfg: Config; fetchImpl?: RequestOpts['fetchImpl']; enabled?: () => boolean }

export function mountMemberProviderKeys(d: Deps) {
  const api = createMemberProviderKeys({ cfg: d.cfg, fetchImpl: d.fetchImpl, enabled: d.enabled })
  const owner = captureSession(d.cfg)
  const t = makeT(getLocale())
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
    const n = document.createElement(tag)
    if (cls) n.className = cls
    if (text !== undefined) n.textContent = text
    return n
  }
  const root = el('div', 'sheet-sec member-keys')
  root.append(el('div', 'set-row-title', t('memberKeys.title')))
  root.append(el('div', 'set-row-sub', t('memberKeys.intro')))

  const team = el('select'); team.setAttribute('aria-label', t('memberKeys.team'))
  const provider = el('select'); provider.setAttribute('aria-label', t('memberKeys.provider'))
  for (const p of MEMBER_PROVIDERS) { const o = el('option', undefined, p); o.value = p; provider.append(o) }
  const input = el('input'); input.type = 'password'; input.autocomplete = 'off'; input.spellcheck = false
  input.setAttribute('aria-label', t('memberKeys.apiKey'))
  input.setAttribute('data-1p-ignore', 'true')
  const save = el('button', undefined, t('memberKeys.save')); save.type = 'button'
  const del = el('button', undefined, t('memberKeys.delete')); del.type = 'button'
  const registered = el('div', 'set-row-sub')
  const status = el('div', 'set-row-sub'); status.setAttribute('role', 'status')
  const row = el('div', 'set-row-ctl'); row.append(team, provider, input, save, del)
  root.append(row, registered, status)

  let busy = false
  const clearSecret = () => { input.value = '' }
  const say = (k: Parameters<typeof memberKeyMessage>[0]) => { status.textContent = memberKeyMessage(k) }
  const current = () => isCurrentSession(d.cfg, owner)
  const fail = (e: unknown) => say(e instanceof MemberKeyError ? e.code : 'failed')

  async function refresh() {
    registered.textContent = ''
    const asked = team.value
    if (!asked) return
    try {
      const have = await api.list(asked)
      if (!current() || team.value !== asked) return
      registered.textContent = have.length ? t('memberKeys.registered', { providers: have.join(', ') }) : t('memberKeys.none')
    } catch (e) { if (current()) fail(e) }
  }
  async function act(kind: 'set' | 'remove') {
    if (busy || !team.value) return
    const key = input.value
    if (kind === 'set' && !validMemberKey(key)) { clearSecret(); say('invalid'); return }
    busy = true; save.disabled = del.disabled = true; status.textContent = ''
    clearSecret() // the value is held only in this local until the request is sent
    try {
      if (kind === 'set') await api.set(team.value, provider.value as MemberProvider, key)
      else await api.remove(team.value, provider.value as MemberProvider)
      if (current()) say(kind === 'set' ? 'saved' : 'removed')
    } catch (e) { if (current()) fail(e) }
    finally { busy = false; save.disabled = del.disabled = false }
    if (current()) await refresh()
  }
  save.addEventListener('click', () => void act('set'))
  del.addEventListener('click', () => void act('remove'))
  team.addEventListener('change', () => { clearSecret(); status.textContent = ''; void refresh() })
  provider.addEventListener('change', () => { clearSecret(); status.textContent = '' })

  void (async () => {
    try {
      const rows = await listCompanies(d.cfg, { fetchImpl: d.fetchImpl })
      if (!current()) return
      for (const c of Array.isArray(rows) ? rows : []) {
        if (c && typeof c.id === 'string' && typeof c.name === 'string') { const o = el('option', undefined, c.name); o.value = c.id; team.append(o) }
      }
      await refresh()
    } catch { if (current()) say('failed') }
  })()

  return { element: root, clearSecret }
}
