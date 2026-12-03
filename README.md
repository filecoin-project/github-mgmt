# Filecoin Project GitHub Management

This repository manages the filecoin-project GitHub organization settings through pull requests. The FilOz team maintains it from the [ipdxco/github-as-code template](https://github.com/ipdxco/github-as-code), using a similar setup in [FilOzone/github-mgmt](https://github.com/FilOzone/github-mgmt).

## Request an access change

1. Edit the relevant membership, team, or repository collaborator in [`github/filecoin-project.yml`](github/filecoin-project.yml).
2. Open a PR to `master` and explain what access is needed and why. Ask a [github-mgmt steward](https://github.com/orgs/filecoin-project/teams/github-mgmt-stewards) or another eligible reviewer to review it. Check any formatting commits and review the Terraform plan on the PR.
3. After approval and merge, [Apply](.github/workflows/apply.yml) applies the reviewed plan. Verify the result in GitHub after the Apply run succeeds.

To request that someone be removed from filecoin-project, open a PR to revoke their team memberships and direct repository access. Keep their entry in `members` and add a comment explaining that an organization owner will remove them in GitHub. See the [member removal procedure](docs/INFRA_ADMIN.md#remove-a-member-from-filecoin-project) for the steps after merge.

See [HOWTOS](docs/HOWTOS.md) for configuration examples and the [infrastructure admin guide](docs/INFRA_ADMIN.md) for operating the workflows and Terraform backend.

## Importance of access control

Write access to this repository can affect administrative settings across the organization. Grant it with the same care as other organization administration access.

## Why is it called github-mgmt?

[ipdxco/github-as-code](https://github.com/ipdxco/github-as-code) grew out of this repository. `github-mgmt` was the original name and is still used in the Filecoin community.
