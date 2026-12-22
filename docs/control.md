# Local integration protocol v1

Current ownership and schema-3 behavior: [owner management](owner-management.md).
Router pools are now owner-managed; integration-scoped editing and pairing-time
account snapshots below describe the legacy contract only.

Implemented first slice: Manual account bindings over owner-only macOS/Linux
Unix HTTP at `<state>/control.sock`. Windows control is unavailable. Inference
remains on its separate authenticated loopback listener. Integration-scoped
Manual/Round robin pools and a cached quota overview are
implemented; see [pool contracts](pools.md). Other policies and remote control
remain deferred. A public HTTPS listener with code-approved pairing is described in [remote](remote.md).

All operations use bounded JSON, `Host: localhost`, no Origin header and a
15-second request deadline. Responses contain metadata only; errors never include
raw upstream bodies. At most 16 control requests run concurrently. Catalogs are
single-flight per account and cached for 60 seconds; quota reads are coalesced
while running. Neither uses background polling.

- `GET /v1/info`: protocol 1, stable router ID, inference origin, capabilities.
- `POST /v1/pair`: owner bootstrap with `{id, name, tokenHash}`. The client
  creates and privately persists its random `aar_ctl_` token and UUID first.
  Only its SHA-256 hash crosses pairing. Repeating the same pair is idempotent;
  conflicting or revoked IDs cannot pair again. The grant snapshots all enabled
  enrolled accounts; later enrollment does not automatically widen it.
- All remaining operations require `Authorization: Bearer <control token>`.
- `GET /v1/accounts`: granted enrollment IDs, provider, enabled state and renewal
  support, without profile paths or provider account identity. Account entries
  here and in `/v1/overview` include `renewalWarning`, either `null` or
  `{state, expiresAt}`. It reports a failed early renewal while the current
  access token remains usable. The state is `login_required` or
  `renewal_failed`, and `expiresAt` is the ISO access-token expiry. When a new
  login is required, `loginExpiresAt` is the earlier of the access-token
  expiry and any saved login expiry. See [credential lifecycle](auth-lifecycle.md).
