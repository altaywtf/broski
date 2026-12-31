# Keep an existing OpenCode conversation

Use one trusted local OpenCode 2.7.0 service. Choose a private conversation
and keep using its existing agent, tools and history. You choose which
independent project sessions it can follow. Other clients of the same
account can still see ordinary conversation history.

## Install a release

**macOS:** The CLI has no Apple Developer ID signature or notarization.
Gatekeeper can reject direct downloads. Use mise or Homebrew for the CLI.
GitHub signs build provenance with Sigstore.

Releases target Apple Silicon on the latest macOS runner.
[v0.1.0](https://github.com/altaywtf/broski/releases/tag/v0.1.0) also
includes Linux x64 and arm64 archives tested on Ubuntu 24.04.

With [mise](https://mise.jdx.dev/) activated in your shell:

```sh
mise use -g github:altaywtf/broski@0.1.0
broski --version
```

Or use Homebrew on Apple silicon with macOS 15 or later:

```sh
brew install altaywtf/tap/broski
broski --version
```

If you installed Broski from the old `altaywtf/broski` tap, switch to the
shared tap before upgrading. This updates the receipt even if the version is
unchanged:

```sh
brew update
brew tap altaywtf/tap
brew reinstall altaywtf/tap/broski
```

The old tap no longer provides or redirects `altaywtf/broski/broski`. In
scripts, replace `brew install altaywtf/broski/broski` with
`brew install altaywtf/tap/broski`. For an existing old-tap installation, run
the reinstall commands above once.

Then [set up the plugin](#adopt-and-follow). To compile Broski yourself,
see [Build the local package](#build-the-local-package).

### Verify a download

Use a recent authenticated GitHub CLI in an empty directory.
Compare the tag's commit with the reviewed release commit before proceeding.

```sh
repo=altaywtf/broski
tag=v0.1.0
archive=broski-0.1.0-macos-arm64.tar.gz
commit=$(gh api "repos/$repo/git/ref/tags/$tag" --jq .object.sha)
echo "$commit"
```

```sh
set -eu
gh release download "$tag" -R "$repo" -p "$archive" -p SHA256SUMS
gh release verify-asset "$tag" "$archive" -R "$repo"
verify() {
  gh attestation verify "$1" --repo "$repo" --deny-self-hosted-runners \
    --signer-workflow "$repo/.github/workflows/release.yml" \
    --source-ref refs/heads/main --source-digest "$commit" --signer-digest "$commit"
}
verify SHA256SUMS
verify "$archive"
grep -F "  $archive" SHA256SUMS | shasum -a 256 -c -
tar -xzf "$archive"
verify bin/broski
```

For a manual installation keep `bin` and `share` together. The executable
loads the plugin relative to its installation directory.

## Build the local package

From this checkout, use [mise](https://mise.jdx.dev/) for the pinned Blood
and Bun tools. You also need Clang, `ar`, `curl`, `unzip`, `shasum` and
libcurl 7.80+ with HTTPS and development headers. On Apple Silicon the
Xcode Command Line Tools suffice alongside mise. Setup downloads build
inputs. The resulting archive is specific to the build machine's OS and
architecture. Review `mise.toml` before trusting the checkout.

```sh
mise trust
mise install
mise exec -- blood pkg fetch
mise exec -- blood run lab/setup_sqlite.blood
mise exec -- bun install --cwd helper --frozen-lockfile --ignore-scripts
mise run companion-build
```

The archive contains the Blood CLI, its server plugin and licenses.
OpenCode supplies the plugin runtime. Pick one installation path.

### mise

Use an empty installation directory and a shell with mise activated.
This path works without Homebrew. `mise link` registers the local build.

```sh
install_dir="${XDG_DATA_HOME:-$HOME/.local/share}/broski-packages/0.1.0"
mkdir -p "$install_dir"
tar -xzf dist/homebrew-broski/broski-0.1.0.tar.gz -C "$install_dir"
mise link github:altaywtf/broski@0.1.0 "$install_dir"
mise use -g github:altaywtf/broski@0.1.0
```

### Homebrew

Copy the generated tap and its archive together. Start with a vacant
tap path. The formula checks the archive digest before installation.

```sh
tap="$(brew --repository)/Library/Taps/altaywtf/homebrew-broski"
mkdir -p "$(dirname "$tap")"
mkdir "$tap" && cp -R dist/homebrew-broski/. "$tap/"
brew install --formula altaywtf/broski/broski
```

## Adopt and follow

Run `broski setup` as the local owner. It creates a private directory
under `$XDG_DATA_HOME/broski` (default `~/.local/share/broski`) and
installs a loader in `$XDG_CONFIG_HOME/opencode/plugins/broski` (default
`~/.config/opencode/plugins/broski`). Run setup again after changing
installations. It preserves existing responsibilities.

From OpenCode's command palette, use **Copy session ID**. In a terminal
replace `ses_home` with the private session ID and `ses_project` with
the independent project session ID:

```sh
broski adopt ses_home
broski track ses_project "Check the nightly build"
```

Restart OpenCode to load the plugin. The commands record your choices
locally. Check IDs carefully: the plugin validates the sessions on the next
model request. Choose independent sessions on the same service, outside
forks and subagents. Track up to eight projects with one task each.
The role, task descriptions, status, session IDs
and evidence message IDs go to the adopted conversation's configured model.
The plugin reads user messages and pending input locally. It does not copy
project message text into the snapshot. Use a trusted account, provider and
plugins. Other programs with access to your user account can read the store.

Send `Broski: cancel` as the entire user message in the project session.
That cancels the tracked responsibility. Any remote work needs separate
confirmation that it stopped. Other new user messages put the task in
review so the assistant can check the reference before proceeding.
Pending inputs, incomplete reads and inaccessible sources hold the task.
Idle sessions never prove completion.

Ask “Who are you, what are you following and what changed?” in the adopted
conversation. Before a model step, the plugin reads authorized history,
including messages before compaction. It checks up to 1,000 user messages
per project back to enrollment. It saves cancellation once per grant in
SQLite. Checking the snapshot starts no turns. `broski brief` works offline
and shows the last saved check, which may be stale. Cancelled tasks free
slots. The snapshot includes the 16 most recent cancellations.

If a refresh fails, the plugin can warn a conversation it has already
identified. If it cannot verify adoption after startup, it adds nothing.
Check `broski brief` and the store permissions before relying on old answers.

To change a task, run `broski untrack ses_project` and track it again.
To remove all grants and the adoption, run `broski detach`. Neither command
edits OpenCode history or retracts information already delivered. The hook
adds the full snapshot only to the adopted root session. Messages already
in history can still be copied when someone forks it.

## Follow work on another service

In the source build, the short `track` command still means this service.
Existing projects keep their grant, history, holds and cancellation state.
For a read-only project on a different service, supply its existing private
OpenCode registration and the expected values from the owner:

```sh
broski track ses_project "Check the build" "$registration" "$hostname" "$created_ms" "$directory" build-owner
```

Use the owner's `/api/info` hostname and session `time.created` and
`location.directory`. Choose a short owner label such as `build-owner`.
The snapshot uses the label and project number for external projects and
omits their session ID to avoid pointing at a local copy. A model still
controls its own wording and can recall IDs from earlier conversations.
The owner must already be accessible through an
authenticated native loopback registration (`service.json`, owner only).
Use a trusted registration directory. Keep one private store per assistant
service. Broski creates no transport, copies no credentials and never
searches other services for a session. It refuses a second grant for the
same ID. Only local projects can send reports or receive handoffs.

Each check validates the registration, process and independent session.
The first successful check pins the host, creation time, project and
directory, plus the external registration directory's filesystem identity.
The service can restart in place. A changed identity, moved or archived
session, inaccessible service or incomplete history puts work on hold.
Tracking on hold removes Broski's snapshot and managed guidance or tools
for that project; ordinary OpenCode turns and independent delegations
remain native. Check the owner before replacing a binding. OpenCode supplies no stable
server certificate here; the trusted registration directory is part of
the identity. Do not point it at a different installation or clone.

Moving an independent session into a native OpenCode worktree of the same
repository changes its directory and puts tracking on hold. Broski checks
the service, root, creation time, project, repository and saved worktree
inventory, then reports the worktree reason in `broski brief`; it does not
re-bind the grant. Confirm the new directory with `broski untrack SESSION`
and track the session again. For a local project use
`broski track SESSION TASK`. For an external project pass the new
`location.directory` to the eight-argument `track` command. Moving the
session back to its pinned directory restores tracking without a new grant.

`state: active` describes responsibility. `execution` records a separate
observation of the owner's `/api/session/active`: running, idle or unknown.
Only a successful read can establish idle. The next assistant snapshot
flags unfinished idle work for quiet inspection. Outstanding work retains
its project number and missing evidence across restarts. Review and pending
input suspend follow-up. A local lead's idle hook can save activity or a
confirmed local handoff observation before the next assistant step. The
service may still report running during that hook. A later check must
confirm idle. After a confirmed local handoff is observed and the lead is
idle without a completed tool, or after partial progress, the next
eligible assistant step can carry one hidden reminder per change in
evidence. It names the project, receipt, action and missing evidence
without copying task text. External services have no event subscription
here. A native
callback or other input can start a step without a foreground prompt;
idle alone never wakes the assistant. No delivery is retried. Offline
observations can be stale.

For a managed wake, `reserved` means an attempt, `accepted` includes the
returned receipt, `queued` records an inbox sighting, and `observed` means
the synthetic message appeared in the destination history. Timestamps
are local observation times in milliseconds. The plugin checks the most
recent 50 messages for receipts and completed tool calls. Missing evidence
can leave an earlier observation in place. A subsequent tool call shows
activity; it cannot prove what caused it or whether the task succeeded.
After independently checking the result, the owner can record that judgment
with `broski verify-outcome ses_project msg_action` using the observed
action ID. Verification closes follow-up, handoff and reporting for this
task. It leaves the grant in place. Explicit withdrawal still removes
the project and its evidence.

## Check status directly

The adopted assistant can call the read-only `broski_projects` tool to refresh its permitted tracked projects without delegating or waking them. It returns each project's service and owner identity, fresh state, background work, expected result, and latest allowed evidence with age. It distinguishes stopped, idle, waiting (including background work), running, offline, unknown and verified statuses. Workers and nested descendants are not offered the tool and are denied if they call it. A failed refresh returns the actual bounded reason without retry or worker fallback. The tool adds no grants, permissions, credentials, endpoints or wake authority.

## Handoffs and reports

These tools ship in the [source build](#build-the-local-package) after
v0.1.0. Run `broski setup` from that build and restart OpenCode. Existing
grants carry over. The plugin supplies both roles' guidance automatically.
No instruction files or UI plugins are required.

Choose task text you can share with that project's model. In the adopted
conversation, ask “Hand off the nightly build check to its project lead.”
`broski_handoff` takes the project number from the private snapshot. It
wakes the tracked project with **Broski · handoff** and shares that one
task through the lead's model context. Tracking alone starts no work.
If you need to change the task or
resume after a correction, review the project, untrack it and track it again.

The lead keeps details in the project. `broski_report` accepts a category
and an optional topic such as access or verification. The assistant gets
these labels, the project reference and an evidence message ID.

- **Milestone or addressable blocker:** the next normal model step picks
  up a quiet synthetic update. This starts no assistant turn.
- **Owner decision or serious failure:** a synthetic steer such as
  **Project #2 · decision** or **Project #2 · failure** can start a paid
  turn. It waits for the next eligible step, including any pending approval.
  The assistant is asked to give a short alert. Check the project for details.

**Enforced:** the plugin checks the calling session, same-service roots,
current grant, project input and native tool permissions. A handoff requires
an ordinary prompt as the latest input in the current execution. Each task
allows one handoff, one report per category and topic, and up to four
urgent reports in total. Broski reserves each before delivery.
After a crash or ambiguous failure a wake can be lost. Check `broski brief`
and both sessions before reassigning work. A saved report proves neither
delivery nor completion. Withdrawal cannot recall a wake already in flight.

**Guided:** the models choose when to hand off, classify progress, call
the tools and write replies. Set OpenCode permissions for `broski_handoff`
and `broski_report` if you want explicit approval. A report already
recorded for the current task does not ask again because it cannot save or
wake anything. Synthetic inputs persist
as synthetic history; OpenCode presents their text to models in the user
role. Broski marks them as automated. It cannot distinguish a direct
`session.prompt` callback from real user input, so it leaves ordinary
prompts and native child-agent callbacks alone. Use the managed tools
for this route. Only one local service is supported.

## Keep the assistant available

Coordinator mode is optional in the source build. After setup and adoption,
run these commands as the local owner, using the adopted session ID:

```sh
broski coordinator ses_home on
# To return to ordinary tool use:
broski coordinator ses_home off
```

An already loaded version of the plugin with coordinator support checks
the setting before each model step and tool call. It leaves work already
running alone. The setting survives `setup` and clears on `detach`.

The assistant handles conversation, questions, native subagents and
tracked handoffs. Ask it to delegate a build, then send an ordinary
follow-up while the worker runs. The worker has its own session and
OpenCode permissions. The assistant can answer before the worker finishes.
The model decides whether to delegate and how to respond.

For optional read-only memory, pass the absolute path of the adopted
workspace as the final argument to `on`. This enables one fixed native
shell command in that directory. It reads up to 32 rows of the
`current_memory` view using SQLite safe mode, a read-only connection
and a VM instruction limit. Use a trusted, owner-only directory with a
private `memory.db` of at most 1 MiB. This requires a compatible `sqlite3`
on the service path. Returned rows enter the conversation. Leave the
directory out to disable this exception.

### Choose models for delegation

With coordinator mode enabled, save two independent preferences in the
private store. Use available chat model references (`provider/model` or
`provider/model#variant`):

```sh
broski model ses_home worker "$worker_model"
broski model ses_home coordinator "$coordinator_model"
```

The adopted assistant and independent project sessions keep OpenCode's
saved model selection. Broski does not intercept primary model requests or
rewrite a session's selection, so manual provider, model and variant
choices persist and sessions remain usable offline. Broski creates no
coordinator sessions and does not edit existing session selections.
OpenCode's native session creation accepts a model, and its picker assigns
one explicitly. The saved coordinator preference is kept as a stored
default preference, but no supported Broski path applies it automatically.
Choose a model in OpenCode's picker or pass a model when creating a
session with its native API; OpenCode persists that choice. External
services control their own models.

For native `subagent` calls from the adopted assistant and its descendants,
the plugin supplies the worker preference before native validation. This
covers new and resumed workers. An explicit model argument wins. OpenCode
cannot tell whether a human requested that argument. Changing the worker
preference affects subsequent calls. Missing worker settings during
routing, unavailable models and attempts to switch a busy worker fail
instead of inheriting the parent. These checks require a loaded plugin
and readable configuration. They cannot intercept other clients creating
sessions directly or change a generation in flight.

Independent local project leads keep their own model selection. When a
worker preference is saved, Broski includes it as guidance in a local
project lead's context so the lead can pass it to native subagents when
appropriate and remains free to choose another model. Broski does not
force worker models on project leads or their children, does not change
remote service settings and installs nothing on other machines.

`broski model ses_home off` removes both settings. Turning coordinator
mode off or detaching also removes them.

### Do one thing here

Name one tool on the first line of a new message. For example:

```text
Broski: here shell
Run git status --short here.
```

Review the exact arguments in the confirmation form. The first matching
call in the immediate response can ask once. Confirm within 60 seconds.
A new queued input, dismissal or expiry invalidates the request. Native
permissions still apply. A confirmed operation can delay further replies.
Supported names are `shell`, `read`, `glob`, `grep`, `websearch`, `edit`,
`write` and `patch` where available. Shell background and persistent
options are excluded. Use trusted clients: other authorized clients
can submit prompts and answer forms.

### Limits

OpenCode 2.7.0's `execute.before` hook rejects other model tool calls before
execution, including parallel calls and outer Code Mode `execute` programs.
Nested calls routed through the dispatcher also encounter the guard.
Direct session shell/API actions, provider-side execution, plugin internals
and previously started work fall outside it. A missing plugin or a private
store unavailable at startup can prevent discovery of the opt-in. Other
plugins must be trusted. The guard cannot guarantee a response time or
interrupt a model generation, permission wait or confirmation.

## Verify locally

After the build steps, run `mise run companion` on macOS. The lab installs
the archive into a temporary home, runs the installed OpenCode executable
under `sandbox-exec` with only its own loopback ports available, and kills
that isolated service between turns. It checks the outgoing model request,
the saved brief and the reopened database. To exercise a modified archive,
run `bun helper/fixture/companion.ts /path/to/archive.tar.gz`.
Set `BROSKI_LAB_TUI=1` to also open a disposable stock TUI in a private
terminal and check the notice labels and a scripted assistant reply.
The lab also holds a real shell open, checks that a second input stays
pending in ordinary mode, and repeats the workload with a native worker.
It checks that the protected session answers before the worker is released.

The cancellation sits beyond the first page of a compacted project's
history. Reading only the first page fails the restart check. The lab
also discards a committed refresh response and replays the same input
before and after replacing the grant. A local provider returns fixed text
and a hook supplies a fixed compaction summary. This verifies context delivery.
Model comprehension, power loss and remote cancellation remain untested.
