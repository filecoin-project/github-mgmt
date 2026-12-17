import {it, mock} from 'node:test'
import assert from 'node:assert/strict'

it('updates remaining PRs after a conflict, checking the head rather than the base', async () => {
  const repo = {owner: 'filecoin-project', repo: 'github-mgmt'}
  const pulls = Array.from({length: 9}, (_, index) => ({
    number: index + 1,
    html_url: `https://github.com/filecoin-project/github-mgmt/pull/${index + 1}`,
    draft: false,
    user: {type: 'User'},
    // The list endpoint reports the current base SHA even for outdated heads.
    base: {ref: 'master', sha: 'current-base'},
    head: {sha: `head-${index + 1}`}
  }))
  pulls[0].base.sha = 'earlier-base'
  pulls[4].draft = true
  pulls[5].user.type = 'Bot'
  pulls[6].base.ref = 'other-branch'

  const compareCommits = mock.fn(async ({head}: {head: string}) => {
    if (head === 'head-8') throw new Error('comparison failed')
    // PRs 3 and 4 are respectively ahead of and identical to the base.
    return {data: {behind_by: ['head-3', 'head-4'].includes(head) ? 0 : 1}}
  })
  const updateBranch = mock.fn(async ({pull_number}: {pull_number: number}) => {
    if (pull_number === 1) {
      throw Object.assign(new Error('merge conflict between base and head'), {
        status: 422
      })
    }
  })
  const list = mock.fn()
  const paginate = mock.fn(async () => pulls)
  const warning = mock.fn()
  mock.module('../../src/github.js', {
    namedExports: {
      GitHub: {
        getGitHub: async () => ({
          client: {
            paginate,
            pulls: {list, updateBranch},
            repos: {compareCommits}
          }
        })
      }
    }
  })
  mock.module('@actions/github', {
    namedExports: {context: {repo, sha: 'current-base'}}
  })
  mock.module('@actions/core', {
    namedExports: {info: mock.fn(), warning}
  })
  const originalRef = process.env.GITHUB_REF_NAME
  process.env.GITHUB_REF_NAME = 'master'
  try {
    await import('../../src/actions/update-pull-requests.js')
    assert.deepEqual(paginate.mock.calls[0].arguments, [
      list,
      {...repo, state: 'open'}
    ])
    assert.deepEqual(
      compareCommits.mock.calls.map(call => call.arguments),
      [1, 2, 3, 4, 8, 9].map(number => [
        {...repo, base: pulls[number - 1].base.sha, head: `head-${number}`}
      ])
    )
    assert.deepEqual(
      updateBranch.mock.calls.map(call => call.arguments),
      [1, 2, 9].map(number => [{...repo, pull_number: number}])
    )
    assert.equal(warning.mock.callCount(), 2)
    assert.match(
      String(warning.mock.calls[0].arguments[0]),
      /pull\/1: merge conflict/
    )
    assert.match(
      String(warning.mock.calls[1].arguments[0]),
      /pull\/8: comparison failed/
    )
  } finally {
    if (originalRef === undefined) delete process.env.GITHUB_REF_NAME
    else process.env.GITHUB_REF_NAME = originalRef
    mock.restoreAll()
  }
})
