// BRA-532 (SOH-11) native document picker for trusted knowledge selection.
// The user picks individual files in the OS dialog; only those picked handles
// become readers (#185 selectKnowledgeDocument). Nothing is enumerated, no path
// is read or stored, and a directory handle is refused. A whole folder goes only
// through the Tauri host: it lists the names directly in the folder the user
// picked, and the files the user ticks become the same single-file handles.
// A picker must run from a user gesture; callers pass it in.
import { selectKnowledgeDocument } from './knowledge-source'
import { tauriFolderPicker, tauriShowPicker } from './knowledge-native'

export const MAX_PICKED_DOCUMENTS = 4

export type PickedHandle = Parameters<typeof selectKnowledgeDocument>[0] & { kind: string; release?: () => void }
/** The picked files; `refused` counts the chosen files the host did not grant. */
export type Picked = PickedHandle[] & { refused?: number }
export type ShowPicker = () => Promise<readonly PickedHandle[] & { refused?: number }>
/** A folder the user picked: names only. `choose` or `close` ends the list. */
export type PickedFolder = {
  files: readonly string[]
  /** The folder may hold further files that are not listed. */
  more: boolean
  choose: (names: readonly string[]) => ReturnType<ShowPicker>
  close: () => void
}
/** Null when the user cancels; rejects when the folder cannot be read. */
export type FolderPicker = () => Promise<PickedFolder | null>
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

/** The host's folder dialog, or null outside the Tauri webview (no fallback). */
export const nativeFolderPicker = (scope: object = globalThis): FolderPicker | null => tauriFolderPicker(scope)

/** The webview's own open-file dialog, or null where it does not exist. */
export function webviewShowPicker(scope: object = globalThis): ShowPicker | null {
  type S = { showOpenFilePicker?: (o: typeof OPTIONS) => Promise<PickedHandle[]> }
  if (typeof (scope as S).showOpenFilePicker !== 'function') return null
  // Resolved at call time, from the gesture that opens the dialog.
  return () => (scope as S).showOpenFilePicker!(OPTIONS)
}

/** Readers for exactly the files the user picked; cancel or error yields none. `onRefused` hears how many picked files cannot be used. */
export async function pickKnowledgeDocuments(show: ShowPicker | null, onRefused?: (n: number) => void): Promise<KnowledgeReader[]> {
  if (!show) return []
  let handles: Awaited<ReturnType<ShowPicker>>
  try { handles = await show() } catch (e) {
    // Only an AbortError is a cancel; the host ends a stalled drive or an expired folder list with an error.
    if ((e as { name?: unknown } | null)?.name !== 'AbortError') onRefused?.(1)
    return []
  }
  const readers: KnowledgeReader[] = []
  let refused = handles?.refused ?? 0
  for (const handle of Array.isArray(handles) ? handles : []) {
    // Frees the host's file token (native grant); the webview's own handle needs nothing.
    const release = () => { try { handle?.release?.() } catch { /* already gone */ } }
    if (readers.length >= MAX_PICKED_DOCUMENTS || handle?.kind !== 'file') { release(); refused++; continue }
    try {
      const reader = selectKnowledgeDocument(handle)
      reader.signal.addEventListener('abort', release, { once: true })
      readers.push(reader)
    } catch { release(); refused++ } // unsupported name
  }
  if (refused) onRefused?.(refused)
  return readers
}
