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

Start a release yourself, or ask an agent to:

```sh
gh workflow run release.yml --ref main
```

This releases the newest commit on `main` at that moment. It works once the
[owner's grants](https://github.com/altaywtf/.github/blob/main/release/authority.json)
for Broski name `workflow_dispatch`. While they name `push`, a commit on `main`
whose subject starts with `release:` starts the release instead.

**Agents:** never start a release, push a `release:` commit or title a pull
request `release:`, unless the user asks for a release.

Wax picks the version from the Conventional Commits since the last release.
It needs a `feat`, a `fix` or a breaking change. Without one, the run says so
and ends green. Before 1.0, a breaking change counts as a minor bump. The quick
checks and the package test run on that commit. Nothing is published
unless they pass.

- `main` keeps the version `0.0.0`. [stamp.sh](stamp.sh) sets the real one in
  the build.
- You can keep merging while a release runs. Newer commits wait for the next
  release.
- Releases take turns.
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
