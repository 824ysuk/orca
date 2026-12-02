import { expect, it } from 'vitest'
import { canQueueWorkspaceCleanupCandidate } from '../../../../../shared/workspace-cleanup/workspace-cleanup'
import { getWorkspaceCleanupCandidateIdentity } from '../../../../../shared/workspace-cleanup/workspace-cleanup-host-identity'
import { makeFacetCandidate } from '../query/workspace-cleanup-facet.test.fixture'
import {
  applyWorkspaceCleanupGitEvidence,
  retainNewerWorkspaceCleanupLocks
} from './workspace-cleanup-git-evidence'

it('uses the latest lock observation independently of Git status', () => {
  const unlocked = makeFacetCandidate({
    git: { clean: true, upstreamAhead: 0, upstreamBehind: 0, checkedAt: 5, lockCheckedAt: 1 }
  })
  const locked = makeFacetCandidate({
    blockers: ['git-locked'],
    git: {
      clean: null,
      upstreamAhead: null,
      upstreamBehind: null,
      checkedAt: null,
      lockCheckedAt: 2
    }
  })
  const identity = getWorkspaceCleanupCandidateIdentity(locked)
  const [refreshed] = applyWorkspaceCleanupGitEvidence([locked], new Map([[identity, unlocked]]))
  expect(canQueueWorkspaceCleanupCandidate(refreshed)).toBe(false)
  expect(refreshed.git.clean).toBe(true)

  const [afterUnlock] = applyWorkspaceCleanupGitEvidence(
    [refreshed],
    new Map([[identity, { ...unlocked, git: { ...unlocked.git, lockCheckedAt: 3 } }]])
  )
  expect(canQueueWorkspaceCleanupCandidate(afterUnlock)).toBe(true)
})

it('retains a newer targeted lock as an older broad scan settles', () => {
  const broad = makeFacetCandidate({
    git: { clean: true, upstreamAhead: 0, upstreamBehind: 0, checkedAt: 10, lockCheckedAt: 1 }
  })
  const targeted = makeFacetCandidate({
    blockers: ['git-locked', 'dirty-files'],
    git: { clean: false, upstreamAhead: 0, upstreamBehind: 0, checkedAt: 20, lockCheckedAt: 2 }
  })
  const identity = getWorkspaceCleanupCandidateIdentity(broad)
  const retained = retainNewerWorkspaceCleanupLocks([broad], new Map([[identity, targeted]]))
  const [settled] = applyWorkspaceCleanupGitEvidence([broad], retained)

  expect(settled.git.clean).toBe(true)
  expect(settled.blockers).toEqual(['git-locked'])
  expect(canQueueWorkspaceCleanupCandidate(settled)).toBe(false)

  const unlocked = { ...broad, git: { ...broad.git, lockCheckedAt: 3 } }
  expect(retainNewerWorkspaceCleanupLocks([unlocked], retained).size).toBe(0)
  expect(canQueueWorkspaceCleanupCandidate(unlocked)).toBe(true)
})
