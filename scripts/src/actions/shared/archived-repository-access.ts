import * as core from '@actions/core'
import type {GitHub} from '../../github.js'

export type GrantResult =
  | 'would remove'
  | 'removed'
  | 'skipped: access comes from an organization role'
  | 'not attempted: the sweep stopped first'
  | 'still present after removal'
  | `failed: ${string}`

export type FoundGrant =
  | {kind: 'user'; name: string; permission: string}
  | {
      kind: 'team'
      name: string
      permission: string
      // repos/{repo}/teams also lists teams whose access comes from an
      // organization role, such as security managers; they hold no grant.
      fromOrganizationRole: boolean
    }

export type Grant = FoundGrant & {repository: string; result: GrantResult}

export type ArchivedAccessApi = {
  listRepositories(): Promise<{name: string; archived: boolean}[]>
  listGrants(repository: string): Promise<FoundGrant[]>
  removeGrant(repository: string, grant: FoundGrant): Promise<void>
  listCollaborators(repository: string): Promise<string[]>
  listMembers(): Promise<string[]>
}

export type SweepOptions = {
  dryRun: boolean
  // Empty sweeps every archived repository.
  repositories: string[]
  // Called with each repository's grants before any is removed, then with
  // each outcome, so an interrupted run still leaves a record.
  onJournal?: (event: 'found' | 'result', grant: Grant) => void
  shouldStop?: () => boolean
  verifyDelaysMs?: number[]
  sleep?: (ms: number) => Promise<void>
}

export type SweepResult = {
  dryRun: boolean
  limited: boolean
  // Repositories the sweep handled, in order.
  repositories: string[]
  grants: Grant[]
  // No organization membership and no direct grant on a non-archived
  // repository once the sweep's removals take effect.
  alumniCandidates: string[]
  error?: string
  alumniError?: string
}

export function isRemoval(grant: Grant): boolean {
  return grant.result === 'removed' || grant.result === 'would remove'
}

export function isFailure(grant: Grant): boolean {
  return (
    grant.result.startsWith('failed') ||
    grant.result === 'still present after removal'
  )
}

const isRepositoryGrant = (found: FoundGrant): boolean =>
  !(found.kind === 'team' && found.fromOrganizationRole)

const grantKey = (grant: FoundGrant): string =>
  `${grant.kind}:${grant.name.toLowerCase()}`

// Temporary private forks for security advisories (<repo>-ghsa-xxxx-xxxx-xxxx)
// return 404 for collaborators, and their names are not public.
const isAdvisoryFork = (name: string): boolean =>
  /-ghsa(-[0-9a-z]{4}){3}$/i.test(name)

const isNotFound = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'status' in error &&
  error.status === 404

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

const wait = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms))

export async function sweepArchivedRepositoryAccess(
  api: ArchivedAccessApi,
  options: SweepOptions
): Promise<SweepResult> {
  const all = await api.listRepositories()
  const selected = selectRepositories(all, options.repositories)
  const result: SweepResult = {
    dryRun: options.dryRun,
    limited: options.repositories.length > 0,
    repositories: [],
    grants: [],
    alumniCandidates: []
  }

  try {
    for (const repository of selected) {
      stopIfRequested(options)
      core.info(`Sweeping ${repository}...`)
      result.repositories.push(repository)
      const grants = await findGrants(api, repository, options)
      result.grants.push(...grants)
      if (!options.dryRun) {
        await removeGrants(api, grants, options)
        await verifyRemovals(api, repository, grants, options)
      }
    }
  } catch (error) {
    result.error = errorMessage(error)
    for (const grant of result.grants) {
      if (!options.dryRun && grant.result === 'would remove') {
        grant.result = 'not attempted: the sweep stopped first'
      }
    }
    return result
  }

  try {
    const active = all
      .filter(r => !r.archived && !isAdvisoryFork(r.name))
      .map(r => r.name)
    result.alumniCandidates = await findAlumniCandidates(api, result, active)
  } catch (error) {
    result.alumniError = errorMessage(error)
  }
  return result
}

function selectRepositories(
  all: {name: string; archived: boolean}[],
  requested: string[]
): string[] {
  const archived = new Map(
    all.filter(r => r.archived).map(r => [r.name.toLowerCase(), r.name])
  )
  if (requested.length === 0) return [...archived.values()].sort()
  const selected: string[] = []
  const unknown: string[] = []
  for (const name of requested) {
    const repository = archived.get(name.toLowerCase())
    if (repository === undefined) unknown.push(name)
    else selected.push(repository)
  }
  if (unknown.length > 0) {
    throw new Error(
      `Not archived repositories in this organization: ${unknown.join(', ')}. Nothing was changed.`
    )
  }
  return [...new Set(selected)]
}

function stopIfRequested(options: SweepOptions): void {
  if (options.shouldStop?.()) throw new Error('the run was cancelled')
}

async function findGrants(
  api: ArchivedAccessApi,
  repository: string,
  options: SweepOptions
): Promise<Grant[]> {
  const grants = (await api.listGrants(repository)).map(
    (found): Grant => ({
      ...found,
      repository,
      result: isRepositoryGrant(found)
        ? 'would remove'
        : 'skipped: access comes from an organization role'
    })
  )
  for (const grant of grants) options.onJournal?.('found', grant)
  return grants
}

