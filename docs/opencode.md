# Set up Broski in OpenCode

Use a trusted local OpenCode service. Match OpenCode to `@opencode/client`
in [plugin/package.json](../plugin/package.json).
Run `broski` without arguments to list installed commands.

## Install a release

**macOS:** The CLI has no Apple Developer ID signature or notarization.
Gatekeeper can reject direct downloads. Use mise or Homebrew for the CLI.
GitHub signs build provenance with Sigstore.

[Releases](https://github.com/altaywtf/broski/releases) are for Apple Silicon.
Only [v0.1.0](https://github.com/altaywtf/broski/releases/tag/v0.1.0) also has
Linux archives. For that older feature set, append `@0.1.0` to the mise
package below and use the OpenCode version named in
[its guide](https://github.com/altaywtf/broski/blob/v0.1.0/docs/opencode.md).
For current features, [build from source](#build-the-local-package).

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

Install `jq` and [prepare the build](lab.md#run-the-lab) through `mise run setup`.
Run `mise run companion-build` from the checkout root for this machine's OS
and architecture. For an existing installation, [back up your store](#upgrade-or-roll-back)
before running `broski setup` below. Extract the whole package:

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

Use the printed path for `broski`. The script already ran `broski setup`.
For a new installation, continue with [adoption](#adopt-and-follow).
For an upgrade, [restart and compare state](#upgrade-or-roll-back).

## Upgrade or roll back

Keep the previous package and [test both archives](#verify-locally) before
switching. Save `broski brief`, stop OpenCode and back up the entire
[private store](#adopt-and-follow), including `broski.db` and any SQLite
sidecars. Keep the directory mode `0700` and database mode `0600`.

**Before upgrading from v0.1.0:** Newer versions allow one handoff for each current
assignment, including existing external projects. Review tracked tasks and
native OpenCode permissions. To pause an external handoff, run
`broski handoff-remote ses_project off` with the new CLI before restarting.
Older versions do not recognize these pauses.

1. Upgrade the assistant's machine first. Run the new `broski setup` as the
   same owner with the same data and config paths. Never detach or re-enroll
   to upgrade. Setup upgrades the store, points the loader at the new CLI and
   plugin, and updates [Desktop links](#open-conversations-from-broski).
   - **mise:** Do this immediately. The old directory may disappear even a day later.
   - **Homebrew:** Setup replaces older `Cellar/broski/<version>` paths with
     `opt/broski`. That path survives `brew upgrade` and `brew cleanup`, but
     Desktop links still need setup.
2. Restart OpenCode. A reload replaces the monitor and connections but can
   leave old code loaded. Compare `broski brief` with the saved assignments,
   holds and cancellations.
3. Keep this machine online while updating other devices so they learn
   [which worker model to use](#choose-models-for-delegation).

**Roll back:** Stop OpenCode. For releases through v0.2.1, first
[remove only the plugin](#uninstall) (step 3). They install links separately,
so Desktop would list both. Run the tested previous package's `bin/broski setup`,
restart and repeat the comparison. This switches the loader without restoring
a database snapshot. If state differs, stop and preserve both copies.

## Uninstall

To clear worker models on other devices, [clear them while connected](#choose-models-for-delegation)
before stopping OpenCode.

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

This leaves the [store directory](#adopt-and-follow). To erase it too,
delete that folder. You can't undo this without a backup. Conversations
stay in OpenCode.

## Adopt and follow

Choose a private conversation for your assistant. It keeps its agent, tools
and history. Other clients on the account can still read that history.
Use independent sessions on the same service, one task per project session.
Forks and subagents are ineligible. Tasks must be nonblank plain text
of at most 512 bytes.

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

Restart OpenCode and ask the assistant what changed. On the next model
request the plugin validates sessions and checks authorized history,
including messages from before compaction. Tracking and observation start
no turns. Each assignment allows [one handoff](#handoffs).

`broski brief` shows the last saved check offline, with names and session IDs
for commands. Renames appear after the next check without changing the link.
Untitled sessions use the
start of the task. There's no fixed project count. The assistant sees the ten
most urgent in full and one line per remaining project, with at most 16
cancelled projects in its snapshot. [Check details](#check-status-directly)
before acting on an older observation.

**Privacy:** The adopted conversation's model receives the role, conversation
names and links, tasks, status, session IDs and evidence message IDs. The
summary and `broski brief` omit project message bodies, project numbers,
owner and service labels. Links carry only the session ID, creation time and
a host tag, never the raw hostname or service address. Use a trusted provider
and plugins. Other programs with access to your account can read the store.

### Stop tracking

Send `Broski: cancel` as the entire project message to cancel the assignment.
Check separately whether remote work stopped.

To change a task, `broski untrack ses_project` then track again;
`broski detach` removes all grants and adoption. Neither edits OpenCode
history or retracts delivered information. Updates go only to the adopted
root session; forked history can still copy messages already delivered.

## Open conversations from Broski

On the next launch, OpenCode Desktop asks **Enable plugin "Broski"?**
It needs no privileged capabilities. Expect the prompt again when files
change, including after setup from a new release.

Releases up to v0.2.1 kept this part in `plugins/broski-links`. Setup removes
that folder. If its files or permissions aren't the ones setup wrote, setup
leaves what it doesn't recognize and tells you.

Click a conversation name to open it. Desktop checks connected servers for
a matching host tag, session ID and creation time. It never falls back to
another server or a browser. Elsewhere, or with the plugin disabled, you
still see the name.

If two services on one machine hold copies of the same conversation and only
one is connected, the plugin cannot tell them apart and opens the connected
one.

Desktop reports invalid links, archived or missing conversations, multiple
matches, unavailable or disconnected servers, and failures to open a tab.

## Follow work on another service

As the assistant service account, choose one command: the first for a local
loopback service, the second for another host over HTTPS.

```sh
broski track ses_project "Check the build" REGISTRATION HOST CREATED_MS DIRECTORY LABEL
broski track ses_project "Check the build" HTTPS_ORIGIN HOST CREATED_MS DIRECTORY LABEL PROFILE
```

Use the owner's `/api/info` hostname for `HOST`, session `time.created` for
`CREATED_MS` and absolute `location.directory` for `DIRECTORY`. Pick a `LABEL`
like `build-owner` (1–40 ASCII letters, digits, underscores or hyphens).
Avoid `local` and any label containing `ses_`.

- **Loopback:** `REGISTRATION` is the absolute path to the owner's private, authenticated
  `service.json`. Its directory is part of the service identity. Never point
  it at a clone or another installation.
- **HTTPS:** Use an exact `https://host:port` origin without a path, query
  or credentials. For Windows projects, copy `location.directory` exactly,
  including case and separators. Quote it in your shell, for example
  `'C:\My Repo'` or `'C:/My Repo'`. Drive-relative paths, UNC shares and
  device paths are unsupported. `PROFILE` names a profile in `$HOME/.config/fnox/config.toml`.
  Set `OPENCODE_PASSWORD` in one encrypted profile per origin. The service
  needs the same `$HOME` and `fnox` on its `PATH` to connect and reconnect.
  The client keeps credentials in memory, verifies TLS and refuses redirects.
  Check the [clock requirements](remote-observation.md#external-projects-over-https).

Keep one private store per assistant service. Broski rejects duplicate
session IDs and checks only the service you chose for that assignment.
After a restart the HTTPS origin or loopback registration directory, host
and session identity must still match. Each service shares one authenticated
client and event stream for checks and handoffs. On reconnect Broski checks
for missed input before reporting activity.

When OpenCode confirms that a previously checked conversation was archived,
Broski stops tracking it. `broski brief` keeps the assignment as `archived`.
Reopening the conversation doesn't restore the assignment. To start a new
assignment, remove the old one with `broski untrack` and track it again.
Hiding a conversation in the sidebar has no effect. Broski checks the
session itself on refresh and checks remote sessions again on reconnect.

Check `broski brief` for holds. Identity changes, clones,
unverified moves, inaccessible services and incomplete history block
tracking. Native OpenCode turns remain available.

Broski follows moves to registered OpenCode worktrees of the same repository
when it can verify both directories against the project and worktree list.
It keeps the original location on record. Otherwise move back, or confirm
the new location before tracking it again.

## Check status directly

Ordinary turns use saved external observations. Ask the adopted assistant
to use [`broski_projects`](remote-observation.md) for a fresh check without
waking leads.

Only the owner can verify a result. Check it independently, then run
`broski verify-outcome ses_project ACTION_ID` with the current observed
action message ID. The task must be current, unanswered input cleared,
and the assignment neither cancelled nor already verified. Verification
ends follow-up and handoff but keeps access. Untracking removes the
project and its evidence.

### Continue one approved step

With coordinator mode on, the adopted assistant can arrange for a lead
to resume once while the assistant is idle. Both services need the updated
plugin. For example, if you already approved a build and its tests:

1. Agree on a fresh key such as `build-passed`. Each key works once per
   assignment, even if withdrawn. Tell the lead to call
   `broski_ready` with that key as its last tool only if the build passes
   and the tests can proceed. Skip it on failure, a blocker or an approval
   request.
2. Ask the assistant to use `broski_continue` with the exact conversation
   link, the same key and the step `Run the approved tests`. It can do this
   during the build or after the lead signals readiness. Pending steps
   expire after 24 hours.
3. Broski checks the same turn for a successful finish and the matching
   tool call. It checks the assignment and pending work again before sending
   a synthetic message. Idle status, a text reply or a missing verified
   outcome alone cannot start a turn.

Check `continuation` in `broski brief`. `armed` means pending. `claimed`
means Broski consumed the step, even if delivery couldn't be confirmed.
To withdraw a pending step, use `broski_continue` with the same link and
key and `step: null`. New user or device input in the adopted conversation
also cancels the pending step. While the lead is still working, the
assistant can register a replacement with a fresh key in a new message.
`broski coordinator ses_home off` disables continuation
for all assignments. Neither operation retracts a delivery already claimed.
If the service stops after claiming a step, check the lead's history.
Broski won't retry an uncertain delivery.
Before rolling back to an older plugin, turn coordinator mode off and
check that no steps remain armed. Re-enable it after verifying the store.

### One remote handoff

Both external routes support [handoffs](#handoffs) to stock OpenCode without
a remote plugin. The synthetic steer includes the task. Installing Broski
and tracking a project authorize the assistant to send that task once to
its lead, even if you don't ask for the handoff. This covers only the
current service, project root and assignment, even if another service has
the same session ID. OpenCode permissions still apply.

Pause an unused external handoff with `off`. Resume with `on` after the
service and root are verified:

```sh
broski handoff-remote ses_project off
broski handoff-remote ses_project on
```

Repeating `off` is safe. The pause survives restarts and refreshes and
shows in `broski brief` even offline. Neither command restores a used
attempt. `untrack` and `detach` remove the grant. A different task or
replacement root requires a new assignment.

## Handoffs

In the adopted conversation, ask **“Hand off the nightly build check to its
lead.”** Each assignment allows one `broski_handoff`. It wakes the lead
with **Broski · handoff**. For another service, see [remote authorization
and pauses](#one-remote-handoff). Attach native skills to prompts;
OpenCode's synthetic API doesn't accept them.

Use a session ID, name or exact [conversation link](#adopt-and-follow). All three link fields
must match. For ambiguous names, choose one of the listed links. For no
match, refresh the adopted conversation and copy a current link.

1. Broski checks the caller, grant and saved state before requesting permission.
   For external projects it waits until permission to read the live service.
2. After permission, it checks the service, root, history and input before
   reserving. A native child callback can continue a brief only if the child
   belongs to that parent and the parent transcript shows the delegation.
   The callback grants no authority.
3. A refusal before sending names the conversation and reason when known.
   Nothing was sent. Don't dispatch a worker. Check for pending
   input or jobs, an unanswered message, cancellation, verification, a move,
   archive, wrong owner, unverified root, unavailable service or history,
   revoked access, a paused or used handoff, or a busy or unreadable store.
   You can still write to the lead directly in the project conversation in OpenCode.

**Unconfirmed delivery:** A crash can lose a wake. If the store command
may have run, even an older CLI without a reason can leave a reservation.
Don't retry or dispatch a worker. Check `broski brief` and both sessions
before reassigning. Withdrawal can't recall an in-flight wake.
A reservation alone gives no instructions. A [fresh check](#check-status-directly)
can recover missing receipts by matching the original message ID and
assignment in the lead's history. Duplicate calls and restarts don't resend. Without a match,
delivery stays [unconfirmed](remote-observation.md#direct-assistant-status-path).

**Worker access:** In sessions managed by Broski, workers and their descendants
cannot use Broski tools or OpenCode cross-session actions. Shell commands,
other plugins, MCP tools and
independent clients can still reach OpenCode outside the plugin's hooks.
Limit workers' filesystem access, permissions and credentials accordingly.

**Permissions:** Models choose when to use tools and reply. For `broski_handoff`
and `broski_message` (including `broski_send`), `allow` sends silently,
`ask` prompts you and `deny` blocks the call. Use trusted clients:
OpenCode identifies the request but can't attest who replied.
Managed inputs appear as automated synthetic history
in the user role; ordinary prompts and native child-agent callbacks are
unchanged.

## Messages from your conversations

In another conversation, say **“Tell Broski to restart the nightly build.”**
You can use the adopted conversation's title too. `broski_message` sends
the conversation's own wording, even for untracked tasks or during review.
Subagents can't send messages and must report to their parent. The request
comes from the conversation, carries no user authority, grants no permissions
and can't authorize a handoff.

The sender chooses:

- **Action or answer needed:** The message wakes the assistant after its
  current answer. Urgent messages arrive at its next step. You see activity
  and a one-line update in the assistant chat; the message itself is hidden.
  The assistant can reply with `broski_send`.
- **For information:** No wake or visible message. The reader gets the
  notes together when it next works.

For troubleshooting, `opencode session export ses_home` shows recorded
history. Quiet notes go into model context and may be absent from the export.

After setup and adoption, local messaging needs no extra config. For each
other device:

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

Only the assistant's machine initiates the connection. After OpenCode restarts
on a device, open or use a conversation to start Broski there. Once paired,
the device holds outgoing messages while offline. The sender sees whether
delivery is complete or waiting. Don't resend: they arrive once on reconnect.

The assistant can also write first by link to an open, independent conversation
here or on a connected device. The recipient sees the sender. This doesn't
assign tracked work. Offline replies aren't queued. The assistant is told and
can safely retry an identical answer. If delivery of a new message is
uncertain, check before sending again.

### Passing on your words

For an approval, the assistant can select a message you wrote to it.
Broski copies your words unchanged, separates quotes and omits attached files.
It includes the send time, recent preceding assistant text (possibly cut
short) and a count of later messages. It doesn't check for later changes
of mind. Your words cover only what they say.

Broski refuses if the assistant hasn't read your latest input, the message is too long,
or it contains only quotes. It also rejects messages marked as coming from
another chat, schedule or goal, notes about pages or files, and quotes or
attachments combined with a chat link.

OpenCode doesn't record who sent a prompt, so two things look like your own words.
A program that can use OpenCode's API on the assistant's machine can post as you
there, and the assistant could pass that on to another device. A slash command
becomes its template, which may come from a repository or an MCP server.

### Switch assistants

A device answers to one assistant: the one adopted last. If you adopt another on
a second machine, each device switches to it when that machine connects. The
earlier assistant gets no more messages from there and tells you so. To switch
back, run `broski adopt ses_home` on the earlier machine again. It keeps your
tracked tasks.

Run `broski adopt ses_home` again after copying the store to another machine
or renaming the assistant's machine. Until then, devices answer to the machine they
know. If you go back to v0.4.0 after adopting with a later version, messages wait
on the devices until you upgrade again.

## Keep the assistant available

Coordinator mode is optional. After setup and adoption,
replace `ses_home` with the adopted session ID and enable it:

```sh
broski coordinator ses_home on
```

Coordinator mode survives `setup`. It takes no memory directory and ignores
any saved one. OpenCode controls tools and permissions. The assistant can
work directly or delegate to a worker with its own session and permissions.
Try asking a follow-up while a delegated build runs. A long foreground
command can delay replies.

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
This includes tracked conversations on paired devices, even while the assistant's
machine is offline. Follow-ups keep the worker's model by default. An explicit
model overrides the default, but you can't switch a running or mismatched
worker. Untracked conversations don't inherit the preference.

If a device lacks the chosen model, the call explains why no worker started.
After a plugin update, a paired device refuses new workers without an explicit
model until the assistant's machine reconnects and supplies its preferences.

`broski model ses_home off` clears both preferences. So does
`broski coordinator ses_home off`. `broski detach` disables coordinator mode
and clears preferences locally. Other devices keep their last worker model
unless you clear it first while they're connected.

## Verify locally

Follow the [installed package checks](lab.md#verify-the-installed-package).
Include a trusted previous archive to test upgrade and rollback.
