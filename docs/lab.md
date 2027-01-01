# Broski lab

## Run the lab

Install [mise](https://mise.jdx.dev/), `curl`, `unzip`, `ar`, `shasum` and
Clang. On Apple Silicon use the Xcode Command Line Tools. Check the
[Blood platform requirements](https://github.com/anomalyco/blood#readme).
Review [mise.toml](../mise.toml) before trusting it. From the checkout root
with network access:

```sh
mise trust
mise install
mise run setup
mise run verify
```

Repeat setup after changing the compiler, SQLite pin or lockfile.
`verify` runs the standalone CLI against disposable stores, including
interrupted handoffs, messages without an answer and large snapshots.
To build an installable archive, follow the [local package guide](opencode.md#build-the-local-package).

## Verify the installed package

On macOS with OpenCode on `PATH` at the version in [plugin/package.json](../plugin/package.json), run `mise run verify-companion`.
Supply a trusted previous archive to check upgrade and rollback:

```sh
mise run verify-companion -- /path/to/previous.tar.gz
```

For an existing candidate, use the [fixture instructions](../plugin/fixture/README.md).
The lab uses disposable homes, loopback services and scripted model responses.
It cannot establish live provider behavior, production deployment, power-loss
recovery or remote cessation.
