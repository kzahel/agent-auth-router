import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ControlRegistry } from "../src/control.ts";
import { hashGatewayToken, generateGatewayToken } from "../src/gateway-auth.ts";
import { ADMISSION_LEAD_MS, CATALOG_FRESH_MS, COMMIT_GRACE_MS, PoolEvidence, burnWithCeiling, eligibility, policyVersion, rankCandidates, selectionEvidence, selectionReason, withCeiling, PACE_BAND_POINTS, QUOTA_FRESH_MS, SHORT_RESERVE_PERCENT, type Observation, type PoolPolicy, type SelectionEvidence, type SelectionOptions, type SessionSize } from "../src/pools.ts";
import type { EventLog } from "../src/events.ts";
import type { GatewayClientRecord, UsageCeiling } from "../src/types.ts";
import type { QuotaWindow } from "../src/quotas.ts";
import { StateStore } from "../src/state.ts";
import { tempDir } from "./support.ts";

function fixture(provider: "claude" | "codex" = "claude") {
  const store = new StateStore(tempDir("pool-")); store.init();
  store.saveAccounts(["a", "b", "c"].map(id => { const home = join(store.dir, id); mkdirSync(home); return { id, provider, home }; }));
  const registry = new ControlRegistry(store), token = `aar_ctl_${Buffer.alloc(32, 5).toString("base64url")}`;
  registry.pair({ id: randomUUID(), name: "YA", tokenHash: hashGatewayToken(token) });
  const integration = registry.authenticate(`Bearer ${token}`), poolId = randomUUID();
  const pool = { id: poolId, name: "Personal", provider, accountIds: ["a", "b"], policy: "round-robin", revision: 0 };
  registry.savePool(pool);
  registry.grant({ id: integration.id, revision: 1, poolIds: [pool.id] });
  const evidence = new PoolEvidence(async () => [{ id: "claude-sonnet-fixture", name: "Fixture" }], async accountId => ({ accountId, provider: "claude", observedAt: new Date(Date.now()).toISOString(), status: "ok", windows: [{ bucket: "five_hour", windowMinutes: 300, usedPercent: 25, remainingPercent: 75, resetsAt: new Date(Date.now() + 60_000).toISOString() }] }));
  const allocation = () => ({ id: randomUUID(), poolId, provider: "claude", model: "claude-sonnet-fixture", tokenHash: hashGatewayToken(generateGatewayToken()) });
  return { store, registry, token, integration, pool, evidence, allocation };
}

test("pool round robin is atomic, durable and idempotent through commit, cancellation and restart", async () => {
  const f = fixture();
  await Promise.all([f.evidence.refresh("a"), f.evidence.refresh("b")]);
  const first = f.allocation(), second = f.allocation();
  const results = await Promise.all([first, second].map(body => Promise.resolve().then(() => f.registry.preparePool(f.integration, body, f.evidence) as any)));
  assert.deepEqual(results.map(r => r.accountId), ["a", "b"], "parallel starts reserve distinct accounts");
  assert.deepEqual(f.registry.preparePool(f.integration, first, f.evidence), results[0]);
  f.registry.transition(f.integration, second.id, "cancel");
  f.registry.transition(f.integration, first.id, "commit", f.evidence);
  f.registry.transition(f.integration, first.id, "commit", f.evidence);
  const registry = new ControlRegistry(f.store), integration = registry.authenticate(`Bearer ${f.token}`);
  assert.equal((registry.preparePool(integration, f.allocation(), f.evidence) as any).accountId, "b");
  assert.equal((registry.preparePool(integration, first, f.evidence) as any).accountId, "a");
  assert.throws(() => registry.preparePool(integration, { ...first, model: "changed" }, f.evidence), /conflicts/);
  assert.equal(registry.clients().length, 1);
  assert.doesNotMatch(JSON.stringify(registry.overview(integration, f.evidence)), /tokenHash|integrationId|cursor|home/);
  assert.equal(readFileSync(join(f.store.dir, "control.json"), "utf8").includes(f.token), false);
});

test("cancelled gateway pool admission writes no pin and keeps a shared selection for remaining requests", async (t) => {
  const f = fixture();
  const client = { id: "gateway-client", name: "Gateway" } as GatewayClientRecord;
  let releaseRefresh!: () => void;
  const gate = new Promise<void>(resolve => { releaseRefresh = resolve; });
  const signals: AbortSignal[] = [];
  const refreshAdmission = f.evidence.refreshAdmission.bind(f.evidence);
  t.mock.method(f.evidence, "refreshAdmission", async (...args: Parameters<PoolEvidence["refreshAdmission"]>) => {
    signals.push(args[3]);
    await gate;
    await refreshAdmission(...args);
  });
  const model = f.allocation().model;
  const select = (id: string, signal?: AbortSignal) =>
    f.registry.sessionAccount(client, "claude", f.pool.id, id, () => model, f.evidence, undefined, true, signal);
  const pin = (id: string) => f.registry.pinnedSessionAccount(client, "claude", f.pool.id, id);
  const a = new AbortController(), b = new AbortController();
  const abandoned = Promise.all([
    assert.rejects(select("abandoned", a.signal), { name: "AbortError" }),
    assert.rejects(select("abandoned", b.signal), { name: "AbortError" }),
  ]);
  a.abort();
  assert.equal(signals[0]!.aborted, false);
  b.abort();
  assert.equal(signals[0]!.aborted, true);
  await abandoned;

  const c = new AbortController();
  const cancelled = assert.rejects(select("shared", c.signal), { name: "AbortError" });
  const remaining = select("shared");
  assert.equal(signals.length, 2, "each session coalesces its selection");
  c.abort();
  assert.equal(signals[1]!.aborted, false);
  releaseRefresh();
  await cancelled;
  assert.equal(await remaining, "a", "the aborted selection never advanced the pool");
  assert.equal(pin("abandoned"), undefined);
  assert.equal(pin("shared"), "a");
});

test("pool edits are scoped, revision checked, and revoke removed pins without switching", async () => {
  const f = fixture(); await f.evidence.refresh("a");
  const body = { ...f.allocation(), policy: "manual", accountId: "a" };
  f.registry.preparePool(f.integration, body, f.evidence); f.registry.transition(f.integration, body.id, "commit", f.evidence);
  assert.throws(() => f.registry.savePool(f.pool), /changed/);
  assert.throws(() => f.registry.savePool({ ...f.pool, revision: 1, accountIds: ["not-granted"] }), /provider mismatch/);
  const otherToken = `aar_ctl_${Buffer.alloc(32, 6).toString("base64url")}`;
  f.registry.pair({ id: randomUUID(), name: "Other", tokenHash: hashGatewayToken(otherToken) });
  const other = f.registry.authenticate(`Bearer ${otherToken}`);
  assert.throws(() => f.registry.pool(other, f.pool.id), /not found/);
  f.registry.savePool({ ...f.pool, revision: 1, accountIds: ["b"] });
  assert.equal(f.registry.clients().length, 0);
  assert.throws(() => f.registry.transition(f.integration, body.id, "inspect"), /removed/);
  f.registry.transition(f.integration, body.id, "cancel");
  f.registry.removePool({ id: f.pool.id, revision: 2 });
  assert.throws(() => f.registry.savePool({ ...f.pool, revision: 3 }), /identity/);
});

test("eligibility handles stale, unknown, model-scoped exhaustion and elapsed resets conservatively", () => {
  const now = Date.now();
  const o: Observation = { models: [{ id: "claude-sonnet-fixture", name: "Fixture" }], catalogAt: new Date(now).toISOString(), attemptedAt: new Date(now).toISOString(), error: null,
    quota: { accountId: "a", provider: "claude", status: "ok", observedAt: new Date(now).toISOString(), windows: [{ bucket: "five_hour", windowMinutes: 300, usedPercent: 25, remainingPercent: 75, resetsAt: new Date(now + 60000).toISOString() }, { bucket: "seven_day_opus", windowMinutes: 10080, usedPercent: 100, remainingPercent: 0, resetsAt: new Date(now + 60000).toISOString() }] } };
  const decide = (value = o, automatic = true) => eligibility("claude", true, "claude-sonnet-fixture", value, automatic, now);
  assert.equal(decide(), "eligible", "unrelated Opus exhaustion does not block Sonnet");
  assert.equal(decide({ ...o, quota: null }), "quota-unknown");
  assert.equal(decide({ ...o, quota: null }, false), "eligible");
  assert.equal(decide({ ...o, quota: { ...o.quota!, observedAt: new Date(now - QUOTA_FRESH_MS).toISOString() } }), "quota-stale");
  o.quota!.windows[0]!.resetsAt = null; assert.equal(decide(), "reset-unverified", "used window without a reset time");
  o.quota!.windows[0] = { ...o.quota!.windows[0]!, usedPercent: 0, remainingPercent: 100 };
  assert.equal(decide(), "eligible", "an unused window without a reset time has not started");
  o.quota!.windows[0]!.resetsAt = new Date(now - 1).toISOString(); assert.equal(decide(), "reset-unverified", "elapsed reset is never a local refill");
  o.quota!.windows[0] = { ...o.quota!.windows[0]!, usedPercent: 25, remainingPercent: 75 };
  o.quota!.windows[0]!.remainingPercent = 0; assert.equal(decide(o, false), "exhausted");
  o.quota!.windows[0]!.remainingPercent = null; assert.equal(decide(), "quota-unknown");
  o.quota!.windows[0] = { ...o.quota!.windows[0]!, remainingPercent: 20, bucket: "unknown" }; assert.equal(decide(), "scope-unknown");
});

test("overview is passive; refresh coalesces, bounds concurrency, retains failed evidence and honors rejections", async () => {
  let reads = 0;
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const evidence = new PoolEvidence(async () => { await wait; return [{ id: "fixture", name: "Fixture" }]; }, async accountId => { reads++; await wait; return { accountId, provider: "codex", observedAt: new Date(Date.now()).toISOString(), status: "ok", windows: [] }; });
  const f = fixture(); f.registry.overview(f.integration, evidence); assert.equal(reads, 0);
  const pending = evidence.refresh("a"); assert.equal(evidence.refresh("a"), pending);
  const others = ["b", "c", "d"].map(id => evidence.refresh(id));
  await assert.rejects(evidence.refresh("e"), /busy/);
  evidence.reject("a", 429, "60"); release(); await Promise.all([pending, ...others]);
  assert.equal(evidence.get("a").blocked, "cooldown", "in-flight refresh cannot erase later rejection");
  assert.equal(reads, 4);
  const failed = new PoolEvidence(async () => { throw new Error("secret"); }, async () => { throw new Error("secret"); });
  assert.doesNotMatch(JSON.stringify(await failed.refresh("a")), /secret/);
});

test("unknown evidence refuses automatic admission but explicit Manual uses validated catalog", async () => {
  const f = fixture();
  assert.throws(() => f.registry.preparePool(f.integration, f.allocation(), f.evidence), /no eligible/);
  f.evidence.setCatalog("a", [{ id: "claude-sonnet-fixture", name: "Fixture" }]);
  const manualView = f.registry.overview(f.integration, f.evidence, { poolId: f.pool.id, model: "claude-sonnet-fixture", policy: "manual" }) as any;
  assert.equal(manualView.selection.decisions[0].reason, "eligible");
  const autoView = f.registry.overview(f.integration, f.evidence, { poolId: f.pool.id, model: "claude-sonnet-fixture" }) as any;
  assert.equal(autoView.selection.decisions[0].reason, "quota-unknown");
  const selected = f.registry.preparePool(f.integration, { ...f.allocation(), policy: "manual", accountId: "a" }, f.evidence) as any;
  assert.equal(selected.accountId, "a");
  f.store.saveAccounts(f.store.loadAccounts().map(a => ({ ...a, enabled: false })));
  assert.throws(() => f.registry.transition(f.integration, selected.id, "commit", f.evidence), /unavailable/);
  f.registry.transition(f.integration, selected.id, "cancel");
});

test("cancel before prepare is terminal and does not strand the next valid allocation", async () => {
  const f = fixture(); await f.evidence.refresh("a");
  const body = f.allocation();
  assert.deepEqual(f.registry.transition(f.integration, body.id, "cancel"), { id: body.id, state: "cancelled" });
  const registry = new ControlRegistry(f.store), integration = registry.authenticate(`Bearer ${f.token}`);
  assert.throws(() => registry.preparePool(integration, body, f.evidence), /cancelled/);
  assert.throws(() => registry.prepare(integration, { ...body, accountId: "a" }), /cancelled/);
  assert.equal((registry.preparePool(integration, f.allocation(), f.evidence) as any).accountId, "a");
});

test("default-policy changes do not rerun an existing selection", async () => {
  const f = fixture(); await f.evidence.refresh("a");
  const body = f.allocation(), first = f.registry.preparePool(f.integration, body, f.evidence);
  f.registry.transition(f.integration, body.id, "commit", f.evidence);
  f.registry.savePool({ ...f.pool, revision: 1, policy: "manual" });
  assert.deepEqual({ ...(first as object), state: "committed" }, f.registry.preparePool(f.integration, body, f.evidence));
});


test("expired startup reservations do not crowd the next start; changed evidence blocks commit", async t => {
  let now = Date.now(); t.mock.method(Date, "now", () => now);
  const f = fixture(); await Promise.all([f.evidence.refresh("a"), f.evidence.refresh("b")]);
  const abandoned = f.allocation(); f.registry.preparePool(f.integration, abandoned, f.evidence);
  now += 301_000;
  await Promise.all([f.evidence.refresh("a"), f.evidence.refresh("b")]);
  const next = f.allocation(); assert.equal((f.registry.preparePool(f.integration, next, f.evidence) as any).accountId, "a");
  assert.throws(() => f.registry.transition(f.integration, abandoned.id, "commit", f.evidence), /expired/);
  f.evidence.reject("a", 429, "60");
  assert.throws(() => f.registry.transition(f.integration, next.id, "commit", f.evidence), /evidence changed/);
  f.registry.transition(f.integration, next.id, "cancel", f.evidence);
});


test("manual version-one state upgrades without losing identity or grants", () => {
  const f = fixture(), path = join(f.store.dir, "control.json"), old = JSON.parse(readFileSync(path, "utf8"));
  old.version = 1; delete old.pools; writeFileSync(path, JSON.stringify(old));
  const registry = new ControlRegistry(f.store);
  assert.equal(registry.routerId, old.routerId);
  assert.equal(registry.authenticate(`Bearer ${f.token}`).id, f.integration.id);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).version, 3);
});


test("a failed refresh retains successful windows with stale evidence and clears only after recovery", async t => {
  let now = Date.now(), fail = false; t.mock.method(Date, "now", () => now);
  const evidence = new PoolEvidence(async () => [{ id: "fixture", name: "Fixture" }], async accountId => fail ? { accountId, provider: "codex", status: "unavailable", observedAt: new Date(now).toISOString(), windows: [], error: "safe failure" } : { accountId, provider: "codex", status: "ok", observedAt: new Date(now).toISOString(), windows: [{ bucket: "codex:primary", windowMinutes: 300, usedPercent: 20, remainingPercent: 80, resetsAt: new Date(now + 3600000).toISOString() }] });
  const original = await evidence.refresh("a"); fail = true; now += 2000;
  const failed = await evidence.refresh("a"); assert.deepEqual(failed.quota, original.quota); assert.ok(failed.error);
  assert.equal(eligibility("codex", true, "fixture", failed, true, now), "quota-unknown");
  fail = false; now += 6000; const recovered = await evidence.refresh("a");
  assert.equal(recovered.error, null); assert.equal(eligibility("codex", true, "fixture", recovered, true, now), "eligible");
});

