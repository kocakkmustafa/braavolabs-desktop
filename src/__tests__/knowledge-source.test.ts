import { expect, it, vi } from 'vitest'
import { selectKnowledgeDocument } from '../knowledge-source'

function fixture(content: string | Uint8Array<ArrayBuffer> = 'synthetic') {
  return {
    kind: 'file' as const,
    name: 'note.md',
    queryPermission: vi.fn(async (): Promise<PermissionState> => 'granted'),
    getFile: vi.fn(async () => new File([content], 'note.md')),
  }
}

it('reads fresh bytes from only the selected document and permanently cancels on denial', async () => {
  const handle = fixture()
  const doc = selectKnowledgeDocument(handle)
  expect(await doc.read()).toBe('synthetic')
  handle.getFile.mockResolvedValueOnce(new File(['changed'], handle.name))
  expect(await doc.read()).toBe('changed')
  handle.queryPermission.mockResolvedValueOnce('prompt')
  expect(await doc.read()).toBeNull()
  expect(doc.signal.aborted).toBe(true)
  expect(await doc.read()).toBeNull()
  expect(handle.getFile).toHaveBeenCalledTimes(2)
})

it('drops pending reads on revoke or permission loss', async () => {
  const handle = fixture()
  const doc = selectKnowledgeDocument(handle)
  handle.getFile.mockImplementationOnce(async () => {
    doc.revoke()
    return new File(['late'], handle.name)
  })
  expect(await doc.read()).toBeNull()
  handle.queryPermission.mockResolvedValueOnce('granted').mockResolvedValueOnce('denied')
  expect(await selectKnowledgeDocument(handle).read()).toBeNull()
})

it('rejects paths, invalid text, mismatches and native errors', async () => {
  expect(() => selectKnowledgeDocument({ ...fixture(), name: '../note.md' })).toThrow()
  for (const data of ['', '\0', new Uint8Array([255]), 'x'.repeat(65537)]) {
    expect(await selectKnowledgeDocument(fixture(data)).read()).toBeNull()
  }
  const handle = fixture()
  handle.getFile.mockResolvedValueOnce(new File(['synthetic'], 'other.md'))
  expect(await selectKnowledgeDocument(handle).read()).toBeNull()
  handle.getFile.mockRejectedValueOnce(new Error('gone'))
  expect(await selectKnowledgeDocument(handle).read()).toBeNull()
})
