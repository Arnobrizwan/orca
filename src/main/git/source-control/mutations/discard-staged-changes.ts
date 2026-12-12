import * as path from 'node:path'
import { gitExecFileAsync, gitExecFileAsyncBuffer } from '../../command-runner/git-exec-file'
import {
  gitOptionsForWorktree,
  type GitRuntimeOptions
} from '../../command-runner/git-runtime-options'
import { bulkPathspecCommands } from '../git-pathspec'
import { invalidateGitReadCaches } from '../git-read-cache-invalidation'
import { isWithinWorktree } from './discard-changes'

const GITLINK_PATCH_HEADER =
  /^(?:index [a-f0-9]+\.\.[a-f0-9]+|(?:new file|deleted file|old|new) mode) 160000$/m

export async function discardStagedChanges(
  worktreePath: string,
  filePaths: string[],
  options: GitRuntimeOptions = {}
): Promise<void> {
  const worktree = path.resolve(worktreePath)
  for (const filePath of filePaths) {
    if (!isWithinWorktree(path, worktree, path.resolve(worktree, filePath))) {
      throw new Error(`Path "${filePath}" resolves outside the worktree`)
    }
  }
  const gitOptions = gitOptionsForWorktree(worktreePath, options)
  const commands = bulkPathspecCommands(
    [
      'diff',
      '--cached',
      '--binary',
      '--full-index',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--no-relative',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      '--ignore-submodules=none',
      '--submodule=short',
      '--'
    ],
    [...new Set(filePaths)],
    worktreePath,
    options
  )
  invalidateGitReadCaches()
  try {
    const patches: Buffer[] = []
    for (const args of commands) {
      const { stdout } = await gitExecFileAsyncBuffer(args, gitOptions)
      patches.push(stdout)
    }
    const bytes = Buffer.concat(patches)
    if (bytes.length === 0) {
      return
    }
    const patch = bytes.toString('utf8')
    if (!Buffer.from(patch).equals(bytes) || GITLINK_PATCH_HEADER.test(patch)) {
      throw new Error('The staged changes cannot be safely reversed as a patch.')
    }
    // Keep Git's index/worktree safety check strict even when checkout defaults relax stat checks.
    await gitExecFileAsync(
      [
        '-c',
        'core.checkStat=default',
        '-c',
        'core.trustctime=true',
        'apply',
        '--reverse',
        '--index',
        '--whitespace=nowarn',
        '--no-ignore-whitespace'
      ],
      { ...gitOptions, stdin: patch }
    )
  } catch (cause) {
    throw new Error(
      'Could not safely discard the staged changes. Use Unstage to keep the working copy, then review what to discard.',
      { cause }
    )
  } finally {
    invalidateGitReadCaches()
  }
}
