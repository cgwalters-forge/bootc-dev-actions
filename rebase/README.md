# Rebase Action

> This text is LLM generated.

This action rebases a pull request onto its base branch when someone with write,
maintain or admin permission on the repository comments `/rebase` on it, either
as the whole comment or as its first line. Comments from anyone else get a reply
saying they lack permission. The action never runs pull request content: there are
no build or test steps, git hooks and filter drivers (LFS included) are turned off,
and it ignores the runner's git config.

The action reacts with 👀 when it starts, then with 👍 or 😕, and posts a short reply:

- **Rebased:** the branch is pushed with `--force-with-lease` on the head seen at the start,
  so a push made in the meantime is never overwritten. Authors and trailers such as
  `Signed-off-by` are kept; only the committer changes.
- **Already up to date:** nothing is pushed.
- **Conflict:** the rebase is aborted and the reply lists the conflicting files.
  Such a rebase needs a human or an agent.
- **Head in a fork:** the action pushes only when the pull request allows edits by
  maintainers, and only when the token can write to the fork.
- **Default or protected head branch:** refused, since the token may bypass branch protection.

Merge commits in the pull request are dropped, as with a plain `git rebase`.

## Requirements

- `git` and `node` on the runner. `ubuntu-latest` has both.

## Token

The `token` input defaults to `GITHUB_TOKEN`. That works, but GitHub does not run CI
on pushes made with it, so the rebased head would have no checks. Use a GitHub App
token with contents and pull requests write permission instead, as below.

## Example caller

```yaml
name: Rebase
on:
  issue_comment:
    types: [created]

permissions: {}

jobs:
  rebase:
    if: github.event.issue.pull_request && startsWith(github.event.comment.body, '/rebase')
    runs-on: ubuntu-latest
    concurrency:
      group: rebase-${{ github.event.issue.number }}
    steps:
      - uses: actions/create-github-app-token@f418cff399f7aef4c2f0ad47e25ca7a6abbdd6fc # v3.4.0
        id: app-token
        with:
          client-id: ${{ vars.APP_CLIENT_ID }}
          private-key: ${{ secrets.APP_PRIVATE_KEY }}
      - uses: bootc-dev/actions/rebase@<commit-sha> # pin to a commit
        with:
          token: ${{ steps.app-token.outputs.token }}
```

The job does not check out the repository; the action fetches what it needs itself.
