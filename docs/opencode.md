# Keep an existing OpenCode conversation

Use one trusted local OpenCode 2.7.0 service. Choose a private conversation
and keep using its existing agent, tools and history. You choose which
independent project sessions it can follow. Other clients of the same
account can still see ordinary conversation history.

Run `broski` in a terminal with no arguments for command usage. Use
`broski brief` for plugin saved state; `broski doctor` and `broski status`
diagnose the standalone terminal and daemon.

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
shared tap before upgrading; the old tap no longer provides
`altaywtf/broski/broski`. This updates the receipt even if the version is
unchanged:

```sh
brew update
brew tap altaywtf/tap
brew trust --formula altaywtf/tap/broski
brew reinstall altaywtf/tap/broski
```

In scripts, use `brew install altaywtf/tap/broski`.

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
supplies the plugin runtime. Extract it into a new directory and run setup
from there:

```sh
(
  set -eu
  version=$(sed -n 's/^    version: "\(.*\)"/\1/p' package.blood)
  printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || {
    echo "Invalid package version" >&2
    exit 1
  }
  root="${XDG_DATA_HOME:-$HOME/.local/share}/broski-packages"
  mkdir -p "$root"
  dir=$(mktemp -d "$root/$version.XXXXXX")
  tar -xzf "dist/homebrew-broski/broski-$version.tar.gz" -C "$dir"
  "$dir/bin/broski" setup
  printf 'Use %s\n' "$dir/bin/broski"
)
```

Use the printed executable path in place of `broski` below. Rerun setup
after changing installations; existing responsibilities stay.

## Adopt and follow

Run `broski setup` as the local owner if you have not run it yet. It creates
`$XDG_DATA_HOME/broski` (default `~/.local/share/broski`) and installs a
loader in `$XDG_CONFIG_HOME/opencode/plugins/broski` (default
`~/.config/opencode/plugins/broski`). From OpenCode's command palette use
**Copy session ID**, then replace `ses_home` with the private session ID and
`ses_project` with an independent project session ID:

```sh
broski adopt ses_home
broski track ses_project "Check the nightly build"
```

Restart OpenCode to load the plugin. The plugin validates sessions on the
next model request. Use independent sessions on the same service, outside
forks and subagents, up to eight projects with one task each. Role, tasks,
status, session IDs and evidence message IDs go to the adopted
conversation's configured model; project message text stays local. Use a
trusted account, provider and plugins: other programs with access to your
account can read the store.

Send `Broski: cancel` as the entire project-session message to cancel that
responsibility; remote work needs separate confirmation that it stopped.
Other new messages put the task in review. Pending inputs, incomplete reads
and inaccessible sources hold the task; idle sessions never prove completion.

Ask “Who are you, what are you following and what changed?” in the adopted
conversation. The plugin reads authorized history, including before
compaction, and starts no turns while you are away; observation alone does
not wake OpenCode and waits for the next turn. `broski brief` works offline
and shows the last saved check, which may be stale. Check `broski brief` and
store permissions before relying on old answers.

To change a task, `broski untrack ses_project` then track again;
`broski detach` removes all grants and adoption. Neither edits OpenCode
history or retracts delivered information. Updates go only to the adopted
root session; forked history can still copy messages already delivered.

## Follow work on another service

In the source build, short `track` still means this service; existing
projects keep their grant, history, holds and cancellation state. For a
read-only project on another service, replace `REGISTRATION`, `HOST`,
`CREATED_MS`, `DIRECTORY` and `LABEL` with the owner's values. For HTTPS,
replace `HTTPS_ORIGIN` and `PROFILE` instead of `REGISTRATION`:

```sh
broski track ses_project "Check the build" REGISTRATION HOST CREATED_MS DIRECTORY LABEL
broski track ses_project "Check the build" HTTPS_ORIGIN HOST CREATED_MS DIRECTORY LABEL PROFILE
```

Use the owner's `/api/info` hostname for `HOST` and session `time.created`
and `location.directory` for `CREATED_MS` and `DIRECTORY`, with a short
`LABEL` such as `build-owner`. Enrollment records observation only: it does
not wake the root, change its assignment or create a worker. For HTTPS,
`HTTPS_ORIGIN` is an exact `https://host:port` origin without path, query or
credentials. `PROFILE` is a
non-secret name in the trusted operator's `$HOME/.config/fnox/config.toml`;
its scoped `OPENCODE_PASSWORD` is resolved only by the native OpenCode client
for fixed read-only requests, and by the bundled helper for one fixed handoff
write after explicit one-off owner consent. No credential is stored in Broski or copied to
`service.json`. The selected profile is re-read on each refresh, so an
already-running assistant service picks up credential updates without
restart; its environment needs `fnox` and `opencode` on `PATH` and the same
`$HOME`. TLS verification and authentication stay with the native client,
and model input never supplies an endpoint or route. Only local projects can
send reports. External tracking stays read-only until the local owner grants
one remote handoff below.

