import {
  isFailure,
  isRemoval,
  type Grant,
  type SweepResult
} from './archived-repository-access.js'

// GitHub rejects issue comments over 65,536 characters.
const MAX_COMMENT_LENGTH = 60000

export const COLUMNS = [
  'repository',
  'kind',
  'name',
  'permission',
  'result'
] as const

const TABLE_HEADER =
  '| Repository | Kind | Name | Permission | Result |\n| --- | --- | --- | --- | --- |\n'

const cells = (grant: Grant): string[] =>
  COLUMNS.map(column => grant[column].replace(/[\t\r\n]+/g, ' '))

export function describeSweepComments(
  result: SweepResult,
  organization: string,
  runUrl?: string,
  maxLength = MAX_COMMENT_LENGTH
): string[] {
  const rows = result.grants
    .filter(grant => !grant.result.startsWith('skipped'))
    .map(grant => `${tableRow(grant)}\n`)
  let comment = `${describeSummary(result, organization, runUrl)}\n\n### Grants\n\n`
  if (rows.length === 0) return [`${comment}None.\n`]

  const comments: string[] = []
  let table = TABLE_HEADER
  for (const row of rows) {
    if (comment.length + table.length + row.length > maxLength) {
      comments.push(comment + table)
      comment = '### Grants (continued)\n\n'
      table = TABLE_HEADER
    }
    table += row
  }
  comments.push(comment + table)
  return comments
}

export function describeSweepTsv(grants: Grant[]): string {
  return [COLUMNS.join('\t'), ...grants.map(tsvRow)].join('\n') + '\n'
}

export function tsvRow(grant: Grant): string {
  return cells(grant).join('\t')
}

function tableRow(grant: Grant): string {
  return `| ${cells(grant)
    .map(cell => cell.replace(/\|/g, '\\|'))
    .join(' | ')} |`
}

function describeSummary(
  result: SweepResult,
  organization: string,
  runUrl?: string
): string {
  const removals = result.grants.filter(isRemoval).length
  const skipped = result.grants.filter(g => g.result.startsWith('skipped'))
  const failures = result.grants.filter(isFailure).length
  const repositories = result.repositories.length
  const lines = [
    result.dryRun
      ? `## Archived repository access sweep: dry run for ${organization}`
      : `## Archived repository access sweep for ${organization}`,
    ''
  ]
  if (runUrl) lines.push(`Workflow run: ${runUrl}`, '')
  lines.push(
    result.dryRun
      ? `Nothing was changed. ${removals} grants on ${repositories} archived repositories would be removed.`
      : `${removals} grants on ${repositories} archived repositories were removed.`
  )
  if (skipped.length > 0) {
    lines.push(
      `${skipped.length} team entries come from an organization role, not a repository grant, and were skipped. They are listed only in the TSV log.`
    )
  }
  if (result.error) {
    lines.push(
      '',
      `**The sweep stopped before handling every repository: ${result.error}** The table lists only the grants handled before it stopped; alumni candidates were not computed.`
    )
  }
  if (result.alumniError) {
    lines.push(
      '',
      `**Every repository was handled, but alumni candidates could not be computed: ${result.alumniError}**`
    )
  }
  if (failures > 0) {
    lines.push(
      '',
      `**${failures} grants could not be removed.** They are marked in the table below.`
    )
  }
  lines.push('', '### Alumni candidates', '', ...describeAlumni(result))
  return lines.join('\n')
}

function describeAlumni(result: SweepResult): string[] {
  if (result.alumniCandidates.length === 0) return ['None.']
  const lines = [
    result.dryRun
      ? 'Once these grants are removed, these users would have no organization membership and no direct grant on a non-archived repository:'
      : 'These users now have no organization membership and no direct grant on a non-archived repository:',
    '',
    '```',
    result.alumniCandidates.join(' '),
    '```'
  ]
  if (result.limited) {
    lines.push(
      '',
      'This run covered only some archived repositories, so candidates may still have grants on archived repositories it did not sweep.'
    )
  }
  return lines
}
