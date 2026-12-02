import { expect, it } from 'vitest'
import { canQueueWorkspaceCleanupCandidate } from '../../../../../shared/workspace-cleanup/workspace-cleanup'
import { getWorkspaceCleanupCandidateIdentity } from '../../../../../shared/workspace-cleanup/workspace-cleanup-host-identity'
import { makeFacetCandidate } from '../query/workspace-cleanup-facet.test.fixture'
import { applyWorkspaceCleanupGitEvidence } from './workspace-cleanup-git-evidence'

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
