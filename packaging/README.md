# OpenCode companion releases

The [companion workflow](../.github/workflows/release.yml) builds the
[local package](../docs/opencode.md#build-the-local-package) on Apple Silicon
using `macos-latest`. Wax runs its policy and publication checks on Linux.
Pull requests exercise the CLI and plugin against an isolated OpenCode
service, install the archive through Homebrew and compare the files with
the [Wax stable track](../wax.json). They cannot sign or publish.

Hosted builds download the immutable [v0.1.0 macOS arm64 archive](https://github.com/altaywtf/broski/releases/tag/v0.1.0)
and verify its pinned SHA-256 before extraction. The same candidate must
pass the OpenCode checks, upgrade a v0.1.0 home and roll back to v0.1.0
with assignments, holds, history and model preferences intact. The previous
CLI must also be able to add a project to a fresh candidate store and
the candidate must read both projects after switching back. A failed
download, checksum or rollback stops the build before artifact staging.
Keep the release URL and GitHub asset digest together in `test-companion.sh`.

## Release approval

Confirm immutable releases, protection against changes to `v*` tags and
the [owner's stable grant](https://github.com/altaywtf/.github/blob/main/release/authority.json)
for `release.yml`. Review the targets, notices and macOS distribution decision.
The linker supplies an ad hoc signature. Quarantined downloads can fail
Gatekeeper assessment.

Ordinary pushes skip planning. For each release, review the changes
since the previous immutable release and update `package.blood` and the
CLI version together. After approval, use a signed `main` head with the
subject `chore(release): vX.Y.Z` (a squash suffix like ` (#123)` is allowed).
Keep `main` at that commit through publication.
Wax applies Conventional Commits with pre-1.0 breaking changes counted as
minor bumps. The subject, plan, package and CLI must agree before signing.
The workflow never writes a version bump back to the repository.

The build uploads the tested archive and `SHA256SUMS` together. A separate
job downloads that artifact by ID without a checkout, extracts the CLI,
attests all three files and verifies each subject. Only the archive and
`SHA256SUMS` go to the pinned Wax publisher. It checks the owner policy
and plan, publishes, then inspects the immutable release. Fresh runners
verify the downloads and compare mise and temporary Homebrew tap installs
with the signed package. The CLI needs the adjacent plugin and licenses.

A scheduled workflow in the shared tap verifies the latest stable Wax
release and opens a pull request to update the Broski formula when needed.
To run the check again manually, use the
[tap’s Actions page](https://github.com/altaywtf/homebrew-tap/actions).
The tap installs the same macOS archive as mise.

If publication stops, preserve the original run, artifacts, draft and tag.
Follow [Wax recovery](https://github.com/uinaf/wax/blob/v1.2.1/docs/recovery.md)
before taking any further action. Only attempt one may publish. Never
replace an asset under an existing version. Use a new version for a fix.

## Distribution boundary

`companion-build` checks the Bun metafile and the license digests in
`notices.sha256`. Review those inputs when updating the pinned compiler,
packages or SQLite. The archive includes Blood's upstream notices, the
public domain SQLite library, and the licenses for the bundled JavaScript.
The runner checks native linkage. OpenCode supplies the plugin runtime.
For [upgrade and rollback checks](../docs/opencode.md#verify-locally),
keep the previous trusted archive alongside the candidate.
