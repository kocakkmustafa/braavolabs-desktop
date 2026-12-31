// BRA-532 (SOH-11) desktop host composition for the platform document
// selection bridge. The desktop keeps the #185 reader (the picked handle); the
// server never receives a path or handle, only the text the reader just
// returned, on each request, and never reads a file itself. Platform contract
// (SOH-11 b, knowledge-selection-host): POST /memory/knowledge/selections/grants
// {companyId, content} -> {grant}; POST /memory/knowledge/selections
// {companyId, grant, content} -> {documentId}; POST
// /memory/knowledge/selections/:id/answer {companyId, query, content}; DELETE
// /memory/knowledge/selections/:id. The actor comes only from our session bearer.
//
// OFF by default and not wired into the UI. While OFF no picker opens and no
// request leaves. Any failure (reader null, server 404, session change)
// revokes the reader for good; nothing is retried or revived.
import { ApiError, apiFetch, captureSession, isCurrentSession, type SessionSnapshot, type RequestOpts } from './client'
import type { Config } from './config'
import { pickKnowledgeDocuments, MAX_PICKED_DOCUMENTS, type KnowledgeReader, type ShowPicker } from './knowledge-picker'

export const KNOWLEDGE_SELECTION_ENABLED = false
/** Build-time opt-in for local verification only; the shipped default stays OFF. */
export const knowledgeSelectionEnabled = () =>
  KNOWLEDGE_SELECTION_ENABLED || import.meta.env.VITE_BRAAVO_KNOWLEDGE_SELECTION === '1'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type CitedAnswer = { text: string; documentId: string; line: number; uncertain?: true }

/** The platform answer is {text, citation:{documentId,line}} for the asked document; anything else is a miss.
 *  `uncertain: true` beside `text` says that the line may not answer the question; a server that predates it never sends it. */
export function parseCitedAnswer(raw: unknown, documentId: string): CitedAnswer | null {
  const r = raw as { text?: unknown; uncertain?: unknown; citation?: { documentId?: unknown; line?: unknown } } | null
  if (!r || typeof r.text !== 'string' || !r.text.trim() || r.text.length > 65536) return null
  const c = r.citation
  if (!c || c.documentId !== documentId || typeof c.line !== 'number' || !Number.isInteger(c.line) || c.line < 1) return null
  return { text: r.text, documentId, line: c.line, ...(r.uncertain === true ? { uncertain: true as const } : {}) }
}

/** Why the last pick or question did not work for every file; a plain miss is none of these. */
export type KnowledgeProblem = 'refused' | 'limited' | 'denied' | 'full' | 'failed'

type Opts = {
  cfg: Config
  companyId: string
  showPicker: ShowPicker | null
  enabled?: () => boolean
  fetchImpl?: RequestOpts['fetchImpl']
  save?: RequestOpts['save']
}

/** A file that is not used: it cannot be read, or four are already in use. */
class Unreadable extends Error {}

