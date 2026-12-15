import 'reflect-metadata'
import * as core from '@actions/core'
import * as fs from 'node:fs'
import {pathToFileURL} from 'url'
import {Config} from '../yaml/config.js'
import {Member} from '../resources/member.js'
import {Repository, Visibility} from '../resources/repository.js'
import {
  Permission as RepositoryCollaboratorPermission,
  RepositoryCollaborator
} from '../resources/repository-collaborator.js'
import {TeamMember} from '../resources/team-member.js'
import {GitHub} from '../github.js'
import env from '../env.js'
import {
  collectMemberActivity,
  type ActivityAudit
} from './shared/member-activity.js'
import {
  betterPermission,
  getAccessSummaryFrom,
  hasKeepComment,
  parseUserList
} from './shared/access-summary.js'

export type PublicRepoAccess = 'retain' | 'remove'
export type OrganizationMembership = 'keep' | 'remove'
export type Subjects = 'members' | 'outside-collaborators'

export type MemberActivity = {
  username: string
  latestActivity?: Date
}

export type UpdateMembersOptions = {
  cutoffDate?: Date
  limit?: number
  ignore: string[]
  only: string[]
  publicRepoAccess: PublicRepoAccess
  organizationMembership: OrganizationMembership
  subjects?: Subjects
}

export function parseCutoffDate(source?: string): Date | undefined {
  if (source === undefined || source.trim() === '') {
    return undefined
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(source)) {
    throw new Error('cutoff-date must use YYYY-MM-DD format')
  }
  const date = new Date(`${source}T00:00:00.000Z`)
  if (Number.isNaN(date.valueOf())) {
    throw new Error('cutoff-date must be a valid date')
  }
  return date
}

export function parseLimit(source?: string): number | undefined {
  if (source === undefined || source.trim() === '') {
    return undefined
  }
  const limit = Number(source)
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error('limit must be a positive integer')
  }
  return limit
}

export function parsePublicRepoAccess(source?: string): PublicRepoAccess {
  if (source === 'retain' || source === 'remove') {
    return source
  }
  throw new Error('public-repo-access must be retain or remove')
}

export function parseOrganizationMembership(
  source?: string
): OrganizationMembership {
  if (source === 'keep' || source === 'remove') {
    return source
  }
  throw new Error('organization-membership must be keep or remove')
}

export function parseSubjects(source?: string): Subjects {
  if (source === undefined || source === '' || source === 'members')
    return 'members'
  if (source === 'outside-collaborators') return source
  throw new Error('subjects must be members or outside-collaborators')
}

// Users with a direct grant on a non-archived repository who are not members.
// Grants on archived repositories are handled outside the config.
export function outsideCollaborators(config: Config): string[] {
  return Object.entries(getAccessSummaryFrom(config))
    .filter(([, access]) => access.isOutsideCollaborator)
    .map(([username]) => username)
}

type SubjectRules = {
  // Usernames the activity scan and selection consider.
  pool: (config: Config) => string[]
  // The public-repo-access to apply, given the workflow input.
  publicRepoAccess: (input: PublicRepoAccess) => PublicRepoAccess
  usesAlumniRepository: boolean
  report: {
    heading: string
    scope: string
    satisfied: string
    candidatesHeading: string
  }
}

const SUBJECT_RULES: Record<Subjects, SubjectRules> = {
  members: {
    // KEEP comments mark member exceptions.
    pool: config =>
      config
        .getResources(Member)
        .filter(member => !hasKeepComment(config, member))
        .map(member => member.username.toLowerCase()),
    publicRepoAccess: input => input,
    usesAlumniRepository: true,
    report: {
      heading: '## Member activity and access review',
      scope:
        'Candidates are not confirmed inactive. This is not a billing/seat audit and does not select existing outside collaborators.',
      satisfied:
        'Activity review satisfied for the selected users. Review the proposed grants and verify live access before any conversion.',
      candidatesHeading:
        '### Candidate usernames (not authorization to convert)'
    }
  },
  'outside-collaborators': {
    // Exceptions are recorded in the proposal and passed through ignore.
    pool: outsideCollaborators,
    publicRepoAccess: () => 'remove',
    usesAlumniRepository: false,
    report: {
      heading: '## Outside collaborator activity and access review',
      scope:
        'Candidates are not confirmed inactive. This is not a billing/seat audit and does not select members. Selected outside collaborators lose every direct grant on non-archived repositories, public and private; they get no alumni grant.',
      satisfied:
        'Activity review satisfied for the selected users. Review the proposed grant removals.',
      candidatesHeading: '### Candidate usernames'
    }
  }
}

