// BRA-532/BRA-533 native file grant for the knowledge picker (webviews without
// showOpenFilePicker: macOS WKWebView, Linux WebKitGTK). The Tauri host opens
// the OS dialog for individual .txt/.md files and hands back opaque tokens plus
// display names; this adapter wraps each token as the file-handle shape the #185
// reader expects. For a folder the host lists the names of its text files and
// grants the ones the user ticks. No path ever reaches the webview, and every read goes back through the host's bounded reader (name, size, UTF-8).
import type { FolderPicker, Picked, PickedHandle, ShowPicker } from './knowledge-picker'

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
const NAME = /^[\w -]{1,100}\.(txt|md)$/i

function hostInvoke(scope: object): Invoke | null {
  const core = (scope as { __TAURI__?: { core?: { invoke?: Invoke } } }).__TAURI__?.core
  return core && typeof core.invoke === 'function' ? core.invoke.bind(core) : null
}

/**
 * Tokens this page still uses. Sent with every pick so the host can release the
 * rest: a reload empties this set, and its old tokens would otherwise fill the
 * host's four slots until they expire.
 */
const live = new Set<string>()

function handleFor(invoke: Invoke, token: string, name: string): PickedHandle {
  let released = false
  live.add(token)
  return {
    kind: 'file',
    name,
    // Granted only while the host still holds the token; never prompts again.
    queryPermission: async () => (released ? 'denied' : 'granted'),
    async getFile() {
      if (released) throw new Error('released')
      const text = await invoke('knowledge_read_file', { token })
      if (typeof text !== 'string') throw new Error('unavailable')
      return new File([text], name, { type: 'text/plain' })
    },
    release() {
      if (released) return
      released = true
      live.delete(token)
      void invoke('knowledge_release_file', { token }).catch(() => undefined)
    },
  } as PickedHandle
}

/** The host's answer: the granted files, and how many of the chosen ones it refused. */
function handlesFrom(invoke: Invoke, out: unknown): Picked {
  const handles: Picked = []
  const { files, refused } = (out ?? {}) as { files?: unknown; refused?: unknown }
  if (typeof refused === 'number' && refused > 0) handles.refused = refused
  for (const f of Array.isArray(files) ? files : []) {
    const r = f as { token?: unknown; name?: unknown }
    if (typeof r?.token !== 'string' || typeof r.name !== 'string' || !NAME.test(r.name)) continue
    handles.push(handleFor(invoke, r.token, r.name))
  }
  return handles
}

/** The host-native dialog, or null outside the Tauri webview. */
export function tauriShowPicker(scope: object = globalThis): ShowPicker | null {
  const invoke = hostInvoke(scope)
  if (!invoke) return null
  return async () => handlesFrom(invoke, await invoke('knowledge_pick_files', { keep: [...live] }))
}

/** The host's folder dialog, or null outside the Tauri webview. */
export function tauriFolderPicker(scope: object = globalThis): FolderPicker | null {
  const invoke = hostInvoke(scope)
  if (!invoke) return null
  return async () => {
    const out = await invoke('knowledge_open_folder', { keep: [...live] }) as { token?: unknown; files?: unknown; more?: unknown } | null
    if (!out) return null // cancelled
    if (typeof out.token !== 'string' || !Array.isArray(out.files)) throw new Error('unavailable')
    const token = out.token
    let open = true
    return {
      files: out.files.filter((f): f is string => typeof f === 'string' && NAME.test(f)),
      more: out.more === true,
      async choose(names) {
        if (!open) return []
        open = false // the host ends the list with this call as well
        return handlesFrom(invoke, await invoke('knowledge_choose_files', { token, names: [...names] }))
      },
      close() {
        if (!open) return
        open = false
        void invoke('knowledge_release_file', { token }).catch(() => undefined)
      },
    }
  }
}