function rankedEvidence(values: Record<string, [number, number]>, read = (_id: string) => {}) {
  return new PoolEvidence(async () => [{ id: "claude-sonnet-fixture", name: "Fixture" }], async accountId => {
    read(accountId);
    const [short, weekly] = values[accountId]!;
    return { accountId, provider: "claude", status: "ok", observedAt: new Date().toISOString(), windows: [
      { bucket: "five_hour", windowMinutes: 300, usedPercent: 100 - short, remainingPercent: short, resetsAt: new Date(Date.now() + 3600_000).toISOString() },
      { bucket: "seven_day", windowMinutes: 10080, usedPercent: 100 - weekly, remainingPercent: weekly, resetsAt: new Date(Date.now() + 86400_000).toISOString() },
      { bucket: "seven_day_opus", windowMinutes: 10080, usedPercent: 100, remainingPercent: 0, resetsAt: new Date(Date.now() + 86400_000).toISOString() },
    ] };
  });
}
const supportedPolicies = ["manual", "round-robin", "most-remaining", "weekly-pace"];

test("Most remaining ranks the tightest applicable window, spreads reservations and persists explanations", async () => {
  const f = fixture(), values: Record<string, [number, number]> = { a: [80, 15], b: [35, 60] };
  const evidence = rankedEvidence(values);
  f.registry.savePool({ ...f.pool, revision: 1, policy: "most-remaining" });
  const request = { ...f.allocation(), supportedPolicies };
  const selected = await f.registry.preparePoolWithRefresh(f.integration, request, evidence, new AbortController().signal) as any;
  assert.equal(selected.accountId, "b");
  assert.equal(selected.selectionEvidence.headroomPercent, 35);
  assert.deepEqual(selected.selectionEvidence.limitingBuckets, ["five_hour"]);
  assert.match(selected.reason, /35%/);
  const parallel = f.registry.preparePool(f.integration, { ...f.allocation(), supportedPolicies }, evidence) as any;
  assert.equal(parallel.accountId, "a", "startup reservations precede headroom ranking");
  f.registry.transition(f.integration, parallel.id, "cancel");
  f.registry.transition(f.integration, selected.id, "commit", evidence);
  const restarted = new ControlRegistry(f.store);
  const noReads = new PoolEvidence(async () => { throw new Error("must not read"); }, async () => { throw new Error("must not read"); });
  assert.deepEqual(await restarted.preparePoolWithRefresh(f.integration, request, noReads, new AbortController().signal), { ...selected, state: "committed" });
  const overview = f.registry.overview(f.integration, evidence, { poolId: f.pool.id, model: "claude-sonnet-fixture" }) as any;
  assert.equal(overview.selection.decisions[1].evidence.headroomPercent, 35);
  assert.doesNotMatch(JSON.stringify(overview), /tokenHash|home/);
});

test("Most remaining ties advance only on commit and still reject exhausted or changed evidence", async () => {
  const f = fixture(), evidence = rankedEvidence({ a: [40, 70], b: [70, 40] });
  await Promise.all([evidence.refresh("a"), evidence.refresh("b")]);
  const body = { ...f.allocation(), policy: "most-remaining", supportedPolicies };
  const a = f.registry.preparePool(f.integration, body, evidence) as any;
  assert.equal(a.accountId, "a");
  f.registry.transition(f.integration, a.id, "commit", evidence);
  f.registry.transition(f.integration, a.id, "commit", evidence);
  const b = f.registry.preparePool(f.integration, { ...f.allocation(), policy: "most-remaining", supportedPolicies }, evidence) as any;
  assert.equal(b.accountId, "b");
  evidence.reject("b", 429);
  assert.throws(() => f.registry.transition(f.integration, b.id, "commit", evidence), /evidence changed/);
});

const HOUR = 3600_000, WEEK = 168 * HOUR;
const iso = (at: number) => new Date(at).toISOString();
function paceFixture(now: number) {
  const short = (remaining: number, bucket = "five_hour"): QuotaWindow => ({ bucket, windowMinutes: 300, usedPercent: 100 - remaining, remainingPercent: remaining, resetsAt: iso(now + HOUR) });
  const weekly = (used: number, resetIn: number | null, bucket = "seven_day"): QuotaWindow => ({ bucket, windowMinutes: 10080, usedPercent: used, remainingPercent: 100 - used, resetsAt: resetIn === null ? null : iso(now + resetIn) });
  const observed = (windows: QuotaWindow[], provider: "claude" | "codex" = "claude"): Observation => ({ models: [{ id: "claude-sonnet-fixture", name: "Fixture" }], catalogAt: iso(now), attemptedAt: iso(now), error: null,
    quota: { accountId: "x", provider, status: "ok", observedAt: iso(now), windows } });
  const evidence = (windows: QuotaWindow[], reservations = 0, burn: Record<string, number> = {}) => selectionEvidence("claude", observed(windows), "claude-sonnet-fixture", reservations, now, burn);
  const rank = (accounts: Record<string, QuotaWindow[]>, reservations: Record<string, number> = {}, burn: Record<string, Record<string, number>> = {}) =>
    rankCandidates("weekly-pace", Object.entries(accounts).map(([accountId, windows]) => ({ accountId, evidence: evidence(windows, reservations[accountId] ?? 0, burn[accountId]) }))).map(c => c.accountId);
  return { short, weekly, observed, evidence, rank };
}

test("Weekly pace starts unused weekly timers, keeps a short-window reserve, then harvests allowance behind pace", () => {
  const now = Date.now(), { short, weekly, observed, evidence, rank } = paceFixture(now);
  const expiring = [short(90), weekly(45, 6 * HOUR)], fresh = [short(90), weekly(1, WEEK)];
  assert.equal(evidence(expiring).weeklyPacePercent, 51.4, "45% used with six hours left is well behind pace");
  assert.equal(evidence(fresh).weeklyPacePercent, -1);
  assert.deepEqual(rank({ fresh, expiring }), ["expiring", "fresh"], "allowance about to reset beats a week just begun");

  const idle = [short(10), weekly(0, null)];
  assert.equal(eligibility("claude", true, "claude-sonnet-fixture", observed(idle), true, now), "eligible");
  assert.deepEqual(evidence(idle), { ...evidence(idle), shortUnstarted: false, weeklyUnstarted: true, weeklyPacePercent: null });
  const coldShort: QuotaWindow[] = [{ bucket: "five_hour", windowMinutes: 300, usedPercent: 0, remainingPercent: 100, resetsAt: null }, weekly(45, 6 * HOUR)];
  assert.equal(evidence(coldShort).shortUnstarted, true);
  assert.equal(evidence(coldShort).weeklyUnstarted, false);
  assert.deepEqual(rank({ expiring, idle }), ["idle", "expiring"], "an unstarted weekly timer outranks everything, even the reserve");

  const ahead = [short(SHORT_RESERVE_PERCENT), weekly(60, 72 * HOUR)], tight = [short(SHORT_RESERVE_PERCENT - 1), weekly(10, 6 * HOUR)];
  assert.deepEqual(rank({ tight, ahead }), ["ahead", "tight"], "below the reserve backs off despite better pace");
  assert.deepEqual(rank({ tight, worse: [short(10), weekly(60, 72 * HOUR)] }), ["tight", "worse"], "all under the reserve: most short headroom");
  assert.deepEqual(rank({ none: [short(90)], ahead: [short(90), weekly(60, 144 * HOUR)] }), ["ahead", "none"], "no weekly window ranks last");
  assert.deepEqual(rank({ expiring, fresh }, { expiring: 1 }), ["expiring", "fresh"], "a startup reservation does not send a session ahead of pace");
  assert.deepEqual(rank({ a: fresh, b: fresh }), ["a", "b"], "ties keep cursor order");

  const families = [short(90), weekly(20, 84 * HOUR), weekly(45, 84 * HOUR, "seven_day_sonnet"), weekly(100, 84 * HOUR, "seven_day_opus")];
  assert.equal(evidence(families).weeklyPacePercent, 5, "the most constrained applicable weekly sets the pace; Opus does not apply");
  assert.equal(evidence([short(90), weekly(20, 84 * HOUR), weekly(0, null, "seven_day_sonnet")]).weeklyUnstarted, true);
  const codex = selectionEvidence("codex", observed([{ ...weekly(30, 84 * HOUR), bucket: "codex:primary" }, short(70, "codex:secondary")], "codex"), "claude-sonnet-fixture", 0, now);
  assert.deepEqual([codex.weeklyPacePercent, codex.shortHeadroomPercent], [20, 70], "Codex windows are classified by duration, not position");

  assert.match(selectionReason("weekly-pace", evidence(idle)), /not started; this session starts its timer/);
  assert.match(selectionReason("weekly-pace", evidence(tight)), /under the 30% short-window reserve; this one has the most \(29%\)/);
  assert.match(selectionReason("weekly-pace", evidence(expiring)), /51.4 points behind weekly pace; short-window headroom 90%/);
  assert.match(selectionReason("weekly-pace", evidence(fresh)), /1 points ahead/);
});

test("Weekly pace treats near-equal pace as even and reserves projected short-window headroom", () => {
  const now = Date.now(), { short, weekly, evidence, rank } = paceFixture(now);
  // Half the week has elapsed, so pace is 50 − percent used.
  const busy = [short(50), weekly(38, 84 * HOUR)], idle = [short(90), weekly(40, 84 * HOUR)], ahead = [short(100), weekly(38 + PACE_BAND_POINTS + 1, 84 * HOUR)];
  assert.deepEqual(rank({ busy, idle, ahead }), ["idle", "busy", "ahead"], "within the band, short-window headroom decides; outside it, pace still does");

  const burning = [short(90), weekly(20, 84 * HOUR)], steady = [short(50), weekly(48, 84 * HOUR)];
  assert.deepEqual([evidence(burning, 0, { five_hour: 70 }).shortProjectedHeadroomPercent, evidence(burning, 0, { five_hour: 70 }).shortBurnPercentPerHour], [20, 70], "90% left less an hour at 70 points/hour");
  assert.deepEqual(rank({ burning, steady }), ["burning", "steady"], "with no burn known, pace decides");
  assert.deepEqual(rank({ burning, steady }, {}, { burning: { five_hour: 70 } }), ["steady", "burning"], "projected under the reserve backs off despite headroom now");
  assert.deepEqual(rank({ burning, worse: burning }, {}, { burning: { five_hour: 70 }, worse: { five_hour: 80 } }), ["burning", "worse"], "all under: most projected headroom");
  assert.match(selectionReason("weekly-pace", evidence(steady, 0, { five_hour: 5 })), /short-window headroom 50%, 45% projected at reset at 5 points\/hour/);
});

test("Weekly pace spreads startup reservations only among accounts behind pace", () => {
  const now = Date.now(), { short, weekly, evidence, rank } = paceFixture(now);
  // Half the week has elapsed, so pace is 50 − percent used.
  const far = [short(90), weekly(5, 84 * HOUR)], near = [short(90), weekly(15, 84 * HOUR)], lagging = [short(90), weekly(48, 84 * HOUR)];
  const owner = [short(90), weekly(70, 84 * HOUR)], heavy = [short(90), weekly(80, 84 * HOUR)];
  assert.deepEqual(rank({ owner, far, near }), ["far", "near", "owner"]);
  assert.deepEqual(rank({ owner, far, near }, { far: 1 }), ["near", "far", "owner"], "a reserved account behind pace yields to another behind pace");
  assert.deepEqual(rank({ owner, far, near }, { far: 2, near: 2 }), ["far", "near", "owner"], "a burst stacks behind pace rather than reach an account ahead of it");
  assert.deepEqual(rank({ owner, lagging }, { lagging: 3 }), ["lagging", "owner"], "two points behind still counts");
  assert.deepEqual(rank({ owner, heavy }, { owner: 1 }), ["heavy", "owner"], "with none behind pace, reservations spread as before");

  const burning = { far: { five_hour: 70 } };
  assert.deepEqual(rank({ owner, far }, {}, burning), ["owner", "far"], "behind pace but projected under the reserve does not count");
  const unstarted = [short(90), weekly(0, null)];
  assert.deepEqual(rank({ unstarted, owner }, { unstarted: 1 }), ["unstarted", "owner"], "an unstarted weekly timer counts as behind");
  assert.deepEqual(rank({ unstarted, far }, { unstarted: 1 }), ["far", "unstarted"], "and spreads with the others behind pace");

  assert.match(selectionReason("weekly-pace", evidence(far)), /45 points behind weekly pace; short-window headroom 90%; among accounts behind weekly pace, fewest startup reservations$/);
  assert.match(selectionReason("weekly-pace", evidence(owner)), /20 points ahead of weekly pace; .*; no candidate is behind weekly pace, so among all with fewest startup reservations$/);
});

test("a usage ceiling makes its share of each window the whole of it for selection", () => {
  const now = Date.now(), { short, weekly, observed, evidence, rank } = paceFixture(now);
  const half = { shortPercent: 50, weeklyPercent: 50 };
  const capped = (windows: QuotaWindow[], ceiling: UsageCeiling = half) => withCeiling(observed(windows), ceiling).quota!.windows;
  assert.deepEqual(capped([short(80), weekly(30, 84 * HOUR)]).map(w => [w.usedPercent, w.remainingPercent]), [[40, 60], [60, 40]], "used is rescaled to the allowed share");
  assert.deepEqual(capped([short(40), weekly(70, 84 * HOUR)]).map(w => w.remainingPercent), [0, 0], "past the ceiling reads as exhausted, not negative");
  assert.deepEqual(capped([short(80), weekly(30, 84 * HOUR)], { weeklyPercent: 50 }).map(w => w.usedPercent), [20, 60], "an omitted class is uncapped");
  assert.deepEqual(capped([weekly(0, null)]).map(w => [w.usedPercent, w.resetsAt]), [[0, null]], "an unstarted weekly timer stays unstarted");
  const plain = observed([short(80)]);
  assert.equal(withCeiling(plain, undefined), plain);

  assert.equal(eligibility("claude", true, "claude-sonnet-fixture", observed(capped([short(55), weekly(49, 84 * HOUR)])), true, now), "eligible");
  assert.equal(eligibility("claude", true, "claude-sonnet-fixture", observed(capped([short(55), weekly(50, 84 * HOUR)])), true, now), "exhausted", "weekly ceiling reached");
  assert.equal(eligibility("claude", true, "claude-sonnet-fixture", observed(capped([short(50), weekly(10, 84 * HOUR)])), true, now), "exhausted", "short ceiling reached");
  assert.equal(eligibility("claude", true, "claude-sonnet-fixture", observed(capped([short(50), weekly(10, 84 * HOUR)])), false, now), "exhausted", "Manual cannot exceed it either");

  // Half the week has elapsed: an uncapped account at 30% is 20 behind pace,
  // one capped at 50% is 10 ahead of its own allowance.
  assert.equal(evidence(capped([short(90), weekly(30, 84 * HOUR)])).weeklyPacePercent, -10);
  assert.deepEqual(rank({ contributed: capped([short(90), weekly(30, 84 * HOUR)]), owned: [short(90), weekly(30, 84 * HOUR)] }), ["owned", "contributed"]);
  assert.deepEqual(rank({ contributed: capped([short(90), weekly(10, 84 * HOUR)]), owned: [short(90), weekly(45, 84 * HOUR)] }), ["contributed", "owned"], "behind its own pace still wins");
  assert.deepEqual(rank({ contributed: capped([short(80), weekly(10, 84 * HOUR)]), owned: [short(80), weekly(10, 84 * HOUR)] }), ["owned", "contributed"], "the short reserve is a share of the allowed 50%");
  assert.deepEqual(burnWithCeiling({ five_hour: 10 }, half), { five_hour: 20 });
  assert.deepEqual(burnWithCeiling({ five_hour: 10 }, { weeklyPercent: 50 }), { five_hour: 10 });
});

test("pool admission applies each member's usage ceiling", async () => {
  const f = fixture();
  f.store.saveAccounts(f.store.loadAccounts().map(a => a.id === "a" ? { ...a, usageCeiling: { shortPercent: 25 } } : a));
  await Promise.all([f.evidence.refresh("a"), f.evidence.refresh("b")]);
  const overview = f.registry.overview(f.integration, f.evidence, { poolId: f.pool.id, model: "claude-sonnet-fixture" }) as any;
  assert.deepEqual(overview.selection.decisions.map((d: any) => [d.accountId, d.reason]), [["a", "exhausted"], ["b", "eligible"]], "25% used reaches a 25% ceiling");
  assert.equal(overview.accounts.find((a: any) => a.id === "a").windows[0].usedPercent, 25, "the overview keeps observed percentages");
  assert.equal((f.registry.preparePool(f.integration, f.allocation(), f.evidence) as any).accountId, "b");
  f.store.saveAccounts(f.store.loadAccounts().map(a => a.id === "a" ? { ...a, usageCeiling: { shortPercent: 60 } } : a));
  assert.equal((f.registry.preparePool(f.integration, f.allocation(), f.evidence) as any).accountId, "a", "a raised ceiling takes effect without a restart");
  assert.throws(() => f.store.saveAccounts(f.store.loadAccounts().map(a => a.id === "a" ? { ...a, usageCeiling: { shortPercent: 100 } } : a)), /usage ceiling/);
});

