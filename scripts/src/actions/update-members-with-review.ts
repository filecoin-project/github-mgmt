// Filecoin's Update Members entry point. It adds an activity review, a
// reviewed-users gate and outside-collaborator cleanup around upstream's
// update-members.ts, which stays as upstream has it.
import 'reflect-metadata'
import * as core from '@actions/core'
import * as fs from 'node:fs'
import {pathToFileURL} from 'url'
import {Config} from '../yaml/config.js'
import {Member} from '../resources/member.js'
import {TeamMember} from '../resources/team-member.js'
import {Repository} from '../resources/repository.js'
import {GitHub} from '../github.js'
import env from '../env.js'
import {
  collectMemberActivity,
  SCAN_LIMITS,
  type ActivityAudit,
  type ActivityEvidence,
  type CollectionFailure
} from './shared/member-activity.js'
import {
  getAccessSummaryFrom,
  hasKeepComment,
  parseUserList
} from './shared/access-summary.js'
import {
  parseCutoffDate,
  parseLimit,
  parseOrganizationMembership,
  parsePublicRepoAccess,
  updateMembersConfig,
  type OrganizationMembership,
  type PublicRepoAccess
} from './update-members.js'

export type Subjects = 'members' | 'outside-collaborators'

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
  report: {
    heading: string
    scope: string
    satisfied: string
    candidatesHeading: string
    archived: string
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
    report: {
      heading: '## Member activity and access review',
      scope:
        'Candidates are not confirmed inactive. This is not a billing/seat audit and does not select existing outside collaborators.',
      satisfied:
        'Activity review satisfied for the selected users. Review the proposed grants and verify live access before any conversion.',
      candidatesHeading:
        '### Candidate usernames (not authorization to convert)',
      archived:
        "Grants on archived repositories aren't in the YAML, so this PR can't remove them, and they survive conversion to outside collaborator. On a private repository this access still uses a seat. Remove it with the Sweep Archived Repository Access workflow (https://github.com/filecoin-project/github-mgmt/blob/master/docs/INFRA_ADMIN.md#remove-access-to-archived-repositories) before converting anyone. Once archived repositories have been swept, this list should be empty."
    }
  },
  'outside-collaborators': {
    // Exceptions are recorded in the proposal and passed through ignore.
    pool: outsideCollaborators,
    publicRepoAccess: () => 'remove',
    report: {
      heading: '## Outside collaborator activity and access review',
      scope:
        'Candidates are not confirmed inactive. This is not a billing/seat audit and does not select members. Selected outside collaborators lose every direct grant on non-archived repositories, public and private.',
      satisfied:
        'Activity review satisfied for the selected users. Review the proposed grant removals.',
      candidatesHeading: '### Candidate usernames',
      archived:
        "Grants on archived repositories aren't in the YAML, so this PR can't remove them. On a private repository this access still uses a seat. Remove it with the Sweep Archived Repository Access workflow (https://github.com/filecoin-project/github-mgmt/blob/master/docs/INFRA_ADMIN.md#remove-access-to-archived-repositories). Once archived repositories have been swept, this list should be empty."
    }
  }
}

type SelectionOptions = {
  cutoffDate?: Date
  limit?: number
  ignore: string[]
  only: string[]
}

// Latest in-window activity per user, from the scan's evidence.
function latestActivity(evidence: ActivityEvidence[]): Map<string, Date> {
  const latest = new Map<string, Date>()
  for (const item of evidence) {
    const date = new Date(item.createdAt)
    const previous = latest.get(item.username)
    if (previous === undefined || date > previous)
      latest.set(item.username, date)
  }
  return latest
}

// Same selection as upstream's selectMembersForUpdate, over any pool of users:
// apply ignore and only, keep users without activity since the cutoff, oldest
// activity first (users with none first, by login), then limit.
export function selectCandidates(
  pool: string[],
  evidence: ActivityEvidence[],
  options: SelectionOptions
): string[] {
  const ignore = new Set(options.ignore)
  const only = new Set(options.only)
  const latest = latestActivity(evidence)
  const {cutoffDate} = options
  const time = (username: string) => latest.get(username)?.valueOf()
  const candidates = pool
    .filter(username => !ignore.has(username))
    .filter(username => only.size === 0 || only.has(username))
    .filter(username => {
      const last = latest.get(username)
      return cutoffDate === undefined || last === undefined || last < cutoffDate
    })
    .sort((a, b) => {
      const [x, y] = [time(a), time(b)]
      if (x === undefined || y === undefined)
        return x === y ? a.localeCompare(b) : x === undefined ? -1 : 1
      return x - y || a.localeCompare(b)
    })
  return options.limit === undefined
    ? candidates
    : candidates.slice(0, options.limit)
}

