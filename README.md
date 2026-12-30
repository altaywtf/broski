![Broski, a self-hosted personal assistant written in Blood](assets/banner.png)

Broski keeps track of work on your machine. If a model stalls on one task,
you can still check another. If a message might have gone out before a
crash, Broski holds it for review instead of sending it twice.

## Keep an OpenCode conversation

[Install the local package with mise or Homebrew](docs/opencode.md).
In OpenCode, use **Copy session ID** for the private conversation you want
to keep and for a project you want to follow. In a terminal:

```sh
broski setup
broski adopt ses_home
broski track ses_project "Follow up on the failed build"
```

Replace the example IDs with the ones you copied. Send `Broski: cancel`
in the project conversation. On the next turn in the adopted conversation,
ask “What am I responsible for and what changed?” Broski checks the project
history even after a restart. `broski brief` shows the last saved result.

## Talk to Broski

On Linux, with the build tools below and a running OpenCode 2.6.7 service
signed in to OpenAI with access to `gpt-6.3-astra`:

```sh
mise trust
mise install
mise run talk-build
./broski talk
```

Each line sends a message and the current conversation to OpenAI through
OpenCode. Try `I have 11 mugs. Two broke. How many are left?` and then
`What if I buy three more?` Use `/new` to clear the conversation or `/quit`
to exit. Keep sensitive information out of prompts.

In an interactive chat, Broski can ask permission to use a tool. For
example, from a running private instance, ask “Investigate the latest
failed GitHub Actions run in owner/repo.” Review the repository and scope
before approving. The result stays on your machine. [Terminal details](docs/cli.md)

With `broski daemon --live` running in that instance, you can also ask
“Keep an eye on GitHub Actions in owner/repo and tell me what fails.”
Review the recurring permission first. You can close chat and come back
for updates. [How to monitor and stop](docs/cli.md#ongoing-responsibilities-linux)

## Save an investigation on Linux

With the same build and OpenCode login, start a private instance:

```sh
mkdir -m 700 pilot
cd pilot
../broski init
../broski daemon --live
```

In another terminal, from `pilot`:

```sh
echo '[run-17 / test] Expected 8 rows, got 7. What failed?' | ../broski chat 7 101 --think
../broski recent
../broski inspect 7
```

Use synthetic examples. `--think` sends the supplied text through OpenCode
to OpenAI. Each request stands alone. The daemon saves your question and
returns a receipt while it works. You can read a saved answer after restarting
with plain `../broski daemon`. If a reply was lost, check `inspect` before
asking again. The provider may still be working.

## Try it offline

Start in a checkout with [mise](https://mise.jdx.dev/), Clang, `ar`,
`curl` and `unzip`. The build needs libcurl 7.80 or later with HTTPS
and development headers. On macOS, install the Xcode Command Line Tools.
On Ubuntu 24.04, install `libcurl4-openssl-dev`.
The [first build](docs/lab.md#run-the-lab) downloads dependencies. You can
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

[Terminal guide](docs/cli.md) · [Run the tests](docs/lab.md#run-the-lab) ·
[Roadmap](https://github.com/altaywtf/broski/issues/1) · [MIT license](LICENSE)