test("burn rate comes from recent short-window observations and restarts with each window", () => {
  const f = fixture(), evidence = new PoolEvidence(async () => [], async () => { throw new Error("must not read"); });
  const now = Date.now(), reset = Math.floor((now + HOUR) / 1000);
  const headers = (used: number, resetAt = reset) => ({ "anthropic-ratelimit-unified-5h-utilization": String(used / 100), "anthropic-ratelimit-unified-5h-reset": String(resetAt),
    "anthropic-ratelimit-unified-7d-utilization": "0.5", "anthropic-ratelimit-unified-7d-reset": String(reset + 86_400) });
  evidence.observe("a", "claude", headers(20), now - 50 * 60_000);
  evidence.observe("a", "claude", headers(20), now - 20 * 60_000);
  evidence.observe("a", "claude", headers(25), now - 15 * 60_000);
  assert.deepEqual(evidence.burn("a"), {}, "five minutes of history is too little to project");
  for (let i = 0; i < 200; i++) evidence.observe("a", "claude", headers(30), now - 199 + i);
  assert.deepEqual(evidence.burn("a"), { five_hour: 30 }, "10 points over the last 20 minutes; the 50-minute-old sample has aged out");
  const e = (f.registry.overview(f.integration, evidence, { poolId: f.pool.id, model: "claude-sonnet-fixture" }) as any).selection.decisions[0].evidence;
  assert.equal(e.shortBurnPercentPerHour, 30, "the allocator passes the burn rate");
  assert.ok(e.shortProjectedHeadroomPercent > 39 && e.shortProjectedHeadroomPercent <= 40, "70% left less about an hour at 30 points/hour");
  evidence.observe("a", "claude", headers(2, reset + 5 * 3600), now + 60_000);
  assert.deepEqual(evidence.burn("a"), {}, "a new window starts a new history");
});

test("Weekly pace needs no client support and persists its explanation through prepare and commit", async () => {
  const f = fixture(), now = Date.now(), { short, weekly } = paceFixture(now);
  const windows: Record<string, QuotaWindow[]> = { a: [short(80), weekly(45, 6 * HOUR)], b: [short(100), weekly(0, null)] };
  const evidence = new PoolEvidence(async () => [{ id: "claude-sonnet-fixture", name: "Fixture" }], async accountId => ({ accountId, provider: "claude", status: "ok", observedAt: new Date().toISOString(), windows: windows[accountId]! }));
  f.registry.savePool({ ...f.pool, revision: 1, policy: "weekly-pace" });
  // Consumers need not list a policy to use it; the overview names every policy.
  const selected = await f.registry.preparePoolWithRefresh(f.integration, f.allocation(), evidence, new AbortController().signal) as any;
  assert.equal(selected.accountId, "b");
  assert.equal(selected.policy, "weekly-pace");
  assert.equal(selected.selectionEvidence.weeklyUnstarted, true);
  assert.match(selected.reason, /starts its timer/);
  const parallel = f.registry.preparePool(f.integration, { ...f.allocation(), supportedPolicies }, evidence) as any;
  assert.equal(parallel.accountId, "a", "a burst spreads before the jump start repeats");
  assert.match(parallel.reason, /behind weekly pace/);
  f.registry.transition(f.integration, selected.id, "commit", evidence);
  const overview = f.registry.overview(f.integration, evidence, { poolId: f.pool.id, model: "claude-sonnet-fixture" }) as any;
  assert.ok(overview.supportedPolicies.includes("weekly-pace"));
  assert.deepEqual(overview.policies.find((p: { id: string }) => p.id === "weekly-pace"), { id: "weekly-pace", label: "Weekly pace" });
  assert.ok(overview.selection.decisions[0].evidence.weeklyPacePercent > 50);
});

test("a consumer can pick an account in an automatic pool; admission refreshes only that account's catalog", async () => {
  const f = fixture(), now = Date.now(), { short, weekly } = paceFixture(now), reads: string[] = [];
  const evidence = new PoolEvidence(async accountId => { reads.push(`catalog:${accountId}`); return [{ id: "claude-sonnet-fixture", name: "Fixture" }]; }, async accountId => {
    reads.push(`quota:${accountId}`);
    return { accountId, provider: "claude", status: "ok", observedAt: new Date().toISOString(), windows: [short(80), weekly(10, 6 * HOUR)] };
  });
  f.registry.savePool({ ...f.pool, revision: 1, policy: "weekly-pace" });
  const picked = await f.registry.preparePoolWithRefresh(f.integration, { ...f.allocation(), policy: "manual", accountId: "b" }, evidence, new AbortController().signal) as any;
  assert.deepEqual([picked.accountId, picked.policy, picked.reason], ["b", "manual", "Explicit manual account"]);
  assert.deepEqual(reads, ["catalog:b"], "a stale catalog is refreshed for the picked account only; Manual needs no quota");
  const other = await f.registry.preparePoolWithRefresh(f.integration, { ...f.allocation(), policy: "round-robin" }, evidence, new AbortController().signal) as any;
  assert.equal(other.policy, "round-robin", "any policy can override the pool default per session");
});

test("manual admission re-reads a pinned account once its rejection cooldown has elapsed", async t => {
  const f = fixture(), { short, weekly } = paceFixture(Date.now()), reads: string[] = [];
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const evidence = new PoolEvidence(async accountId => { reads.push(`catalog:${accountId}`); return [{ id: "claude-sonnet-fixture", name: "Fixture" }]; }, async accountId => {
    reads.push(`quota:${accountId}`);
    return { accountId, provider: "claude", status: "ok", observedAt: new Date(now).toISOString(), windows: [short(80), weekly(10, 6 * HOUR)] };
  });
  await evidence.refresh("b");
  evidence.reject("b", 429, "60");
  reads.length = 0;
  const prepare = () => f.registry.preparePoolWithRefresh(f.integration, { ...f.allocation(), policy: "manual", accountId: "b" }, evidence, new AbortController().signal) as Promise<any>;
  now += 5_000;
  await assert.rejects(prepare(), /manual account is not eligible: cooldown/);
  assert.deepEqual(reads, [], "a running cooldown sends no read");
  now += 60_000;
  const picked = await prepare();
  assert.deepEqual([picked.accountId, picked.policy], ["b", "manual"]);
  assert.deepEqual(reads.toSorted(), ["catalog:b", "quota:b"], "an elapsed cooldown is cleared by one fresh read of the pinned account");
  assert.equal(evidence.get("b").blocked, undefined);
});

test("manual Codex admission refreshes only its selected account's permission and preserves refusals", async (t) => {
  for (const scenario of ["cold", "stale", "fresh", "denied", "failed", "cooldown"] as const) await t.test(scenario, async (scenarioTest) => {
    const f = fixture("codex"), reads: string[] = [];
    let fail = false;
    const evidence = new PoolEvidence(async id => { reads.push(`catalog:${id}`); return [{ id: "model", name: "Model" }]; }, async accountId => {
      reads.push(`quota:${accountId}`);
      if (fail) throw new Error("fixture unavailable");
      return { accountId, provider: "codex", status: "ok", observedAt: new Date().toISOString(),
        ordinaryUsageAllowed: scenario !== "denied", ordinaryUsageObservedAt: new Date().toISOString(),
        windows: [{ bucket: "codex:primary", windowMinutes: 10080, usedPercent: 0, remainingPercent: 100, resetsAt: new Date(Date.now() + 86_400_000).toISOString() }] };
    });
    if (scenario !== "cold") {
      const observation = await evidence.refresh("b");
      if (scenario === "stale" || scenario === "failed") {
        observation.quota!.ordinaryUsageObservedAt = new Date(Date.now() - QUOTA_FRESH_MS - 1000).toISOString();
        // Live traffic updates displayed quota without renewing the permission.
        evidence.observe("b", "codex", { "x-codex-primary-used-percent": "0" });
        assert.equal(eligibility("codex", true, "model", evidence.get("b"), false), "quota-stale");
        // Avoid waiting out refresh's successful-read backoff.
        scenarioTest.mock.method(Date, "now", () => Date.parse(observation.quota!.observedAt) + 1500);
      }
      if (scenario === "cooldown") evidence.reject("b", 429, "60");
      reads.length = 0;
    }
    fail = scenario === "failed";
    const body = { ...f.allocation(), provider: "codex", model: "model", policy: "manual", accountId: "b" };
    const prepare = () => f.registry.preparePoolWithRefresh(f.integration, body, evidence, new AbortController().signal) as Promise<any>;
    try {
      if (["denied", "failed", "cooldown"].includes(scenario)) {
        await assert.rejects(prepare(), /manual account is not eligible: (exhausted|quota unknown|cooldown)/);
        assert.equal(f.registry.clients().length, 0, "no different account is allocated on refusal");
      } else {
        const [first, second] = await Promise.all([prepare(), prepare()]);
        assert.deepEqual(first, second, "parallel prepares coalesce and retain the same allocation");
        assert.deepEqual([first.accountId, first.policy], ["b", "manual"]);
        f.registry.transition(f.integration, body.id, "commit", evidence);
        await prepare();
      }
      assert.ok(reads.every(read => read.endsWith(":b")), "other pool members are never refreshed");
      assert.equal(reads.filter(read => read.startsWith("quota:")).length,
        ["cold", "stale", "failed"].includes(scenario) ? 1 : 0, "only missing or stale permission triggers a coalesced probe");
    } finally { scenarioTest.mock.restoreAll(); }
  });
});

test("admission refresh is coalesced and globally bounded across more than four members", async () => {
  let reads = 0, peak = 0, active = 0;
  const ids = Array.from({ length: 12 }, (_, i) => `a${i}`);
  const evidence = new PoolEvidence(async () => [{ id: "model", name: "Model" }], async accountId => {
    reads++; peak = Math.max(peak, ++active);
    await new Promise(r => setTimeout(r, 5)); active--;
    return { accountId, provider: "codex", status: "ok", observedAt: new Date().toISOString(), windows: [{ bucket: "codex:primary", remainingPercent: 70, usedPercent: 30, windowMinutes: 10080, resetsAt: new Date(Date.now() + 3600_000).toISOString() }] };
  });
  const signal = new AbortController().signal;
  await Promise.all([evidence.refreshAdmission(ids, "codex", "model", signal, () => true), evidence.refreshAdmission(ids, "codex", "model", signal, () => true)]);
  assert.equal(reads, ids.length); assert.equal(peak, 4); assert.equal(evidence.active(), 0);
  await evidence.refreshAdmission(ids, "codex", "model", signal, () => true);
  assert.equal(reads, ids.length, "fresh evidence is reused");
});

test("admission cancellation, deadline, revocation and edits cannot publish a late pin", async () => {
  for (const action of ["abort", "deadline", "revoke", "edit", "cancel"] as const) {
    const f = fixture(); let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const evidence = new PoolEvidence(async () => { await gate; return [{ id: "claude-sonnet-fixture", name: "Fixture" }]; }, async accountId => {
      await gate;
      return { accountId, provider: "claude", status: "ok", observedAt: new Date().toISOString(), windows: [{ bucket: "five_hour", windowMinutes: 300, usedPercent: 20, remainingPercent: 80, resetsAt: new Date(Date.now() + 3600_000).toISOString() }] };
    });
    const controller = new AbortController(), body = f.allocation();
    const pending = f.registry.preparePoolWithRefresh(f.integration, body, evidence, controller.signal, action === "deadline" ? 5 : 1000);
    const rejected = assert.rejects(pending, /cancelled|deadline|revoked|changed/);
    if (action === "abort") controller.abort();
    if (action === "revoke") f.registry.revoke(f.integration);
    if (action === "edit") f.registry.savePool({ ...f.pool, revision: 1, accountIds: ["a"] });
    if (action === "cancel") f.registry.transition(f.integration, body.id, "cancel");
    if (action !== "deadline") release();
    await rejected; release();
    await new Promise(r => setImmediate(r));
    assert.equal(f.registry.hasBinding(f.integration, body.id), false);
    assert.equal(evidence.active(), 0);
  }
});

test("partial refresh failures exclude that account and preserve Retry-After backoff", async () => {
  const f = fixture(); let failures = 0;
  const good = rankedEvidence({ a: [70, 60] }); await good.refresh("a");
  const evidence = new PoolEvidence(async () => [{ id: "claude-sonnet-fixture", name: "Fixture" }], async id => {
    if (id === "a") return good.get(id).quota!;
    failures++; return { accountId: id, provider: "claude", observedAt: new Date().toISOString(), status: "unavailable", windows: [], retryAfterSeconds: 60 };
  });
  const request = () => ({ ...f.allocation(), policy: "most-remaining", supportedPolicies });
  const first = await f.registry.preparePoolWithRefresh(f.integration, request(), evidence, new AbortController().signal) as any;
  assert.equal(first.accountId, "a");
  await f.registry.preparePoolWithRefresh(f.integration, request(), evidence, new AbortController().signal);
  assert.equal(failures, 1);
});

test("elapsed reset triggers evidence refresh while a future cooldown and Retry-After do not", async t => {
  let now = Date.now(), calls = 0;
  t.mock.method(Date, "now", () => now);
  const evidence = new PoolEvidence(async () => [{ id: "model", name: "Model" }], async accountId => {
    calls++;
    return { accountId, provider: "codex", status: "ok", observedAt: new Date(now).toISOString(), windows: [{ bucket: "codex:primary", windowMinutes: 10080, usedPercent: calls === 1 ? 100 : 0, remainingPercent: calls === 1 ? 0 : 100, resetsAt: new Date(now + 2000).toISOString() }] };
  });
  await evidence.refresh("a");
  assert.equal(evidence.needsRefresh("codex", "model", "a"), false);
  now += 2000;
  assert.equal(evidence.needsRefresh("codex", "model", "a"), true);
  assert.equal(eligibility("codex", true, "model", evidence.get("a"), true, now), "exhausted");
  await evidence.refreshAdmission(["a"], "codex", "model", new AbortController().signal, () => true);
  assert.equal(calls, 2);
  evidence.reject("a", 429, "60");
  now += 3000;
  await evidence.refreshAdmission(["a"], "codex", "model", new AbortController().signal, () => true);
  assert.equal(calls, 2);
  assert.equal(eligibility("codex", true, "model", evidence.get("a"), true, now), "cooldown");
});

test("cancelling admission stops queued refreshes without cancelling a shared reader", async () => {
  let release!: () => void, calls = 0;
  const gate = new Promise<void>(r => { release = r; });
  const evidence = new PoolEvidence(async () => [], async accountId => {
    calls++; await gate;
    return { accountId, provider: "codex", status: "unavailable", observedAt: new Date().toISOString(), windows: [] };
  });
  const controller = new AbortController();
  const admission = evidence.refreshAdmission(Array.from({ length: 16 }, (_, i) => `a${i}`), "codex", "model", controller.signal, () => true);
  assert.equal(calls, 4);
  const shared = evidence.refresh("a0");
  controller.abort(new Error("cancelled"));
  await assert.rejects(admission, /cancelled/);
  release(); await shared; await new Promise(r => setImmediate(r));
  assert.equal(calls, 4); assert.equal(evidence.active(), 0);
});

