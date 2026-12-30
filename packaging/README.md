# OpenCode companion releases

The [companion workflow](../.github/workflows/companion.yml) builds the
[local package](../docs/opencode.md#build-the-local-package) on each target.
Pull requests exercise the CLI and plugin against an isolated OpenCode
service and install the archive through Homebrew. Only a manual dispatch
on `main` can sign and publish.

Before dispatch, check the merged commit, target results and notices.
Pass its full SHA as `revision` and `v` plus the package version as `tag`.
Select macOS only for command-line distribution. The linker supplies an
ad hoc signature. Quarantined downloads can fail Gatekeeper assessment.

The read-only jobs assemble the exact archives, extracted executables
and `SHA256SUMS`. Two separate jobs download that collection by artifact
ID without a checkout. GitHub signs provenance for all of those files.
Publication verifies each attestation, creates a fresh draft and compares
the uploaded assets with the signed inputs. Only archives and `SHA256SUMS`
go on the release. The CLI needs the adjacent plugin and licenses.

If publication stops, inspect the run, draft, tag and asset digests before
taking any further action. The workflow refuses an existing release or tag.
Never replace an asset under an existing version. Use a new version for a fix.

## Distribution boundary

`companion-build` checks the Bun metafile and the license digests in
`notices.sha256`. Review those inputs when updating the pinned compiler,
packages or SQLite. The archive includes Blood's upstream notices, the
public domain SQLite library, and the licenses for the bundled JavaScript.
The runner checks native linkage. No OpenCode runtime, compiled Bun helper
or launcher ships here. The [standalone lab bundle](../docs/lab.md)
remains outside this release process and on hold for redistribution.
