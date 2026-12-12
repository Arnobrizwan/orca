import type * as FsPromises from 'node:fs/promises'
import { expect, it, vi } from 'vitest'
import type { GitExecOptions } from '../../command-runner/git-exec-options'
import { bulkDiscardChanges, discardChanges } from './discard-changes'

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof FsPromises>()),
  lstat: async (file: string) => {
    if (
      file !== '//wsl.localhost/Ubuntu/home/user/repo/example/notes\uF03F.md' &&
      file !== '//wsl.localhost/Ubuntu/home/user/repo/example/notes\uF05Cdraft.md'
    ) {
      throw new Error(`Unexpected filesystem lookup: ${file}`)
    }
    return { isDirectory: () => true }
  }
}))

vi.mock('../../command-runner/git-exec-file', () => ({
  gitExecFileAsync: async (args: string[], options: GitExecOptions) => {
    if (args[0] === 'ls-files') {
      const name = args.includes(':(literal)example')
        ? 'example/notes\\draft.md'
        : 'example/notes?.md'
      return { stdout: `100644 abcdef 0\t${name}\0`, stderr: '' }
    }
    if (args[0] === 'restore') {
      await options.beforeStart?.()
    }
    throw new Error(`Git command must not run in this test: ${args[0]}`)
  }
}))

it('checks the mapped WSL UNC name before restoring a tracked file', async () => {
  await expect(
    discardChanges('//wsl.localhost/Ubuntu/home/user/repo', 'example/notes?.md')
  ).rejects.toThrow('Move the directory')
})

it('refuses bulk restore over a mapped literal backslash name from the index', async () => {
  await expect(
    bulkDiscardChanges('//wsl.localhost/Ubuntu/home/user/repo', ['example'])
  ).rejects.toThrow('Move the directory')
})
