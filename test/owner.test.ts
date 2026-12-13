import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { ControlRegistry } from "../src/control.ts";
import { hashGatewayToken, generateGatewayToken } from "../src/gateway-auth.ts";
import { HistoryStore } from "../src/history.ts";
import { Metrics } from "../src/metrics.ts";
import { DISPLAY_QUOTA_OPEN_STALE_MS, DISPLAY_QUOTA_STALE_MS, MANUAL_QUOTA_STALE_MS, OwnerService, REJECTION_QUOTA_PROBE_MS, ownerRequest } from "../src/owner.ts";
import { PoolEvidence } from "../src/pools.ts";
import { startRouter } from "../src/runtime.ts";
import { StateStore, writePrivateJson } from "../src/state.ts";
import { mockUpstream, tempDir, writeClaudeCredentials } from "./support.ts";

/** Waits for the owner's quota probes to finish, running `step` (e.g. releasing a held read)
 * on each turn; a leaked entry fails within the deadline instead of hanging. */
async function settle(owner: OwnerService, timeoutMs = 2000, step: () => void = () => {}): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (owner.quotaChecking().length) {
    if (performance.now() > deadline) assert.fail(`quota probes still checking after ${timeoutMs} ms: ${owner.quotaChecking().join(", ")}`);
    step();
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}
const gate = () => { let open!: () => void; const opened = new Promise<void>((resolve) => { open = resolve; }); return { opened, open }; };
const tick = () => new Promise((resolve) => setImmediate(resolve));
function probeFixture(ids: string[], read: (accountId: string) => Promise<void> | void = () => {}, provider: "codex" | "antigravity" = "codex") {
  const store = new StateStore(tempDir("owner-"));
  store.init();
  store.saveAccounts(ids.map((id) => ({ id, provider, home: join(store.profilesDir, id) })));
  if (provider === "antigravity") store.saveSettings({ ...store.loadSettings(), experimentalProviders: { antigravity: true } });
  const probes: string[] = [];
  const evidence = new PoolEvidence(async () => [], async (accountId) => {
    probes.push(accountId);
    await read(accountId);
    return { accountId, provider, status: "ok" as const, observedAt: new Date(Date.now()).toISOString(), windows: [] };
  });
  const registry = new ControlRegistry(store);
  return { store, registry, evidence, probes };
}
/** Takes all four read slots with admission refreshes, which the fixture's `read` holds. */
const saturate = (evidence: PoolEvidence, round = "") => [1, 2, 3, 4].map((n) => evidence.refresh(`busy${round}${n}`));

const token = (n: number) => `aar_ctl_${Buffer.alloc(32, n).toString("base64url")}`;
function request(
  store: StateStore,
  path: string,
  credential: string,
  body: object,
): Promise<{ status: number; value: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: join(store.dir, "control.sock"),
        path,
        method: "POST",
        headers: { host: "localhost", authorization: `Bearer ${credential}` },
      },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode!, value: JSON.parse(text) }));
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}
function fixture() {
  const store = new StateStore(tempDir("owner-"));
  store.init();
  store.saveAccounts(
    ["a", "b"].map((id) => ({ id, provider: "claude", home: join(store.profilesDir, id) })),
  );
  const registry = new ControlRegistry(store);
  for (const n of [1, 2])
    registry.pair({ id: randomUUID(), name: `Client ${n}`, tokenHash: hashGatewayToken(token(n)) });
  const first = registry.authenticate(`Bearer ${token(1)}`),
    second = registry.authenticate(`Bearer ${token(2)}`);
  const pool = {
    id: randomUUID(),
    name: "Work",
    provider: "claude",
    policy: "round-robin",
    accountIds: ["a", "b"],
    revision: 0,
  };
  registry.savePool(pool);
  const evidence = new PoolEvidence(
    async () => [{ id: "fixture", name: "Fixture" }],
    async (accountId) => ({
      accountId,
      provider: "claude",
      status: "ok",
      observedAt: new Date().toISOString(),
      windows: [
        {
          bucket: "five_hour",
          windowMinutes: 300,
          remainingPercent: 80,
          usedPercent: 20,
          resetsAt: new Date(Date.now() + 3600000).toISOString(),
        },
      ],
    }),
  );
  const allocation = () => ({
    id: randomUUID(),
    poolId: pool.id,
    provider: "claude",
    model: "fixture",
    tokenHash: hashGatewayToken(generateGatewayToken()),
  });
  return { store, registry, first, second, pool, evidence, allocation };
}

test("owner grants follow shared pool membership, arbitrate across clients and survive disconnect", async () => {
  const f = fixture();
  assert.deepEqual(f.registry.accounts(f.first), []);
  assert.throws(() => f.registry.pool(f.first, f.pool.id), /not found/);
  for (const i of [f.first, f.second])
    f.registry.grant({ id: i.id, revision: 1, poolIds: [f.pool.id] });
  await Promise.all([f.evidence.refresh("a"), f.evidence.refresh("b")]);
  const one = f.allocation(),
    two = f.allocation();
  assert.equal((f.registry.preparePool(f.first, one, f.evidence) as any).accountId, "a");
  assert.equal((f.registry.preparePool(f.second, two, f.evidence) as any).accountId, "b");
  assert.throws(
    () => f.registry.prepare(f.first, { ...f.allocation(), accountId: "a" }),
    /direct account access/,
  );
  f.registry.transition(f.first, one.id, "commit", f.evidence);
  f.registry.transition(f.second, two.id, "commit", f.evidence);
  f.registry.grant({ id: f.first.id, revision: 2, poolIds: [] });
  assert.equal(f.registry.clients().length, 1);
  assert.throws(
    () => f.registry.pool(f.first, f.pool.id),
    /not found/,
    "stale references cannot retain grants",
  );
  f.registry.revoke(f.second);
  assert.equal(f.registry.clients().length, 0);
  assert.equal(f.registry.pools().length, 1, "router pool outlives both consumers");
});

test("v2 migration preserves identity, cursor, pins, cancellation and grants without widening", async () => {
  const f = fixture();
  f.registry.grant({ id: f.first.id, revision: 1, poolIds: [f.pool.id], accountIds: ["a", "b"] });
  await f.evidence.refresh("a");
  const allocation = f.allocation();
  f.registry.preparePool(f.first, allocation, f.evidence);
  f.registry.transition(f.first, allocation.id, "commit", f.evidence);
  f.registry.transition(f.first, randomUUID(), "cancel");
  f.registry.revoke(f.second);
  const path = join(f.store.dir, "control.json"),
    old = JSON.parse(readFileSync(path, "utf8"));
  old.version = 2;
  old.pools[0].integrationId = f.first.id;
  for (const i of old.integrations) {
    delete i.poolIds;
    delete i.revision;
  }
  writeFileSync(path, JSON.stringify(old));
  const migrated = new ControlRegistry(f.store),
    next = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(next.version, 3);
  assert.equal(next.routerId, old.routerId);
  assert.deepEqual(next.bindings, old.bindings);
  assert.deepEqual(next.cancellations, old.cancellations);
  assert.deepEqual(next.pools[0], { ...f.pool, revision: 1, cursor: "a" });
  assert.deepEqual(
    migrated.accounts(migrated.authenticate(`Bearer ${token(1)}`)).map((a) => a.id),
    ["a", "b"],
  );
  assert.throws(() => migrated.authenticate(`Bearer ${token(2)}`), /revoked/);
  assert.equal(migrated.clients()[0]?.id, allocation.id);
  assert.deepEqual(JSON.parse(readFileSync(`${path}.pre-v3`, "utf8")), old);
  new ControlRegistry(f.store);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), next, "migration is idempotent");
});

