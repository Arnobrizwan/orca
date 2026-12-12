import { expect, it } from 'vitest'
import { createEditorTabsStore } from '../editor-slice-test-harness'
import { workspaceEditorFiles } from '../tabs/workspace-editor-files'

it('drops a heading anchor armed by an earlier link open so a later open does not jump', () => {
  const store = createEditorTabsStore()
  store.setState({ pendingMarkdownAnchor: { fileId: '/repo/docs/guide.md', anchor: 'install' } })

  store.getState().openFile({
    filePath: '/repo/docs/guide.md',
    relativePath: 'docs/guide.md',
    worktreeId: 'wt-1',
    language: 'markdown',
    mode: 'edit'
  })

  expect(store.getState().openFiles.map((file) => file.filePath)).toEqual(['/repo/docs/guide.md'])
  expect(store.getState().pendingMarkdownAnchor).toBeNull()
})

it('keeps a renamed editor attached to its placement when the file belongs to another worktree', () => {
  const store = createEditorTabsStore()
  const placement = 'folder:parent'
  store.setState({ activeWorktreeId: placement })
  store.getState().openFile(
    {
      filePath: '/repo/notes.txt',
      relativePath: 'notes.txt',
      worktreeId: 'wt-1',
      language: 'plaintext',
      mode: 'edit'
    },
    { placementWorkspaceId: placement, preview: false }
  )
  const [tab] = store.getState().unifiedTabsByWorktree[placement]

  expect(
    store.getState().rekeyOpenFilesForPathChange({
      rekeys: [
        {
          oldFileId: '/repo/notes.txt',
          newFileId: '/repo/renamed.txt',
          oldFilePath: '/repo/notes.txt',
          newFilePath: '/repo/renamed.txt',
          newRelativePath: 'renamed.txt'
        }
      ]
    })
  ).toEqual({ ok: true })

  const { openFiles, unifiedTabsByWorktree, tabBarOrderByWorktree } = store.getState()
  const placedTabs = unifiedTabsByWorktree[placement]
  expect(workspaceEditorFiles(openFiles, placedTabs)).toMatchObject([
    { id: '/repo/renamed.txt', filePath: '/repo/renamed.txt', worktreeId: 'wt-1' }
  ])
  expect(placedTabs).toMatchObject([{ id: tab.id, entityId: '/repo/renamed.txt' }])
  expect(tabBarOrderByWorktree[placement]).toEqual(['/repo/renamed.txt'])
})
