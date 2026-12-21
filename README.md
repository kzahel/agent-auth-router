# Agent Auth Router

Agent Auth Router pools Claude Code, Codex and Antigravity subscription accounts
across machines. It shows each account’s quota and reset windows, selects accounts
according to pool policy, and keeps sessions pinned to the account they started
with. [Yep Anywhere](https://github.com/kzahel/yepanywhere) can use pools for all
three providers.

Clients access AAR with revocable gateway tokens. The selected subscription
login supplies the upstream credential, and the official CLI owns sign-in,
credential storage and refresh. Provider API-key accounts and pay-as-you-go
API routing are outside the current scope. The dashboard shows what equivalent
usage would cost at published API prices. See [API-rate estimates](docs/pricing.md).

**Platforms:** the desktop app is macOS only for now (13.5 or newer, Apple
Silicon and Intel). It is a Tauri app, and Windows and Linux builds are
planned. The headless router and `aar` CLI also run on Linux.

## Install

Download the latest DMG from
[Releases](https://github.com/kzahel/agent-auth-router/releases/latest). The
app is signed and notarized, and updates itself after you confirm.
Antigravity routing is available in source builds from `main`. The published
`desktop-v0.1.15` DMG predates all Antigravity routing support. See the
[desktop development guide](desktop/README.md#develop-and-check) or the
[headless setup](#headless--cli) to run from source.

## Quick start

1. Open the app. It starts a local router, or attaches to one that is already
   running.
2. **Accounts → Add account.** Choose Claude Code, Codex or Antigravity and
   create a dedicated profile. You can also enroll an existing Claude Code or
   Codex profile.
3. Sign in with the official CLI. For Claude Code and Codex, use **Sign in**
   from the desktop app. For Antigravity, run the command printed by
   `aar account login-command <id>` on the router host, then turn on **Settings
   → Enable Antigravity routing**. Google may ask for phone verification.
   Antigravity quota requires `agy` 1.5.22 or newer.
   See the [Antigravity setup guide](docs/antigravity.md).
4. **Pools → Create pool.** Choose a provider, add its accounts and select
   Manual, Round robin, Most remaining or Weekly pace. **Refresh usage** shows
   quota left on each account.
5. Pair Yep Anywhere, then grant the pool to the specific Yep Anywhere
   connection under **Connections → Manage access**. Account and pool edits
   take effect live.

Closing the window keeps the router running in the tray; **Quit** stops it.
The **Dashboard** tab shows live traffic per account and pool: active streams,
input and output tokens, cache hits, and recent requests or sessions, with
history from 2 minutes to 30 days. History is kept in `history.db` in the state
directory for 30 days by default, adjustable in Settings, up to forever. Requests,
sessions and ranges show what the traffic would cost at the providers'
published API prices ([pricing](docs/pricing.md)). Request bodies pass
through unchanged by default; Settings can have the router compress them
upstream ([compression](docs/compression.md)). Settings can also show each
account's free usage-limit resets; the **Resets** tab lists them all by expiry,
marking those due within two weeks, a week and a day. This is off by default
because Claude reports them only through an undocumented endpoint, read
with the installed CLI's User-Agent ([sources](docs/sources.md#limit-resets)).
The owner can use a Codex reset once resets are shown; using a Claude reset
also needs its own setting, since Claude's claim endpoint is undocumented too
and its request was inferred from the CLI rather than documented
([using a reset](docs/sources.md#using-a-reset)). On the router host,
`aar account use-reset` does the same from the command line
([owner management](docs/owner-management.md#limit-resets)). See the
[desktop guide](desktop/README.md) for details.

## How it works

```text
Provider clients ---------- gateway tokens --> local router
                                                    |
                                      selected account access token
                                                    |
                                                    v
                                            respective provider

Official CLI helpers -- login / refresh --> isolated credential stores
                                                    ^
                                                    |
                                             router reads only
```

- AAR uses the enrolled account’s profile. Claude Code supports file storage
  and macOS Keychain. Codex and Antigravity use file storage, with Antigravity
  sign-in isolated in a dedicated home directory.
- When credentials are due for renewal, AAR runs the official CLI and checks
  whether it saved a replacement. The CLI owns OAuth exchange and refresh.
- Each pool holds accounts for one provider. AAR reads quota on demand through
  the provider CLI and uses rate-limit headers when available. While the dashboard
  is open, AAR refreshes enabled accounts with missing or stale quota or a passed
  reset, up to four at a time (see [dashboard](docs/dashboard.md#quota-freshness)).
  It keeps the last reading across restarts for display. Routing decisions use
  fresh observations.
- Token usage is read passively from each relayed response (numbers and the
  model name only), so the dashboard can graph traffic without changing the
  stream.
- By default the router listens on loopback. It forwards an allowlisted set of
  routes and headers to fixed upstream origins. The owner-only Unix control
  socket serves administration. An optional hosted listener supports
  [cross-host access behind TLS](docs/remote.md).

## Headless / CLI

The core is Node.js/TypeScript with no runtime dependencies and requires
Node 24 or newer.

```sh
npm install
npm ci --prefix ui && npm run build:ui          # the web dashboard's UI
npm run check                                   # typecheck + tests
npm run aar -- init
npm run aar -- account add work --provider claude --credential-store claude-keychain
npm run aar -- account login-command work       # run the printed official login
npm run aar -- client add laptop --claude work  # prints client configuration
npm run aar -- client add ci --claude-pool Work # sessions spread across a pool
npm run aar -- serve                            # prints a web dashboard sign-in link
npm run aar -- dashboard url                    # a new single-use dashboard link
npm run aar -- account quotas                   # quota percentages and resets (JSON)
npm run aar -- account use-reset work --reset-id <id> # use a reset listed by quotas (id optional for Codex)
npm run aar -- doctor --json                    # passive local diagnostics
npm run aar -- --help
```

Claude Code and Codex clients point at `http://127.0.0.1:8417/claude` or
`http://127.0.0.1:8417/codex`. Antigravity uses a per-session proxy in paired
Yep Anywhere or a [standalone CLI bridge](docs/antigravity.md#standalone-cli-bridge).
State defaults to `~/.agent-auth-router` and is shared with the desktop app.
Override the directory with `--state` or `AAR_STATE_DIR`.

A client can instead present its gateway token in an `x-aar-gateway-token`
header. Claude Code then keeps its own claude.ai login, which it needs to load
claude.ai connectors such as Claude Docs: set
`ANTHROPIC_CUSTOM_HEADERS='x-aar-gateway-token: <token>'` and leave
`ANTHROPIC_AUTH_TOKEN` unset. Inference still runs on the router's account;
the login's own `Authorization` is ignored and never forwarded, and connector
traffic goes from Claude Code to Anthropic without passing through the router.

`aar serve` also serves the desktop app's UI as a web dashboard on
`http://127.0.0.1:8418` (`--dashboard-port`, `AAR_DASHBOARD_PORT`,
`--no-dashboard`). Open the printed link once to sign that browser in; the
session lasts until you log out or run `aar dashboard revoke`. It is
loopback-only. See [the dashboard design](docs/dashboard.md).

For local viewing without signing in, use `npm run aar -- serve
--dashboard-public-readonly`. The Dashboard tab shows traffic and stored usage;
management tabs show a command to get a sign-in link. Editing still requires
sign-in. This option applies to the headless web server; the Tauri app uses
its native owner connection.

To host one router for several machines, run `aar serve --public-origin
https://aar.example.com` behind a TLS reverse proxy forwarding to
`127.0.0.1:8420`. Inference, `/control/` and the dashboard then share that
origin, and other machines pair by showing a code that you approve with
`aar pairing approve CODE` (add `--pool NAME` or `--all` for ongoing access to
all pools and accounts) or in the dashboard's Connections tab. Manage existing
connections from the CLI with `aar connection list|grant|revoke`. See
[the hosted router](docs/remote.md) for setup and client requirements.

For UI work, `npm run dev` rebuilds the UI in `ui/` whenever its source changes
and runs `aar serve --dev`, which reloads signed-in browsers after each rebuild.
The UI is React and TypeScript built with Vite; see [ui/README.md](ui/README.md).
After editing `src/`, run `aar restart` (or
`npm run aar restart`): the router restarts with the current code once nothing
has been in flight for five seconds, without interrupting a request.
`aar restart --now` restarts at once, cutting off open requests, and waits for
the new router to answer. Either kind is refused if the current code fails to
load. See
[restarting `aar serve`](docs/owner-management.md#restarting-aar-serve-2026-10-11).

`aar serve` starts the router again after a crash and records it; the
dashboard shows the crash until you dismiss it. The router's log is kept in
the state directory for seven days: `aar logs [--follow]` prints it and
`aar logs --crashes` prints recorded crashes. See
[crashes and the log file](docs/owner-management.md#crashes-and-the-log-file-2026-10-25).

A [`Dockerfile`](Dockerfile) packages the headless router with pinned `claude`
and `codex` CLIs, and [`docker/compose.yaml`](docker/compose.yaml) runs it as a
service with its state on a volume. For Antigravity, use a router host with
`agy` installed. See [Running the router in Docker](docs/docker.md).

## Limitations

- The desktop app is macOS only; Windows and Linux are coming. Windows also
  lacks the control socket.
- Claude Keychain storage is macOS only. On Linux, Claude accounts use file
  storage.
- Antigravity routing is opt-in and uses personal Google accounts. Google
  determines account eligibility.
- Subscription provider terms apply. Use AAR with your own accounts.

## Docs

- [Desktop app guide, development and signing](desktop/README.md)
- [Router ownership and live administration](docs/owner-management.md)
- [Pools and quota](docs/pools.md) and [routing policies](docs/routing-policies.md)
- [Local integration protocol](docs/control.md)
- [Live dashboard and headless web UI](docs/dashboard.md)
- [Event log for later analysis](docs/events.md)
- [Architecture and security boundaries](docs/architecture.md)
- [Credential lifecycle](docs/auth-lifecycle.md)
- [Opt-in Antigravity subscription routing](docs/antigravity.md)
- [Prototype history and observations](docs/prototype.md)
- [Source repositories and evidence](docs/sources.md)
- [Running the router in Docker](docs/docker.md)
- [Diagnostics and agent-guided setup skill](docs/diagnostics.md)

## License

[MIT](LICENSE), copyright (c) 2026 Kyle Graehl.
