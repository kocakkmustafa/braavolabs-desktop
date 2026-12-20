// BRA-532 (SOH-11) desktop host composition for the platform document
// selection bridge. The desktop keeps the #185 reader (the picked handle); the
// server never receives a path or handle, only the text the reader just
// returned, on each request, and never reads a file itself. Platform contract
// (SOH-11 b, knowledge-selection-host): POST /knowledge/selections/grants
// {companyId, content} -> {grant}; POST /knowledge/selections
// {companyId, grant, content} -> {documentId}; POST
// /knowledge/selections/:id/answer {companyId, query, content}; DELETE
// /knowledge/selections/:id. The actor comes only from our session bearer.
//
// OFF by default and not wired into the UI. While OFF no picker opens and no
// request leaves. Any failure (reader null, server 404, session change)
// revokes the reader for good; nothing is retried or revived.
import { apiFetch, captureSession, isCurrentSession, type SessionSnapshot, type RequestOpts } from './client'
import type { Config } from './config'
import { pickKnowledgeDocuments, MAX_PICKED_DOCUMENTS, type KnowledgeReader, type ShowPicker } from './knowledge-picker'

export const KNOWLEDGE_SELECTION_ENABLED = false
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type Opts = {
  cfg: Config
  companyId: string
  showPicker: ShowPicker | null
  enabled?: () => boolean
  fetchImpl?: RequestOpts['fetchImpl']
  save?: RequestOpts['save']
}

export function createKnowledgeSelectionHost(o: Opts) {
  const enabled = o.enabled ?? (() => KNOWLEDGE_SELECTION_ENABLED)
  const picked = new Map<string, KnowledgeReader>()
  let owner: SessionSnapshot | null = null
  const call = (path: string, method: string, body?: unknown) =>
    apiFetch(path, { cfg: o.cfg, method, body, fetchImpl: o.fetchImpl, save: o.save })
  const alive = () => enabled() && (owner === null || isCurrentSession(o.cfg, owner))

  function revokeAll() {
    for (const r of picked.values()) r.revoke()
    picked.clear()
  }
  function drop(documentId: string) {
    picked.get(documentId)?.revoke()
    picked.delete(documentId)
  }

  /** Opens the native picker and grants only the files the user picked. */
  async function selectDocuments(): Promise<{ documentId: string }[]> {
    if (!enabled()) return []
    owner ??= captureSession(o.cfg)
    if (!alive()) { revokeAll(); return [] }
    const readers = await pickKnowledgeDocuments(o.showPicker)
    const out: { documentId: string }[] = []
    for (const reader of readers) {
      let documentId: string | null = null
      try {
        if (!alive() || picked.size >= MAX_PICKED_DOCUMENTS) throw new Error('refused')
        const first = await reader.read()
        if (first === null) throw new Error('unreadable')
        const g = await call('/knowledge/selections/grants', 'POST', { companyId: o.companyId, content: first })
        if (typeof g?.grant !== 'string') throw new Error('no grant')
        const again = await reader.read() // fresh bytes for the select request
        if (again === null) throw new Error('unreadable')
        const s = await call('/knowledge/selections', 'POST', { companyId: o.companyId, grant: g.grant, content: again })
        if (typeof s?.documentId !== 'string' || !UUID.test(s.documentId)) throw new Error('no selection')
        const id: string = s.documentId
        documentId = id
        if (!alive()) throw new Error('session changed')
        picked.set(id, reader)
        out.push({ documentId: id })
      } catch {
        reader.revoke()
        if (documentId) await call(`/knowledge/selections/${documentId}`, 'DELETE').catch(() => null)
      }
    }
    return out
  }

  /** Answers from one picked document. Null on any refusal; never revives. */
  async function answer(documentId: string, query: string): Promise<unknown | null> {
    const reader = picked.get(documentId)
    if (!enabled() || !reader || !UUID.test(documentId) || !query.trim()) return null
    if (!alive()) { revokeAll(); return null }
    try {
      const content = await reader.read()
      if (content === null) { await revoke(documentId); return null }
      return await call(`/knowledge/selections/${documentId}/answer`, 'POST', { companyId: o.companyId, query, content })
    } catch {
      // A 404 is a miss and a revocation alike; any failure ends this selection.
      drop(documentId)
      return null
    }
  }

  async function revoke(documentId: string) {
    const known = picked.has(documentId)
    drop(documentId)
    if (known && UUID.test(documentId)) await call(`/knowledge/selections/${documentId}`, 'DELETE').catch(() => null)
  }

  /** Logout, company switch or flag off: revoke every reader and selection. */
  async function dispose() {
    const ids = [...picked.keys()]
    revokeAll()
    await Promise.all(ids.map(id => call(`/knowledge/selections/${id}`, 'DELETE').catch(() => null)))
  }

  return { selectDocuments, answer, revoke, dispose, size: () => picked.size }
}