For loopback, the owner must be accessible through an authenticated native
registration (`service.json`, owner only). Use a trusted registration
directory. Keep one private store per assistant service. Broski stores no
credentials, adds no proxy or credential store and never searches other
services for a session. It refuses a second grant for the same ID. Only local
projects can send reports; an external project can receive one owner-authorized
handoff below.

The service may restart in place. Tracking goes on hold if its registration,
HTTPS origin or identity changes, or the service or session becomes moved,
archived, inaccessible or its history is incomplete, removing Broski's
snapshot and managed tools while native turns remain. The trusted registration
directory is part of loopback identity and must not point at another
installation or clone; native TLS authenticates an HTTPS origin. Moving a
session into a native worktree of the same repository changes its directory
and puts tracking on hold: `broski brief` reports the reason and Broski does
not re-bind. Confirm with `broski untrack SESSION` and track again; moving
back restores tracking without a new grant. External services have no event
subscription; idle alone never wakes the assistant, and no delivery is
retried. Offline observations can be stale.

After independently checking the result, the owner can record that judgment
with `broski verify-outcome ses_project ACTION_ID`, replacing `ACTION_ID`
with the observed action ID. Verification closes follow-up, handoff and
reporting for this task and leaves the grant in place. Explicit withdrawal
still removes the project and its evidence.

## Check status directly

The adopted assistant can call the read-only `broski_projects` tool to refresh its permitted tracked projects without delegating or waking them. It returns each project's service and owner identity, lead activity, active and total direct child worker counts scoped to that exact native parent, worker state (`active`, `inactive`, `never` or `unknown`), meaningful background work, expected result, and latest allowed evidence with age. It distinguishes stopped, idle, waiting (including background work), running (including active children), offline, unknown and verified statuses. The tool takes no arguments and cannot enroll roots, wake them or change assignments. Workers and nested descendants are not offered the tool and are denied if they call it. A failed refresh returns the actual bounded reason without retry or worker fallback. The tool adds no grants, permissions, credentials, endpoints or wake authority.

### One remote handoff

Tracking an external project stays read-only. From the adopted conversation,
`broski_handoff` asks the local owner for one explicit one-off confirmation in
a native permission prompt (`broski_handoff_remote`) bound to the exact
service, root/project revision, lead session, owner label and assignment. The
request has `save: []`, so the choice cannot be saved or reused, and Broski
forces `ask` even when a standing permission allows the action. After the
owner replies, Broski revalidates the target and atomically records and
consumes the attempt before sending anything. No separate CLI command or
repeated request is required.

Chat answers, synthetic signals, tasks, agent responses, form prompts and
standing tool permissions are not consent. Native permission replies do not
carry a verified local owner identity and can be answered by any client with
service access; that remains the limitation of this one-off interaction.

As a headless fallback, the local owner can run after the project is current:

```sh
broski handoff-remote ses_project on
```

This grants one single-use handoff bound to the current service, root and
assignment. `off` withdraws it; `untrack` and `detach` also remove it. A new
task, root or revision needs a fresh opt-in. When a handoff is requested
without consent and no permission prompt can be answered, the refusal includes
the exact local command for that tracked target and sends nothing.

From the adopted conversation, `broski_handoff` still requires an ordinary
prompt, the `broski_handoff` permission and the current assignment. The remote
side is standard OpenCode and needs no Broski plugin; the handoff uses its
synthetic steer, labelled **Broski · handoff**, with the task data. A same-ID
session on another service is never selected.

Loopback handoff uses the authenticated native registration (`service.json`,
owner only) on the same host. HTTPS handoff uses the operator's fnox profile
for one fixed native write through the bundled `@opencode/client` helper. The
profile supplies only that child process's credential; ambient credentials are
removed, and no proxy, broker or alternate SSH is used. The helper refuses any
request other than the exact HTTPS origin, `POST /api/session/<id>/synthetic`
with the fixed handoff body, and sets `redirect: "error"`, so a redirect fails
closed without following or resending. The server receipt must match the
target session and type. Observation profiles and grants never authorize a
handoff.