test("late evidence is discarded when an account changes", async () => {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => (release = resolve));
  const evidence = new PoolEvidence(
    async () => {
      await wait;
      return [{ id: "old", name: "Old" }];
    },
    async (accountId) => {
      await wait;
      return {
        accountId,
        provider: "claude",
        status: "ok",
        observedAt: new Date().toISOString(),
        windows: [],
      };
    },
  );
  const pending = evidence.refresh("a");
  evidence.invalidate("a");
  release();
  await pending;
  assert.equal(evidence.get("a").quota, null);
  assert.deepEqual(evidence.get("a").models, []);
});

test("an open dashboard probes unknown or stale quota once per interval, a few accounts at a time, without catalog reads", async () => {
  const store = new StateStore(tempDir("owner-"));
  store.init();
  store.saveAccounts(["fresh", "unknown", "failing", "off"].map((id) => ({ id, provider: "claude" as const,
    home: join(store.profilesDir, id), ...(id === "off" ? { enabled: false } : {}) })));
  const probes: string[] = [];
  let catalogs = 0;
  const evidence = new PoolEvidence(async () => { catalogs++; return []; }, async (accountId) => {
    probes.push(accountId);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const failing = accountId === "failing";
    const observedAt = new Date(Date.now()).toISOString();
    return { accountId, provider: "claude" as const, status: failing ? "unavailable" as const : "ok" as const,
      observedAt, windows: [], ...(failing ? { error: "usage unavailable" } : {}) };
  });
  await evidence.refresh("fresh");
  probes.length = 0; catalogs = 0;
  evidence.observe("fresh", "claude", { "anthropic-ratelimit-unified-5h-utilization": "0.2" });
  const owner = new OwnerService(store, new ControlRegistry(store), new Map(), evidence, () => {}, "http://127.0.0.1",
    { active: () => 0, stop: () => {} });
  const wait = () => settle(owner);
  let settled = 0;
  owner.refreshStaleQuota(() => settled++);
  owner.refreshStaleQuota(() => settled++);
  assert.deepEqual(owner.quotaChecking(), ["unknown", "failing"], "every in-flight probe is reported");
  await wait();
  assert.deepEqual(probes, ["unknown", "failing"], "recent inference evidence and disabled accounts are skipped; a second call joins the first");
  assert.equal(catalogs, 0, "display probes read quota only");
  assert.equal(settled, 2, "each probe settles on its own");
  owner.refreshStaleQuota(() => settled++);
  await wait();
  assert.equal(probes.length, 2, "a failed attempt also waits out the interval");
  const realNow = Date.now;
  Date.now = () => realNow() + DISPLAY_QUOTA_STALE_MS;
  try {
    evidence.observe("fresh", "claude", { "anthropic-ratelimit-unified-5h-utilization": "0.3" });
    owner.refreshStaleQuota(() => settled++);
    await wait();
  } finally { Date.now = realNow; }
  assert.deepEqual(probes.slice(2).sort(), ["failing", "fresh", "unknown"], "fresh inference cannot postpone a stale Claude CLI reading");
});

test("display probes run at most four at a time and report progress as each settles", async () => {
  const store = new StateStore(tempDir("owner-"));
  store.init();
  const ids = ["a", "b", "c", "d", "e", "f"];
  store.saveAccounts(ids.map((id) => ({ id, provider: "codex" as const, home: join(store.profilesDir, id) })));
  const releases: (() => void)[] = [];
  let running = 0, peak = 0;
  const evidence = new PoolEvidence(async () => [], async (accountId) => {
    peak = Math.max(peak, ++running);
    await new Promise<void>((resolve) => releases.push(resolve));
    running--;
    return { accountId, provider: "codex" as const, status: "ok" as const, observedAt: new Date(Date.now()).toISOString(), windows: [] };
  });
  const owner = new OwnerService(store, new ControlRegistry(store), new Map(), evidence, () => {}, "http://127.0.0.1",
    { active: () => 0, stop: () => {} });
  const settledIds: string[][] = [];
  owner.refreshStaleQuota(() => settledIds.push(owner.quotaChecking()));
  assert.deepEqual(owner.quotaChecking(), ["a", "b", "c", "d"]);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 2));
  releases.shift()!();
  await tick();
  assert.equal(settledIds.length, 1, "the first probe to finish notifies before the rest");
  assert.deepEqual(owner.quotaChecking(), ["b", "c", "d", "e"], "a freed slot takes the next account");
  await settle(owner, 2000, () => releases.shift()?.());
  assert.equal(peak, 4);
  assert.equal(settledIds.length, 6);
});

test("opening a dashboard rereads quota older than a minute; staying open waits two; the Refresh button ten seconds", async (t) => {
  const store = new StateStore(tempDir("owner-"));
  store.init();
  store.saveAccounts([{ id: "a", provider: "codex", home: join(store.profilesDir, "a") }]);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let probes = 0;
  const evidence = new PoolEvidence(async () => [], async (accountId) => {
    probes++;
    return { accountId, provider: "codex" as const, status: "ok" as const, observedAt: new Date(now).toISOString(), windows: [] };
  });
  const owner = new OwnerService(store, new ControlRegistry(store), new Map(), evidence, () => {}, "http://127.0.0.1",
    { active: () => 0, stop: () => {} });
  let notified = 0;
  owner.extensions.notifyChange = () => notified++;
  const wait = () => settle(owner);
  const open = async () => { owner.refreshStaleQuota(() => {}, { staleMs: DISPLAY_QUOTA_OPEN_STALE_MS }); await wait(); };
  const steady = async () => { owner.refreshStaleQuota(() => {}); await wait(); };
  await open();
  assert.equal(probes, 1);
  now += DISPLAY_QUOTA_OPEN_STALE_MS - 1;
  await open();
  assert.equal(probes, 1, "reconnects within a minute do not reprobe");
  now += 1;
  await steady();
  assert.equal(probes, 1, "an open dashboard waits two minutes");
  await open();
  assert.equal(probes, 2, "a minute-old reading is reread when the dashboard opens or regains focus");
  now += DISPLAY_QUOTA_STALE_MS - 1;
  await steady();
  assert.equal(probes, 2);
  now += 1;
  await steady();
  assert.equal(probes, 3);

  now += MANUAL_QUOTA_STALE_MS - 1;
  assert.deepEqual(await owner.operation("accounts/refresh-quotas", {}), { checking: [] });
  await wait();
  assert.equal(probes, 3, "repeated clicks cannot hammer upstream");
  now += 1;
  assert.deepEqual(await owner.operation("accounts/refresh-quotas", {}), { checking: ["a"] });
  await wait();
  assert.equal(probes, 4);
  assert.equal(notified, 1, "the Refresh button's probe notifies live dashboards");
});

