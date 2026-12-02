import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Bot } from '../../../shared/bot-types'
import type { PRInfo } from '../../../shared/github/pull-requests/pull-request-types'
import { parseWorktreeList } from '../../../shared/git/worktrees/git-worktree-porcelain-parser'
import type { Repo } from '../../../shared/repository/repo-types'
import type { RuntimeWorktreePsSummary } from '../../../shared/worktree/catalog/runtime-worktree-contracts'
import {
  differentCheckoutAtPathError,
  LockedWorktreeRemovalError
} from '../../../shared/worktree/removal/removal'
import {
  folderWorkspaceKey,
  worktreeWorkspaceKey
} from '../../../shared/workspace/identity/workspace-scope'
import {
  getDefaultWorkspaceCleanupRules,
  mergeWorkspaceCleanupRulesInput,
  normalizeRepoWorkspaceCleanupPolicy,
  normalizeWorkspaceCleanupRules
} from '../../../shared/workspace-cleanup/workspace-cleanup-policy'
import {
  evaluateWorkspaceCleanup,
  WORKSPACE_CLEANUP_RULE_GRACE_MS
} from '../../../shared/workspace-cleanup/workspace-cleanup-evaluation'
import { OrchestrationDb } from '../../runtime/orchestration/db/orchestration-db'
import { partialRuntimeStore } from '../../runtime/construction/test-context/runtime-store-partial-fixture'
import type { RuntimeStore } from '../../runtime/construction/runtime-store-contract'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { removeWorktree } from '../../git/worktrees/removal/worktree-removal'
import { areWorktreePathsEqual } from '../../git/worktrees/catalog/worktree-path-comparison'
import { collectWorkspaceCleanupWorkspaces } from './workspace-cleanup-run-evidence'
import { WorkspaceCleanupRunner } from './workspace-cleanup-runner'
import { evaluateWorkspaceCleanupPass } from './workspace-cleanup-enabled-rules'
import { removeWorkspacesForCleanup } from './workspace-cleanup-removal-step'
import { readWorkspaceCleanupRunHistory } from './workspace-cleanup-run-history'
import { rejectedRemovalOutcome } from './workspace-cleanup-run-summary'

const NOW = 1_800_000_000_000
const OLD_ACTIVITY = NOW - WORKSPACE_CLEANUP_RULE_GRACE_MS - 60_000
const tempDirs: string[] = []
const openDbs: { close: () => void }[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

function testGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com'
  }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  delete env.GIT_COMMON_DIR
  delete env.GIT_OBJECT_DIRECTORY
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES
  return env
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: testGitEnv()
  }).trim()
}

function createRealGitRepoAndWorktree(options?: {
  branch?: string
  commitFeature?: boolean
  pushToRemote?: boolean
}): { repo: Repo; worktreePath: string; worktreeId: string } {
  const root = makeTempDir('orca-bot-cleanup-')
  const remotePath = join(root, 'remote.git')
  const repoPath = join(root, 'repo')
  const worktreePath = join(root, 'wt-bot')
  const branch = options?.branch ?? 'bot/task-1'
  const env = testGitEnv()
  execFileSync('git', ['init', '--bare', remotePath], { encoding: 'utf8', env })
  execFileSync('git', ['init', '-b', 'main', repoPath], { encoding: 'utf8', env })
  writeFileSync(join(repoPath, 'README.md'), 'init\n')
  git(repoPath, ['add', 'README.md'])
  git(repoPath, ['commit', '-m', 'init'])
  git(repoPath, ['remote', 'add', 'origin', remotePath])
  git(repoPath, ['push', '-u', 'origin', 'main'])
  git(repoPath, ['worktree', 'add', '-b', branch, worktreePath, 'main'])
  if (options?.commitFeature) {
    writeFileSync(join(worktreePath, 'feature.txt'), 'bot change\n')
    git(worktreePath, ['add', 'feature.txt'])
    git(worktreePath, ['commit', '-m', 'bot work'])
  }
  if (options?.pushToRemote) {
    git(worktreePath, ['push', '-u', 'origin', branch])
  }
  const repo: Repo = {
    id: 'repo-1',
    path: repoPath,
    displayName: 'app',
    badgeColor: '#000',
    addedAt: 0
  }
  const registered = parseWorktreeList(git(repoPath, ['worktree', 'list', '--porcelain'])).find(
    (entry) => areWorktreePathsEqual(entry.path, worktreePath)
  )
  if (!registered) {
    throw new Error('The test checkout was not registered by Git.')
  }
  return { repo, worktreePath: registered.path, worktreeId: `${repo.id}::${registered.path}` }
}

