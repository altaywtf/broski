# Keep an existing OpenCode conversation

Use one trusted local OpenCode 2.7.0 service. Choose a private conversation
and keep using its existing agent, tools and history. You choose which
independent project sessions it can follow. Other clients of the same
account can still see ordinary conversation history.

Run `broski` in a terminal with no arguments for plugin and terminal command
usage; `broski --help` prints only standalone usage and exits 2. Use `broski
brief` for saved state; `broski doctor` and `broski status` diagnose the
standalone terminal and daemon.

## Install a release

**macOS:** The CLI has no Apple Developer ID signature or notarization.
Gatekeeper can reject direct downloads. Use mise or Homebrew for the CLI.
GitHub signs build provenance with Sigstore.

Releases target Apple Silicon on the latest macOS runner.
[v0.1.0](https://github.com/altaywtf/broski/releases/tag/v0.1.0) also
includes Linux x64 and arm64 archives tested on Ubuntu 24.04. The published
package provides `setup`, `adopt`, `track`, `untrack`, `brief` and `detach`;
features below marked source build require compiling this checkout.

With [mise](https://mise.jdx.dev/) activated in your shell:

```sh
mise use -g github:altaywtf/broski@0.1.0
broski --version
```

Or use Homebrew 7 on Apple silicon with macOS 15 or later. Trust only the
Broski formula, not the whole tap:

```sh
brew tap altaywtf/tap
brew trust --formula altaywtf/tap/broski
brew install altaywtf/tap/broski
broski --version
```

If you installed Broski from the old `altaywtf/broski` tap, switch to the
shared tap before upgrading; this updates the receipt even if the version is
unchanged:

```sh
brew update
brew tap altaywtf/tap
brew trust --formula altaywtf/tap/broski
brew reinstall altaywtf/tap/broski
```

The old tap no longer provides or redirects `altaywtf/broski/broski`. In
scripts, replace `brew install altaywtf/broski/broski` with
`brew install altaywtf/tap/broski`. For an existing old-tap installation, run
the reinstall commands above once.

Then [set up the plugin](#adopt-and-follow). To compile Broski yourself,
see [Build the local package](#build-the-local-package).

### Verify a download

Use a recent authenticated GitHub CLI in an empty directory. Compare the
tag's commit with the reviewed release commit before proceeding. Set
`archive` to the published asset for your platform (`macos-arm64`,
`linux-x64` or `linux-arm64`).

```sh
repo=altaywtf/broski
tag=v0.1.0
version=${tag#v}
archive=broski-$version-macos-arm64.tar.gz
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

For a manual installation keep `bin` and `share` together; the executable
loads the plugin relative to its installation directory.

## Build the local package

From this checkout, use [mise](https://mise.jdx.dev/) for pinned Blood and
Bun tools plus Clang, `ar`, `curl`, `unzip`, `shasum` and libcurl 7.80+ with
HTTPS and development headers; Xcode Command Line Tools suffice on Apple
Silicon. Setup downloads build inputs and the archive is specific to the
build machine's OS and architecture. Review `mise.toml` before trusting it.

```sh
mise trust
mise install
mise exec -- blood pkg fetch
mise exec -- blood run lab/setup_sqlite.blood
mise exec -- bun install --cwd helper --frozen-lockfile --ignore-scripts
mise run companion-build
```

The archive contains the Blood CLI, its server plugin and licenses. OpenCode
supplies the plugin runtime. Pick one installation path.

### mise

Use an empty installation directory and a shell with mise activated; this
works without Homebrew. The version comes from `package.blood`.

```sh
version=$(sed -n 's/^    version: "\(.*\)"/\1/p' package.blood)
install_dir="${XDG_DATA_HOME:-$HOME/.local/share}/broski-packages/$version"
mkdir -p "$install_dir"
tar -xzf "dist/homebrew-broski/broski-$version.tar.gz" -C "$install_dir"
mise link "github:altaywtf/broski@$version" "$install_dir"
mise use -g "github:altaywtf/broski@$version"
```

### Homebrew

Copy the generated formula and archive together into a vacant disposable
local tap path; the formula checks the archive digest before installing.
This local tap is `altaywtf/broski-local/broski`, separate from the retired
`altaywtf/broski` tap and the published `altaywtf/tap/broski` formula.

```sh
tap="$(brew --repository)/Library/Taps/altaywtf/homebrew-broski-local"
mkdir -p "$(dirname "$tap")"
mkdir "$tap" && cp -R dist/homebrew-broski/. "$tap/"
brew trust --formula altaywtf/broski-local/broski
brew install --formula altaywtf/broski-local/broski
```

## Adopt and follow

Run `broski setup` as the local owner. It creates `$XDG_DATA_HOME/broski`
(default `~/.local/share/broski`) and installs a loader in
`$XDG_CONFIG_HOME/opencode/plugins/broski` (default
`~/.config/opencode/plugins/broski`). Rerun setup after changing
installations; existing responsibilities stay. From OpenCode's command
palette use **Copy session ID**, then set `ses_home` to the private session
ID and `ses_project` to an independent project session ID:

```sh
broski adopt ses_home
broski track ses_project "Check the nightly build"
```

Restart OpenCode to load the plugin. Commands record choices locally and the
plugin validates sessions on the next model request. Use independent
sessions on the same service, outside forks and subagents, up to eight
projects with one task each. Role, tasks, status, session IDs and evidence
message IDs go to the adopted conversation's configured model; project
message text stays local. Use a trusted account, provider and plugins: other
programs with access to your account can read the store.

Send `Broski: cancel` as the entire project-session message to cancel that
responsibility; remote work needs separate confirmation that it stopped.
Other new messages put the task in review. Pending inputs, incomplete reads
and inaccessible sources hold the task; idle sessions never prove completion.

Ask “Who are you, what are you following and what changed?” in the adopted
conversation. Before a model step the plugin reads authorized history,
including before compaction, up to 1,000 user messages per project from
enrollment, and starts no turns while you are away. `broski brief` works
offline and shows the last saved check, which may be stale. Cancelled tasks
free slots; the snapshot keeps the 16 most recent cancellations. A failed
refresh can warn a conversation already identified; failed adoption checks
add nothing. Check `broski brief` and store permissions before relying on old
answers.

To change a task, `broski untrack ses_project` then track again; `broski
detach` removes all grants and adoption. Neither edits OpenCode history or
retracts delivered information. The hook adds the snapshot only to the
adopted root session; forked history can still copy messages already there.

## Follow work on another service

In the source build, short `track` still means this service; existing
projects keep their grant, history, holds and cancellation state. For a
read-only project on another service, supply its private OpenCode
registration and values from the owner:

```sh
broski track ses_project "Check the build" "$registration" "$hostname" "$created_ms" "$directory" build-owner
```

Use the owner's `/api/info` hostname and session `time.created` and
`location.directory`, with a short owner label such as `build-owner`. The
snapshot uses label and project number for external projects and omits
session ID to avoid pointing at a local copy; a model still controls wording
and can recall IDs from earlier conversations. The owner must be accessible
through an authenticated native loopback registration (`service.json`, owner
only). Use a trusted registration directory. Keep one private store per assistant
service. Broski creates no transport, copies no credentials and never
searches other services for a session. It refuses a second grant for the
same ID. Only local projects can send reports or receive handoffs.

Each check validates registration, process and independent session and pins
host, creation time, project, directory and registration directory identity
on first success. The service may restart in place; changed identity, moved
or archived sessions, inaccessible service or incomplete history put work on
hold, removing Broski's snapshot and managed tools while native turns remain.
OpenCode supplies no stable server certificate here, so the trusted
registration directory is part of identity and must not point at another
installation or clone. Moving a session into a native worktree of the same
repository changes its directory and puts tracking on hold: Broski reports
the reason in `broski brief` and does not re-bind. Confirm with `broski
untrack SESSION` and track again; moving back restores tracking without a
new grant. `state: active` describes responsibility; `execution` observes
`/api/session/active` as running, idle or unknown, where only a successful
read establishes idle. Unfinished idle work keeps missing evidence across
restarts; review and pending input suspend follow-up. A local lead's idle
hook can save activity or a confirmed handoff, but a later check must confirm
idle. One hidden reminder per evidence change can appear on the next eligible
step naming project, receipt, action and missing evidence without task text.
External services have no event subscription; a native callback can start a
step, idle alone never wakes the assistant, and no delivery is retried.
Offline observations can be stale.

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

These tools ship in the [source build](#build-the-local-package) after that
release. Run `broski setup` from that build and restart OpenCode; grants
carry over and the plugin supplies both roles' guidance without instruction
files or UI plugins. In the adopted conversation ask “Hand off the nightly build
check to its project lead.” `broski_handoff` takes the project number from
the private snapshot, wakes that project with **Broski · handoff** and shares
the task through its lead's model context; tracking alone starts no work.
Change the task by untracking and tracking again. The lead keeps details;
`broski_report` accepts a category and optional topic such as access or
verification, and the assistant gets labels, project reference and evidence
message ID.

- **Milestone or addressable blocker:** the next normal step picks up a
  quiet synthetic update without starting a turn.
- **Owner decision or serious failure:** a synthetic steer such as
  **Project #2 · decision** or **Project #2 · failure** can start a paid
  turn at the next eligible step, including pending approval. The assistant
  gives a short alert; check the project for details.

**Enforced:** the plugin checks calling session, same-service roots, current
grant, project input and native tool permissions. A handoff needs an
ordinary prompt as latest input. Each task allows one handoff, one report per
category and topic and up to four urgent reports; each is reserved before
delivery. A crash or ambiguous failure can lose a wake; check `broski brief`
and both sessions before reassigning. A saved report proves neither delivery
nor completion, and withdrawal cannot recall an in-flight wake.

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
run as the local owner with the adopted session ID:

```sh
broski coordinator ses_home on
# To return to ordinary tool use:
broski coordinator ses_home off
```

A loaded plugin with coordinator support checks this before each model step
and tool call, leaves running work alone, keeps it across `setup` and clears
it on `detach`. The assistant handles conversation, questions, native
subagents and tracked handoffs; ask it to delegate a build, then send a
follow-up while the worker runs. The worker has its own session and
permissions and the assistant can answer before it finishes.

For optional read-only memory, pass the absolute path of the adopted
workspace as the final argument to `on`. This enables one fixed native shell
command there reading up to 32 rows of `current_memory` with SQLite safe
mode, a read-only connection and a VM instruction limit. Use a trusted
owner-only directory with private `memory.db` of at most 1 MiB and a
compatible `sqlite3` on PATH; returned rows enter the conversation. Omit the
directory to disable this exception.

### Choose models for delegation

With coordinator mode enabled, save two preferences using available chat
model references (`provider/model` or `provider/model#variant`):

```sh
broski model ses_home worker "$worker_model"
broski model ses_home coordinator "$coordinator_model"
```

Adopted and independent sessions keep OpenCode's saved selection: Broski
does not intercept primary requests or rewrite session selections, so manual
choices persist and offline sessions stay usable. It creates no coordinator
session; the saved coordinator preference is stored as a default and no
supported Broski path applies it automatically. Choose a model in OpenCode's
picker or pass one natively; external services control their own models.

For native `subagent` calls from the adopted assistant and descendants, the
plugin supplies the worker preference before validation for new and resumed
workers. An explicit model argument wins and changes affect later calls;
missing worker settings, unavailable models and busy-worker switches fail
instead of inheriting the parent. These checks need a loaded plugin and
readable configuration and cannot intercept other clients or a generation in
flight. Local project leads keep their own selection and get the worker
preference as optional guidance; Broski does not force it on local leads or
children, change remote settings or install on other machines. `broski model
ses_home off` removes both settings; coordinator off or detach also clears
them.

### Do one thing here

Name one tool on the first line of a new message, for example:

```text
Broski: here shell
Run git status --short here.
```

Review exact arguments in the confirmation form. The first matching call in
the immediate response can ask once; confirm within 60 seconds. A new queued
input, dismissal or expiry invalidates the request. Native permissions still
apply and a confirmed operation can delay further replies. Supported names
are `shell`, `read`, `glob`, `grep`, `websearch`, `edit`, `write` and `patch`
where available; shell background and persistent options are excluded. Use
trusted clients: other authorized clients can submit prompts and answer
forms.

### Limits

OpenCode 2.7.0's `execute.before` hook rejects other model tool calls before
execution, including parallel calls and outer Code Mode `execute` programs;
nested calls also hit the guard. Direct session shell/API actions,
provider-side execution, plugin internals and previously started work fall
outside it. A missing plugin or unavailable store at startup can prevent
discovery of the opt-in; other plugins must be trusted. The guard cannot
guarantee a response time or interrupt a generation, permission wait or
confirmation.

## Verify locally

After building, run `mise run companion` on macOS. The lab installs the
archive in a temporary home, runs OpenCode under `sandbox-exec` with only its
loopback ports, and kills it between turns. It checks the outgoing model
request, saved brief and reopened database, including cancellation past a
compacted first page, a discarded refresh response, a held shell, pending
input, a native worker and the protected session answering before worker
release. Use `bun helper/fixture/companion.ts /path/to/archive.tar.gz` for a
modified archive, and `BROSKI_LAB_TUI=1` for a disposable TUI checking notice
labels and a scripted reply. Model comprehension, power loss and remote
cancellation remain untested.