test("thinking-aware allocation excludes incompatible members and persists request identity", async () => {
  const f = fixture();
  await Promise.all([f.evidence.refresh("a"), f.evidence.refresh("b")]);
  f.evidence.setCatalog("a", [{ id: "claude-sonnet-fixture", name: "Fixture", supportedReasoningEfforts: [{ reasoningEffort: "low", description: "" }] }]);
  f.evidence.setCatalog("b", [{ id: "claude-sonnet-fixture", name: "Fixture", supportedReasoningEfforts: [{ reasoningEffort: "high", description: "" }] }]);
  const body = { ...f.allocation(), thinking: "on:high" };
  const selected = f.registry.preparePool(f.integration, body, f.evidence) as any;
  assert.equal(selected.accountId, "b");
  f.registry.transition(f.integration, body.id, "commit", f.evidence);
  assert.deepEqual(f.registry.preparePool(f.integration, body, f.evidence), { ...selected, state: "committed" });
  assert.throws(() => f.registry.preparePool(f.integration, { ...body, thinking: "on:low" }, f.evidence), /conflicts/);
  assert.throws(() => f.registry.preparePool(f.integration, { ...f.allocation(), thinking: "on:max" }, f.evidence), /no eligible/);
  assert.throws(() => f.registry.preparePool(f.integration, { ...f.allocation(), thinking: "invalid" }, f.evidence), /invalid thinking/);
});

test("commit rechecks requested thinking without changing a prepared pin", async () => {
  const f = fixture(); await f.evidence.refresh("a");
  f.evidence.setCatalog("a", [{ id: "claude-sonnet-fixture", name: "Fixture", supportedReasoningEfforts: [{ reasoningEffort: "high", description: "" }] }]);
  const body = { ...f.allocation(), thinking: "on:high" };
  f.registry.preparePool(f.integration, body, f.evidence);
  f.evidence.setCatalog("a", [{ id: "claude-sonnet-fixture", name: "Fixture", supportsEffort: false }]);
  assert.throws(() => f.registry.transition(f.integration, body.id, "commit", f.evidence), /evidence changed/);
  assert.equal(f.registry.binding(f.integration, body.id).accountId, "a");
  assert.equal(f.registry.clients().length, 0);
});

test("a proxied response records inference quota, keeps probed buckets, clears rejection and reads as fresh", async () => {
  const f = fixture();
  const probed = { bucket: "seven_day_opus", windowMinutes: 10080, usedPercent: 40, remainingPercent: 60, resetsAt: new Date(Date.now() + 86_400_000).toISOString() };
  const evidence = new PoolEvidence(async () => [{ id: "claude-sonnet-fixture", name: "Fixture" }], async accountId => ({ accountId, provider: "claude", observedAt: new Date(Date.now()).toISOString(), status: "ok", windows: [
    { bucket: "five_hour", windowMinutes: 300, usedPercent: 90, remainingPercent: 10, resetsAt: new Date(Date.now() + 60_000).toISOString() }, probed] }));
  await evidence.refresh("a");
  assert.equal(evidence.get("a").quota?.source, "probe");
  evidence.reject("a", 429, "60");
  const headers = { "anthropic-ratelimit-unified-5h-utilization": "0.25", "anthropic-ratelimit-unified-5h-reset": String(Math.floor(Date.now() / 1000) + 3600),
    "anthropic-ratelimit-unified-7d-utilization": "0.5", "anthropic-ratelimit-unified-7d-reset": String(Math.floor(Date.now() / 1000) + 86_400) };
  assert.equal(evidence.observe("a", "claude", headers), true);
  const after = evidence.get("a");
  assert.equal(after.blocked, undefined, "a successful turn ends the cooldown");
  assert.equal(after.quota?.source, "inference");
  assert.deepEqual(after.quota?.windows.map(w => [w.bucket, w.remainingPercent]), [["five_hour", 75], ["seven_day", 50], ["seven_day_opus", 60]]);
  assert.deepEqual(after.models.map(m => m.id), ["claude-sonnet-fixture"], "catalog is untouched");
  assert.equal(evidence.needsRefresh("claude", "claude-sonnet-fixture", "a"), false, "fresh inference evidence admits without a probe");
  const account = (f.registry.overview(f.integration, evidence) as { accounts: { id: string; freshness: string; quota: { source?: string } }[] }).accounts.find(a => a.id === "a")!;
  assert.equal(account.freshness, "fresh"); assert.equal(account.quota.source, "inference");
  // Headers without quota signals change nothing; a failed quota probe is forgiven by a later turn, a catalog failure is not.
  assert.equal(evidence.observe("a", "claude", { "content-type": "application/json" }), false);
  const failing = new PoolEvidence(async () => [{ id: "m", name: "m" }], async () => { throw new Error("secret"); });
  await failing.refresh("b"); assert.equal(failing.get("b").error, "Quota refresh unavailable");
  failing.observe("b", "claude", headers); assert.equal(failing.get("b").error, null);
  const crashed = new PoolEvidence(async () => [{ id: "m", name: "m" }], async accountId => ({ accountId, provider: "codex", observedAt: new Date(Date.now()).toISOString(), status: "unavailable", windows: [], error: "app-server quota process failed (exit 3)" }));
  await crashed.refresh("d"); assert.equal(crashed.get("d").error, "Quota refresh unavailable: app-server quota process failed (exit 3)", "the reader's reason is kept");
  crashed.observe("d", "claude", headers); assert.equal(crashed.get("d").error, null);
  const noCatalog = new PoolEvidence(async () => { throw new Error("secret"); }, async accountId => ({ accountId, provider: "claude", observedAt: new Date(Date.now()).toISOString(), status: "ok", windows: [] }));
  await noCatalog.refresh("c"); noCatalog.observe("c", "claude", headers); assert.equal(noCatalog.get("c").error, "Account catalog unavailable");
});

test("Claude discovery reads CLI model rows once per hour and records that probe's quota", async t => {
  let now = Date.now(); t.mock.method(Date, "now", () => now);
  let reads = 0, fail = false;
  const cliModels = [{ value: "sonnet", displayName: "Sonnet", resolvedModel: "claude-sonnet-fixture" }];
  const evidence = new PoolEvidence(async () => [{ id: "claude-sonnet-fixture", name: "Fixture" }], async accountId => {
    reads++;
    if (fail) return { accountId, provider: "claude", observedAt: new Date(now).toISOString(), status: "unavailable", windows: [], error: "safe failure" };
    return { accountId, provider: "claude", observedAt: new Date(now).toISOString(), status: "ok", cliModels,
      windows: [{ bucket: "five_hour", windowMinutes: 300, usedPercent: 10, remainingPercent: 90, resetsAt: new Date(now + 3600_000).toISOString() }] };
  });
  const signal = new AbortController().signal, all = () => true;
  await evidence.discover(["a"], signal, all);
  assert.equal(reads, 0, "discovery without a provider stays catalog-only");
  await evidence.discover(["a"], signal, all, "codex");
  assert.equal(reads, 0, "no CLI rows for Codex");
  await evidence.discover(["a"], signal, all, "claude");
  assert.equal(reads, 1);
  const observed = evidence.get("a");
  assert.deepEqual(observed.cliModels, cliModels);
  assert.equal(observed.cliModelsAt, new Date(now).toISOString());
  assert.equal(observed.quota?.windows[0]?.remainingPercent, 90);
  assert.equal(observed.quota?.source, "probe");
  assert.equal("cliModels" in observed.quota!, false, "rows are not duplicated into the quota snapshot");

  now += 30 * 60_000;
  await evidence.discover(["a"], signal, all, "claude");
  assert.equal(reads, 1, "rows younger than an hour are reused");
  now += 31 * 60_000; fail = true;
  await evidence.discover(["a"], signal, all, "claude");
  assert.equal(reads, 2, "stale rows are reread");
  assert.deepEqual(evidence.get("a").cliModels, cliModels, "a failed read keeps the last rows");
  assert.equal(evidence.get("a").quota?.windows[0]?.remainingPercent, 90, "a failed read keeps the last quota");
  now += 60_000;
  await evidence.discover(["a"], signal, all, "claude");
  assert.equal(reads, 2, "failed CLI reads back off");
  now += 5 * 60_000; fail = false;
  await evidence.discover(["a"], signal, all, "claude");
  assert.equal(reads, 3);
  assert.equal(evidence.get("a").cliModelsAt, new Date(now).toISOString());
});

test("an explicit refresh records CLI model rows and keeps them when the next read has none", async t => {
  let now = Date.now(); t.mock.method(Date, "now", () => now);
  let rows: { value: string; displayName: string }[] | undefined = [{ value: "default", displayName: "Default" }];
  const evidence = new PoolEvidence(async () => [{ id: "m", name: "m" }], async accountId => ({ accountId, provider: "claude",
    observedAt: new Date(now).toISOString(), status: "unavailable", windows: [], error: "safe failure", ...(rows ? { cliModels: rows } : {}) }));
  const first = await evidence.refresh("a");
  assert.deepEqual(first.cliModels, rows);
  assert.equal(first.cliModelsAt, first.attemptedAt);
  assert.equal(first.quota, null, "an unavailable usage read still records no quota");
  const kept = rows; rows = undefined;
  now += 3600_000;
  const second = await evidence.refresh("a");
  assert.deepEqual(second.cliModels, kept);
  assert.equal(second.cliModelsAt, first.cliModelsAt);
});

const COLD: QuotaWindow = { bucket: "five_hour", windowMinutes: 300, usedPercent: 0, remainingPercent: 100, resetsAt: null };
type SizedInputs = SelectionOptions & { plan?: number; provider?: "claude" | "codex"; reservations?: number; burn?: Record<string, number>; ceiling?: UsageCeiling };
const sized = (sessionSize?: SessionSize) => sessionSize ? { sessionSize } : {};
function sizedFixture(now: number) {
  const { short, weekly, observed } = paceFixture(now);
  const cold = (): QuotaWindow => ({ ...COLD });
  const evidence = (windows: QuotaWindow[], { plan, provider = "claude", reservations = 0, burn = {}, ceiling, ...options }: SizedInputs = {}) => {
    const o = observed(windows, provider);
    if (plan !== undefined) o.quota!.planCapacityUnits = plan;
    return selectionEvidence(provider, withCeiling(o, ceiling), "claude-sonnet-fixture", reservations, now, burnWithCeiling(burn, ceiling),
      { ...options, ...(ceiling?.shortPercent ? { shortCeilingPercent: ceiling.shortPercent } : {}) });
  };
  const rank = (policy: PoolPolicy, accounts: Record<string, SelectionEvidence>) =>
    rankCandidates(policy, Object.entries(accounts).map(([accountId, evidence]) => ({ accountId, evidence }))).map(c => c.accountId);
  return { short, weekly, cold, evidence, rank };
}

test("Warm weekly pace starts cold short windows before warm accounts behind pace, then falls back to Weekly pace", () => {
  const now = Date.now(), { short, weekly, cold, evidence, rank } = sizedFixture(now);
  assert.equal(policyVersion("weekly-pace-warm"), 1);
  assert.equal(policyVersion("weekly-pace"), 3, "Weekly pace keeps its version");
  // Half the week has elapsed, so pace is 50 − percent used.
  const coldAhead = [cold(), weekly(60, 84 * HOUR)], warmBehind = [short(90), weekly(10, 84 * HOUR)];
  const e = { coldAhead: evidence(coldAhead), warmBehind: evidence(warmBehind) };
  assert.deepEqual([e.coldAhead.shortUnstarted, e.coldAhead.recentStarts, e.coldAhead.headroomPercent], [true, 0, 40]);
  assert.deepEqual(rank("weekly-pace", e), ["warmBehind", "coldAhead"], "Weekly pace harvests the account behind pace");
  assert.deepEqual(rank("weekly-pace-warm", e), ["coldAhead", "warmBehind"], "Warm weekly pace starts the idle five-hour timer first");
  assert.equal(selectionReason("weekly-pace-warm", e.coldAhead), "Warm weekly pace: short window not started; this session starts its timer (headroom 40%)");

  const idleWeek = evidence([short(90), weekly(0, null)]);
  assert.deepEqual(rank("weekly-pace-warm", { ...e, idleWeek }), ["idleWeek", "coldAhead", "warmBehind"], "an unstarted weekly timer outranks an unstarted short one");
  assert.equal(selectionReason("weekly-pace-warm", idleWeek), "Warm weekly pace: weekly window not started; this session starts its timer");

  const started = evidence(coldAhead, { recentStarts: 1 });
  assert.deepEqual(rank("weekly-pace-warm", { coldAhead: started, warmBehind: e.warmBehind }), ["warmBehind", "coldAhead"], "a start since the last observation already started that timer");
  assert.deepEqual(rank("weekly-pace-warm", { idleWeek: evidence([short(90), weekly(0, null)], { recentStarts: 2 }), coldAhead: e.coldAhead }), ["coldAhead", "idleWeek"]);
  assert.doesNotMatch(selectionReason("weekly-pace-warm", started), /not started/);

  const nearlySpent = [cold(), weekly(75, 84 * HOUR)];
  assert.equal(evidence(nearlySpent).headroomPercent, 25);
  assert.deepEqual(rank("weekly-pace-warm", { nearlySpent: evidence(nearlySpent), warmBehind: e.warmBehind }), ["warmBehind", "nearlySpent"], "a nearly spent week is not warmed");
  assert.deepEqual(rank("weekly-pace-warm", { nearlySpent: evidence(nearlySpent, { sessionSize: "small" }), warmBehind: evidence(warmBehind, { sessionSize: "small" }) }),
    ["nearlySpent", "warmBehind"], "a small session's 15% floor admits it");

  assert.deepEqual(rank("weekly-pace-warm", { coldAhead: e.coldAhead, coldBehind: evidence([cold(), weekly(20, 84 * HOUR)]) }), ["coldBehind", "coldAhead"], "among cold accounts, furthest behind pace first");
  assert.deepEqual(rank("weekly-pace-warm", { x: e.coldAhead, y: evidence(coldAhead) }), ["x", "y"], "ties keep cursor order");

  const fallback = { owner: evidence([short(90), weekly(70, 84 * HOUR)]), far: evidence([short(90), weekly(5, 84 * HOUR)], { reservations: 1 }),
    near: evidence([short(90), weekly(15, 84 * HOUR)]), tight: evidence([short(20), weekly(10, 84 * HOUR)]), started };
  assert.deepEqual(rank("weekly-pace-warm", fallback), ["near", "far", "started", "owner", "tight"]);
  assert.deepEqual(rank("weekly-pace-warm", fallback), rank("weekly-pace", fallback), "with nothing to warm, Weekly pace version 3 decides");
  assert.equal(selectionReason("weekly-pace-warm", fallback.near), "Warm weekly pace: 35 points behind weekly pace; short-window headroom 90%; among accounts behind weekly pace, fewest startup reservations");
  assert.match(selectionReason("weekly-pace-warm", fallback.tight), /^Warm weekly pace: every candidate is under the 30% short-window reserve/);
});

