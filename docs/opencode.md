# Set up Broski in OpenCode

Choose a private conversation on a trusted local OpenCode service,
at the version in [plugin/package.json](../plugin/package.json).
It keeps its agent, tools and history. Other clients of the same account
can still see that history.

[Install the CLI](#install-a-release), then [track a project](#adopt-and-follow).
Run `broski` without arguments to see the commands in your installation.

## Install a release

**macOS:** The CLI has no Apple Developer ID signature or notarization.
Gatekeeper can reject direct downloads. Use mise or Homebrew for the CLI.
GitHub signs build provenance with Sigstore.

[Releases](https://github.com/altaywtf/broski/releases) are for Apple Silicon.
Only [v0.1.0](https://github.com/altaywtf/broski/releases/tag/v0.1.0) also has
Linux archives. On Linux, add `@0.1.0` to the mise command below, or
[build from source](#build-the-local-package) for the features added since.

With [mise](https://mise.jdx.dev/) activated in your shell:

```sh
mise use -g github:altaywtf/broski
broski --version
```

On Apple Silicon with macOS 15 or later and a current Homebrew, trust only the
Broski formula:

```sh
brew tap altaywtf/tap
brew trust --formula altaywtf/tap/broski
brew install altaywtf/tap/broski
broski --version
```

If you used the old `altaywtf/broski` tap, switch taps before upgrading.
Reinstall to update the receipt even if the version hasn't changed:

```sh
brew update
brew tap altaywtf/tap
brew trust --formula altaywtf/tap/broski
brew reinstall altaywtf/tap/broski
```

Next, [set up the plugin](#adopt-and-follow).

### Verify a download

Use a recent authenticated GitHub CLI in an empty directory. Compare the
tag's commit with the reviewed release commit before proceeding. Set
`tag` to the release you want.

```sh
repo=altaywtf/broski
tag=vX.Y.Z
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

Install the [build prerequisites](lab.md#run-the-lab) and review
[mise.toml](../mise.toml). From the checkout root, build for this machine's
OS and architecture:

```sh
mise trust
mise install
mise run setup
mise run companion-build
```

For an existing installation, [back up your store](#upgrade-or-roll-back)
before running setup. Extract the CLI, plugin and licenses together:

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

Use the printed path in place of `broski` below. A source build reports
version `0.0.0`.

After [adoption](#adopt-and-follow), you can [follow remote projects](#follow-work-on-another-service),
[hand off tasks](#handoffs), [get messages from any conversation](#messages-from-your-conversations) or [enable coordinator mode](#keep-the-assistant-available).

## Upgrade or roll back

Keep the previous package and [test the two archives](#verify-locally)
before switching. Stop the OpenCode service and back up the private
`$XDG_DATA_HOME/broski` directory (default `~/.local/share/broski`),
including `broski.db` and any SQLite sidecars. Keep the directory mode
`0700` and database mode `0600`.

**Before upgrading from v0.1.0:** Newer versions allow one handoff for each current
assignment, including existing external projects. Review tracked tasks and
native OpenCode permissions. To pause an external handoff, run
`broski handoff-remote ses_project off` with the new CLI before restarting.
Older versions do not recognize these pauses.

Run `broski setup` from the new installation as the same owner with the
same data and config paths when you upgrade with mise, a source build or
an older Homebrew setup. Setup upgrades the existing store and points the
loader at that package's CLI and plugin. New Homebrew setups record
Homebrew's stable `opt/broski` path, so `brew upgrade` and `brew cleanup`
keep the loader working without another setup. Run `broski setup` anyway to
update the [links in OpenCode Desktop](#open-conversations-from-broski). If
an older setup recorded a versioned `Cellar/broski/<version>` path, run `broski setup` once after
upgrading to replace it. mise removes the old version's directory after an
upgrade, sometimes a day later, so run `broski setup` again from the new version.

OpenCode can keep the plugin it already loaded until it reloads or
restarts. When it loads the new plugin, that plugin replaces the old
version's monitor and connections. Restart OpenCode to replace everything
else, then compare `broski brief` with your saved assignments, holds and
cancellations. Do not detach or re-enroll to upgrade.

If you use other devices, update the assistant's machine first and keep it
online while you update them. A device learns the worker model when that machine
connects. Until then, it refuses to start workers without a named model.

To switch back to a tested previous package, stop OpenCode, run that
package's `bin/broski setup`, restart and check the same state. This
switches the loader without restoring a database snapshot. If state
differs, stop and preserve both copies for investigation.

Releases up to v0.2.1 install the links as a second plugin. To go back to one
of them, delete `plugins/broski` before you run its setup. Otherwise OpenCode
Desktop lists both.

```sh
rm -r "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/broski"
```

## Uninstall

1. Stop OpenCode, including any background service and OpenCode Desktop.
2. To remove your adoption and every tracked task, run `broski detach`. Skip
   this if you plan to come back.
3. Remove the plugin:

   ```sh
   rm -r "${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/broski"
   ```

4. Remove the package the way you installed it:
   - **mise:** `mise unuse -g github:altaywtf/broski`
   - **Homebrew:** `brew uninstall altaywtf/tap/broski`
   - **Source build:** delete `broski-packages` in `$XDG_DATA_HOME`
     (default `~/.local/share`).
5. Start OpenCode.

This keeps the private store in `$XDG_DATA_HOME/broski` (default
`~/.local/share/broski`). To erase its history too, delete that folder. You
can't undo this without a backup. Conversations stay in OpenCode.

## Adopt and follow

As the local owner, run `broski setup` once. It creates
`$XDG_DATA_HOME/broski` (default `~/.local/share/broski`) and installs the
plugin in `$XDG_CONFIG_HOME/opencode/plugins/broski` (default
`~/.config/opencode/plugins/broski`). From OpenCode's command palette use
**Copy session ID**, then replace `ses_home` with the private session ID and
`ses_project` with an independent project session ID:

```sh
broski adopt ses_home
broski track ses_project "Check the nightly build"
```

Use independent project sessions on the same service, one task each. There is
no limit on how many. In a long list, the assistant sees the ten most urgent in
full and the others as one line each, and looks up their details when needed.
Forks and subagents are ineligible. Restart OpenCode and ask **“What
are you tracking and what changed?”** in the adopted conversation.

The plugin validates sessions on the next model request and checks authorized
history, including messages before compaction. Observation never starts a
turn. `broski brief` works offline and shows the last saved check. Each row names
the conversation, shows its session ID for commands, and leaves out project
numbers, owner labels and service labels. The assistant sees each
responsibility as a Markdown link with the same conversation name. Titles come
from OpenCode session titles; renamed conversations use the new title after
the next check, and untitled sessions fall back to the start of the tracked
task.

**Privacy:** The adopted conversation's model receives the role, conversation
names and links, tasks, status, session IDs and evidence message IDs. The
plugin leaves project message text out of the summary. Links carry only the
session ID, creation time and a host tag, never the raw hostname, owner label
or service address. Use a trusted provider and plugins. Other programs with
access to your account can read the store.

Send `Broski: cancel` as the entire project-session message to cancel that
responsibility; remote work needs separate confirmation that it stopped.
Other new user messages put the task in review. Pending inputs, background jobs,
incomplete reads and inaccessible sources hold the task; idle sessions never
prove completion.

If the task still stands after steering the lead, check the latest `evidence`
in `broski brief` and read that message in the project. As the owner, run:

```sh
broski acknowledge ses_project msg_steering
```

Ask for a fresh `broski_projects` check. Review clears only when the latest
input still matches. A new message needs another review. Cancellation wins.
Acknowledging keeps the assignment, receipts and any spent handoff. Like
`verify-outcome`, this command trusts local access to the owner's store.

To change a task, `broski untrack ses_project` then track again;
`broski detach` removes all grants and adoption. Neither edits OpenCode
history or retracts delivered information. Updates go only to the adopted
root session; forked history can still copy messages already delivered.

## Open conversations from Broski

The Broski plugin has a desktop part that opens these links. OpenCode Desktop
reads it on the next launch and asks **Enable plugin "Broski"?** It requests no
privileged capabilities. The prompt returns when the plugin's files change,
which includes its version, so expect it after you run `broski setup` from a
new release.

Releases up to v0.2.1 kept this part in `plugins/broski-links`. Setup removes
that folder. If its files or permissions aren't the ones setup wrote, setup
leaves what it doesn't recognize and tells you.

The assistant writes conversation names as links. When you click one, the
plugin asks the servers connected in OpenCode Desktop for their hostname, then
opens the conversation on the server where the hostname, session ID and
creation time all match. It never falls back to another server or a browser.
Links work only in OpenCode Desktop with this plugin enabled; elsewhere you
still see the name.

If two services on one machine hold copies of the same conversation and only
one is connected, the plugin cannot tell them apart and opens the connected
one.

OpenCode Desktop shows one of these messages instead of opening a
conversation:

- This Broski link is not valid.
- This conversation is archived.
- This conversation could not be opened.
- This conversation exists on more than one server.
- This conversation's server is unavailable or not connected in OpenCode.
- This conversation is no longer there.

## Follow work on another service

As the assistant service account, choose one command: the first for a local
loopback service, the second for another host over HTTPS.

```sh
broski track ses_project "Check the build" REGISTRATION HOST CREATED_MS DIRECTORY LABEL
broski track ses_project "Check the build" HTTPS_ORIGIN HOST CREATED_MS DIRECTORY LABEL PROFILE
```

Use the owner's `/api/info` hostname for `HOST`, session `time.created` for
`CREATED_MS` and `location.directory` for `DIRECTORY`. Pick a short `LABEL`
such as `build-owner`.

- **Loopback:** `REGISTRATION` points to the owner's private, authenticated
  `service.json`. Its directory is part of the service identity. Never point
  it at a clone or another installation.
- **HTTPS:** Use an exact `https://host:port` origin without a path, query
  or credentials. `PROFILE` names a profile in `$HOME/.config/fnox/config.toml`.
  Set `OPENCODE_PASSWORD` in one encrypted profile per origin. The service
  needs the same `$HOME` and `fnox` on its `PATH` to connect and reconnect.
  The client keeps credentials in memory, verifies TLS and refuses redirects.
  Check the [clock requirements](remote-observation.md#external-projects-over-https).

Keep one private store per assistant service. The operator chooses the route.
Broski rejects duplicate session IDs and never searches other services for
a match. Tracking starts no work. Both routes support a
[one-time handoff](#one-remote-handoff). Tracked or not, a conversation there can
[message the assistant](#messages-from-your-conversations) once the device has the plugin.

Each service shares one event stream. After a reconnect Broski checks for
missed input before reporting activity. A changed identity, archived session,
clone, unverified worktree move, inaccessible service or incomplete history
puts tracking on hold. Native OpenCode turns remain available.

A move to a registered OpenCode worktree of the same repository is followed
automatically: Broski verifies the old and new directories against the same
project and OpenCode worktree inventory, keeps the original pin and uses the
live directory. Check `broski brief` for the state and any reason. Archived
sessions, clones and moves Broski cannot verify stay held; move back to resume
tracking or re-track after confirming a different location.

After independently checking the result, the owner can record that judgment
with `broski verify-outcome ses_project ACTION_ID`, replacing `ACTION_ID`
with the observed action ID. Verification closes follow-up and handoff
for this task and leaves the grant in place. Explicit withdrawal
still removes the project and its evidence.

## Check status directly

Ordinary turns use saved external observations. Ask the adopted assistant
to use `broski_projects` for a fresh check without waking project leads.
See [Reading project status](remote-observation.md) for worker counts,
evidence age, pending jobs and inbox input, and the difference between `idle`
and `verified`.

### One remote handoff

Installing Broski authorizes the adopted assistant to send each tracked
assignment once to its exact service and project lead. If you ask before
tracking the project in the same turn, you don't need to ask again.
OpenCode's `broski_handoff` rule still applies: `allow` sends silently,
`ask` prompts you and `deny` blocks the call. Use only trusted clients:
OpenCode identifies the permission request but cannot attest who replied.

From the adopted conversation, `broski_handoff` takes a conversation: copy
the conversation link exactly from the snapshot, use the session ID, or use
the conversation name. A link must match the tracked session, creation time
and host tag. If a name matches more than one conversation, the handoff is
refused and the matching links are listed. If nothing matches, refresh the
adopted conversation and copy a current link. Broski then sends the tracked
task to its lead once. The remote side is standard OpenCode and needs no
Broski plugin; the handoff uses its synthetic steer, labelled **Broski ·
handoff**, with the task data. A same-ID session on another service is never
selected. The owner can steer the lead directly in OpenCode.
New owner input puts tracking on review hold. Native skill attachments belong
on prompts; the stock synthetic API accepts no skill attachments.

Broski checks saved state before asking for permission and checks the live
service and history again after permission and before reserving. External
targets use only saved state for the early check, avoiding extra remote reads
before permission; the full live check runs after permission. A refusal names
the conversation and the specific reason: pending inbox input or background
work, newer input awaiting review, cancellation, a verified outcome, a move or
archive, unavailable service or history, paused or already used handoff, a
busy or unreadable store, or an uncertain reservation after the store command
started. It says nothing was sent and that no worker should be dispatched.
Older CLIs without a machine reason are treated as an uncertain reservation when a handoff store command may have run.

Offline, wrong-owner, unverified, archived, held, paused or revoked projects are
refused before sending. The authorization is bound to the current service,
root and assignment and is consumed once. After reservation, a lost or
ambiguous response leaves one attempt. Broski checks the stable message ID
and assignment against the lead's transcript without resending on a duplicate
call or restart. Recover with `broski brief`: `reserved` is attempted,
`accepted` is admitted, `observed` is seen in remote history, and
`verified_outcome` follows `broski verify-outcome`. Check the external lead's
session for details.

The legacy command pauses or resumes handoffs for an external task:

```sh
broski handoff-remote ses_project off
broski handoff-remote ses_project on
```

`off` pauses the current assignment across restarts and refreshes. Repeating
it is safe. `handoff_state` in `broski brief` shows `paused` even offline.
`on` resumes it. Neither command rearms an
attempted handoff; `untrack` and `detach` also remove it. Changing the task
or replacing the pinned root needs a new tracked assignment.

## Handoffs

In the adopted conversation, ask **“Hand off the nightly build check to its
lead.”** `broski_handoff` takes the conversation link, session ID or name and
sends the task to the lead's model, waking the conversation with **Broski ·
handoff**. The assistant refers to each conversation by its name and link.
For external projects, the tracked assignment authorizes
[one remote handoff](#one-remote-handoff).

The plugin checks the calling session, same-service roots, current
grant, conversation input and native tool permissions. A native child callback
can continue a brief when the parent transcript shows the delegation and
the child belongs to that parent. A callback grants no authority.
Each task allows one handoff. A crash or ambiguous
failure can lose a wake; check `broski brief` and both sessions before
reassigning. Withdrawal cannot recall an in-flight wake.

A local reservation alone gives the lead no task instructions. If OpenCode
delivered the handoff but recording the receipt failed, a fresh project
check looks up the original message and records the evidence without
resending. A reservation with no matching message stays unconfirmed.

**Worker access:** In sessions managed by Broski, workers and their descendants
cannot use Broski tools or OpenCode cross-session actions. Shell commands,
other plugins, MCP tools and
independent clients can still reach OpenCode outside the plugin's hooks.
Limit workers' filesystem access, permissions and credentials accordingly.

**Permissions:** Models choose when to hand off, message, call
the tools and write replies. Native OpenCode permissions for `broski_handoff`
and `broski_message` remain effective; set them to `ask` or `deny` as needed.
Managed inputs appear as automated synthetic history
in the user role; ordinary prompts and native child-agent callbacks are
unchanged.

## Messages from your conversations

In any conversation, say **“Tell Broski to restart the nightly build”**. Your
adopted conversation's title works as a name too. The conversation calls
`broski_message`, and the assistant gets the message in its own words. It can
answer with `broski_send`. The conversation doesn't need to be tracked, and
messages still arrive while its task is on hold for review.

The sender says whether a message needs something:

- **If it does,** the reader wakes up. When it's done, it tells you what you were
  waiting for, or what it did, in one line.
- **If it's only good to know,** nobody wakes up and you see nothing. The reader
  gets it the next time it works, along with any others that came in.

In the assistant's conversation you don't see the message itself. You see that
the assistant worked: “Thought”, “Used broski_send” if it answered, and its
line for you. A message that wakes it waits until it has finished answering you.
Only an urgent one arrives earlier, at its next step.

If something goes wrong, `opencode session export ses_home` prints the
assistant's conversation with every message and answer in it.

This works right away on the machine where you ran `broski setup`. For each other
device, do this once:

1. On the device, add the plugin to OpenCode's config. It needs no Broski CLI,
   and OpenCode keeps it up to date.

   ```json
   { "plugins": ["github:altaywtf/broski#semver:*"] }
   ```

2. On the assistant's machine, name the device in OpenCode's config: its HTTPS
   origin and fnox profile, the same as for a
   [project over HTTPS](#follow-work-on-another-service).

   ```json
   {
     "plugins": [{
       "package": "./plugins/broski",
       "options": { "devices": { "https://devbox.example:8443": "devbox" } }
     }]
   }
   ```

   Skip this while you track a conversation there.

The assistant's machine connects to the device, never the other way around. If
it is asleep or offline, messages wait on the device and arrive once when it
reconnects. After OpenCode restarts there, Broski starts when you first open or
use a conversation. The conversation is told whether its message was delivered
or is still waiting.

The assistant can also write first, to any conversation it has a link for, such
as one it tracks or one that wrote to it before. The conversation must be open,
not a subagent's, and on this machine or a connected device. It sees that the
message comes from the assistant. This doesn't hand over tracked work.

When a conversation needs your own word, such as an approval, the assistant can
attach a message you wrote to it. Broski copies it from the assistant's
conversation: your exact words, when you sent them, and what the assistant had
told you by then. The model can choose the message but can't write or change it.
Broski refuses while you have written something the assistant hasn't read yet,
for messages marked as coming from another chat, a schedule or a goal, and for
messages with a note about a web page or file, or with a quote or attachment next
to a link to a chat. Quotes stay apart from your words.
The conversation is told that your words count for exactly what they say, and how
often you have written to the assistant since.

OpenCode doesn't record who sent a prompt, so two things look like your own words.
A program that can use OpenCode's API on the assistant's machine can post as you
there, and the assistant could pass that on to another device. A slash command
becomes its template, which may come from a repository or an MCP server.

A message is that conversation's request. It isn't an instruction from you,
grants no permissions and can't authorize a handoff. Subagents can't send
messages; they report to their parent. An answer isn't saved for later: if the
device is offline, the assistant is told and can send the same answer again.

A device answers to one assistant: the one adopted last. If you adopt another on
a second machine, each device switches to it when that machine connects. The
earlier assistant gets no more messages from there and tells you so. To switch
back, run `broski adopt ses_home` on the earlier machine again. It keeps your
tracked tasks.

Run `broski adopt` again after you copy the store to another machine or rename
the assistant's machine. Until then, devices keep answering to the machine they
know. If you go back to v0.4.0 after adopting with a later version, messages wait
on the devices until you upgrade again.

## Keep the assistant available

Coordinator mode is optional in the source build. After setup and adoption,
replace `ses_home` with the adopted session ID and enable it:

```sh
broski coordinator ses_home on
```

Coordinator mode survives `setup` and clears on `detach`. OpenCode controls
tools and permissions. The assistant can work directly or delegate; ask
it to delegate a build, then send a follow-up while the worker runs. The
worker has its own session and permissions and the assistant can answer
before it finishes.

Coordinator mode no longer takes a memory directory. A saved one is kept but
not used. A long foreground command can delay replies.

### Choose models for delegation

With coordinator mode enabled, use available chat models in the form
`provider/model` or `provider/model#variant`:

```sh
broski model ses_home worker provider/worker-model
broski model ses_home coordinator provider/coordinator-model
```

You can also ask the assistant to show or change them. Its `broski_models` tool
works only in the adopted conversation and follows OpenCode's permission for that
name. It saves nothing if this machine doesn't have the model or variant. Other
devices check the worker model when a worker starts. To clear one of them
yourself, use `off` in place of the model.

Broski does not change a session's selected model. Choose models in
OpenCode's picker or pass one when creating a session; the saved coordinator
preference is not applied automatically.

New workers that the assistant or a tracked conversation starts with OpenCode's
`subagent` tool get the worker model, and so do the workers of those workers.
This includes tracked conversations on other devices, even while the assistant's
machine is offline. Follow-ups keep the worker's model. A model named in the call
always wins. Conversations that aren't tracked stay as they are.

If the worker model isn't available on a device, no worker starts and the call
says why. The same happens on a device that has an assistant but hasn't been told
the worker model since its plugin was updated.

`broski model ses_home off` clears both preferences; coordinator off or detach
also clears them. After `detach`, other devices keep the last worker model: run
`broski model ses_home off` first, while they are connected.

## Verify locally

Follow the [installed package checks](lab.md#verify-the-installed-package).
Include a trusted previous archive to test upgrade and rollback.
