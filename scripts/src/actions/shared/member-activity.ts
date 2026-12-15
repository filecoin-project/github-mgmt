import {GitHub} from '../../github.js'
import env from '../../env.js'

const PUSH_ACTIVITY = [
  'push',
  'force_push',
  'pr_merge',
  'merge_queue_merge'
] as const
type PushActivity = (typeof PUSH_ACTIVITY)[number]

export type ActivityKind =
  | PushActivity
  | 'PR opened'
  | 'issue opened'
  | 'issue/PR comment'
  | 'inline review comment'
  | 'commit comment'
  | 'submitted review'
  | 'authored commit'
  | 'release published'
  | 'tag created'
  | 'Discussion opened'
  | 'Discussion comment'

export type ActivityEvidence = {
  username: string
  createdAt: string
  kind: ActivityKind
  url: string
  repository: string
}

// A source that couldn't be read for a repository: activity there may be
// missing.
export type CollectionFailure = {
  repository: string
  source: string
  status?: number
  message: string
}

export type ActivityAudit = {
  evidence: ActivityEvidence[]
  failures: CollectionFailure[]
  // In-window items with no GitHub account linked, per repository.
  unattributed: Record<string, number>
  archivedAccess: {username: string; repository: string; permission: string}[]
  archivedAccessComplete: boolean
}

function isPushActivity(type: string): type is PushActivity {
  return (PUSH_ACTIVITY as readonly string[]).includes(type)
}

type Client = GitHub['client']
type OrgRepository = Awaited<
  ReturnType<Client['repos']['listForOrg']>
>['data'][number]

// What every activity source gets for one repository.
type Scan = {
  client: Client
  repository: OrgRepository
  params: {owner: string; repo: string; per_page: number}
  since: Date
  // Records one in-window item; items before `since` are ignored.
  record: (
    kind: ActivityKind,
    username: string | null | undefined,
    date: string | null | undefined,
    url: string
  ) => void
}

type Source = {
  label: string
  applies?: (repository: OrgRepository) => boolean
  collect: (scan: Scan) => Promise<void>
}

// What the scan can't see, whatever it finds.
export const SCAN_LIMITS = [
  'Tags created more than 30 days ago: GitHub keeps at most 30 days or 300 repository events.',
  'Commits on branches other than the default branch, and anything deleted.',
  'Repositories that are not in the config, such as security advisory forks.'
]

// One entry per kind of activity. These overlap upstream's GitHub.list*
// helpers on purpose: those walk every repository per call and fail as a
// whole, while the scan needs per-repository failures it can report.
const SOURCES: Source[] = [
  {
    label: 'repository activity',
    async collect({client, repository, params, since, record}) {
      for await (const {data} of client.paginate.iterator(
        client.repos.listActivities,
        params
      )) {
        for (const activity of data)
          if (isPushActivity(activity.activity_type))
            record(
              activity.activity_type,
              activity.actor?.login,
              activity.timestamp,
              repository.html_url
            )
        if (data.length && new Date(data[data.length - 1].timestamp) < since)
          break
      }
    }
  },
  {
    label: 'issues and PRs opened',
    async collect({client, params, since, record}) {
      for await (const {data} of client.paginate.iterator(
        client.issues.listForRepo,
        {...params, state: 'all', sort: 'created', direction: 'desc'}
      )) {
        for (const issue of data)
          record(
            issue.pull_request ? 'PR opened' : 'issue opened',
            issue.user?.login,
            issue.created_at,
            issue.html_url
          )
        if (data.length && new Date(data[data.length - 1].created_at) < since)
          break
      }
    }
  },
  {
    label: 'issue comments',
    async collect({client, params, since, record}) {
      const comments = await client.paginate(
        client.issues.listCommentsForRepo,
        {...params, since: since.toISOString()}
      )
      for (const comment of comments)
        record(
          'issue/PR comment',
          comment.user?.login,
          comment.created_at,
          comment.html_url
        )
    }
  },
  {
    label: 'inline reviews',
    async collect({client, params, since, record}) {
      const comments = await client.paginate(
        client.pulls.listReviewCommentsForRepo,
        {...params, since: since.toISOString()}
      )
      for (const comment of comments)
        record(
          'inline review comment',
          comment.user?.login,
          comment.created_at,
          comment.html_url
        )
    }
  },
  {
    label: 'commit comments',
    async collect({client, params, record}) {
      const comments = await client.paginate(
        client.repos.listCommitCommentsForRepo,
        params
      )
      for (const comment of comments)
        record(
          'commit comment',
          comment.user?.login,
          comment.created_at,
          comment.html_url
        )
    }
  },
  {
    label: 'submitted reviews',
    async collect({client, params, since, record}) {
      for await (const review of pullRequestReviews(
        client,
        params.owner,
        params.repo,
        since
      ))
        record(
          'submitted review',
          review.author?.login,
          review.submittedAt,
          review.url
        )
    }
  },
  {
    // Credits the author when someone else pushed or merged their commits.
    label: 'commit authors',
    async collect({client, params, since, record}) {
      try {
        // Default branch only: walking every branch is too costly.
        const commits = await client.paginate(client.repos.listCommits, {
          ...params,
          since: since.toISOString()
        })
        for (const commit of commits)
          record(
            'authored commit',
            commit.author?.login,
            commit.commit.author?.date,
            commit.html_url
          )
      } catch (error) {
        // GitHub answers 409 for an empty repository.
        if ((error as {status?: number}).status !== 409) throw error
      }
    }
  },
  {
    label: 'releases',
    async collect({client, params, since, record}) {
      for await (const {data} of client.paginate.iterator(
        client.repos.listReleases,
        params
      )) {
        for (const release of data)
          if (!release.draft)
            record(
              'release published',
              release.author.login,
              release.published_at,
              release.html_url
            )
        // Releases come roughly newest first; stop after a page that is
        // entirely older than the cutoff.
        const older = (date: string | null) => !date || new Date(date) < since
        if (
          data.length &&
          data.every(
            release => older(release.created_at) && older(release.published_at)
          )
        )
          break
      }
    }
  },
  {
    label: 'tag creation',
    async collect({client, repository, params, record}) {
      const events = await client.paginate(
        client.activity.listRepoEvents,
        params
      )
      for (const event of events) {
        const payload = event.payload as {ref_type?: string; ref?: string}
        if (event.type === 'CreateEvent' && payload.ref_type === 'tag')
          record(
            'tag created',
            event.actor.login,
            event.created_at,
            `${repository.html_url}/tree/${encodeURIComponent(payload.ref ?? '')}`
          )
      }
    }
  },
  {
    label: 'Discussions',
    applies: repository => repository.has_discussions === true,
    async collect({client, params, since, record}) {
      for await (const {kind, post} of discussionPosts(
        client,
        params.owner,
        params.repo,
        since
      ))
        record(kind, post.author?.login, post.createdAt, post.url)
    }
  }
]

