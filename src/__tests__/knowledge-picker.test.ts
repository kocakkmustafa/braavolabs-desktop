import { expect, it, vi } from 'vitest'
import { MAX_PICKED_DOCUMENTS, nativeShowPicker, pickKnowledgeDocuments } from '../knowledge-picker'

const file = (name: string, text = 'synthetic') => ({
  kind: 'file' as const,
  name,
  queryPermission: vi.fn(async (): Promise<PermissionState> => 'granted'),
  getFile: vi.fn(async () => new File([text], name)),
})

it('wraps only the picked files and skips directories and unsupported names', async () => {
  const dir = { kind: 'directory', name: 'docs' } as never
  const readers = await pickKnowledgeDocuments(async () => [file('a.md'), dir, file('../x.md'), file('b.txt'), file('c.pdf')])
  expect(readers).toHaveLength(2)
  expect(await readers[0].read()).toBe('synthetic')
})

it('caps picks, and cancel, errors or a missing dialog yield nothing', async () => {
  const many = Array.from({ length: 9 }, (_, i) => file(`n${i}.md`))
  expect(await pickKnowledgeDocuments(async () => many)).toHaveLength(MAX_PICKED_DOCUMENTS)
  expect(await pickKnowledgeDocuments(async () => { throw new DOMException('x', 'AbortError') })).toEqual([])
  expect(await pickKnowledgeDocuments(null)).toEqual([])
  expect(await pickKnowledgeDocuments((async () => 'nope') as never)).toEqual([])
})

it('uses the webview dialog with file-only options and never enumerates', async () => {
  const show = vi.fn(async () => [file('a.md')])
  const scope = { showOpenFilePicker: show }
  const picker = nativeShowPicker(scope)!
  await picker()
  const opts = (show.mock.calls[0] as unknown as [Record<string, unknown>])[0]
  expect(opts.multiple).toBe(true)
  expect(opts.excludeAcceptAllOption).toBe(true)
  expect(opts).not.toHaveProperty('startIn')
  expect(nativeShowPicker({})).toBeNull()
})
