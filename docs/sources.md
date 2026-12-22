# Source repositories and evidence

Initial research: 2026-10-02; follow-up inspections recorded through 2026-10-04.
Repository revisions below identify the local source
snapshots inspected during the discussion. They are research references, not
runtime dependencies. Recheck the deployed CLI versions before implementation.
Local checkouts at pinned revisions are managed by `scripts/references.py`; see
[reference/README.md](../reference/README.md).

## CLIProxyAPI and VibeProxy

| Repository | Inspected revision | Relevance |
| --- | --- | --- |
| [router-for-me/CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) | `6fecc6e5567912661654a4eaf9b8f5436facd1c2` | Provider protocols, OAuth ownership, routing, administration and risk surface |
| [automazeio/vibeproxy](https://github.com/automazeio/vibeproxy) | `1405d044ba9476083885c98e477ad6c3f40e203d` | macOS wrapper, bundled backend, request-rewriting listener, signing and Sparkle updates |

CLIProxyAPI implements its own OAuth browser flows, credential storage and
refresh. This project's intended distinction is delegated official-CLI refresh
and a much smaller provider/control surface. Useful pinned reference paths:

- [Claude browser login](https://github.com/router-for-me/CLIProxyAPI/blob/6fecc6e5567912661654a4eaf9b8f5436facd1c2/sdk/auth/claude.go)
- [Codex browser login](https://github.com/router-for-me/CLIProxyAPI/blob/6fecc6e5567912661654a4eaf9b8f5436facd1c2/sdk/auth/codex.go)
- [Claude OAuth exchange and refresh](https://github.com/router-for-me/CLIProxyAPI/blob/6fecc6e5567912661654a4eaf9b8f5436facd1c2/internal/auth/claude/anthropic_auth.go)
- [Codex OAuth exchange and refresh](https://github.com/router-for-me/CLIProxyAPI/blob/6fecc6e5567912661654a4eaf9b8f5436facd1c2/internal/auth/codex/openai_auth.go)
- [Credential refresh coordination](https://github.com/router-for-me/CLIProxyAPI/blob/6fecc6e5567912661654a4eaf9b8f5436facd1c2/sdk/cliproxy/auth/conductor_refresh.go)
- [Client authentication](https://github.com/router-for-me/CLIProxyAPI/blob/6fecc6e5567912661654a4eaf9b8f5436facd1c2/internal/access/config_access/provider.go)
- [Management authentication](https://github.com/router-for-me/CLIProxyAPI/blob/6fecc6e5567912661654a4eaf9b8f5436facd1c2/internal/api/handlers/management/handler.go)
- [Claude native and fallback token counting](https://github.com/router-for-me/CLIProxyAPI/blob/6fecc6e5567912661654a4eaf9b8f5436facd1c2/internal/runtime/executor/claude_executor_tokens.go)
- [Cross-protocol input-token estimates](https://github.com/router-for-me/CLIProxyAPI/blob/6fecc6e5567912661654a4eaf9b8f5436facd1c2/internal/runtime/executor/helps/claude_input_tokens.go)
- [Dependency graph](https://github.com/router-for-me/CLIProxyAPI/blob/6fecc6e5567912661654a4eaf9b8f5436facd1c2/go.mod)
- [VibeProxy additional Swift HTTP listener](https://github.com/automazeio/vibeproxy/blob/1405d044ba9476083885c98e477ad6c3f40e203d/src/Sources/ThinkingProxy.swift)
- [VibeProxy release workflow](https://github.com/automazeio/vibeproxy/blob/1405d044ba9476083885c98e477ad6c3f40e203d/.github/workflows/release.yml)

CLIProxyAPI is MIT-licensed. If code is adapted, preserve the required notices
and document what was reused. Disabling its features through configuration
does not remove the implementation or dependency surface from a bundled build.

A later route inspection also used CLIProxyAPI revision
`2044a01f422998de79a5da8015141b878886534d`. Neither inspected revision registered
Claude's `/api/hello` warmup path; see the
[versioned probe observations](prototype.md#the-claude-hello-probe). This is
source evidence, not a live compatibility test of CLIProxyAPI.

### Routing-policy follow-up (2026-10-04)

The [routing-policy research](routing-policies.md#reference-implementations)
records a fresh, separate inspection of CLIProxyAPI
`8ef43e4df3b216a42493105d31c2873b69191473` and VibeProxy
`f2aa365523dd739a114fb7bc73a58353c3737c49`, with pinned source links.
CLIProxyAPI exposes round robin, smooth weighted round robin and fill first,
plus optional session affinity; no built-in weekly-reset ranking was found in
the inspected selector/configuration paths. VibeProxy delegates backend routing.
These are source observations, not executed upstream tests or live behavior
verification. The document also specifies proposed AAR Most remaining and
Soonest weekly reset behavior; neither is implemented yet.

## Official CLI authentication

- [Codex authentication and credential storage](https://developers.openai.com/codex/auth)
  documents automatic renewal during use and file/OS-store modes.
- [Maintain Codex account auth in private CI/CD](https://learn.chatgpt.com/docs/auth/ci-cd-auth)
  documents running the official CLI and retaining the credential state it
  refreshes. Its recommendation for general automation is API keys. It is
  evidence for delegated renewal, not an endorsement of this gateway design.
- [Codex with externally supplied OAuth tokens](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server)
  describes renewal responsibility when the host supplies access tokens.
- [Claude Code authentication](https://code.claude.com/docs/en/authentication)
  documents isolated account configuration directories and credential behavior.
- [Reported Claude short-lived-command persistence issue](https://github.com/anthropics/claude-code/issues/95822)
  motivates verifying completed persistence. The report was read, not reproduced.

The initial inspected [openai/codex](https://github.com/openai/codex) revision is
`ee6814bfa4889fe9b2b3dcc9cc8bdd91effa8ab8`. Relevant paths:

- [Auth manager: proactive refresh, guarded reload and persistence](https://github.com/openai/codex/blob/ee6814bfa4889fe9b2b3dcc9cc8bdd91effa8ab8/codex-rs/login/src/auth/manager.rs)
- [CLI login status: loads/reports auth rather than forcing renewal](https://github.com/openai/codex/blob/ee6814bfa4889fe9b2b3dcc9cc8bdd91effa8ab8/codex-rs/cli/src/login.rs)
- [App-server account/auth operations to investigate](https://github.com/openai/codex/blob/ee6814bfa4889fe9b2b3dcc9cc8bdd91effa8ab8/codex-rs/app-server/src/request_processors/account_processor.rs)

The source checks access-token expiry near its own renewal window and has a
last-refresh-age fallback. Do not hardcode that policy into this project based
on one snapshot, and do not assume every source method is a supported public
CLI command.

The later refresh trace used revision
`44dd77b71e88c78295736bffd3dc3b684c13be6d`, with the scheduling, locking,
persistence and account-reporting paths linked in
[prototype source observations](prototype.md#source-trace-after-the-experiment).
These source snapshots are not proof that the installed CLI matches either
revision. The installed Codex 0.159.0 schema and live observations are recorded
separately in that document.

Quota interfaces used by the prototype:

- [Official Codex app-server documentation](https://learn.chatgpt.com/docs/app-server)
  describes `account/rateLimits/read`; the installed CLI's schema and real
  metadata response were inspected. Multi-bucket/legacy responses, durations
  and epoch-second reset values are normalized in `src/quotas.ts`.
- Claude Code 2.1.280's installed executable contains an internal
  `/api/oauth/usage` GET path and renders its JSON utilization as percentages.
  The authorized metadata read succeeded; this is not a documented public
  endpoint contract. Inference-header utilization is a fraction instead.
  See [quota observations and limits](prototype.md#authorized-quota-reads).
  The router no longer calls this endpoint directly.
- Claude usage now goes through the CLI's control protocol. Yep Anywhere
  `26727241ee2449095b729a369a82e811e47abcad` reads Claude usage with
  `@anthropic-ai/claude-agent-sdk` 0.3.283's
  `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET()` on a no-prompt
  session (`packages/server/src/sdk/providers/claude.ts`). That SDK starts the
  CLI with `--output-format stream-json --verbose --input-format stream-json`
  and writes `{"type":"control_request","request_id":…,"request":{"subtype":"get_usage"}}`
  after `initialize`. It maps `persistSession: false` to
  `--no-session-persistence`. The router speaks this protocol directly, without
  the SDK. The SDK labels the usage request experimental; it is not a stable
  public contract. See [the probe observations](prototype.md#claude-cli-control-probe).

### Limit resets

Both providers grant some accounts free resets of their usage limits. The
router can report how many an account holds and when they expire, and the
owner can use one (see [Using a reset](#using-a-reset) below). Quota reads
never use one. The **Show limit resets** setting (`settings/limit-resets`, stored
as `limitResets` in `settings.json`) is off by default and is read at each
quota read, so a change applies to the next one. While it is off, resets read
earlier are left out of the overview. They are kept in memory only.

- Codex 0.160.0's app-server schema (`codex app-server generate-json-schema`)
  has `rateLimitResetCredits` in the `account/rateLimits/read` answer:
  `availableCount` and `credits[]` with `status`, `title`, `grantedAt` and
  `expiresAt` in epoch seconds. Codex 0.177.3's schema also names each
  credit's required opaque `id`, a `resetType` and the statuses `available`,
  `redeeming`, `redeemed` and `unknown`; only `available` credits are listed,
  and the `id` is reported as the row's `id`. Detail rows come unless the request sets
  `excludeResetCreditDetails`, and the backend may list fewer credits than the
  count. The router reads them from the answer it already gets and sends the
  same request as before.
- Claude Code 2.1.322 reads its grants with
  `GET /api/oauth/usage?cedar_ember=1&skip_spend=1`, separately from the
  `get_usage` control reply, which does not include them. The `cedar_ember`
  block holds `grants[]` with `label`, `resets_total`, `resets_left`,
  `ends_at`, `usable_now` and `paused`. The endpoint is undocumented and named
  after an experiment. With the setting on, the router reads it once after
  each successful CLI usage read, with the access token the CLI has just
  renewed. The router does not renew the token, retry, follow redirects or
  keep the response body. The read has a 10-second deadline and a 256 KiB bound,
  and every field is optional. Any failure, including a missing block, is
  reported as the resets' `error`, and the quota read still succeeds.
  Claude lists grants only to its interactive CLI, which it tells apart by
  User-Agent. Probed 2026-11-16 on one profile whose claude.ai settings
  listed three resets: `claude-cli/2.1.322 (external, cli)` and
  `claude-cli/2.1.312 (external, cli)` returned all three; no User-Agent,
  `claude-code/2.1.322`, `claude-cli/2.1.322` alone and the Agent SDK's
  `claude-cli/2.1.322 (external, sdk-ts, agent-sdk/0.3.322)` were
  `eligible: false` with `ineligible_reason: "surface"`; and
  `claude-cli/2.0.0 (external, cli)` was refused as `cli_version`. The
  router therefore sends `claude-cli/<version> (external, cli)` on this read
  only. The version is the one the `claude` on PATH prints for `--version`.
  That CLI owns the login, and the string is the one it sends from a
  terminal. The version is cached per resolved binary, so an update is read
  on next use, and a failed read is retried after five minutes. Without a
  version the router skips the read and reports why. An ineligible answer
  is shown as unknown with its reason, not as zero resets. The CLI's
  `get_usage` and other control requests do not carry the grants. (Agent
  SDK `0.3.N` bundles Claude Code `2.1.N`.)
- Each reported reset row carries the provider's opaque `id` (Codex credit
  id; Claude grant `id`, or `grant_id`), or null. Ids are kept only when they
  are 1–160 identifier characters (`A–Z a–z 0–9 . _ : = + @ -`, starting
  alphanumeric, no `..`). Rows of the same label and expiry merge, keeping
  the first id, which names an available reset of that row.

#### Using a reset

`accounts/use-limit-reset` (owner and signed-in UI only; never a viewer or an
integration) asks the provider once to use one reset, then rereads the
account's quota. It requires **Show limit resets**; a Claude account also
requires the separate **Use Claude limit resets** setting
(`settings/claude-limit-reset-redeem`, stored as `claudeLimitResetRedeem`,
off by default), because Claude's endpoint is undocumented. One use runs at a
time per account; retired and disabled accounts are refused. Each provider
call runs under the account's credential lock, so it never overlaps a
router-run renewal or sign-in, and the account and both settings are checked
again immediately before the provider is asked (403 or 409 if they changed
while it waited). No step is retried. Router logs record metadata such as the
account, provider, outcome, HTTP status or exit code. Claude also logs the
caller UUID, request shape and CLI version, elapsed time, and the reply's
byte count, content type, recognized fields and codes, and provider request
ID when available. Logs omit credentials, bodies, organization and grant IDs,
provider text, and stderr.
See [owner management](owner-management.md#limit-resets) for the request and
answer.

- **Codex (verified schema).** Codex 0.177.3's app-server schema has
  `account/rateLimitResetCredit/consume` with params
  `{ idempotencyKey: string, creditId?: string | null }` ("A UUID is
  recommended; reuse the same value when retrying that attempt"; without
  `creditId` "the backend selects the next available credit") and the answer
  `{ outcome }`, one of `reset`, `nothingToReset`, `noCredit` or
  `alreadyRedeemed` (the same key already completed a reset). The router
  starts the profile's own `codex app-server` with the isolated helper
  environment, after the same provider-override check as a quota read, and
  sends only `initialize`, `initialized` and the consume call. Outcomes map
  to `reset`, `nothing_to_reset`, `no_credit` and `already_redeemed`; an
  unrecognized one is `unconfirmed`. Codex answers a failed or timed-out
  upstream consume of its own with a JSON-RPC internal error, after which
  the credit may be spent, so only these errors are refusals: a rejected
  credential (409) and a refused request, JSON-RPC `-32700`, `-32600`,
  `-32601` or `-32602` (502). Any other error, a timeout, or an exit after
  the call was written is `unconfirmed`; a retry with the same
  `idempotencyKey` is then safe by Codex's schema. Checked only against a
  synthetic app-server: no real credit has been consumed.
- **Claude (inferred, undocumented).** Claude Code 2.1.353 (Agent SDK
  0.3.353's native binary) is Bun bytecode: its string constants are
  readable, its code is not, and its string pool shares prefixes and
  suffixes, so a key's absence from the strings proves nothing. Observed:
  the path fragment `/reset_rate_limits` next to the CLI's own log lines
  (`[cedar-ember] no OAuth organization; cannot claim`, `refusing to claim
  with a malformed grant or request id`, `claim failed`, `unreadable claim
  response`); other organization routes spelled
  `/api/organizations/:orgUUID/…`; client state `nextGrantId`,
  `unsettledClaimGrantId`, `unsettledClaimRequestId` and
  `unsettledClaimEpoch`; status keys `next_grant_id`, `usable_now`,
  `resets_left_total`, `cooldown_until`, `use_requires_limit`,
  `next_available_at` and `in_experiment`; and the refusal names
  `unknown_grant`, `not_next_grant`, `grant_id_required`,
  `other_experiment`, `stamp_indeterminate`, `reset_unconfirmed`, `no_grant`,
  `needs_limit`, `cannot_clear` and `blocked_five_hour` / `_seven_day` /
  `_opus` / `_sonnet` / `_other`, with UI text such as "can't be used while
  you're at another limit it doesn't refill". The organization is
  `oauthAccount.organizationUuid` in Claude Code's global config, a key the
  binary also names: `<home>/.claude.json` for a dedicated
  `CLAUDE_CONFIG_DIR` profile, and `~/.claude.json` for the normal
  `~/.claude` profile, file-backed or Keychain, since a terminal uses it
  without `CLAUDE_CONFIG_DIR` (`~/.claude/.claude.json` only if that has
  none). It is not a credential and is not in the macOS Keychain entry. It
  is read through one non-blocking descriptor, only from a regular file of
  at most 16 MiB and never past the size it had when opened. From these, the
  router sends `POST /api/organizations/{organizationUuid}/reset_rate_limits`
  with body `{"grant_id": …, "request_id": …}` and the same headers and
  User-Agent as the grant read plus `content-type: application/json`. The
  key names `grant_id` and `request_id` are inferred from
  `grant_id_required`, `next_grant_id` and the CLI's "grant or request id"
  check; they have yet to be confirmed by a successful claim.
  `grant_id` must be the reset row's `id` (`resetId`): the router does not
  look up `next_grant_id` itself, because the next grant can change between
  an attempt and its retry, and a retry must not switch grants.
  `request_id` is the caller's `idempotencyKey`, which must be a UUID. The
  CLI keeps an unsettled claim's request id, presumably to settle it, but
  whether Claude deduplicates a repeated `request_id` is unverified: after
  `unconfirmed`, check the quota before trying again. Under the account's
  credential lock, a token within a minute of expiry is first renewed by the
  official CLI's usage read, and the claim is refused if it was not; the
  organization is read after that, with the token, so both come from one
  login. One POST: no redirects (a 3xx is a 502 refusal, not followed) or
  retries, a 10-second deadline, a 256 KiB bound and no retained body.
  Mapping (the router's reading of the names, not a contract): a 2xx is
  `reset` only when its body is an object with `ok`, `reset`, `success` or
  `claimed` true, or `status`, `outcome` or `result` of `reset`, `ok`,
  `succeeded`, `success`, `applied`, `claimed` or `completed`, with no
  `error` and no flag false; any other 2xx body, including `{}`, `null` or a
  bare value, is `unconfirmed`, since a success was never observed.
  `reset_unconfirmed`, `stamp_indeterminate`, 5xx, and a timeout or drop
  after connecting are `unconfirmed`; `no_grant` and `unknown_grant` are
  `no_credit`; `needs_limit` is `nothing_to_reset`; `not_next_grant`,
  `other_experiment`, `cannot_clear` and `blocked_*` are `not_usable`;
  `grant_id_required`, other 4xx, 401/403, 404 and 429 are errors. A code is
  read from `error.code`, `error.reason`, `error.type`, `code`, `reason`,
  `error`, `status` or `outcome`; only these listed names are recognized,
  and an unrecognized one is never shown to the owner.

  A live claim on 2026-12-22 with Claude Code 2.1.353 received HTTP 403
  (`error.type: "permission_error"`). Quota reads immediately before and
  after the POST showed 100% weekly usage and one remaining, usable full
  reset. A read-only follow-up with the same OAuth profile received
  `405 Allow: POST` at the claim path, and the OAuth profile endpoint reported
  the same organization UUID as the CLI configuration. The account was a
  Team member. These checks establish that the route exists and the login
  can read its profile and grant. The cause of the permission refusal and
  the accepted POST payload remain unverified.

  The 0.3.353 SDK exposes `get_usage` and has no reset-redemption control
  message. A loopback fixture with synthetic credentials captured the
  official CLI's usage read and exercised `/rate-limit-options` after a
  synthetic weekly limit. The CLI did not offer a reset in that fixture.
  A repeat with the enrolled OAuth profile, a read-only credential mount,
  and inference pointed at a local weekly-limit fixture also showed no
  reset option. The official claim POST and the menu after a real
  first-party inference refusal remain unobserved.

## Existing desktop and agent projects

| Repository | Inspected revision | Relevance |
| --- | --- | --- |
| [kzahel/desktop-release-kit](https://github.com/kzahel/desktop-release-kit) | `c8d96dd87cb244f96b0123c113b4da17bd698c37` | Tauri sidecar canary, signed packaging, update contracts and installed validation |
| [kzahel/machine-control](https://github.com/kzahel/machine-control) | `2b0d8856091e5b610acea0e19ada182acc3568e1` | Optional desktop operator shell with independent headless runtime |
| [kzahel/lid-awake](https://github.com/kzahel/lid-awake) | `b90bd6a63b3c716c3f24a81c33365ff704bbb6e2` | Small macOS tray application and signed/notarized Sparkle releases |
| [kzahel/yepanywhere](https://github.com/kzahel/yepanywhere) | Initial `4af8b18a194188dda7aa75f02f7cda8d5ac03035`; follow-up `e0105dde50067c2905b4566a339c9c00ee0af08c` | Native launch adapters, gateway services, subscription usage and direct profile-directory proposal |
| [pingdotgg/t3code](https://github.com/pingdotgg/t3code) | `99e08526e5ec84f294940cba5929841518c52fec` | Provider instances, router configuration and built-in CLIProxyAPI usage-source connection; no claim it bundles or owns the hub |

Specific related documents:

- [Desktop Release Kit overview](https://github.com/kzahel/desktop-release-kit/blob/c8d96dd87cb244f96b0123c113b4da17bd698c37/README.md)
- [Desktop update contract](https://github.com/kzahel/desktop-release-kit/blob/c8d96dd87cb244f96b0123c113b4da17bd698c37/contract/desktop-update-v1.md)
- [Machine Control desktop ownership](https://github.com/kzahel/machine-control/blob/2b0d8856091e5b610acea0e19ada182acc3568e1/desktop/README.md)
- [Yep Anywhere profile directories](https://github.com/kzahel/yepanywhere/blob/4af8b18a194188dda7aa75f02f7cda8d5ac03035/docs/tactical/133-provider-profile-directories.md)
- [Yep Anywhere gateway services](https://github.com/kzahel/yepanywhere/blob/4af8b18a194188dda7aa75f02f7cda8d5ac03035/topics/gateway-services.md)
- [YA subscription-usage contract at the follow-up revision](https://github.com/kzahel/yepanywhere/blob/e0105dde50067c2905b4566a339c9c00ee0af08c/topics/provider-subscription-usage.md)
- [T3 provider-instance identities and configuration](https://github.com/pingdotgg/t3code/blob/99e08526e5ec84f294940cba5929841518c52fec/packages/contracts/src/providerInstance.ts)
- [T3 Claude router configuration guidance](https://github.com/pingdotgg/t3code/blob/99e08526e5ec84f294940cba5929841518c52fec/docs/user/providers-claude.md)
- [T3 CLIProxyAPI management/usage adapter](https://github.com/pingdotgg/t3code/blob/99e08526e5ec84f294940cba5929841518c52fec/apps/server/src/usage/cliproxyApi.ts)
- [T3 usage-source scheduling and publishing](https://github.com/pingdotgg/t3code/blob/99e08526e5ec84f294940cba5929841518c52fec/apps/server/src/usage/UsageLimitSources.ts)

The Yep Anywhere proposal chooses a home for an official CLI session and leaves
all credentials with that CLI. This router instead reads provider credentials
to forward model API requests while delegating their renewal. Those are related
but different responsibilities. The agreed, optional integration is now recorded
in YA tactical 143 (`docs/tactical/143-agent-auth-router-integration.md`): it
keeps YA's native client state separate while AAR owns account access,
allocation and quota reads. The direct profile path remains independent. See
[the integration direction](plan.md#yep-anywhere-integration); the control API
and YA integration are not implemented.

The conversation began with [Theo's video](https://www.youtube.com/watch?v=D8PikZ1KhUo).
The exact custom fork discussed in that video was not identified, so no claims
about its source or security are part of this plan. The earlier reference to a
local `lid-control` project corresponded to the inspected `lid-awake` checkout.
