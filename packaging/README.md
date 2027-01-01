# OpenCode companion releases

The [companion workflow](../.github/workflows/release.yml) tests the Apple
Silicon archive against OpenCode, Homebrew and the [Wax stable track](../wax.json).
Pull requests cannot sign or publish.

Keep the [v0.1.0 archive](https://github.com/altaywtf/broski/releases/tag/v0.1.0)
URL and its SHA-256 together in [test-companion.sh](test-companion.sh).
[Rollback checks](test-upgrade.sh) cover both upgraded and fresh stores:
the previous CLI must still be able to add a project, and the candidate
must read it after switching back. Keep both trusted archives for
[local verification](../docs/lab.md#verify-the-installed-package).

## How releases work

Merging publishes nothing. After each push to `main`, Wax reads the
Conventional Commits since the last release. If they include a `feat`, a `fix`
or a breaking change, the run waits for approval. Before 1.0, a breaking
change counts as a minor bump.

To release, open the waiting run, choose **Review deployments** and approve
`release-approval`. This releases everything since the last release. The
quick checks and the package test then run on that commit. Nothing is
published unless they pass.

- `main` keeps the version `0.0.0`. [stamp.sh](stamp.sh) sets the real one in
  the build.
- A newer merge replaces the waiting run. If `main` moves on after approval,
  Wax publishes nothing. Approve the newer run, which includes the same changes.
- The `release-approval` environment needs a required reviewer. Without one,
  the run fails and nothing is published.
- If a check fails before publishing starts, use **Re-run failed jobs**.

Publishing relies on immutable releases, protected `v*` tags and the
[owner's stable grant](https://github.com/altaywtf/.github/blob/main/release/authority.json)
for `release.yml`. The linker supplies an ad hoc signature, so Gatekeeper can
reject quarantined downloads.

Keep signing separate from the build. The `attest` job takes the tested
artifact by ID without checking out repository code. It attests the CLI,
archive and `SHA256SUMS`. Only the archive and checksums go to Wax.

After publishing, the same run updates the formula in the
[shared tap](https://github.com/altaywtf/homebrew-tap) and installs it. It logs in
as a GitHub App that can only write to that tap. The App's key is in this
repository's `release` environment. If the update fails, use **Re-run failed jobs**.

If publication stops, preserve the original run, artifacts, draft and tag.
Follow [Wax recovery](https://github.com/uinaf/wax/blob/main/docs/recovery.md)
before taking any further action. Wax refuses a rerun once publishing has
started. Never replace an asset under an existing version. Use a new version
for a fix.

## Distribution boundary

`companion-build` checks the Bun metafile and the license digests in
`notices.sha256`. Review those inputs when updating the pinned compiler,
packages or SQLite. The archive includes Blood's upstream notices, the
public domain SQLite library, and the licenses for the bundled JavaScript.
OpenCode supplies the plugin runtime. Keep `bin` and `share` together.