test("a 429 rereads the account's quota at most once a minute, never for disabled accounts", async (t) => {
  const store = new StateStore(tempDir("owner-"));
  store.init();
  store.saveAccounts([{ id: "a", provider: "antigravity", home: join(store.profilesDir, "a") },
    { id: "off", provider: "antigravity", home: join(store.profilesDir, "off"), enabled: false }]);
  store.saveSettings({ ...store.loadSettings(), experimentalProviders: { antigravity: true } });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const probes: string[] = [];
  let catalogs = 0, fail = false;
  const resetsAt = new Date(now + 3_600_000).toISOString();
  const evidence = new PoolEvidence(async () => { catalogs++; return []; }, async (accountId) => {
    probes.push(accountId);
    if (fail) throw new Error("synthetic failure");
    return { accountId, provider: "antigravity" as const, status: "ok" as const, observedAt: new Date(now).toISOString(),
      windows: [{ bucket: "gemini-5h", windowMinutes: 300, usedPercent: 100, remainingPercent: 0, resetsAt }] };
  });
  const owner = new OwnerService(store, new ControlRegistry(store), new Map(), evidence, () => {}, "http://127.0.0.1",
    { active: () => 0, stop: () => {} });
  const wait = () => settle(owner);
  let settled = 0;
  evidence.reject("a", 429);
  owner.probeAfterRejection("a", () => settled++);
  owner.probeAfterRejection("a", () => settled++);
  owner.probeAfterRejection("off", () => settled++);
  assert.deepEqual(owner.quotaChecking(), ["a"]);
  await wait();
  assert.deepEqual(probes, ["a"]);
  assert.equal(catalogs, 0);
  assert.equal(settled, 1);
  assert.deepEqual(evidence.get("a").quota?.windows.map(w => [w.bucket, w.usedPercent, w.resetsAt]), [["gemini-5h", 100, resetsAt]]);
  assert.equal(evidence.get("a").blocked, "cooldown", "the rejection's cooldown stands");
  now += REJECTION_QUOTA_PROBE_MS - 1;
  owner.probeAfterRejection("a", () => settled++);
  await wait();
  assert.equal(probes.length, 1, "debounced for a minute");
  now += 1; fail = true;
  owner.probeAfterRejection("a", () => settled++);
  await wait();
  assert.equal(probes.length, 2);
  assert.equal(settled, 2, "a failed probe still settles");
  assert.match(evidence.get("a").error ?? "", /^Quota refresh unavailable/);
});

test("display and post-rejection probes wait for a free read slot instead of being dropped", async () => {
  const hold = gate();
  const { store, registry, evidence, probes } = probeFixture(["a", "b"], (id) => id.startsWith("busy") ? hold.opened : undefined, "antigravity");
  const owner = new OwnerService(store, registry, new Map(), evidence, () => {}, "http://127.0.0.1", { active: () => 0, stop: () => {} });
  const admission = saturate(evidence);
  let settled = 0;
  owner.refreshStaleQuota(() => settled++);
  owner.probeAfterRejection("b", () => settled++);
  await tick();
  assert.deepEqual(owner.quotaChecking().sort(), ["a", "b"], "queued probes show as checking while they wait");
  assert.deepEqual(probes.filter((id) => !id.startsWith("busy")), []);
  hold.open();
  await Promise.all(admission);
  await settle(owner);
  assert.deepEqual(probes.filter((id) => !id.startsWith("busy")).sort(), ["a", "b"], "each account is read once when a slot frees");
  assert.equal(settled, 3);
  owner.probeAfterRejection("b", () => settled++);
  await settle(owner);
  assert.equal(probes.filter((id) => id === "b").length, 1, "the read that ran used the minute's allowance");
});

test("a 429 rereads after a read that began before it, and a skipped read uses no allowance", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const hold = gate();
  let failing = false;
  const store = new StateStore(tempDir("owner-"));
  store.init();
  store.saveAccounts([{ id: "a", provider: "codex", home: join(store.profilesDir, "a") }]);
  const probes: string[] = [];
  const evidence = new PoolEvidence(async () => [], async (accountId) => {
    probes.push(accountId);
    if (probes.length === 1) await hold.opened;
    return failing ? { accountId, provider: "codex" as const, status: "unavailable" as const, observedAt: new Date(now).toISOString(), windows: [], error: "busy", retryAfterSeconds: 300 }
      : { accountId, provider: "codex" as const, status: "ok" as const, observedAt: new Date(now).toISOString(), windows: [] };
  });
  const owner = new OwnerService(store, new ControlRegistry(store), new Map(), evidence, () => {}, "http://127.0.0.1", { active: () => 0, stop: () => {} });
  owner.refreshStaleQuota(() => {});
  await tick();
  owner.probeAfterRejection("a", () => {});
  hold.open();
  await settle(owner);
  assert.equal(probes.length, 2, "the read under way began before the 429, so another follows it");
  owner.probeAfterRejection("a", () => {});
  await settle(owner);
  assert.equal(probes.length, 2, "the fresh read used the allowance");

  // This read fails with a five-minute Retry-After.
  now += REJECTION_QUOTA_PROBE_MS; failing = true;
  owner.probeAfterRejection("a", () => {});
  await settle(owner);
  assert.equal(probes.length, 3);
  assert.equal(evidence.get("a").error, "Quota refresh unavailable: busy");
  // A 429 late in that backoff, after the minute, reads nothing, so it leaves the allowance.
  now += 290_000; failing = false;
  owner.probeAfterRejection("a", () => {});
  await settle(owner);
  assert.equal(probes.length, 3, "the failed read's Retry-After holds");
  now += 10_000;
  owner.probeAfterRejection("a", () => {});
  await settle(owner);
  assert.equal(probes.length, 4, "the skipped read did not start the minute");
});

