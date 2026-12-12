import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { expect, it } from 'vitest'
import { discardStagedChanges } from './discard-staged-changes'

it('keeps the worktree and index intact when a staged discard overlaps a newer edit', async () => {
  const repo = await mkdtemp(path.join(tmpdir(), 'orca-discard-staged-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
  const file = path.join(repo, 'file.txt')
  const initial = 'start\n2\n3\n4\n5\n6\n7\n8\n9\n10\nend\n'
  const staged = initial.replace('start', 'staged')
  const working = staged.replace('end', 'separate working edit')
  try {
    git('init', '--quiet')
    git('config', 'core.autocrlf', 'false')
    await writeFile(file, initial)
    git('add', 'file.txt')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial')
    await writeFile(file, staged)
    git('add', 'file.txt')
    await writeFile(file, working)

    await expect(discardStagedChanges(repo, ['file.txt'])).rejects.toThrow(
      'Could not safely discard'
    )
    expect(await readFile(file, 'utf8')).toBe(working)
    expect(git('show', ':file.txt')).toBe(staged)

    await writeFile(file, staged)
    git('add', 'file.txt')
    await discardStagedChanges(repo, ['file.txt'])
    expect(await readFile(file, 'utf8')).toBe(initial)
    expect(git('show', ':file.txt')).toBe(initial)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})