function makeSummary(args: {
  worktreeId: string
  repoId: string
  path: string
  branch: string
}): RuntimeWorktreePsSummary {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test fixture stub provides the subset of fields exercised by this test.
  return {
    workspaceKind: 'git',
    worktreeId: args.worktreeId,
    repoId: args.repoId,
    path: args.path,
    displayName: 'bot-wt',
    branch: args.branch,
    isMainWorktree: false,
    isPinned: false,
    isActive: false,
    isArchived: false,
    createdAt: OLD_ACTIVITY - 60_000,
    lastActivityAt: OLD_ACTIVITY,
    unverifiableTerminalCount: 0,
    agents: []
  } as unknown as RuntimeWorktreePsSummary
}

function makePR(overrides: Partial<PRInfo> = {}): PRInfo {
  return {
    number: 42,
    title: 'Bot PR',
    state: 'merged',
    url: 'https://github.com/org/repo/pull/42',
    checksStatus: 'success',
    updatedAt: '',
    mergeable: 'UNKNOWN',
    ...overrides
  }
}

function seedSettledBotWorker(db: OrchestrationDb, dispatchId: string, worktreeId: string): void {
  db.db.prepare(`INSERT OR IGNORE INTO runs (id, objective) VALUES ('run-1', 'bot work')`).run()
  db.db
    .prepare(
      `INSERT INTO dispatch_contexts (id, run_id, task_id, assignee_handle, status, origin_ref)
       VALUES (?, 'run-1', ?, ?, 'completed', 'bot-item:item-1')`
    )
    .run(dispatchId, `task-${dispatchId}`, `worker:${dispatchId}`)
  db.db
    .prepare(
      `INSERT INTO worker_dispatches (dispatch_id, state, worktree_id, agent_terminal_handle, effects)
       VALUES (?, 'succeeded', ?, ?, ?)`
    )
    .run(
      dispatchId,
      worktreeId,
      `worker:${dispatchId}`,
      JSON.stringify([{ kind: 'worktree', id: worktreeId, action: 'created_child' }])
    )
  const createdAt = new Date(OLD_ACTIVITY - 30_000).toISOString().replace('T', ' ').slice(0, 19)
  db.db
    .prepare(
      `INSERT INTO worker_terminal_resources (
         id, origin_dispatch_id, owner_dispatch_id, worktree_id, terminal_handle,
         ownership_state, release_state, created_at
       ) VALUES (?, ?, ?, ?, ?, 'released', 'released', ?)`
    )
    .run(`res-${dispatchId}`, dispatchId, dispatchId, worktreeId, `worker:${dispatchId}`, createdAt)
}

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()!.close()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('bot worktree auto-cleanup policy defaults and opt-out preservation', () => {
  it('enables botWorkspaces by default while keeping all human/general cleanup rules OFF', () => {
    const defaults = getDefaultWorkspaceCleanupRules()
    expect(defaults.botWorkspaces.enabled).toBe(true)
    expect(defaults.merged.enabled).toBe(false)
    expect(defaults.unchanged.enabled).toBe(false)
    expect(defaults.inactive.enabled).toBe(false)
    expect(defaults.automationRuns.enabled).toBe(false)
    expect(defaults.orchestrationWorkers.enabled).toBe(false)
    expect(defaults.keepWhen).toBe('any-local-files')
  })

  it('preserves explicit botWorkspaces opt-out across normalization and 5-rule paired-client writes', () => {
    const optedOut = normalizeWorkspaceCleanupRules({ botWorkspaces: { enabled: false } })
    expect(optedOut.botWorkspaces.enabled).toBe(false)

    const legacyWrite = {
      merged: { enabled: true },
      unchanged: { enabled: false, afterDays: 1 },
      inactive: { enabled: false, afterDays: 30, action: 'archive' as const },
      automationRuns: { enabled: false },
      orchestrationWorkers: { enabled: false },
      keepWhen: 'any-local-files' as const
    }
    const mergedGlobal = mergeWorkspaceCleanupRulesInput(optedOut, legacyWrite)
    expect(mergedGlobal.botWorkspaces.enabled).toBe(false)
    expect(mergedGlobal.merged.enabled).toBe(true)

    const mergedRepo = normalizeRepoWorkspaceCleanupPolicy(
      { mode: 'custom', rules: legacyWrite },
      { mode: 'custom', rules: optedOut }
    )
    expect(mergedRepo).toEqual({
      mode: 'custom',
      rules: { ...legacyWrite, botWorkspaces: { enabled: false } }
    })

    // Older 5-rule client switching from inherited global opt-out or from 'off' must NOT silently re-enable botWorkspaces.
    const fromGlobalOptOut = normalizeRepoWorkspaceCleanupPolicy(
      { mode: 'custom', rules: legacyWrite },
      undefined,
      optedOut
    )
    expect(fromGlobalOptOut).toEqual({
      mode: 'custom',
      rules: { ...legacyWrite, botWorkspaces: { enabled: false } }
    })
    const fromOff = normalizeRepoWorkspaceCleanupPolicy(
      { mode: 'custom', rules: legacyWrite },
      { mode: 'off' },
      getDefaultWorkspaceCleanupRules()
    )
    expect(fromOff).toEqual({
      mode: 'custom',
      rules: { ...legacyWrite, botWorkspaces: { enabled: false } }
    })
  })

  it('enforces lossless ignored-file protection for botWorkspaces even when keepWhen is uncommitted', () => {
    const rules = { ...getDefaultWorkspaceCleanupRules(), keepWhen: 'uncommitted' as const }
    expect(
      evaluateWorkspaceCleanup(
        {
          reasons: ['bot-workspace'],
          blockers: ['ignored-files'],
          lastActivityAt: OLD_ACTIVITY,
          git: { clean: true, upstreamAhead: 0, upstreamBehind: 0, checkedAt: NOW }
        },
        { source: 'global', rules, inactiveActionSupported: false },
        NOW
      )
    ).toEqual({ action: 'keep', cause: 'ignored-files', reason: 'bot-workspace' })
  })
})