test("closing the owner drops queued probes and starts no new ones", async () => {
  const hold = gate();
  const { store, registry, evidence, probes } = probeFixture(["a", "b", "c", "d", "e"], (id) => id.startsWith("busy") ? hold.opened : undefined);
  const owner = new OwnerService(store, registry, new Map(), evidence, () => {}, "http://127.0.0.1", { active: () => 0, stop: () => {} });
  const admission = saturate(evidence);
  owner.refreshStaleQuota(() => {});
  await tick();
  assert.deepEqual(owner.quotaChecking(), ["a", "b", "c", "d"], "four wait for slots; one stays queued");
  await owner.close();
  hold.open();
  await Promise.all(admission);
  await settle(owner);
  owner.refreshStaleQuota(() => {});
  owner.probeAfterRejection("a", () => {});
  assert.deepEqual(await owner.operation("accounts/refresh-quotas", {}), { checking: [] });
  await settle(owner);
  assert.deepEqual(probes.filter((id) => !id.startsWith("busy")), [], "neither waiting, queued nor new probes read after close");
});

test("an idle restart waits again when work starts during its code check, and then stops probing", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  // One poll per step: an interval fired several times in one tick sees only the final time.
  const wait = (ms: number) => { for (let i = 0; i < ms / 500; i++) t.mock.timers.tick(500); };
  const { store, registry, evidence, probes } = probeFixture(["a"]);
  let active = 0, checking: ReturnType<typeof gate> | undefined;
  const restarts: boolean[] = [], notes: string[] = [];
  const owner = new OwnerService(store, registry, new Map(), evidence, () => {}, "http://127.0.0.1", { active: () => active, stop: () => {},
    restart: { note: (message) => notes.push(message), now: (force) => restarts.push(force), check: () => { checking = gate(); return checking.opened; } } });
  assert.deepEqual(await owner.operation("restart", { routerId: registry.routerId, quietSeconds: 1 }), { pending: true, quietSeconds: 1 });
  wait(1500);
  assert.ok(checking, "idle long enough: the code check runs");
  active = 1;
  checking.open(); await tick();
  assert.deepEqual(restarts, [], "a request began during the check");
  assert.ok(notes.includes("work started during the restart check; waiting again"));
  checking = undefined;
  wait(1500);
  assert.equal(checking, undefined, "still busy");
  active = 0;
  wait(1500);
  checking!.open(); await tick();
  assert.deepEqual(restarts, [false]);
  owner.refreshStaleQuota(() => {});
  owner.probeAfterRejection("a", () => {});
  await settle(owner);
  assert.deepEqual(probes, [], "a restarting router starts no probes");
});

test("cancelling an idle restart while it checks the new code stops it", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const wait = (ms: number) => { for (let i = 0; i < ms / 500; i++) t.mock.timers.tick(500); };
  const { store, registry, evidence } = probeFixture([]);
  let checks = 0, checking: ReturnType<typeof gate> | undefined;
  const restarts: boolean[] = [], notes: string[] = [];
  const owner = new OwnerService(store, registry, new Map(), evidence, () => {}, "http://127.0.0.1", { active: () => 0, stop: () => {},
    restart: { note: (message) => notes.push(message), now: (force) => restarts.push(force), check: () => { checks++; checking = gate(); return checking.opened; } } });
  await owner.operation("restart", { routerId: registry.routerId, quietSeconds: 1 });
  wait(1500);
  assert.equal(checks, 1);
  assert.deepEqual(await owner.operation("restart", { routerId: registry.routerId, cancel: true }), { cancelled: true }, "pending while it checks");
  checking!.open(); await tick();
  wait(3000);
  assert.deepEqual(restarts, [], "neither restarted");
  assert.equal(checks, 1, "nor waiting again");
  assert.deepEqual(await owner.operation("restart", { routerId: registry.routerId, cancel: true }), { cancelled: false });
  assert.ok(notes.includes("restart cancelled"));

  // A new request during the check replaces it; only the new one restarts.
  await owner.operation("restart", { routerId: registry.routerId, quietSeconds: 1 });
  wait(1500);
  const first = checking!;
  await owner.operation("restart", { routerId: registry.routerId, quietSeconds: 1 });
  first.open(); await tick();
  assert.deepEqual(restarts, []);
  wait(1500);
  checking!.open(); await tick();
  assert.deepEqual(restarts, [false]);
});

test("stopping or closing while an idle restart checks the new code never restarts", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const wait = (ms: number) => { for (let i = 0; i < ms / 500; i++) t.mock.timers.tick(500); };
  for (const end of ["stop", "close"] as const) {
    const { store, registry, evidence } = probeFixture([]);
    let checks = 0, stops = 0, checking: ReturnType<typeof gate> | undefined;
    const restarts: boolean[] = [], notes: string[] = [];
    const owner = new OwnerService(store, registry, new Map(), evidence, () => {}, "http://127.0.0.1", { active: () => 0, stop: () => { stops++; },
      restart: { note: (message) => notes.push(message), now: (force) => restarts.push(force), check: () => { checks++; checking = gate(); return checking.opened; } } });
    await owner.operation("restart", { routerId: registry.routerId, quietSeconds: 1 });
    wait(1500);
    assert.equal(checks, 1, end);
    if (end === "stop") assert.deepEqual(await owner.operation("stop", { routerId: registry.routerId }), { stopping: true });
    else await owner.close();
    checking!.open(); await tick();
    wait(3000);
    assert.deepEqual(restarts, [], `${end} is not a restart`);
    assert.equal(checks, 1, `${end}: no further check`);
    assert.equal(stops, end === "stop" ? 1 : 0);
    assert.deepEqual(await owner.operation("restart", { routerId: registry.routerId, cancel: true }), { cancelled: false }, `${end} dropped the pending restart`);
  }
});

test("a display probe that waited for a slot skips an account inference refreshed meanwhile", async () => {
  const hold = gate();
  const { store, registry, evidence, probes } = probeFixture(["a", "b"], (id) => id.startsWith("busy") ? hold.opened : undefined);
  const owner = new OwnerService(store, registry, new Map(), evidence, () => {}, "http://127.0.0.1", { active: () => 0, stop: () => {} });
  const admission = saturate(evidence);
  owner.refreshStaleQuota(() => {});
  await tick();
  assert.deepEqual(owner.quotaChecking(), ["a", "b"]);
  evidence.observe("a", "codex", { "x-codex-primary-used-percent": "40", "x-codex-primary-window-minutes": "300" });
  hold.open();
  await Promise.all(admission);
  await settle(owner);
  assert.deepEqual(probes.filter((id) => !id.startsWith("busy")), ["b"]);
});

