## How to...

### ...stage an inactive-member cleanup?

Converting a member to an outside collaborator keeps all of their repository access, including access their teams gave them, as direct grants ([GitHub docs](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-outside-collaborators/converting-an-organization-member-to-an-outside-collaborator)). So first remove their teams and grants while they're still a member; by the time conversion runs, they should have no repository access left, and conversion only ends their membership.

Handle archived repositories first, on their own. Their grants aren't in the YAML, so neither the cleanup PR nor conversion removes them: a converted member keeps that access, and on a private repository it still uses a seat. Remove grants on archived repositories with [Sweep Archived Repository Access](INFRA_ADMIN.md#remove-access-to-archived-repositories) before step 2. The report's archived section then shows anything left over, and should be empty.

1. Agree on the cleanup policy, exceptions and notice period before taking live action. Remove grants on archived repositories, as above.
2. Run [**Update Members**](https://github.com/filecoin-project/github-mgmt/actions/workflows/update-members.yml) with an explicit `cutoff-date` (for example, three calendar months before the run), `draft-run=true`, `public-repo-access=remove` and `organization-membership=keep`. `organization-membership=keep` leaves membership in the YAML, because removing it through Terraform needs the guarded deletion environments, which aren't set up ([Guarded destruction and member conversion](INFRA_ADMIN.md#guarded-destruction-and-member-conversion)); conversion ends membership later in its own workflow. `public-repo-access=remove` drops their public repository access instead of turning it into direct grants, so they have no repository access left. Start with a small `limit`, such as `5`; it takes users with no activity first, in login order. Defaults are `retain` and `keep`.
3. Review the run's step summary and its `member-review-*` artifact. With a cutoff, a candidate is someone the scan saw no activity from since then; with `only` and no cutoff, candidates are picked by hand and the summary shows any recent activity. The scan can miss activity, so maintainers review each candidate, and the community gets notice, before any change is applied. The summary lists the candidates, what to check before approving one, scan failures by source, activity with no linked GitHub account, and access on archived repositories that the PR won't remove. Pending invitations aren't candidates: invitees haven't joined, so they're listed separately for you to cancel if stale. `MEMBER_ACTIVITY.json` is public, so it holds per-user data for candidates only and no activity details: the date of each candidate's last activity seen, the scan failures and counts, archived access, and their roles, teams (with team role) and grants before the change; `MEMBER_CANDIDATES.txt` has the copyable list. The scan covers push/merge actors, commit authors on each repository's default branch, issues/PRs opened, submitted reviews (including approvals without inline comments), issue/inline/commit comments, Discussions and replies, published releases, and tag creation in the last 30 days. The read-only GitHub App (`RO_GITHUB_APP_*`) needs read access to Contents, Issues, Pull requests, Discussions and Members on all relevant repositories.
4. Check each candidate as the summary's "Before approving a candidate" section says, then approve them in `reviewed-users`. It is always required: the workflow writes no config changes until every selected candidate is in it. Rerun with `only` and `reviewed-users` set to the approved usernames, initially keeping `draft-run=true` to inspect the diff; then use `draft-run=false` to create the draft PR. Users with activity since the cutoff remain excluded even if listed. `only` without a cutoff is explicit manual selection; the scan then covers the preceding 90 days.
5. Review the proposed removals, exceptions and notice with maintainers. With `subjects=members` (the default), existing outside collaborators are not selected, including through `only`; see [the next section](#clean-up-inactive-outside-collaborators) for them.
6. Apply the grant/team changes while keeping organization membership. If the report still lists access on archived repositories, remove it now, as above. Verify live retained grants before converting anyone. With `organization-membership=remove`, the run is blocked while any candidate has archived access or the archived inventory is incomplete; approving candidates in `reviewed-users` doesn't override this.
7. Once all intended access changes are applied and verified, manually run the [conversion workflow](https://github.com/filecoin-project/github-mgmt/actions/workflows/convert-member-to-outside-collaborator.yml) with only the approved usernames, then run Sync and verify the result. Do not copy candidate lists into conversion without that review. Keep enough owners, approvers and environment reviewers to operate and recover the system. The workflow never converts users or runs Sync automatically. If a batch fails partway through, rerun it with the same approved usernames: users who are no longer members are skipped, including those with no remaining repository grants. The summary distinguishes outside collaborators from non-members with no outside collaborator access; a skip does not prove a previous conversion succeeded.
8. Collect the users removed in the cleanup and add them to the alumni list in a separate PR to the [filecoin-project/alumni](https://github.com/filecoin-project/alumni) README.

For conversion alone, configure the protected `write-allow-destroy` environment, environment-scoped `ALLOW_DESTROY=true`, `RW_GITHUB_APP_ID`, and `RW_GITHUB_APP_PEM_FILE`, with Members write permission on the App installation. It does not need AWS credentials, AWS trust changes, or `read-allow-destroy`. Normal Plan/Apply and Sync use their existing environments when membership is kept in the proposal.

This is not a seat/billing audit: remaining members, private non-fork access, invitations and billing effects must be checked separately. Activity scans can be expensive across large organizations; `limit` caps candidates, not repository/API coverage. Evidence is filtered to the audit window, and candidates with no observed activity sort by login rather than a claimed historical inactivity duration. Evidence is limited to repositories in the config that the App can see; repositories outside the config, such as security advisory forks, aren't scanned, so their names never reach the public artifact. The artifact is kept for 90 days. Attach `MEMBER_ACTIVITY.json` from the run that generated a cleanup PR to that PR: it records the candidates' roles, teams, grants and archived access before the change, which the YAML diff alone doesn't, and is what a mistaken removal is restored from.

### ...clean up inactive outside collaborators?

An outside collaborator here is anyone with a direct grant on a non-archived repository in the config who isn't a member. An inactive one loses those grants; there is no conversion step.

1. Run [**Update Members**](https://github.com/filecoin-project/github-mgmt/actions/workflows/update-members.yml) with `subjects=outside-collaborators`, an explicit `cutoff-date` and `draft-run=true`. Selected users lose every direct grant on non-archived repositories, public and private. `public-repo-access` is not used, and `organization-membership` must stay `keep`.
2. Review the artifact and approve candidates in `reviewed-users` as in steps 3 and 4 [above](#stage-an-inactive-member-cleanup), then rerun with `draft-run=false` to create the draft PR.
3. For an exception, restore the grants being kept in the PR and record the reason and owner in the PR description. Later runs select that person again, so list them in `ignore`.
4. Merge the PR and check that [Apply](../.github/workflows/apply.yml) removed the grants. Grants on archived repositories aren't in the YAML; remove them with [Sweep Archived Repository Access](INFRA_ADMIN.md#remove-access-to-archived-repositories).
5. Collect the users removed and add them to the alumni list in a separate PR to the [filecoin-project/alumni](https://github.com/filecoin-project/alumni) README.

### ...convert a member to an outside collaborator while retaining repository access?

These steps are for a PR that removes membership in the YAML (Update Members with `organization-membership=remove`, or a hand-written PR), which Plan and Apply block until conversion. In the [staged cleanup](#stage-an-inactive-member-cleanup), grants are applied before conversion: run the conversion workflow as in its step 7; steps 2 to 4 below describe what it does.

The current Terraform provider deletes memberships without preserving repository access. Keeping a collaborator entry in YAML alone is not sufficient. Both Plan and Apply first reject membership removals that retain team membership or direct private repository access in the desired configuration. Once those checks pass, retained direct public repository grants produce a Plan warning; Apply blocks that change until manual conversion and Sync have completed. Resolve the team-membership and private-access errors first; this workaround only covers retained direct public grants.

1. Keep the proposed PR open and save its diff. Review which access should remain. Avoid concurrent Apply or Sync runs during conversion.
2. Run **Convert Member to Outside Collaborator (temporary)** from Actions with `organization` and paste the copyable list from the Plan warning into `usernames`. Comma- or whitespace-separated usernames are accepted and duplicates are removed. This runs in `write-allow-destroy`, which must have `ALLOW_DESTROY=true`, and uses the RW GitHub App installed in that organization with Members write permission.
3. The workflow checks every listed user before calling GitHub's conversion API for each active member. Users who are already outside collaborators are skipped and listed in the summary; a pending invitation, or a user who is neither, stops the run before anyone is converted. GitHub removes team membership and preserves repository access where its policies permit. The workflow does not selectively revoke grants, change YAML or Terraform state, run Sync, or create a PR. If a conversion fails partway through, the summary lists successful conversions and the failed user; later users are not attempted. Rerunning with the same list skips users already converted. Run Sync for successful conversions.
4. Run **Sync**, setting `workspaces` to the organization. Check that membership is gone and the intended repository grants remain in the synchronized state/config.
5. Update/rebase the original PR on the synced default branch. Keep or restore the desired repository-access removals, get a fresh Plan, review it, and merge. Conversion may preserve more access than the PR intends; that PR can still remove the extra grants. In the staged cleanup the grants were applied before conversion: skip this step and verify the Sync result.

If the PR was already merged and Apply failed, **save that merged PR diff and any other unapplied changes before running Sync**. Sync rewrites YAML from live GitHub and can discard intended changes that never reached GitHub. After conversion and Sync, restore those changes in a new PR and obtain a fresh Plan. Do not rerun the old Apply using its pre-conversion plan.

This workaround can be removed after [provider PR #3608](https://github.com/integrations/terraform-provider-github/pull/3608) is released and adopted here. Migration must persist `downgrade_on_destroy = true` and `downgrade_to = "outside_collaborator"` in membership state before destroying the resources; upgrading the provider alone is insufficient. Verify access preservation with an integration test before removing the guard and temporary workflow.

### ...create a new resource?

*NOTE*: You do not have to specify all the attributes when creating a new resource. If you don't, defaults as defined by the [GitHub Provider](https://registry.terraform.io/providers/integrations/github/latest/docs) will be used. The next `Sync` will fill out the remaining attributes in the YAML configuration file.

*NOTE*: When creating a new resource, you can specify all the attributes that the resource supports even if changes to them are ignored. If you do specify attributes to which changes are ignored, their values are going to be applied during creation but a future `Sync` will remove them from YAML configuration file.

- Add a new entry to the YAML configuration file - see [EXAMPLE.yml](EXAMPLE.yml) for inspiration
- Follow [How to apply GitHub Management changes to GitHub?](#apply-github-management-changes-to-github) to create your newly added resource

*Example*

I want to invite `galargh` as an admin to `ipdxco` organization through GitHub Management.

I ensure the YAML configuration file has the following entry:
```yaml
members:
  admin:
    - galargh
```

I push my changes to a new branch and create a PR. An admin reviews the PR and merges it if everything looks OK.

### ...modify an existing resource?

- Change the value of an attribute in the YAML configuration file - see [EXAMPLE.yml](EXAMPLE.yml) for inspiration
- Follow [How to apply GitHub Management changes to GitHub?](#apply-github-management-changes-to-github) to create your newly added resource

*Example*

I want to demote `galargh` from being an `admin` of `ipdxco` organization to a regular `member` through GitHub Management.

I change the entry for `galargh` in the YAML configuration file from:
```yaml
members:
  admin:
    - galargh
```
to:
```yaml
members:
  member:
    - galargh
```

I push my changes to a new branch and create a PR. An admin reviews the PR and merges it if everything looks OK.

### ...start managing new resource type with GitHub Management?

- Add one of the [supported resources](ABOUT.md#supported-resources) names to the `resource_types` array in [terraform/locals_override.tf](../terraform/locals_override.tf)
- Follow [How to apply GitHub Management changes to GitHub?](#apply-github-management-changes-to-github) - *the plan should not contain any changes*
- Follow [How to synchronize GitHub Management with GitHub?](#synchronize-github-management-with-github) to import all the resources you want to manage for the organization

*Example*

I want to be able to configure who the member of the `ipdxco` organization is through GitHub Management.

I add `github_membership` to `resource_types` array in [terraform/locals_override.tf](../terraform/locals_override.tf). I push my changes to a new branch and create a PR. An admin reviews the PR and merges the PR if everything looks OK. Then, they synchronize GitHub Management with GitHub configuration.

### ...stop managing a resource attribute through GitHub Management?

- If it doesn't exist yet, create an entry for the resource in [terraform/resources_override.tf](../terraform/resources_override.tf) and copy the `lifecycle.ignore_changes` block from the corresponding resource in [terraform/resources.tf](../terraform/resources.tf)
- Add the attribute name to the `lifecycle.ignore_changes` block of the resource
- Follow [How to apply GitHub Management changes to GitHub?](#apply-github-management-changes-to-github) - *the plan should not contain any changes*
- Follow [How to synchronize GitHub Management with GitHub?](#synchronize-github-management-with-github) to remove all the resource attributes you do not want to manage for the organization anymore

*Example*

I do not want to configure the roles of `ipdxco` organization members through GitHub Management anymore.

I ensure that `terraform/resources_override.tf` contains the following entry:
```tf
resource "github_membership" "this" {
  lifecycle {
    # @resources.membership.ignore_changes
    ignore_changes = [
      role
    ]
  }
}
```

I push my changes to a new branch and create a PR. An admin reviews the PR and merges the PR if everything looks OK. Then, they synchronize GitHub Management with GitHub configuration.

### ...apply GitHub Management changes to GitHub?

- [Create a pull request](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/proposing-changes-to-your-work-with-pull-requests/creating-a-pull-request) from the branch to the default branch
- Merge the pull request once the `Comment` check passes and you verify the plan posted as a comment
- Confirm that the `Apply` GitHub Action workflow run applied the plan by inspecting the output

### ...synchronize GitHub Management with GitHub?

`Sync` imports the current GitHub configuration into the filecoin-project Terraform state in S3 and force-pushes the updated YAML to `master`. Follow [Sync from GitHub](INFRA_ADMIN.md#sync-from-github) in the admin guide to run it.

### ...upgrade GitHub Management?

Use the [reviewed PR process for upstream upgrades](INFRA_ADMIN.md#upgrade-from-upstream).

### ...remove resources from GitHub Management state?

- Run `Clean` GitHub Action workflow with a chosen regex
- Follow [How to synchronize GitHub Management with GitHub?](#synchronize-github-management-with-github)

### ...add a new config fix rule?

- Create or modify `scripts/src/actions/fix-yaml-config.ts` file

*Example*

I want to ensure that all the public repositories in my organization have their default branches protected.

To do that, I ensure the following content is present in `scripts/src/actions/fix-yaml-config.ts`:
```ts
import 'reflect-metadata'
import { runProtectDefaultBranches } from './shared/protect-default-branches'

runProtectDefaultBranches()
```
