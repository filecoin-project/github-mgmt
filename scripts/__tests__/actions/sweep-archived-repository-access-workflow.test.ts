import assert from 'node:assert'
import {execFileSync, spawnSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {describe, it} from 'node:test'
import * as YAML from 'yaml'

type Step = {name?: string; run?: string; env?: Record<string, string>}

type Workflow = {
  on: {
    workflow_dispatch: {
      inputs: Record<string, {required?: boolean; default?: unknown}>
    }
  }
  jobs: {
    sweep: {
      environment: string
      permissions: Record<string, string>
      env: Record<string, string>
      concurrency: {'cancel-in-progress': boolean}
      steps: Step[]
    }
  }
}

const workflow: Workflow = YAML.parse(
  readFileSync(
    '../.github/workflows/sweep-archived-repository-access.yml',
    'utf8'
  )
)
const job = workflow.jobs.sweep

function step(name: string): Step {
  const found = job.steps.find(s => s.name === name)
  assert.ok(found, `missing step: ${name}`)
  return found
}

describe('archived repository access workflow', () => {
  it('loads the entry point in a fresh process', () => {
    execFileSync(
      process.execPath,
      [
        '--import',
        'tsx/esm',
        '--input-type=module',
        '--eval',
        "await import('./src/actions/sweep-archived-repository-access.ts')"
      ],
      {stdio: 'pipe'}
    )
  })

  it('defaults to a read-only dry run and keeps removals in the guarded environment', () => {
    assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch'])
    const {inputs} = workflow.on.workflow_dispatch
    assert.equal(inputs['dry-run'].default, true)
    assert.equal(inputs['tracking-issue-number'].required, true)
    assert.equal(inputs.organization.required, false)
    assert.equal(
      job.environment,
      "${{ inputs.dry-run && 'read' || 'write-allow-destroy' }}"
    )
    assert.deepEqual(job.permissions, {contents: 'read', issues: 'write'})
    assert.equal(job.env.APP, "${{ inputs.dry-run && 'RO' || 'RW' }}")
    assert.equal(
      step('Sweep archived repositories').env?.GITHUB_APP_ID,
      "${{ secrets[format('{0}_GITHUB_APP_ID', env.APP)] }}"
    )
    assert.equal(job.concurrency['cancel-in-progress'], false)
  })

  it('validates the request before sweeping', () => {
    const base = {
      ...process.env,
      ORGANIZATION: 'example',
      TRACKING_ISSUE: '259',
      DRY_RUN: 'true',
      REPOSITORIES: 'old-a, old.b\nold_c',
      ALLOW_DESTROY: '',
      DEFAULT_BRANCH: 'master',
      REF_NAME: 'feature'
    }
    const status = (env: Record<string, string>): number | null =>
      spawnSync('bash', ['-e', '-c', step('Validate sweep request').run!], {
        env: {...base, ...env}
      }).status
    assert.equal(status({}), 0)
    assert.notEqual(status({TRACKING_ISSUE: '#259'}), 0)
    assert.notEqual(status({ORGANIZATION: 'a/b'}), 0)
    assert.notEqual(status({REPOSITORIES: 'old-a;rm'}), 0)
    assert.notEqual(status({DRY_RUN: 'false', REF_NAME: 'master'}), 0)
    assert.notEqual(status({DRY_RUN: 'false', ALLOW_DESTROY: 'true'}), 0)
    assert.equal(
      status({DRY_RUN: 'false', ALLOW_DESTROY: 'true', REF_NAME: 'master'}),
      0
    )
  })

  it('requires the tracking issue to be an open, unlocked issue', () => {
    const status = (response: string): number | null =>
      spawnSync(
        'bash',
        [
          '-e',
          '-c',
          `gh() { [[ -n "$RESPONSE" ]] && printf '%s\\n' "$RESPONSE"; [[ -n "$RESPONSE" ]]; }\n${step('Check tracking issue').run}`
        ],
        {
          env: {
            ...process.env,
            GITHUB_REPOSITORY: 'example/github-mgmt',
            TRACKING_ISSUE: '259',
            RESPONSE: response
          }
        }
      ).status
    assert.equal(status('open\tfalse\tfalse'), 0)
    assert.notEqual(status('closed\tfalse\tfalse'), 0)
    assert.notEqual(status('open\ttrue\tfalse'), 0)
    assert.notEqual(status('open\tfalse\ttrue'), 0)
    assert.notEqual(status(''), 0)
  })
})