type Post = {
  id: string
  author: {login: string} | null
  createdAt: string
  url: string
}
type Page<T> = {
  nodes: T[]
  pageInfo: {hasNextPage: boolean; endCursor: string | null}
}
type DiscussionComment = Post & {replies: Page<Post>}
type Discussion = Post & {updatedAt: string; comments: Page<DiscussionComment>}

const POST = 'id author { login } createdAt url'
const PAGE_INFO = 'pageInfo { hasNextPage endCursor }'
const REPLIES = `replies(first: 50) { nodes { ${POST} } ${PAGE_INFO} }`
const COMMENT = `${POST} ${REPLIES}`
// Newest-updated first, so the scan can stop at the cutoff. A new comment or
// reply moves a discussion's updatedAt.
const DISCUSSIONS = `query($owner: String!, $repo: String!, $cursor: String) { repository(owner: $owner, name: $repo) { discussions(first: 25, after: $cursor, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { ${POST} updatedAt comments(first: 50) { nodes { ${COMMENT} } ${PAGE_INFO} } } ${PAGE_INFO} } } }`

// Every discussion, comment and reply in discussions updated since `since`.
// Comments and replies come nested in the discussions query; only a
// connection with more than one page needs its own queries.
// Every node of a connection that came nested in a larger query: the first
// page as given, then any further pages fetched through the parent's id.
async function* remainingPages<T>(
  client: Client,
  parent: {id: string; type: string; field: string},
  fields: string,
  first: Page<T>
): AsyncGenerator<T> {
  yield* first.nodes
  let cursor = first.pageInfo.hasNextPage ? first.pageInfo.endCursor : null
  while (cursor) {
    const {id, type, field} = parent
    const response: {node: Record<string, Page<T>>} = await client.graphql(
      `query($id: ID!, $cursor: String) { node(id: $id) { ... on ${type} { ${field}(first: 50, after: $cursor) { nodes { ${fields} } ${PAGE_INFO} } } } }`,
      {id, cursor}
    )
    const page = response.node[field]
    yield* page.nodes
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null
  }
}

type Review = {
  author: {login: string} | null
  submittedAt: string | null
  url: string
}
type PullRequest = {id: string; updatedAt: string; reviews: Page<Review>}

const REVIEW = 'author { login } submittedAt url'
// Newest-updated first, so the scan can stop at the cutoff. A submitted
// review moves a pull request's updatedAt. Includes old pull requests: a
// recent review need not be on a recently opened one.
const PULL_REQUESTS = `query($owner: String!, $repo: String!, $cursor: String) { repository(owner: $owner, name: $repo) { pullRequests(first: 50, after: $cursor, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { id updatedAt reviews(first: 100) { nodes { ${REVIEW} } ${PAGE_INFO} } } ${PAGE_INFO} } } }`

