import { lstat } from 'node:fs/promises'
import * as path from 'node:path'
import { forEachWithConcurrency } from '../../../../shared/concurrency/map-with-concurrency'
import { isDefinitiveAbsence } from '../../../../shared/errors/definitive-filesystem-absence'
import { joinWslUncGitPath } from '../../../../shared/file-access/wsl-paths'
import { resolveWorktreeHostPath } from '../../../../shared/git/metadata/git-metadata-path'
import {
  removeSafeUntrackedDiscardTarget,
  removeSafeUntrackedDiscardTargets
} from '../../../../shared/git/paths/git-discard-path-safety'
import { partitionTrackedPathSpecs } from '../../../../shared/git/paths/git-tracked-pathspecs'

import {
  type GitRuntimeOptions,
  gitOptionsForWorktree
} from '../../command-runner/git-runtime-options'
import { gitExecFileAsync } from '../../command-runner/git-exec-file'
import { invalidateGitReadCaches } from '../git-read-cache-invalidation'
import { bulkPathspecCommands, gitReportedPath, literalPathspec } from '../git-pathspec'
import { encodeGitPathspecs } from '../../../../shared/git/paths/git-pathspec-stdin'
import { redoWriteForDriveCheckoutSuspects } from '../drive-checkout/drive-checkout-suspect-writes'
import {
  listIntentToAddPaths,
  listTrackedIndexEntries,
  removeIntentToAddEntries
} from './intent-to-add-discard'

const DISCARD_WRITE = ['restore', '--worktree'] as const

function guardTrackedRestore(
  worktreePath: string,
  indexFilePaths: Iterable<string>,
  options: GitRuntimeOptions
): () => Promise<boolean> {
  const hostWorktree = resolveWorktreeHostPath(worktreePath, options) ?? worktreePath
  const files = [...indexFilePaths]
  return async () => {
    await forEachWithConcurrency(files, 16, async (file) => {
      const hostFile = joinWslUncGitPath(hostWorktree, file) ?? path.resolve(hostWorktree, file)
      const stats = await lstat(hostFile).catch((error: unknown) => {
        if (!isDefinitiveAbsence(error)) {
          throw error
        }
      })
      // Git restore can recursively delete a directory at a tracked file path, including ignored files.
      if (stats?.isDirectory()) {
        throw new Error(
          `Cannot restore "${file}" because a directory is in its place. Move the directory, then try again.`
        )
      }
    })
    return true
  }
}

export async function discardChanges(
  worktreePath: string,
  filePath: string,
  options: GitRuntimeOptions = {}
): Promise<void> {
  invalidateGitReadCaches()
  const resolvedWorktree = path.resolve(worktreePath)
  const resolvedTarget = path.resolve(worktreePath, filePath)
  try {
    if (!isWithinWorktree(path, resolvedWorktree, resolvedTarget)) {
      throw new Error(`Path "${filePath}" resolves outside the worktree`)
    }

    const trackedEntries = await listTrackedIndexEntries(worktreePath, [filePath], options)
    const tracked = trackedEntries.paths.length > 0
    const emptyIndexEntry = trackedEntries.emptyBlobModes.has(
      gitReportedPath(filePath, worktreePath, options)
    )
    const intentToAdd =
      emptyIndexEntry && (await listIntentToAddPaths(worktreePath, [filePath], options)).size > 0
    if (tracked && !intentToAdd) {
      const beforeStart = guardTrackedRestore(worktreePath, trackedEntries.nonGitlinkPaths, options)
      await gitExecFileAsync(
        ['restore', '--worktree', '--', literalPathspec(filePath, worktreePath, options)],
        {
          ...gitOptionsForWorktree(worktreePath, options),
          beforeStart
        }
      )
      await redoWriteForDriveCheckoutSuspects(
        worktreePath,
        [filePath],
        DISCARD_WRITE,
        options,
        beforeStart
      )
      return
    }

    await removeSafeUntrackedDiscardTarget(worktreePath, filePath, async (targetPath) => {
      if (intentToAdd) {
        const removedPaths = await removeIntentToAddEntries(
          worktreePath,
          [targetPath],
          trackedEntries.emptyBlobModes,
          options
        )
        if (removedPaths.length === 0) {
          return
        }
      }
      await cleanUntrackedPaths(worktreePath, [targetPath], options)
    })
  } finally {
    invalidateGitReadCaches()
  }
}

