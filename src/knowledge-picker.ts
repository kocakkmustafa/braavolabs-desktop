// BRA-532 (SOH-11) native document picker for trusted knowledge selection.
// The user picks individual files in the OS dialog; only those picked handles
// become readers (#185 selectKnowledgeDocument). Nothing is enumerated, no path
// is read or stored, and a directory handle is refused (folder traversal is out
// of scope). The picker must run from a user gesture; callers pass it in.
import { selectKnowledgeDocument } from './knowledge-source'
import { tauriShowPicker } from './knowledge-native'

export const MAX_PICKED_DOCUMENTS = 4

export type PickedHandle = Parameters<typeof selectKnowledgeDocument>[0] & { kind: string; release?: () => void }
export type ShowPicker = () => Promise<readonly PickedHandle[]>
export type KnowledgeReader = ReturnType<typeof selectKnowledgeDocument>

const OPTIONS = {
  multiple: true,
  excludeAcceptAllOption: true,
  types: [{ description: 'Text and Markdown', accept: { 'text/plain': ['.txt'], 'text/markdown': ['.md'] } }],
}

/** Host-native (Tauri) dialog first: the webview picker may be missing or yield handles we cannot bound. */
export function nativeShowPicker(scope: object = globalThis): ShowPicker | null {
  return tauriShowPicker(scope) ?? webviewShowPicker(scope)
}

/** The webview's own open-file dialog, or null where it does not exist. */
export function webviewShowPicker(scope: object = globalThis): ShowPicker | null {
  type S = { showOpenFilePicker?: (o: typeof OPTIONS) => Promise<PickedHandle[]> }
  if (typeof (scope as S).showOpenFilePicker !== 'function') return null
  // Resolved at call time, from the gesture that opens the dialog.
  return () => (scope as S).showOpenFilePicker!(OPTIONS)
}

/** Readers for exactly the files the user picked; cancel or error yields none. */
export async function pickKnowledgeDocuments(show: ShowPicker | null): Promise<KnowledgeReader[]> {
  if (!show) return []
  let handles: readonly PickedHandle[]
  try { handles = await show() } catch { return [] } // cancel (AbortError) or no permission
  const readers: KnowledgeReader[] = []
  for (const handle of Array.isArray(handles) ? handles : []) {
    // Frees the host's file token (native grant); the webview's own handle needs nothing.
    const release = () => { try { handle?.release?.() } catch { /* already gone */ } }
    if (readers.length >= MAX_PICKED_DOCUMENTS || handle?.kind !== 'file') { release(); continue }
    try {
      const reader = selectKnowledgeDocument(handle)
      reader.signal.addEventListener('abort', release, { once: true })
      readers.push(reader)
    } catch { release() } // unsupported name
  }
  return readers
}