// The scan can always miss activity (see SCAN_LIMITS), so every candidate
// needs a maintainer's explicit approval before any change.
export function candidatesNeedingReview(
  candidates: string[],
  reviewed: string[]
): string[] {
  const approved = new Set(reviewed.map(name => name.toLowerCase()))
  return candidates.filter(name => !approved.has(name.toLowerCase()))
}

const REPORT_LINES = 50

function capped(lines: string[]): string[] {
  return lines.length > REPORT_LINES
    ? [
        ...lines.slice(0, REPORT_LINES),
        `- ${lines.length - REPORT_LINES} more are in MEMBER_ACTIVITY.json.`
      ]
    : lines
}

export function describeMemberUpdateReport(
  candidates: string[],
  needsReview: string[],
  audit: ActivityAudit,
  subjects: Subjects = 'members',
  invited: string[] = []
): string {
  const text = SUBJECT_RULES[subjects].report
  const failuresBySource = new Map<string, CollectionFailure[]>()
  for (const failure of audit.failures)
    failuresBySource.set(failure.source, [
      ...(failuresBySource.get(failure.source) ?? []),
      failure
    ])
  const describeFailure = (failure: CollectionFailure) =>
    `${failure.status ? `HTTP ${failure.status}: ` : ''}${failure.message}`
  const archived = audit.archivedAccess.filter(access =>
    candidates.includes(access.username)
  )
  const latest = latestActivity(audit.evidence)
  return [
    text.heading,
    '',
    text.scope,
    needsReview.length
      ? 'No config changes generated: every candidate needs approval first. Check each one as below, then rerun with the approved usernames in reviewed-users.'
      : text.satisfied,
    '',
    text.candidatesHeading,
    '```text',
    candidates.slice(0, 200).join(' '),
    '```',
    ...candidates
      .slice(0, 200)
      .map(
        username =>
          `- ${username}: ${needsReview.includes(username) ? 'not yet approved' : 'approved in reviewed-users'}; ${latest.has(username) ? `last activity seen ${latest.get(username)?.toISOString().slice(0, 10)}` : 'no activity seen'}`
      ),
    'The complete list is in MEMBER_CANDIDATES.txt.',
    '',
    '### Before approving a candidate',
    'With a cutoff, a candidate is someone the scan saw no activity from since then. With `only` and no cutoff, candidates are picked by hand and may be active: the line above shows the last activity seen in the preceding 90 days. Before adding a candidate to reviewed-users, check for activity the scan cannot see:',
    ...SCAN_LIMITS.map(limit => `- ${limit}`),
    '- Work outside GitHub, and any repositories listed under scan failures below.',
    '- Whether their only access is a pending invitation: Sync records pending repository invitations as grants.',
    'Then decide exceptions and notice with maintainers.',
    '',
    '### Scan failures',
    ...(audit.failures.length
      ? [
          'Activity in these sources may be missing. Check them by hand for each candidate.',
          ...[...failuresBySource].map(
            ([source, failures]) =>
              `- ${source}: failed on ${failures.length} ${failures.length === 1 ? 'repository' : 'repositories'} (${describeFailure(failures[0])})`
          ),
          '',
          ...capped(
            audit.failures.map(
              failure =>
                `- ${failure.repository} ${failure.source}: ${describeFailure(failure)}`
            )
          )
        ]
      : ['None.']),
    '',
    '### Items without a GitHub account',
    ...(Object.keys(audit.unattributed).length
      ? [
          'Activity in the window that GitHub links to no account (for example commits by an unknown email). It may belong to a candidate.',
          ...capped(
            Object.entries(audit.unattributed).map(
              ([repository, count]) => `- ${repository}: ${count}`
            )
          )
        ]
      : ['None.']),
    '',
    ...(invited.length
      ? [
          '### Pending invitations',
          "These users were invited but haven't joined, so they aren't candidates. Cancel stale invitations in the GitHub UI or with gh.",
          ...capped(invited.map(username => `- ${username}`)),
          ''
        ]
      : []),
    '### Access this PR does not remove: archived repositories',
    text.archived,
    ...(archived.length
      ? capped(
          archived.map(
            access =>
              `- ${access.username}: ${access.repository} (${access.permission})`
          )
        )
      : ['None found.'])
  ].join('\n')
}