describe('dedicated bot worktree qualification and human-only fast path', () => {
  it('qualifies clean no-change and closed-pushed bot workers while excluding human and handed-over worktrees', async () => {
    const cleanNoChange = createRealGitRepoAndWorktree({ branch: 'bot/clean' })
    const closedPushed = createRealGitRepoAndWorktree({
      branch: 'bot/closed-pr',
      commitFeature: true,
      pushToRemote: true
    })
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test fixture stub provides the subset of fields exercised by this test.
    const bot = { id: 'bot-1', folderWorkspaceId: 'fw-bot-1' } as Bot
    const db = new OrchestrationDb(':memory:')
    openDbs.push({ close: () => db.close() })
    seedSettledBotWorker(db, 'disp-clean', cleanNoChange.worktreeId)
    seedSettledBotWorker(db, 'disp-closed', closedPushed.worktreeId)

    const prCache = {
      'repo-1::bot/closed-pr': {
        data: makePR({ number: 77, state: 'closed', url: 'https://github.com/org/repo/pull/77' }),
        fetchedAt: NOW
      }
    }
    const evalCase = async (
      repo: Repo,
      worktreeId: string,
      path: string,
      branch: string,
      handedOver = false
    ) => {
      const store = partialRuntimeStore({
        getRepos: () => [repo],
        getBots: () => [bot],
        getGitHubCache: () => ({ pr: prCache, issue: {} }),
        getAllWorkspaceLineage: () =>
          handedOver
            ? // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test fixture stub provides the subset of fields exercised by this test.
              ({
                [worktreeWorkspaceKey(worktreeId)]: {
                  childWorkspaceKey: worktreeWorkspaceKey(worktreeId),
                  parentWorkspaceKey: folderWorkspaceKey(bot.folderWorkspaceId),
                  capture: { source: 'bot-hand-over', confidence: 'explicit' },
                  origin: 'user',
                  createdAt: 0
                }
              } as unknown as ReturnType<NonNullable<RuntimeStore['getAllWorkspaceLineage']>>)
            : {}
      })
      const workspaces = await collectWorkspaceCleanupWorkspaces({
        store,
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test fixture stub provides the subset of fields exercised by this test.
        runtime: {
          getWorktreePs: async () => ({
            truncated: false,
            worktrees: [makeSummary({ worktreeId, repoId: repo.id, path, branch })]
          }),
          getExistingOrchestrationDb: () => db
        } as unknown as OrcaRuntimeService,
        globalRules: getDefaultWorkspaceCleanupRules(),
        now: NOW,
        readPairedFolderChildren: async () => ({ complete: true, children: [] })
      })
      return evaluateWorkspaceCleanup(
        { ...workspaces[0]!.input, lastActivityAt: OLD_ACTIVITY },
        workspaces[0]!.policy,
        NOW
      )
    }

    expect(
      await evalCase(
        cleanNoChange.repo,
        cleanNoChange.worktreeId,
        cleanNoChange.worktreePath,
        'refs/heads/bot/clean'
      )
    ).toEqual({ action: 'delete', reason: 'bot-workspace' })
    expect(
      await evalCase(
        closedPushed.repo,
        closedPushed.worktreeId,
        closedPushed.worktreePath,
        'refs/heads/bot/closed-pr'
      )
    ).toEqual({ action: 'delete', reason: 'bot-workspace' })
    expect(
      await evalCase(
        cleanNoChange.repo,
        cleanNoChange.worktreeId,
        cleanNoChange.worktreePath,
        'refs/heads/bot/clean',
        true
      )
    ).toEqual({ action: 'keep', cause: 'no-rule-matched' })
  })

  it('suppresses empty scheduled run-history writes and PR backfills on human-only hosts under defaults', async () => {
    const historyDir = makeTempDir('orca-cleanup-history-')
    const repo: Repo = {
      id: 'repo-human',
      path: historyDir,
      displayName: 'human-app',
      badgeColor: '#000',
      addedAt: 0
    }
    const humanSummary = makeSummary({
      worktreeId: 'repo-human::/tmp/human-wt',
      repoId: repo.id,
      path: '/tmp/human-wt',
      branch: 'refs/heads/feat/human'
    })
    const pinnedHumanSummary = {
      ...makeSummary({
        worktreeId: 'repo-human::/tmp/human-pinned',
        repoId: repo.id,
        path: '/tmp/human-pinned',
        branch: 'refs/heads/feat/pinned'
      }),
      isPinned: true
    }
    const backfillSpy = vi.fn(async () => ({ worktrees: [], repos: [] }))
    const notifySpy = vi.fn()
    const store = partialRuntimeStore({
      getRepos: () => [repo],
      getSettings: () => ({ workspaceCleanupPolicy: getDefaultWorkspaceCleanupRules() }),
      getGitHubCache: () => ({ pr: {}, issue: {} })
    })
    const runner = new WorkspaceCleanupRunner({
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test fixture stub provides the subset of fields exercised by this test.
      runtime: {
        onClientEvent: () => () => {},
        getWorktreePs: async () => ({
          truncated: false,
          worktrees: [humanSummary, pinnedHumanSummary]
        }),
        getExistingOrchestrationDb: () => null,
        listHostPRCacheWorktrees: backfillSpy,
        getRepoPRForBranch: vi.fn(),
        notifyWorkspaceCleanupRunFinished: notifySpy
      } as unknown as OrcaRuntimeService,
      store,
      historyDirectory: historyDir
    })
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test fixture stub provides the subset of fields exercised by this test.
    await (runner as unknown as { execute: (trigger: 'startup') => Promise<unknown> }).execute(
      'startup'
    )
    expect(backfillSpy).not.toHaveBeenCalled()
    expect(notifySpy).not.toHaveBeenCalled()
    expect(await readWorkspaceCleanupRunHistory(historyDir)).toEqual([])
  })
})