test("a post-rejection probe that waited for a slot rechecks the provider and account, and keeps its allowance if it does not read", async () => {
  let hold = gate();
  const { store, registry, evidence, probes } = probeFixture(["a", "b"], (id) => id.startsWith("busy") ? hold.opened : undefined, "antigravity");
  const owner = new OwnerService(store, registry, new Map(), evidence, () => {}, "http://127.0.0.1", { active: () => 0, stop: () => {} });
  let admission = saturate(evidence);
  owner.probeAfterRejection("a", () => {});
  owner.probeAfterRejection("b", () => {});
  await tick();
  store.saveSettings({ ...store.loadSettings(), experimentalProviders: {} });
  hold.open();
  await Promise.all(admission);
  await settle(owner);
  assert.deepEqual(probes.filter((id) => !id.startsWith("busy")), [], "turned off while waiting");
  store.saveSettings({ ...store.loadSettings(), experimentalProviders: { antigravity: true } });

  // Fresh accounts take the slots: the first round's are within their one-second floor.
  hold = gate();
  admission = saturate(evidence, "again");
  owner.probeAfterRejection("a", () => {});
  await tick();
  store.saveAccounts(store.loadAccounts().map((a) => a.id === "a" ? { ...a, enabled: false } : a));
  hold.open();
  await Promise.all(admission);
  await settle(owner);
  assert.deepEqual(probes.filter((id) => !id.startsWith("busy")), [], "disabled while waiting");
  store.saveAccounts(store.loadAccounts().map((a) => ({ ...a, enabled: true })));

  owner.probeAfterRejection("a", () => {});
  owner.probeAfterRejection("b", () => {});
  await settle(owner);
  assert.deepEqual(probes.filter((id) => !id.startsWith("busy")).sort(), ["a", "b"], "reads that did not run used no allowance");
});

test("owner overview caches cache health for 30 seconds and the explicit operation refreshes it", async t => {
  const { store, registry, evidence } = fixture();
  const owner = new OwnerService(store, registry, new Map(), evidence, () => {}, "http://127.0.0.1",
    { active: () => 0, stop: () => {} });
  assert.deepEqual(await owner.operation("cache/health", {}), { available: false });

  const history = new HistoryStore(join(store.dir, "history.db"));
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const metrics = new Metrics({ history, now: Date.now });
  owner.extensions.metrics = metrics;
  t.after(() => { metrics.close(); history.close(); });
  const overviewHealth = async () => {
    const overview = await owner.operation("overview", {});
    assert.ok("cacheHealth" in overview);
    return overview.cacheHealth;
  };

  const empty = await owner.operation("cache/health", {});
  assert.deepEqual(await overviewHealth(), empty);
  for (let i = 0; i < 20; i++) {
    metrics.begin({ provider: "claude", route: "/v1/messages", accountId: "a", client: "c", tapped: true }).end(200);
  }
  now += 29_999;
  assert.deepEqual(await overviewHealth(), empty);
  now += 1;
  const updated = await overviewHealth();
  assert.notDeepEqual(updated, empty);
  assert.deepEqual(updated, history.cacheHealth(now));

  metrics.begin({ provider: "codex", route: "/responses", accountId: "a", client: "c", tapped: true }).end(200);
  assert.deepEqual(await overviewHealth(), updated);
  const fresh = await owner.operation("cache/health", {});
  assert.notDeepEqual(fresh, updated);
  assert.deepEqual(fresh, history.cacheHealth(now));
  assert.deepEqual(await overviewHealth(), fresh);
});

test("an open dashboard rereads Fable quotas after reset even with fresh shared headers", async () => {
  const store = new StateStore(tempDir("owner-"));
  store.init();
  store.saveAccounts([{ id: "a", provider: "claude", home: join(store.profilesDir, "a") }]);
  const reset = Math.floor(Date.now() / 1000) + 60;
  const probes: string[] = [];
  const evidence = new PoolEvidence(async () => [], async (accountId) => {
    probes.push(accountId);
    // The provider may still report the passed reset; that must not reprobe.
    const observedAt = new Date(Date.now()).toISOString();
    return { accountId, provider: "claude" as const, status: "ok" as const, observedAt,
      windows: [{ bucket: "seven_day_fable", windowMinutes: 10080, usedPercent: 100, remainingPercent: 0, resetsAt: new Date(reset * 1000).toISOString() }] };
  });
  await evidence.refresh("a");
  probes.length = 0;
  const owner = new OwnerService(store, new ControlRegistry(store), new Map(), evidence, () => {}, "http://127.0.0.1",
    { active: () => 0, stop: () => {} });
  const wait = () => settle(owner);
  owner.refreshStaleQuota(() => {});
  await wait();
  assert.deepEqual(probes, [], "a fresh reading before its reset is kept");
  const realNow = Date.now;
  Date.now = () => realNow() + 61_000;
  try {
    evidence.observe("a", "claude", { "anthropic-ratelimit-unified-5h-utilization": "0.2" });
    owner.refreshStaleQuota(() => {});
    await wait();
    assert.deepEqual(probes, ["a"], "the reset passed after the reading");
    owner.refreshStaleQuota(() => {});
    await wait();
    assert.deepEqual(probes, ["a"], "a reading taken after the reset is not reread for it");
  } finally { Date.now = realNow; }
});

test("private owner enrollment and grants take effect without restart or re-pair; busy stop refuses", {
  skip: process.platform === "win32",
}, async (t) => {
  const store = new StateStore(tempDir("own-http-"));
  store.init();
  let finish: (() => void) | undefined;
  const upstream = await mockUpstream((_req, res, recorded) => {
    if (recorded.url === "/v1/models") res.end(JSON.stringify({ data: [{ id: "fixture" }] }));
    else {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: start\n\n");
      finish = () => res.end("data: done\n\n");
    }
  });
  writePrivateJson(store.configPath, {
    listen: { host: "127.0.0.1", port: 0 },
    upstreams: { claude: upstream.origin },
  });
  const router = await startRouter(store);
  t.after(() => router.close());
  const id = randomUUID();
  await request(store, "/v1/pair", token(1), {
    id,
    name: "YA",
    tokenHash: hashGatewayToken(token(1)),
  });
  assert.equal(
    (await request(store, "/v1/owner/accounts/add", token(1), { id: "a", provider: "claude" }))
      .status,
    401,
  );
  await ownerRequest(store, "accounts/add", { id: "a", provider: "claude" });
  writeClaudeCredentials(join(store.profilesDir, "a"), "synthetic", Date.now() + 3600000);
  assert.equal(router.coordinators.has("a"), true);
  assert.equal((await request(store, "/v1/catalog", token(1), { accountId: "a" })).status, 403);
  const pool = {
    id: randomUUID(),
    name: "Work",
    provider: "claude",
    policy: "manual",
    accountIds: ["a"],
    revision: 0,
  };
  await ownerRequest(store, "pools/save", pool);
  await ownerRequest(store, "grants/save", { id, revision: 1, poolIds: [pool.id] });
  const gateway = generateGatewayToken(),
    allocation = {
      id: randomUUID(),
      poolId: pool.id,
      accountId: "a",
      provider: "claude",
      model: "fixture",
      tokenHash: hashGatewayToken(gateway),
    };
  assert.equal((await request(store, "/v1/pools/prepare", token(1), allocation)).status, 200);
  assert.equal(
    (await request(store, "/v1/bindings/commit", token(1), { id: allocation.id })).status,
    200,
  );
  const response = await fetch(`${router.origin}/claude/v1/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${gateway}` },
    body: "{}",
  });
  const overview = await ownerRequest(store, "overview");
  await assert.rejects(ownerRequest(store, "stop", { routerId: overview.routerId }), /busy/);
  await assert.rejects(ownerRequest(store, "accounts/remove", { id: "a", revision: 1 }), /busy/);
  await ownerRequest(store, "accounts/add", { id: "b", provider: "claude" });
  await ownerRequest(store, "accounts/set-enabled", { id: "a", revision: 1, enabled: false });
  assert.equal(
    (
      await fetch(`${router.origin}/claude/v1/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${gateway}` },
        body: "{}",
      })
    ).status,
    401,
  );
  finish!();
  assert.match(
    await response.text(),
    /done/,
    "accepted stream survives enrollment and disablement",
  );
  assert.doesNotMatch(
    JSON.stringify(await ownerRequest(store, "overview")),
    /synthetic|tokenHash|owner_/,
  );
});

