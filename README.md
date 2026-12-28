![Broski, a self-hosted personal assistant written in Blood](assets/banner.png)

Broski keeps track of work on your machine. If a model stalls on one task,
you can still check another. If a message might have gone out before a
crash, Broski holds it for review instead of sending it twice.

**Offline preview.** You can start the daemon and check its status from
the terminal. The [test lab](LAB.md) uses simulated conversations and
model responses. Keep personal data and live accounts out of this build.

## Try it offline

Start in a checkout with [mise](https://mise.jdx.dev/), Clang, `ar`,
`curl` and `unzip`. The build needs libcurl 7.80 or later with HTTPS
and development headers. On macOS, install the Xcode Command Line Tools.
On Ubuntu 24.04, install `libcurl4-openssl-dev`.
The [first build](LAB.md#run-the-lab) downloads dependencies. You can
disconnect after setup.

```sh
mise trust
mise install
mise run setup
mise exec -- blood build -o broski

mkdir -m 700 offline
cd offline
../broski init
../broski daemon
```

Leave the daemon running. In a second terminal, start in the same checkout:

```sh
cd offline
../broski status
```

`Online` means the daemon answered and verified access to the instance.
The snapshot age tells you how recently it read the database. Press
Ctrl-C in the first terminal to stop it. Run `../broski daemon` in
`offline` again to reopen the same instance.

## What survives a restart?

The [Blood](https://github.com/anomalyco/blood) daemon saves each request
and its pending work in one SQLite transaction. A repeated request gets
the original receipt. The [reasoning helper](helper/README.md) runs in a
separate process, so its exit leaves the daemon available for status and
cancellation.

The distinction matters when you stop a task. A saved stop prevents new
work. It takes separate evidence to know whether a remote action finished.
The [recovery tests](lab/integrated.md) kill processes between those steps.

[Terminal guide](CLI.md) · [Run the tests](LAB.md#run-the-lab) ·
[Roadmap](https://github.com/altaywtf/broski/issues/1) · [MIT license](LICENSE)
