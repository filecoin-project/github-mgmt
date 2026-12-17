# Filecoin Project github-mgmt infrastructure admin guide

This guide is for FilOz maintainers operating github-mgmt. See the [README](../README.md) to request access, [ABOUT](ABOUT.md) for the resource model, and [SETUP](SETUP.md) for installation details. For FilOzone procedures, see the [FilOzone admin guide](https://github.com/FilOzone/github-mgmt/blob/master/docs/INFRA_ADMIN.md).

## Terraform state

[Plan] previews proposed changes. [Apply] runs after a merge to `master`, regenerates the plan, and applies it when it matches the reviewed plan. [Sync] reads filecoin-project's GitHub settings into the Terraform state and updates the YAML.

| Backend | Value |
| --- | --- |
| FilOz AWS account and region | `941641221830`, `us-east-1` |
| Versioned bucket and Terraform workspace | `filoz-github-mgmt-filecoin-project`, `filecoin-project` |
| Organization state object | `org/filecoin-project/terraform.tfstate` |
| Organization state lock object | `org/filecoin-project/terraform.tfstate.tflock` |
| Bootstrap state object | `bootstrap/terraform.tfstate` |
| AWS OIDC roles | `filoz-github-mgmt-filecoin-project-ro` and `filoz-github-mgmt-filecoin-project-rw` |

The [Terraform state backend](../terraform/terraform_override.tf) stores the state used by the workflows. The [Terraform bootstrap](../terraform/bootstrap/aws.tf) manages the bucket and IAM roles using its own state and lock in the same bucket. The workflow roles' policies only cover the filecoin-project and default-workspace state objects and their lock files, not `bootstrap/terraform.tfstate`, so the workflows can't read or change the bootstrap state.

To change the bucket or roles, use your MFA-backed AWS session to run `terraform -chdir=terraform/bootstrap init` and `terraform -chdir=terraform/bootstrap plan`. If the plan proposes creating the existing bucket or IAM roles, check the bootstrap backend and state before applying. Keep both state files private. [Terraform state security](https://developer.hashicorp.com/terraform/language/manage-sensitive-data#state-security-best-practices)

## GitHub Actions environments

The [read-only App](https://github.com/organizations/filecoin-project/settings/apps/filecoin-project-mgmt-read-only) and [read-write App](https://github.com/organizations/filecoin-project/settings/apps/filecoin-project-mgmt-read-write) authenticate calls to GitHub. Their IDs, installation IDs, and PEM files are stored as [environment secrets](https://github.com/filecoin-project/github-mgmt/settings/environments). Jobs that use S3 request temporary AWS credentials through [OIDC](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws).

| Environment | Allowed branches | GitHub App secrets | AWS access | Jobs |
| --- | --- | --- | --- | --- |
| [`read`][read] | Any | `RO_GITHUB_APP_*` | Read-only role for classification, Plan, Comment, Fix, and Access Report | [Plan] (`classify`, non-destructive `plan`, `comment`), [Fix] (`fix`), [Apply] (`prepare`, `classify`), [Access Report](../.github/workflows/access-report.yml), [Update Members](../.github/workflows/update-members.yml) draft runs |
| [`write`][write] | `master` | `RW_GITHUB_APP_*` | Read-write role for Apply, Sync, and Clean | [Apply] (`apply`), [Sync] (`sync`), [Clean], [Labels] |
| [`push`][push] | `master` | `RW_GITHUB_APP_*`, and `RO_GITHUB_APP_*` for [Clean Up] | None | [Sync] (`push`), [Fix] (`push`), [Update], [Clean Up], [Update Members](../.github/workflows/update-members.yml) runs that create a PR |
| [`write-allow-destroy`][write-allow-destroy] | `master` | `RW_GITHUB_APP_*` | None | [Convert Member to Outside Collaborator (temporary)](../.github/workflows/convert-member-to-outside-collaborator.yml), [Sweep Archived Repository Access] removal runs |

Why these environments:

- `read` runs on PRs, before the change is reviewed, so it allows any branch and gets only the read-only App and the read-only state role. An unmerged PR can't change filecoin-project's GitHub settings or the Terraform state. On PR events, [Plan] and [Fix] run the base branch workflow and use the PR's `github/` directory as input.
- `write` changes filecoin-project's GitHub settings and the Terraform state. Only workflows running from `master` can use it, and the normal reviewed-PR flow controls what reaches `master`, so in practice only reviewed and merged code gets the read-write App and the state writer role. The read-write AWS role trusts only this environment.
- `push` commits generated changes back to this repository (formatted YAML, Sync results, updated PR branches). It needs the read-write App to push, but not the Terraform state, so it has no AWS role. [Fix]'s `push` job runs on PR events and pushes formatted YAML to the PR branch, which is another reason to keep state access out of `push`.
- `write-allow-destroy` changes GitHub directly, outside Terraform: it converts members and removes grants on archived repositories. It needs a reviewer's approval and `ALLOW_DESTROY=true`, and has no AWS role.

The App secrets exist only in these environments, so a job without `environment:` gets no App credentials.

## Apply access changes

- Review the full plan from [Plan] before merging. For a long plan, open **Plan → Comment → Show terraform plans**. After merge, check that the **Terraform Apply** step of [Apply] succeeded and verify the result in GitHub.
- Wait for [Apply] and [Update] to finish before merging the next PR. [Update] attempts to refresh eligible PR branches. Refresh any skipped or conflicting branch and review its new plan. [Apply] stops if the merged commit's plan differs from the reviewed plan.
- By default, `prevent_destroy` blocks organization member and repository deletion ([Terraform resources](../terraform/resources.tf)). [Plan] and [Apply] route these changes to separate allow-destroy environments, which require explicit administrator enablement; see [Guarded destruction and member conversion](#guarded-destruction-and-member-conversion). Until that policy change is approved, keep using [Remove a member from filecoin-project](#remove-a-member-from-filecoin-project). For a repository, prefer archiving; if it must be deleted, an org owner deletes it in GitHub and a maintainer runs [Sync]. Normal PRs can remove team memberships and direct collaborator grants.
- GitHub refuses to add collaborators or teams to an archived repository, but removing them works without unarchiving. Removing grants this way doesn't change the YAML, which doesn't list archived repositories' grants. The YAML for an archived repository is reduced to `archived: true`, and Terraform uses the existing state for its grants. To add or change a grant, unarchive the repository in one PR and check that [Apply] succeeded and the grants are back in the YAML, then change the grant in a separate PR. Re-archive after the access change has applied if the repository should stay archived. [GitHub archive behavior](https://docs.github.com/en/repositories/archiving-a-github-repository/archiving-repositories) · [Terraform locals](../terraform/locals.tf) · [Fix logic](../scripts/src/actions/shared/toggle-archived-repos.ts)
- Some settings can't be changed through github-mgmt. [Terraform overrides](../terraform/resources_override.tf) tell Terraform to ignore changes to them on existing teams, repositories and branch protections, so editing them in the YAML has no effect, and [Sync] leaves them out of the YAML. Change them in GitHub instead. Examples: a team's description, parent team and privacy; a repository's description, topics, homepage, default branch, the four allow-merge toggles, and issues, projects, wiki and Pages settings. The override file is the full list.

Create repositories in GitHub, then use Sync to bring them into github-mgmt. In `github/filecoin-project.yml`, the `admin` role represents an organization owner. Set organization roles outside the managed membership roles in the GitHub UI. [GitHub organization roles](https://docs.github.com/en/organizations/managing-peoples-access-to-your-organization-with-roles/roles-in-an-organization)

### Remove a member from filecoin-project

An org owner could simply remove the person in GitHub and run [Sync]. We use a PR first anyway: it records who asked for the removal and why, gives a place to discuss it, and removes the person's team memberships and direct repository grants through the normal reviewed flow.

1. Open a PR that removes the person's team memberships and direct grants on repositories, and explains who requested the removal and why. Keep their entry in the `members` section and add a comment saying an org owner will remove them in GitHub.
2. After the PR merges, verify that [Apply] succeeded and that GitHub shows the team memberships and direct grants were removed.
3. A filecoin-project org owner selects the member on the [People](https://github.com/orgs/filecoin-project/people) page, chooses **Remove from organization**, and confirms the removal. Capture a screenshot confirming the removal. [GitHub member removal](https://docs.github.com/en/organizations/managing-membership-in-your-organization/removing-a-member-from-your-organization)
4. A maintainer runs [Sync](#sync-from-github) from `master`. Check that the **Sync (filecoin-project)** and **Push** jobs succeed and that the member no longer appears in `github/filecoin-project.yml`.
5. The organization owner posts the screenshot and the Sync run link in the original PR. [Example removal](https://github.com/filecoin-project/github-mgmt/pull/66)

### Remove access to archived repositories

Archived repositories are reduced to `archived: true` in the config, so their collaborator and team grants are not in YAML and a PR cannot remove them. GitHub allows removing access on an archived repository without unarchiving it; only adding access is refused. [Sweep Archived Repository Access] removes every direct collaborator grant and team grant on an organization's archived repositories and reports each one on a tracking issue.

1. Open a tracking issue in this repository. The workflow checks that it is an open, unlocked issue before changing anything.
2. Run [Sweep Archived Repository Access in Actions](https://github.com/filecoin-project/github-mgmt/actions/workflows/sweep-archived-repository-access.yml) with `tracking-issue-number` and `dry-run=true` (the default). `organization` defaults to this repository's owner. The dry run uses the [read] environment and the read-only App, changes nothing, and comments on the tracking issue with every grant it would remove and the alumni candidates. Teams whose access comes from an organization role, such as security managers, hold no repository grant and are skipped.
3. Review the dry-run comment. Set `repositories` to a few archived repositories to sweep a small batch first.
4. Run it again from the default branch with `dry-run=false`. It uses the [write-allow-destroy] environment and the read-write App, so a reviewer must approve it; compare the request with the dry-run comment before approving. The run removes each grant, re-reads each repository to confirm, and comments the result for every grant on the tracking issue. That comment is the record for restoring a grant removed by mistake: unarchive the repository and add the grant back. Removing a user also [deletes their fork, unassigns them from issues and unstars the repository](https://docs.github.com/en/rest/collaborators/collaborators#remove-a-repository-collaborator); restoring the grant does not undo that. Failed or unconfirmed removals fail the run and are marked in the comment. Each grant is written to `journal.tsv` and the job log before it is removed and again with its outcome, so a cancelled run still leaves a record; the journal and `grants.tsv` are uploaded as an artifact for 90 days.
5. Run [Sync]. Terraform carries an archived repository's grants over from state, and [Plan] and [Apply] do not refresh, so removed grants stay in state without effect until Sync drops them.
6. Once every archived repository has been swept, decide on alumni access. Alumni candidates are users who, once the grants are removed, have no organization membership and no direct grant on a non-archived repository. Use the list from a dry run over every archived repository: a removal run only sees grants that are still there, so users removed by an earlier run are not listed again. To give them read access to an alumni repository, open a PR adding them under `repositories.<alumni-repository>.collaborators.pull`. Apply invites each one as an outside collaborator. Sync keeps a pending invitation in the config and drops it once the invitation expires unaccepted.
7. Close the tracking issue once the removals are verified, Sync has run, and the alumni PR is merged or declined.

Dry runs use [read] and its `RO_GITHUB_APP_*` secrets. Removals use [write-allow-destroy] with `ALLOW_DESTROY=true` and its `RW_GITHUB_APP_*` secrets (ID, installation ID and PEM); the read-write App's Administration and Members write permissions are the ones Apply uses to remove collaborators and team access. Neither uses AWS. [#259](https://github.com/filecoin-project/github-mgmt/issues/259) tracks the first sweep.

## Guarded destruction and member conversion

[Plan] and [Apply] can run organization member and repository deletions in the guarded `read-allow-destroy` and `write-allow-destroy` environments, and the [Convert Member to Outside Collaborator (temporary)](../.github/workflows/convert-member-to-outside-collaborator.yml) workflow converts members while keeping their repository access. Conversion needs only [`write-allow-destroy`](https://github.com/filecoin-project/github-mgmt/settings/environments/30655002828/edit). Guarded Terraform deletion also needs `read-allow-destroy` and the bootstrap trust change below, neither of which is set up, so the existing owner-driven removal procedure remains the default for it. Classification summaries explain why a guarded environment is requested before its approval.

Before using guarded Terraform deletion, organization administrators must approve the policy change and complete the steps below. The conversion workflow needs only `write-allow-destroy` and no AWS change; see [Stage the alumni cleanup](#stage-the-alumni-cleanup).

1. Configure `read-allow-destroy` and `write-allow-destroy` with required reviewers, no self-review, restricted deployment branches (`master`), and no administrator bypass where available. Set the environment variable `ALLOW_DESTROY=true` only after protections are in place.
2. Provide `RO_GITHUB_APP_*` in `read-allow-destroy` and `RW_GITHUB_APP_*` in `write-allow-destroy`.
3. Update and apply the bootstrap trust policy separately using an administrator AWS session: allow the exact subject `repo:filecoin-project/github-mgmt:environment:read-allow-destroy` on the existing read-only role, and `repo:filecoin-project/github-mgmt:environment:write-allow-destroy` on the existing read-write role. Keep existing subjects and state-object restrictions; do not broaden trust to arbitrary environments. Without this, guarded Terraform jobs cannot assume the roles.
4. Test with a controlled change before routine use. The normal PR Plan executes base-branch code, so it does not validate the upgraded workflow implementation before merge.

Membership removal retaining team membership or direct private repository access fails both Plan and Apply. Only after resolving those errors does retained public access produce a Plan warning and Apply block, with a copyable username list for the manual conversion workflow. Follow [conversion, Sync, and replanning](HOWTOS.md#convert-a-member-to-an-outside-collaborator-while-retaining-repository-access); Sync can overwrite merged but unapplied desired changes. The conversion workflow does not modify YAML or Terraform state itself.

The manual [Access Report](../.github/workflows/access-report.yml) workflow uses the existing `read` environment and read-only OIDC role. [Update Members](../.github/workflows/update-members.yml) uses `read` for draft runs and `push` for creating draft PRs; neither path needs AWS credentials. Full Fix access reports describe the desired post-apply configuration and are linked from the access-change comment.

### Stage the alumni cleanup

Following the policy in [#169](https://github.com/filecoin-project/github-mgmt/issues/169), first remove grants on archived repositories ([Remove access to archived repositories](#remove-access-to-archived-repositories)), then follow the [staged cleanup procedure](HOWTOS.md#stage-an-inactive-member-cleanup-with-alumni-access). Start with `draft-run=true`, `limit=5`, the agreed cutoff, `organization-membership=keep`, `public-repo-access=remove`, and `alumni-repository=alumni`. Review the candidate artifact and verify missing activity before recording approved usernames. Allow the agreed notice period, retain sufficient owners and reviewers, and apply the team and grant changes before converting. Verify live retained access, then convert the approved users and run Sync. Seat verification is a separate review.

For this staged path, only conversion needs `write-allow-destroy`. Configure its protection rules and environment variable `ALLOW_DESTROY=true`, and supply the RW App ID and PEM for an installation with Members write permission. Conversion changes GitHub immediately. **Conversion does not use AWS**, so it needs neither an AWS trust change nor `read-allow-destroy`. The separate IAM change above is only for Terraform plans/applies that destroy memberships or repositories directly.

## Sync from GitHub

[Sync] is scheduled for Sundays at 00:00 UTC. For a manual run, open [Sync in Actions](https://github.com/filecoin-project/github-mgmt/actions/workflows/sync.yml) and select **Run workflow** on `master`. Leave `workspaces` blank or enter `filecoin-project`. Keep `lock=true` and `refresh=false`. This setting skips the optional pre-import refresh; [Sync] still refreshes the Terraform state after importing.

Wait for running [Apply], [Sync] and [Clean] runs to finish, and don't merge PRs while [Sync] runs. Its **Push** job favors the sync branch when resolving merge conflicts and uses `git push --force` when publishing the result. Verify that the **Sync (filecoin-project)** and **Push** jobs succeeded and review what reached `master`. The [`.sync` file](../.sync) records the run ID. A routine Sync with existing state took about 20 minutes. [Example Sync](https://github.com/filecoin-project/github-mgmt/actions/runs/46802676157)

## Recover or rebuild the organization state

Use these steps for `org/filecoin-project/terraform.tfstate`. To recover `bootstrap/terraform.tfstate`, restore a known-good version of that object and verify it with a bootstrap plan.

1. Pause unrelated merges. Disable [Apply in Actions](https://github.com/filecoin-project/github-mgmt/actions/workflows/apply.yml) (**⋯ → Disable workflow**) and let running [Apply], [Sync] and [Clean] runs finish.
2. If a known-good version is available, copy it to the same key as the new current version. If the state is unreadable and no usable version remains, confirm versioning is enabled and delete the key without a version ID to add a delete marker. This preserves earlier versions and lets [Sync] start empty. If switching backends, merge the backend PR before running [Sync]. [Restore an S3 object version](https://docs.aws.amazon.com/AmazonS3/latest/userguide/RestoringPreviousVersions.html) · [S3 delete markers](https://docs.aws.amazon.com/AmazonS3/latest/userguide/DeleteMarker.html)
3. Run [Sync](#sync-from-github) from `master` and wait for the **Sync (filecoin-project)** and **Push** jobs to succeed.
4. Re-enable [Apply], then check the new state with a small PR and its [Apply] run.

The first empty-state rebuild took about **6 hours 12 minutes** from the first Sync starting until Push succeeded. The first run's four-hour AWS OIDC session expired during an S3 write. After clearing the stale lock, the next run resumed from the state already saved in S3 and took about 2 hours 7 minutes through Push. If a rebuild is interrupted, check the latest state version, follow [lock recovery](#recover-from-a-stuck-state-lock) if needed, and retry with locking enabled. [First attempt](https://github.com/filecoin-project/github-mgmt/actions/runs/45832572345) · [Successful continuation](https://github.com/filecoin-project/github-mgmt/actions/runs/45871332934)

The first plan after a rebuild can show default merge and sign-off values on archived repositories. The first filecoin-project plan showed this on 236 archived repositories. [First Plan](https://github.com/filecoin-project/github-mgmt/actions/runs/45888028700/job/140143958543) Check that the repositories remain archived and that the plan contains only those fields; the pinned GitHub provider skips updates to repositories that stay archived ([provider update logic](https://github.com/integrations/terraform-provider-github/blob/v6.6.0/github/resource_github_repository.go#L740-L746)). Review any other changes before merging.

For a failed run that left a lock, see [Recover from a stuck state lock](#recover-from-a-stuck-state-lock).

## Recover from a failed Apply

Don't merge other PRs until this is resolved. Inspect the failed [Apply] run for the merge commit.

- **Credential failure.** Check the AWS role ARN, OIDC trust, and job environment. For a GitHub sign-in failure, check the App ID, installation ID, and PEM secret in the job's environment.
- **Reviewed plan missing.** Check the **Find sha for plan** and **Download reviewed terraform plan** steps. Retry the failed run after fixing the cause and confirming the reviewed plan is still current. A fresh manual dispatch looks for a [Plan] artifact for the selected commit.
- **Plan mismatch, partial Apply, or drift.** [Plan] and [Apply] generate plans with `-refresh=false`, so they compare the YAML with the saved Terraform state. Check the affected settings in GitHub as well. If GitHub has the intended settings, run [Sync] and review the result. If the intended settings are in the YAML, save that version first, run [Sync] to reconcile the Terraform state and YAML with GitHub, then restore the intended settings through a follow-up PR with a fresh plan.
- Resume merging after [Apply] succeeds, the result is verified in GitHub, and [Update] finishes.

## Recover from a stuck state lock

An interrupted run or an expired AWS session can leave a lock behind. Get the lock ID and path from the error. Check for active or queued [Apply], [Sync] and [Clean] runs, and confirm with the other maintainers that the previous lock holder has stopped and no other writer will start during recovery.

From a fresh checkout of `master`, use an MFA-backed AWS session that can read the backend and delete its lock. Check the AWS account with `aws sts get-caller-identity --query Account --output text` and continue for `941641221830`.

```sh
terraform -chdir=terraform init -input=false
terraform -chdir=terraform workspace select filecoin-project
terraform -chdir=terraform workspace show
```

Verify the workspace and match the lock path from the error to the state lock object above. Run `terraform -chdir=terraform force-unlock LOCK_ID` with the lock ID from the failure. Keep locking enabled for the retry. If [Sync] was interrupted while importing, rerun it against the same backend and workspace to reuse the saved progress. Check the Terraform state version and the next Actions run to verify recovery. [Terraform lock recovery](https://developer.hashicorp.com/terraform/language/state/locking#force-unlock)

## Rotate GitHub App credentials

1. An App manager opens the App's settings and generates a new private key. Update `RO_GITHUB_APP_PEM_FILE` in both [`read`][read] and [`push`][push], or `RW_GITHUB_APP_PEM_FILE` in [`write`][write], [`push`][push] and [`write-allow-destroy`][write-allow-destroy], depending on the App being rotated.
2. Verify the new credentials on the affected workflows: [Plan] and [Fix] for `read`, an [Apply] or [Sync] for `write`, a token-generating job for `push`, and the next approved conversion or sweep removal run for `write-allow-destroy`. Verify the read-only key in `push` on an approved [Clean Up] run; that workflow can update the cleanup branch.
3. In the App's **Credentials → Key pairs** settings, match the old entry by fingerprint and delete it after verifying the replacement. Confirm that the old fingerprint is absent. [GitHub App key management](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps#deleting-private-keys)

## Upgrade from upstream

1. Select a commit of [ipdxco/github-as-code](https://github.com/ipdxco/github-as-code) and record its SHA in the PR description.
2. Apply selected upstream changes. Preserve filecoin-project's OIDC workflows, Terraform backend and bootstrap, and local documentation. Keep upgrades on the manual PR path.
3. Open a PR and review the workflow and Terraform diffs directly. [Plan] only takes the PR's `github/` directory as input. Review the plan and verify [Apply] after merge.

[Plan]: ../.github/workflows/plan.yml
[Apply]: ../.github/workflows/apply.yml
[Sync]: ../.github/workflows/sync.yml
[Fix]: ../.github/workflows/fix.yml
[Update]: ../.github/workflows/update.yml
[Clean]: ../.github/workflows/clean.yml
[Clean Up]: ../.github/workflows/cleanup.yml
[Labels]: ../.github/workflows/labels.yml
[read]: https://github.com/filecoin-project/github-mgmt/settings/environments/15158006829/edit
[write]: https://github.com/filecoin-project/github-mgmt/settings/environments/15158015127/edit
[push]: https://github.com/filecoin-project/github-mgmt/settings/environments/15157616870/edit
[Sweep Archived Repository Access]: ../.github/workflows/sweep-archived-repository-access.yml
[write-allow-destroy]: https://github.com/filecoin-project/github-mgmt/settings/environments/30655002828/edit