type Inputs = SelectionOptions & {
  subjects: Subjects
  // Start of the activity scan: the cutoff, or 90 days back with only `only`.
  since: Date
  publicRepoAccess: PublicRepoAccess
  organizationMembership: OrganizationMembership
  reviewedUsers: string[]
}

function readInputs(): Inputs {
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
      'Outside collaborators lose every direct grant on non-archived repositories; public-repo-access is not used.'
    )
  }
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
    reviewedUsers: parseUserList(process.env.REVIEWED_USERS)
  }
}

type MemberReview = {
  invited: string[]
  candidates: string[]
  needsReview: string[]
  blocked: boolean
  audit: ActivityAudit
}

function writeReviewArtifacts(
  config: Config,
  inputs: Inputs,
  review: MemberReview
): void {
  const {invited, candidates, needsReview, blocked, audit} = review
  const latest = latestActivity(audit.evidence)
  fs.writeFileSync(
    'MEMBER_ACTIVITY.json',
    JSON.stringify(
      {
        organization: env.GITHUB_ORG,
        subjects: inputs.subjects,
        since: inputs.since,
        cutoffDate: inputs.cutoffDate,
        reviewedUsers: inputs.reviewedUsers,
        pendingInvitations: invited,
        candidates,
        needsReview,
        blocked,
        scanLimits: SCAN_LIMITS,
        // The artifact is public, so it holds per-user data for candidates
        // only, and no activity details: just the date of the last activity
        // seen, if any.
        lastActivitySeen: Object.fromEntries(
          candidates.flatMap(username => {
            const last = latest.get(username)
            return last ? [[username, last.toISOString()]] : []
          })
        ),
        failures: audit.failures,
        unattributed: audit.unattributed,
        archivedAccessComplete: audit.archivedAccessComplete,
        archivedAccess: audit.archivedAccess.filter(access =>
          candidates.includes(access.username)
        ),
        // What a mistaken removal is restored from.
        before: Object.fromEntries(
          Object.entries(getAccessSummaryFrom(config))
            .filter(([username]) => candidates.includes(username))
            .map(([username, access]) => [
              username,
              {
                ...access,
                teamRoles: config
                  .getResources(TeamMember)
                  .filter(member => member.username.toLowerCase() === username)
                  .map(member => ({team: member.team, role: member.role}))
              }
            ])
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
      inputs.subjects,
      invited
    ) +
      (blocked && !needsReview.length
        ? '\n\nNo config changes generated: resolve archived access before removing organization membership.\n'
        : '\n')
  )
}

export async function runUpdateMembersWithReview(): Promise<void> {
  const inputs = readInputs()
  const rules = SUBJECT_RULES[inputs.subjects]
  const config = Config.FromPath()
  const github = await GitHub.getGitHub()

  // Sync records pending invitations as members. Invitees haven't joined,
  // so there's no activity to review: they're reported, not selected.
  const pending = new Set(
    (await github.listInvitations()).flatMap(invitation =>
      invitation.login ? [invitation.login.toLowerCase()] : []
    )
  )
  const fullPool = rules.pool(config)
  const invited = fullPool.filter(username => pending.has(username))
  const pool = fullPool.filter(username => !pending.has(username))
  const audit = await collectMemberActivity(
    github,
    inputs.since,
    pool,
    config.getResources(Repository).map(repo => repo.name)
  )
  const candidates = selectCandidates(pool, audit.evidence, inputs)
  const needsReview = candidatesNeedingReview(candidates, inputs.reviewedUsers)
  // Removing membership deletes access GitHub still shows on archived
  // repositories, so it waits until that access is resolved and fully listed.
  const archivedAccessUnresolved =
    audit.archivedAccessComplete === false ||
    audit.archivedAccess.some(access => candidates.includes(access.username))
  const blocked =
    needsReview.length > 0 ||
    (inputs.organizationMembership === 'remove' && archivedAccessUnresolved)
  writeReviewArtifacts(config, inputs, {
    invited,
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
    inputs.organizationMembership
  )

  config.save()

  core.setOutput('affected-users', affectedUsers.join(', '))
  core.setOutput('affected-users-json', JSON.stringify(affectedUsers))
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  runUpdateMembersWithReview().catch(error => core.setFailed(error))
}
