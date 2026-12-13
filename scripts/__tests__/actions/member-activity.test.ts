import 'reflect-metadata'
import assert from 'node:assert/strict'
import {describe, it} from 'node:test'
import {GitHub} from '../../src/github.js'
import {collectMemberActivity} from '../../src/actions/shared/member-activity.js'

const recent = '2026-12-01T12:00:00Z'
const old = '2020-01-01T00:00:00Z'

function activityClient(fail?: string, visibility = 'public'): GitHub {
  const rows: Record<string, unknown[]> = {
    listForOrg: [
      {
        name: 'example',
        visibility,
        html_url: 'https://github.com/default/example',
        has_discussions: true,
        archived: true
      }
    ],
    listActivities: [
      {activity_type: 'push', actor: {login: 'pusher'}, timestamp: recent}
    ],
    listForRepo: [
      {user: {login: 'opener'}, created_at: recent, html_url: 'issue-url'}
    ],
    listCommentsForRepo: [
      {user: {login: 'commenter'}, created_at: recent, html_url: 'comment-url'}
    ],
    listReviewCommentsForRepo: [
      {user: {login: 'inline'}, created_at: recent, html_url: 'inline-url'}
    ],
    listCommitCommentsForRepo: [
      {
        user: {login: 'commit-commenter'},
        created_at: recent,
        html_url: 'commit-comment-url'
      }
    ],
    list: [{number: 1, created_at: old, updated_at: recent}],
    listReviews: [
      {
        user: {login: 'reviewer'},
        state: 'APPROVED',
        submitted_at: recent,
        html_url: 'review-url'
      },
      {user: {login: 'pending'}, state: 'PENDING'}
    ],
    listBranches: [{name: 'main'}, {name: 'feature'}],
    listCommits: [
      {
        sha: 'abc',
        author: {login: 'author'},
        commit: {author: {date: recent}},
        html_url: 'commit-url'
      }
    ],
    listReleases: [
      {
        draft: false,
        author: {login: 'publisher'},
        published_at: recent,
        html_url: 'release-url'
      }
    ],
    listRepoEvents: [
      {
        type: 'CreateEvent',
        actor: {login: 'tagger'},
        created_at: recent,
        payload: {ref_type: 'tag', ref: 'v1'}
      }
    ],
    listCollaborators: [{login: 'alice', role_name: 'read'}]
  }
  const paginate = Object.assign(
    async (endpoint: string) => {
      if (endpoint === fail)
        throw Object.assign(new Error('denied'), {status: 403})
      return rows[endpoint] ?? []
    },
    {
      iterator: async function* (endpoint: string) {
        if (endpoint === fail)
          throw Object.assign(new Error('denied'), {status: 403})
        yield {data: rows[endpoint] ?? []}
      }
    }
  )
  const endpoints = Object.fromEntries(Object.keys(rows).map(key => [key, key]))
  return {
    client: {
      repos: endpoints,
      pulls: endpoints,
      issues: endpoints,
      activity: endpoints,
      paginate,
      graphql: async (query: string, vars: {id?: string; cursor?: string}) => {
        if (fail === 'graphql') throw new Error('partial GraphQL result')
        const connection = (nodes: unknown[], next: string | null = null) => ({
          nodes,
          pageInfo: {hasNextPage: next !== null, endCursor: next}
        })
        if (query.includes('discussions(first:'))
          return {
            repository: {
              discussions: connection([
                {
                  id: 'discussion',
                  author: {login: 'discusser'},
                  createdAt: old,
                  url: 'discussion-url'
                }
              ])
            }
          }
        if (vars.id === 'discussion')
          return {
            node: {
              comments: connection([
                {
                  id: 'comment',
                  author: {login: 'discussion-commenter'},
                  createdAt: old,
                  url: 'old-comment'
                }
              ])
            }
          }
        if (!vars.cursor) return {node: {replies: connection([], 'page2')}}
        return {
          node: {
            replies: connection([
              {
                id: 'reply',
                author: {login: 'replier'},
                createdAt: recent,
                url: 'reply-url'
              }
            ])
          }
        }
      }
    }
  } as unknown as GitHub
}

describe('member activity evidence', () => {
  it('does not expose non-public activity URLs or unconfigured repository names', async () => {
    const audit = await collectMemberActivity(
      activityClient(undefined, 'private'),
      new Date('2026-09-01'),
      ['reviewer', 'alice'],
      []
    )
    assert.equal(
      audit.evidence.find(item => item.username === 'reviewer')?.url,
      ''
    )
    assert.equal(audit.archivedAccess[0]?.repository, 'Non-public repository 1')
    assert.doesNotMatch(JSON.stringify(audit), /review-url|example/)
  })
  it('counts reviews without inline comments, authors separately from pushers, releases, tags and paginated Discussion replies', async () => {
    const audit = await collectMemberActivity(
      activityClient(),
      new Date('2026-09-01'),
      [
        'reviewer',
        'pending',
        'author',
        'pusher',
        'publisher',
        'tagger',
        'replier',
        'alice'
      ],
      ['example']
    )
    for (const username of [
      'reviewer',
      'author',
      'pusher',
      'publisher',
      'tagger',
      'replier'
    ])
      assert.ok(
        audit.evidence.some(item => item.username === username),
        username
      )
    assert.equal(
      audit.evidence.filter(item => item.username === 'author').length,
      1
    )
    assert.ok(!audit.evidence.some(item => item.username === 'pending'))
    assert.deepEqual(audit.archivedAccess, [
      {username: 'alice', repository: 'example', permission: 'read'}
    ])
    assert.ok(audit.gaps.some(gap => gap.includes('Tag creation')))
  })

  it('records inaccessible categories and repositories as gaps, preserving other positive evidence', async () => {
    const audit = await collectMemberActivity(
      activityClient('listReviews'),
      new Date('2026-09-01'),
      ['reviewer', 'author'],
      ['example', 'hidden']
    )
    assert.ok(
      audit.gaps.some(
        gap => gap.includes('submitted reviews') && gap.includes('403')
      )
    )
    assert.ok(audit.gaps.some(gap => gap.includes('hidden')))
    assert.ok(audit.evidence.some(item => item.username === 'author'))
  })

  it('does not silently treat failed Discussion or archived access queries as empty', async () => {
    for (const endpoint of ['graphql', 'listCollaborators']) {
      const audit = await collectMemberActivity(
        activityClient(endpoint),
        new Date('2026-09-01'),
        ['alice'],
        []
      )
      assert.ok(audit.gaps.some(gap => gap.includes('collection failed')))
    }
  })
})
