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

## Release approval

Confirm immutable releases, protection against changes to `v*` tags and
the [owner's stable grant](https://github.com/altaywtf/.github/blob/main/release/authority.json)
for `release.yml`. Review the targets, notices and macOS distribution decision.
The linker supplies an ad hoc signature. Quarantined downloads can fail
Gatekeeper assessment.

For each release, review the changes
since the previous immutable release and update `package.blood` and the
CLI version together. After approval, use a signed `main` head with the
subject `chore(release): vX.Y.Z` (a squash suffix like ` (#123)` is allowed).
Keep `main` at that commit through publication.
Wax applies Conventional Commits with pre-1.0 breaking changes counted as
minor bumps. The subject, plan, package and CLI must agree before signing.
The workflow never writes a version bump back to the repository.

Keep signing separate from the build. The `attest` job takes the tested
artifact by ID without checking out repository code. It attests the CLI,
archive and `SHA256SUMS`. Only the archive and checksums go to Wax.

The shared tap opens a formula update when needed. To repeat the check,
use the [tap’s Actions page](https://github.com/altaywtf/homebrew-tap/actions).

If publication stops, preserve the original run, artifacts, draft and tag.
Follow [Wax recovery](https://github.com/uinaf/wax/blob/v1.2.1/docs/recovery.md)
before taking any further action. Only attempt one may publish. Never
replace an asset under an existing version. Use a new version for a fix.

## Distribution boundary

`companion-build` checks the Bun metafile and the license digests in
`notices.sha256`. Review those inputs when updating the pinned compiler,
packages or SQLite. The archive includes Blood's upstream notices, the
public domain SQLite library, and the licenses for the bundled JavaScript.
OpenCode supplies the plugin runtime. Keep `bin` and `share` together.