test("session sizes measure Claude plan capacity units, scaled by short ceilings, and otherwise a percentage reserve", () => {
  const now = Date.now(), { short, weekly, cold, evidence } = sizedFixture(now), week = weekly(40, 84 * HOUR);
  const fit = (windows: QuotaWindow[], sessionSize: SessionSize, inputs: SizedInputs = {}) => {
    const e = evidence(windows, { ...inputs, sessionSize });
    return [e.shortPlanCapacityUnits, e.shortProjectedCapacityUnits, e.sessionSizeFit];
  };
  const pro = { plan: 0.05 }, max5 = { plan: 0.25 }, max20 = { plan: 1 };
  assert.deepEqual(fit([cold(), week], "small", pro), [0.05, 0.05, "fits"]);
  assert.deepEqual(fit([cold(), week], "standard", pro), [0.05, 0.05, "fits"]);
  assert.deepEqual(fit([cold(), week], "large", pro), [0.05, 0.05, "tight"], "a cold Pro window is still too small for a large session");
  assert.equal(evidence([cold(), week], { ...pro, sessionSize: "large" }).effectiveShortReservePercent, 50);
  // Thresholds are inclusive and exact: 0.05 × 20% is 0.01, not 0.010000000000000002.
  assert.deepEqual(fit([short(20), week], "small", pro), [0.05, 0.01, "fits"]);
  assert.deepEqual(fit([short(19), week], "small", pro), [0.05, 0.0095, "tight"]);
  assert.deepEqual(fit([short(16), week], "standard", max5), [0.25, 0.04, "fits"]);
  assert.deepEqual(fit([short(15), week], "standard", max5), [0.25, 0.0375, "tight"]);
  assert.deepEqual(fit([short(12), week], "large", max20), [1, 0.12, "fits"]);
  assert.deepEqual(fit([short(11), week], "large", max20), [1, 0.11, "tight"]);
  const roomy = evidence([short(45), week], { ...max20, sessionSize: "large" });
  assert.deepEqual([roomy.shortProjectedCapacityUnits, roomy.sessionSizeFit], [0.45, "fits"], "45% of a 20x window fits a large session though under its 50% reserve");
  assert.equal(selectionReason("weekly-pace", roomy), "Weekly pace: 10 points behind weekly pace; short-window headroom 45%; among accounts behind weekly pace, fewest startup reservations; large session (fits, 0.45 short units)");

  // A 10% short ceiling leaves a 20x account 0.1 units; 2% used is 20% of that share.
  assert.deepEqual(fit([short(98), week], "large", { ...max20, ceiling: { shortPercent: 10 } }), [0.1, 0.08, "tight"]);
  assert.deepEqual(fit([short(98), week], "standard", { ...max20, ceiling: { shortPercent: 10 } }), [0.1, 0.08, "fits"]);
  assert.deepEqual(fit([short(80), week], "large", { ...max5, ceiling: { shortPercent: 50, weeklyPercent: 90 } }), [0.125, 0.075, "tight"]);
  assert.deepEqual(fit([short(98), week], "large", { ...max20, ceiling: { weeklyPercent: 50 } }), [1, 0.98, "fits"], "a weekly-only ceiling leaves short capacity whole");
  assert.deepEqual(fit([short(50), week], "large", { ...max20, burn: { five_hour: 40 } }), [1, 0.1, "tight"], "projected burn counts: 50% less an hour at 40 points/hour");

  assert.deepEqual(fit([short(60), week], "large"), [undefined, undefined, "unknown"], "an unknown Claude plan keeps the size's percentage reserve");
  assert.deepEqual(fit([short(40), week], "large"), [undefined, undefined, "tight"]);
  assert.deepEqual(fit([short(40), week], "standard"), [undefined, undefined, "unknown"]);
  assert.deepEqual(fit([short(10), week], "small"), [undefined, undefined, "tight"]);
  const codex = (remaining: number) => [{ ...short(remaining), bucket: "codex:secondary" }, { ...week, bucket: "codex:primary" }];
  assert.deepEqual(fit(codex(60), "large", { ...max20, provider: "codex" }), [undefined, undefined, "unknown"], "Codex plan units are not calibrated for sizing");
  assert.deepEqual(fit(codex(40), "large", { ...max20, provider: "codex" }), [undefined, undefined, "tight"]);
  assert.deepEqual(fit([week], "large", max20), [1, undefined, "unknown"], "no short window: nothing to measure");

  const plain = evidence([short(45), week], max20);
  for (const key of ["sessionSize", "sessionSizeFit", "effectiveShortReservePercent", "shortPlanCapacityUnits", "shortProjectedCapacityUnits"]) assert.equal(key in plain, false, key);
  assert.equal(plain.recentStarts, 0);
  assert.doesNotMatch(selectionReason("weekly-pace", plain), /session/);
});

test("session sizes rank fitting accounts first and steer plan sizes without refusing anyone", () => {
  const now = Date.now(), { short, weekly, cold, evidence, rank } = sizedFixture(now), week = (used = 40) => weekly(used, 84 * HOUR);
  const proColdVsMax5 = (sessionSize?: SessionSize) => ({ pro: evidence([cold(), week()], { plan: 0.05, ...sized(sessionSize) }), max5: evidence([short(60), week()], { plan: 0.25, ...sized(sessionSize) }) });
  assert.deepEqual(rank("weekly-pace-warm", proColdVsMax5()), ["pro", "max5"], "unsized, a cold Pro window is warmed");
  assert.deepEqual(rank("weekly-pace-warm", proColdVsMax5("large")), ["max5", "pro"], "a large session avoids Pro even when cold");
  assert.deepEqual(rank("weekly-pace", proColdVsMax5("large")), ["max5", "pro"]);
  assert.deepEqual(rank("round-robin", proColdVsMax5("large")), ["max5", "pro"], "fit applies to every automatic policy");

  const coldPair = (sessionSize?: SessionSize) => ({ max20: evidence([cold(), week()], { plan: 1, ...sized(sessionSize) }), pro: evidence([cold(), week()], { plan: 0.05, ...sized(sessionSize) }) });
  assert.deepEqual(rank("weekly-pace-warm", coldPair()), ["max20", "pro"]);
  assert.deepEqual(rank("weekly-pace-warm", coldPair("small")), ["pro", "max20"], "a small session takes the smallest cold plan");
  assert.deepEqual(rank("weekly-pace-warm", coldPair("large")), ["max20", "pro"]);
  const inBand = (sessionSize?: SessionSize) => ({ max20: evidence([short(90), week(40)], { plan: 1, ...sized(sessionSize) }), pro: evidence([short(90), week(42)], { plan: 0.05, ...sized(sessionSize) }) });
  assert.deepEqual(rank("weekly-pace", inBand()), ["max20", "pro"]);
  assert.deepEqual(rank("weekly-pace", inBand("small")), ["pro", "max20"], "within the pace band a small session takes the smaller plan");
  assert.deepEqual(rank("weekly-pace", inBand("standard")), ["max20", "pro"], "standard has no plan preference");
  const gap = { max20: evidence([short(90), week(10)], { plan: 1, sessionSize: "small" }), pro: evidence([short(90), week(40)], { plan: 0.05, sessionSize: "small" }) };
  assert.deepEqual(rank("weekly-pace", gap), ["max20", "pro"], "plan preference does not override a pace gap");
  const unknownPlan = (sessionSize?: SessionSize) => ({ unknown: evidence([short(90), week(30)], sized(sessionSize)), max20: evidence([short(90), week(30)], { plan: 1, ...sized(sessionSize) }) });
  assert.deepEqual(rank("weekly-pace", unknownPlan("large")), ["max20", "unknown"], "a known large plan ranks ahead of an unknown one");
  assert.deepEqual(rank("weekly-pace", unknownPlan("small")), ["max20", "unknown"], "known plans come first for small sessions too");

  const halfFull = (sessionSize?: SessionSize) => ({ unknown: evidence([short(80), week(10)], sized(sessionSize)), max20: evidence([short(45), week(40)], { plan: 1, ...sized(sessionSize) }) });
  assert.deepEqual(rank("weekly-pace", halfFull()), ["unknown", "max20"], "unsized, pace decides");
  assert.deepEqual(rank("weekly-pace", halfFull("large")), ["max20", "unknown"], "a known fit outranks an unknown plan that keeps the reserve");

  const codex = (remaining: number) => evidence([{ ...short(remaining), bucket: "codex:secondary" }, { ...week(10), bucket: "codex:primary" }], { provider: "codex", plan: 1, sessionSize: "large" });
  assert.deepEqual(rank("weekly-pace", { low: codex(40), high: codex(60) }), ["high", "low"], "Codex falls back to the 50% reserve");

  const tight = { unknown: evidence([short(40), week(30)], { sessionSize: "large" }), pro: evidence([short(100), week(35)], { plan: 0.05, sessionSize: "large" }), max5: evidence([short(30), week(45)], { plan: 0.25, sessionSize: "large" }) };
  assert.deepEqual(rank("weekly-pace", tight), ["max5", "pro", "unknown"], "nothing fits: the most known capacity units, then unknown plans; none refused");
  assert.deepEqual(rank("weekly-pace-warm", tight), ["max5", "pro", "unknown"]);
  assert.equal(selectionReason("weekly-pace", tight.max5), "Weekly pace: every candidate is under the large capacity target (this one has 0.075 short units; 30%); no candidate is behind weekly pace, so among all with fewest startup reservations; large session (tight, 0.075 short units)");
  assert.equal(selectionReason("weekly-pace", tight.unknown), "Weekly pace: every candidate is under the 50% short-window reserve; this one has the most (40%); no candidate is behind weekly pace, so among all with fewest startup reservations; large session (tight)");
  assert.match(selectionReason("most-remaining", tight.max5), /^Most remaining: .*; large session \(tight, 0.075 short units\)$/);
});

test("ranking with mixed known and unknown plans is a total order independent of input order", () => {
  const now = Date.now(), { short, weekly, cold, evidence } = sizedFixture(now), week = (used: number) => weekly(used, 84 * HOUR);
  const accounts: Record<string, SelectionEvidence> = {
    max20: evidence([short(45), week(40)], { plan: 1, sessionSize: "large" }),
    unknown: evidence([short(70), week(30)], { sessionSize: "large" }),
    pro: evidence([short(100), week(20)], { plan: 0.05, sessionSize: "large" }),
    unknownTight: evidence([short(35), week(10)], { sessionSize: "large" }),
    max5: evidence([short(80), week(45)], { plan: 0.25, sessionSize: "large" }),
    max5Cold: evidence([cold(), week(25)], { plan: 0.25, sessionSize: "large" }),
  };
  const permutations = <T>(items: T[]): T[][] => items.length <= 1 ? [items] : items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map(rest => [item, ...rest]));
  const expected: Partial<Record<PoolPolicy, string[]>> = {
    "weekly-pace": ["max5Cold", "max20", "max5", "unknown", "pro", "unknownTight"],
    "weekly-pace-warm": ["max5Cold", "max20", "max5", "unknown", "pro", "unknownTight"],
  };
  for (const [policy, order] of Object.entries(expected) as [PoolPolicy, string[]][]) {
    for (const ids of permutations(Object.keys(accounts))) {
      assert.deepEqual(rankCandidates(policy, ids.map(accountId => ({ accountId, evidence: accounts[accountId]! }))).map(c => c.accountId), order, `${policy}: ${ids.join(",")}`);
    }
  }

  // Regression: when every candidate is tight for a large session, a warm 5x with more units
  // beats both a cold-5h Pro and an unstarted-week Pro under both pace policies.
  const tightWarm5x = evidence([short(40), week(40)], { plan: 0.25, sessionSize: "large" }); // 0.10 units
  const tightCold5hPro = evidence([cold(), week(40)], { plan: 0.05, sessionSize: "large" }); // 0.05 units
  const tightColdWeekPro = evidence([cold(), weekly(0, null)], { plan: 0.05, sessionSize: "large" }); // 0.05 units
  for (const policy of ["weekly-pace", "weekly-pace-warm"] as const) {
    const ranked = rankCandidates(policy, [
      { accountId: "coldWeekPro", evidence: tightColdWeekPro },
      { accountId: "cold5hPro", evidence: tightCold5hPro },
      { accountId: "warm5x", evidence: tightWarm5x },
    ]);
    assert.equal(ranked[0]!.accountId, "warm5x", `${policy}: tight warm 5x beats cold tight Pro`);
    assert.match(selectionReason(policy, ranked[0]!.evidence), /every candidate is under the large capacity target/);
  }

  // Regression: a lower-tier unknown account far behind pace must not poison the pace-band leader
  // for higher-tier fitting accounts.
  const max20Fit = evidence([short(90), week(40)], { plan: 1, sessionSize: "small" }); // pace +10, fits
  const proFit = evidence([short(90), week(42)], { plan: 0.05, sessionSize: "small" }); // pace +8, fits (within 5 of +10)
  const unknownBehind = evidence([short(90), week(10)], { sessionSize: "small" }); // pace +40, unknown (fitRank 1)
  for (const policy of ["weekly-pace", "weekly-pace-warm"] as const) {
    const ranked = rankCandidates(policy, [
      { accountId: "max20", evidence: max20Fit },
      { accountId: "pro", evidence: proFit },
      { accountId: "unknown", evidence: unknownBehind },
    ]);
    assert.deepEqual(ranked.map(c => c.accountId), ["pro", "max20", "unknown"], `${policy}: unknown candidate does not disable pace-band planAffinity among fitting candidates`);
  }
});

test("pool prepare records a session size, keeps it in the retry identity and still selects when nothing fits", async () => {
  const f = fixture(), now = Date.now(), { short, weekly } = paceFixture(now), events: Record<string, any>[] = [];
  f.registry.events = { write: (type: string, data: Record<string, unknown>) => { if (type === "binding") events.push(data); } } as unknown as EventLog;
  const plans: Record<string, { plan: number; windows: QuotaWindow[] }> = { a: { plan: 0.05, windows: [COLD, weekly(40, 84 * HOUR)] }, b: { plan: 0.25, windows: [short(60), weekly(40, 84 * HOUR)] } };
  const read = (accountId: string) => ({ accountId, provider: "claude" as const, status: "ok" as const, observedAt: new Date().toISOString(), planCapacityUnits: plans[accountId]!.plan, windows: plans[accountId]!.windows });
  const evidence = new PoolEvidence(async () => [{ id: "claude-sonnet-fixture", name: "Fixture" }], async accountId => read(accountId));
  f.registry.savePool({ ...f.pool, revision: 1, policy: "weekly-pace-warm" });
  const signal = new AbortController().signal;

  const large = { ...f.allocation(), sessionSize: "large" };
  const selected = await f.registry.preparePoolWithRefresh(f.integration, large, evidence, signal) as any;
  assert.deepEqual([selected.accountId, selected.sessionSize, selected.policy, selected.policyVersion], ["b", "large", "weekly-pace-warm", 1]);
  assert.deepEqual([selected.selectionEvidence.shortPlanCapacityUnits, selected.selectionEvidence.shortProjectedCapacityUnits, selected.selectionEvidence.sessionSizeFit], [0.25, 0.15, "fits"]);
  assert.equal(selected.reason, "Warm weekly pace: 10 points behind weekly pace; short-window headroom 60%; among accounts behind weekly pace, fewest startup reservations; large session (fits, 0.15 short units)");
  assert.deepEqual(f.registry.preparePool(f.integration, large, evidence), selected, "a retry returns the same pin");
  for (const sessionSize of ["small", "standard", undefined]) assert.throws(() => f.registry.preparePool(f.integration, { ...large, sessionSize }, evidence), /conflicts/, String(sessionSize));
  assert.throws(() => f.registry.preparePool(f.integration, { ...f.allocation(), sessionSize: "huge" }, evidence), /invalid session size/);
  assert.throws(() => f.registry.preparePool(f.integration, { ...f.allocation(), sessionSize: null }, evidence), /invalid session size/);
  f.registry.transition(f.integration, large.id, "commit", evidence);
  assert.equal((f.registry.transition(f.integration, large.id, "inspect") as any).sessionSize, "large");
  const restarted = new ControlRegistry(f.store);
  assert.deepEqual(restarted.preparePool(f.integration, large, evidence), { ...selected, state: "committed" }, "the size survives a restart");

  const plain = f.registry.preparePool(f.integration, f.allocation(), evidence) as any;
  assert.equal(plain.accountId, "a", "unsized, the cold Pro window is warmed");
  assert.equal("sessionSize" in plain, false);
  assert.equal("sessionSizeFit" in plain.selectionEvidence, false);
  assert.equal(plain.reason, "Warm weekly pace: short window not started; this session starts its timer (headroom 60%)");

  const view = f.registry.overview(f.integration, evidence, { poolId: f.pool.id, model: "claude-sonnet-fixture", sessionSize: "standard" }) as any;
  assert.deepEqual(view.selection.decisions.map((d: any) => [d.accountId, d.evidence.sessionSize, d.evidence.sessionSizeFit, d.evidence.shortProjectedCapacityUnits]), [["a", "standard", "fits", 0.05], ["b", "standard", "fits", 0.15]]);
  assert.throws(() => f.registry.overview(f.integration, evidence, { poolId: f.pool.id, model: "claude-sonnet-fixture", sessionSize: "" }), /invalid session size/);
  assert.throws(() => f.registry.overview(f.integration, evidence, { sessionSize: "XL" }), /invalid session size/);

  plans.b!.windows = [short(40), weekly(70, 84 * HOUR)];
  plans.a!.windows = [short(100), weekly(70, 84 * HOUR)];
  const tightEvidence = new PoolEvidence(async () => [{ id: "claude-sonnet-fixture", name: "Fixture" }], async accountId => read(accountId));
  await Promise.all([tightEvidence.refresh("a"), tightEvidence.refresh("b")]);
  const squeezed = f.registry.preparePool(f.integration, { ...f.allocation(), policy: "weekly-pace", sessionSize: "large" }, tightEvidence) as any;
  assert.deepEqual([squeezed.accountId, squeezed.selectionEvidence.sessionSizeFit], ["b", "tight"], "nothing fits, yet the best eligible account is chosen");
  assert.match(squeezed.reason, /^Weekly pace: every candidate is under the large capacity target \(this one has 0.1 short units; 40%\)/);

  assert.throws(() => f.registry.preparePool(f.integration, { ...f.allocation(), model: "absent", sessionSize: "small" }, evidence), /no eligible/);
  const binding = events.map(e => [e.action, e.sessionSize ?? null]);
  assert.deepEqual(binding, [["prepare", "large"], ["commit", "large"], ["prepare", null], ["prepare", "large"], ["refuse", "small"]]);
  assert.deepEqual(events[0]!.candidates.map((c: any) => [c.accountId, c.rank, c.sessionSizeFit, c.shortProjectedCapacityUnits, c.recentStarts]), [["a", 1, "tight", 0.05, 0], ["b", 0, "fits", 0.15, 0]]);
  assert.equal(events[0]!.selectionEvidence.sessionSize, "large");
  assert.equal("sessionSize" in events[2]!.selectionEvidence, false);
});