export function selectMembersForUpdate(
  config: Config,
  activities: MemberActivity[],
  options: UpdateMembersOptions
): string[] {
  if (options.cutoffDate === undefined && options.only.length === 0) {
    throw new Error('Either cutoff-date or only must be provided')
  }

  const activityByUsername = new Map(
    activities.map(activity => [activity.username.toLowerCase(), activity])
  )
  const ignore = new Set(options.ignore)
  const only = new Set(options.only)

  const candidates = SUBJECT_RULES[options.subjects ?? 'members']
    .pool(config)
    .filter(username => !ignore.has(username))
    .filter(username => only.size === 0 || only.has(username))
    .filter(username => {
      if (options.cutoffDate === undefined) {
        return true
      }
      const latestActivity = activityByUsername.get(username)?.latestActivity
      return latestActivity === undefined || latestActivity < options.cutoffDate
    })
    .sort((a, b) => {
      const aActivity = activityByUsername.get(a)?.latestActivity?.valueOf()
      const bActivity = activityByUsername.get(b)?.latestActivity?.valueOf()
      if (aActivity === undefined && bActivity === undefined) {
        return a.localeCompare(b)
      }
      if (aActivity === undefined) {
        return -1
      }
      if (bActivity === undefined) {
        return 1
      }
      return aActivity - bActivity || a.localeCompare(b)
    })

  return options.limit === undefined
    ? candidates
    : candidates.slice(0, options.limit)
}

export function updateMembersConfig(
  config: Config,
  usernames: string[],
  publicRepoAccess: PublicRepoAccess,
  organizationMembership: OrganizationMembership,
  alumniRepository?: string
): string[] {
  const alumni = validateAlumniRepository(config, alumniRepository)
  const targets = new Set(usernames.map(username => username.toLowerCase()))
  const repositories = new Map(
    config
      .getResources(Repository)
      .map(repository => [repository.name.toLowerCase(), repository])
  )
  const accessBefore = getAccessSummaryFrom(config)
  const retainedPublicAccess = new Map<
    string,
    Map<string, RepositoryCollaboratorPermission>
  >()

  if (publicRepoAccess === 'retain') {
    for (const username of targets) {
      const userAccess = accessBefore[username]
      if (userAccess === undefined) {
        continue
      }
      for (const [repository, access] of Object.entries(
        userAccess.repositories
      )) {
        const configRepository = repositories.get(repository)
        if (
          configRepository?.archived ||
          access.visibility !== Visibility.Public
        ) {
          continue
        }
        const retainedRepositories =
          retainedPublicAccess.get(username) ?? new Map()
        const current = retainedRepositories.get(repository)
        retainedRepositories.set(
          repository,
          (current === undefined
            ? access.permission
            : betterPermission(
                current,
                access.permission
              )) as RepositoryCollaboratorPermission
        )
        retainedPublicAccess.set(username, retainedRepositories)
      }
    }
  }

  for (const teamMember of config.getResources(TeamMember)) {
    if (targets.has(teamMember.username.toLowerCase())) {
      core.info(`Removing ${teamMember.username} from ${teamMember.team} team`)
      config.removeResource(teamMember)
    }
  }

  for (const collaborator of config.getResources(RepositoryCollaborator)) {
    if (
      targets.has(collaborator.username.toLowerCase()) &&
      !repositories.get(collaborator.repository.toLowerCase())?.archived
    ) {
      core.info(
        `Removing ${collaborator.username} from ${collaborator.repository} repository`
      )
      config.removeResource(collaborator)
    }
  }

  for (const [username, retainedRepositories] of retainedPublicAccess) {
    for (const [repository, permission] of retainedRepositories) {
      core.info(
        `Retaining ${username} ${permission} access to public repository ${repository}`
      )
      config.addResource(
        new RepositoryCollaborator(repository, username, permission)
      )
    }
  }

  if (alumni) {
    for (const username of targets) {
      for (const collaborator of config.getResources(RepositoryCollaborator)) {
        if (
          collaborator.repository.toLowerCase() === alumni &&
          collaborator.username.toLowerCase() === username
        )
          config.removeResource(collaborator)
      }
      config.addResource(
        new RepositoryCollaborator(
          alumni,
          username,
          RepositoryCollaboratorPermission.Pull
        )
      )
    }
  }

  if (organizationMembership === 'remove') {
    for (const member of config.getResources(Member)) {
      if (targets.has(member.username.toLowerCase())) {
        core.info(`Removing ${member.username} from the organization`)
        config.removeResource(member)
      }
    }
  }

  return Array.from(targets).sort()
}

