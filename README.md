<p align="center">
  <img src="assets/banner.png" width="100%" alt="Broski, an OpenCode companion" />
</p>

<h1 align="center">Broski</h1>

<p align="center">
  A self-hosted OpenCode companion written in Blood and TypeScript.
  <br />
  <a href="#quickstart"><b>Quickstart</b></a> · <a href="docs/opencode.md">Install guide</a> · <a href="docs/lab.md#run-the-lab">Run the tests</a>
</p>

Broski tracks your responsibilities in one existing private OpenCode
conversation. Choose a task for each project session you want to follow.
On your next turn after a restart, Broski checks those sessions for new
user messages and restores the task list in the same conversation.

## How it works

In the [source build](docs/opencode.md#build-the-local-package), the
adopted assistant can check project status directly, delegate to a native
worker or hand off a tracked task to its project lead. Check the evidence
before marking an outcome verified.

## Quickstart

[Install Broski](docs/opencode.md) for one local OpenCode 2.7.0 service.
On macOS, Gatekeeper can reject direct downloads because the CLI lacks
an Apple Developer ID signature and notarization.

With [mise](https://mise.jdx.dev/) activated:

```sh
mise use -g github:altaywtf/broski@0.1.0
broski --version
```

Or [install with Homebrew](docs/opencode.md#install-a-release).
You can [verify the signed downloads](docs/opencode.md#verify-a-download)
with the GitHub CLI.

In OpenCode, use **Copy session ID** in each conversation. Replace
`ses_home` with the private conversation ID and `ses_project` with the
project ID. Run these commands in a terminal:

```sh
broski setup
broski adopt ses_home
broski track ses_project "Follow up on the failed build"
```

Restart OpenCode to load the plugin. Return to the private conversation
and ask **“What are you responsible for and what changed?”**

In v0.1.0, Broski checks up to eight projects on each turn. It runs no
background checks. `broski brief` shows the last saved result without refreshing it.

The [source build](docs/opencode.md#build-the-local-package) adds
[handoffs and reports](docs/opencode.md#handoffs-and-reports), coordinator
mode and model choices after v0.1.0. Project leads can flag decisions and
serious failures in the private conversation. Milestones wait for its next
model step.

Send `Broski: cancel` as the entire message in a project session to cancel
its tracked task. Check separately whether any remote work stopped.
Other new user messages flag the task for review.

[What the model sees and how to revoke access](docs/opencode.md#adopt-and-follow) ·
[Verify restart recovery](docs/opencode.md#verify-locally)

[Upgrade or roll back](docs/opencode.md#upgrade-or-roll-back) ·
[Run the tests](docs/lab.md#run-the-lab) · [MIT license](LICENSE)