test("Warm weekly pace counts recent starts across pools so sequential launches do not stack on one cold account", async t => {
  let now = Date.now(); t.mock.method(Date, "now", () => now);
  const f = fixture(), { short, weekly } = paceFixture(now), model = "claude-sonnet-fixture";
  // Half the week has elapsed, so pace is 50 − percent used: a and b are cold and ahead, c is warm and behind.
  const windows: Record<string, QuotaWindow[]> = { a: [COLD, weekly(60, 84 * HOUR)], b: [COLD, weekly(65, 84 * HOUR)], c: [short(90), weekly(10, 84 * HOUR)] };
  const evidence = new PoolEvidence(async () => [{ id: model, name: "Fixture" }], async accountId => ({ accountId, provider: "claude", status: "ok", observedAt: new Date(now).toISOString(), windows: windows[accountId]! }));
  f.registry.savePool({ ...f.pool, revision: 1, policy: "weekly-pace-warm", accountIds: ["a", "b", "c"] });
  const other = f.registry.savePool({ id: randomUUID(), name: "Other", provider: "claude", accountIds: ["a", "c"], policy: "manual", revision: 0 }) as { id: string };
  f.registry.grant({ id: f.integration.id, revision: 2, poolIds: [f.pool.id, other.id] });
  const refreshAll = () => Promise.all(["a", "b", "c"].map(id => evidence.refresh(id)));
  await refreshAll();
  now += 1000;
  const starts = () => (f.registry.overview(f.integration, evidence, { poolId: f.pool.id, model }) as any).selection.decisions.map((d: any) => [d.accountId, d.evidence.reservations, d.evidence.recentStarts]);
  const launch = () => { const body = f.allocation(), pin = f.registry.preparePool(f.integration, body, evidence) as any; f.registry.transition(f.integration, body.id, "commit", evidence); now += 1000; return pin; };

  const elsewhere = { ...f.allocation(), poolId: other.id, policy: "manual", accountId: "a" };
  f.registry.preparePool(f.integration, elsewhere, evidence);
  assert.deepEqual(starts(), [["a", 0, 1], ["b", 0, 0], ["c", 0, 0]], "a start in another pool counts; reservations are per pool");
  assert.equal(launch().accountId, "b", "a was just started elsewhere");
  f.registry.transition(f.integration, elsewhere.id, "cancel");
  const second = launch(), third = launch();
  assert.equal(second.accountId, "a", "a cancelled start does not count");
  assert.equal(third.accountId, "c", "both cold accounts now have a start their quota does not show yet");
  assert.match(third.reason, /^Warm weekly pace: 40 points behind weekly pace/);
  assert.deepEqual(starts(), [["a", 0, 1], ["b", 0, 1], ["c", 0, 1]], "committed starts count though they no longer reserve");

  const client = { id: "gateway-client", name: "Gateway" } as GatewayClientRecord;
  await f.registry.sessionAccount(client, "claude", f.pool.id, "s1", () => model, evidence);
  assert.deepEqual(starts().map((s: any[]) => s[2]), [1, 1, 2], "a gateway session pin counts too");

  now += 2000; await refreshAll(); now += 1;
  assert.deepEqual(starts().map((s: any[]) => s[2]), [0, 0, 0], "a newer quota observation supersedes earlier starts");
  assert.equal(launch().accountId, "a");
  now += 5 * 60_000;
  assert.deepEqual(starts().map((s: any[]) => s[2]), [0, 0, 0], "starts expire with the prepare window");
});

test("a sized Claude admission probes once for the plan capacity that inference headers lack", async t => {
  let now = Date.now(); t.mock.method(Date, "now", () => now);
  const model = "claude-sonnet-fixture", reads: string[] = [];
  let plan: number | undefined = 1;
  const evidence = new PoolEvidence(async () => [{ id: model, name: "Fixture" }], async accountId => {
    reads.push(accountId);
    return { accountId, provider: "claude", status: "ok", observedAt: new Date(now).toISOString(), ...(plan === undefined ? {} : { planCapacityUnits: plan }),
      windows: [{ bucket: "five_hour", windowMinutes: 300, usedPercent: 30, remainingPercent: 70, resetsAt: new Date(now + HOUR).toISOString() }] };
  });
  const reset = () => Math.floor((now + HOUR) / 1000);
  const headers = () => ({ "anthropic-ratelimit-unified-5h-utilization": "0.3", "anthropic-ratelimit-unified-5h-reset": String(reset()),
    "anthropic-ratelimit-unified-7d-utilization": "0.5", "anthropic-ratelimit-unified-7d-reset": String(reset() + 86_400) });
  const inference = (id: string) => { evidence.setCatalog(id, [{ id: model, name: "Fixture" }]); evidence.observe(id, "claude", headers(), now); };
  const signal = new AbortController().signal;

  // After a restart only response headers have been seen.
  const f = fixture();
  inference("a"); inference("b");
  assert.equal(evidence.needsRefresh("claude", model, "a"), false, "unsized admission is unchanged");
  assert.equal(evidence.needsRefresh("claude", model, "a", now, undefined, "large"), true);
  assert.equal(evidence.needsRefresh("codex", model, "a", now, undefined, "large"), false, "only Claude's capacity is calibrated");
  await f.registry.preparePoolWithRefresh(f.integration, f.allocation(), evidence, signal);
  assert.equal(reads.length, 0, "an unsized prepare does not probe");
  const pin = await f.registry.preparePoolWithRefresh(f.integration, { ...f.allocation(), sessionSize: "large" }, evidence, signal) as any;
  assert.deepEqual(reads.sort(), ["a", "b"], "a sized prepare probes each member once");
  assert.deepEqual([pin.selectionEvidence.shortPlanCapacityUnits, pin.selectionEvidence.sessionSizeFit], [1, "fits"]);
  now += 1500; inference("a");
  assert.equal(evidence.get("a").quota?.source, "inference");
  assert.equal(evidence.needsRefresh("claude", model, "a", now, undefined, "large"), false, "later headers keep the probed plan");

  plan = undefined; reads.length = 0;
  const c = new PoolEvidence(async () => [{ id: model, name: "Fixture" }], async accountId => { reads.push(accountId); return { accountId, provider: "claude", status: "ok", observedAt: new Date(now).toISOString(), windows: [] }; });
  c.setCatalog("x", [{ id: model, name: "Fixture" }]); c.observe("x", "claude", headers(), now);
  await c.refreshAdmission(["x"], "claude", model, signal, () => true, undefined, "large");
  assert.deepEqual(reads, ["x"]);
  now += 1500; c.observe("x", "claude", headers(), now);
  assert.equal(c.needsRefresh("claude", model, "x", now, undefined, "large"), false, "a probe that cannot name the plan is not repeated at once");
  now += 5 * 60_000; c.setCatalog("x", [{ id: model, name: "Fixture" }]); c.observe("x", "claude", headers(), now);
  assert.equal(c.needsRefresh("claude", model, "x", now), false);
  assert.equal(c.needsRefresh("claude", model, "x", now, undefined, "large"), true, "it is retried after five minutes");
});

