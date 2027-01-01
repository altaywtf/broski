# OpenCode companion releases

The [release workflow](../.github/workflows/release.yml) runs on demand.
Pull requests cannot sign or publish.

## How releases work

To release the tip of `main` at dispatch time:

```sh
gh workflow run release.yml --ref main
```

Releases run one at a time. Keep merging; later commits wait for the next run.
[Wax](../wax.json) reads Conventional Commits since the last release. Without
a `feat`, `fix` or breaking change, the run ends green without publishing.
Before 1.0, breaking changes bump the minor version. [stamp.sh](stamp.sh)
replaces `main`'s `0.0.0` only in the build.

Publishing relies on immutable releases, protected `v*` tags and the
[owner's stable grant](https://github.com/altaywtf/.github/blob/main/release/authority.json)
for `release.yml`. The commit must have a valid signature. Quick checks and
the Apple Silicon package tests against OpenCode, Homebrew and the stable
track must pass. The CLI has only an [ad hoc signature](../docs/opencode.md#install-a-release).

Keep signing separate from the build. The `attest` job takes the tested
artifact by ID without checking out repository code. It attests the CLI,
archive and `SHA256SUMS`. Only the archive and checksums go to Wax.

After publication, the run updates and installs the [shared tap](https://github.com/altaywtf/homebrew-tap)
formula. Keep the GitHub App key in the `release` environment and restrict
its write access to that tap.

### Recover a failed run

Use **Re-run failed jobs** for checks that failed before publishing began
or a formula update that failed after publication.

If publication stops, preserve the original run, artifacts, draft and tag.
Follow [Wax recovery](https://github.com/uinaf/wax/blob/main/docs/recovery.md)
before taking any further action. Wax refuses a rerun once publishing has
started. Never replace an asset under an existing version. Use a new version
for a fix.

## Distribution boundary

Run [test-companion.sh](test-companion.sh) only on disposable hosted runners.
Keep the [previous archive](https://github.com/altaywtf/broski/releases/tag/v0.1.0)
URL and SHA-256 together there. [Check rollback](test-upgrade.sh) on upgraded
and fresh stores. On a fresh store the previous CLI must add a project
that the candidate can read after switching back. Keep both trusted archives
for [local verification](../docs/lab.md#verify-the-installed-package).

`companion-build` checks the Bun metafile and the license digests in
`notices.sha256`. Review those inputs when updating the pinned compiler,
packages or SQLite. The archive includes Blood's upstream notices, the
public domain SQLite library, and the licenses for the bundled JavaScript.
OpenCode supplies the plugin runtime. Preserve the [install layout](../docs/opencode.md#verify-a-download).
