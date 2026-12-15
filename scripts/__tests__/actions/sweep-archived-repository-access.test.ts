import assert from 'node:assert'
import {describe, it} from 'node:test'
import type {GitHub} from '../../src/github.js'
import {
  createArchivedAccessApi,
  sweepArchivedRepositoryAccess,
  type ArchivedAccessApi,
  type FoundGrant,
  type SweepOptions
} from '../../src/actions/shared/archived-repository-access.js'
import {
  describeSweepComments,
  describeSweepTsv
} from '../../src/actions/shared/describe-archived-repository-access.js'

type FakeOrg = {
  repositories: {name: string; archived: boolean}[]
  grants: Record<string, FoundGrant[]>
  members: string[]
  failRemovals?: string[]
  ignoreRemovals?: string[]
  // Removals that are still listed for this many re-reads.
  slowRemovals?: Map<string, number>
  unreadable?: string[]
  failMembers?: boolean
}

const key = (repository: string, grant: FoundGrant): string =>
  `${repository}:${grant.kind}:${grant.name}`

function fakeApi(org: FakeOrg): ArchivedAccessApi & {removed: string[]} {
  const removed: string[] = []
  return {
    removed,
    async listRepositories() {
      return org.repositories
    },
    async listGrants(repository) {
      const slow: FoundGrant[] = []
      for (const [k, reads] of org.slowRemovals ?? []) {
        if (
          !removed.includes(k) ||
          !k.startsWith(`${repository}:`) ||
          reads === 0
        )
          continue
        org.slowRemovals!.set(k, reads - 1)
        slow.push({kind: 'user', name: k.split(':')[2], permission: 'read'})
      }
      return [...(org.grants[repository] ?? []), ...slow]
    },
    async removeGrant(repository, grant) {
      removed.push(key(repository, grant))
      if (org.failRemovals?.includes(key(repository, grant))) {
        throw new Error('HTTP 403')
      }
      if (org.ignoreRemovals?.includes(key(repository, grant))) return
      org.grants[repository] = org.grants[repository].filter(
        g => key(repository, g) !== key(repository, grant)
      )
    },
    async listCollaborators(repository) {
      if (org.unreadable?.includes(repository)) {
        throw Object.assign(new Error('Not Found'), {status: 404})
      }
      return (org.grants[repository] ?? [])
        .filter(g => g.kind === 'user')
        .map(g => g.name)
    },
    async listMembers() {
      if (org.failMembers) throw new Error('HTTP 502')
      return org.members
    }
  }
}

function exampleOrg(): FakeOrg {
  return {
    repositories: [
      {name: 'old-a', archived: true},
      {name: 'old-b', archived: true},
      {name: 'active', archived: false}
    ],
    grants: {
      'old-a': [
        {kind: 'user', name: 'Member', permission: 'admin'},
        {kind: 'user', name: 'gone', permission: 'write'},
        {kind: 'user', name: 'still-active', permission: 'read'},
        {
          kind: 'team',
          name: 'venus',
          permission: 'push',
          fromOrganizationRole: false
        },
        {
          kind: 'team',
          name: 'security-managers',
          permission: 'pull',
          fromOrganizationRole: true
        }
      ],
      'old-b': [{kind: 'user', name: 'gone', permission: 'read'}],
      active: [{kind: 'user', name: 'still-active', permission: 'write'}]
    },
    members: ['member']
  }
}

function sweep(api: ArchivedAccessApi, options: Partial<SweepOptions> = {}) {
  return sweepArchivedRepositoryAccess(api, {
    dryRun: false,
    repositories: [],
    sleep: async () => {},
    ...options
  })
}

function results(
  grants: {repository: string; kind: string; name: string; result: string}[]
): Record<string, string> {
  return Object.fromEntries(
    grants.map(g => [`${g.repository}:${g.kind}:${g.name}`, g.result])
  )
}

