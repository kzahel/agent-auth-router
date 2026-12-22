# Pools and quota overview

Current ownership and schema-3 behavior: [owner management](owner-management.md).
AAR owns single-provider pools; integrations receive use grants. Owner pool edits
and live enrollment require no restart or re-pairing. YA renders scoped metadata
and requests allocation; it cannot administer router-owned pools.

## Unified session discovery and thinking (2026-10-04)

The [unified selection plan](unified-session-selection.md) extends the unshipped router feature without a new compatibility gate. Authenticated POST `/v1/selection` with `provider` reads
current granted metadata and refreshes missing/stale catalogs for that provider.
It performs no inference. Discovery is bounded to 256 visible
accounts, four catalog requests globally, a 12-second caller deadline and
per-account coalescing/failure backoff. Cancellation stops admitting queued
discovery work; shared provider reads retain their own bounded deadline. Grants
are rechecked after asynchronous reads. Ordinary overview remains passive.
Since 2026-10-06 Claude discovery may also run the CLI usage probe; see
[Claude CLI model rows](#claude-cli-model-rows-2026-10-06).

Model rows retain provider-reported reasoning levels/defaults, adaptive-thinking
support and context size. Unknown capabilities remain unknown, never inferred
from a model's name. Codex's catalog shape was inspected at upstream revision
`06f82c123c6ed295f0ef19b5cbf49cf78bbc092e`; Claude's shape was inspected in YA's
installed Anthropic SDK model declarations. These are source observations, not
proof of every live account's capabilities.

Prepare accepts optional `thinking` (`auto`, `off`, or `on:low|medium|high|xhigh|max`).
Explicit effort requires matching account model evidence; YA's Max also accepts
native `ultra`. It participates in the durable allocation request identity, so
retries cannot change the requested settings or chosen account. Omitting the
field retains the previous protocol behavior. Pool policies still check quota
readiness independently of model/thinking compatibility. Existing pins retain
their allocation settings; YA validates deliberate subsequent setting changes
against the pinned account without rerunning pool selection.

## Most remaining and admission refresh (2026-10-04)

Policies are Manual, Round robin and **Most remaining**. The latter compares each
eligible account's minimum remaining percentage across applicable reported
windows, highest first. Automatic policies first prefer the fewest unexpired
startup reservations within the pool (Weekly pace, since
[version 3](#weekly-pace-version-3-spread-behind-pace-2026-11-08), only among
accounts behind pace); ties follow membership order after its
durable cursor. Commit advances the cursor once. These are relative percentages,
not estimates of remaining tokens or promises a session will fit.

New automatic admission refreshes missing/stale/failed evidence and windows whose
reset has passed. Fresh evidence is reused, except that
[evidence about to expire](#evidence-age-between-prepare-and-commit-2026-12-22) is
read again. Up to four account metadata reads run
at once across admission/overview refresh callers, coalesced per account. A pool
has at most 16 members, and admission has a 12-second deadline. Failed account
reads exclude that account while successful candidates remain usable. Existing
Retry-After backoff and auth/rate-limit blocks apply; no idle polling is added.
An elapsed reset is never a fabricated refill. Cancellation stops queued work and
prevents a late pin; shared in-flight reads finish within their provider deadlines.
Grants, pool revision, enabled state and eligibility are rechecked before admission.
Existing committed pins bypass selection and quota refresh on resume/restart.

`/v1/info` advertises `most-remaining-v1`, `admission-refresh-v1`,
`quota-inference-headers-v1`, `catalog-cli-models-v1`,
`gateway-token-header-v1` (the gateway token may arrive in
`x-aar-gateway-token`; see the README) and `supportedPolicies`.
Overview adds `supportedPolicies`, `admissionRefresh`, an optional
`quota.source` of `probe` or `inference` per account, optional Claude
`cliModels`/`cliModelsAt`, and per-candidate `evidence` (headroom, limiting
bucket IDs, reservation count, catalog and quota timestamps). Reads stay passive. Bindings persist `policyVersion`,
`selectionEvidence` and a human-readable reason before reply. Until
2026-10-11 Most remaining prepare also required a `supportedPolicies` array
containing `most-remaining`; [default policy and per-session
choice](#default-policy-and-per-session-choice-2026-10-11) removed that gate.

Desktop pool editing exposes Most remaining; YA exposes its session selection and
cached headroom preview. Unknown/missing observations remain explicit. Model
catalog discovery can still require an initial explicit refresh. Whole-pool
refresh controls, weekly reset and task-aware Auto remain follow-ups in
[routing policies](routing-policies.md).

### Evidence age between prepare and commit (2026-12-22)

Until this date prepare and commit applied the same 60-second catalog and
120-second quota cutoffs. A prepare on evidence 59.7 seconds old succeeded, and
its commit two seconds later answered 409 `pool evidence changed` although
nothing had. Three rules now separate age from change:

- **Lead time.** Admission and catalog discovery reread evidence with less than
  15 seconds left (`ADMISSION_LEAD_MS`): the catalog, quota, Claude's Fable
  usage and Codex's permission/credit read. That exceeds the 12-second admission
  deadline, so a member whose evidence was reused is still fresh when the
  others' reads end. A window reset less than 15 seconds ahead also calls for a
  reread, unless a quota probe succeeded within the last 15 seconds. Inference
  headers do not count, since they carry windows they do not report forward.
- **Client catalog reads.** `/v1/catalog` and `/v1/bindings/prepare` reads that
  reach the provider update the pool's catalog evidence, stamped when they were
  read. A cached answer changes neither the evidence nor its time. A read that
  finds the login ended (`login_required`) also counts, in discovery too: the
  account then holds no catalog, so nothing prepared on it commits until a later
  read works. A read overtaken by an account change or provider opt-out answers
  409 and records nothing.
- **Read order.** A full refresh publishes its catalog together with its quota,
  stamped when the catalog was read. Published earlier, it could make an expired
  binding eligible on quota about to be replaced. A failed catalog read counts at
  once. A newer catalog result recorded before quota finishes, whether models or
  an ended login, replaces the refresh's own. A quota read never clears a
  rejection recorded after it began, even through a refresh that joined it later.
- **Commit grace.** Commit accepts evidence up to 15 seconds past its expiry,
  and a window whose reset passed within the last 15 seconds
  (`COMMIT_GRACE_MS`). Lead time alone cannot cover a reset, which a reread
  before it does not move. The grace covers age only. Commit still refuses
  exhaustion, cooldown, a rejected login, a removed model, unsupported
  thinking or speed, credits no longer usable or blocked by the owner, a
  contradicted Codex permission and older evidence. Prepare allows no grace.

## Codex permission and comparable allowance (2026-11-05)

Codex app-server's `account/rateLimits/read` separates account-verified
`ordinaryUsageAllowed` from display percentages. A fresh explicit `true`
permits ordinary included usage even when a general window displays 100% used;
`false` refuses it even with apparent headroom. Unknown permissions retain the
older conservative percentage checks. Owner ceilings, unknown model scopes,
catalog validation and observed authentication/rate-limit blocks still apply.
Passive response headers retain the last permission and its original timestamp;
they cannot extend its two-minute validity. An expired permission triggers an
admission refresh. This contract is source-inspected in Codex 0.166.0 and covered
through a synthetic app-server; it is not a live-account qualification.

Quota metadata includes `planType`, optional `rateLimitTier`,
`planCapacityUnits` and `ordinaryUsageObservedAt` when available. Overview
windows add nullable `remainingCapacityUnits`, measured against the provider's
standard USD 200 plan. Codex Plus / Pro 100 / Pro 200 use 0.05 / 0.5 / 1 units
of included allowance, not 0.1 / 0.5 / 1 from subscription price. These
November 2026 defaults combine the
[previous 5x/20x allowance table](https://learn.chatgpt.com/docs/pricing?translationFallback=fr-FR)
with the [Pro allowance update](https://help.openai.com/en/articles/9793128-about-chatgpt-pro-tiers):
Pro 100 doubled, the higher Pro 200 allowance remained, and Plus did not change.
The CLI plan identifiers are `plus`, `prolite`, and `pro`. Since 2026-12-10,
Claude probes also record `planType` (from `claudeAiOauth.subscriptionType` or
`get_usage.subscription_type`), `rateLimitTier` (from
`claudeAiOauth.rateLimitTier`), and `planCapacityUnits` for recognized Claude
rate-limit tiers (`default_claude_ai` = 0.05, `default_claude_max_5x` = 0.25,
`default_claude_max_20x` = 1), and prefer `utilization_precise` /
`percent_precise` when reported by the CLI. Other plans remain unknown rather
than being counted as full USD 200 subscriptions.
A reported zero remaining with explicit permission to continue also has an
unknown remaining amount. Permission alone cannot quantify headroom.

The units are per reported window, never summed across overlapping windows.
Selection policies still compare account-relative percentages as documented
above; normalization is display metadata. Pool refusal messages now include
the candidate eligibility reasons so integrations can explain the failure.

## Codex credits (2026-12-08)

Codex spends an account's prepaid credits once included usage runs out. On
2026-12-08 a live turn on a Pro account reporting `ordinaryUsageAllowed: false`
and 100% weekly use completed, and the reported balance fell by about 0.31
credits for 5,454 tokens. Pool selection previously called such an account
`exhausted` and refused it.

- **Tracking.** The `account/rateLimits/read` answer's `credits`
  (`hasCredits`, `unlimited`, `balance`) and `spendControlReached` are kept as
  quota `credits`. The balance is the provider's decimal string in its own
  credit units, not a currency. Credits are as fresh as the
  `ordinaryUsageObservedAt` read they came with; passive response headers
  carry them forward without extending that time.
- **Consent.** Native `/v1/pools/prepare` accepts optional boolean
  `allowCredits`. Without it, an account whose included usage is refused while
  usable credits are on hand (held or unlimited, spend control not reached) is
  `credits-required`, for Manual too. With it, that account is eligible when
  its permission/credit read is under two minutes old (otherwise
  `quota-stale`, which admission refreshes), after the usual ceiling,
  catalog, authentication and cooldown checks. Owner ceilings still apply, so
  a capped account never spends credits. Credits stand in only for the
  general included allowance: another exhausted applicable window (such as a
  model-specific limit) keeps the account `exhausted`. Consent is asked for
  (`credits-required`) only when it would admit the account: a failed read is
  `quota-unknown` and, for automatic policies, other unknown-scope windows are
  `scope-unknown`.
- **Refresh.** Admission rereads a Codex account whose permission/credit read
  has expired, consenting or not, so recovered included usage is noticed. It
  also rereads a "permitted" account once a later response header shows the
  general allowance used up, and treats that permission as `quota-stale`
  until the new read, so refresh backoff cannot admit on it. A header without a window length keeps the
  probed length, so ceilings still classify the window. Consent participates in the retry
  identity only when true, is stored on the binding and returned in its
  metadata as `allowCredits: true`, and is rechecked at commit.
- **Ranking.** Every policy places accounts that would spend credits after
  all accounts with included usage left. The selection reason names the
  credit balance, and selection evidence carries `creditsRequired: true` and
  `creditBalance`.
- **Refusal.** When no account is eligible and some would be with consent
  and could then serve the requested thinking and speed (for Manual: the
  picked account), the 409 reply adds
  `code: "credits_required"` and `creditAccounts` (`accountId`,
  `creditBalance`), so an integration can ask and retry with consent.
- **Owner veto.** `accounts/set-credit-use` (`id`, `revision`,
  boolean `allowCredits`) stores `blockCredits` on the account. A blocked
  account is `credits-blocked` even with consent, and that refusal carries no
  `credits_required` code. Account listings expose
  `creditUse: "on-request" | "blocked"` on Codex accounts; the default is
  `on-request`, and the operation refuses other providers. The
  desktop account card shows the balance and a Block/Allow action.
- **Capability.** `credits-v1` in `/v1/info`.

Limits: like ceilings, consent only affects admission. A session already
pinned keeps routing past its plan limit whether or not it consented, because
the proxy does not gate requests on quota; Codex then spends credits as it does
for its own CLI. Gateway-client pool selection does not take consent and
never selects a credit-only account. Claude's `extra_usage` remains ignored.

## Weekly pace (2026-10-11)

Capability `weekly-pace-v1`, policy `weekly-pace`. It aims to use weekly
allowance before it resets and to stay off accounts whose five-hour window is
nearly full. After the shared eligibility checks and the fewest-startup-
reservations rule (which version 3 confines to accounts behind pace),
candidates are ordered by:

1. **Weekly timer not started.** An applicable weekly window (10,080 minutes)
   at 0% used with no reset time ranks first, so the next session starts its
   timer. This tier outranks the short-window reserve.
2. **Short-window reserve.** Accounts whose tightest applicable window shorter
   than a week has at least `SHORT_RESERVE_PERCENT` (30%) remaining rank ahead
   of those below it. If every candidate is below, the most short-window
   headroom wins. An account with no short window keeps the reserve.
3. **Weekly pace.** `share of the week elapsed × 100 − percent used`, the
   lowest across the account's started applicable weekly windows, highest
   first. Positive means behind pace: allowance that would otherwise go unused
   at reset. An account with no started weekly window ranks last.
4. Membership order after the durable cursor.

Windows are classified by duration, so Codex `primary`/`secondary` positions do
not matter. The 30% reserve is a fixed constant of policy version 1, chosen
from about five days of hourly dashboard metrics (the largest one-hour rise in
a five-hour window was about 35 points); it is not a per-pool setting yet.
Evidence gains `shortHeadroomPercent`, `weeklyUnstarted` and
`weeklyPacePercent`, and the persisted reason names the deciding tier.

Limits: selection happens only at session start, so a long session can still
fill its account's five-hour window. The jump start assumes a weekly window
begins at its first use; the hourly metrics fit that (the three accounts reset
at different hours) but do not prove it. The event log can confirm it. The
router never sends its own request to start a timer. Percentages are compared
as if accounts had equal plans.

## Weekly pace version 2: burn rate and pace band (2026-10-26)

Bindings record `policyVersion` 2 for Weekly pace; other policies stay at 1.
On 2026-10-26 one of three Claude accounts reached its five-hour limit at 31%
weekly use. The event log showed why. Two accounts were within about a point
of each other on pace, and the one with the earlier weekly reset won most of
those near-ties: 17 of the 30 sessions that sent requests in its five-hour
window. The third account was
two points ahead of pace and ranked last every time, even with 90%+ five-hour
headroom. The reserve only demoted an account below 30% headroom *now*, so
the busy account took sessions down to 48%. Its pinned sessions then used up
the rest within 90 minutes.

Two changes to the tiers above:

- **Projected reserve.** The reserve tier compares
  `shortProjectedHeadroomPercent`: headroom less recent burn times the hours
  until that window resets, the lowest across short windows. When every
  candidate is under the reserve, the most projected headroom wins. Burn
  (`shortBurnPercentPerHour`) is the change in a short window's used percentage
  over its newest 30 minutes of samples, and needs at least 10 minutes of
  history; otherwise the projection is the current headroom. Samples come
  from every proxied 2xx's quota headers and every successful probe. The
  router keeps at most one sample per 30 seconds per window, in memory. A
  reset that moves by more than five minutes, or a drop of more than one
  point, starts a new history. Burn is account-wide, so it covers pinned
  sessions and use outside the router, and sessions that go quiet stop
  counting.
- **Pace band.** Among accounts that keep the reserve, those within
  `PACE_BAND_POINTS` (5) of the furthest-behind account are even. They rank by
  projected short-window headroom, then by pace. Accounts outside the band
  follow, furthest behind first.

A replay of that day's binding events through the new ranking chose a
different account in 19 of 28 Claude decisions. From mid-morning it mostly
chose the idle account. It uses the observed state at each decision, so it
cannot show what the later usage would have been. Limits: restart forgets
the samples. The projection assumes recent use continues until the reset, so
it is pessimistic early in a window and right after a burst; a session that
starts on an account still stays pinned to it.

## Weekly pace version 3: spread behind pace (2026-11-08)

Bindings record `policyVersion` 3 for Weekly pace. Until this version the
fewest-startup-reservations rule ran before every Weekly pace tier, so once
each account behind pace had a session from the last five minutes, the next
one went to an account ahead of pace, however far ahead. In a pool of
contributed accounts with [usage ceilings](#usage-ceilings-2026-11-04) and
its owner's own uncapped accounts, from 2026-10-25 to 11-08, 380 of 3,413
sessions went to an account ahead of pace while another, behind pace, kept
the short-window reserve; 334 of them went to the owner's accounts.

Weekly pace now first ranks the accounts with weekly allowance that would
otherwise go unused: an unstarted weekly timer, or a pace of zero or more
with the projected short-window reserve kept. Startup reservations spread
sessions among those accounts, and the version 2 tiers order them. Only when
none is left does an account ahead of pace or under the reserve take a
session. Those accounts rank by reservations and the same tiers, as in
version 2. The selection reason says which case applied.

A burst now stacks starts on accounts behind pace rather than reaching one
ahead of it. In that pool, review traffic alone was light: on 2026-11-05 and 06
no contributed account's five-hour window rose more than 16 points in an
hour, and the busiest took 161 sessions and peaked at 49% used. The projected
reserve demotes an account whose stacked sessions burn its short window, once
10 minutes of samples exist.

## Warm weekly pace and session sizes (2026-12-10)

Capabilities `weekly-pace-warm-v1` and `session-size-v1`. Both are additive:
Weekly pace keeps `policyVersion` 3, and a prepare without `sessionSize`
ranks exactly as before.

### Recent starts

Selection evidence gains `recentStarts`: the account's non-cancelled bindings
(prepared or committed, in any pool or none) and gateway session pins created
after its last quota observation and within the five-minute prepare window.
These are starts the quota evidence cannot show yet. Startup reservations
(`reservations`) are unchanged: they count prepared bindings in this pool only,
so a consumer that prepares and commits one session at a time leaves none.

### Warm weekly pace

Policy `weekly-pace-warm`, label "Warm weekly pace", `policyVersion` 1. It
starts idle timers before it uses warm accounts, so windows begin rolling
early instead of when the warm accounts run low. After credits and size fit
(below), candidates rank by:

1. An applicable weekly window not started, with `recentStarts` 0.
2. An applicable short window (Claude's `five_hour`) not started, with
   `recentStarts` 0 and `headroomPercent` (the tightest applicable window,
   weekly included) at least the short reserve: 30%, or the session size's
   percentage. A nearly spent week is not warmed.
3. Everything else, in Weekly pace version 3 order.

Within tiers 1 and 2, a small or large session prefers the plan size it
suits (as below), then pace, furthest behind first; ties keep cursor order.
`recentStarts` makes the jump start one session per account: a second
launch before that account's usage is observed goes elsewhere. Version 1
falls back to Weekly pace version 3; bump it whenever that fallback ordering
changes. Reasons begin "Warm weekly pace:" and name the tier, e.g.
`short window not started; this session starts its timer (headroom 40%)`.

### Session size

Prepare and `/v1/overview` accept an optional `sessionSize`: `small`,
`standard` or `large` (anything else is `400 invalid session size`). Omitted,
nothing changes; an explicit `standard` opts into sizing. The size joins the
durable request identity, so a retry with another size or none conflicts. It
is stored on the binding, returned by prepare and inspect, and recorded on
the binding's `prepare`, `refuse` and `commit` events.

A size sets two targets:

| Size | Claude short-window units | Percentage reserve otherwise |
|---|---|---|
| `small` | 0.01 | 15% |
| `standard` | 0.04 | 30% |
| `large` | 0.12 | 50% |

Units are USD 200 plan units (Pro 0.05, Max 5x 0.25, Max 20x 1). The
calibration, observed on Claude on 2026-12-10, put Pro's five-hour window at
about USD 19 at API rates and Max 5x at about USD 95; Max 20x's USD 380 is an
extrapolation. For Claude with a known plan, `shortPlanCapacityUnits` is the
plan's units scaled by the owner's short usage ceiling, and
`shortProjectedCapacityUnits` is that times the projected short-window
headroom, rounded to four decimals. The account `fits` when the projected units
reach the size's target, else it is `tight`; the percentage is not consulted,
so a Max 20x account at 45% (0.45 units) fits a large session. With no
calibrated units (unknown Claude tier, Codex, Antigravity, or no short window)
the account is `unknown` when its projected short headroom keeps the size's
percentage, else `tight`. Codex plan units are not calibrated for sizing.

Ranking puts `fits` ahead of `unknown` ahead of `tight`, after credits and
before the policy's own order, in every automatic policy. Nothing is refused:
when no account fits, Weekly pace and Warm weekly pace still choose among the
tight ones with the most known projected units first (never letting a cold tight
account outrank a tighter one with more capacity), then unknown plans by
projected headroom, and the reason says `every candidate is under the large
capacity target`. Most remaining and Round robin fall back to their usual order
within the tight tier. The size's fit also defines the Weekly pace short-window
reserve, and the pace-band leader is computed per tier so lower-tier candidates
never disable the band among fitting ones. Within the pace band a small session
prefers the smallest known plan and a large one the largest; known plans precede
unknown ones. Reasons end with the size, e.g.
`; large session (fits, 0.45 short units)`.

Plan units come only from the usage probe. After a restart, response headers
alone leave them unknown, so a sized Claude admission probes an account whose
quota came from inference without plan units. A probe that cannot name the
plan is retried at most every five minutes.

Limits: the targets are fixed constants from one day's observations, the
projection assumes recent burn continues, and a size is a hint the consumer
chooses; the router does not measure the session afterwards.

## Usage ceilings (2026-11-04)

An account lent to a pool by someone who also uses it can carry a ceiling: the
share of each window the router may take it to, so pools never exhaust the
owner's subscription. `accounts/set-usage-ceiling` takes `id`, `revision` and
optional `shortPercent` (windows shorter than a week, such as Claude's five
hours) and `weeklyPercent`, each a whole number from 1 to 99. An omitted class
is uncapped, and neither removes the ceiling. It is stored on the account, not
the pool membership, because the quota belongs to the account; the owner
overview returns it as `usageCeiling`, or null.

The ceiling bounds the account's total observed use, the owner's own included:
the router cannot tell its traffic from the owner's. At 50%, an owner who has
used half the week themselves leaves nothing for pools.

Selection rescales each capped window before every eligibility and ranking
check: used becomes `used × 100 / ceiling`, at most 100. Every policy then
applies to the allowed share. At the ceiling the account is `exhausted`, for
Manual too; the 30% short-window reserve is 30% of the allowed share; short-
window burn is scaled the same way; and Weekly pace paces the account toward
its ceiling by reset rather than toward 100%. The overview's account `windows`
keep the observed percentages; selection evidence and binding events carry the
rescaled ones. Edits take effect on the next selection.

Limit: like exhaustion, the ceiling only affects selection. A session already
pinned to the account keeps it past the ceiling, so in-flight sessions can
overshoot it.

## Default policy and per-session choice (2026-10-11)

A pool's policy is its **default**. Any consumer granted the pool may override
it for one allocation: prepare's `policy` accepts any router policy, and
`policy: "manual"` with `accountId` picks any member, whatever the default.
Pins, idempotency and commit behave as before; the request identity includes
the override.

- **No client policy list.** Prepare no longer requires `supportedPolicies`
  to name Most remaining or Weekly pace. A consumer can offer every policy
  the router lists without knowing it; the cost is that an older consumer may
  receive a policy id it has no label for.
- **Labels.** The overview, selection response and `/v1/info` return
  `policies`, each `{ id, label }` with an English display name, alongside
  the existing `supportedPolicies` ids.
- **Manual admission refresh.** A Manual prepare refreshes only its picked
  account. Claude needs a fresh catalog, without a usage probe. Codex uses the
  bounded admission refresh for missing/stale catalog or quota evidence,
  including expired ordinary-usage permission even when passive headers have
  updated the displayed quota. Fresh evidence is reused; concurrent reads
  coalesce and cooldowns/backoff still apply. Manual eligibility rules are
  unchanged: a failed refresh cannot clear a known refusal or expired permission,
  and no other account is selected. The same 12-second admission deadline,
  cancellation and grant/pool rechecks apply. Committed pins do not refresh on
  resume.
- **Desktop.** The pool form says "Default policy" and has **Available to**
  checkboxes for connected integrations, which write the same grant as
  **Manage access**.

Verification on 2026-11-10: after the dedicated `aar restart --now`, real YA
Codex sessions on Node 24 / Codex CLI 0.160.0 completed with explicit Manual
account selection both from cold evidence and with permission 122 seconds old
while passive quota headers were fresh. Admission refreshed the selected
account's permission and each session returned its expected reply. Synthetic
cases also cover fresh-evidence reuse, coalesced concurrent prepares, failed
refresh, quota denial and cooldown without account substitution.

## Pool-backed gateway tokens (2026-10-12)

A gateway client may name a pool per provider instead of an account
(`aar client add NAME --claude-pool POOL`, by id or name; `clients/add` takes
`pools: { claude: <pool id> }`, and rejects an account and a pool for the same
provider). It suits clients that cannot run the integration protocol, such as
the PR review worker's Claude Code containers, which hold one static token.

- **Session.** The router reads the client's own session id: Claude Code
  2.1.291 sends `x-claude-code-session-id` and repeats it in
  `metadata.user_id`, now a JSON string; Codex sends `session_id`. The id is
  unauthenticated, but it can only move a client between accounts its pool
  already grants.
- **Selection.** A session's first request runs the same admission refresh and
  ranking as `pools/prepare`, with the pool's default policy and the request's
  `model`. A model the catalogs list only as a dated snapshot matches its
  alias, as Claude Code sends `claude-haiku-4-5` for
  `claude-haiku-4-5-20251001`. The pick is pinned in `control.json` for seven days (at most
  10,000 pins), advances the pool cursor, and is logged as a `binding` event
  with action `session` and every candidate's evidence.
- **Spread.** A pin made within the five-minute prepare window counts as a
  startup reservation, so sessions that start together go to different members
  even before their traffic moves the quota evidence. Weekly pace spreads them
  only among accounts behind pace while any remains
  ([version 3](#weekly-pace-version-3-spread-behind-pace-2026-11-08)).
- **Affinity.** A pinned session keeps its account while the account stays in
  the pool and enabled, even when its quota runs low or it is rate limited. It
  moves only when the account leaves the pool or is disabled.
- **No session.** A request that names no session is chosen individually and
  never pinned; one without a model, such as `GET /v1/models`, takes the first
  enabled member. A deleted pool answers 403, and no eligible member 503.

## Shared allocation behavior

Pools have a name, ordered unique account subset (at most 16), Manual, Round
robin, Most remaining or Weekly pace default, and an optimistic revision. Owner pool membership edits change the accounts available through its use
grants. Removing members or deleting a pool blocks affected retained bindings;
policy/name changes affect future selection only. The overview reports affected
binding counts. Deleted pool IDs cannot be reused.

## Claude CLI model rows (2026-10-06)

Capability `catalog-cli-models-v1`. The usage probe's `initialize` reply
already carries the official CLI's own model list: the `--model` value (often
an alias), display name, description, `resolvedModel`, effort levels and
fast/auto/adaptive flags. The router keeps those rows per account as
`cliModels`, with `cliModelsAt`, on overview, selection and catalog responses.
Rows are recorded only after the CLI reports a signed-in subscription login,
even when the usage read that follows fails. They are bounded to 64 rows,
200-character names and ids, 300-character descriptions and the known effort
vocabulary; unknown fields are dropped.

An explicit account refresh records them from its quota probe. Claude
`/v1/selection` discovery runs that probe when an account's rows are missing or
older than one hour, and records the probe's quota as well. A failed read keeps
the last rows and retries after five minutes. This is a CLI process start, not
inference. Codex has no equivalent yet.

The rows are display and alias metadata. Admission and eligibility remain
keyed on exact catalog ids; a consumer translates an alias to its
`resolvedModel` before preparing a binding. `resolvedModel` is what the CLI
reports for that profile, not a verified statement of what the provider serves.

Overview reads perform no provider I/O. Explicit account refresh coalesces quota
and catalog reads, retains the last successful windows after a failed attempt,
and exposes the failure and observation time. A failed quota read's `error` is
`Quota refresh unavailable`, followed for a Codex app-server crash by its exit
and last stderr line with secrets and paths replaced, so an integration can
show the cause; the router log keeps the stderr tail. A complete Codex read
survives the app-server being slow to exit. Evidence expires after 60 seconds
(catalog) / 120 seconds (quota); see
[evidence age between prepare and commit](#evidence-age-between-prepare-and-commit-2026-12-22)
for the margins around those limits. Restart starts with unknown evidence.

Since 2026-10-05 every successful proxied inference response is also quota
evidence (`quota-inference-headers-v1`). The listener hands the upstream
headers to the evidence store, which records Claude's unified five-hour and
seven-day windows (utilization fraction and epoch reset) and Codex's primary
and secondary windows, stamps the snapshot `source: "inference"` at the
response time, and keeps any probed bucket the headers do not carry, such as
Claude's Opus, Sonnet and Fable weeklies. A 2xx also clears an earlier rejection
cooldown and a failed quota probe, because the credential has just worked;
catalog failures stay. Probe results carry `source: "probe"`. Non-2xx responses
only feed the existing rejection path. This makes a recently used account
fresh for automatic admission without a probe; an idle account still needs
one. Codex header names come from source inspection and are unverified live. A reset
passing never fabricates restored capacity. Refresh concurrency is bounded.
Unknown model scope blocks automatic admission; it is never inferred from a
quota percentage. Claude's explicit Opus and Sonnet windows apply to their
model families. A reported Fable weekly window (bucket `seven_day_fable`,
scope `fable`) applies to Claude Fable models alongside the shared windows.
Fable admission uses the usage probe's own timestamp because inference
headers refresh only the shared windows. Unknown Codex limit IDs remain
unknown rather than model entitlements.
Claude's `extra_usage` paid-overage credit meter is not recorded as a quota
window. A window reporting 0% used with no reset time has not started; that is
observed full headroom, while a used window without a reset time stays
unverified.

Automatic policies require an enabled, granted account, fresh catalog membership and
fresh applicable quota evidence with headroom and future resets. Manual can
proceed without quota evidence, but cannot ignore a known applicable exhausted
window or failed model validation. Fresh metadata is evidence, not a guarantee
that inference will succeed. No paid overage is enabled.

Selection and prepare persistence are one synchronous registry transaction.
Unexpired prepared bindings provide bounded startup reservations; ties use the
pool's durable commit cursor and stored membership order. Commit advances the
cursor once; repeat prepare/commit retains the same selection. Cancel/expiry
releases a startup reservation without erasing the pin. Reservations are not
quota debits, active-worker counts, or leases requiring YA heartbeats.

The selection request, chosen account, policy version/reason and observation
metadata survive lost responses and restart. Existing sessions never rerun a
policy. Concurrent edits, disablement or revocation are rechecked before
admission/commit. Inference authorization also enforces current pool membership.

Synthetic engine tests cover quota scopes/freshness, concurrent allocation,
retry/cancellation boundaries, pool ownership/edits and the authenticated HTTP
overview. YA browser coverage checks desktop/phone rendering and sequential
typing under concurrent updates. The SHA-pinned integration suite exercises
parallel pool launches, cold Most remaining admission, same-pin restart/resume,
exhaustion and pool deletion through both native provider adapters. Verification
on 2026-10-04 passed 99 core tests, 3 desktop tests and all 12 SHA-pinned
integration/tripwire tests. These use synthetic credentials and upstreams.

## Control API

`pools-v1` is an additive `/v1/info` capability. Authenticated owner-socket
owner mutations are POST `/v1/owner/pools/save` (id/name/provider/accountIds/policy/revision)
and `/v1/owner/pools/remove` (id/revision). Integration use operations include
`/v1/overview` (optional poolId/model/policy and
[`sessionSize`](#session-size)),
`/v1/overview/refresh` (accountId), and `/v1/pools/prepare` (allocation UUID,
poolId/provider/model/tokenHash, optional policy, manual accountId,
[`allowCredits`](#codex-credits-2026-12-08) and [`sessionSize`](#session-size)).
Save uses revision 0 for creation and the current revision for updates/deletion.
Existing binding commit/cancel/inspect operations also handle pool allocations.

Cancelling an allocation whose prepare was rejected or whose response was lost
records a scoped terminal cancellation. A later prepare cannot revive it.
Upstream 401/403/429 observations block new pool admission until a successful
explicit or admission refresh after the bounded retry period. In-flight observations cannot
erase a newer rejection. These observations are memory-only; restart discards
them and automatic admission requires new evidence. Manual is an explicit
unknown-quota override, not an authentication bypass.

Control storage upgrades version 1 to version 2 in place, preserving manual
pins and grants. Older AAR versions refuse version 2 rather than ignoring pool
authorization. Downgrading routed state is unsupported.

## Deferred follow-ups

Research resumed on 2026-10-04 in [routing policies](routing-policies.md): pinned
CLIProxyAPI/VibeProxy observations, Most remaining and Soonest weekly reset
proposals, explicit window/tie/reservation semantics and a verification plan.
Most remaining and admission refresh are now implemented as described above;
the remaining candidates are discussion, not shipped policy support.

The maintainer deferred further extensions on 2026-10-03. The YA owning topic
records [pool refresh/admission, Most remaining, and clone/helper inheritance](https://github.com/kzahel/yepanywhere/blob/main/topics/agent-auth-router.md#deferred-follow-ups)
as candidates for this workstream, with motivation, boundaries and a suggested
sequence. That section is the follow-up register; these are not scheduled work
or changes to the implemented contract above.
