<p align="center">
  <img src="assets/banner.png" width="100%" alt="Broski, an OpenCode companion" />
</p>

<h1 align="center">Broski</h1>

Track up to eight OpenCode projects from one private conversation.
Broski remembers one task per session across restarts and flags new user messages for review.

## Quickstart

Use one local OpenCode 2.7.0 service. Install with [mise](https://mise.jdx.dev/)
or [Homebrew](docs/opencode.md#install-a-release). macOS may block direct downloads.

```sh
mise use -g github:altaywtf/broski@0.1.0
broski --version
```

Use **Copy session ID** in OpenCode. Replace `ses_home` with your private
session ID and `ses_project` with the project session ID:

```sh
broski setup
broski adopt ses_home
broski track ses_project "Follow up on the failed build"
```

Restart OpenCode. In the private conversation, ask **“What changed?”**
v0.1.0 checks projects only on your turns. `broski brief` shows the last saved check.

To cancel a task, send `Broski: cancel` as the entire message in its project
session. Check separately whether the work stopped.

- [What the model sees and how to revoke access](docs/opencode.md#adopt-and-follow)
- [Verify a download](docs/opencode.md#verify-a-download) or [upgrade and roll back](docs/opencode.md#upgrade-or-roll-back)
- [Build from source](docs/opencode.md#build-the-local-package) for remote projects, handoffs and coordinator mode
- [Run the tests](docs/lab.md#run-the-lab) · [MIT license](LICENSE)
