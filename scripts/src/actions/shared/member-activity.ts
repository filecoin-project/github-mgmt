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

type DiscussionNode = {
  id: string
  author: {login: string} | null
  createdAt: string
  url: string
}
type Connection = {
  nodes: DiscussionNode[]
  pageInfo: {hasNextPage: boolean; endCursor: string | null}
}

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
      audit.gaps.push(
        `${repository}: ${kind} has no attributable GitHub account${url ? ` (${url})` : ''}.`
      )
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
    await collect(`${label} authored commits`, async () => {
      const branches = await client.paginate(client.repos.listBranches, params)
      const seen = new Set<string>()
      for (const branch of branches) {
        const commits = await client.paginate(client.repos.listCommits, {
          ...params,
          sha: branch.name,
          since: since.toISOString()
        })
        for (const commit of commits) {
          if (seen.has(commit.sha)) continue
          seen.add(commit.sha)
          record(
            repo,
            'authored commit',
            commit.author?.login,
            commit.commit.author?.date,
            commit.html_url
          )
        }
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
        async function comments(id: string, replies = false): Promise<void> {
          let cursor: string | null = null
          do {
            const field = replies ? 'replies' : 'comments'
            const type = replies ? 'DiscussionComment' : 'Discussion'
            const response: {node: Record<string, Connection>} =
              await client.graphql(
                `query($id: ID!, $cursor: String) { node(id: $id) { ... on ${type} { ${field}(first: 100, after: $cursor) { nodes { id author { login } createdAt url } pageInfo { hasNextPage endCursor } } } } }`,
                {id, cursor}
              )
            const connection = response.node[field]
            for (const comment of connection.nodes) {
              record(
                repo,
                'Discussion comment',
                comment.author?.login,
                comment.createdAt,
                comment.url
              )
              if (!replies) await comments(comment.id, true)
            }
            cursor = connection.pageInfo.hasNextPage
              ? connection.pageInfo.endCursor
              : null
          } while (cursor)
        }
        let cursor: string | null = null
        do {
          const response: {repository: {discussions: Connection}} =
            await client.graphql(
              'query($owner: String!, $repo: String!, $cursor: String) { repository(owner: $owner, name: $repo) { discussions(first: 100, after: $cursor) { nodes { id author { login } createdAt url } pageInfo { hasNextPage endCursor } } } }',
              {owner, repo, cursor}
            )
          const connection = response.repository.discussions
          for (const discussion of connection.nodes) {
            record(
              repo,
              'Discussion opened',
              discussion.author?.login,
              discussion.createdAt,
              discussion.url
            )
            await comments(discussion.id)
          }
          cursor = connection.pageInfo.hasNextPage
            ? connection.pageInfo.endCursor
            : null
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
  audit.gaps = [...new Set(audit.gaps)].sort()
  audit.evidence.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return audit
}
