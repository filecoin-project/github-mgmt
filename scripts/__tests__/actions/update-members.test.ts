import 'reflect-metadata'

import assert from 'node:assert'
import {describe, it, mock} from 'node:test'
import {mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {GitHub} from '../../src/github.js'
import {Config} from '../../src/yaml/config.js'
import {
  parseCutoffDate,
  parseLimit,
  parseOrganizationMembership,
  parseSubjects,
  outsideCollaborators,
  selectMembersForUpdate,
  updateMembersConfig,
  validateAlumniRepository,
  candidatesNeedingReview,
  describeMemberUpdateReport,
  runUpdateMembers
} from '../../src/actions/update-members.js'
import {Member} from '../../src/resources/member.js'
import {TeamMember} from '../../src/resources/team-member.js'
import {RepositoryCollaborator} from '../../src/resources/repository-collaborator.js'

describe('update members', () => {
  it('adds and preserves only an alumni pull grant across repeated cleanup runs', () => {
    const config = new Config(
      'members:\n  member: [alice]\nrepositories:\n  alumni:\n    visibility: public\n  other:\n    visibility: public\n    collaborators:\n      admin: [alice]\n'
    )
    for (let i = 0; i < 2; i++) {
      updateMembersConfig(config, ['alice'], 'remove', 'keep', 'alumni')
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
      const before = config.toString()
      assert.throws(
        () =>
          updateMembersConfig(config, ['alice'], 'remove', 'remove', 'alumni'),
        /public, non-archived/
      )
      assert.equal(config.toString(), before)
      assert.throws(() => validateAlumniRepository(config, 'missing'))
    }
  })

  it('does not pretend to revoke explicit archived grants', () => {
    const config = new Config(
      'members:\n  member: [alice]\nrepositories:\n  archive:\n    archived: true\n    collaborators:\n      push: [alice]\n'
    )
    updateMembersConfig(config, ['alice'], 'remove', 'keep')
    assert.equal(config.getResources(RepositoryCollaborator).length, 1)
  })

  it('requires explicit review of incomplete evidence and reports archived uncertainty', () => {
    const audit = {
      evidence: [],
      gaps: ['tags unavailable'],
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
    const config = new Config('members:\n  member: [alice, bob]\n')
    const configMock = mock.method(Config, 'FromPath', () => config)
    const saveMock = mock.method(config, 'save', () => {})
    let inaccessibleArchive = false
    const githubMock = mock.method(
      GitHub,
      'getGitHub',
      async () =>
        ({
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
      await runUpdateMembers()
      assert.equal(saveMock.mock.callCount(), 0)
      assert.equal(
        JSON.parse(readFileSync('MEMBER_ACTIVITY.json', 'utf8')).blocked,
        true
      )
      assert.equal(readFileSync('MEMBER_CANDIDATES.txt', 'utf8'), 'alice\n')
      // bob is active; the public artifact keeps evidence for candidates only.
      assert.deepEqual(
        JSON.parse(readFileSync('MEMBER_ACTIVITY.json', 'utf8')).evidence,
        []
      )
      process.env.REVIEWED_USERS = 'alice'
      await runUpdateMembers()
      assert.equal(saveMock.mock.callCount(), 1)
      inaccessibleArchive = true
      process.env.ORGANIZATION_MEMBERSHIP = 'remove'
      await runUpdateMembers()
      assert.equal(saveMock.mock.callCount(), 1)
      const report = JSON.parse(readFileSync('MEMBER_ACTIVITY.json', 'utf8'))
      assert.equal(report.archivedAccessComplete, false)
      assert.equal(report.blocked, true)
      assert.equal(config.getResources(Member).length, 2)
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
    const selected = selectMembersForUpdate(
      config,
      [{username: 'dave', latestActivity: new Date('2026-12-01T00:00:00Z')}],
      {
        cutoffDate: new Date('2026-09-01T00:00:00Z'),
        ignore: [],
        only: ['alice', 'carol', 'dave'],
        publicRepoAccess: 'remove',
        organizationMembership: 'keep',
        subjects: 'outside-collaborators'
      }
    )
    assert.deepEqual(selected, ['carol'])
  })

  it('removes every non-archived grant of approved outside collaborators with the workflow defaults', async () => {
    const config = new Config(`
members:
  member:
    - alice
repositories:
  alumni:
    visibility: public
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
          client: {
            repos: {listForOrg: 'inventory'},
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
      await runUpdateMembers()
      assert.equal(saveMock.mock.callCount(), 1)
      assert.deepEqual(
        config
          .getResources(RepositoryCollaborator)
          .map(grant => [grant.repository, grant.username]),
        [['private-repo', 'alice']]
      )
      assert.equal(config.getResources(Member).length, 1)
      const report = JSON.parse(readFileSync('MEMBER_ACTIVITY.json', 'utf8'))
      assert.equal(report.subjects, 'outside-collaborators')
      assert.deepEqual(report.candidates, ['carol'])
      assert.equal(report.alumniRepository, undefined)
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
      await assert.rejects(runUpdateMembers(), /must be keep/)
    } finally {
      for (const key of keys) {
        if (original[key] === undefined) delete process.env[key]
        else process.env[key] = original[key]
      }
    }
  })

  it('requires cutoff date or only list', () => {
    const config = new Config('members:\n  member:\n    - alice\n')

    assert.throws(() =>
      selectMembersForUpdate(config, [], {
        ignore: [],
        only: [],
        publicRepoAccess: 'retain',
        organizationMembership: 'keep'
      })
    )
  })

  it('validates workflow inputs', () => {
    assert.equal(
      parseCutoffDate('2025-01-02')?.toISOString(),
      '2025-01-02T00:00:00.000Z'
    )
    assert.equal(parseLimit('2'), 2)
    assert.equal(parseOrganizationMembership('keep'), 'keep')
    assert.equal(parseOrganizationMembership('remove'), 'remove')
    assert.throws(() => parseCutoffDate('01-02-2025'))
    assert.throws(() => parseLimit('0'))
    assert.throws(() => parseOrganizationMembership('invalid'))
    assert.equal(parseSubjects(''), 'members')
    assert.equal(
      parseSubjects('outside-collaborators'),
      'outside-collaborators'
    )
    assert.throws(() => parseSubjects('everyone'))
  })

  it('selects inactive members with only, ignore, limit, and KEEP handling', () => {
    const config = new Config(`
members:
  member:
    - active
    - ignored
    - kept # KEEP: manual exception
    - manual
    - never-active
    - old
`)

    const selected = selectMembersForUpdate(
      config,
      [
        {username: 'active', latestActivity: new Date('2025-01-01T00:00:00Z')},
        {username: 'old', latestActivity: new Date('2023-01-01T00:00:00Z')}
      ],
      {
        cutoffDate: new Date('2024-01-01T00:00:00Z'),
        limit: 2,
        ignore: ['ignored'],
        only: ['active', 'ignored', 'kept', 'manual', 'never-active', 'old'],
        publicRepoAccess: 'retain',
        organizationMembership: 'keep'
      }
    )

    assert.deepEqual(selected, ['manual', 'never-active'])
  })

  it('retains effective public repository access when configured', () => {
    const config = new Config(`
members:
  member:
    - alice
repositories:
  private-repo:
    collaborators:
      pull:
        - alice
    teams:
      admin:
        - maintainers
    visibility: private
  public-repo:
    collaborators:
      pull:
        - alice
    teams:
      push:
        - maintainers
    visibility: public
teams:
  maintainers:
    members:
      member:
        - alice
`)

    updateMembersConfig(config, ['alice'], 'retain', 'keep')

    assert.equal(
      config
        .getResources(TeamMember)
        .some(teamMember => teamMember.username === 'alice'),
      false
    )
    assert.equal(
      config
        .getResources(RepositoryCollaborator)
        .some(
          collaborator =>
            collaborator.username === 'alice' &&
            collaborator.repository === 'private-repo'
        ),
      false
    )

    const publicCollaborator = config
      .getResources(RepositoryCollaborator)
      .find(
        collaborator =>
          collaborator.username === 'alice' &&
          collaborator.repository === 'public-repo'
      )

    assert.equal(publicCollaborator?.permission, 'push')
  })

  it('removes public repository access when configured', () => {
    const config = new Config(`
members:
  member:
    - alice
repositories:
  public-repo:
    collaborators:
      pull:
        - alice
    teams:
      push:
        - maintainers
    visibility: public
teams:
  maintainers:
    members:
      member:
        - alice
`)

    updateMembersConfig(config, ['alice'], 'remove', 'keep')

    assert.equal(
      config
        .getResources(RepositoryCollaborator)
        .some(collaborator => collaborator.username === 'alice'),
      false
    )
  })

  it('removes organization membership when configured', () => {
    const config = new Config(`
members:
  member:
    - alice
    - bob
repositories:
  public-repo:
    visibility: public
`)

    updateMembersConfig(config, ['alice'], 'remove', 'remove')

    assert.deepEqual(
      config.getResources(Member).map(member => member.username),
      ['bob']
    )
  })
})