describe('archived repository access sweep', () => {
  it('reports every grant without changing anything in a dry run', async () => {
    const api = fakeApi(exampleOrg())
    const result = await sweep(api, {dryRun: true})
    assert.deepEqual(api.removed, [])
    assert.deepEqual(result.repositories, ['old-a', 'old-b'])
    assert.deepEqual(results(result.grants), {
      'old-a:user:Member': 'would remove',
      'old-a:user:gone': 'would remove',
      'old-a:user:still-active': 'would remove',
      'old-a:team:venus': 'would remove',
      'old-a:team:security-managers':
        'skipped: access comes from an organization role',
      'old-b:user:gone': 'would remove'
    })
    // Members and users with a grant on an active repository are not alumni.
    assert.deepEqual(result.alumniCandidates, ['gone'])
  })

  it('removes and verifies every grant except organization-role teams', async () => {
    const org = exampleOrg()
    const api = fakeApi(org)
    const result = await sweep(api)
    assert.deepEqual(api.removed, [
      'old-a:user:Member',
      'old-a:user:gone',
      'old-a:user:still-active',
      'old-a:team:venus',
      'old-b:user:gone'
    ])
    assert.deepEqual(
      org.grants['old-a'].map(g => g.name),
      ['security-managers']
    )
    assert.deepEqual(result.alumniCandidates, ['gone'])
  })

  it('marks failed and unconfirmed removals and keeps those users off the alumni list', async () => {
    const org = exampleOrg()
    org.failRemovals = ['old-b:user:gone', 'old-a:team:venus']
    org.ignoreRemovals = ['old-a:user:Member']
    const result = await sweep(fakeApi(org))
    const byKey = results(result.grants)
    assert.equal(byKey['old-b:user:gone'], 'failed: HTTP 403')
    assert.equal(byKey['old-a:team:venus'], 'failed: HTTP 403')
    assert.equal(byKey['old-a:user:Member'], 'still present after removal')
    assert.deepEqual(result.alumniCandidates, [])
  })

  it('re-reads until slow removals take effect', async () => {
    const org = exampleOrg()
    org.slowRemovals = new Map([['old-b:user:gone', 1]])
    const delays: number[] = []
    const result = await sweep(fakeApi(org), {
      repositories: ['old-b'],
      sleep: async ms => {
        delays.push(ms)
      }
    })
    assert.equal(results(result.grants)['old-b:user:gone'], 'removed')
    assert.deepEqual(delays, [0, 3000])
  })

  it('limits the sweep to named archived repositories and rejects others before changing anything', async () => {
    const api = fakeApi(exampleOrg())
    const result = await sweep(api, {repositories: ['OLD-B', 'old-b']})
    assert.deepEqual(api.removed, ['old-b:user:gone'])
    assert.equal(result.limited, true)

    const untouched = fakeApi(exampleOrg())
    await assert.rejects(
      sweep(untouched, {repositories: ['old-a', 'active', 'missing']}),
      /Not archived repositories in this organization: active, missing/
    )
    assert.deepEqual(untouched.removed, [])
  })

  it('journals each repository before removing and stops when asked', async () => {
    const api = fakeApi(exampleOrg())
    const journal: string[] = []
    const result = await sweep(api, {
      onJournal: (event, g) => journal.push(`${event} ${g.name} ${g.result}`),
      shouldStop: () => api.removed.length >= 2
    })
    assert.deepEqual(journal, [
      'found Member would remove',
      'found gone would remove',
      'found still-active would remove',
      'found venus would remove',
      'found security-managers skipped: access comes from an organization role',
      'result Member removed',
      'result gone removed'
    ])
    assert.equal(result.error, 'the run was cancelled')
    assert.equal(
      results(result.grants)['old-a:team:venus'],
      'not attempted: the sweep stopped first'
    )
    assert.match(describeSweepComments(result, 'example')[0], /stopped before/)
  })

  it('keeps the sweep result when alumni candidates cannot be computed', async () => {
    const org = exampleOrg()
    org.failMembers = true
    const result = await sweep(fakeApi(org), {repositories: ['old-b']})
    assert.equal(result.alumniError, 'HTTP 502')
    assert.equal(result.error, undefined)
    const comment = describeSweepComments(result, 'example')[0]
    assert.match(comment, /Every repository was handled, but alumni/)
    assert.doesNotMatch(comment, /stopped before/)
  })

  it('treats a user and a team with the same name as separate grants', async () => {
    const org = exampleOrg()
    org.grants['old-b'] = [
      {kind: 'user', name: 'maintainers', permission: 'read'},
      {
        kind: 'team',
        name: 'maintainers',
        permission: 'push',
        fromOrganizationRole: false
      }
    ]
    org.failRemovals = ['old-b:team:maintainers']
    const result = await sweep(fakeApi(org), {repositories: ['old-b']})
    assert.deepEqual(results(result.grants), {
      'old-b:user:maintainers': 'removed',
      'old-b:team:maintainers': 'failed: HTTP 403'
    })
  })

  it('skips security advisory forks in the alumni check', async () => {
    const org = exampleOrg()
    org.repositories.push({name: 'lotus-ghsa-589v-w4xj-cvfq', archived: false})
    org.unreadable = ['lotus-ghsa-589v-w4xj-cvfq']
    const result = await sweep(fakeApi(org), {dryRun: true})
    assert.equal(result.alumniError, undefined)
    assert.deepEqual(result.alumniCandidates, ['gone'])
  })
})

