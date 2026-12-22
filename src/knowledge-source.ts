// Internal adapter only. A caller must supply a single explicitly picked
// handle. Never reopen by path or request permission during retrieval.
type DocumentHandle = {
  kind: 'file'
  name: string
  queryPermission(): Promise<PermissionState>
  getFile(): Promise<File>
}

export function selectKnowledgeDocument(handle: DocumentHandle) {
  const name = handle.name
  if (handle.kind !== 'file' || !/^[\w -]{1,100}\.(txt|md)$/i.test(name)) {
    throw new Error('Unsupported knowledge document')
  }
  const controller = new AbortController()
  const revoke = () => controller.abort()
  const { signal } = controller

  async function permitted() {
    return !signal.aborted && await handle.queryPermission() === 'granted'
      && !signal.aborted && handle.name === name
  }

  async function read() {
    try {
      if (await permitted()) {
        const file = await handle.getFile()
        if (file.name === name && file.size > 0 && file.size <= 65536) {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
          if (text.trim() && !text.includes('\0') && await permitted() && !signal.aborted) {
            return text
          }
        }
      }
    } catch {
      // No path, native exception or previously indexed content on failure.
    }
    revoke()
    return null
  }

  return { name, read, revoke, signal }
}
