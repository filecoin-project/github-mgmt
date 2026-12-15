import {GitHub} from '../../github.js'
import env from '../../env.js'

export type ActivityEvidence = {
  username: string
  createdAt: string
  kind: string
  url: string
  repository: string
}

export type ActivityAudit = {
  evidence: ActivityEvidence[]
  gaps: string[]
  archivedAccess: {username: string; repository: string; permission: string}[]
  archivedAccessComplete?: boolean
}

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
const COMMENTS = `comments(first: 50) { nodes { ${POST} ${REPLIES} } ${PAGE_INFO} }`
// Newest-updated first, so the scan can stop at the cutoff. A new comment or
// reply moves a discussion's updatedAt.
const DISCUSSIONS = `query($owner: String!, $repo: String!, $cursor: String) { repository(owner: $owner, name: $repo) { discussions(first: 25, after: $cursor, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { ${POST} updatedAt ${COMMENTS} } ${PAGE_INFO} } } }`

export async function collectMemberActivity(
  github: GitHub,
  since: Date,
  usernames: string[],
  configuredRepositories: string[]
): Promise<ActivityAudit> {
  const audit: ActivityAudit = {
    evidence: [],
    gaps: [
      'Tag creation events have a limited retention window (at most 30 days / 300 events); absence is not evidence of inactivity.',
      'Deleted or inaccessible activity and commits on deleted refs cannot be reconstructed. Manually verify missing activity before approving removals.'
    ],
    archivedAccess: [],
    archivedAccessComplete: true
  }
  const targets = new Set(usernames.map(name => name.toLowerCase()))
  const unattributed = new Map<string, number>()
  const nonPublic = new Map<string, string>()
  const client = github.client
  const owner = env.GITHUB_ORG
  async function collect(
    label: string,
    operation: () => Promise<void>
  ): Promise<boolean> {
    try {
      await operation()
      return true
    } catch (error) {
      const status = (error as {status?: number}).status
      audit.gaps.push(
        `${label}: collection failed${status ? ` (HTTP ${status})` : ''}; manual verification required.`
      )
      return false
    }
  }
  function record(
    repository: string,
    kind: string,
    username: string | null | undefined,
    date: string | null | undefined,
    url: string
  ): void {
    if (!date || !Number.isFinite(Date.parse(date)) || new Date(date) < since)
      return
    const privateLabel = nonPublic.get(repository)
    if (privateLabel) {
      repository = privateLabel
      url = ''
    }
    if (!username) {
      unattributed.set(repository, (unattributed.get(repository) ?? 0) + 1)
      return
    }
    if (targets.has(username.toLowerCase()))
      audit.evidence.push({
        username: username.toLowerCase(),
        createdAt: date,
        kind,
        url,
        repository
      })
  }
  // Inventory is deliberately not filtered by Terraform's ignored repositories.
  const repositories = await client.paginate(client.repos.listForOrg, {
    org: owner,
    per_page: 100
  })
  const visible = new Set(repositories.map(repo => repo.name.toLowerCase()))
  const configured = new Set(
    configuredRepositories.map(repo => repo.toLowerCase())
  )
  for (const repository of configuredRepositories) {
    if (!visible.has(repository.toLowerCase())) {
      audit.archivedAccessComplete = false
      audit.gaps.push(
        `${repository}: configured repository is not visible to the App.`
      )
    }
  }
  for (const repository of repositories) {
    const repo = repository.name
    // Workflow artifacts may be visible to readers without App-level access.
    const label =
      repository.visibility === 'public' || configured.has(repo.toLowerCase())
        ? repo
        : `Non-public repository ${nonPublic.size + 1}`
    if (repository.visibility !== 'public') nonPublic.set(repo, label)
    const params = {owner, repo, per_page: 100}
    await collect(`${label} repository activity`, async () => {
      for await (const {data} of client.paginate.iterator(
        client.repos.listActivities,
        params
      )) {
        for (const activity of data) {
          if (
            !['push', 'force_push', 'pr_merge', 'merge_queue_merge'].includes(
              activity.activity_type
            )
          )
            continue
          record(
            repo,
            activity.activity_type,
            activity.actor?.login,
            activity.timestamp,
            repository.html_url
          )
        }
        if (data.length && new Date(data[data.length - 1].timestamp) < since)
          break
      }
    })
    await collect(`${label} issues and PRs opened`, async () => {
      for await (const {data} of client.paginate.iterator(
        client.issues.listForRepo,
        {...params, state: 'all', sort: 'created', direction: 'desc'}
      )) {
        for (const issue of data)
          record(
            repo,
            issue.pull_request ? 'PR opened' : 'issue opened',
            issue.user?.login,
            issue.created_at,
            issue.html_url
          )
        if (data.length && new Date(data[data.length - 1].created_at) < since)
          break
      }
    })
    await collect(`${label} issue comments`, async () => {
      const comments = await client.paginate(
        client.issues.listCommentsForRepo,
        {...params, since: since.toISOString()}
      )
      for (const comment of comments)
        record(
          repo,
          'issue/PR comment',
          comment.user?.login,
          comment.created_at,
          comment.html_url
        )
    })
    await collect(`${label} inline reviews`, async () => {
      const comments = await client.paginate(
        client.pulls.listReviewCommentsForRepo,
        {...params, since: since.toISOString()}
      )
      for (const comment of comments)
        record(
          repo,
          'inline review comment',
          comment.user?.login,
          comment.created_at,
          comment.html_url
        )
    })
    await collect(`${label} commit comments`, async () => {
      const comments = await client.paginate(
        client.repos.listCommitCommentsForRepo,
        params
      )
      for (const comment of comments)
        record(
          repo,
          'commit comment',
          comment.user?.login,
          comment.created_at,
          comment.html_url
        )
    })
    await collect(`${label} submitted reviews`, async () => {
      // Include old PRs: a recent review need not be on a recently opened PR.
      for await (const {data} of client.paginate.iterator(client.pulls.list, {
        ...params,
        state: 'all',
        sort: 'updated',
        direction: 'desc'
      })) {
        for (const pull of data) {
          if (new Date(pull.updated_at) < since) continue
          const reviews = await client.paginate(client.pulls.listReviews, {
            ...params,
            pull_number: pull.number
          })
          for (const review of reviews)
            record(
              repo,
              'submitted review',
              review.user?.login,
              review.submitted_at,
              review.html_url
            )
        }
        if (data.length && new Date(data[data.length - 1].updated_at) < since)
          break
      }
    })
    await collect(`${label} releases`, async () => {
      const releases = await client.paginate(client.repos.listReleases, params)
      for (const release of releases) {
        if (!release.draft)
          record(
            repo,
            'release published',
            release.author.login,
            release.published_at,
            release.html_url
          )
      }
    })
    await collect(`${label} tag creation`, async () => {
      const events = await client.paginate(
        client.activity.listRepoEvents,
        params
      )
      for (const event of events) {
        const payload = event.payload as {ref_type?: string; ref?: string}
        if (event.type === 'CreateEvent' && payload.ref_type === 'tag') {
          record(
            repo,
            'tag created',
            event.actor.login,
            event.created_at,
            `${repository.html_url}/tree/${encodeURIComponent(payload.ref ?? '')}`
          )
        }
      }
    })
    if (repository.has_discussions)
      await collect(`${label} Discussions`, async () => {
        // Pages a connection past the first page fetched with its parent.
        async function rest<T extends Post>(
          id: string,
          type: 'Discussion' | 'DiscussionComment',
          field: 'comments' | 'replies',
          selection: string,
          cursor: string | null,
          handle: (node: T) => Promise<void>
        ): Promise<void> {
          while (cursor) {
            const response: {node: Record<string, Page<T>>} =
              await client.graphql(
                `query($id: ID!, $cursor: String) { node(id: $id) { ... on ${type} { ${field}(first: 50, after: $cursor) { nodes { ${selection} } ${PAGE_INFO} } } } }`,
                {id, cursor}
              )
            const page = response.node[field]
            for (const node of page.nodes) await handle(node)
            cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null
          }
        }
        async function reply(post: Post): Promise<void> {
          record(
            repo,
            'Discussion comment',
            post.author?.login,
            post.createdAt,
            post.url
          )
        }
        async function comment(post: DiscussionComment): Promise<void> {
          await reply(post)
          for (const node of post.replies.nodes) await reply(node)
          if (post.replies.pageInfo.hasNextPage)
            await rest(
              post.id,
              'DiscussionComment',
              'replies',
              POST,
              post.replies.pageInfo.endCursor,
              reply
            )
        }
        let cursor: string | null = null
        do {
          const response: {repository: {discussions: Page<Discussion>}} =
            await client.graphql(DISCUSSIONS, {owner, repo, cursor})
          const page = response.repository.discussions
          cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null
          for (const discussion of page.nodes) {
            if (new Date(discussion.updatedAt) < since) {
              cursor = null
              break
            }
            record(
              repo,
              'Discussion opened',
              discussion.author?.login,
              discussion.createdAt,
              discussion.url
            )
            for (const node of discussion.comments.nodes) await comment(node)
            if (discussion.comments.pageInfo.hasNextPage)
              await rest(
                discussion.id,
                'Discussion',
                'comments',
                `${POST} ${REPLIES}`,
                discussion.comments.pageInfo.endCursor,
                comment
              )
          }
        } while (cursor)
      })
    if (repository.archived) {
      const complete = await collect(`${label} archived access`, async () => {
        const collaborators = await client.paginate(
          client.repos.listCollaborators,
          {...params, affiliation: 'all'}
        )
        for (const collaborator of collaborators) {
          if (targets.has(collaborator.login.toLowerCase()))
            audit.archivedAccess.push({
              username: collaborator.login.toLowerCase(),
              repository: label,
              permission: collaborator.role_name ?? 'unknown'
            })
        }
      })
      if (!complete) audit.archivedAccessComplete = false
    }
  }
  // Fixed caveats and collection failures come first, so a report that shows
  // only the first lines never drops them in favour of per-repository counts.
  for (const [repository, count] of [...unattributed].sort(([a], [b]) =>
    a.localeCompare(b)
  ))
    audit.gaps.push(
      `${repository}: ${count} item${count === 1 ? '' : 's'} in the window ${count === 1 ? 'has' : 'have'} no attributable GitHub account.`
    )
  audit.gaps = [...new Set(audit.gaps)]
  audit.evidence.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return audit
}
