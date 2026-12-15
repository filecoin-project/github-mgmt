import * as core from '@actions/core'
import * as fs from 'node:fs'
import {join} from 'node:path'
import {pathToFileURL} from 'url'
import env from '../env.js'
import {GitHub} from '../github.js'
import {
  createArchivedAccessApi,
  isFailure,
  sweepArchivedRepositoryAccess
} from './shared/archived-repository-access.js'
import {
  COLUMNS,
  describeSweepComments,
  describeSweepTsv,
  tsvRow
} from './shared/describe-archived-repository-access.js'

// Removes every grant on the organization's archived repositories, which the
// config cannot express: archived repositories are reduced to `archived: true`
// and Terraform carries their grants over from state.
export async function runSweepArchivedRepositoryAccess(): Promise<void> {
  const outputDir = process.env.SWEEP_OUTPUT_DIR || 'sweep'
  const journal = join(outputDir, 'journal.tsv')
  fs.mkdirSync(outputDir, {recursive: true})
  fs.writeFileSync(journal, `${['event', ...COLUMNS].join('\t')}\n`)

  // On cancel, GitHub Actions signals the step; stop between requests so the
  // partial report is still written.
  let stopRequested = false
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      core.warning(`Received ${signal}; stopping after the current request`)
      stopRequested = true
    })
  }

  const {GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID} = process.env
  const runUrl = GITHUB_RUN_ID
    ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`
    : undefined

  const github = await GitHub.getGitHub()
  const result = await sweepArchivedRepositoryAccess(
    createArchivedAccessApi(github.client, env.GITHUB_ORG),
    {
      dryRun: process.env.DRY_RUN !== 'false',
      repositories: (process.env.REPOSITORIES || '')
        .split(/[\s,]+/)
        .filter(name => name !== ''),
      onJournal: (event, grant) => {
        const line = `${event}\t${tsvRow(grant)}`
        fs.appendFileSync(journal, `${line}\n`)
        core.info(line)
      },
      shouldStop: () => stopRequested
    }
  )

  fs.writeFileSync(
    join(outputDir, 'grants.tsv'),
    describeSweepTsv(result.grants)
  )
  fs.writeFileSync(
    join(outputDir, 'alumni-candidates.txt'),
    result.alumniCandidates.map(login => `${login}\n`).join('')
  )
  describeSweepComments(result, env.GITHUB_ORG, runUrl).forEach(
    (comment, index) =>
      fs.writeFileSync(join(outputDir, `comment-${index + 1}.md`), comment)
  )

  const failures = result.grants.filter(isFailure).length
  if (result.error) {
    core.setFailed(`The sweep stopped early: ${result.error}`)
  } else if (result.alumniError) {
    core.setFailed(
      `Alumni candidates could not be computed: ${result.alumniError}`
    )
  } else if (failures > 0) {
    core.setFailed(`${failures} grants could not be removed`)
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  runSweepArchivedRepositoryAccess().catch(error => core.setFailed(error))
}
