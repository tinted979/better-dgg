---
name: release
description: Release a new version of better-dgg to users. Use when asked to release, publish, cut or ship a version, or to push an update out to users. Works out the version, writes the changelog, opens the release PR, and publishes it once the user approves.
---

# Release a new version

Merging a release PR publishes it: CI sees a version on `main` that has no tag yet, builds it and creates the GitHub release. Tampermonkey then updates everyone's copy by itself, and tags can't be moved or deleted, so a bad release can only be fixed by another one. Get the user's approval before merging (step 5), and never create tags or releases by hand.

An argument, if given, is the version or the bump: `patch`, `minor`, `major` or `1.2.3`.

## 1. See what's unreleased

```sh
git fetch origin --tags
git log --format='%h %s' "$(git describe --tags --abbrev=0 origin/main)..origin/main"
gh pr list
```

- Only what's on `main` gets released. If the user expects a change that is still uncommitted or in an open PR, say so and sort that out first.
- If nothing changes the built script (only `docs`, `ci`, `test` or `chore`), tell the user there's nothing to release, and stop unless they still want to.

## 2. Pick the version

Use the largest bump that any unreleased commit needs:

| Change                                                           | Before 1.0.0 | From 1.0.0 |
| ---------------------------------------------------------------- | ------------ | ---------- |
| Breaking (`!` in the title, or users lose settings or a feature) | minor        | major      |
| `feat`                                                           | minor        | minor      |
| Anything else                                                    | patch        | patch      |

## 3. Prepare it

If the working tree has uncommitted changes, leave them alone and use a temporary worktree next to the repo for these steps: `git worktree add --no-track -b release/vX.Y.Z ../better-dgg-release origin/main`, then `pnpm install` in it. It replaces step 1 below. Remove it at the end with `git worktree remove ../better-dgg-release`.

1. `git switch --no-track -c release/vX.Y.Z origin/main`
2. `pnpm version <bump> --no-git-tag-version`
3. Add a `## [X.Y.Z] - YYYY-MM-DD` section at the top of the list in `CHANGELOG.md`, using `### Added`, `### Changed`, `### Fixed` or `### Removed`. Read the merged PRs (`gh pr view <n>`), not just their titles. Write for people who use the script: say what they'll notice, in plain words, and leave out internal changes.
4. `node scripts/release-notes.ts` prints the notes as they'll be published.
5. `pnpm check && pnpm build`

## 4. Open the PR

Commit `package.json` and `CHANGELOG.md` as `chore: release vX.Y.Z`, push, and open a PR against `main` with that title and the notes as its body. Then wait for its check: `gh pr checks <n> --watch`.

## 5. Get approval

Show the user the version, the notes, the PR link and anything that hasn't been tested on destiny.gg. Ask whether to merge and publish it. Asking for a release is not that approval, because they haven't seen the version or notes yet.

## 6. Publish and verify

1. `gh pr merge <n> --squash`
2. Find the CI run for the merge commit (`gh run list --workflow ci.yml --branch main --limit 1`) and wait for it: `gh run watch <id> --exit-status`.
3. Check that the release has both files: `gh release view vX.Y.Z --json url,assets`.
4. Check that users will get it: `curl -sL https://github.com/tinted979/better-dgg/releases/latest/download/better-dgg.meta.js` must show the new `@version`.

Give the user the release link. If the `release` job fails, nothing was published unless `gh release view` shows it: read the log, then use `gh run rerun <id> --failed` if it was a temporary failure, or fix the cause in a PR. The next commit on `main` tries the same version again.