describe('archived repository access API', () => {
  function clientWithSources(
    sources: {roleName: string | null; typename: string}[]
  ) {
    return {
      paginate: async () => [],
      repos: {listTeams: () => {}},
      graphql: async () => ({
        repository: {
          collaborators: {
            pageInfo: {hasNextPage: false, endCursor: null},
            edges: [
              {
                node: {login: 'someone'},
                permission: 'ADMIN',
                permissionSources: sources.map(s => ({
                  permission: 'WRITE',
                  roleName: s.roleName,
                  source: {__typename: s.typename}
                }))
              }
            ]
          }
        }
      })
    } as unknown as GitHub['client']
  }

  it('reports the direct role, not a higher one from a team', async () => {
    const api = createArchivedAccessApi(
      clientWithSources([
        {roleName: 'admin', typename: 'Team'},
        {roleName: 'triage', typename: 'Repository'}
      ]),
      'example'
    )
    assert.deepEqual(await api.listGrants('old-a'), [
      {kind: 'user', name: 'someone', permission: 'triage'}
    ])
  })

  it('records the highest role when the direct source is not visible', async () => {
    const api = createArchivedAccessApi(
      clientWithSources([{roleName: null, typename: 'Organization'}]),
      'example'
    )
    assert.deepEqual(await api.listGrants('old-a'), [
      {kind: 'user', name: 'someone', permission: 'admin (highest role)'}
    ])
  })
})

describe('archived repository access report', () => {
  it('splits long reports into comments that each repeat the table header', async () => {
    const org = exampleOrg()
    org.grants['old-a'] = Array.from({length: 200}, (_, i) => ({
      kind: 'user' as const,
      name: `user-${i}`,
      permission: 'read'
    }))
    const result = await sweep(fakeApi(org), {dryRun: true})
    const comments = describeSweepComments(
      result,
      'example',
      'https://example.test/run/1',
      3000
    )
    assert.ok(comments.length > 1)
    for (const comment of comments) {
      assert.ok(comment.length <= 3000)
      assert.match(comment, /\| Repository \| Kind \| Name \| Permission \|/)
    }
    assert.match(comments[0], /Nothing was changed\. 201 grants on 2 archived/)
    assert.match(comments[0], /https:\/\/example\.test\/run\/1/)
    assert.equal(
      (comments.join('\n').match(/^\| old-/gm) ?? []).length,
      result.grants.length
    )
  })

  it('keeps multi-line errors on one table row', async () => {
    const org = exampleOrg()
    org.failRemovals = ['old-b:user:gone']
    const api = fakeApi(org)
    api.removeGrant = async () => {
      throw new Error('Forbidden\nPolicy | denied')
    }
    const result = await sweep(api, {repositories: ['old-b']})
    assert.match(
      describeSweepComments(result, 'example')[0],
      /^\| old-b \| user \| gone \| read \| failed: Forbidden Policy \\\| denied \|$/m
    )
  })

  it('writes a tab-separated log', () => {
    assert.equal(
      describeSweepTsv([
        {
          repository: 'old-a',
          kind: 'user',
          name: 'gone',
          permission: 'write',
          result: 'failed: bad\tvalue'
        }
      ]),
      'repository\tkind\tname\tpermission\tresult\nold-a\tuser\tgone\twrite\tfailed: bad value\n'
    )
  })
})