Offline, wrong-owner, moved, archived, held or revoked projects are refused
before sending. After reservation, a lost or ambiguous response leaves one
attempt and is never retried automatically or on duplicate calls or restart.
Recover with `broski brief`: `reserved` is attempted, `accepted` is admitted,
`observed` is seen in remote history, and `verified_outcome` follows
`broski verify-outcome`. Reports from external leads remain local-only.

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

- **Milestone or addressable blocker:** picked up quietly without starting
  a turn.
- **Owner decision or serious failure:** a synthetic steer such as
  **Project #2 · decision** or **Project #2 · failure** can start a paid
  turn at the next eligible step, including pending approval. The assistant
  gives a short alert; check the project for details.

**Enforced:** the plugin checks calling session, same-service roots, current
grant, project input and native tool permissions. A handoff needs an
ordinary prompt as latest input. Each task allows one handoff, one report per
category and topic and up to four urgent reports. A crash or ambiguous
failure can lose a wake; check `broski brief` and both sessions before
reassigning. A saved report proves neither delivery nor completion, and
withdrawal cannot recall an in-flight wake.

**Boundary:** worker descendants of Broski-managed sessions lose the direct
Broski tools and OpenCode cross-session actions. Broski cannot isolate
pre-existing OpenCode access outside its hooks: generic shell, other plugins
or MCP tools, filesystem or credential access, and independent clients can
still reach OpenCode directly. Keep worker permissions and credentials
scoped accordingly.

**Guided:** the models choose when to hand off, classify progress, call
the tools and write replies. Set OpenCode permissions for `broski_handoff`
and `broski_report` for explicit approval. `broski_handoff_remote` always
requires a fresh one-off reply and cannot be saved. Managed inputs appear as
automated synthetic history in the user role; ordinary prompts and native
child-agent callbacks are left alone, so use the managed tools for this
route. Coordinator mode and reports use one local service; an external
handoff additionally needs the one-time consent above.

## Keep the assistant available

Coordinator mode is optional in the source build. After setup and adoption,
replace `ses_home` with the adopted session ID and enable it:

```sh
broski coordinator ses_home on
```

Coordinator mode survives `setup` and clears on `detach`. To return to
ordinary tool use, run `broski coordinator ses_home off`. The assistant
handles conversation, questions, native subagents and tracked handoffs; ask
it to delegate a build, then send a follow-up while the worker runs. The
worker has its own session and permissions and the assistant can answer
before it finishes.

For optional read-only memory, pass the absolute path of the adopted
workspace as the final argument to `on`. This enables one fixed native shell
command there reading up to 32 rows of `current_memory` with SQLite safe
mode and a VM instruction limit. Use a trusted owner-only directory with
private `memory.db` of at most 1 MiB and a compatible `sqlite3` on PATH;
returned rows enter the conversation. Omit the directory to disable this
exception.

### Choose models for delegation

With coordinator mode enabled, save two preferences using available chat
model references (`provider/model` or `provider/model#variant`). Replace
`provider/worker-model` and `provider/coordinator-model` with available
references:

```sh
broski model ses_home worker provider/worker-model
broski model ses_home coordinator provider/coordinator-model
```

Broski does not change a session's selected model. Choose models in
OpenCode's picker or pass one when creating a session; the saved coordinator
preference is not applied automatically. Native `subagent` calls from the
adopted assistant use the worker preference unless an explicit model argument
overrides it. Missing or unavailable worker models and busy-worker switches
fail instead of falling back. Local project leads receive the worker
preference as optional guidance, and external services keep their own models.
`broski model ses_home off` clears both preferences; coordinator off or
detach also clears them.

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

OpenCode 2.7.0's tool guard rejects other model tool calls before execution,
including parallel calls and outer Code Mode `execute` programs. Direct
session shell/API actions, provider-side execution, plugin internals and
previously started work fall outside it. A missing plugin or unavailable
store at startup can prevent the opt-in; other plugins must be trusted. The
guard cannot guarantee a response time or interrupt a generation, permission
wait or confirmation.

## Verify locally

After building, run `mise run companion` on macOS. It installs the archive in
a temporary home, runs OpenCode with only loopback ports and restarts it
between turns to check recovery. Use
`bun helper/fixture/companion.ts /path/to/archive.tar.gz` for a modified
archive. Model comprehension, power loss and remote cancellation remain
untested.
