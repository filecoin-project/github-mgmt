import 'reflect-metadata'

import assert from 'node:assert'
import {describe, it, mock} from 'node:test'
import {mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {GitHub} from '../../src/github.js'
import {Config} from '../../src/yaml/config.js'
import {updateMembersConfig} from '../../src/actions/update-members.js'
import {
  candidatesNeedingReview,
  describeMemberUpdateReport,
  grantAlumniAccess,
  outsideCollaborators,
  parseSubjects,
  runUpdateMembersWithReview,
  selectCandidates,
  validateAlumniRepository
} from '../../src/actions/update-members-with-review.js'
import type {ActivityEvidence} from '../../src/actions/shared/member-activity.js'
import {Member} from '../../src/resources/member.js'
import {RepositoryCollaborator} from '../../src/resources/repository-collaborator.js'

describe('update members with review', () => {
  it('parses subjects', () => {
    assert.equal(parseSubjects(''), 'members')
    assert.equal(
      parseSubjects('outside-collaborators'),
      'outside-collaborators'
    )
    assert.throws(() => parseSubjects('everyone'))
  })

  it('selects users without activity since the cutoff, oldest first, with only, ignore and limit', () => {
    const evidence = (
      username: string,
      createdAt: string
    ): ActivityEvidence => ({
      username,
      createdAt,
      kind: 'push',
      url: '',
      repository: 'r'
    })
    assert.deepEqual(
      selectCandidates(
        ['active', 'ignored', 'manual', 'never-active', 'old'],
        [
          evidence('active', '2025-01-01T00:00:00Z'),
          evidence('old', '2023-01-01T00:00:00Z')
        ],
        {
          cutoffDate: new Date('2024-01-01T00:00:00Z'),
          limit: 3,
          ignore: ['ignored'],
          only: ['active', 'ignored', 'manual', 'never-active', 'old']
        }
      ),
      ['manual', 'never-active', 'old']
    )
  })

  it('adds and preserves only an alumni pull grant across repeated cleanup runs', () => {
    const config = new Config(
      'members:\n  member: [alice]\nrepositories:\n  alumni:\n    visibility: public\n  other:\n    visibility: public\n    collaborators:\n      admin: [alice]\n'
    )
    for (let i = 0; i < 2; i++) {
      updateMembersConfig(config, ['alice'], 'remove', 'keep')
      grantAlumniAccess(config, ['alice'], 'alumni')
      assert.deepEqual(
        config
          .getResources(RepositoryCollaborator)
          .map(grant => [grant.repository, grant.username, grant.permission]),
        [['alumni', 'alice', 'pull']]
      )
      assert.equal(config.getResources(Member).length, 1)
    }
  })

  it('rejects missing, private or archived alumni repositories before mutations', () => {
    for (const definition of [
      '{}',
      'visibility: private',
      'visibility: public\n    archived: true'
    ]) {
      const config = new Config(
        `members:\n  member: [alice]\nrepositories:\n  alumni:\n    ${definition}\n`
      )
      assert.throws(
        () => validateAlumniRepository(config, 'alumni'),
        /public, non-archived/
      )
      assert.throws(() => validateAlumniRepository(config, 'missing'))
    }
  })

  it('requires explicit review of incomplete evidence and reports archived uncertainty', () => {
    const audit = {
      evidence: [],
      failures: [],
      unattributed: {},
      archivedAccessComplete: true,
      archivedAccess: [
        {username: 'alice', repository: 'old-private', permission: 'read'}
      ]
    }
    assert.deepEqual(candidatesNeedingReview(['alice', 'bob'], ['ALICE']), [
      'bob'
    ])
    // Required even when the scan reports no gaps.
    assert.deepEqual(candidatesNeedingReview(['alice'], []), ['alice'])
    const report = describeMemberUpdateReport(['alice', 'bob'], ['bob'], audit)
    assert.match(report, /No config changes generated/)
    assert.match(report, /old-private/)
    assert.match(report, /not a billing\/seat audit/)
  })

  it('writes review artifacts without saving config until candidate evidence is approved', async () => {
    const config = new Config(
      'members:\n  member: [alice, bob, dana]\nrepositories:\n  public:\n    visibility: public\n  archive:\n    archived: true\nteams:\n  core:\n    members:\n      maintainer: [alice]\n'
    )
    const configMock = mock.method(Config, 'FromPath', () => config)
    const saveMock = mock.method(config, 'save', () => {})
    let inaccessibleArchive = false
    const githubMock = mock.method(
      GitHub,
      'getGitHub',
      async () =>
        ({
          listInvitations: async () => [{login: 'Dana'}],
          client: {
            repos: {
              listForOrg: 'inventory',
              listCollaborators: 'archived',
              listActivities: 'activities'
            },
            pulls: {},
            issues: {},
            activity: {},
            paginate: Object.assign(
              async (endpoint: string) => {
                if (endpoint === 'archived')
                  throw Object.assign(new Error('denied'), {status: 403})
                if (endpoint !== 'inventory') return []
                return inaccessibleArchive
                  ? [{name: 'archive', archived: true}]
                  : [{name: 'public', visibility: 'public', html_url: 'url'}]
              },
              {
                iterator: async function* (endpoint: string) {
                  yield {
                    data:
                      endpoint === 'activities'
                        ? [
                            {
                              activity_type: 'push',
                              actor: {login: 'bob'},
                              timestamp: '2026-12-01T00:00:00Z'
                            }
                          ]
                        : []
                  }
                }
              }
            )
          }
        }) as unknown as GitHub
    )
    const dir = mkdtempSync(join(tmpdir(), 'member-audit-'))
    const cwd = process.cwd()
    const keys = [
      'CUTOFF_DATE',
      'LIMIT',
      'IGNORE',
      'ONLY',
      'ALUMNI_REPOSITORY',
      'REVIEWED_USERS',
      'PUBLIC_REPO_ACCESS',
      'ORGANIZATION_MEMBERSHIP'
    ]
    const original = Object.fromEntries(
      keys.map(key => [key, process.env[key]])
    )
    try {
      for (const key of keys) delete process.env[key]
      Object.assign(process.env, {
        CUTOFF_DATE: '2026-09-01',
        PUBLIC_REPO_ACCESS: 'remove',
        ORGANIZATION_MEMBERSHIP: 'keep'
      })
      process.chdir(dir)
      await runUpdateMembersWithReview()
      assert.equal(saveMock.mock.callCount(), 0)
      assert.equal(
        JSON.parse(readFileSync('MEMBER_ACTIVITY.json', 'utf8')).blocked,
        true
      )
      // dana is a pending invitee: reported, never a candidate.
      assert.equal(readFileSync('MEMBER_CANDIDATES.txt', 'utf8'), 'alice\n')
      assert.deepEqual(
        JSON.parse(readFileSync('MEMBER_ACTIVITY.json', 'utf8'))
          .pendingInvitations,
        ['dana']
      )
      assert.match(
        readFileSync('MEMBER_UPDATE_REPORT.md', 'utf8'),
        /### Pending invitations\n[^#]*- dana/
      )
      // The public artifact has no activity details, and per-user data only
      // for candidates (bob is active), with team roles for restoring them.
      const artifact = JSON.parse(readFileSync('MEMBER_ACTIVITY.json', 'utf8'))
      assert.equal(artifact.evidence, undefined)
      assert.deepEqual(artifact.lastActivitySeen, {})
      assert.deepEqual(Object.keys(artifact.before), ['alice'])
      assert.deepEqual(artifact.before.alice.teamRoles, [
        {team: 'core', role: 'maintainer'}
      ])
      // With only and no cutoff, an active user can be picked by hand; the
      // report says they were active.
      process.env.CUTOFF_DATE = ''
      process.env.ONLY = 'bob'
      await runUpdateMembersWithReview()
      assert.match(
        readFileSync('MEMBER_UPDATE_REPORT.md', 'utf8'),
        /- bob: not yet approved; last activity seen 2026-12-01/
      )
      process.env.CUTOFF_DATE = '2026-09-01'
      delete process.env.ONLY
      process.env.REVIEWED_USERS = 'alice'
      await runUpdateMembersWithReview()
      assert.equal(saveMock.mock.callCount(), 1)
      inaccessibleArchive = true
      process.env.ORGANIZATION_MEMBERSHIP = 'remove'
      await runUpdateMembersWithReview()
      assert.equal(saveMock.mock.callCount(), 1)
      const report = JSON.parse(readFileSync('MEMBER_ACTIVITY.json', 'utf8'))
      assert.equal(report.archivedAccessComplete, false)
      assert.equal(report.blocked, true)
      assert.equal(config.getResources(Member).length, 3)
    } finally {
      process.chdir(cwd)
      for (const key of keys) {
        if (original[key] === undefined) delete process.env[key]
        else process.env[key] = original[key]
      }
      configMock.mock.restore()
      saveMock.mock.restore()
      githubMock.mock.restore()
      rmSync(dir, {recursive: true, force: true})
    }
  })

  it('selects inactive outside collaborators and removes their direct grants', () => {
    const config = new Config(`
members:
  member:
    - alice
repositories:
  private-repo:
    visibility: private
    collaborators:
      push:
        - alice
        - carol
        - dave
  public-repo:
    visibility: public
    collaborators:
      pull:
        - carol
  old:
    archived: true
    collaborators:
      pull:
        - erin
`)
    assert.deepEqual(outsideCollaborators(config), ['carol', 'dave'])
    const selected = selectCandidates(
      outsideCollaborators(config),
      [
        {
          username: 'dave',
          createdAt: '2026-12-01T00:00:00Z',
          kind: 'push',
          url: '',
          repository: 'private-repo'
        }
      ],
      {
        cutoffDate: new Date('2026-09-01T00:00:00Z'),
        ignore: [],
        only: ['alice', 'carol', 'dave']
      }
    )
    assert.deepEqual(selected, ['carol'])
  })

  it('removes every non-archived grant of approved outside collaborators except their alumni grant, with the workflow defaults', async () => {
    // erin is a converted former member: her only grant is on alumni.
    const config = new Config(`
members:
  member:
    - alice
repositories:
  alumni:
    visibility: public
    collaborators:
      push:
        - carol
      pull:
        - erin
  private-repo:
    visibility: private
    collaborators:
      push:
        - alice
        - carol
  public-repo:
    visibility: public
    collaborators:
      admin:
        - carol
`)
    const configMock = mock.method(Config, 'FromPath', () => config)
    const saveMock = mock.method(config, 'save', () => {})
    const githubMock = mock.method(
      GitHub,
      'getGitHub',
      async () =>
        ({
          listInvitations: async () => [],
          client: {
            repos: {
              listForOrg: 'inventory',
              get: async () => ({
                data: {private: false, archived: false, visibility: 'public'}
              })
            },
            pulls: {},
            issues: {},
            activity: {},
            paginate: async () => []
          }
        }) as unknown as GitHub
    )
    const dir = mkdtempSync(join(tmpdir(), 'collaborator-audit-'))
    const cwd = process.cwd()
    const env = {
      SUBJECTS: 'outside-collaborators',
      CUTOFF_DATE: '2026-09-01',
      REVIEWED_USERS: 'carol',
      // Workflow defaults, which outside collaborators do not use.
      PUBLIC_REPO_ACCESS: 'retain',
      ORGANIZATION_MEMBERSHIP: 'keep',
      ALUMNI_REPOSITORY: 'alumni'
    }
    const original = Object.fromEntries(
      Object.keys(env).map(key => [key, process.env[key]])
    )
    try {
      Object.assign(process.env, env)
      process.chdir(dir)
      await runUpdateMembersWithReview()
      assert.equal(saveMock.mock.callCount(), 1)
      assert.deepEqual(
        config
          .getResources(RepositoryCollaborator)
          .map(
            grant => `${grant.repository}:${grant.username}:${grant.permission}`
          )
          .sort(),
        ['alumni:carol:push', 'alumni:erin:pull', 'private-repo:alice:push']
      )
      assert.equal(config.getResources(Member).length, 1)
      const report = JSON.parse(readFileSync('MEMBER_ACTIVITY.json', 'utf8'))
      assert.equal(report.subjects, 'outside-collaborators')
      assert.deepEqual(report.candidates, ['carol'])
      assert.equal(report.alumniRepository, 'alumni')
      assert.doesNotMatch(
        readFileSync('MEMBER_UPDATE_REPORT.md', 'utf8'),
        /convert/
      )
    } finally {
      process.chdir(cwd)
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      configMock.mock.restore()
      saveMock.mock.restore()
      githubMock.mock.restore()
      rmSync(dir, {recursive: true, force: true})
    }
  })

  it('refuses to remove membership for outside collaborators', async () => {
    const keys = ['SUBJECTS', 'ORGANIZATION_MEMBERSHIP', 'PUBLIC_REPO_ACCESS']
    const original = Object.fromEntries(
      keys.map(key => [key, process.env[key]])
    )
    try {
      Object.assign(process.env, {
        SUBJECTS: 'outside-collaborators',
        ORGANIZATION_MEMBERSHIP: 'remove',
        PUBLIC_REPO_ACCESS: 'remove'
      })
      await assert.rejects(runUpdateMembersWithReview(), /must be keep/)
    } finally {
      for (const key of keys) {
        if (original[key] === undefined) delete process.env[key]
        else process.env[key] = original[key]
      }
    }
  })
})