test("versioned account and client registries prevent legacy array writers from reopening state", () => {
  const store = new StateStore(tempDir("owner-migrate-"));
  store.init();
  const accounts = [{ id: "a", provider: "claude", home: join(store.profilesDir, "a") }];
  writePrivateJson(store.accountsPath, accounts);
  writePrivateJson(store.clientsPath, []);
  new ControlRegistry(store);
  assert.deepEqual(store.loadAccounts(), accounts);
  assert.deepEqual(store.loadClients(), []);
  for (const path of [store.accountsPath, store.clientsPath]) {
    assert.equal(JSON.parse(readFileSync(path, "utf8")).version, 3);
    assert.ok(Array.isArray(JSON.parse(readFileSync(`${path}.pre-v3`, "utf8"))));
    assert.throws(() => [...JSON.parse(readFileSync(path, "utf8"))], /not iterable/);
  }
});

test("retiring an enrollment keeps credentials, blocks admission and prevents identity reuse", {
  skip: process.platform === "win32",
}, async (t) => {
  const store = new StateStore(tempDir("retire-"));
  store.init();
  writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 } });
  const router = await startRouter(store);
  t.after(() => router.close());
  await ownerRequest(store, "accounts/add", { id: "work", provider: "claude" });
  const home = store.loadAccounts()[0]!.home;
  writeClaudeCredentials(home, "synthetic", Date.now() + 3600000);
  const credential = readFileSync(join(home, ".credentials.json"), "utf8");
  await ownerRequest(store, "accounts/retire", { id: "work", revision: 1 });
  assert.equal(store.loadAccounts()[0]!.enabled, false);
  assert.equal(store.loadAccounts()[0]!.retired, true);
  await assert.rejects(
    ownerRequest(store, "accounts/add", { id: "work", provider: "claude" }),
    /already enrolled/,
  );
  await assert.rejects(
    ownerRequest(store, "accounts/set-enabled", { id: "work", revision: 2, enabled: true }),
    /retired/,
  );
  assert.equal(readFileSync(join(home, ".credentials.json"), "utf8"), credential);
});

test("official login is isolated, bounded, cancellable and never projects raw output", {
  skip: process.platform === "win32",
}, async (t) => {
  const store = new StateStore(tempDir("login-"));
  store.init();
  writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 } });
  const bin = join(store.dir, "bin");
  mkdirSync(bin);
  const script = join(bin, "claude");
  writeFileSync(
    script,
    `#!${process.execPath}\nimport {writeFileSync} from 'node:fs';\nwriteFileSync(process.env.CLAUDE_CONFIG_DIR+'/login-probe.json',JSON.stringify({pid:process.pid,argv:process.argv.slice(2),gateway:process.env.ANTHROPIC_AUTH_TOKEN??null,base:process.env.ANTHROPIC_BASE_URL??null}));\nprocess.on('SIGTERM',()=>{});\nprocess.stdout.write('raw-sensitive-output https://attacker.invalid/oauth/authorize?access_token=never-show\\n');\nprocess.stderr.write('https://claude.ai/oauth/authorize?state=synthetic&code_challenge=fixture\\n');\nsetInterval(()=>{},1000);\n`,
  );
  chmodSync(script, 0o700);
  const before = {
    PATH: process.env.PATH,
    ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN,
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
  };
  Object.assign(process.env, {
    PATH: `${bin}:${process.env.PATH}`,
    ANTHROPIC_AUTH_TOKEN: "forbidden-gateway",
    ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
  });
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const router = await startRouter(store);
  t.after(() => router.close());
  await ownerRequest(store, "accounts/add", { id: "work", provider: "claude" });
  await ownerRequest(store, "accounts/login", { id: "work" });
  await assert.rejects(router.coordinators.get("work")!.credential(), /login in progress/);
  let status: any;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    status = await ownerRequest(store, "accounts/login-status", { id: "work" });
    if (status.canOpenLogin) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(status.canOpenLogin, true);
  const probe = JSON.parse(readFileSync(join(store.profilesDir, "work/login-probe.json"), "utf8"));
  assert.deepEqual({ ...probe, pid: undefined }, { pid: undefined, argv: ["auth", "login", "--claudeai"], gateway: null, base: null });
  const overview = await ownerRequest(store, "overview");
  assert.doesNotMatch(
    JSON.stringify({ overview, status }),
    /raw-sensitive-output|attacker|code_challenge|forbidden-gateway|never-show/,
  );
  await assert.rejects(ownerRequest(store, "stop", { routerId: overview.routerId }), /busy/);
  await assert.rejects(ownerRequest(store, "accounts/remove", { id: "work", revision: 1, deleteProfile: true }), /busy/);
  await ownerRequest(store, "accounts/cancel-login", { id: "work" });
  await assert.rejects(ownerRequest(store, "accounts/remove", { id: "work", revision: 1 }), /busy/, "cancelled sign-in still owns its profile until the process exits");
  assert.equal(
    (await ownerRequest(store, "accounts/login-status", { id: "work" })).loginStatus,
    "cancelled",
  );
  assert.equal((await ownerRequest(store, "accounts/login-status", { id: "work" })).canOpenLogin, false);
  await ownerRequest(store, "accounts/add", { id: "closing", provider: "claude" });
  await ownerRequest(store, "accounts/login", { id: "closing" });
  let closingPid: number | undefined;
  const closingDeadline = Date.now() + 5000;
  while (Date.now() < closingDeadline) {
    try { closingPid = JSON.parse(readFileSync(join(store.profilesDir, "closing/login-probe.json"), "utf8")).pid; break; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(closingPid);
  const stopped = router.close();
  await assert.rejects(ownerRequest(store, "accounts/login", { id: "work" }), /unavailable|stopping|connect|socket|EPIPE|ECONNRESET/i);
  await stopped;
  assert.throws(() => process.kill(closingPid!, 0), { code: "ESRCH" }, "shutdown reaps the official login");
  await router.close();
});

