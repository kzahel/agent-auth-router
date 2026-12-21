# Router ownership and live administration

AAR owns accounts, pools, ordered membership, policy and allocation cursors.
Integrations own only scoped use grants. Pairing creates an identity with no
account or pool access. An owner grant follows the current pool membership;
adding an account alone grants nothing. Disconnecting an integration revokes
its pins without deleting pools or affecting other clients. Round-robin startup
reservations and the committed cursor are shared across authorized clients.

## Authority

The existing private `control.sock` serves both protocol namespaces. It requires
an owner-only state directory, a mode-0600 socket, `Host: localhost` and no
browser Origin. `/v1/owner/*` additionally requires the distinct random
`aar_owner_…` credential in mode-0600 `owner.key`. Integration `aar_ctl_…`
credentials cannot administer. Neither token type can infer. This is an
explicit API authority boundary, not a sandbox against the same OS user.

The desktop's native bridge and CLI read the owner key; the web view receives
metadata only in the management window. The web dashboard uses its own
browser sessions and never receives the owner key. A separate embedded sign-in window can
receive ephemeral CLI output through its own native PTY bridge. Owner POST
operations include `overview`, `providers`, `diagnostics`,
`profiles/discover`, `profiles/inspect`, `accounts/add`, `accounts/set-nickname`, `accounts/set-usage-ceiling`, `accounts/set-credit-use`, `accounts/set-enabled`, `accounts/retire` (legacy), `accounts/removal-preview`, `accounts/remove`, `accounts/login`,
`accounts/login-status`, `accounts/open-login`, `accounts/cancel-login`,
`accounts/refresh`, `accounts/renew`, `accounts/use-limit-reset`, `pools/save`, `pools/remove`,
`grants/save`, `integrations/revoke`, `clients/add`, `clients/revoke`, `stop`,
`shutdown` and `restart` (`aar serve` only), plus `accounts/login-command`, CLI-only `accounts/quotas`, `metrics/snapshot`, `metrics/history`,
`requests/recent`, the settings operations (`settings/request-compression`,
`settings/limit-resets`, `settings/claude-limit-reset-redeem`, `settings/show-fable-quota`,
`settings/experimental-providers`) and the CLI-only `dashboard/code`, `dashboard/sessions` and
`dashboard/revoke`. UIs reach a policy-limited subset through the
[app protocol](dashboard.md#app-protocol) on the separate private `app.sock`.
`accounts/login-status` returns a sign-in state (`ready`, `idle`, `renewing`,
`renewal_failed`, `login_required`, `signed_out` or `unusable`) and access-token
expiry; see [observable states](auth-lifecycle.md#intended-observable-states).
Owner account metadata includes the absolute profile folder, optional nickname and
credential storage kind. Integration metadata does not expose these local details.
Account IDs are stable and generated when omitted; nickname edits use the account
revision and never change profile identity. Empty nicknames remove the label.

The desktop opens the bundled `terminal-login <id>` CLI in macOS Terminal or
a separate embedded xterm.js window, chosen at runtime in Settings. Both
use the same core login lease. The native PTY bridge binds input, output and resize
to the calling sign-in window, which cannot invoke management commands. It has
a 256 KiB unread-output ceiling, 4 KiB input-message bound and a disconnect
watchdog; output is never persisted. Closing the window cancels the process
group, with bounded escalation and draining to avoid stalled terminal writers.
Internal owner-only `accounts/terminal-begin`, `accounts/terminal-attach`,
`accounts/terminal-status` and `accounts/terminal-end` operations track the runner
and its official CLI process under a per-login nonce. These endpoints, process
IDs and nonce are never exposed to the web view or integrators. The core holds
the renewal/lifecycle exclusion until the child has exited, cancels on runner
loss or a ten-minute deadline, and escalates termination after three seconds.
The earlier headless `accounts/login` API remains available to CLI callers.

The terminal runner asks whether to show a sign-in link (Enter's default) or
open a browser on the computer running AAR. Agents use `--browser link` by
default without a preference question. They use `--browser open` only after
an explicit request, clarifying which computer if needed: the AAR computer
may differ from the user's chat device. Link mode uses Codex device login and
sets Claude's supported `BROWSER` opener override to `/usr/bin/true`, retaining
the CLI's printed URL without opening a browser. The override is scoped to
that login child and is not inherited from arbitrary caller environment.

All use bounded JSON bodies and the same running mutation authority.

`aar owner <operation>` reads JSON from stdin. It contacts the running router,
or temporarily starts the core when offline. Interactive `accounts/login`
requires `aar serve` or the desktop app to keep its CLI process alive.
Socket binding serializes writers;
headless startup refuses occupied endpoints. Desktop startup can quarantine a
private socket after repeated connection refusal and unchanged inode checks. `account add`, client mutation and renewal
also use this authority. There is no owner API on the inference HTTP listener.
Account addition supports a stable ID, provider and optional dedicated home,
credential-store choice and supported official helper. The desktop creates its
profile under the private state directory. No arbitrary helper argv is accepted
through enrollment. New coordinators join the live map without rebuilding peers.

Existing-profile enrollment (2026-10-04) is explicit: `accounts/add` with
`enrollment: "existing"` requires a folder and inspects its supported credential
store and direct-provider configuration before registering it. It never creates
configuration or credential files or changes folder permissions. Discovery lists
only normal/environment profile directories, without reading credentials. Owner
inspection returns sanitized status/expiry; it does not contact the provider or
prove live access. Existing Codex non-file stores are refused without migration,
even if an old `auth.json` remains. File-store and provider endpoint overrides
must match the supported router contract.

On macOS, Claude's normal `~/.claude` profile can explicitly use
`claude-keychain-default`, selecting only `Claude Code-credentials` and leaving
`CLAUDE_CONFIG_DIR` unset for official login. `claude-keychain` retains the
profile-derived service for explicitly set configuration directories, including
when that directory happens to be `~/.claude`. The inspection UI lets the owner
choose either or file storage; readers never fall back between them. These are
version-specific readers, covered by synthetic tests, not new live-consent or
renewal claims. Accounts retain their store choice after restart. Every routed
credential read observes the current store, including changes by an ordinary CLI;
AAR's own login exclusion cannot lock unrelated CLI processes.

Pool/grant/account edits require the last observed revision. Stale edits fail
with 409. Account provider/profile identity cannot be edited. Retirement retains
a disabled tombstone and the credential profile; the ID cannot be reused.
Observations are invalidated on account changes, and generation checks discard
late catalog/quota results. Admission rechecks grants after asynchronous reads.
Explicit CLI login excludes renewal for that account; it has a bounded lifetime,
a cancel operation and safe metadata only. Browser consent remains a human step.
The CLI owns token exchange and persistence.

Integration discovery includes `directAccountAccess`; accounts visible solely
through pools cannot be used for direct standalone allocation. Pool allocations
must retain the exact pool grant and membership. An owner may alternatively set
`grantAll: true` on a specific integration (via `grants/save`, `pairings/approve`,
`aar connection grant <id-or-name> --all`, `aar pairing approve CODE --all`, or
the **All pools and accounts (ongoing)** toggle in the UI) to grant ongoing
access to every current and future non-deleted pool and non-retired account,
subject to experimental-provider enablement. Pairing still defaults to no
access (`grantAll: false`). `aar connection list|grant|revoke` administers
paired connections from the CLI. Removing a grant (including turning `grantAll`
off), member or account blocks future requests without account substitution.
Already accepted streams may finish. Owner metadata includes affected committed
binding counts. Usage/catalog refresh remains explicit and per account.

## Limit resets

`overview` reports `limitResetsEnabled` (**Show limit resets**) and
`claudeLimitResetRedeem` (**Use Claude limit resets**). While the first is on,
each Claude and Codex account's `quota.limitResets.resets[]` rows carry the
provider's opaque `id` (or null), which names the reset to use.

`settings/claude-limit-reset-redeem` takes `{}` to read or
`{ "enabled": boolean }` to write, and answers `{ "enabled": boolean }`. It is
off by default and stored in `settings.json` only while on.

`accounts/use-limit-reset` uses one reset for an account and rereads its quota:

```jsonc
// request
{ "id": "work",                // account id
  "resetId": "credit-1",       // a row's id: required for Claude; optional for Codex, which then picks
  "idempotencyKey": "6f1c…" }  // 8–128 printable characters without spaces; a UUID for Claude
// answer
{ "accountId": "work", "provider": "codex",
  "outcome": "reset",          // or nothing_to_reset, no_credit, already_redeemed, not_usable, unconfirmed
  "message": "Codex reset the account's usage limits",
  "quotaRefreshed": true }     // the quota, resets included, was read again after the provider answered
```

Refusals: 400 for an invalid `id`, `idempotencyKey` or `resetId` (including
`null`; omit it instead), a Claude request without `resetId` (`Claude limit
reset requires a grant id; refresh usage first`), or a provider other than
Claude and Codex; 403 `Enable Show limit resets in Settings first` and, for
Claude, `Enable Claude limit-reset redemption in Settings first`; 404 for an
unknown account; 409 for a retired or disabled account, a use already
running for the account, a router stopping or restarting, an account signing
in, or a credential the provider refused; 502 when the provider refused or
redirected the request; 429 when Claude rate limited it. The settings and
the account are checked again just before the provider is asked, after any
wait for the account's renewal, sign-in or token renewal, with the same
refusals.

`unconfirmed` means the request may have reached the provider and been used
without an answer: check the quota before trying again. For Codex, a retry
with the same `idempotencyKey` does not use a second reset (Codex's schema
says so). For Claude that is unverified, so no such promise is made; keep
the key and the `resetId` for a retry so it at least targets the same grant.
Messages are router text, never provider output. The provider is asked once;
the router never retries. A use in progress blocks `restart --now`, and none
starts once a stop or restart is under way. The operation has a 120-second
budget, which the control socket and `ownerRequest` allow. The web dashboard
and desktop reach both operations only as the owner; a view-only browser and
integrations cannot. Provider details and what is inferred are in
[sources](sources.md#using-a-reset).

On the router host, `aar account use-reset <id> [--reset-id ID]
[--idempotency-key KEY] [--json]` calls this operation over the owner's Unix
control socket, through the running router or a core it starts briefly when
none is running. It is not available on Windows. It generates a UUID key
unless `--idempotency-key` is given; a given key or `--reset-id`, even an
empty one, is sent unchanged for the router to validate. It prints
`outcome: message`, or with `--json` the answer plus the `idempotencyKey` it
used, without a retry command. An `unconfirmed` answer prints the key and a
retry command; so does, on stderr and with `--json` too, a failure after the
request may have reached the router (a dropped connection, a timeout, an
unreadable reply or an unexpected router error). Check the quota before
retrying, since a same-key retry is promised not to use a second reset only
for Codex. The command keeps the state directory and quotes each value for
the shell. A refusal, or a failure before the router was reached (the core
did not start, the socket did not connect), used nothing and prints no
retry. The exit status is 0 for `reset`, 2 for any other outcome, and 1 for
a refusal or error.

## Migration

Control schema 3 removes integration ownership from pools and converts each
legacy owner relationship into a pool use grant. It preserves router and pool
IDs, ordered members, cursor, binding IDs/token hashes, cancellation records,
revocation and direct-account grants. Names do not merge identities. Unmodified
legacy state initially grants no new account access.

Private `.pre-v3` backups retain the original control/accounts/clients state.
The account and manual-client registries use versioned envelopes so old array
writers fail instead of overwriting live state. New readers accept legacy arrays
until the exclusive upgrade completes. Writes fsync before atomic rename;
control publication follows registry upgrades, so an interrupted migration can
be retried. Downgrade is unsupported. Restore a complete consistent backup only
with all router and administration processes stopped.

`router-owned-pools-v1` explicitly advertises the new authority contract alongside
`pools-v1` for allocation/overview compatibility. Integration pool mutation is
403; owner mutation uses the owner namespace. Integration overviews report
`canManagePools: false`. YA capability 116 hides editing, preserves legacy router
fallbacks, and keeps pool-only accounts out of direct allocation choices.

See [desktop setup](../desktop/README.md), [control](control.md),
[pools](pools.md) and the [implementation plan](router-owned-pools-and-desktop.md).

## Desktop lifecycle (0.1.4)

Closing the management window hides it. Quit stops the router and app, including
accepted streams, managed helper processes and official sign-ins. An attached
router is also shut down through authenticated owner IPC. `stop` remains the
idle-only operation used before updates; owner-only `shutdown` requires the
current router ID and cancels active work. Integration credentials cannot use it.

`desktop-serve` holds a private stdin pipe to the app. EOF (including an app
crash) triggers shutdown. The ordinary headless CLI remains independently usable;
the desktop exposes no keep-running mode. Startup errors use a bounded safe
message envelope, never raw provider output or configuration contents.

## Restarting `aar serve` (2026-10-11)

`aar restart [--quiet-seconds N] [--cancel]` asks a running `aar serve` to
restart with the code currently on disk once it is idle. The owner `restart`
operation takes the current `routerId`, an optional `quietSeconds` (1 to 600,
default 5) and `cancel`. It returns at once; a repeat replaces the pending
request's quiet period.

- **Idle** uses the same checks as `stop`, without excluding the caller:
  proxied requests, control and app calls, usage and catalog reads, renewals,
  sign-ins and terminal logins. The router polls every half second and needs
  the whole quiet period clear.
- **Restart** closes the listeners and lets anything accepted in the meantime
  finish; nothing is interrupted. The new process reads the same state, so
  pins, client tokens, grants, the router ID and dashboard sessions carry
  over. Quota and catalog observations are in memory and start unknown, as
  after any restart; automatic admission refreshes them.
- **Process shape:** CLI `serve` is a small parent that runs the router as a
  child process (`AAR_SERVE_CHILD=1`, with an IPC channel). The child exits
  with status 75 to ask for a restart. A crash after the child reported it was
  serving starts it again (see [crashes](#crashes-and-the-log-file-2026-10-25));
  status 0, a startup failure, or a signal the parent received ends the parent
  with that status. The parent forwards SIGINT and SIGTERM, and the child shuts
  down if the parent disappears, including after SIGKILL. `desktop-serve` is
  unchanged and refuses `restart`.
- **Gap:** new connections are refused from the moment the old router closes
  its listeners until the new one listens. Three local runs with a synthetic
  state measured 94 to 113 ms. A client request arriving then fails to connect;
  whether a given CLI retries that is not verified here.
- A router started before this change answers "unknown owner operation"; the
  command then asks for one manual restart. A new child that exits before it
  is serving ends `serve`, so the router checks the code first (see below).

- **WebSockets** (Codex `/codex/responses`, on the loopback and public
  listeners; 2026-12-11).
  - **What counts as busy.** Each upgrade handshake and each in-flight turn
    counts as a proxied request. An open WebSocket with no turn in flight
    does not, so warm idle Codex connections no longer hold an idle restart
    back.
  - **What a turn is.** Every client text message (Codex sends
    `response.create`) starts a turn. A client may start a turn before an
    earlier one on the same connection has ended, and each turn counts
    separately. Server events are attributed to the oldest turn. Each of
    `response.completed`, `response.failed`, `response.incomplete` or `error`
    ends one turn. A terminal event with no turn in flight ends nothing, so
    the count cannot underflow. A disconnect ends every turn on that
    connection.
  - **Limits.** Turns share `limits.maxActiveRequests` with HTTP requests. A
    turn that would exceed it is not forwarded: the client gets Close
    `1013 Try Again Later`, the upstream gets `1001`, and any earlier turn on
    that connection is cut and recorded as `503`.
    `limits.maxWebSocketConnections` (default 64) caps open connections
    separately, so idle sockets cannot exhaust descriptors. Past that cap an
    upgrade gets `503`.
  - **Graceful close** (idle restart, or `stop` without force):
    - New upgrades, and handshakes that have not yet bridged, get
      `503 retry-after: 1` at once, and their pending pool selection or
      upstream dial is aborted.
    - Each idle connection starts an RFC 6455 closing handshake with Close
      `1001 Going Away`, unmasked to the client and masked upstream. A busy
      connection starts it after its last in-flight turn's terminal event.
    - Turns still running after `limits.webSocketDrainTimeoutMs` (default 30
      seconds) are cut the same way and recorded as `503`. A ping/pong
      keepalive therefore cannot hold a close open.
    - A client that starts a new turn during the drain is closed with `1001`
      at once. That turn is not forwarded, and any earlier turn still
      finishing on the connection is cut and recorded as `503`.
  - **Closing handshake.** While it runs, the router forwards nothing more
    and keeps reading each side for the peer's Close. It ends a side's TCP
    connection only after that reply, or after the peer has gone. A side
    that is partway through relaying a frame is cut instead, because a Close
    cannot be spliced into a frame. A peer that does not answer within 2
    seconds is destroyed. A graceful close therefore takes at most the drain
    deadline plus that grace.
  - **Public listener.** Its `close()` refuses upgrades on connections it had
    already accepted with `503`, and drains its inference WebSockets through
    the router.
  - **Forced close.** `--now` and signals still destroy WebSockets without a
    Close.
  - **Tests.** `test/ws-proxy.test.ts` covers the accounting, overlapping
    turns, the `1013` refusal, the drain and its deadline, the closing
    handshake (no FIN before the peer's Close), handshake cancellation, both
    listeners and an idle restart deferred by a running turn.

`test/cli.test.ts` covers a restart held by an open stream and then completed
through the parent, identity and state carrying over, cancel, argument
validation, refusal under `desktop-serve`, Ctrl-C, and a killed parent taking
its router down.

### Immediate restart and the load check (2026-11-07)

Several sessions streaming back to back can keep the router from ever being
idle for a full second, so an idle restart may never happen. On 2026-11-07
that led to stopping the whole tmux session by hand to update a router. A
mistake in the start command then left it down, along with the agent whose
inference went through it.

`aar restart --now` (owner `restart` with `now: true`) restarts at once:

- Open proxied requests and usage reads are cut off, as `shutdown` does;
  clients retry. The router exits with status 75 like an idle restart, so the
  parent starts the current code in place. If closing takes more than ten
  seconds, it exits anyway.
- It is refused with 409 while a renewal, sign-in or terminal login runs:
  stopping an official CLI mid-renewal could lose a rotated credential.
- `now` cannot be combined with `quietSeconds`. It withdraws a pending idle
  restart, even if the load check then refuses it. The reply carries the old router's `pid`. The command then polls
  `overview`, which now includes `pid`, until a different process answers. It
  prints `restarted: router process OLD replaced by NEW`, or fails after 60
  seconds. A router older than `--now` would schedule an idle restart
  instead; the command reports that.

**Load check.** Before either kind of restart closes anything, the router runs
`<cli> --help` with the current code in a fresh process. That loads the whole
static import graph, so syntax errors and missing exports fail it. An
immediate restart is then refused with the error and its location. An idle
restart notes `restart abandoned` and keeps serving. It does not catch
failures later in startup, such as a port conflict or unreadable state.

`test/cli.test.ts` covers an open stream cut off by `--now`, the new process
and unchanged router ID, argument validation, and refusal of both kinds of
restart against a temporary copy of `src/` with a syntax error, with the old
router still serving.

## Crashes and the log file (2026-10-25)

A crash used to end `aar serve` for good: one request that hit an uncaught
exception ([#1](https://github.com/kzahel/agent-auth-router/issues/1)) took
down every routed session until someone restarted it by hand, and the stack
survived only in the terminal's scrollback. Restarting now keeps the router
available, and a crash record keeps each crash visible until it is fixed.

- **Crash handler:** under `serve` and `desktop-serve`, an uncaught exception
  or unhandled rejection is never survived. The router prints the sanitized
  stack, logs `router.crash`, appends a record to `<state>/crashes.json`,
  flushes the event log and exits with status 70.
- **Records:** `crashes.json` keeps the latest 50 records: time, pid, build,
  Node version, message and error code, and for exceptions up to 12 stack
  frames. Text passes the log sanitizer, and the home directory is shown as
  `~`. A router that dies without its handler (a signal, an abort, an
  out-of-memory exit) is recorded by the `serve` parent with its exit status
  or signal.
- **Restart:** the `serve` parent starts a crashed router again after 1, 2, 4
  and 8 seconds for the first to fourth crash within five minutes. The fifth
  crash in that window stops it, with a message in the terminal. A child that
  exits before it reports it is serving (an IPC `aar:ready` message) is a
  startup failure, and the parent exits rather than retrying. A signal during
  the wait stops `serve` without starting the router.
- **Visibility:** the overview lists unacknowledged crashes (no stack beyond
  the frame that threw). The dashboard shows the latest one in a banner until
  an owner dismisses it with `crashes/acknowledge`, which acknowledges that
  crash and every earlier one. `aar logs --crashes` prints every kept record
  with its stack frames.
- **Log file:** both serve modes copy every structured log line to
  `<state>/logs/router-<UTC date>.log`, a private file kept for 7 days. These
  are the same metadata-only, sanitized lines as stderr. `aar logs [--lines N]
  [--follow]` prints it; `AAR_LOG_FILE=0` turns it off. A file that cannot be
  written is reported once on stderr and then skipped.
- **Desktop gap:** the desktop app records crashes and keeps the log file, but
  does not yet start a crashed router again. The banner appears once it is
  started.

`test/crash.test.ts` covers records, sanitizing, acknowledgement, the log file
and the restart policy; `test/cli.test.ts` kills a real `serve` child and
checks the restart, the record, acknowledgement and `aar logs`.


## Account removal (0.1.5)

Desktop account actions are Disable/Enable (reversible) and Remove. The legacy
Retire API remains compatible but is no longer offered in the UI. Retired rows
can be removed too. Removal is owner-only, revision-checked and refuses active
routing, metadata work, or the selected account's renewal/sign-in.

Removal atomically drops the account row and reserves its old ID in
`accounts.json`'s `removedIds`. Only the ID is retained, not the profile path or
credentials. Pool membership and direct integration grants are cleaned up and
revisioned; startup completes that cleanup after a crash between registry writes.
Durable session pins and legacy gateway references cannot attach to a new
account. The same preserved folder can be enrolled using a fresh account ID.

`accounts/removal-preview` returns the selected path, current revision, deletion
eligibility/reason and an opaque filesystem identity. `accounts/remove` defaults
to keeping files. Deletion requires explicit `deleteProfile: true`, the matching
`home` and `deleteIdentity`. Only router-managed direct child directories are
eligible; imported/external homes, aliases, shared parent folders and other
filesystems are refused. Recursive deletion does not follow symlinks. The
account is disabled before deletion, and a filesystem failure leaves that row
available for recovery. Deleting a folder does not remove Keychain entries.

The confirmation dialog shows the exact folder, defaults deletion off on every
open, and leaves Cancel focused. Browser tests cover cancellation, failures,
retired rows, imported profiles and both removal choices. Synthetic core tests
cover scope, revision/identity checks, filesystem failure, preserved credentials,
reference cleanup, restart and non-revival of old account access.


## Automatic desktop observation (0.1.7)

Successful pairing or other external registry writes update an already-open
management window without Reload. Since the app protocol (see
[dashboard](dashboard.md#app-protocol)), the core emits a payload-free `change`
event after each registry write, and the native shell relays it from the
private `app.sock`. The earlier 250 ms registry-file watcher was removed. This
does not read credential files or perform provider requests. The UI coalesces
updates and preserves open editors.

Automatic reconnection only reattaches to a running owner; unlike explicit
**Start router** (formerly Reload), it cannot start the core. The native WebView smoke pairs through
the real private control socket after the empty Connections view is rendered,
then checks that the connection appears without a reload and that observation
cannot revive an explicitly stopped core.