async function cleanUntrackedPaths(
  worktreePath: string,
  filePaths: readonly string[],
  options: GitRuntimeOptions = {}
): Promise<void> {
  // Git pathspecs avoid recursive deletion through symlinked parents; empty chunks must never invoke clean.
  const commands = bulkPathspecCommands(['clean', '-ffdx', '--'], filePaths, worktreePath, options)
  for (const args of commands) {
    await gitExecFileAsync(args, { ...gitOptionsForWorktree(worktreePath, options) })
  }
}

export async function bulkDiscardChanges(
  worktreePath: string,
  filePaths: string[],
  options: GitRuntimeOptions = {}
): Promise<void> {
  invalidateGitReadCaches()
  if (filePaths.length === 0) {
    return
  }

  try {
    const resolvedWorktree = path.resolve(worktreePath)
    for (const filePath of filePaths) {
      const resolvedTarget = path.resolve(worktreePath, filePath)
      if (!isWithinWorktree(path, resolvedWorktree, resolvedTarget)) {
        throw new Error(`Path "${filePath}" resolves outside the worktree`)
      }
    }

    const trackedEntries = await listTrackedIndexEntries(worktreePath, filePaths, options)
    const { trackedPaths, untrackedPaths } = partitionTrackedPathSpecs(
      filePaths,
      trackedEntries.paths
    )
    const intentToAddCandidates = trackedPaths.filter((filePath) =>
      trackedEntries.emptyBlobModes.has(gitReportedPath(filePath, worktreePath, options))
    )
    const intentToAddPaths =
      intentToAddCandidates.length > 0
        ? await listIntentToAddPaths(worktreePath, intentToAddCandidates, options)
        : new Set<string>()
    const restorePaths = trackedPaths.filter((filePath) => !intentToAddPaths.has(filePath))
    const intentToAddList = [...intentToAddPaths]
    const beforeStart = guardTrackedRestore(
      worktreePath,
      [...trackedEntries.nonGitlinkPaths].filter((file) => !intentToAddPaths.has(file)),
      options
    )
    await removeSafeUntrackedDiscardTargets(
      worktreePath,
      [...untrackedPaths, ...intentToAddList],
      async () => {
        const removedIntentToAddPaths =
          intentToAddList.length > 0
            ? await removeIntentToAddEntries(
                worktreePath,
                intentToAddList,
                trackedEntries.emptyBlobModes,
                options
              )
            : []
        const pathsToClean = [...untrackedPaths, ...removedIntentToAddPaths]
        if (pathsToClean.length > 0) {
          await cleanUntrackedPaths(worktreePath, pathsToClean, options)
        }
      },
      async () => {
        if (restorePaths.length === 0) {
          return
        }
        await gitExecFileAsync(
          ['restore', '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'],
          {
            ...gitOptionsForWorktree(worktreePath, options),
            beforeStart,
            stdin: encodeGitPathspecs(
              restorePaths.map((filePath) => literalPathspec(filePath, worktreePath, options))
            )
          }
        )
        await redoWriteForDriveCheckoutSuspects(
          worktreePath,
          restorePaths,
          DISCARD_WRITE,
          options,
          beforeStart
        )
      }
    )
  } finally {
    invalidateGitReadCaches()
  }
}

export function isWithinWorktree(
  pathApi: Pick<typeof path, 'isAbsolute' | 'relative' | 'sep'>,
  resolvedWorktree: string,
  resolvedTarget: string
): boolean {
  const relativeTarget = pathApi.relative(resolvedWorktree, resolvedTarget)
  return !(
    relativeTarget === '' ||
    relativeTarget === '..' ||
    relativeTarget.startsWith(`..${pathApi.sep}`) ||
    pathApi.isAbsolute(relativeTarget)
  )
}