it('keeps a merged worktree while Git reports a lock in preview or on removal recheck', async () => {
  const now = Date.now() + WORKSPACE_CLEANUP_RULE_GRACE_MS + 60_000
  const branch = 'merged-feature'
  const { repo, worktreePath, worktreeId } = createRealGitRepoAndWorktree({
    branch,
    commitFeature: true
  })
  git(repo.path, ['merge', '--no-edit', branch])
  git(repo.path, ['push', 'origin', 'main'])
  const headSha = git(worktreePath, ['rev-parse', 'HEAD'])
  let lateLockReason: string[] = []
  const rules = mergeWorkspaceCleanupRulesInput(getDefaultWorkspaceCleanupRules(), {
    merged: { enabled: true }
  })
  const store = partialRuntimeStore({
    getRepos: () => [repo],
    getGitHubCache: () => ({
      pr: { [`${repo.id}::${branch}`]: { data: makePR({ headSha }), fetchedAt: now } },
      issue: {}
    })
  })
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The runner uses only the listed runtime methods before removal.
  const runtime = {
    getWorktreePs: async () => ({
      truncated: false,
      worktrees: [makeSummary({ worktreeId, repoId: repo.id, path: worktreePath, branch })]
    }),
    getExistingOrchestrationDb: () => null,
    getLocalProvider: () => ({ listProcesses: async () => [] }),
    listTerminals: async () => ({ terminals: [], truncated: false }),
    removeManagedWorktree: () =>
      removeWorktree(repo.path, worktreePath, false, {
        beforeCheckoutDelete: async () => {
          git(repo.path, ['worktree', 'lock', ...lateLockReason, worktreePath])
        }
      })
  } as unknown as OrcaRuntimeService
  const historyDirectory = makeTempDir('orca-locked-cleanup-history-')
  const runner = new WorkspaceCleanupRunner({ store, runtime, historyDirectory })
  const keptEvaluation = { action: 'keep', cause: 'git-locked', reason: 'merged' }
  git(repo.path, ['worktree', 'lock', worktreePath])
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  try {
    expect((await runner.preview(rules)).rows[0]?.evaluation).toEqual(keptEvaluation)
  } finally {
    clock.mockRestore()
  }

  git(repo.path, ['worktree', 'unlock', worktreePath])
  const [removal] = await evaluateWorkspaceCleanupPass({
    store,
    runtime,
    historyDirectory,
    globalRules: rules,
    now
  })
  expect(removal?.evaluation).toEqual({ action: 'delete', reason: 'merged' })

  const remove = () =>
    removeWorkspacesForCleanup({
      store,
      runtime,
      globalRules: () => rules,
      removals: [{ workspace: removal.workspace, ref: worktreeId, reason: 'merged' }],
      now: () => now
    })
  git(repo.path, ['worktree', 'lock', '--reason', 'agent session (pid 2147483647)', worktreePath])
  const expected = [
    {
      ref: worktreeId,
      reason: 'merged',
      outcome: { outcome: 'kept', keepCause: 'git-locked', reason: 'merged', keptOnRecheck: true }
    }
  ]
  expect(await remove()).toEqual(expected)

  git(repo.path, ['worktree', 'unlock', worktreePath])
  expect(await remove()).toEqual(expected)
  lateLockReason = ['--reason', 'late lock']
  git(repo.path, ['worktree', 'unlock', worktreePath])
  vi.stubEnv('GIT_TRACE', '1')
  try {
    expect(await remove()).toEqual(expected)
  } finally {
    vi.unstubAllEnvs()
  }
  expect(
    areWorktreePathsEqual(git(worktreePath, ['rev-parse', '--show-toplevel']), worktreePath)
  ).toBe(true)
})

it('distinguishes a lock refusal from a path containing lock text or a partially deleted checkout', () => {
  const identityError = differentCheckoutAtPathError('/example/cannot remove a locked working tree')
  expect(rejectedRemovalOutcome(identityError, 'merged')).toEqual({
    outcome: 'failed',
    error: identityError.message
  })
  const partial = new LockedWorktreeRemovalError('private reason', true)
  expect(rejectedRemovalOutcome(partial, 'merged')).toEqual({
    outcome: 'failed',
    keepCause: 'git-locked',
    error: 'Git locked the worktree after deletion began. Some checkout files may be gone.'
  })
  const observedAfterFailure = new LockedWorktreeRemovalError('Original Git failure', false, true)
  expect(rejectedRemovalOutcome(observedAfterFailure, 'merged')).toEqual({
    outcome: 'failed',
    keepCause: 'git-locked',
    error: 'Original Git failure'
  })
})
