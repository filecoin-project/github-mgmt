import 'reflect-metadata'
import assert from 'node:assert/strict'
import {describe, it} from 'node:test'
import {GitHub} from '../../src/github.js'
import {collectMemberActivity} from '../../src/actions/shared/member-activity.js'
import {describeMemberUpdateReport} from '../../src/actions/update-members-with-review.js'

const recent = '2026-12-01T12:00:00Z'
const old = '2020-01-01T00:00:00Z'

type Calls = {discussionCursors: (string | undefined)[]; overflow: string[]}

function activityClient(
  fail?: string,
  visibility = 'public',
  overrides: Record<string, unknown[]> = {},
  calls: Calls = {discussionCursors: [], overflow: []}
): GitHub {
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
    listTeams: [],
    listCommits: [
      {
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
    ...overrides
  }
  const paginate = Object.assign(
    async (endpoint: string) => {
      if (endpoint === fail)
        throw Object.assign(new Error('denied'), {status: 403})
      if (`${endpoint}:409` === fail)
        throw Object.assign(new Error('Git Repository is empty.'), {
          status: 409
        })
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
        if (query.includes('collaborators(affiliation: DIRECT')) {
          if (fail === 'collaborators')
            throw Object.assign(new Error('denied'), {status: 403})
          return {
            repository: {
              collaborators: {
                pageInfo: {hasNextPage: false, endCursor: null},
                edges: [
                  {
                    node: {login: 'alice'},
                    permissionSources: [
                      {
                        permission: 'READ',
                        roleName: 'read',
                        source: {__typename: 'Repository'}
                      }
                    ]
                  }
                ]
              }
            }
          }
        }
        if (query.includes('pullRequests(first:')) {
          if (fail === 'pullRequests')
            throw Object.assign(new Error('denied'), {status: 403})
          // An old pull request with a recent review; a pending review has no
          // submittedAt.
          return {
            repository: {
              pullRequests: connection([
                {
                  id: 'pull',
                  updatedAt: recent,
                  reviews: connection([
                    {
                      author: {login: 'reviewer'},
                      submittedAt: recent,
                      url: 'review-url'
                    },
                    {author: {login: 'pending'}, submittedAt: null, url: ''}
                  ])
                }
              ])
            }
          }
        }
        if (query.includes('discussions(first:')) {
          assert.match(query, /orderBy: \{field: UPDATED_AT, direction: DESC\}/)
          calls.discussionCursors.push(vars.cursor)
          if (vars.cursor === 'page3') throw new Error('read past the cutoff')
          if (vars.cursor === 'page2')
            return {
              repository: {
                discussions: connection(
                  [
                    {
                      id: 'stale',
                      author: {login: 'stale'},
                      createdAt: old,
                      updatedAt: old,
                      url: 'stale-url',
                      comments: connection([])
                    }
                  ],
                  'page3'
                )
              }
            }
          return {
            repository: {
              discussions: connection(
                [
                  {
                    id: 'discussion',
                    author: {login: 'discusser'},
                    createdAt: old,
                    updatedAt: recent,
                    url: 'discussion-url',
                    comments: connection(
                      [
                        {
                          id: 'comment',
                          author: {login: 'discussion-commenter'},
                          createdAt: old,
                          url: 'old-comment',
                          replies: connection(
                            [
                              {
                                id: 'nested',
                                author: {login: 'nested-replier'},
                                createdAt: recent,
                                url: 'nested-url'
                              }
                            ],
                            'replies2'
                          )
                        }
                      ],
                      'comments2'
                    )
                  }
                ],
                'page2'
              )
            }
          }
        }
        calls.overflow.push(`${vars.id}@${vars.cursor}`)
        // Comments past the first page, still with their nested replies.
        if (vars.id === 'discussion') {
          assert.equal(vars.cursor, 'comments2')
          assert.match(
            query,
            /on Discussion \{ comments\(first: 50, after: \$cursor\)/
          )
          assert.match(query, /replies\(first: 50\)/)
          return {
            node: {
              comments: connection([
                {
                  id: 'comment51',
                  author: {login: 'discussion-commenter'},
                  createdAt: old,
                  url: 'comment51-url',
                  replies: connection(
                    [
                      {
                        id: 'overflow',
                        author: {login: 'overflow-replier'},
                        createdAt: recent,
                        url: 'overflow-url'
                      }
                    ],
                    'replies3'
                  )
                }
              ])
            }
          }
        }
        assert.match(
          query,
          /on DiscussionComment \{ replies\(first: 50, after: \$cursor\)/
        )
        const replier: Record<string, string> = {
          'comment@replies2': 'replier',
          'comment51@replies3': 'late-replier'
        }
        const login = replier[`${vars.id}@${vars.cursor}`]
        assert.ok(login, `${vars.id}@${vars.cursor}`)
        return {
          node: {
            replies: connection([
              {
                id: `reply-${login}`,
                author: {login},
                createdAt: recent,
                url: `${login}-url`
              }
            ])
          }
        }
      }
    }
  } as unknown as GitHub
}

describe('member activity evidence', () => {
  it('reports private repository activity like public activity', async () => {
    const audit = await collectMemberActivity(
      activityClient(undefined, 'private'),
      new Date('2026-09-01'),
      ['reviewer', 'alice'],
      ['example']
    )
    assert.deepEqual(
      audit.evidence.find(item => item.username === 'reviewer'),
      {
        username: 'reviewer',
        createdAt: '2026-12-01T12:00:00Z',
        kind: 'submitted review',
        url: 'review-url',
        repository: 'example'
      }
    )
    assert.equal(audit.archivedAccess[0]?.repository, 'example')
  })
  it('does not scan or name repositories outside the config', async () => {
    const audit = await collectMemberActivity(
      activityClient('pullRequests', 'private'),
      new Date('2026-09-01'),
      ['reviewer', 'alice'],
      []
    )
    assert.deepEqual(audit.evidence, [])
    assert.deepEqual(audit.archivedAccess, [])
    assert.doesNotMatch(JSON.stringify(audit), /example/)
  })
  it('treats an empty repository as having no commits, not as a failure', async () => {
    for (const [fail, failed] of [
      ['listCommits:409', false],
      ['listCommits', true]
    ] as const) {
      const audit = await collectMemberActivity(
        activityClient(fail),
        new Date('2026-09-01'),
        ['pusher'],
        ['example']
      )
      assert.equal(
        audit.failures.some(failure => failure.source === 'commit authors'),
        failed,
        fail
      )
      assert.ok(audit.evidence.some(item => item.username === 'pusher'))
    }
  })

  it('stops paging each source at the cutoff and sends the expected parameters', async () => {
    const since = new Date('2026-09-01')
    const requested: string[] = []
    const params: Record<string, Record<string, unknown>> = {}
    // Each source's first page ends before the cutoff; its second page must
    // never be requested.
    const pages: Record<string, unknown[][]> = {
      listActivities: [
        [
          {activity_type: 'push', actor: {login: 'a'}, timestamp: recent},
          {activity_type: 'push', actor: {login: 'b'}, timestamp: old}
        ],
        [{activity_type: 'push', actor: {login: 'c'}, timestamp: old}]
      ],
      listForRepo: [
        [
          {user: {login: 'a'}, created_at: recent, html_url: 'u'},
          {user: {login: 'b'}, created_at: old, html_url: 'u'}
        ],
        [{user: {login: 'c'}, created_at: old, html_url: 'u'}]
      ],
      listReleases: [
        [
          {
            draft: false,
            author: {login: 'a'},
            created_at: old,
            published_at: old,
            html_url: 'u'
          }
        ],
        [
          {
            draft: false,
            author: {login: 'c'},
            created_at: old,
            published_at: old,
            html_url: 'u'
          }
        ]
      ]
    }
    const endpoints = Object.fromEntries(
      [
        ...Object.keys(pages),
        'listForOrg',
        'listCommentsForRepo',
        'listReviewCommentsForRepo',
        'listCommitCommentsForRepo',
        'listCommits',
        'listRepoEvents'
      ].map(key => [key, key])
    )
    let pullRequestQueries = 0
    let collaboratorQueries = 0
    const client = {
      graphql: async (query: string) => {
        if (query.includes('collaborators(affiliation: DIRECT')) {
          collaboratorQueries++
          return {
            repository: {
              collaborators: {
                pageInfo: {hasNextPage: false, endCursor: null},
                edges: []
              }
            }
          }
        }
        assert.match(query, /orderBy: \{field: UPDATED_AT, direction: DESC\}/)
        pullRequestQueries++
        return {
          repository: {
            pullRequests: {
              nodes: [
                {
                  id: 'p',
                  updatedAt: old,
                  reviews: {
                    nodes: [],
                    pageInfo: {hasNextPage: false, endCursor: null}
                  }
                }
              ],
              pageInfo: {hasNextPage: true, endCursor: 'next'}
            }
          }
        }
      },
      repos: endpoints,
      pulls: endpoints,
      issues: endpoints,
      activity: endpoints,
      paginate: Object.assign(
        async (endpoint: string, request: Record<string, unknown>) => {
          params[endpoint] = request
          return endpoint === 'listForOrg'
            ? [{name: 'example', visibility: 'public', archived: true}]
            : []
        },
        {
          iterator: async function* (
            endpoint: string,
            request: Record<string, unknown>
          ) {
            params[endpoint] = request
            for (const [index, data] of (pages[endpoint] ?? [[]]).entries()) {
              requested.push(`${endpoint} page ${index + 1}`)
              yield {data}
            }
          }
        }
      )
    }
    await collectMemberActivity(
      {client} as unknown as GitHub,
      since,
      ['a'],
      ['example']
    )
    assert.deepEqual(requested.sort(), [
      'listActivities page 1',
      'listForRepo page 1',
      'listReleases page 1'
    ])
    const sinceIso = since.toISOString()
    assert.equal(params.listCommentsForRepo.since, sinceIso)
    assert.equal(params.listReviewCommentsForRepo.since, sinceIso)
    assert.equal(params.listCommits.since, sinceIso)
    assert.deepEqual(
      [
        params.listForRepo.state,
        params.listForRepo.sort,
        params.listForRepo.direction
      ],
      ['all', 'created', 'desc']
    )
    // Pull requests: one query, stopped at the first one older than the cutoff.
    assert.equal(pullRequestQueries, 1)
    assert.equal(collaboratorQueries, 1)
  })

  it('counts pushes, commit authors, reviews without inline comments, releases, tags and Discussion replies', async () => {
    const calls: Calls = {discussionCursors: [], overflow: []}
    const audit = await collectMemberActivity(
      activityClient(undefined, 'public', {}, calls),
      new Date('2026-09-01'),
      [
        'reviewer',
        'pending',
        'pusher',
        'author',
        'publisher',
        'tagger',
        'nested-replier',
        'replier',
        'overflow-replier',
        'late-replier',
        'discusser',
        'stale',
        'alice'
      ],
      ['example']
    )
    for (const username of [
      'reviewer',
      'pusher',
      'author',
      'publisher',
      'tagger',
      'nested-replier',
      'replier',
      'overflow-replier',
      'late-replier'
    ])
      assert.ok(
        audit.evidence.some(item => item.username === username),
        username
      )
    for (const username of ['pending', 'discusser', 'stale'])
      assert.ok(
        !audit.evidence.some(item => item.username === username),
        username
      )
    // Stops at the first discussion last updated before the cutoff.
    assert.deepEqual(calls.discussionCursors, [null, 'page2'])
    // Reply and comment overflow pages, each fetched once.
    assert.deepEqual(calls.overflow.sort(), [
      'comment51@replies3',
      'comment@replies2',
      'discussion@comments2'
    ])
    assert.deepEqual(audit.archivedAccess, [
      {username: 'alice', repository: 'example', permission: 'read'}
    ])
    assert.deepEqual(audit.failures, [])
  })

  it('records inaccessible sources and repositories as failures, preserving other positive evidence', async () => {
    const audit = await collectMemberActivity(
      activityClient('pullRequests'),
      new Date('2026-09-01'),
      ['reviewer', 'pusher'],
      ['example', 'hidden']
    )
    assert.ok(
      audit.failures.some(
        failure =>
          failure.source === 'submitted reviews' && failure.status === 403
      )
    )
    assert.ok(audit.failures.some(failure => failure.repository === 'hidden'))
    assert.ok(audit.evidence.some(item => item.username === 'pusher'))
  })

  it('does not silently treat failed Discussion or archived access queries as empty', async () => {
    for (const endpoint of ['graphql', 'collaborators']) {
      const audit = await collectMemberActivity(
        activityClient(endpoint),
        new Date('2026-09-01'),
        ['alice'],
        ['example']
      )
      assert.ok(audit.failures.length > 0, endpoint)
    }
  })

  it('summarises failures by source and counts unattributed items per repository', async () => {
    const audit = await collectMemberActivity(
      activityClient('pullRequests', 'public', {
        listForRepo: Array.from({length: 60}, (_, i) => ({
          user: null,
          created_at: recent,
          html_url: `ghost-${i}`
        }))
      }),
      new Date('2026-09-01'),
      ['alice'],
      ['example']
    )
    assert.deepEqual(audit.unattributed, {example: 60})
    const failures = [
      ...audit.failures,
      ...Array.from({length: 60}, (_, i) => ({
        repository: `r${i}`,
        source: 'submitted reviews',
        status: 403,
        message: 'denied'
      }))
    ]
    const report = describeMemberUpdateReport(['alice'], ['alice'], {
      ...audit,
      failures
    })
    assert.match(
      report,
      /- submitted reviews: failed on 61 repositories \(HTTP 403: denied\)/
    )
    assert.match(report, /- example submitted reviews: HTTP 403: denied/)
    assert.match(report, /- 11 more are in MEMBER_ACTIVITY.json/)
    assert.match(report, /- example: 60/)
    assert.match(report, /Tags created more than 30 days ago/)
  })
})