const gate = () => { let open!: () => void; const opened = new Promise<void>(resolve => { open = resolve; }); return { opened, open }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
const okRead = (accountId: string, at: number, used = 20) => ({ accountId, provider: "antigravity" as const, status: "ok" as const, observedAt: new Date(at).toISOString(),
  windows: [{ bucket: "gemini-5h", windowMinutes: 300, usedPercent: used, remainingPercent: 100 - used, resetsAt: new Date(at + HOUR).toISOString() }] });

test("a quota-only refresh skips the catalog, keeps its models and errors, and honors invalidation", async t => {
  let now = Date.now(); t.mock.method(Date, "now", () => now);
  let catalogs = 0, reads = 0, used = 20, fail = false;
  let hold: ReturnType<typeof gate> | undefined;
  const evidence = new PoolEvidence(async () => { catalogs++; return [{ id: "fixture", name: "Fixture" }]; }, async accountId => {
    reads++;
    if (hold) await hold.opened;
    if (fail) return { accountId, provider: "antigravity", status: "unavailable", observedAt: new Date(now).toISOString(), windows: [], error: "safe failure", retryAfterSeconds: 30 };
    return okRead(accountId, now, used);
  });
  const observed: string[] = [];
  evidence.onQuota = (id, _o, { source }) => observed.push(`${id}:${source}`);
  const full = await evidence.refresh("a");
  assert.equal(catalogs, 1);
  now += 2000; used = 100; reads = 0;
  const [quota, joined] = await Promise.all([evidence.refreshQuota("a"), evidence.refreshQuota("a")]);
  assert.equal(reads, 1, "concurrent quota reads coalesce");
  assert.deepEqual(joined, quota);
  assert.equal(catalogs, 1, "no catalog read");
  assert.deepEqual(quota.models, full.models);
  assert.equal(quota.catalogAt, full.catalogAt);
  assert.equal(quota.attemptedAt, new Date(now).toISOString());
  assert.equal(quota.quota?.windows[0]?.usedPercent, 100);
  assert.equal(quota.quota?.source, "probe");
  assert.deepEqual(observed, ["a:probe", "a:probe"]);

  now += 2000; fail = true;
  const failed = await evidence.refreshQuota("a");
  assert.match(failed.error ?? "", /^Quota refresh unavailable: safe failure/);
  assert.equal(failed.quota?.windows[0]?.usedPercent, 100, "a failed read keeps the last windows");
  now += 30_000; fail = false;
  assert.equal((await evidence.refreshQuota("a")).error, null, "a successful read clears its own failure");
  now += 500; reads = 0;
  await evidence.refreshQuota("a");
  assert.equal(reads, 0, "a second read within a second is answered from the last");
  await evidence.refreshQuota("a", { afterRejection: true });
  assert.equal(reads, 1, "unless a rejection contradicts it");

  // A catalog error is not the quota read's to clear.
  const broken = new PoolEvidence(async () => { throw new Error("catalog down"); }, async accountId => okRead(accountId, now));
  assert.equal((await broken.refresh("b")).error, "Account catalog unavailable");
  now += 2000;
  assert.equal((await broken.refreshQuota("b")).error, "Account catalog unavailable");

  // A read begun before an invalidation is discarded.
  hold = gate();
  const slow = evidence.refreshQuota("slow");
  await tick();
  evidence.invalidate("slow"); hold.open();
  assert.equal((await slow).quota, null);
  assert.equal(evidence.get("slow").quota, null);
});

test("a quota-only read on a cold account does not stop admission's refresh from reading the catalog", async t => {
  const now = Date.now(); t.mock.method(Date, "now", () => now);
  let catalogs = 0;
  const evidence = new PoolEvidence(async () => { catalogs++; return [{ id: "fixture", name: "Fixture" }]; }, async accountId => okRead(accountId, now));
  await evidence.refreshQuota("a");
  assert.equal(evidence.get("a").catalogAt, null);
  const refreshed = await evidence.refresh("a");
  assert.equal(catalogs, 1, "the quota read's one-second floor is not the full refresh's backoff");
  assert.equal(refreshed.catalogAt, new Date(now).toISOString());
  assert.equal(eligibility("antigravity", true, "fixture", refreshed, false, now), "eligible");
});

test("a full refresh joins a quota-only read under way, sharing its read and its slot", async () => {
  const hold = gate();
  const reads: string[] = []; let catalogs = 0;
  const evidence = new PoolEvidence(async () => { catalogs++; return [{ id: "fixture", name: "Fixture" }]; }, async accountId => {
    reads.push(accountId); await hold.opened; return okRead(accountId, Date.now());
  });
  const observed: string[] = [];
  evidence.onQuota = id => observed.push(id);
  const others = ["b", "c", "d"].map(id => evidence.refreshQuota(id));
  const quota = evidence.refreshQuota("a");
  await tick();
  assert.equal(evidence.active(), 4);
  const full = evidence.refresh("a");
  assert.equal(evidence.active(), 4, "the same account holds one slot");
  await assert.rejects(evidence.refresh("e"), /busy/, "a fifth account still waits");
  hold.open();
  const [result] = await Promise.all([full, quota, ...others]);
  assert.deepEqual(reads.filter(id => id === "a"), ["a"], "one quota read for both");
  assert.equal(catalogs, 1);
  assert.ok(result.catalogAt);
  assert.equal(result.quota?.windows[0]?.usedPercent, 20);
  assert.deepEqual(observed.filter(id => id === "a"), ["a"], "the shared read is reported once");
  assert.equal(evidence.active(), 0);
});

test("quota-only reads wait for a free slot instead of failing, and ask again before reading", async () => {
  const hold = gate();
  const reads: string[] = [];
  const evidence = new PoolEvidence(async () => { await hold.opened; return []; }, async accountId => { reads.push(accountId); await hold.opened; return okRead(accountId, Date.now()); });
  const admission = ["p", "q", "r", "s"].map(id => evidence.refresh(id));
  let settled = false, allowedAsked = 0;
  const waiting = evidence.refreshQuota("t").then(() => { settled = true; });
  const refused = evidence.refreshQuota("u", { allowed: () => { allowedAsked++; return false; } });
  await tick();
  assert.equal(settled, false);
  assert.deepEqual(reads, ["p", "q", "r", "s"]);
  assert.equal(allowedAsked, 0, "nothing is asked while no slot is free");
  hold.open();
  await Promise.all([...admission, waiting, refused]);
  assert.deepEqual(reads.sort(), ["p", "q", "r", "s", "t"], "the waiting read ran; the refused one never did");
  assert.equal(allowedAsked, 1);
});

test("after a rejection, a read that began earlier is awaited and a fresh one follows", async () => {
  let hold: ReturnType<typeof gate> | undefined = gate();
  let reads = 0;
  const evidence = new PoolEvidence(async () => [], async accountId => { reads++; if (hold) await hold.opened; return okRead(accountId, Date.now()); });
  const before = evidence.refreshQuota("a");
  await tick();
  let onRead = 0;
  const after = evidence.refreshQuota("a", { afterRejection: true, onRead: () => onRead++ });
  const plain = evidence.refreshQuota("a");
  await tick();
  assert.equal(reads, 1);
  const first = hold; hold = undefined; first.open();
  await Promise.all([before, after, plain]);
  assert.equal(reads, 2, "the earlier read cannot answer for the rejection");
  assert.equal(onRead, 1);
});

test("an ended login never shortens a longer cooldown already set", async t => {
  const now = Date.now(); t.mock.method(Date, "now", () => now);
  const evidence = new PoolEvidence(async () => [{ id: "fixture", name: "Fixture" }], async accountId => ({ accountId, provider: "claude", status: "unavailable", observedAt: new Date(now).toISOString(), windows: [], loginRequired: true }));
  const refreshes = [(id: string) => evidence.refresh(id), (id: string) => evidence.refreshQuota(id)];
  for (const refresh of refreshes) {
    const id = `a${refreshes.indexOf(refresh)}`;
    evidence.reject(id, 429, "3600");
    const long = evidence.get(id).cooldownUntil;
    const result = await refresh(id);
    assert.equal(result.blocked, "auth-unavailable");
    assert.equal(result.cooldownUntil, long, "the hour-long Retry-After stands");
    const fresh = `${id}-fresh`;
    assert.equal((await refresh(fresh)).cooldownUntil, new Date(now + 60_000).toISOString(), "otherwise a minute");
  }
});

test("a catalog or login error does not hide a failed quota read's backoff from a post-rejection read", async t => {
  let now = Date.now(); t.mock.method(Date, "now", () => now);
  let reads = 0, login = false;
  const evidence = new PoolEvidence(async () => { throw new Error("catalog down"); }, async accountId => {
    reads++;
    return login ? { accountId, provider: "codex", status: "unavailable", observedAt: new Date(now).toISOString(), windows: [], loginRequired: true }
      : { accountId, provider: "codex", status: "unavailable", observedAt: new Date(now).toISOString(), windows: [], error: "rate limited", retryAfterSeconds: 300 };
  });
  assert.equal((await evidence.refresh("a")).error, "Account catalog unavailable");
  assert.equal(reads, 1);
  now += 60_000;
  await evidence.refreshQuota("a", { afterRejection: true });
  assert.equal(reads, 1, "the quota read's Retry-After holds");
  now += 240_000;
  await evidence.refreshQuota("a", { afterRejection: true });
  assert.equal(reads, 2);
  login = true; now += 300_000;
  assert.equal((await evidence.refreshQuota("a")).error, "Login expired or was cleared; sign in again");
  assert.equal(reads, 3);
  now += 4000;
  await evidence.refreshQuota("a", { afterRejection: true });
  assert.equal(reads, 3, "a failed read after an ended login backs off too");
  now += 1000;
  await evidence.refreshQuota("a", { afterRejection: true });
  assert.equal(reads, 4);
});

test("a read begun before an invalidation is never joined: a full refresh and a quota-only read each read afresh", async () => {
  const held = gate();
  const used: number[] = [];
  const evidence = new PoolEvidence(async () => [{ id: "fixture", name: "Fixture" }], async accountId => {
    used.push(used.length ? 50 : 10);
    if (used.length === 1) await held.opened;
    return okRead(accountId, Date.now(), used.at(-1));
  });
  const stale = evidence.refreshQuota("a");
  await tick();
  evidence.invalidate("a");
  const pending = evidence.refresh("a");
  await tick();
  assert.equal(used.length, 1, "the refresh waits for the invalidated read still upstream");
  held.open();
  const full = await pending;
  assert.equal(used.length, 2, "then reads quota itself");
  assert.equal(full.quota?.windows[0]?.usedPercent, 50);
  await stale;
  assert.equal(evidence.get("a").quota?.windows[0]?.usedPercent, 50, "the stale read's result is discarded");

  const again = gate();
  const reads: string[] = [];
  const other = new PoolEvidence(async () => [], async accountId => { reads.push(accountId); if (reads.length === 1) await again.opened; return okRead(accountId, Date.now(), 30); });
  const first = other.refreshQuota("b");
  await tick();
  other.invalidate("b");
  const second = other.refreshQuota("b");
  await tick();
  assert.equal(reads.length, 1, "it waits for the stale read to end");
  again.open();
  assert.equal((await second).quota?.windows[0]?.usedPercent, 30);
  await first;
  assert.equal(reads.length, 2, "then reads afresh");
});

test("pool admission takes a freed read slot before a waiting quota-only read", async () => {
  const holds = new Map<string, ReturnType<typeof gate>>();
  const reads: string[] = [];
  const evidence = new PoolEvidence(async () => [{ id: "fixture", name: "Fixture" }], async accountId => {
    reads.push(accountId);
    const hold = gate(); holds.set(accountId, hold);
    if (accountId !== "t") await hold.opened;
    return { accountId, provider: "codex" as const, status: "ok" as const, observedAt: new Date(Date.now()).toISOString(), windows: [{ bucket: "codex:primary", windowMinutes: 300, usedPercent: 10, remainingPercent: 90, resetsAt: new Date(Date.now() + HOUR).toISOString() }] };
  });
  const display = ["p", "q", "r", "s"].map(id => evidence.refreshQuota(id));
  await tick();
  const waiting = evidence.refreshQuota("t");
  const admission = evidence.refreshAdmission(["x"], "codex", "fixture", new AbortController().signal, () => true);
  await tick();
  assert.deepEqual(reads, ["p", "q", "r", "s"]);
  holds.get("p")!.open();
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(reads, ["p", "q", "r", "s", "x"], "admission took the freed slot; the display read still waits");
  for (const id of ["q", "r", "s", "x"]) holds.get(id)!.open();
  await Promise.all([admission, ...display, waiting]);
  assert.deepEqual(reads.at(-1), "t");
});

test("a full refresh keeps a failed quota read's Retry-After, reading only the catalog", async t => {
  let now = Date.now(); t.mock.method(Date, "now", () => now);
  let catalogs = 0, reads = 0, fail = false;
  const evidence = new PoolEvidence(async () => { catalogs++; return [{ id: "fixture", name: "Fixture" }]; }, async accountId => {
    reads++;
    return fail ? { accountId, provider: "codex", status: "unavailable", observedAt: new Date(now).toISOString(), windows: [], error: "rate limited", retryAfterSeconds: 300 }
      : { accountId, provider: "codex", status: "ok", observedAt: new Date(now).toISOString(), windows: [{ bucket: "codex:primary", windowMinutes: 300, usedPercent: 10, remainingPercent: 90, resetsAt: new Date(now + HOUR).toISOString() }] };
  });
  const original = await evidence.refresh("a");
  now += 2000; fail = true;
  assert.equal((await evidence.refreshQuota("a")).error, "Quota refresh unavailable: rate limited");
  assert.equal(reads, 2);
  now += 60_000; fail = false;
  const refreshed = await evidence.refresh("a");
  assert.equal(reads, 2, "no quota read during its backoff");
  assert.equal(catalogs, 2, "the catalog is still read");
  assert.equal(refreshed.catalogAt, new Date(now).toISOString());
  assert.deepEqual(refreshed.quota, original.quota, "the last quota is kept");
  assert.equal(refreshed.error, "Quota refresh unavailable: rate limited", "and so is the failed read's error");
  now += 240_000;
  assert.equal((await evidence.refresh("a")).error, null);
  assert.equal(reads, 3, "the backoff over, quota is read again");
});

test("a quota reread after a credential renewal in a joined refresh is sampled and reported", async () => {
  let version = "v1";
  const catalogGate = gate();
  const used = [10, 70];
  const evidence = new PoolEvidence(async () => { await catalogGate.opened; version = "v2"; return [{ id: "fixture", name: "Fixture" }]; },
    async accountId => okRead(accountId, Date.now(), used.shift()), () => version);
  const reported: number[] = [];
  evidence.onQuota = (_id, _o, { windows }) => reported.push(windows[0]!.usedPercent!);
  const quota = evidence.refreshQuota("a");
  const full = evidence.refresh("a");
  await quota;
  catalogGate.open();
  const result = await full;
  assert.equal(result.quota?.windows[0]?.usedPercent, 70);
  assert.deepEqual(reported, [10, 70], "the shared read once, by the quota-only read; the reread by the refresh");
});

test("an invalidation never lets a second upstream read for one account exceed the four slots", async () => {
  const holds: ReturnType<typeof gate>[] = [];
  let running = 0, peak = 0, reads = 0;
  const evidence = new PoolEvidence(async () => [{ id: "fixture", name: "Fixture" }], async accountId => {
    reads++; peak = Math.max(peak, ++running);
    const hold = gate(); holds.push(hold); await hold.opened;
    running--;
    return okRead(accountId, Date.now());
  });
  const display = ["a", "b", "c", "d"].map(id => evidence.refreshQuota(id));
  await tick();
  evidence.invalidate("a");
  const full = evidence.refresh("a");
  await tick();
  assert.equal(reads, 4, "the refresh waits for the invalidated read still upstream");
  holds[0]!.open();
  await tick(); await tick();
  assert.equal(reads, 5, "then reads afresh");
  for (const hold of holds) hold.open();
  await Promise.all([full, ...display]);
  assert.equal(peak, 4);
});

test("admission that gives up while waiting out an invalidated read starts no new read", async () => {
  const hold = gate();
  let reads = 0, catalogs = 0;
  const evidence = new PoolEvidence(async () => { catalogs++; return [{ id: "fixture", name: "Fixture" }]; }, async accountId => {
    reads++; if (reads === 1) await hold.opened; return okRead(accountId, Date.now());
  });
  const stale = evidence.refreshQuota("a");
  await tick();
  evidence.invalidate("a");
  const controller = new AbortController();
  const admission = evidence.refreshAdmission(["a"], "antigravity", "fixture", controller.signal, () => true);
  await tick();
  controller.abort(new Error("admission deadline"));
  await assert.rejects(admission, /admission deadline/);
  let allowed = true;
  const refused = evidence.refresh("a", { allowed: () => allowed });
  allowed = false;
  hold.open();
  await stale; await refused; await tick();
  assert.equal(reads, 1, "neither the aborted admission nor the disallowed refresh read again");
  assert.equal(catalogs, 0);
});

test("a catalog-only refresh during quota backoff neither answers a rejection nor moves the quota attempt time", async t => {
  let now = Date.now(); t.mock.method(Date, "now", () => now);
  const catalogGate = gate();
  let reads = 0, catalogs = 0;
  const evidence = new PoolEvidence(async () => { catalogs++; if (catalogs === 1) await catalogGate.opened; return [{ id: "fixture", name: "Fixture" }]; }, async accountId => {
    reads++;
    return { accountId, provider: "antigravity", status: "unavailable", observedAt: new Date(now).toISOString(), windows: [], error: "rate limited", retryAfterSeconds: 300 };
  });
  const failed = await evidence.refreshQuota("a");
  assert.equal(reads, 1);
  now += 60_000;
  const full = evidence.refresh("a");
  let onRead = 0;
  const rejection = evidence.refreshQuota("a", { afterRejection: true, onRead: () => onRead++ });
  catalogGate.open();
  const [refreshed] = await Promise.all([full, rejection]);
  assert.equal(reads, 1, "quota stayed in its backoff");
  assert.equal(onRead, 0, "the catalog-only refresh is not a fresh quota read");
  assert.equal(refreshed.attemptedAt, failed.attemptedAt, "quota was not attempted again");
  assert.equal(refreshed.catalogAt, new Date(now).toISOString());
  assert.equal(evidence.get("a").attemptedAt, failed.attemptedAt);
});

test("admission waiting out an invalidated read keeps its priority over waiting quota-only reads", async () => {
  const holds = new Map<string, ReturnType<typeof gate>>();
  const reads: string[] = [];
  let catalogs = 0;
  const evidence = new PoolEvidence(async () => { catalogs++; return [{ id: "fixture", name: "Fixture" }]; }, async accountId => {
    reads.push(accountId);
    const hold = gate(); holds.set(`${accountId}${reads.filter(id => id === accountId).length}`, hold);
    if (accountId !== "t") await hold.opened;
    return okRead(accountId, Date.now());
  });
  const display = ["a", "p", "q", "r"].map(id => evidence.refreshQuota(id));
  await tick();
  evidence.invalidate("a");
  const waiting = evidence.refreshQuota("t");
  const admission = evidence.refreshAdmission(["a"], "antigravity", "fixture", new AbortController().signal, () => true);
  await tick();
  assert.deepEqual(reads, ["a", "p", "q", "r"]);
  holds.get("a1")!.open();
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(reads, ["a", "p", "q", "r", "a"], "admission took the slot the invalidated read freed; the display read still waits");
  assert.equal(catalogs, 1, "not refused as busy");
  holds.get("a2")!.open();
  await admission;
  assert.ok(evidence.get("a").catalogAt, "the account's catalog is known");
  for (const id of ["p1", "q1", "r1"]) holds.get(id)!.open();
  await Promise.all([...display, waiting]);
  assert.equal(reads.at(-1), "t");
});

test("an admission waiter reserves one slot: spare slots still serve quota-only reads at once", async () => {
  const holds = new Map<string, ReturnType<typeof gate>>();
  const reads: string[] = [];
  const evidence = new PoolEvidence(async () => [{ id: "fixture", name: "Fixture" }], async accountId => {
    reads.push(accountId);
    const hold = gate(); holds.set(`${accountId}${reads.filter(id => id === accountId).length}`, hold);
    await hold.opened;
    return okRead(accountId, Date.now());
  });
  const stale = evidence.refreshQuota("a");
  await tick();
  evidence.invalidate("a");
  const admission = evidence.refreshAdmission(["a"], "antigravity", "fixture", new AbortController().signal, () => true);
  await tick();
  // One invalidated read and one admission waiter: two slots spare.
  const spare = ["u", "v"].map(id => evidence.refreshQuota(id));
  await tick();
  assert.deepEqual(reads, ["a", "u", "v"], "unrelated quota-only reads run at once");
  // Three reads and the waiter fill the four: the next yields though one slot looks free.
  const yielding = evidence.refreshQuota("w");
  await tick();
  assert.deepEqual(reads, ["a", "u", "v"], "the reserved slot is left to admission");
  // The invalidated read ending leaves two slots: admission takes its own and the waiting read the spare.
  holds.get("a1")!.open();
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(reads.slice(3).sort(), ["a", "w"]);
  assert.equal(evidence.active(), 4);
  for (const key of ["a2", "u1", "v1", "w1"]) holds.get(key)!.open();
  await Promise.all([stale, admission, ...spare, yielding]);
});

/** Accounts a and b on a movable clock; each read is recorded, and `state` is what the next read reports. */
function agingFixture(t: TestContext, provider: "claude" | "codex" = "claude") {
  const f = fixture(provider), model = provider === "codex" ? "model" : "claude-fable-5-2", reads: string[] = [], start = Date.now();
  const state = { now: start, models: [{ id: model, name: "Fixture" }], used: 20, resetsAt: start + 3600_000, fableResetsAt: start + 86_400_000 };
  t.mock.method(Date, "now", () => state.now);
  const evidence = new PoolEvidence(async id => { reads.push(`catalog:${id}`); return state.models; }, async accountId => {
    reads.push(`quota:${accountId}`);
    const observedAt = iso(state.now), usage = { usedPercent: state.used, remainingPercent: 100 - state.used, resetsAt: iso(state.resetsAt) };
    return { accountId, provider, status: "ok", observedAt, windows: provider === "codex"
      ? [{ bucket: "codex:primary", windowMinutes: 300, ...usage }]
      : [{ bucket: "five_hour", windowMinutes: 300, ...usage }, { bucket: "seven_day_fable", windowMinutes: 10080, usedPercent: 10, remainingPercent: 90, resetsAt: iso(state.fableResetsAt) }],
      ...(provider === "codex" ? { ordinaryUsageAllowed: state.used < 100, ordinaryUsageObservedAt: observedAt } : {}) };
  });
  const allocation = () => ({ ...f.allocation(), provider, model });
  const prepare = (body: Record<string, unknown> = allocation()) => f.registry.preparePoolWithRefresh(f.integration, body, evidence, new AbortController().signal) as Promise<any>;
  const commit = (id: string) => f.registry.transition(f.integration, id, "commit", evidence) as any;
  const refresh = async () => { await Promise.all([evidence.refresh("a"), evidence.refresh("b")]); reads.length = 0; };
  return { ...f, model, reads, state, evidence, allocation, prepare, commit, refresh };
}
const bothReads = ["catalog:a", "catalog:b", "quota:a", "quota:b"];

test("admission rereads a catalog about to expire instead of preparing on it", async t => {
  for (const age of [58_000, 59_700]) await t.test(`${age} ms old`, async t => {
    const f = agingFixture(t); await f.refresh();
    f.state.now += CATALOG_FRESH_MS - ADMISSION_LEAD_MS - 1;
    await f.prepare();
    assert.deepEqual(f.reads, [], "a catalog with the lead time left is reused");
    f.state.now += age - (CATALOG_FRESH_MS - ADMISSION_LEAD_MS - 1);
    assert.equal(eligibility("claude", true, f.model, f.evidence.get("a"), true), "eligible", "still within its 60 seconds");
    const pin = await f.prepare();
    assert.deepEqual(f.reads.toSorted(), bothReads);
    assert.equal(pin.selectionEvidence.catalogAt, iso(f.state.now));
    f.state.now += 2_000;
    assert.equal(f.commit(pin.id).state, "committed");
  });
  await t.test("Manual reads only the picked account's catalog", async t => {
    const f = agingFixture(t); await f.refresh();
    f.state.now += 59_700;
    const pin = await f.prepare({ ...f.allocation(), policy: "manual", accountId: "b" });
    assert.deepEqual(f.reads, ["catalog:b"]);
    f.state.now += 2_000;
    assert.equal(f.commit(pin.id).state, "committed");
  });
});

test("admission rereads quota, Fable usage and Codex permission about to expire", async t => {
  for (const age of [118_000, 119_700]) for (const aged of ["quota", "fable", "permission"] as const) await t.test(`${aged} ${age} ms old`, async t => {
    const provider = aged === "permission" ? "codex" : "claude", f = agingFixture(t, provider); await f.refresh();
    f.state.now += age;
    for (const id of ["a", "b"]) {
      f.evidence.setCatalog(id, f.state.models);
      // Traffic refreshes the shared windows only, leaving the read under test as the one that ages.
      if (aged === "fable") f.evidence.observe(id, "claude", { "anthropic-ratelimit-unified-5h-utilization": "0.2", "anthropic-ratelimit-unified-5h-reset": String(Math.floor(f.state.resetsAt / 1000)) });
      if (aged === "permission") f.evidence.observe(id, "codex", { "x-codex-primary-used-percent": "20", "x-codex-primary-reset-at": String(Math.floor(f.state.resetsAt / 1000)) });
      assert.equal(f.evidence.get(id).quota!.source, aged === "quota" ? "probe" : "inference");
      assert.equal(eligibility(provider, true, f.model, f.evidence.get(id), true), "eligible");
    }
    const pin = await f.prepare();
    assert.deepEqual(f.reads.toSorted(), bothReads);
    f.state.now += 2_000;
    assert.equal(f.commit(pin.id).state, "committed");
  });
});

test("a reset close ahead is reread at most once per lead time, and passing it does not undo the prepare", async t => {
  const f = agingFixture(t); f.state.resetsAt = f.state.now + 60_000; await f.refresh();
  f.state.now += 44_000;
  await f.prepare();
  assert.deepEqual(f.reads, [], "16 seconds ahead");
  f.state.now += 6_000;
  await f.prepare();
  assert.deepEqual(f.reads.splice(0).toSorted(), bothReads, "10 seconds ahead");
  f.state.now += 9_000;
  const pin = await f.prepare(), late = await f.prepare();
  assert.deepEqual(f.reads, [], "a reread cannot move the reset, so the last one stands");
  f.state.now += 2_000;
  assert.equal(eligibility("claude", true, f.model, f.evidence.get("a"), true), "reset-unverified");
  assert.equal(f.commit(pin.id).state, "committed");
  f.state.now += COMMIT_GRACE_MS;
  assert.throws(() => f.commit(late.id), /evidence changed/, "the allowance is bounded");
});

test("response headers that carry a resetting window forward unread do not stand in for its reread", async t => {
  const f = agingFixture(t); f.state.fableResetsAt = f.state.now + 60_000; await f.refresh();
  // Claude's headers report the shared windows only, so the Fable window keeps its probed values.
  const respond = () => { for (const id of ["a", "b"]) f.evidence.observe(id, "claude", { "anthropic-ratelimit-unified-5h-utilization": "0.2", "anthropic-ratelimit-unified-5h-reset": String(Math.floor(f.state.resetsAt / 1000)) }); };
  // Keep the catalog out of it: only the reset can call for a reread.
  const renewCatalog = () => { for (const id of ["a", "b"]) f.evidence.setCatalog(id, f.state.models); };
  f.state.now += 50_000; respond(); renewCatalog();
  assert.equal(f.evidence.get("a").quota!.observedAt, iso(f.state.now));
  await f.prepare();
  assert.deepEqual(f.reads.splice(0).toSorted(), bothReads, "the header moved the quota time, not the last probe's");
  f.state.now += 5_000; respond();
  await f.prepare();
  assert.deepEqual(f.reads, [], "the probe five seconds ago still limits rereads");
});

test("a slow refresh neither overwrites a newer catalog nor restamps its own", async t => {
  const f = agingFixture(t), other = [{ id: "other", name: "Other" }], loginRequired = Object.assign(new Error("signed out"), { details: { code: "login_required" } });
  let hold: Promise<void> | undefined, release = () => {}, catalogError: Error | undefined, used = 20;
  const evidence = new PoolEvidence(async () => { if (catalogError) throw catalogError; return f.state.models; }, async accountId => {
    await hold;
    return { accountId, provider: "claude", status: "ok", observedAt: iso(f.state.now), windows: [{ bucket: "five_hour", windowMinutes: 300, usedPercent: used, remainingPercent: 100 - used, resetsAt: iso(f.state.resetsAt) }] };
  });
  // A binding prepared on the model, then a refresh whose catalog is read at once and whose quota is held open.
  const refreshing = async () => {
    release(); // A case that failed midway must not leave the next one waiting for its read.
    hold = undefined; catalogError = undefined; used = 20; evidence.invalidate("a"); evidence.invalidate("b");
    await Promise.all([evidence.refresh("a"), evidence.refresh("b")]);
    const pin = f.registry.preparePool(f.integration, { ...f.allocation(), model: "claude-fable-5-2", policy: "manual", accountId: "a" }, evidence) as any;
    f.state.now += 2_000; hold = new Promise(resolve => { release = resolve; });
    return pin.id as string;
  };
  const settle = async (refresh: Promise<Observation>) => { f.state.now += 5_000; release(); return refresh; };
  const commit = (id: string) => f.registry.transition(f.integration, id, "commit", evidence) as any;
  const begin = async () => { const id = await refreshing(), refresh = evidence.refresh("a"); await new Promise(r => setImmediate(r)); f.state.now += 1_000; return { id, refresh, readAt: iso(f.state.now - 1_000) }; };

  await t.test("the refresh's own catalog keeps the time it was read", async () => {
    const { id, refresh, readAt } = await begin();
    assert.equal((await settle(refresh)).catalogAt, readAt);
    assert.equal(commit(id).state, "committed");
  });
  for (const after of ["exhausted", "available"] as const) await t.test(`its catalog admits nothing until quota finishes, then ${after}`, async () => {
    const id = await refreshing(), old = evidence.get("a").catalogAt;
    f.state.now += CATALOG_FRESH_MS + COMMIT_GRACE_MS;
    assert.throws(() => commit(id), /evidence changed/, "too old before the refresh");
    const refresh = evidence.refresh("a"); await new Promise(r => setImmediate(r));
    assert.equal(evidence.get("a").catalogAt, old, "read, but not published");
    assert.throws(() => commit(id), /evidence changed/, "a new catalog beside the old quota");
    if (after === "exhausted") used = 100;
    await settle(refresh);
    if (after === "exhausted") assert.throws(() => commit(id), /evidence changed/);
    else assert.equal(commit(id).state, "committed");
  });
  await t.test("a newer read removed the model", async () => {
    const { id, refresh } = await begin(), at = iso(f.state.now);
    evidence.setCatalog("a", other);
    assert.throws(() => commit(id), /evidence changed/, "a client's read counts before quota finishes");
    const result = await settle(refresh);
    assert.deepEqual([result.models, result.catalogAt, result.error], [other, at, null]);
    assert.throws(() => commit(id), /evidence changed/);
  });
  await t.test("a newer read found the login ended", async () => {
    const { id, refresh } = await begin();
    evidence.catalogLoginEnded("a");
    const result = await settle(refresh);
    assert.equal(result.catalogAt, null); assert.match(result.error!, /Login expired/);
    assert.throws(() => commit(id), /evidence changed/);
  });
  await t.test("a newer read worked after the refresh's own failed", async () => {
    const id = await refreshing(); catalogError = loginRequired;
    const refresh = evidence.refresh("a"); await new Promise(r => setImmediate(r));
    assert.throws(() => commit(id), /evidence changed/, "the failure counts before quota finishes");
    f.state.now += 1_000; const at = iso(f.state.now);
    evidence.setCatalog("a", f.state.models);
    const result = await settle(refresh);
    assert.deepEqual([result.catalogAt, result.error], [at, null]);
    assert.equal(commit(id).state, "committed");
  });
});

test("commit forgives a few seconds of age but no change in the evidence", async t => {
  const prepared = async (t: TestContext, provider: "claude" | "codex" = "claude") => {
    const f = agingFixture(t, provider); await f.refresh();
    // Prepared on evidence with just the lead time left, then committed a second past its lifetime.
    f.state.now += CATALOG_FRESH_MS - ADMISSION_LEAD_MS - 1;
    const pin = await f.prepare();
    assert.deepEqual(f.reads, []);
    f.state.now += ADMISSION_LEAD_MS + 1_000;
    assert.equal(eligibility(provider, true, f.model, f.evidence.get(pin.accountId), true), "catalog-stale");
    return { ...f, pin, id: pin.accountId as string };
  };
  await t.test("unchanged", async t => { const f = await prepared(t); assert.equal(f.commit(f.pin.id).state, "committed"); });
  await t.test("unchanged quota past its two minutes", async t => {
    const f = agingFixture(t); await f.refresh();
    f.state.now += QUOTA_FRESH_MS - ADMISSION_LEAD_MS - 1;
    for (const id of ["a", "b"]) f.evidence.setCatalog(id, f.state.models);
    const pin = await f.prepare();
    assert.deepEqual(f.reads, []);
    f.state.now += ADMISSION_LEAD_MS + 1_000;
    assert.equal(eligibility("claude", true, f.model, f.evidence.get(pin.accountId), true), "quota-stale");
    assert.equal(f.commit(pin.id).state, "committed");
  });
  await t.test("too old", async t => { const f = await prepared(t); f.state.now += COMMIT_GRACE_MS; assert.throws(() => f.commit(f.pin.id), /evidence changed/); });
  await t.test("cooldown", async t => { const f = await prepared(t); f.evidence.reject(f.id, 429, "60"); assert.throws(() => f.commit(f.pin.id), /evidence changed/); });
  await t.test("authentication", async t => { const f = await prepared(t); f.evidence.reject(f.id, 401); assert.throws(() => f.commit(f.pin.id), /evidence changed/); });
  await t.test("model removed", async t => { const f = await prepared(t); f.evidence.setCatalog(f.id, [{ id: "other", name: "Other" }]); assert.throws(() => f.commit(f.pin.id), /evidence changed/); });
  await t.test("exhausted", async t => { const f = await prepared(t); f.state.used = 100; await f.evidence.refreshQuota(f.id); assert.throws(() => f.commit(f.pin.id), /evidence changed/); });
  await t.test("disabled", async t => { const f = await prepared(t); f.store.saveAccounts(f.store.loadAccounts().map(a => a.id === f.id ? { ...a, enabled: false } : a)); assert.throws(() => f.commit(f.pin.id), /account unavailable/); });
  // Reported as quota-stale at any age, so forgiving the reason rather than the age would let it through.
  await t.test("Codex permission contradicted", async t => {
    const f = await prepared(t, "codex");
    f.evidence.observe(f.id, "codex", { "x-codex-primary-used-percent": "100", "x-codex-primary-reset-at": String(Math.floor(f.state.resetsAt / 1000)) });
    assert.throws(() => f.commit(f.pin.id), /evidence changed/);
  });
});

test("a read clears an elapsed rejection unless another arrived while it ran, even one with the same deadline", async t => {
  for (const read of ["refresh", "refreshQuota"] as const) for (const meanwhile of ["nothing", "catalog", "rejection"] as const) await t.test(`${read}, ${meanwhile}`, async t => {
    let now = Date.now(), release!: () => void;
    t.mock.method(Date, "now", () => now);
    const gate = new Promise<void>(resolve => { release = resolve; }), models = [{ id: "model", name: "Model" }];
    const evidence = new PoolEvidence(async () => models, async accountId => {
      await gate;
      return { accountId, provider: "claude", status: "ok", observedAt: iso(now), windows: [{ bucket: "five_hour", windowMinutes: 300, usedPercent: 20, remainingPercent: 80, resetsAt: iso(now + HOUR) }] };
    });
    evidence.setCatalog("a", models);
    evidence.reject("a", 429, "2");
    const deadline = evidence.get("a").cooldownUntil;
    now += 500;
    const pending = evidence[read]("a");
    now += 500;
    if (meanwhile === "catalog") evidence.setCatalog("a", models);
    if (meanwhile === "rejection") evidence.reject("a", 429, "1");
    assert.equal(evidence.get("a").cooldownUntil, deadline);
    now += 1_500; release(); await pending;
    assert.equal(eligibility("claude", true, "model", evidence.get("a"), true), meanwhile === "rejection" ? "cooldown" : "eligible");
  });
});

test("a refresh that joins a quota read cannot clear a rejection the read began before", async t => {
  // Counted from none and from one: an account's first rejection must not read as "no count".
  for (const earlier of [0, 1]) await t.test(`${earlier} earlier rejections`, async t => {
    let now = Date.now(), hold: Promise<void> | undefined, release!: () => void, quotaReads = 0;
    t.mock.method(Date, "now", () => now);
    const evidence = new PoolEvidence(async () => [{ id: "model", name: "Model" }], async accountId => {
      quotaReads++; await hold;
      return { accountId, provider: "claude", status: "ok", observedAt: iso(now), windows: [{ bucket: "five_hour", windowMinutes: 300, usedPercent: 20, remainingPercent: 80, resetsAt: iso(now + HOUR) }] };
    });
    const reason = () => eligibility("claude", true, "model", evidence.get("a"), true);
    for (let i = 0; i < earlier; i++) evidence.reject("a", 429, "1");
    now += 2_000;
    hold = new Promise(resolve => { release = resolve; });
    const quota = evidence.refreshQuota("a");
    evidence.reject("a", 429, "1");
    const refresh = evidence.refresh("a");
    now += 2_000; release();
    assert.equal((await quota).blocked, "cooldown");
    assert.equal((await refresh).blocked, "cooldown");
    assert.equal(quotaReads, 1, "one read answers both");
    assert.equal(reason(), "cooldown");
    now += 2_000;
    await evidence.refresh("a");
    assert.deepEqual([quotaReads, reason()], [2, "eligible"], "a read begun after the rejection clears it");
  });
  await t.test("a reread on a renewed credential is the refresh's own", async t => {
    let now = Date.now(), version = "old", releaseQuota!: () => void, releaseCatalog!: () => void, quotaReads = 0;
    t.mock.method(Date, "now", () => now);
    const quotaGate = new Promise<void>(resolve => { releaseQuota = resolve; }), catalogGate = new Promise<void>(resolve => { releaseCatalog = resolve; });
    const evidence = new PoolEvidence(async () => { await catalogGate; return [{ id: "model", name: "Model" }]; }, async accountId => {
      quotaReads++; await quotaGate;
      return { accountId, provider: "claude", status: "ok", observedAt: iso(now), windows: [{ bucket: "five_hour", windowMinutes: 300, usedPercent: 20, remainingPercent: 80, resetsAt: iso(now + HOUR) }] };
    }, () => version);
    const quota = evidence.refreshQuota("a");
    evidence.reject("a", 429, "1");
    const refresh = evidence.refresh("a");
    now += 2_000; releaseQuota(); await quota;
    assert.equal(evidence.get("a").blocked, "cooldown");
    version = "new"; releaseCatalog();
    assert.equal((await refresh).blocked, undefined);
    assert.equal(quotaReads, 2);
  });
});
