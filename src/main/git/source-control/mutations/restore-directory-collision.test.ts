import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { expect, it } from 'vitest'
import { bulkDiscardChanges, discardChanges } from './discard-changes'

it('keeps files inside a replacement directory on single-file and bulk restores', async () => {
  const repo = await mkdtemp(path.join(tmpdir(), 'orca-restore-directory-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
  const docs = path.join(repo, 'example', 'docs')
  const draft = path.join(docs, 'draft.md')
  const ignored = path.join(docs, 'notes.local')
  try {
    git('init', '--quiet')
    git('config', 'core.autocrlf', 'false')
    await mkdir(path.dirname(docs))
    await writeFile(docs, 'original file\n')
    await writeFile(path.join(repo, '.gitignore'), '*.local\n')
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial')
    await rm(docs)
    await mkdir(docs)
    await writeFile(draft, 'draft content\n')
    await writeFile(ignored, 'ignored content\n')

    await expect(discardChanges(repo, 'example/docs')).rejects.toThrow('Move the directory')
    await expect(bulkDiscardChanges(repo, ['example'])).rejects.toThrow('Move the directory')
    expect(await readFile(draft, 'utf8')).toBe('draft content\n')
    expect(await readFile(ignored, 'utf8')).toBe('ignored content\n')

    await rename(docs, path.join(repo, 'moved-docs'))
    await discardChanges(repo, 'example/docs')
    expect(await readFile(docs, 'utf8')).toBe('original file\n')
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})
