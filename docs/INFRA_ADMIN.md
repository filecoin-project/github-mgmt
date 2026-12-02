# Filecoin Project github-mgmt infrastructure admin guide

This guide is for FilOz maintainers operating github-mgmt. See the [README](../README.md) to request access, [ABOUT](ABOUT.md) for the resource model, and [SETUP](SETUP.md) for installation details.

## Terraform state

[Plan](../.github/workflows/plan.yml) previews proposed changes. [Apply](../.github/workflows/apply.yml) runs after a merge to `master`, regenerates the plan, and applies it when it matches the reviewed plan. [Sync](../.github/workflows/sync.yml) reads GitHub into Terraform state and updates the YAML.

| Backend | Value |
| --- | --- |
| FilOz AWS account and region | `941641221830`, `us-east-1` |
| Versioned bucket and Terraform workspace | `filoz-github-mgmt-filecoin-project`, `filecoin-project` |
| State object | `org/filecoin-project/terraform.tfstate` |
| State lock object | `org/filecoin-project/terraform.tfstate.tflock` |
| AWS OIDC roles | `filoz-github-mgmt-filecoin-project-ro` and `filoz-github-mgmt-filecoin-project-rw` |

The [organization backend](../terraform/terraform_override.tf) stores the state used by the workflows. A separate [Terraform bootstrap](../terraform/bootstrap/aws.tf) manages the bucket and IAM roles and stores its own state locally. Keep the current bootstrap `terraform.tfstate` in the FilOz team’s 1Password. Before changing the bucket or roles, retrieve it from the team vault or ask a FilOz maintainer with vault access for the current copy. Coordinate with other maintainers so one person at a time uses and updates this local state. Update the vault copy after each successful bootstrap Apply. Keep state files outside Git. [Terraform guidance on sensitive data](https://developer.hashicorp.com/terraform/language/manage-sensitive-data)

## GitHub Actions environments

The [read-only App](https://github.com/organizations/filecoin-project/settings/apps/filecoin-project-mgmt-read-only) and [read-write App](https://github.com/organizations/filecoin-project/settings/apps/filecoin-project-mgmt-read-write) authenticate calls to GitHub. Their IDs, installation IDs, and PEM files are stored as [environment secrets](https://github.com/filecoin-project/github-mgmt/settings/environments). Jobs that use S3 request temporary AWS credentials through [OIDC](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws).

| Environment | Allowed branches | GitHub App secrets | AWS access | Jobs |
| --- | --- | --- | --- | --- |
| [`read`](https://github.com/filecoin-project/github-mgmt/settings/environments/15158006829/edit) | Any | `RO_GITHUB_APP_*` | Read-only role for Plan, Comment, and Fix | Plan (`plan`, `comment`), [Fix](../.github/workflows/fix.yml) (`fix`), Apply (`prepare`) |
| [`write`](https://github.com/filecoin-project/github-mgmt/settings/environments/15158015127/edit) | `master` | `RW_GITHUB_APP_*` | Read-write role for Apply, Sync, and Clean | Apply (`apply`), Sync (`sync`), [Clean](../.github/workflows/clean.yml), [Labels](../.github/workflows/labels.yml) |
| [`push`](https://github.com/filecoin-project/github-mgmt/settings/environments/15157616870/edit) | `master` | `RW_GITHUB_APP_*` and `RO_GITHUB_APP_*` for Clean Up | None | Sync (`push`), Fix (`push`), [Update](../.github/workflows/update.yml), [Clean Up](../.github/workflows/cleanup.yml) |

On PR events, Plan and Fix run the base branch workflow and use the PR's `github/` directory as input. The `write` environment is where jobs can assume the AWS state writer role. In `push`, trusted workflows use the same read-write App to publish generated changes without AWS state access. Fix can use that App on a PR event to push formatted YAML back to the PR branch.

## Apply access changes

- Review the full Plan before merging. For a long plan, open **Plan → Comment → Show terraform plans**. After merge, check that **Terraform Apply** ran successfully and verify the result in GitHub.
- Wait for Apply and Update before merging the next PR. Update attempts to refresh eligible PR branches. Refresh any skipped or conflicting branch and review its new plan. Apply stops if the merged commit's plan differs from the reviewed plan.
- `prevent_destroy` guards organization memberships and repositories managed by Terraform. Use the [member removal procedure](#remove-a-member-from-filecoin-project) for organization members. Coordinate repository deletion with an org owner and run Sync after the approved deletion. Normal PRs can remove team memberships and direct collaborator grants. [Terraform resources](../terraform/resources.tf)
- GitHub prevents changes to collaborators and teams on archived repositories. The YAML for an archived repository is reduced to `archived: true`, and Terraform uses existing state for its grants. To change a grant, unarchive first and verify Apply and the grants restored in YAML, then change the grant in a separate PR. Re-archive after the access change has applied if the repository should stay archived. [GitHub archive behavior](https://docs.github.com/en/repositories/archiving-a-github-repository/archiving-repositories) · [Terraform locals](../terraform/locals.tf) · [Fix logic](../scripts/src/actions/shared/toggle-archived-repos.ts)
- The Terraform override ignores changes to existing teams' description, parent, and privacy. Update those settings in GitHub. [Terraform overrides](../terraform/resources_override.tf)

Create repositories in GitHub, then use Sync to bring them into github-mgmt. In `github/filecoin-project.yml`, the `admin` role represents an organization owner. Set organization roles outside the managed membership roles in the GitHub UI. [GitHub organization roles](https://docs.github.com/en/organizations/managing-peoples-access-to-your-organization-with-roles/roles-in-an-organization)

### Remove a member from filecoin-project

1. Open a PR to remove the person's team memberships and direct grants on repositories. Keep their entry in the `members` section and add a comment explaining that an org owner will remove them in GitHub.
2. After the PR merges, verify that Apply succeeded and that GitHub shows the team memberships and direct grants were removed.
3. A filecoin-project org owner selects the member on the [People](https://github.com/orgs/filecoin-project/people) page, chooses **Remove from organization**, and confirms the removal. Capture a screenshot confirming the removal. [GitHub member removal](https://docs.github.com/en/organizations/managing-membership-in-your-organization/removing-a-member-from-your-organization)
4. A maintainer runs [Sync](#sync-from-github) from `master`. Check that Sync and Push succeed and that the member no longer appears in `github/filecoin-project.yml`.
5. The organization owner posts the screenshot and the Sync run link in the original PR. [Example removal](https://github.com/filecoin-project/github-mgmt/pull/66)

## Sync from GitHub

Sync is scheduled for Sundays at 00:00 UTC. For a manual run, open [Sync in Actions](https://github.com/filecoin-project/github-mgmt/actions/workflows/sync.yml) and select **Run workflow** on `master`. Leave `workspaces` blank or enter `filecoin-project`. Keep `lock=true` and `refresh=false`. This setting skips the optional pre-import refresh. Sync still refreshes state after importing.

Wait for existing state writes to finish and hold merges while Sync runs. Its Push job favors the sync branch when resolving merge conflicts and uses `git push --force` when publishing the result. Verify **Sync (filecoin-project)** and **Push** succeeded and review what reached `master`. The [`.sync` file](../.sync) records the run ID. A routine Sync with existing state took about 20 minutes in the recent verification run. [Example Sync](https://github.com/filecoin-project/github-mgmt/actions/runs/46802676157)

## Recover organization state

If the S3 state is missing or corrupt, pause merges and new state writes, and let active writers finish. Copy the last known-good version of `terraform.tfstate` to the same S3 key to make it current. Check the restored state against GitHub and [reconcile any differences](#recover-from-a-failed-apply) before resuming normal writes. [S3 version recovery](https://docs.aws.amazon.com/AmazonS3/latest/userguide/RestoringPreviousVersions.html)

For a failed run that left a lock, see [Recover from a stuck state lock](#recover-from-a-stuck-state-lock).

### Rebuild an empty backend

Use a full Sync when initializing a new backend or when no usable state version remains. Pause merges, disable Apply, and let active state writers finish. If switching backends, merge the backend change first. Run Sync from `master` against the intended backend and wait for both Sync and Push to succeed. Re-enable Apply and validate the backend with a small PR and its resulting Apply.

The first empty-state rebuild took about **6 hours 12 minutes** from the first Sync starting until Push succeeded. The first run's four-hour AWS OIDC session expired during an S3 write. After clearing the stale lock, the next run resumed from the state already saved in S3 and took about 2 hours 7 minutes through Push. If a rebuild is interrupted, check the latest state version, follow [lock recovery](#recover-from-a-stuck-state-lock) if needed, and retry with locking enabled. [First attempt](https://github.com/filecoin-project/github-mgmt/actions/runs/45832572345) · [Successful continuation](https://github.com/filecoin-project/github-mgmt/actions/runs/45871332934)

A first plan after a rebuild can show default merge and sign-off values on archived repositories. The first filecoin-project plan showed this on 236 archived repositories. Check that the repositories remain archived and that the plan contains the expected fields. The currently pinned GitHub provider skips updates to repositories that stay archived. Review any other changes before merging. [First Plan](https://github.com/filecoin-project/github-mgmt/actions/runs/45888028700/job/140143958543) · [Provider update logic](https://github.com/integrations/terraform-provider-github/blob/v6.6.0/github/resource_github_repository.go#L740-L746)

## Recover from a failed Apply

Pause other merges and inspect the failed run for the merge commit.

- **Credential failure.** Check the AWS role ARN, OIDC trust, and job environment. For a GitHub sign-in failure, check the App ID, installation ID, and PEM secret in the job's environment.
- **Reviewed plan missing.** Check **Find sha for plan** and **Download reviewed terraform plan**. Retry the failed run after fixing the cause and confirming the reviewed plan is still current. A fresh manual dispatch looks for a Plan artifact for the selected commit.
- **Plan mismatch, partial Apply, or drift.** Plan and Apply generate plans with `-refresh=false`, so they compare the YAML with saved state. Check affected settings in GitHub as well. If GitHub has the intended settings, run Sync and review the result. If the intended settings are in YAML, save that version first. Run Sync to reconcile state and YAML with GitHub, then restore the intended settings through a follow-up PR with a fresh plan.
- Resume merges after Apply succeeds, the result is verified in GitHub, and Update finishes.

## Recover from a stuck state lock

An interrupted run or an expired AWS session can leave a lock behind. Get the lock ID and path from the error. Check for active or queued Apply, Sync, and Clean runs, and confirm with the other maintainers that the previous lock holder has stopped and no other writer will start during recovery.

From a fresh checkout of `master`, use an MFA-backed AWS session that can read the backend and delete its lock. Check the AWS account with `aws sts get-caller-identity --query Account --output text` and continue for `941641221830`.

```sh
terraform -chdir=terraform init -input=false
terraform -chdir=terraform workspace select filecoin-project
terraform -chdir=terraform workspace show
```

Verify the workspace and match the lock path from the error to the S3 lock object above. Run `terraform -chdir=terraform force-unlock LOCK_ID` with the lock ID from the failure. Keep locking enabled for the retry. If Sync was interrupted while importing, rerun it against the same backend and workspace to reuse the saved progress. Check the Terraform state version and the next Actions run to verify recovery. [Terraform lock recovery](https://developer.hashicorp.com/terraform/language/state/locking#force-unlock)

## Rotate GitHub App credentials

1. An App manager opens the App's settings and generates a new private key. Update `RO_GITHUB_APP_PEM_FILE` in both `read` and `push`, or `RW_GITHUB_APP_PEM_FILE` in both `write` and `push`, depending on the App being rotated.
2. Verify the new credentials on the affected workflows. Check Plan and Fix for `read`, an Apply or Sync for `write`, and a token-generating job for `push`. Verify the read-only key in `push` on an approved Clean Up run. That workflow can update the cleanup branch.
3. In the App's **Private keys** settings, match the old entry by fingerprint and delete it after verifying the replacement. Confirm that the old fingerprint is absent. [GitHub App key management](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps#deleting-private-keys)

## Upgrade from upstream

1. Select a commit of [ipdxco/github-as-code](https://github.com/ipdxco/github-as-code) and record its SHA in the PR description.
2. Apply selected upstream changes. Preserve filecoin-project's OIDC workflows, Terraform backend and bootstrap, and local documentation. Keep upgrades on the manual PR path.
3. Open a PR and review the workflow and Terraform diffs directly. [Plan](../.github/workflows/plan.yml) only takes the PR's `github/` directory as input. Review the Plan and verify Apply after merge.
