# OpenCode companion releases

The [companion workflow](../.github/workflows/release.yml) builds the
[local package](../docs/opencode.md#build-the-local-package) on each target.
Pull requests exercise the CLI and plugin against an isolated OpenCode
service, install the archive through Homebrew and compare the files with
the [Wax stable track](../wax.json). They cannot sign or publish.

## Release approval

For the first release, confirm immutable releases, tag protection against
changes and deletion, an empty tag and release inventory (including drafts),
and the owner's external `stable` push grant for `release.yml` with
`firstRelease: true`. Wax reads the grant from the owner's `.github`
repository. Review the targets, notices and macOS distribution decision.
The linker supplies an ad hoc signature. Quarantined downloads can fail
Gatekeeper assessment.

Only after approval, use a signed `main` head with the exact subject
`chore(release): v0.1.0` (a squash suffix like ` (#123)` is allowed).
Keep `main` at that commit through publication. Wax uses `initialVersion`
on the first release. After success, remove `initialVersion` and have the
owner remove `firstRelease` before the next release.

Ordinary pushes skip planning. For each later release, review the changes
since the previous immutable release and update `package.blood` and the
CLI version together. Use the same subject format with the intended version.
Wax applies Conventional Commits with pre-1.0 breaking changes counted as
minor bumps. The subject, plan, package and CLI must agree before signing.
The workflow never writes a version bump back to the repository.

The read-only jobs assemble the exact archives, extracted executables
and `SHA256SUMS`. A separate job downloads both artifacts by ID without
a checkout, attests all files and verifies each subject. Only archives and
`SHA256SUMS` go to the pinned Wax publisher. It checks the owner policy
and plan, publishes, then inspects the immutable release. Fresh runners
verify the downloads and compare mise and temporary Homebrew tap installs
with the signed package. The CLI needs the adjacent plugin and licenses.

If publication stops, preserve the original run, artifacts, draft and tag.
Follow [Wax recovery](https://github.com/uinaf/wax/blob/v1.2.1/docs/recovery.md)
before taking any further action. Only attempt one may publish. Never
replace an asset under an existing version. Use a new version for a fix.

## Distribution boundary

`companion-build` checks the Bun metafile and the license digests in
`notices.sha256`. Review those inputs when updating the pinned compiler,
packages or SQLite. The archive includes Blood's upstream notices, the
public domain SQLite library, and the licenses for the bundled JavaScript.
The runner checks native linkage. No OpenCode runtime, compiled Bun helper
or launcher ships here. The [standalone lab bundle](../docs/lab.md)
remains outside this release process and on hold for redistribution.