// Every review on pull requests updated since `since`, one query per 50 pull
// requests instead of one request per pull request.
async function* pullRequestReviews(
  client: Client,
  owner: string,
  repo: string,
  since: Date
): AsyncGenerator<Review> {
  let cursor: string | null = null
  do {
    const response: {repository: {pullRequests: Page<PullRequest>}} =
      await client.graphql(PULL_REQUESTS, {owner, repo, cursor})
    const page = response.repository.pullRequests
    for (const pull of page.nodes) {
      if (new Date(pull.updatedAt) < since) return
      yield* remainingPages(
        client,
        {id: pull.id, type: 'PullRequest', field: 'reviews'},
        REVIEW,
        pull.reviews
      )
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null
  } while (cursor)
}

async function* discussionPosts(
  client: Client,
  owner: string,
  repo: string,
  since: Date
): AsyncGenerator<{kind: ActivityKind; post: Post}> {
  let cursor: string | null = null
  do {
    const response: {repository: {discussions: Page<Discussion>}} =
      await client.graphql(DISCUSSIONS, {owner, repo, cursor})
    const page = response.repository.discussions
    for (const discussion of page.nodes) {
      if (new Date(discussion.updatedAt) < since) return
      yield {kind: 'Discussion opened', post: discussion}
      for await (const comment of remainingPages(
        client,
        {id: discussion.id, type: 'Discussion', field: 'comments'},
        COMMENT,
        discussion.comments
      )) {
        yield {kind: 'Discussion comment', post: comment}
        for await (const reply of remainingPages(
          client,
          {id: comment.id, type: 'DiscussionComment', field: 'replies'},
          POST,
          comment.replies
        ))
          yield {kind: 'Discussion comment', post: reply}
      }
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null
  } while (cursor)
}

export async function collectMemberActivity(
  github: GitHub,
  since: Date,
  usernames: string[],
  configuredRepositories: string[]
): Promise<ActivityAudit> {
  const client = github.client
  const owner = env.GITHUB_ORG
  const targets = new Set(usernames.map(name => name.toLowerCase()))
  const evidence: ActivityEvidence[] = []
  const failures: CollectionFailure[] = []
  const unattributed = new Map<string, number>()
  const archivedAccess: ActivityAudit['archivedAccess'] = []
  let archivedAccessComplete = true

  async function collect(
    repository: string,
    source: string,
    operation: () => Promise<void>
  ): Promise<boolean> {
    try {
      await operation()
      return true
    } catch (error) {
      const {status, message} = error as {status?: number; message?: string}
      failures.push({repository, source, status, message: String(message)})
      return false
    }
  }

  const inventory = await client.paginate(client.repos.listForOrg, {
    org: owner,
    per_page: 100
  })
  const visible = new Set(inventory.map(repo => repo.name.toLowerCase()))
  // Only repositories in the config are scanned. The artifact and logs are
  // public, and the config is too, so nothing scanned reveals a repository
  // name that isn't already public. Repositories outside it (such as security
  // advisory forks, whose names hold advisory IDs) are left out.
  const configured = new Set(
    configuredRepositories.map(repo => repo.toLowerCase())
  )
  const repositories = inventory.filter(repo =>
    configured.has(repo.name.toLowerCase())
  )
  for (const repository of configuredRepositories) {
    if (!visible.has(repository.toLowerCase())) {
      archivedAccessComplete = false
      failures.push({
        repository,
        source: 'repository',
        message: 'in the config but not visible to the App'
      })
    }
  }

  for (const repository of repositories) {
    const name = repository.name
    const scan: Scan = {
      client,
      repository,
      params: {owner, repo: repository.name, per_page: 100},
      since,
      record(kind, username, date, url) {
        if (
          !date ||
          !Number.isFinite(Date.parse(date)) ||
          new Date(date) < since
        )
          return
        if (!username) {
          unattributed.set(name, (unattributed.get(name) ?? 0) + 1)
          return
        }
        if (targets.has(username.toLowerCase()))
          evidence.push({
            username: username.toLowerCase(),
            createdAt: date,
            kind,
            url,
            repository: name
          })
      }
    }

    for (const source of SOURCES)
      if (source.applies?.(repository) ?? true)
        await collect(name, source.label, () => source.collect(scan))

    if (repository.archived) {
      const complete = await collect(name, 'archived access', async () => {
        const collaborators = await client.paginate(
          client.repos.listCollaborators,
          // Direct grants only: owner and team access isn't removed this way.
          {...scan.params, affiliation: 'direct'}
        )
        for (const collaborator of collaborators)
          if (targets.has(collaborator.login.toLowerCase()))
            archivedAccess.push({
              username: collaborator.login.toLowerCase(),
              repository: name,
              permission: collaborator.role_name ?? 'unknown'
            })
      })
      if (!complete) archivedAccessComplete = false
    }
  }

  return {
    evidence: evidence.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    failures,
    unattributed: Object.fromEntries(
      [...unattributed].sort(([a], [b]) => a.localeCompare(b))
    ),
    archivedAccess,
    archivedAccessComplete
  }
}
