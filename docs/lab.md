# Broski lab

## Run the lab

Install [mise](https://mise.jdx.dev/), `curl`, `unzip`, `ar`, `shasum` and
Clang. On Apple Silicon use the Xcode Command Line Tools. Check the
[Blood platform requirements](https://github.com/anomalyco/blood#readme).
Review [mise.toml](../mise.toml) before trusting it. From the checkout root
with network access, prepare the build:

```sh
mise trust
mise install
mise run setup
```

Repeat setup after changing the compiler, SQLite pin or lockfile.
`mise run verify` checks the CLI, server plugin and desktop links. It
tests disposable stores, including
interrupted handoffs, messages without an answer and large snapshots.
To build an installable archive, follow the [local package guide](opencode.md#build-the-local-package).

## Verify the installed package

On macOS, put `jq`, `sqlite3` and OpenCode on `PATH`. Match OpenCode to
`@opencode/client` in [plugin/package.json](../plugin/package.json).
From the checkout root with the repo's mise tools, run `mise run verify-companion`.
Rollback stays unverified unless you pass one or more trusted previous archives:

```sh
mise run verify-companion -- /path/to/previous.tar.gz
```

For existing trusted archives, run `mise run setup` first if needed.
Put the candidate first:

```sh
bash packaging/verify-companion.sh CANDIDATE.tar.gz PREVIOUS.tar.gz
```

Compare the printed SHA-256 with the intended candidate. Require exit zero
and a passing final checksum. See [what the fixtures prove](../plugin/fixture/README.md).
