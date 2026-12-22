import { describe, expect, it, vi } from 'vitest'
import { nativeShowPicker, pickKnowledgeDocuments } from '../knowledge-picker'
import { tauriShowPicker } from '../knowledge-native'

function host(files: Record<string, string>, picked: unknown) {
  const calls: Array<[string, unknown]> = []
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    calls.push([cmd, args])
    if (cmd === 'knowledge_pick_files') return picked
    if (cmd === 'knowledge_read_file') return files[String(args?.token)] ?? Promise.reject(new Error('gone'))
    return undefined
  })
  return { scope: { __TAURI__: { core: { invoke } } }, calls, invoke }
}

describe('tauri native knowledge picker', () => {
  it('is absent outside the Tauri webview', () => {
    expect(tauriShowPicker({})).toBeNull()
    expect(nativeShowPicker({})).toBeNull()
  })

  it('wins over the webview picker and hands out readers for tokens only', async () => {
    const h = host({ t1: 'alpha\nbeta' }, [{ token: 't1', name: 'Notes 1.md' }])
    const web = vi.fn()
    const picker = nativeShowPicker({ ...h.scope, showOpenFilePicker: web })!
    const readers = await pickKnowledgeDocuments(picker)
    expect(web).not.toHaveBeenCalled()
    expect(readers).toHaveLength(1)
    expect(await readers[0].read()).toBe('alpha\nbeta')
    // The webview only ever names a token, never a path.
    expect(h.calls.map(([c, a]) => [c, Object.keys((a as object) ?? {})])).toEqual([
      ['knowledge_pick_files', ['keep']],
      ['knowledge_read_file', ['token']],
    ])
    readers[0].revoke()
  })

  it('names only the tokens still in use at each pick; a reloaded page names none', async () => {
    const keeps = (h: ReturnType<typeof host>) =>
      h.calls.filter(([c]) => c === 'knowledge_pick_files').map(([, a]) => (a as { keep: string[] }).keep)
    const h = host({ k1: 'a', k2: 'b' }, [{ token: 'k1', name: 'a.txt' }, { token: 'k2', name: 'b.txt' }])
    vi.resetModules()
    const page = await import('../knowledge-picker')
    const [first] = await page.pickKnowledgeDocuments(page.nativeShowPicker(h.scope))
    first.revoke()
    await page.pickKnowledgeDocuments(page.nativeShowPicker(h.scope))
    expect(keeps(h)).toEqual([[], ['k2']])
    vi.resetModules() // the reload: fresh module state
    const reloaded = await import('../knowledge-picker')
    await reloaded.pickKnowledgeDocuments(reloaded.nativeShowPicker(h.scope))
    expect(keeps(h)[2]).toEqual([])
  })

  it('drops malformed entries and unsupported names; caps at four', async () => {
    const files = Object.fromEntries([1, 2, 3, 4, 5].map(i => [`t${i}`, 'x']))
    const picked = [
      { token: 't1', name: 'a.txt' }, { token: 't2', name: '../evil.txt' }, { token: 7, name: 'b.txt' },
      { token: 't3', name: 'c.pdf' }, null, { token: 't4', name: 'd.md' }, { token: 't5', name: 'e.md' },
      { token: 't6', name: 'f.md' }, { token: 't7', name: 'g.md' },
    ]
    const h = host(files, picked)
    const readers = await pickKnowledgeDocuments(tauriShowPicker(h.scope))
    expect(readers).toHaveLength(4) // t1, t4, t5, t6; t7 is over the cap and its token goes back
    expect(h.calls.filter(([c]) => c === 'knowledge_release_file')).toEqual([['knowledge_release_file', { token: 't7' }]])
  })

  it('cancel, host error or a non-list answer yields no reader', async () => {
    expect(await pickKnowledgeDocuments(tauriShowPicker(host({}, []).scope))).toEqual([])
    expect(await pickKnowledgeDocuments(tauriShowPicker(host({}, 'nope').scope))).toEqual([])
    const bad = { __TAURI__: { core: { invoke: async () => { throw new Error('x') } } } }
    expect(await pickKnowledgeDocuments(tauriShowPicker(bad))).toEqual([])
  })

  it('revoking a reader releases the host token and ends reading for good', async () => {
    const h = host({ t1: 'text' }, [{ token: 't1', name: 'a.txt' }])
    const [reader] = await pickKnowledgeDocuments(tauriShowPicker(h.scope))
    expect(await reader.read()).toBe('text')
    reader.revoke()
    expect(h.calls.filter(([c]) => c === 'knowledge_release_file')).toEqual([['knowledge_release_file', { token: 't1' }]])
    expect(await reader.read()).toBeNull()
    expect(h.calls.filter(([c]) => c === 'knowledge_read_file')).toHaveLength(1)
  })

  it('a host read failure is a null read (reader revoked, token released)', async () => {
    const h = host({}, [{ token: 'gone', name: 'a.txt' }])
    const [reader] = await pickKnowledgeDocuments(tauriShowPicker(h.scope))
    expect(await reader.read()).toBeNull()
    expect(h.calls.some(([c]) => c === 'knowledge_release_file')).toBe(true)
  })

  it('text over 64 KiB is refused by the client reader even if the host sent it', async () => {
    const h = host({ t1: 'x'.repeat(65537) }, [{ token: 't1', name: 'a.txt' }])
    const [reader] = await pickKnowledgeDocuments(tauriShowPicker(h.scope))
    expect(await reader.read()).toBeNull()
  })
})