- `POST /v1/catalog`, `POST /v1/quotas`: `{accountId}`. Catalog discovery is
  possible before allocation. Catalog entries are evidence of model availability,
  not guaranteed entitlement. Quotas preserve the existing normalizer's limits.
  With `catalog-cli-models-v1`, a Claude catalog also carries `cliModels` and
  `cliModelsAt` once a discovery or refresh has read them (see
  [pools](pools.md#claude-cli-model-rows-2026-10-06)); the catalog request
  itself does not start the CLI. A request that reads the provider also renews
  the account's pool catalog evidence; a cached answer does not. Types are in
  `src/contract.ts`; the selection shape is pinned by `test/fixtures/contract/selection-claude.json`.
- `POST /v1/bindings/prepare`: `{id, accountId, provider, model, tokenHash}`.
  YA persists the allocation UUID and random `aar_` inference token before this
  request. The selected model must be in the account catalog. Identical repeats
  retain the same pin; conflicts are refused. Prepared tokens cannot infer and
  admission expires after five minutes.
- `POST /v1/bindings/commit`, `/cancel`, `/inspect`: `{id}` scoped to the
  integration. Commit durably activates the inference hash. For a pool binding
  it first rechecks the evidence and refuses a change, but not a few seconds of
  [age](pools.md#evidence-age-between-prepare-and-commit-2026-12-22). Cancel permanently
  revokes this binding. Committed pins survive restart and idle periods; failed
  native startup may retry the committed pin. This is not a cross-process atomic
  native-launch transaction.
- `POST /v1/disconnect`: `{}`. Revokes the integration and every derived
  inference credential for subsequent requests. Accepted streams may finish.
  Lost acknowledgements can be checked by the credential's subsequent 401.
- `POST /v1/dashboard` and `GET /v1/dashboard/stream`: read-only dashboard
  telemetry (capability `dashboard-telemetry-v1`), described below.

Control state stores hashes in one private, fsynced, atomically renamed JSON
file. State writes finish before acknowledgements or in-memory publication.
The socket owner is the sole writer. A pre-existing socket path is refused;
after an unclean exit an operator must verify and remove the stale socket.
Do not start two routers against one state directory. New accounts require a
router restart before use; disabling/removing an enrolled account immediately
blocks its derived credentials. Local bootstrap trusts the OS account; it does
not isolate mutually malicious processes running as that account.

The YA integration uses an immutable allocation ID independent of provider/YA
session-ID remapping. Downgrading YA with routed app data is unsupported. Native
compatibility and real renewal evidence remain separately recorded observations.

The agreed [router ownership and desktop plan](router-owned-pools-and-desktop.md)
replaces integration-owned pools and restart/re-pair enrollment as the target
architecture. That correction is not implemented yet; this document describes
the current behavior.

## Binding transport

`binding-transport-v1` advertises an additive `transport` on `prepare`,
`pools/prepare`, `commit` and `inspect` responses for every provider's
bindings. It tells the integration how its native client reaches inference, so
the integration does not assemble router URLs from the provider name. The type
is `BindingTransport` in `src/contract.ts`. A committed Codex binding returns:

```json
{
  "kind": "http-gateway-v1",
  "basePath": "/codex",
  "authMethods": ["bearer"],
  "modelCatalogPath": "/codex/models",
  "supportsWebsockets": true
}
```

With capability `codex-websocket-v1`, a Codex binding transport also sets
additive `supportsWebsockets: true`. Integrations that understand the field can
configure Codex with `supports_websockets = true` so multi-turn sessions send
incremental `response.create` frames over `GET /codex/responses` instead of
re-uploading full conversation and image history over stateless HTTP POST.
Older integrations ignore the additive field and keep using HTTP streaming.
Claude and Antigravity bindings omit `supportsWebsockets` and continue refusing
WebSocket upgrades with `501`.

Paths are rooted at the `inferenceOrigin` from `/v1/info`, so the same
description serves the loopback listener and a hosted origin. Their first
segment is always the binding's provider. A hosted origin sends only those
provider paths to inference, with `/control` reaching control and every other
path the dashboard, so an integration can refuse any other path. Claude also
offers `aar-gateway-header`, the `x-aar-gateway-token` header for a client
whose `Authorization` stays its own sign-in. The description holds no
credential. The client presents the binding token whose hash it registered at
prepare, and a prepared binding still cannot infer. A repeated commit or an
inspect returns the same description, which recovers a lost commit reply.
Cancelled bindings describe no transport.

An Antigravity binding describes `/antigravity` with `bearer` and no catalog
path. The description says how a request to the route presents the token,
not what `agy` can be given: `agy` sends its stored login to Google as well as
to the endpoint it is pointed at, so an integration keeps the binding token in
a loopback listener of its own and gives `agy` a local stand-in
([Antigravity](antigravity.md)). That listener needs no list of Cloud Code
calls. It must resolve each request target to a path below the described
route on the inference origin, and may then forward it: the router refuses a
path outside the provider's registered routes with 404, and another method on
a registered path with 405, before it checks the token. The router resolves
dot segments before matching, so a target that climbs out of `/antigravity`
names another provider's route, where an Antigravity token gets 403. Until
2026-11-25 these bindings carried no `transport`, and an integration that
expects none ignores the field.

Integrations without this capability keep building `inferenceOrigin` plus the
provider name, and those paths are unchanged. A later transport kind will be
offered only to an integration that names it in its prepare request, so one
that names none keeps receiving `http-gateway-v1`.

The control and hosted tests act as the integration: they reach inference and
the model catalog only through the returned paths, with both auth methods.
Yep Anywhere launches Claude and Codex from this field as of its commit
`f4c106fb1`, and Antigravity as of `9793c4832`, where its loopback listener
dropped its own list of Cloud Code calls. No released AAR build advertises
`binding-transport-v1` yet. The
[cross-repository suite](../integration/yepanywhere/README.md) runs the YA
commit in its [pin](../integration/yepanywhere/pin.json) against these sources
over the local control socket. It does not
cover the hosted origin.

## Experimental providers

An adapter in `EXPERIMENTAL_PROVIDERS` (today Antigravity) is off until the
router owner [turns it on](antigravity.md#turning-it-on). The capability
`antigravity-control-v1` says the router implements the provider, not that it
is on. While a provider is off:

- `/v1/selection` and `/v1/overview` list none of its accounts or pools and
  name it in `disabledProviders`. A selection reply names it only when it is
  the provider asked for.
- `/v1/bindings/prepare`, `/v1/pools/prepare`, `/v1/bindings/commit`,
  `/v1/bindings/inspect`, `/v1/catalog`, `/v1/quotas` and
  `/v1/overview/refresh` answer 409 with `code: "provider_disabled"` and
  `provider` when they name one of its accounts, pools or bindings.
- `GET /v1/accounts` still lists its granted accounts, and
  `/v1/bindings/cancel` still works.
- Inference on its route answers 403 to an authenticated client.

An integration should report that the router owner turned the provider off
and keep the session's pin: the same binding works again once it is back on.
Yep Anywhere reports it that way as of its commit `b01a2335a`; an older
build quotes the refusal's text inside its generic rejection.

## Dashboard telemetry (`dashboard-telemetry-v1`)

With capability `dashboard-telemetry-v1`, an authenticated integration
(`Authorization: Bearer aar_ctl_…`) may read passive, read-only dashboard
telemetry without owner credentials, filesystem paths (`home`,
`credentialStore`), or background polling when no stream is connected:

- `POST /v1/dashboard`: optional JSON body `{range?: "2m" | "10m" | "1h" | "24h" | "30d"}`
  (default `"24h"`, 400 on invalid range). Returns `{integrationId,
  integrationName, grantAll, showFableQuota, limitResetsEnabled, range,
  overview, live, requests, sessions, activity, cost}`:
  - `overview`: integration-scoped `/v1/overview` metadata, including
    `loginExpiresAt` and `renewalWarning` on accounts. It also includes
    `quota.limitResets` when `limitResetsEnabled` is true; each reset row's
    opaque provider `id` is shown, but using a reset is an owner operation
    (`accounts/use-limit-reset`) that integrations cannot call.
  - `live`: `{at, scopes, quota, quotaAt, quotaChecking}`. When `grantAll` is
    true, `scopes` includes `"all"`, granted `pool:<id>`, and visible
    `account:<id>`; when `grantAll` is false, `scopes` is `{}` and
    `quota`/`quotaAt`/`quotaChecking` are filtered to granted accounts so
    traffic rates from other clients on shared accounts are never exposed.
  - `requests` and `sessions`: each item carries `isSelf` (true when its
    binding belongs to this integration). When `grantAll` is true, visible
    router traffic is returned with accurate `isSelf` tags; when `grantAll` is
    false, only `isSelf` requests and sessions are returned.
  - `activity` and `cost`: populated when `grantAll` is true — `activity`
    (`cacheWrite`/`input`/`output`) is filtered to visible accounts, while
    `cost` (`{total, estimated, unpriced}`) is router-wide across enabled
    providers; both are `null` when `grantAll` is false.
- `GET /v1/dashboard/stream` (optional `?range=2m|10m|1h|24h|30d`, default
  `"24h"`): Server-Sent Events stream (`text/event-stream`,
  `cache-control: no-store`, `x-accel-buffering: no`). Authentication,
  `Origin`/`Host`, `range`, and stream capacity (max 2 concurrent streams per
  integration, max 8 total) are
  validated before sending SSE headers. Open streams do not count against the
  16-request control concurrency limit or router `busy` checks for idle
  `stop`/`restart`, and run a shared 1-second timer and metrics listener only
  while at least one stream is connected.
  - Emits `event: snapshot` immediately on connect, `event: live` every second,
    `event: request` on matching request updates, coalesced `event: overview` on
    registry/store/quota changes, `: keepalive` every ~15 seconds, and
    `event: revoked` (followed by clean close) immediately if the integration
    is revoked or its `grantAll` flag changes.

## Yep Anywhere manual integration

The repeatable [cross-repository integration suite](../integration/yepanywhere/README.md)
runs real AAR and pinned YA sources with synthetic native processes and upstreams
on Linux and macOS. It covers manual bindings, continuation, restart, interruption,
failed-launch cancellation, revocation and refusal to fall back to direct auth.
It also covers launching from the described binding transport, refusing an
unusable one, and one routed Antigravity session.

With AAR running, connect from YA's **Settings → Providers → Agent Auth Router**.
Choose an enrolled account and its model in **New Session → advanced options**.
YA keeps an independent client home and sends only derived inference credentials
to native Claude/Codex processes. Pairing snapshots enabled account grants.
Changing accounts requires a new session; a disconnected integration's sessions
cannot silently adopt a new pairing. Failed native startup in YA requests
binding cancellation, with durable retry if control is unavailable. Cancellation
remains possible when an account has since been disabled.

Verified on 2026-10-03 with isolated temporary YA/client homes: Claude Agent SDK
0.3.283 and Codex CLI 0.159.0 completed native adapter turns, continuation and
same-pin resume. The complete YA HTTP Codex path also passed restart/resume and
tool approval. These are live integration observations, not renewal or
cross-account continuation proofs. The synthetic AAR suite has 70 passing tests.

## Codex service tiers

`service-tiers-v1` advertises additive `CatalogModel.serviceTiers` rows mapped
from the account's upstream `service_tiers` (id, name and description). Missing
metadata grants no paid tier. Unknown valid tier ids are preserved; duplicates,
malformed rows and oversized lists/labels are bounded. Provider catalog defaults
are not applied.

Native integration `/v1/pools/prepare` and `/v1/bindings/prepare` accept optional
`serviceTier`. Omitted, null or `default` means Standard. A non-standard tier
must be advertised by the selected account's exact model. Automatic pool
allocation filters incompatible accounts; manual admission refuses them. Speed
participates in the durable retry identity and prepared pool bindings recheck it
at commit. A committed session keeps its account; later speed changes cannot
reselect it. Integrations validate those changes against the pinned catalog.
Existing requests without a tier retain their original retry identity.

This changes native integration admission. Gateway-client pool selection still
uses its existing model/quota rules; it does not parse request speed for account
selection. Inference request bodies continue to pass through unchanged by
default, including `service_tier`.

The manual official-CLI probe runs only synthetic credentials and loopback
upstreams, separately from CI's fake-CLI integration suite:

```sh
node scripts/probe-codex-service-tiers.mjs /absolute/codex /absolute/matching-codex/codex-rs/models-manager/models.json
```

It checks account-specific model discovery and captured Fast → Standard → Ultra
Fast requests through real AAR, including an explicit resumed turn. It does not
contact a provider, prove live entitlement, measure latency or test renewal.

On 2026-10-29, official Codex 0.160.0 and 0.165.0 passed that synthetic probe
with a model absent from their bundled catalogs. Four live Codex 0.165.0 turns
from an isolated YA instance also completed: new Fast, live Standard, live Fast
and Fast after a full YA restart, with one unchanged account/binding/token.
The main router was restarted through its idle-drain operation; existing grants
and bindings were preserved and test integrations revoked. The observer recorded
only outgoing request-tier metadata and native completion, not actual scheduling
latency. AAR's metrics omitted the provider's reported tier/usage for these live
responses; do not treat that absence as proof of Standard or zero consumption.
The cause of that metrics omission remains outside this admission change.
