# Release workflow

> This text is LLM generated.

`.github/workflows/release.yml` is a reusable workflow for releasing through a pull request.
The release PR's description becomes the release notes.

- **Prepare** runs when the caller is triggered by `workflow_dispatch` or `schedule`.
  It does nothing if there are no commits since the last tag matching `tag-prefix`.
  Otherwise it runs the bump hook on the reserved `release-branch` and force-pushes it.
  Then it opens a draft PR labelled `label`, or refreshes the existing one.
  The PR description starts out as GitHub-generated notes since the previous tag.
  Prepare keeps refreshing that description until a maintainer edits it, and leaves an edited description alone.
- **Publish** runs on a push to the default branch, and only acts on a push that merged the release PR.
  It tags the landed commit and creates a draft release with the PR description as its notes.
  Then it runs the package and publish hooks, attaches the assets and publishes the release.
  If a step fails, rerun the job: it reuses the tag and the draft release.
  If the tag already exists on another commit, publish fails rather than moving the tag.
- Both modes fail unless the repository has [immutable releases] enabled.
  Checking that setting needs Administration read, which `GITHUB_TOKEN` can't get.
  Install a GitHub App with that permission on the repository.
  Pass its client ID as `immutability-app-client-id` and its private key as the `immutability-app-private-key` secret.
  The workflow mints an installation token for the current repository with only Administration read, and uses it only for this check.
  Everything else uses `GITHUB_TOKEN`.

The release PR is opened by `GITHUB_TOKEN`, so a maintainer must approve its CI runs.
The publish job requests `id-token: write` so that the publish hook can use trusted publishing, which means the caller must grant that permission too.

[immutable releases]: https://docs.github.com/en/code-security/supply-chain-security/understanding-your-software-supply-chain/immutable-releases

## Hooks

Hooks are bash commands (`bash -euo pipefail -c`) that run from the root of the caller's checkout.
`GITHUB_TOKEN` and the immutability token aren't set in their environment.
However, hooks run in the same job with the same permissions, so treat them as trusted code.
The tag is created with `GITHUB_TOKEN`, so pushing it doesn't trigger workflows that run on `push: tags`.

| Input | When | Contract |
|---|---|---|
| `version-command` (required) | prepare, publish | Print the version at the checked-out commit to stdout, for example `1.2.3`. The tag is `tag-prefix` followed by this version. |
| `bump-command` (required to prepare) | prepare | Write the next version to the working tree, lockfiles included. `$RELEASE_PREVIOUS_TAG` is the last matching tag, or empty if there is none. Prepare commits every change the hook makes, untracked files included. |
| `package-command` | publish | Write the release assets to `$RELEASE_ASSETS_DIR`. Publish attaches each file in that directory, replacing any assets an earlier attempt attached. |
| `publish-command` | publish | Publish the release elsewhere, for example `cargo publish`. A retry runs it again, so it must succeed when the version is already published. |

Publish hooks also get `$RELEASE_TAG` and `$RELEASE_VERSION`.

## Example caller

```yaml
name: Release
on:
  workflow_dispatch:
  push:
    branches: [main]
permissions:
  contents: write
  pull-requests: write
  id-token: write
jobs:
  release:
    uses: bootc-dev/actions/.github/workflows/release.yml@main
    with:
      version-command: cargo metadata --no-deps --format-version 1 | jq -r '.packages[0].version'
      bump-command: cargo set-version --bump minor
      package-command: git archive --prefix "foo-$RELEASE_VERSION/" -o "$RELEASE_ASSETS_DIR/foo-$RELEASE_VERSION.tar.gz" HEAD
      immutability-app-client-id: ${{ vars.RELEASE_APP_CLIENT_ID }}
    secrets:
      immutability-app-private-key: ${{ secrets.RELEASE_APP_PRIVATE_KEY }}
```

Run the tests with `node --test release/release.test.mjs`.
