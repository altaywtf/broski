# Broski

A self-hosted personal assistant written in [Blood](https://github.com/anomalyco/blood).
The [first milestone](https://github.com/altaywtf/broski/issues/2) is an offline lab.
The assistant is not ready for personal data or live accounts.

## Run the lab

Use macOS or Linux with [mise](https://mise.jdx.dev/), Python 3.11+ and Clang.
Review `mise.toml` before trusting the checkout. Initial tool installation requires
network access. The lab runs offline after setup.

```sh
mise trust
mise install
mise run lab
```

The driver installs the native binary in temporary directories. Two instances
receive the same request ID on separate pipes. One worker answers while the
other waits. The driver kills the waiting worker, reports the disconnect and
submits a late answer. The process must reject it and still answer status.

The driver supplies chat input and routes requests to recording workers.
It also checks malformed and oversized input. The binary has only stdio
access. State lasts for one process. Storage, live providers and worker
supervision are [planned](https://github.com/altaywtf/broski/issues/1).

Run `mise run verify` to check the package, lint, run unit tests and exercise
the installed binary.