async function removeGrants(
  api: ArchivedAccessApi,
  grants: Grant[],
  options: SweepOptions
): Promise<void> {
  for (const grant of grants.filter(g => g.result === 'would remove')) {
    stopIfRequested(options)
    try {
      await api.removeGrant(grant.repository, grant)
      grant.result = 'removed'
    } catch (error) {
      grant.result = `failed: ${errorMessage(error)}`
    }
    options.onJournal?.('result', grant)
  }
}

// GitHub finishes some permission updates in the background after a removal
// returns, so re-read a few times before reporting a grant as still present.
async function verifyRemovals(
  api: ArchivedAccessApi,
  repository: string,
  grants: Grant[],
  options: SweepOptions
): Promise<void> {
  const sleep = options.sleep ?? wait
  let pending = grants.filter(g => g.result === 'removed')
  for (const delay of options.verifyDelaysMs ?? [0, 3000, 10000]) {
    if (pending.length === 0) return
    await sleep(delay)
    const remaining = new Set(
      (await api.listGrants(repository)).filter(isRepositoryGrant).map(grantKey)
    )
    pending = pending.filter(grant => remaining.has(grantKey(grant)))
  }
  for (const grant of pending) {
    grant.result = 'still present after removal'
    options.onJournal?.('result', grant)
  }
}

async function findAlumniCandidates(
  api: ArchivedAccessApi,
  result: SweepResult,
  activeRepositories: string[]
): Promise<string[]> {
  const users = result.grants.filter(g => g.kind === 'user')
  const keptAccess = new Set(
    users.filter(isFailure).map(g => g.name.toLowerCase())
  )
  const candidates = new Set(
    users
      .filter(isRemoval)
      .map(g => g.name.toLowerCase())
      .filter(login => !keptAccess.has(login))
  )
  for (const member of await api.listMembers()) {
    candidates.delete(member.toLowerCase())
  }
  for (const repository of activeRepositories) {
    if (candidates.size === 0) break
    for (const login of await api.listCollaborators(repository)) {
      candidates.delete(login.toLowerCase())
    }
  }
  return [...candidates].sort()
}

const DIRECT_COLLABORATORS_QUERY = `
  query ($owner: String!, $name: String!, $cursor: String) {
    repository(owner: $owner, name: $name) {
      collaborators(affiliation: DIRECT, first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        edges {
          node { login }
          permission
          permissionSources { permission roleName source { __typename } }
        }
      }
    }
  }
`

type DirectCollaborators = {
  repository: {
    collaborators: {
      pageInfo: {hasNextPage: boolean; endCursor: string | null}
      edges: {
        node: {login: string}
        permission: string
        permissionSources: {
          permission: string
          roleName: string | null
          source: {__typename: string}
        }[]
      }[]
    }
  }
}

export function createArchivedAccessApi(
  client: GitHub['client'],
  org: string
): ArchivedAccessApi {
  // REST role_name is the highest role from any source (team, organization),
  // so the direct grant's role comes from GraphQL permissionSources. The App
  // does not always see the repository source; the highest role is recorded
  // then, which may overstate the direct grant.
  async function listDirectCollaborators(
    repository: string
  ): Promise<FoundGrant[]> {
    const grants: FoundGrant[] = []
    let cursor: string | null = null
    do {
      const response: DirectCollaborators = await client.graphql(
        DIRECT_COLLABORATORS_QUERY,
        {owner: org, name: repository, cursor}
      )
      const {edges, pageInfo} = response.repository.collaborators
      for (const {node, permission, permissionSources} of edges) {
        const direct = permissionSources.find(
          s => s.source.__typename === 'Repository'
        )
        grants.push({
          kind: 'user',
          name: node.login,
          permission: direct
            ? (direct.roleName ?? direct.permission.toLowerCase())
            : `${permission.toLowerCase()} (highest role)`
        })
      }
      cursor = pageInfo.hasNextPage ? pageInfo.endCursor : null
    } while (cursor !== null)
    return grants
  }

  async function hasTeamGrant(
    slug: string,
    repository: string
  ): Promise<boolean> {
    try {
      await client.teams.checkPermissionsForRepoInOrg({
        org,
        team_slug: slug,
        owner: org,
        repo: repository
      })
      return true
    } catch (error) {
      if (isNotFound(error)) return false
      throw error
    }
  }

  return {
    async listRepositories() {
      const repositories = await client.paginate(client.repos.listForOrg, {
        org,
        per_page: 100
      })
      return repositories.map(r => ({name: r.name, archived: !!r.archived}))
    },
    async listGrants(repository) {
      const params = {owner: org, repo: repository, per_page: 100}
      const teams = await client.paginate(client.repos.listTeams, params)
      const grants = await listDirectCollaborators(repository)
      for (const team of teams) {
        grants.push({
          kind: 'team',
          name: team.slug,
          permission: team.permission,
          fromOrganizationRole: !(await hasTeamGrant(team.slug, repository))
        })
      }
      return grants
    },
    async removeGrant(repository, grant) {
      const repo = {owner: org, repo: repository}
      if (grant.kind === 'user') {
        await client.repos.removeCollaborator({...repo, username: grant.name})
      } else {
        await client.teams.removeRepoInOrg({
          ...repo,
          org,
          team_slug: grant.name
        })
      }
    },
    async listCollaborators(repository) {
      const collaborators = await client.paginate(
        client.repos.listCollaborators,
        {owner: org, repo: repository, affiliation: 'direct', per_page: 100}
      )
      return collaborators.map(c => c.login)
    },
    async listMembers() {
      const members = await client.paginate(client.orgs.listMembers, {
        org,
        per_page: 100
      })
      return members.map(m => m.login)
    }
  }
}