test("owner profile metadata, optional nicknames and expiry preserve identity and integration privacy", async t => {
  const store = new StateStore(tempDir("owner-profile-"));
  store.init(); writeFileSync(join(store.dir, "config.json"), JSON.stringify({ listen: { host: "127.0.0.1", port: 0 } }), { mode: 0o600 });
  const router = await startRouter(store); t.after(() => router.close());
  const added = await ownerRequest(store, "accounts/add", { provider: "claude", nickname: "  Work  " });
  assert.match(added.id, /^[a-z0-9-]+$/);
  const original = store.loadAccounts()[0]!;
  writeClaudeCredentials(original.home, "expired-fixture", Date.now() - 1000);
  const status = await ownerRequest(store, "accounts/login-status", { id: added.id });
  assert.equal(status.signIn, "idle", "an expired access token with a refresh token renews on next use");
  assert.doesNotMatch(JSON.stringify(status), /expired-fixture|SECRET-REFRESH/);
  const overview = await ownerRequest(store, "overview");
  assert.equal(overview.accounts[0].home, original.home);
  assert.equal(overview.accounts[0].nickname, "Work");
  await ownerRequest(store, "accounts/set-nickname", { id: added.id, revision: 1, nickname: "Personal" });
  await assert.rejects(ownerRequest(store, "accounts/set-nickname", { id: added.id, revision: 1, nickname: "stale" }), /changed/);
  await assert.rejects(ownerRequest(store, "accounts/set-nickname", { id: added.id, revision: 2, nickname: "bad\nname" }), /nickname/);
  await ownerRequest(store, "accounts/set-nickname", { id: added.id, revision: 2, nickname: "" });
  const current = store.loadAccounts()[0]!;
  assert.equal(current.id, original.id); assert.equal(current.home, original.home);
  assert.equal(current.nickname, undefined);
  assert.equal((await ownerRequest(store, "overview")).accounts[0].usageCeiling, null);
  assert.deepEqual(await ownerRequest(store, "accounts/set-usage-ceiling", { id: added.id, revision: 3, shortPercent: 50, weeklyPercent: 50 }), { updated: true, usageCeiling: { shortPercent: 50, weeklyPercent: 50 } });
  await assert.rejects(ownerRequest(store, "accounts/set-usage-ceiling", { id: added.id, revision: 3, weeklyPercent: 40 }), /changed/);
  for (const bad of [0, 100, 50.5, "50"]) await assert.rejects(ownerRequest(store, "accounts/set-usage-ceiling", { id: added.id, revision: 4, weeklyPercent: bad }), /whole numbers from 1 to 99/);
  assert.deepEqual((await ownerRequest(store, "overview")).accounts[0].usageCeiling, { shortPercent: 50, weeklyPercent: 50 });
  await ownerRequest(store, "accounts/set-usage-ceiling", { id: added.id, revision: 4, weeklyPercent: 40 });
  assert.deepEqual(store.loadAccounts()[0]!.usageCeiling, { weeklyPercent: 40 }, "an omitted class is uncapped");
  await ownerRequest(store, "accounts/set-usage-ceiling", { id: added.id, revision: 5 });
  assert.equal(store.loadAccounts()[0]!.usageCeiling, undefined, "no percentages removes the ceiling");
  assert.equal((await ownerRequest(store, "overview")).accounts[0].creditUse, undefined, "credit use is a Codex setting");
  await assert.rejects(ownerRequest(store, "accounts/set-credit-use", { id: added.id, revision: 6, allowCredits: false }), /only to Codex/);
  const codex = await ownerRequest(store, "accounts/add", { provider: "codex" });
  const credits = () => store.loadAccounts().find(a => a.id === codex.id)!;
  assert.equal((await ownerRequest(store, "overview")).accounts.find((a: { id: string }) => a.id === codex.id).creditUse, "on-request");
  assert.deepEqual(await ownerRequest(store, "accounts/set-credit-use", { id: codex.id, revision: credits().revision ?? 0, allowCredits: false }), { updated: true, allowCredits: false });
  await assert.rejects(ownerRequest(store, "accounts/set-credit-use", { id: codex.id, revision: credits().revision ?? 0, allowCredits: "no" }), /true or false/);
  assert.equal(credits().blockCredits, true);
  assert.equal((await ownerRequest(store, "overview")).accounts.find((a: { id: string }) => a.id === codex.id).creditUse, "blocked");
  await ownerRequest(store, "accounts/set-credit-use", { id: codex.id, revision: credits().revision ?? 0, allowCredits: true });
  assert.equal(credits().blockCredits, undefined);
  await assert.rejects(ownerRequest(store, "accounts/add", { provider: "claude", home: "relative" }), /absolute/);
  const f = fixture();
  f.registry.grant({ id: f.first.id, revision: 1, poolIds: [f.pool.id] });
  const client = f.registry.accounts(f.first)[0]!;
  assert.equal("home" in client, false); assert.equal("nickname" in client, false);
});


test("removal hides retired accounts, cleans grants and pools, and never revives old pins", async t => {
  const f = fixture(), { store } = f;
  mkdirSync(join(store.profilesDir, "a"));
  writeClaudeCredentials(join(store.profilesDir, "a"), "synthetic-removal", Date.now() + 3600000);
  const original = readFileSync(join(store.profilesDir, "a/.credentials.json"), "utf8");
  f.registry.grant({ id: f.first.id, revision: 1, poolIds: [f.pool.id], accountIds: ["a"] });
  await f.evidence.refresh("a");
  const allocation = { ...f.allocation(), policy: "manual", accountId: "a" };
  f.registry.preparePool(f.first, allocation, f.evidence);
  f.registry.transition(f.first, allocation.id, "commit", f.evidence);
  const legacy = generateGatewayToken();
  store.saveClients([{ id: "legacy", name: "Legacy", tokenSha256: hashGatewayToken(legacy), createdAt: new Date().toISOString(), accounts: { claude: "a" } }]);
  writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 } });
  let router = await startRouter(store); t.after(() => router.close());
  for (const operation of ["accounts/removal-preview", "accounts/remove"]) {
    assert.equal((await request(store, `/v1/owner/${operation}`, token(1), { id: "a", revision: 0 })).status, 401);
  }
  await ownerRequest(store, "accounts/retire", { id: "a", revision: 0 });
  await assert.rejects(ownerRequest(store, "accounts/remove", { id: "a", revision: 0 }), /changed/);
  await ownerRequest(store, "accounts/remove", { id: "a", revision: 1 });
  const overview = await ownerRequest(store, "overview");
  assert.deepEqual(overview.accounts.map((a: any) => a.id), ["b"]);
  assert.deepEqual(overview.pools[0].accountIds, ["b"]);
  assert.equal(overview.pools[0].revision, 2);
  assert.deepEqual(overview.integrations[0].accountIds, []);
  assert.equal(overview.integrations[0].revision, 3);
  assert.equal(readFileSync(join(store.profilesDir, "a/.credentials.json"), "utf8"), original);
  assert.equal(router.coordinators.has("a"), false);
  await ownerRequest(store, "accounts/add", { id: "replacement", provider: "claude", enrollment: "existing", home: join(store.profilesDir, "a"), credentialStore: "file" });
  await assert.rejects(ownerRequest(store, "accounts/add", { id: "a", provider: "claude" }), /identity was removed/);
  const registry = new ControlRegistry(store);
  assert.equal(registry.clients().length, 0);
  assert.throws(() => registry.transition(registry.authenticate(`Bearer ${token(1)}`), allocation.id, "commit", f.evidence), /removed|grant/);
  const useLegacy = () => fetch(`${router.origin}/claude/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${legacy}` }, body: "{}" });
  assert.ok((await useLegacy()).status >= 400);
  await router.close(); router = await startRouter(store);
  assert.ok((await useLegacy()).status >= 400);
  assert.equal((await ownerRequest(store, "overview")).accounts.length, 2);
  await assert.rejects(ownerRequest(store, "accounts/add", { id: "a", provider: "claude" }), /identity was removed/);
});