export function latestActivityByUser(
  activities: ActivityAudit['evidence']
): MemberActivity[] {
  const latest = new Map<string, Date>()
  for (const activity of activities) {
    const username = activity.username.toLowerCase()
    const previous = latest.get(username)
    const date = new Date(activity.createdAt)
    if (previous === undefined || date > previous) {
      latest.set(username, date)
    }
  }
  return Array.from(latest.entries()).map(([username, latestActivity]) => ({
    username,
    latestActivity
  }))
}

export function validateAlumniRepository(
  config: Config,
  input?: string
): string | undefined {
  const name = input?.trim().toLowerCase()
  if (!name) return undefined
  const repository = config
    .getResources(Repository)
    .find(repo => repo.name.toLowerCase() === name)
  if (
    !repository ||
    repository.visibility !== Visibility.Public ||
    repository.archived
  ) {
    throw new Error(
      'alumni-repository must name an existing public, non-archived repository in this organization config; create it and run Sync first.'
    )
  }
  return name
}

// The scan can always miss activity (see the fixed caveats in its gaps), so
// every candidate needs a maintainer's explicit approval before any change.
export function candidatesNeedingReview(
  candidates: string[],
  reviewed: string[]
): string[] {
  const approved = new Set(reviewed.map(name => name.toLowerCase()))
  return candidates.filter(name => !approved.has(name.toLowerCase()))
}

export function describeMemberUpdateReport(
  candidates: string[],
  needsReview: string[],
  audit: ActivityAudit,
  subjects: Subjects = 'members'
): string {
  const text = SUBJECT_RULES[subjects].report
  const latestByUser = new Map(
    latestActivityByUser(audit.evidence).map(item => [
      item.username,
      item.latestActivity
    ])
  )
  return [
    text.heading,
    '',
    text.scope,
    needsReview.length
      ? "No config changes generated: review each candidate's evidence and the coverage gaps, then rerun with the approved usernames in reviewed-users."
      : text.satisfied,
    '',
    text.candidatesHeading,
    '```text',
    candidates.slice(0, 200).join(' '),
    '```',
    'The complete list is in MEMBER_CANDIDATES.txt; full evidence and coverage gaps are in MEMBER_ACTIVITY.json.',
    '',
    '### Latest observed activity',
    ...candidates.slice(0, 200).map(username => {
      const latest = latestByUser.get(username)
      const evidence = audit.evidence.find(
        item =>
          item.username === username &&
          new Date(item.createdAt).valueOf() === latest?.valueOf()
      )
      return `- ${username}: ${evidence ? `${evidence.kind}, ${evidence.createdAt}, ${evidence.url || 'non-public activity (link withheld)'}` : 'no activity observed in the scanned window'}${needsReview.includes(username) ? ' - needs review' : ''}`
    }),
    '',
    '### Coverage requiring manual verification',
    ...audit.gaps.slice(0, 50).map(gap => `- ${gap}`),
    ...(audit.gaps.length > 50
      ? [`- ${audit.gaps.length - 50} more lines are in MEMBER_ACTIVITY.json.`]
      : []),
    '',
    '### Archived access: unresolved',
    'Archived grants are not in the YAML, so this proposal cannot remove them; they are removed separately (https://github.com/filecoin-project/github-mgmt/issues/259). Effective access can include owner/base-role access. Verify live access before conversion. Absence from YAML is not proof of no access.',
    ...audit.archivedAccess
      .filter(access => candidates.includes(access.username))
      .slice(0, 100)
      .map(
        access =>
          `- ${access.username}: ${access.repository} (${access.permission})`
      ),
    '',
    'Full inventories and any additional entries are retained in the JSON artifact.'
  ].join('\n')
}

type UpdateMembersInputs = UpdateMembersOptions & {
  subjects: Subjects
  // Start of the activity scan: the cutoff, or 90 days back with only `only`.
  since: Date
  alumniRepository?: string
  reviewedUsers: string[]
}

