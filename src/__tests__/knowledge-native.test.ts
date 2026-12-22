import { describe, expect, it, vi } from 'vitest'
import { nativeFolderPicker, nativeShowPicker, pickKnowledgeDocuments } from '../knowledge-picker'
import { tauriFolderPicker, tauriShowPicker } from '../knowledge-native'

function host(files: Record<string, string>, picked: unknown) {
  const calls: Array<[string, unknown]> = []
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    calls.push([cmd, args])
    if (cmd === 'knowledge_pick_files') return { files: picked, refused: 0 }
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

describe('tauri native folder picker', () => {
  function folderHost(list: unknown, chosen: unknown = []) {
    const calls: Array<[string, unknown]> = []
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      calls.push([cmd, args])
      if (cmd === 'knowledge_open_folder') return list
      if (cmd === 'knowledge_choose_files') return { files: chosen, refused: 0 }
      if (cmd === 'knowledge_read_file') return `text of ${String(args?.token)}`
      return undefined
    })
    return { scope: { __TAURI__: { core: { invoke } } }, calls }
  }

  it('is absent outside the Tauri webview, null on cancel, an error on a malformed answer', async () => {
    expect(tauriFolderPicker({})).toBeNull()
    expect(await tauriFolderPicker(folderHost(null).scope)!()).toBeNull()
    await expect(tauriFolderPicker(folderHost({ files: ['a.md'] }).scope)!()).rejects.toThrow()
    await expect(tauriFolderPicker(folderHost({ token: 'f1', files: 'a.md' }).scope)!()).rejects.toThrow()
  })

  it('shows names only and turns the ticked ones into token readers, once', async () => {
    const h = folderHost({ token: 'f1', files: ['a.md', '../x.md', 7, 'b.txt'], more: true }, [{ token: 't1', name: 'b.txt' }])
    const folder = (await tauriFolderPicker(h.scope)!())!
    expect(folder.files).toEqual(['a.md', 'b.txt'])
    expect(folder.more).toBe(true)
    const [reader] = await pickKnowledgeDocuments(() => folder.choose(['b.txt']))
    expect(reader.name).toBe('b.txt')
    expect(await reader.read()).toBe('text of t1')
    expect(await folder.choose(['a.md'])).toEqual([])
    folder.close() // already ended: nothing to release
    expect(h.calls.map(([c, a]) => [c, a])).toEqual([
      ['knowledge_open_folder', { keep: expect.any(Array) }],
      ['knowledge_choose_files', { token: 'f1', names: ['b.txt'] }],
      ['knowledge_read_file', { token: 't1' }],
    ])
    reader.revoke()
  })

  it('closing the list releases it at the host, once', async () => {
    const h = folderHost({ token: 'f1', files: ['a.md'], more: false })
    const folder = (await tauriFolderPicker(h.scope)!())!
    folder.close(); folder.close()
    expect(await folder.choose(['a.md'])).toEqual([])
    expect(h.calls.slice(1)).toEqual([['knowledge_release_file', { token: 'f1' }]])
  })
})

it('passes on how many files the host refused, for a pick and for ticked files', async () => {
  const invoke = async (cmd: string) => cmd === 'knowledge_open_folder' ? { token: 'f', files: ['a.md'], more: false } : { files: [], refused: 2 }
  const scope = { __TAURI__: { core: { invoke } } }
  expect((await nativeShowPicker(scope)!()).refused).toBe(2)
  expect((await (await nativeFolderPicker(scope)!())!.choose(['a.md'])).refused).toBe(2)
})