test("optional folder deletion requires matching preview and never follows profile aliases", async t => {
  const store = new StateStore(tempDir("delete-profile-")); store.init();
  writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 } });
  const router = await startRouter(store); t.after(() => router.close());
  await ownerRequest(store, "accounts/add", { id: "dedicated", provider: "claude" });
  const preview = await ownerRequest(store, "accounts/removal-preview", { id: "dedicated" });
  assert.equal(preview.canDeleteProfile, true);
  const outside = tempDir("keep-profile-"); writeFileSync(join(outside, "keep"), "keep");
  symlinkSync(outside, join(preview.home, "linked-data"));
  writeFileSync(join(preview.home, "credentials-fixture"), "synthetic-only");
  await assert.rejects(ownerRequest(store, "accounts/remove", { ...preview, home: outside, deleteProfile: true }), /changed/);
  await assert.rejects(ownerRequest(store, "accounts/remove", { ...preview, deleteIdentity: "wrong", deleteProfile: true }), /changed/);
  assert.ok(existsSync(preview.home));
  await ownerRequest(store, "accounts/remove", { ...preview, deleteProfile: true });
  assert.equal(existsSync(preview.home), false);
  assert.equal(readFileSync(join(outside, "keep"), "utf8"), "keep");

  await ownerRequest(store, "accounts/add", { id: "changed", provider: "claude" });
  const changed = await ownerRequest(store, "accounts/removal-preview", { id: "changed" });
  renameSync(changed.home, changed.home + "-original"); mkdirSync(changed.home);
  await assert.rejects(ownerRequest(store, "accounts/remove", { ...changed, deleteProfile: true }), /changed/);
  assert.ok(existsSync(changed.home + "-original"));
  renameSync(changed.home, changed.home + "-replacement"); symlinkSync(outside, changed.home);
  assert.equal((await ownerRequest(store, "accounts/removal-preview", { id: "changed" })).canDeleteProfile, false);
  await assert.rejects(ownerRequest(store, "accounts/remove", { ...changed, deleteProfile: true }), /type or owner/);
  await ownerRequest(store, "accounts/remove", { id: "changed", revision: 1 });
  assert.ok(existsSync(changed.home), "keep-folder removal does not unlink an alias");
});

test("imported, external and parent profiles cannot be recursively deleted through removal", async t => {
  const store = new StateStore(tempDir("remove-import-")); store.init();
  writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 } });
  const imported = join(store.profilesDir, "imported"); mkdirSync(imported);
  writeClaudeCredentials(imported, "synthetic-import", Date.now() + 3600000);
  const external = tempDir("external-profile-");
  const router = await startRouter(store); t.after(() => router.close());
  await ownerRequest(store, "accounts/add", { id: "imported", provider: "claude", enrollment: "existing", home: imported, credentialStore: "file" });
  await ownerRequest(store, "accounts/add", { id: "external", provider: "claude", home: external });
  await ownerRequest(store, "accounts/add", { id: "parent", provider: "claude", home: store.profilesDir });
  for (const id of ["imported", "external", "parent"]) {
    const preview = await ownerRequest(store, "accounts/removal-preview", { id });
    assert.equal(preview.canDeleteProfile, false);
    await assert.rejects(ownerRequest(store, "accounts/remove", { ...preview, deleteProfile: true }), /Imported|Only dedicated/);
    assert.ok(existsSync(preview.home));
    await ownerRequest(store, "accounts/remove", { id, revision: 1 });
    assert.ok(existsSync(preview.home));
  }
});

test("restart finishes reference cleanup after account removal was durably saved", () => {
  const f = fixture();
  f.registry.grant({ id: f.first.id, revision: 1, poolIds: [f.pool.id], accountIds: ["a"] });
  f.store.removeAccount("a"); // Simulate a crash before the second registry write.
  const recovered = new ControlRegistry(f.store);
  assert.deepEqual(recovered.pools()[0]!.accountIds, ["b"]);
  assert.deepEqual(recovered.ownerIntegrations()[0]!.accountIds, []);
  assert.throws(() => f.store.saveAccounts([...f.store.loadAccounts(), { id: "a", provider: "claude", home: join(f.store.profilesDir, "new-a") }]), /identity was removed/);
  const first = readFileSync(join(f.store.dir, "control.json"), "utf8");
  new ControlRegistry(f.store);
  assert.equal(readFileSync(join(f.store.dir, "control.json"), "utf8"), first);
});

test("failed folder deletion retains a disabled account for recovery", { skip: process.getuid?.() === 0 }, async t => {
  const store = new StateStore(tempDir("remove-failure-")); store.init();
  writePrivateJson(store.configPath, { listen: { host: "127.0.0.1", port: 0 } });
  const router = await startRouter(store); t.after(() => router.close());
  await ownerRequest(store, "accounts/add", { id: "locked", provider: "claude" });
  const preview = await ownerRequest(store, "accounts/removal-preview", { id: "locked" });
  writeFileSync(join(preview.home, "keep"), "synthetic");
  chmodSync(preview.home, 0o500);
  try {
    await assert.rejects(ownerRequest(store, "accounts/remove", { ...preview, deleteProfile: true }), /account is disabled and remains/);
    assert.equal(store.loadAccounts()[0]!.enabled, false);
    assert.equal(router.coordinators.get("locked")!.account.enabled, false);
    assert.deepEqual(store.removedAccountIds(), []);
    assert.equal(readFileSync(join(preview.home, "keep"), "utf8"), "synthetic");
    await ownerRequest(store, "accounts/remove", { id: "locked", revision: 2 });
    assert.equal((await ownerRequest(store, "overview")).accounts.length, 0);
  } finally { chmodSync(preview.home, 0o700); }
});
