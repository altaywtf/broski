![Broski, a self-hosted personal assistant written in Blood](assets/banner.png)

Broski keeps track of responsibilities in one existing private OpenCode
conversation. You choose which project sessions to follow. On your next
turn after a restart, Broski checks what changed and brings the current
list back into the same conversation.

## Quickstart

Use one local OpenCode 2.7.0 service. There is no published release.
[Build the package locally and install it with mise or Homebrew](docs/opencode.md).

In OpenCode, use **Copy session ID** in each conversation. Replace
`ses_home` with the private conversation ID and `ses_project` with the
project ID. Run these commands in a terminal:

```sh
broski setup
broski adopt ses_home
broski track ses_project "Follow up on the failed build"
```

Restart OpenCode to load the plugin. In the adopted conversation, ask
“What are you responsible for and what changed?” The plugin checks on
each turn. It runs no background checks. `broski brief` shows the last
saved result.

To cancel a responsibility, send `Broski: cancel` in its project session.
Check the [OpenCode guide](docs/opencode.md#adopt-and-follow) for what
the model sees and how to change or remove access.

## Standalone terminal and daemon

These older workflows use a separate build and store. Skip this section
if you use the OpenCode plugin.

Start in a checkout with [mise](https://mise.jdx.dev/), Clang, `ar`,
`curl`, `unzip` and libcurl 7.80+ with HTTPS and development headers.
On Ubuntu 24.04, install `libcurl4-openssl-dev`. Review `mise.toml` before
running `mise trust`.

### Talk to Broski

Live chat requires Linux and a running OpenCode 2.6.7 service signed in
to OpenAI with access to `gpt-6.3-astra`:

```sh
mise trust
mise install
mise run talk-build
./broski talk
```

Each line sends the conversation to OpenAI through OpenCode. Keep sensitive
information out of prompts. Use `/new` to clear chat or `/quit` to exit.
For [tools](docs/cli.md#tools-in-interactive-chat-linux) or
[recurring GitHub checks](docs/cli.md#ongoing-responsibilities-linux),
review the permissions in the terminal guide.

### Save an investigation on Linux

With the same build and login, start a private instance:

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

### Try it offline

The offline daemon runs on Linux and macOS without a provider. On macOS,
install the Xcode Command Line Tools. The [first build](docs/lab.md#run-the-lab)
downloads dependencies. You can disconnect after setup.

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

### What survives a restart?

The [Blood](https://github.com/anomalyco/blood) daemon saves each request
and its pending work in one SQLite transaction. A repeated request gets
the original receipt. The [reasoning helper](helper/README.md) runs in a
separate process, so its exit leaves the daemon available for status and
cancellation.

The distinction matters when you stop a task. A saved stop prevents new
work. It takes separate evidence to know whether a remote action finished.
The [recovery tests](lab/integrated.md) kill processes between those steps.

[Terminal guide](docs/cli.md) · [Run the tests](docs/lab.md#run-the-lab) ·
[Original v1 epic](https://github.com/altaywtf/broski/issues/1) · [MIT license](LICENSE)