export function createKnowledgeSelectionHost(o: Opts) {
  const enabled = o.enabled ?? (() => KNOWLEDGE_SELECTION_ENABLED)
  const picked = new Map<string, KnowledgeReader>()
  // Picked but not selected yet: revoked with the rest, so their host tokens do not hold slots.
  const opening = new Set<KnowledgeReader>()
  let owner: SessionSnapshot | null = null
  let disposed = false
  let pending = 0
  const problems = new Set<KnowledgeProblem>()
  const sending = new Set<Promise<unknown>>()
  // Checked synchronously right before every send (same tick as apiFetch's own
  // session capture), so content read for one session never goes out under
  // another. A flag turned off or a disposed host revokes everything for good.
  const alive = () => {
    const ok = !disposed && enabled() && (owner === null || isCurrentSession(o.cfg, owner))
    if (!ok) revokeAll()
    return ok
  }
  const call = async (path: string, method: string, body?: unknown) => {
    if (!alive()) throw new Error('refused')
    return apiFetch(path, { cfg: o.cfg, method, body, fetchImpl: o.fetchImpl, save: o.save })
  }
  // Cleanup deletes carry no content and are sent even when the host is dead.
  // After a session change nothing is sent: the old user cannot be
  // authenticated any more, so the server drops that selection by TTL (30 min).
  const cleanup = (id: string) =>
    owner && !isCurrentSession(o.cfg, owner) ? Promise.resolve(null) : apiFetch(`/memory/knowledge/selections/${id}`, { cfg: o.cfg, method: 'DELETE', fetchImpl: o.fetchImpl, save: o.save }).catch(() => null)

  /** 404 after the grant: the server still counts four selections (of a page before a reload, or another computer).
   *  403/404 on a pick: this user may not use this company (or its id is wrong). Anything unknown did not go through. */
  const note = (e: unknown, granted = false) => {
    const status = e instanceof ApiError ? e.status : 0
    problems.add(e instanceof Unreadable ? 'refused' : status === 429 ? 'limited' : status === 404 && granted ? 'full' : status === 403 || status === 404 ? 'denied' : 'failed')
  }

  const cleanups = new Set<Promise<unknown>>()
  // Revokes every reader and asks the server to drop its selections (no
  // content is sent; under another session the id is simply a 404).
  const track = (id: string) => {
    const c: Promise<unknown> = cleanup(id).finally(() => cleanups.delete(c))
    cleanups.add(c)
    return c
  }
  function revokeAll() {
    for (const r of opening) r.revoke()
    opening.clear()
    for (const [id, r] of picked) {
      r.revoke()
      void track(id)
    }
    picked.clear()
  }
  function drop(documentId: string) {
    picked.get(documentId)?.revoke()
    picked.delete(documentId)
  }

  /** Opens the native picker (or takes the files ticked in a folder) and grants only the files the user picked. */
  async function selectDocuments(show: ShowPicker | null = o.showPicker): Promise<{ documentId: string }[]> {
    if (disposed || !enabled()) return []
    // A new sign-in is a new user action: the old session's readers end, then a fresh owner is captured.
    if (owner && !isCurrentSession(o.cfg, owner)) { revokeAll(); owner = null }
    owner ??= captureSession(o.cfg)
    if (!alive()) { revokeAll(); return [] }
    const mine = owner // a dialog opened under one session never grants under the next
    problems.clear()
    const readers = await pickKnowledgeDocuments(show, () => problems.add('refused'))
    const sent = grantAll(readers, mine)
    sending.add(sent)
    return sent.finally(() => sending.delete(sent))
  }
  async function grantAll(readers: KnowledgeReader[], mine: SessionSnapshot) {
    for (const reader of readers) opening.add(reader)
    const out: { documentId: string }[] = []
    for (const reader of readers) {
      let documentId: string | null = null
      let reserved = false
      let granted = false
      try {
        if (!alive() || owner !== mine) throw new Error('refused')
        if (picked.size + pending >= MAX_PICKED_DOCUMENTS) throw new Unreadable()
        pending++
        reserved = true
        const first = await reader.read()
        if (first === null) throw new Unreadable()
        const g = await call('/memory/knowledge/selections/grants', 'POST', { companyId: o.companyId, content: first })
        if (typeof g?.grant !== 'string') throw new Error('no grant')
        granted = true
        const again = await reader.read() // fresh bytes for the select request
        if (again === null) throw new Unreadable()
        const s = await call('/memory/knowledge/selections', 'POST', { companyId: o.companyId, grant: g.grant, content: again })
        if (typeof s?.documentId !== 'string' || !UUID.test(s.documentId)) throw new Error('no selection')
        const id: string = s.documentId
        documentId = id
        if (!alive() || reader.signal.aborted) throw new Error('session changed')
        picked.get(id)?.revoke()
        picked.set(id, reader)
        out.push({ documentId: id })
      } catch (e) {
        note(e, granted)
        reader.revoke()
        if (documentId) await track(documentId)
      } finally {
        opening.delete(reader)
        if (reserved) pending--
      }
    }
    return out.filter(x => picked.has(x.documentId))
  }

  /** Answers from one picked document. Null on any refusal; never revives. */
  async function answer(documentId: string, query: string): Promise<unknown | null> {
    problems.clear()
    const reader = picked.get(documentId)
    if (!reader || !UUID.test(documentId) || !query.trim() || query.length > 256) return null
    if (!alive()) { problems.add('failed'); return null }
    try {
      const content = await reader.read()
      if (content === null) { note(new Unreadable()); await revoke(documentId); return null }
      // Removed or revoked while the read was in flight: the text must not leave.
      if (picked.get(documentId) !== reader || reader.signal.aborted) return null
      return await call(`/memory/knowledge/selections/${documentId}/answer`, 'POST', { companyId: o.companyId, query, content })
    } catch (e) {
      // A rate limit is neither a miss nor a revocation: keep the selection.
      const miss = e instanceof ApiError && e.status === 404
      if (!miss) note(e)
      if (problems.has('limited')) return null
      // A 404 is a miss and a revocation alike (the server cannot tell them
      // apart for us); any failure ends this selection locally and asks the
      // server to free its slot too, so no orphan holds the per-user cap.
      drop(documentId)
      await track(documentId)
      return null
    }
  }

  async function revoke(documentId: string) {
    const known = picked.has(documentId)
    drop(documentId)
    if (known && UUID.test(documentId)) await track(documentId)
  }

  /** Logout, company switch or flag off: revoke every reader and selection. */
  async function dispose() {
    disposed = true
    revokeAll()
    await Promise.all([...cleanups])
  }

  return {
    selectDocuments, answer, revoke, dispose,
    /** After dispose: until requests on their way are answered; a selection they still got is dropped there. */
    settled: () => Promise.all([...sending]),
    size: () => picked.size, ids: () => [...picked.keys()],
    /** File name for the screen only; it is never sent. */
    name: (documentId: string) => picked.get(documentId)?.name ?? '',
    /** What went wrong in the last pick or question. */
    problems: () => [...problems],
  }
}