function readInputs(): UpdateMembersInputs {
  const cutoffDate = parseCutoffDate(process.env.CUTOFF_DATE)
  const only = parseUserList(process.env.ONLY)
  const subjects = parseSubjects(process.env.SUBJECTS)
  const organizationMembership = parseOrganizationMembership(
    process.env.ORGANIZATION_MEMBERSHIP || 'keep'
  )
  if (subjects === 'outside-collaborators') {
    if (organizationMembership !== 'keep')
      throw new Error(
        'organization-membership must be keep for outside collaborators: they are not members.'
      )
    core.info(
      'Outside collaborators lose every direct grant on non-archived repositories; public-repo-access and alumni-repository are not used.'
    )
  }
  // selectMembersForUpdate checks this too; checking here fails before the
  // scan rather than after it.
  if (cutoffDate === undefined && only.length === 0)
    throw new Error('Either cutoff-date or only must be provided')
  return {
    subjects,
    cutoffDate,
    since: cutoffDate ?? new Date(Date.now() - 90 * 86400000),
    limit: parseLimit(process.env.LIMIT),
    ignore: parseUserList(process.env.IGNORE),
    only,
    publicRepoAccess: parsePublicRepoAccess(process.env.PUBLIC_REPO_ACCESS),
    organizationMembership,
    alumniRepository: process.env.ALUMNI_REPOSITORY,
    reviewedUsers: parseUserList(process.env.REVIEWED_USERS)
  }
}

async function checkLiveAlumniRepository(
  github: GitHub,
  repository: string
): Promise<void> {
  const {data} = await github.client.repos.get({
    owner: env.GITHUB_ORG,
    repo: repository
  })
  if (data.private || data.archived || data.visibility !== 'public')
    throw new Error(
      'The live alumni repository must be public and non-archived.'
    )
}

type MemberReview = {
  candidates: string[]
  needsReview: string[]
  blocked: boolean
  audit: ActivityAudit
}

function writeReviewArtifacts(
  config: Config,
  inputs: UpdateMembersInputs,
  alumniRepository: string | undefined,
  review: MemberReview
): void {
  const {candidates, needsReview, blocked, audit} = review
  fs.writeFileSync(
    'MEMBER_ACTIVITY.json',
    JSON.stringify(
      {
        organization: env.GITHUB_ORG,
        subjects: inputs.subjects,
        since: inputs.since,
        cutoffDate: inputs.cutoffDate,
        alumniRepository,
        reviewedUsers: inputs.reviewedUsers,
        candidates,
        needsReview,
        blocked,
        before: getAccessSummaryFrom(config),
        ...audit,
        // The artifact is public: keep evidence for candidates only.
        evidence: audit.evidence.filter(item =>
          candidates.includes(item.username)
        )
      },
      null,
      2
    )
  )
  fs.writeFileSync('MEMBER_CANDIDATES.txt', candidates.join(' ') + '\n')
  fs.writeFileSync(
    'MEMBER_UPDATE_REPORT.md',
    describeMemberUpdateReport(
      candidates,
      needsReview,
      audit,
      inputs.subjects
    ) +
      (blocked && !needsReview.length
        ? '\n\nNo config changes generated: resolve archived access before removing organization membership.\n'
        : '\n')
  )
}

export async function runUpdateMembers(): Promise<void> {
  const inputs = readInputs()
  const rules = SUBJECT_RULES[inputs.subjects]
  const config = Config.FromPath()
  const alumniRepository = rules.usesAlumniRepository
    ? validateAlumniRepository(config, inputs.alumniRepository)
    : undefined
  const github = await GitHub.getGitHub()
  if (alumniRepository)
    await checkLiveAlumniRepository(github, alumniRepository)

  const audit = await collectMemberActivity(
    github,
    inputs.since,
    rules.pool(config),
    config.getResources(Repository).map(repo => repo.name)
  )
  const candidates = selectMembersForUpdate(
    config,
    latestActivityByUser(audit.evidence),
    inputs
  )
  const needsReview = candidatesNeedingReview(candidates, inputs.reviewedUsers)
  // Removing membership deletes access GitHub still shows on archived
  // repositories, so it waits until that access is resolved and fully listed.
  const archivedAccessUnresolved =
    audit.archivedAccessComplete === false ||
    audit.archivedAccess.some(access => candidates.includes(access.username))
  const blocked =
    needsReview.length > 0 ||
    (inputs.organizationMembership === 'remove' && archivedAccessUnresolved)
  writeReviewArtifacts(config, inputs, alumniRepository, {
    candidates,
    needsReview,
    blocked,
    audit
  })

  core.setOutput('review-required', blocked)
  if (blocked) {
    core.warning(
      'No config changes generated. Review MEMBER_UPDATE_REPORT.md and the evidence artifact before rerunning.'
    )
    core.setOutput('affected-users', '')
    core.setOutput('affected-users-json', '[]')
    return
  }
  const affectedUsers = updateMembersConfig(
    config,
    candidates,
    rules.publicRepoAccess(inputs.publicRepoAccess),
    inputs.organizationMembership,
    alumniRepository
  )

  config.save()

  core.setOutput('affected-users', affectedUsers.join(', '))
  core.setOutput('affected-users-json', JSON.stringify(affectedUsers))
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  runUpdateMembers().catch(error => core.setFailed(error))
}
